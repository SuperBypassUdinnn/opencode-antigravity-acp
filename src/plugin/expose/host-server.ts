// Purpose: Loopback HTTP tool-bridge server, host SessionToolAPI feature detection, MCP resource/prompt proxy routes, and per-session bridged-call tracker.
// Data & Logic Flow: startLocalToolBridgeServer binds 127.0.0.1:0 with a timingSafeEqual bearer token; GET /tools/list filters sessionTool definitions via allowlist, enriches subagent descriptions, appends selected MCP tool definitions independent of allowlist, and appends explicitly allowlisted local capabilities; POST /tools/call and POST /resources/* /prompts/* enforce body cap, session lookup, and non-aux isolation before delegating to local capabilities, sessionTool.execute, or BridgeMcpHostAPI.
// Key Components: SessionToolDefinition, SessionToolExecuteResult, SessionToolAPI, detectSessionToolAPI, normalizeMcpToolNamespace, selectMcpToolDefinitions, BridgedCallTracker, createBridgedCallTracker, startLocalToolBridgeServer

import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"

import { filterExposedTools, isHardDenylisted, isToolAllowlisted } from "./allowlist"
import { CapabilityError, type CapabilityAdapter } from "./capabilities/types"
import { isRecord, nonEmptyString } from "./guards"
import type {
  BridgeMcpHostAPI,
  BridgeSurface,
  McpHostPrompt,
  McpHostResource,
  McpHostResourceTemplate,
} from "./mcp-host"

const CONVERSATION_ID_META_KEY = "antigravity.google/conversation_id"
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_BRIDGED_CALLS_PER_SESSION = 64

// Loopback socket hardening: bound timeouts prevent a stalled client (slow
// headers or an open request body) from holding a bridge connection forever.
export const BRIDGE_HEADERS_TIMEOUT_MS = 10_000
export const BRIDGE_REQUEST_TIMEOUT_MS = 30_000

export interface SessionToolDefinition {
  readonly id: string
  readonly name: string
  readonly namespace?: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export type SessionToolExecuteResult =
  | {
      status: "completed"
      callID: string
      content: ReadonlyArray<Record<string, unknown>>
      output?: unknown
      metadata?: Record<string, unknown>
    }
  | {
      status: "error"
      callID: string
      error: { message: string; type?: string }
      metadata?: Record<string, unknown>
    }

export interface SessionToolAPI {
  execute: (input: {
    sessionID: string
    tool: string
    input: unknown
    callID?: string
  }) => Promise<SessionToolExecuteResult>
  definitions: () => Promise<ReadonlyArray<SessionToolDefinition>>
}

interface SessionContext {
  openCodeSessionID: string
  isAux: boolean
}

interface BridgeAgentSummary {
  id: string
  mode?: string
  hidden?: boolean
  description?: string
}

export interface BridgedCallTracker {
  markActive(sessionID: string, toolName: string): void
  consumeHandled(sessionID: string, toolName: string): boolean
}

interface LocalToolBridgeMcpOptions {
  listServers: () => Promise<ReadonlyArray<string>>
  host?: BridgeMcpHostAPI
  surfaces: ReadonlyArray<BridgeSurface>
}

export interface LocalToolBridgeServerOptions {
  sessionTool: SessionToolAPI
  allowlist: readonly string[]
  resolveSessionContext: (conversationId: string) => SessionContext | undefined
  isSessionCompacting?: (openCodeSessionID: string) => boolean
  listAgents?: () => Promise<ReadonlyArray<BridgeAgentSummary>>
  bridgedCalls?: BridgedCallTracker
  mcp?: LocalToolBridgeMcpOptions
  /** Injected local capability factories (tests inject a synthetic capability;
   *  shipping capabilities live in `capabilities/types.ts`). */
  capabilities?: Readonly<Record<string, () => CapabilityAdapter>>
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

export interface LocalToolBridgeServerHandle {
  url: string
  token: string
  mintSessionToken: (openCodeSessionID: string) => string
  revokeSessionToken: (openCodeSessionID: string) => void
  close: () => Promise<void>
}

interface McpToolEntry {
  name: string
  description: string
  inputSchema: Readonly<Record<string, unknown>>
}

const MCP_POST_ROUTES: Readonly<Record<string, "resources" | "prompts">> = {
  "/resources/list": "resources",
  "/resources/templates/list": "resources",
  "/resources/read": "resources",
  "/prompts/list": "prompts",
  "/prompts/get": "prompts",
}

export function normalizeMcpToolNamespace(server: string): string {
  return server.replace(/[^a-zA-Z0-9_-]/g, "_")
}

export function selectMcpToolDefinitions<T extends SessionToolDefinition>(
  definitions: readonly T[],
  selectedServerNames: readonly string[],
): T[] {
  if (selectedServerNames.length === 0) return []
  const namespaces = new Set(selectedServerNames.map(normalizeMcpToolNamespace))
  return definitions.filter((tool) => {
    if (tool.namespace === undefined || !namespaces.has(tool.namespace)) return false
    return !isHardDenylisted({ id: tool.id, name: tool.name })
  })
}

function matchesUriTemplate(template: string, uri: string): boolean {
  const parts = template.split(/\{[^}]+\}/)
  if (parts.length === 1) return uri === template
  const first = parts[0] ?? ""
  const last = parts[parts.length - 1] ?? ""
  if (!uri.startsWith(first)) return false
  if (uri.length < first.length + last.length) return false
  if (!uri.endsWith(last)) return false
  let cursor = first.length
  const limit = uri.length - last.length
  for (let i = 1; i < parts.length - 1; i += 1) {
    const literal = parts[i] ?? ""
    if (literal.length === 0) continue
    const idx = uri.indexOf(literal, cursor)
    if (idx === -1 || idx + literal.length > limit) return false
    cursor = idx + literal.length
  }
  return true
}

function mapResource(resource: McpHostResource): Record<string, unknown> {
  return {
    uri: resource.uri,
    name: resource.name,
    ...(resource.description !== undefined ? { description: resource.description } : {}),
    ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
  }
}

function mapResourceTemplate(template: McpHostResourceTemplate): Record<string, unknown> {
  return {
    uriTemplate: template.uriTemplate,
    name: template.name,
    ...(template.description !== undefined ? { description: template.description } : {}),
    ...(template.mimeType !== undefined ? { mimeType: template.mimeType } : {}),
  }
}

function mapPrompt(prompt: McpHostPrompt): Record<string, unknown> {
  return {
    name: prompt.name,
    ...(prompt.title !== undefined ? { title: prompt.title } : {}),
    ...(prompt.description !== undefined ? { description: prompt.description } : {}),
    ...(prompt.arguments !== undefined
      ? {
          arguments: prompt.arguments.map((arg) => ({
            name: arg.name,
            ...(arg.description !== undefined ? { description: arg.description } : {}),
            ...(arg.required !== undefined ? { required: arg.required } : {}),
          })),
        }
      : {}),
  }
}

function errorType(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

export function detectSessionToolAPI(session: unknown): SessionToolAPI | undefined {
  if (!isRecord(session)) return undefined
  const tool = session.tool
  if (!isRecord(tool)) return undefined
  const execute = tool.execute
  const definitions = tool.definitions
  if (typeof execute !== "function" || typeof definitions !== "function") return undefined
  return {
    execute: (input) => execute.call(tool, input) as Promise<SessionToolExecuteResult>,
    definitions: () => definitions.call(tool) as Promise<ReadonlyArray<SessionToolDefinition>>,
  }
}

export function createBridgedCallTracker(): BridgedCallTracker {
  const activeBySession = new Map<string, string[]>()
  return {
    markActive(sessionID: string, toolName: string): void {
      let queue = activeBySession.get(sessionID)
      if (queue === undefined) {
        queue = []
        activeBySession.set(sessionID, queue)
      }
      queue.push(toolName)
      if (queue.length > MAX_BRIDGED_CALLS_PER_SESSION) {
        queue.splice(0, queue.length - MAX_BRIDGED_CALLS_PER_SESSION)
      }
    },
    consumeHandled(sessionID: string, toolName: string): boolean {
      const queue = activeBySession.get(sessionID)
      if (queue === undefined) return false
      const idx = queue.indexOf(toolName)
      if (idx === -1) return false
      queue.splice(idx, 1)
      if (queue.length === 0) activeBySession.delete(sessionID)
      return true
    },
  }
}

type BridgeAuth =
  | { kind: "global" }
  | { kind: "session"; openCodeSessionID: string }

function tokensEqual(actual: Buffer, expected: Buffer): boolean {
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function authenticateRequest(
  header: string | string[] | undefined,
  expectedGlobalAuth: Buffer,
  sessionTokenAuths: ReadonlyMap<string, { expected: Buffer; openCodeSessionID: string }>,
): BridgeAuth | undefined {
  if (typeof header !== "string") return undefined
  const actual = Buffer.from(header, "utf8")
  if (tokensEqual(actual, expectedGlobalAuth)) {
    return { kind: "global" }
  }
  for (const entry of sessionTokenAuths.values()) {
    if (tokensEqual(actual, entry.expected)) {
      return { kind: "session", openCodeSessionID: entry.openCodeSessionID }
    }
  }
  return undefined
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  closeConnection = false,
): void {
  const payload = JSON.stringify(body)
  const headers: Record<string, string | number> = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload, "utf8"),
  }
  if (closeConnection) headers.connection = "close"
  res.writeHead(statusCode, headers)
  res.end(payload)
}

type BodyParseResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; error: string }

function readJsonBody(req: IncomingMessage): Promise<BodyParseResult> {
  const contentLengthHeader = req.headers["content-length"]
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume()
      return Promise.resolve({ ok: false, status: 413, error: "payload_too_large" })
    }
  }
  return new Promise<BodyParseResult>((resolve) => {
    const chunks: Buffer[] = []
    let received = 0
    let exceeded = false
    let settled = false
    const finish = (result: BodyParseResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on("data", (chunk: Buffer | string) => {
      if (exceeded) return
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      received += buf.length
      if (received > MAX_BODY_BYTES) {
        exceeded = true
        chunks.length = 0
        finish({ ok: false, status: 413, error: "payload_too_large" })
        return
      }
      chunks.push(buf)
    })
    req.on("end", () => {
      if (exceeded) return
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        finish({ ok: true, value: parsed })
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json" })
      }
    })
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "invalid_body" })
    })
  })
}

async function formatSubagentSuffix(
  listAgents: (() => Promise<ReadonlyArray<BridgeAgentSummary>>) | undefined,
  onDiagnostic: LocalToolBridgeServerOptions["onDiagnostic"],
): Promise<string> {
  if (listAgents === undefined) return ""
  let agents: ReadonlyArray<BridgeAgentSummary>
  try {
    agents = await listAgents()
  } catch (err) {
    onDiagnostic?.("warn", "expose: failed to list agents for subagent description", {
      errorType: errorType(err),
    })
    return ""
  }
  const available = agents.filter((agent) => agent.mode !== "primary" && agent.hidden !== true)
  if (available.length === 0) return ""
  const lines = available.map((agent) => {
    const desc = typeof agent.description === "string" ? agent.description.trim() : ""
    return desc.length > 0 ? `- ${agent.id}: ${desc}` : `- ${agent.id}`
  })
  return `\n\nAvailable subagents:\n${lines.join("\n")}`
}

async function handleToolsList(
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  let definitions: ReadonlyArray<SessionToolDefinition>
  try {
    definitions = await opts.sessionTool.definitions()
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: failed to resolve tool definitions", {
      errorType: errorType(err),
    })
    writeJson(res, 500, { error: "definitions_failed" })
    return
  }
  const exposed = filterExposedTools(definitions, opts.allowlist)
  const hasSubagent = exposed.some((tool) => tool.id === "subagent")
  const subagentSuffix = hasSubagent
    ? await formatSubagentSuffix(opts.listAgents, opts.onDiagnostic)
    : ""
  const tools: McpToolEntry[] = exposed.map((tool) => ({
    name: tool.id,
    description: tool.id === "subagent" ? `${tool.description}${subagentSuffix}` : tool.description,
    inputSchema: tool.inputSchema,
  }))
  const existingNames = new Set(tools.map((tool) => tool.name))
  if (opts.mcp !== undefined) {
    try {
      const selectedServers = await opts.mcp.listServers()
      const mcpTools = selectMcpToolDefinitions(definitions, selectedServers)
      for (const tool of mcpTools) {
        if (existingNames.has(tool.id)) continue
        tools.push({
          name: tool.id,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })
        existingNames.add(tool.id)
      }
    } catch (err) {
      opts.onDiagnostic?.("warn", "expose: failed to list MCP servers for tools/list", {
        errorType: errorType(err),
      })
    }
  }
  for (const factory of Object.values(opts.capabilities ?? {})) {
    const adapter = factory()
    if (existingNames.has(adapter.toolName)) continue
    if (!isToolAllowlisted({ id: adapter.id, name: adapter.toolName }, opts.allowlist)) continue
    tools.push({
      name: adapter.toolName,
      description: adapter.description,
      inputSchema: adapter.inputSchema,
    })
    existingNames.add(adapter.toolName)
  }
  writeJson(res, 200, { tools })
}

type AuthorizedCall = {
  ok: true
  name: string
  args: unknown
  context: SessionContext
}

async function authorizeMcpSurfaceRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  auth: BridgeAuth,
  surface: "resources" | "prompts",
  pathname: string,
): Promise<{ body: Record<string, unknown>; context: SessionContext; host: BridgeMcpHostAPI; selectedServers: string[] } | undefined> {
  const parsedBody = await readJsonBody(req)
  if (!parsedBody.ok) {
    writeJson(res, parsedBody.status, { error: parsedBody.error }, parsedBody.status === 413)
    return undefined
  }
  if (!isRecord(parsedBody.value)) {
    writeJson(res, 400, { error: "invalid_json" })
    return undefined
  }
  const authorized = validateSessionMeta(parsedBody.value, res, opts, auth, { path: pathname }, false)
  if (authorized === undefined) return undefined
  if (opts.mcp === undefined || !opts.mcp.surfaces.includes(surface) || opts.mcp.host === undefined) {
    writeJson(res, 501, { error: "mcp_surface_unavailable", surface })
    return undefined
  }
  let selectedServers: ReadonlyArray<string>
  try {
    selectedServers = await opts.mcp.listServers()
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: failed to list MCP servers", {
      path: pathname,
      errorType: errorType(err),
    })
    writeJson(res, 500, { error: "server_list_failed" })
    return undefined
  }
  return {
    body: parsedBody.value,
    context: authorized,
    host: opts.mcp.host,
    selectedServers: [...selectedServers],
  }
}

function validateSessionMeta(
  body: Record<string, unknown>,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  auth: BridgeAuth,
  diagContext: Record<string, unknown>,
  requireMeta: boolean,
): SessionContext | undefined {
  const meta = isRecord(body.meta) ? body.meta : undefined
  const conversationId = nonEmptyString(meta?.[CONVERSATION_ID_META_KEY])
  let context: SessionContext | undefined
  if (conversationId === undefined) {
    if (!requireMeta && auth.kind === "session") {
      context = { openCodeSessionID: auth.openCodeSessionID, isAux: false }
      opts.onDiagnostic?.("debug", "expose: bridge request used session token fallback", {
        reason: "session_token_fallback",
        ...diagContext,
      })
    } else {
      opts.onDiagnostic?.("warn", "expose: bridge request rejected", { reason: "missing_conversation_id", ...diagContext })
      writeJson(res, 403, { error: "forbidden", reason: "missing_conversation_id" })
      return undefined
    }
  } else {
    context = opts.resolveSessionContext(conversationId)
    if (context === undefined) {
      opts.onDiagnostic?.("warn", "expose: bridge request rejected", { reason: "unknown_session", ...diagContext })
      writeJson(res, 403, { error: "forbidden", reason: "unknown_session" })
      return undefined
    }
    if (context.isAux) {
      opts.onDiagnostic?.("warn", "expose: bridge request rejected", { reason: "auxiliary_session", ...diagContext })
      writeJson(res, 403, { error: "forbidden", reason: "auxiliary_session" })
      return undefined
    }
    if (auth.kind === "session" && context.openCodeSessionID !== auth.openCodeSessionID) {
      opts.onDiagnostic?.("warn", "expose: bridge request rejected", { reason: "session_token_mismatch", ...diagContext })
      writeJson(res, 403, { error: "forbidden", reason: "session_token_mismatch" })
      return undefined
    }
  }
  if (opts.isSessionCompacting?.(context.openCodeSessionID) === true) {
    opts.onDiagnostic?.("warn", "expose: bridge request rejected", { reason: "compaction_in_progress", ...diagContext })
    writeJson(res, 403, { error: "forbidden", reason: "compaction_in_progress" })
    return undefined
  }
  return context
}

async function authorizeBridgeCall(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  auth: BridgeAuth,
): Promise<AuthorizedCall | undefined> {
  const parsedBody = await readJsonBody(req)
  if (!parsedBody.ok) {
    writeJson(res, parsedBody.status, { error: parsedBody.error }, parsedBody.status === 413)
    return undefined
  }
  if (!isRecord(parsedBody.value)) {
    writeJson(res, 400, { error: "invalid_json" })
    return undefined
  }
  const name = typeof parsedBody.value.name === "string" ? parsedBody.value.name : ""
  if (name.length === 0) {
    writeJson(res, 400, { error: "invalid_tool_name" })
    return undefined
  }
  const context = validateSessionMeta(parsedBody.value, res, opts, auth, { tool: name }, true)
  if (context === undefined) return undefined
  return { ok: true, name, args: parsedBody.value.arguments ?? {}, context }
}

async function handleLocalCapabilityCall(
  res: ServerResponse,
  adapter: CapabilityAdapter,
  args: unknown,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  const allowed =
    !isHardDenylisted({ id: adapter.id, name: adapter.toolName }) &&
    isToolAllowlisted({ id: adapter.id, name: adapter.toolName }, opts.allowlist)
  if (!allowed) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "tool_not_allowed", tool: adapter.toolName })
    writeJson(res, 403, { error: "forbidden", reason: "tool_not_allowed" })
    return
  }
  try {
    const output = await adapter.execute(isRecord(args) ? args : {})
    writeJson(res, 200, { content: [{ type: "text", text: output.text }], isError: false })
  } catch (err) {
    const phase = err instanceof CapabilityError ? err.phase : "call"
    const text = err instanceof CapabilityError ? err.message : `${adapter.id} failed in phase ${phase}`
    opts.onDiagnostic?.("warn", "expose: capability execution failed", { tool: adapter.toolName, phase })
    writeJson(res, 200, { content: [{ type: "text", text }], isError: true })
  }
}

async function handleSessionToolCall(
  res: ServerResponse,
  name: string,
  args: unknown,
  openCodeSessionID: string,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  let definitions: ReadonlyArray<SessionToolDefinition>
  try {
    definitions = await opts.sessionTool.definitions()
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: failed to resolve tool definitions during call", {
      tool: name,
      errorType: errorType(err),
    })
    writeJson(res, 200, { content: [{ type: "text", text: "failed to resolve tool definitions" }], isError: true })
    return
  }
  const exposed = filterExposedTools(definitions, opts.allowlist)
  let allowed = exposed.some((tool) => tool.id === name)
  if (!allowed && opts.mcp !== undefined) {
    try {
      const selectedServers = await opts.mcp.listServers()
      const mcpTools = selectMcpToolDefinitions(definitions, selectedServers)
      allowed = mcpTools.some((tool) => tool.id === name)
    } catch (err) {
      opts.onDiagnostic?.("warn", "expose: failed to list MCP servers during call", {
        tool: name,
        errorType: errorType(err),
      })
    }
  }
  if (!allowed) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "tool_not_allowed", tool: name })
    writeJson(res, 403, { error: "forbidden", reason: "tool_not_allowed" })
    return
  }

  opts.bridgedCalls?.markActive(openCodeSessionID, name)
  try {
    const result = await opts.sessionTool.execute({
      sessionID: openCodeSessionID,
      tool: name,
      input: args,
    })
    if (result.status === "completed") {
      writeJson(res, 200, { content: result.content, isError: false })
      return
    }
    writeJson(res, 200, {
      content: [{ type: "text", text: result.error.message }],
      isError: true,
    })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: session tool execution failed", {
      tool: name,
      errorType: errorType(err),
    })
    writeJson(res, 200, { content: [{ type: "text", text: "tool execution failed" }], isError: true })
  }
}

async function handleToolsCall(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  auth: BridgeAuth,
): Promise<void> {
  const call = await authorizeBridgeCall(req, res, opts, auth)
  if (call === undefined) return
  // F4: the request body is fully parsed at this point, so clearing the socket
  // timeout hands the /tools/call response wait to the RoundTripCoordinator's
  // 5-minute watchdog instead of the 30s server.requestTimeout severing
  // long-running interactive/subagent round-trips prematurely. headersTimeout
  // (10s) and requestTimeout (30s) stay intact for slowloris header/body protection.
  res.setTimeout?.(0)
  const capabilities = opts.capabilities ?? {}
  const capabilityFactory = Object.hasOwn(capabilities, call.name) ? capabilities[call.name] : undefined
  if (capabilityFactory !== undefined) {
    await handleLocalCapabilityCall(res, capabilityFactory(), call.args, opts)
    return
  }
  await handleSessionToolCall(res, call.name, call.args, call.context.openCodeSessionID, opts)
}

async function handleResourcesList(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  bridgeAuth: BridgeAuth,
): Promise<void> {
  const auth = await authorizeMcpSurfaceRequest(req, res, opts, bridgeAuth, "resources", "/resources/list")
  if (auth === undefined) return
  let catalog: unknown
  try {
    catalog = await auth.host.resources({ sessionID: auth.context.openCodeSessionID })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: MCP host resources list failed", { errorType: errorType(err) })
    writeJson(res, 500, { error: "mcp_host_failed" })
    return
  }
  if (!isRecord(catalog) || !Array.isArray(catalog.resources)) {
    opts.onDiagnostic?.("warn", "expose: MCP host resources list returned invalid shape")
    writeJson(res, 500, { error: "mcp_host_invalid" })
    return
  }
  const selectedSet = new Set(auth.selectedServers)
  const resources = (catalog.resources as McpHostResource[])
    .filter((item) => selectedSet.has(item.server))
    .map(mapResource)
  writeJson(res, 200, { resources })
}

async function handleResourceTemplatesList(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  bridgeAuth: BridgeAuth,
): Promise<void> {
  const auth = await authorizeMcpSurfaceRequest(req, res, opts, bridgeAuth, "resources", "/resources/templates/list")
  if (auth === undefined) return
  let catalog: unknown
  try {
    catalog = await auth.host.resources({ sessionID: auth.context.openCodeSessionID })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: MCP host resource templates list failed", { errorType: errorType(err) })
    writeJson(res, 500, { error: "mcp_host_failed" })
    return
  }
  if (!isRecord(catalog) || !Array.isArray(catalog.templates)) {
    opts.onDiagnostic?.("warn", "expose: MCP host resource templates list returned invalid shape")
    writeJson(res, 500, { error: "mcp_host_invalid" })
    return
  }
  const selectedSet = new Set(auth.selectedServers)
  const resourceTemplates = (catalog.templates as McpHostResourceTemplate[])
    .filter((item) => selectedSet.has(item.server))
    .map(mapResourceTemplate)
  writeJson(res, 200, { resourceTemplates })
}

async function handleResourcesRead(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  bridgeAuth: BridgeAuth,
): Promise<void> {
  const auth = await authorizeMcpSurfaceRequest(req, res, opts, bridgeAuth, "resources", "/resources/read")
  if (auth === undefined) return
  const uri = nonEmptyString(auth.body.uri)
  if (uri === undefined) {
    writeJson(res, 400, { error: "invalid_uri" })
    return
  }
  const selectedSet = new Set(auth.selectedServers)
  let server: string | undefined
  if (auth.body.server !== undefined) {
    const requestedServer = nonEmptyString(auth.body.server)
    if (requestedServer === undefined) {
      writeJson(res, 400, { error: "invalid_server" })
      return
    }
    if (!selectedSet.has(requestedServer)) {
      opts.onDiagnostic?.("warn", "expose: resource read rejected", { reason: "server_not_selected" })
      writeJson(res, 403, { error: "forbidden", reason: "server_not_selected" })
      return
    }
    server = requestedServer
  } else {
    let catalog: unknown
    try {
      catalog = await auth.host.resources({ sessionID: auth.context.openCodeSessionID })
    } catch (err) {
      opts.onDiagnostic?.("warn", "expose: MCP host resources lookup failed", { errorType: errorType(err) })
      writeJson(res, 500, { error: "mcp_host_failed" })
      return
    }
    if (!isRecord(catalog) || !Array.isArray(catalog.resources) || !Array.isArray(catalog.templates)) {
      opts.onDiagnostic?.("warn", "expose: MCP host resources lookup returned invalid shape")
      writeJson(res, 500, { error: "mcp_host_invalid" })
      return
    }
    const exactServers = new Set(
      (catalog.resources as McpHostResource[])
        .filter((item) => selectedSet.has(item.server) && item.uri === uri)
        .map((item) => item.server),
    )
    if (exactServers.size > 1) {
      writeJson(res, 409, { error: "ambiguous_resource_server" })
      return
    }
    if (exactServers.size === 1) {
      server = [...exactServers][0]
    } else {
      const templateServers = new Set(
        (catalog.templates as McpHostResourceTemplate[])
          .filter((item) => selectedSet.has(item.server) && matchesUriTemplate(item.uriTemplate, uri))
          .map((item) => item.server),
      )
      if (templateServers.size > 1) {
        writeJson(res, 409, { error: "ambiguous_resource_server" })
        return
      }
      if (templateServers.size === 1) {
        server = [...templateServers][0]
      } else if (auth.selectedServers.length === 1) {
        server = auth.selectedServers[0]
      } else {
        writeJson(res, 404, { error: "resource_server_unresolved" })
        return
      }
    }
  }
  if (server === undefined) {
    writeJson(res, 404, { error: "resource_server_unresolved" })
    return
  }
  let readResult: unknown
  try {
    readResult = await auth.host.readResource({
      sessionID: auth.context.openCodeSessionID,
      server,
      uri,
    })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: MCP host resource read failed", { errorType: errorType(err) })
    writeJson(res, 500, { error: "mcp_host_failed" })
    return
  }
  if (readResult === undefined) {
    writeJson(res, 404, { error: "resource_not_found" })
    return
  }
  if (!isRecord(readResult) || !Array.isArray(readResult.contents)) {
    opts.onDiagnostic?.("warn", "expose: MCP host resource read returned invalid shape")
    writeJson(res, 500, { error: "mcp_host_invalid" })
    return
  }
  writeJson(res, 200, { contents: readResult.contents })
}

async function handlePromptsList(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  bridgeAuth: BridgeAuth,
): Promise<void> {
  const auth = await authorizeMcpSurfaceRequest(req, res, opts, bridgeAuth, "prompts", "/prompts/list")
  if (auth === undefined) return
  let promptList: unknown
  try {
    promptList = await auth.host.prompts({ sessionID: auth.context.openCodeSessionID })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: MCP host prompts list failed", { errorType: errorType(err) })
    writeJson(res, 500, { error: "mcp_host_failed" })
    return
  }
  if (!Array.isArray(promptList)) {
    opts.onDiagnostic?.("warn", "expose: MCP host prompts list returned invalid shape")
    writeJson(res, 500, { error: "mcp_host_invalid" })
    return
  }
  const selectedSet = new Set(auth.selectedServers)
  const prompts = (promptList as McpHostPrompt[])
    .filter((item) => selectedSet.has(item.server))
    .map(mapPrompt)
  writeJson(res, 200, { prompts })
}

async function handlePromptsGet(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
  bridgeAuth: BridgeAuth,
): Promise<void> {
  const auth = await authorizeMcpSurfaceRequest(req, res, opts, bridgeAuth, "prompts", "/prompts/get")
  if (auth === undefined) return
  const name = nonEmptyString(auth.body.name)
  if (name === undefined) {
    writeJson(res, 400, { error: "invalid_name" })
    return
  }
  let promptArgs: Record<string, string> | undefined
  if (auth.body.arguments !== undefined) {
    if (!isRecord(auth.body.arguments)) {
      writeJson(res, 400, { error: "invalid_arguments" })
      return
    }
    const validated: Record<string, string> = {}
    for (const [key, value] of Object.entries(auth.body.arguments)) {
      if (typeof value !== "string") {
        writeJson(res, 400, { error: "invalid_arguments" })
        return
      }
      validated[key] = value
    }
    promptArgs = validated
  }
  const selectedSet = new Set(auth.selectedServers)
  let server: string | undefined
  if (auth.body.server !== undefined) {
    const requestedServer = nonEmptyString(auth.body.server)
    if (requestedServer === undefined) {
      writeJson(res, 400, { error: "invalid_server" })
      return
    }
    if (!selectedSet.has(requestedServer)) {
      opts.onDiagnostic?.("warn", "expose: prompt get rejected", { reason: "server_not_selected" })
      writeJson(res, 403, { error: "forbidden", reason: "server_not_selected" })
      return
    }
    server = requestedServer
  } else {
    let promptList: unknown
    try {
      promptList = await auth.host.prompts({ sessionID: auth.context.openCodeSessionID })
    } catch (err) {
      opts.onDiagnostic?.("warn", "expose: MCP host prompts lookup failed", { errorType: errorType(err) })
      writeJson(res, 500, { error: "mcp_host_failed" })
      return
    }
    if (!Array.isArray(promptList)) {
      opts.onDiagnostic?.("warn", "expose: MCP host prompts lookup returned invalid shape")
      writeJson(res, 500, { error: "mcp_host_invalid" })
      return
    }
    const matchingServers = new Set(
      (promptList as McpHostPrompt[])
        .filter((item) => selectedSet.has(item.server) && item.name === name)
        .map((item) => item.server),
    )
    if (matchingServers.size > 1) {
      writeJson(res, 409, { error: "ambiguous_prompt_server" })
      return
    }
    if (matchingServers.size === 1) {
      server = [...matchingServers][0]
    } else if (auth.selectedServers.length === 1) {
      server = auth.selectedServers[0]
    } else {
      writeJson(res, 404, { error: "prompt_server_unresolved" })
      return
    }
  }
  if (server === undefined) {
    writeJson(res, 404, { error: "prompt_server_unresolved" })
    return
  }
  let promptResult: unknown
  try {
    promptResult = await auth.host.prompt({
      sessionID: auth.context.openCodeSessionID,
      server,
      name,
      ...(promptArgs !== undefined ? { args: promptArgs } : {}),
    })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: MCP host prompt get failed", { errorType: errorType(err) })
    writeJson(res, 500, { error: "mcp_host_failed" })
    return
  }
  if (promptResult === undefined) {
    writeJson(res, 404, { error: "prompt_not_found" })
    return
  }
  if (!isRecord(promptResult) || !Array.isArray(promptResult.messages)) {
    opts.onDiagnostic?.("warn", "expose: MCP host prompt get returned invalid shape")
    writeJson(res, 500, { error: "mcp_host_invalid" })
    return
  }
  writeJson(res, 200, {
    ...(typeof promptResult.description === "string" ? { description: promptResult.description } : {}),
    messages: promptResult.messages,
    ...(isRecord(promptResult._meta) ? { _meta: promptResult._meta } : {}),
  })
}

export async function startLocalToolBridgeServer(
  opts: LocalToolBridgeServerOptions,
): Promise<LocalToolBridgeServerHandle> {
  const token = randomBytes(32).toString("hex")
  const expectedAuth = Buffer.from(`Bearer ${token}`, "utf8")
  const sessionTokenAuths = new Map<string, { token: string; expected: Buffer; openCodeSessionID: string }>()

  const mintSessionToken = (openCodeSessionID: string): string => {
    const trimmed = nonEmptyString(openCodeSessionID)
    if (trimmed === undefined) {
      throw new Error("cannot mint bridge session token for empty session id")
    }
    const existing = sessionTokenAuths.get(trimmed)
    if (existing !== undefined) return existing.token
    const sessionToken = randomBytes(32).toString("hex")
    sessionTokenAuths.set(trimmed, {
      token: sessionToken,
      expected: Buffer.from(`Bearer ${sessionToken}`, "utf8"),
      openCodeSessionID: trimmed,
    })
    return sessionToken
  }

  const revokeSessionToken = (openCodeSessionID: string): void => {
    sessionTokenAuths.delete(openCodeSessionID)
  }

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0] ?? ""
    const isMcpPostRoute = Object.hasOwn(MCP_POST_ROUTES, pathname)
    if (pathname !== "/tools/list" && pathname !== "/tools/call" && !isMcpPostRoute) {
      writeJson(res, 404, { error: "not_found" })
      return
    }
    if (pathname === "/tools/list" && req.method !== "GET") {
      writeJson(res, 405, { error: "method_not_allowed" })
      return
    }
    if ((pathname === "/tools/call" || isMcpPostRoute) && req.method !== "POST") {
      writeJson(res, 405, { error: "method_not_allowed" })
      return
    }
    const bridgeAuth = authenticateRequest(req.headers.authorization, expectedAuth, sessionTokenAuths)
    if (bridgeAuth === undefined) {
      opts.onDiagnostic?.("warn", "expose: unauthorized bridge request", { path: pathname })
      writeJson(res, 401, { error: "unauthorized" })
      return
    }
    let task: Promise<void>
    if (pathname === "/tools/list") {
      task = handleToolsList(res, opts)
    } else if (pathname === "/tools/call") {
      task = handleToolsCall(req, res, opts, bridgeAuth)
    } else if (pathname === "/resources/list") {
      task = handleResourcesList(req, res, opts, bridgeAuth)
    } else if (pathname === "/resources/templates/list") {
      task = handleResourceTemplatesList(req, res, opts, bridgeAuth)
    } else if (pathname === "/resources/read") {
      task = handleResourcesRead(req, res, opts, bridgeAuth)
    } else if (pathname === "/prompts/list") {
      task = handlePromptsList(req, res, opts, bridgeAuth)
    } else {
      task = handlePromptsGet(req, res, opts, bridgeAuth)
    }
    void task.catch((err) => {
      opts.onDiagnostic?.("warn", "expose: bridge handler error", {
        path: pathname,
        errorType: errorType(err),
      })
      if (!res.headersSent) {
        writeJson(res, 500, { error: "internal_error" })
      } else {
        res.end()
      }
    })
  })

  server.headersTimeout = BRIDGE_HEADERS_TIMEOUT_MS
  server.requestTimeout = BRIDGE_REQUEST_TIMEOUT_MS

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err)
    server.once("error", onError)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError)
      resolve()
    })
  })

  const address = server.address()
  if (address === null || typeof address !== "object") {
    server.close()
    throw new Error("LocalToolBridgeServer failed to resolve loopback port")
  }
  const url = `http://127.0.0.1:${address.port}`

  let closePromise: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise
    sessionTokenAuths.clear()
    closePromise = new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.()
      server.close((err) => {
        if (err) reject(err)
        else resolve()
      })
    })
    return closePromise
  }

  return { url, token, mintSessionToken, revokeSessionToken, close }
}
