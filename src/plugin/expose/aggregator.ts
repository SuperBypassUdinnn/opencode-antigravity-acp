// Purpose: stdio MCP server operating either as a thin loopback HTTP proxy (when bridge URL and token are both configured) or as a standalone local capability server.
// Data & Logic Flow: env -> createAggregator (proxy mode forwards tools/list, tools/call, and enabled resources/prompts methods with bearer auth and params._meta to LocalToolBridgeServer; local mode serves normalized CAPABILITIES adapters only); JSON-RPC line loop answers initialize/tools/resources/prompts methods, returns -32601 for unknown or disabled methods including server/discover, and exits 0 on stdin end.
// Key Components: runAggregator, createAggregator, normalizeAllowlist, handle
//
// Full detail: reads ACP_TOOL_EXPOSE_ALLOWLIST, ACP_TOOL_BRIDGE_URL,
// ACP_TOOL_BRIDGE_TOKEN, and ACP_MCP_SURFACES from env. When both bridge URL
// and token are non-empty, tools/list sends GET <bridgeUrl>/tools/list (failing
// closed to { tools: [] } on HTTP/network/parse errors), tools/call forwards
// { name, arguments, meta } to POST <bridgeUrl>/tools/call (failing closed to
// { content: [...], isError: true }), and enabled resources/prompts surfaces
// proxy POST requests to the matching loopback routes (returning JSON-RPC
// -32602 for invalid params and -32603 for upstream failures without crashing
// the stdio loop). When bridge credentials are absent or partial, it falls back
// to local CAPABILITIES adapters advertising tools only. Diagnostics never log
// bearer tokens, bridge URLs, tool arguments, meta values, or payloads.

import { pathToFileURL } from "node:url"

import type { CapabilityAdapter } from "./capabilities/types"
import { CAPABILITIES, CapabilityError } from "./capabilities/types"
import { isRecord, nonEmptyString } from "./guards"
import type { BridgeSurface } from "./mcp-host"

export type { BridgeSurface }

const ENV_ALLOWLIST = "ACP_TOOL_EXPOSE_ALLOWLIST"
const ENV_BRIDGE_URL = "ACP_TOOL_BRIDGE_URL"
const ENV_BRIDGE_TOKEN = "ACP_TOOL_BRIDGE_TOKEN"
const ENV_MCP_SURFACES = "ACP_MCP_SURFACES"
const SERVER_NAME = "opencode-tools"
const KNOWN_SURFACES: ReadonlySet<BridgeSurface> = new Set(["tools", "resources", "prompts"])

function isBridgeSurface(value: string): value is BridgeSurface {
  return KNOWN_SURFACES.has(value as BridgeSurface)
}

export function normalizeSurfaces(surfaces: readonly string[] | undefined): BridgeSurface[] {
  const result: BridgeSurface[] = ["tools"]
  const seen = new Set<BridgeSurface>(result)
  if (surfaces === undefined) return result
  for (const raw of surfaces) {
    const trimmed = raw.trim()
    if (!isBridgeSurface(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function parseEnvSurfaces(value: string | undefined): BridgeSurface[] {
  if (!value) return ["tools"]
  return normalizeSurfaces(value.split(","))
}

function buildInitializeResult(proxyMode: boolean, surfaces: ReadonlySet<BridgeSurface>): Record<string, unknown> {
  const capabilities: Record<string, unknown> = { tools: {} }
  if (proxyMode && surfaces.has("resources")) {
    capabilities.resources = {}
  }
  if (proxyMode && surfaces.has("prompts")) {
    capabilities.prompts = {}
  }
  return {
    protocolVersion: "2025-11-25",
    capabilities,
    serverInfo: { name: SERVER_NAME, version: "0.1.0" },
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

function normalizeBridgeUrl(value: string | undefined): string | undefined {
  const trimmed = nonEmptyString(value)
  if (trimmed === undefined) return undefined
  const stripped = trimmed.replace(/\/+$/, "")
  return stripped.length > 0 ? stripped : undefined
}

function parseEnvAllowlist(value: string | undefined): string[] {
  if (!value) return []
  return value.split(",").map((part) => part.trim()).filter((part) => part.length > 0)
}

function mcpErrorResult(text: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text }], isError: true }
}

function jsonRpcError(id: unknown, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })
}

export function normalizeAllowlist(ids: string[]): string[] {
  const known = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (id.length === 0) continue
    if (!(id in CAPABILITIES)) continue
    if (known.has(id)) continue
    known.add(id)
    out.push(id)
  }
  return out
}

export function createAggregator(opts: {
  allowlist: string[]
  bridgeUrl?: string
  bridgeToken?: string
  surfaces?: readonly BridgeSurface[]
  fetchImpl?: typeof fetch
  onDiagnostic?: (message: string) => void
}): { handle: (line: string) => Promise<string | null>; toolNames: () => string[] } {
  const raw = opts.allowlist
  const bridgeUrl = normalizeBridgeUrl(opts.bridgeUrl)
  const bridgeToken = nonEmptyString(opts.bridgeToken)
  const proxyMode = bridgeUrl !== undefined && bridgeToken !== undefined
  const hasPartialBridge = !proxyMode && (bridgeUrl !== undefined || bridgeToken !== undefined)
  const fetchFn = opts.fetchImpl ?? fetch
  const activeSurfaces = new Set<BridgeSurface>(proxyMode ? normalizeSurfaces(opts.surfaces) : ["tools"])
  const initializeResult = buildInitializeResult(proxyMode, activeSurfaces)

  const adapters = new Map<string, CapabilityAdapter>()
  if (proxyMode) {
    opts.onDiagnostic?.(`expose: mode=proxy allowlist=${raw.length} surfaces=${[...activeSurfaces].join(",")}`)
  } else {
    if (hasPartialBridge) {
      opts.onDiagnostic?.("expose: partial bridge config ignored; using local mode")
    }
    const ids = normalizeAllowlist(raw)
    const knownIds = new Set(Object.keys(CAPABILITIES))
    const unknown = [...new Set(raw.filter((id) => id.length > 0 && !knownIds.has(id)))]
    for (const id of ids) {
      const factory = CAPABILITIES[id]
      if (factory === undefined) continue
      const adapter = factory()
      if (adapters.has(adapter.toolName)) continue
      adapters.set(adapter.toolName, adapter)
    }
    opts.onDiagnostic?.(
      `expose: allowlist=${raw.length} registered=${adapters.size} unknown=${unknown.length}`,
    )
    for (const id of unknown) {
      opts.onDiagnostic?.(`expose: unknown allowlist id ignored: ${id}`)
    }
  }

  async function postBridgeJson(
    path: string,
    body: Record<string, unknown>,
    methodLabel: string,
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; message: string }> {
    try {
      const response = await fetchFn(`${bridgeUrl}${path}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${bridgeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        opts.onDiagnostic?.(`expose: proxy ${methodLabel} failed: status=${response.status}`)
        return { ok: false, message: `tool bridge returned HTTP ${response.status}` }
      }
      const parsed: unknown = await response.json()
      if (!isRecord(parsed)) {
        opts.onDiagnostic?.(`expose: proxy ${methodLabel} invalid response`)
        return { ok: false, message: "tool bridge returned invalid response" }
      }
      return { ok: true, data: parsed }
    } catch (err) {
      opts.onDiagnostic?.(`expose: proxy ${methodLabel} failed: error=${errorName(err)}`)
      return { ok: false, message: "tool bridge request failed" }
    }
  }

  async function proxyToolsList(id: unknown): Promise<string> {
    try {
      const response = await fetchFn(`${bridgeUrl}/tools/list`, {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${bridgeToken}`,
        },
      })
      if (!response.ok) {
        opts.onDiagnostic?.(`expose: proxy tools/list failed: status=${response.status}`)
        return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
      }
      const parsed: unknown = await response.json()
      if (!isRecord(parsed) || !Array.isArray(parsed.tools)) {
        opts.onDiagnostic?.("expose: proxy tools/list invalid response")
        return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
      }
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: parsed.tools } })
    } catch (err) {
      opts.onDiagnostic?.(`expose: proxy tools/list failed: error=${errorName(err)}`)
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
    }
  }

  async function proxyToolsCall(id: unknown, params: Record<string, unknown>): Promise<string> {
    const name = typeof params.name === "string" && params.name.length > 0 ? params.name : undefined
    if (name === undefined) {
      opts.onDiagnostic?.("expose: proxy tools/call rejected: missing tool name")
      return JSON.stringify({ jsonrpc: "2.0", id, result: mcpErrorResult("invalid tool name") })
    }
    const args = isRecord(params.arguments) ? params.arguments : {}
    const meta = isRecord(params._meta) ? params._meta : undefined
    const body: Record<string, unknown> = { name, arguments: args }
    if (meta !== undefined) body.meta = meta
    try {
      const response = await fetchFn(`${bridgeUrl}/tools/call`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${bridgeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        opts.onDiagnostic?.(`expose: proxy tools/call failed: tool=${name} status=${response.status}`)
        return JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: mcpErrorResult(`tool bridge returned HTTP ${response.status}`),
        })
      }
      const parsed: unknown = await response.json()
      if (!isRecord(parsed) || !Array.isArray(parsed.content)) {
        opts.onDiagnostic?.(`expose: proxy tools/call invalid response: tool=${name}`)
        return JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: mcpErrorResult("tool bridge returned invalid response"),
        })
      }
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { content: parsed.content, isError: parsed.isError === true },
      })
    } catch (err) {
      opts.onDiagnostic?.(`expose: proxy tools/call failed: tool=${name} error=${errorName(err)}`)
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: mcpErrorResult("tool bridge request failed"),
      })
    }
  }

  async function proxyMetadataList(
    id: unknown,
    params: Record<string, unknown>,
    path: string,
    methodLabel: string,
    arrayKey: "resources" | "resourceTemplates" | "prompts",
  ): Promise<string> {
    const body: Record<string, unknown> = {}
    if (isRecord(params._meta)) body.meta = params._meta
    if (typeof params.cursor === "string") body.cursor = params.cursor
    const response = await postBridgeJson(path, body, methodLabel)
    if (!response.ok) {
      return jsonRpcError(id, -32603, response.message)
    }
    const items = response.data[arrayKey]
    if (!Array.isArray(items)) {
      opts.onDiagnostic?.(`expose: proxy ${methodLabel} invalid response`)
      return jsonRpcError(id, -32603, "tool bridge returned invalid response")
    }
    const result: Record<string, unknown> = { [arrayKey]: items }
    if (typeof response.data.nextCursor === "string") {
      result.nextCursor = response.data.nextCursor
    }
    return JSON.stringify({ jsonrpc: "2.0", id, result })
  }

  async function proxyResourcesRead(id: unknown, params: Record<string, unknown>): Promise<string> {
    const uri = nonEmptyString(params.uri)
    if (uri === undefined) {
      return jsonRpcError(id, -32602, "invalid params: uri must be a non-empty string")
    }
    const body: Record<string, unknown> = { uri }
    if (isRecord(params._meta)) body.meta = params._meta
    const server = nonEmptyString(params.server)
    if (server !== undefined) body.server = server
    const response = await postBridgeJson("/resources/read", body, "resources/read")
    if (!response.ok) {
      return jsonRpcError(id, -32603, response.message)
    }
    if (!Array.isArray(response.data.contents)) {
      opts.onDiagnostic?.("expose: proxy resources/read invalid response")
      return jsonRpcError(id, -32603, "tool bridge returned invalid response")
    }
    return JSON.stringify({ jsonrpc: "2.0", id, result: { contents: response.data.contents } })
  }

  async function proxyPromptsGet(id: unknown, params: Record<string, unknown>): Promise<string> {
    const name = nonEmptyString(params.name)
    if (name === undefined) {
      return jsonRpcError(id, -32602, "invalid params: name must be a non-empty string")
    }
    if (params.arguments !== undefined && !isRecord(params.arguments)) {
      return jsonRpcError(id, -32602, "invalid params: arguments must be an object")
    }
    const body: Record<string, unknown> = { name }
    if (params.arguments !== undefined) body.arguments = params.arguments
    if (isRecord(params._meta)) body.meta = params._meta
    const server = nonEmptyString(params.server)
    if (server !== undefined) body.server = server
    const response = await postBridgeJson("/prompts/get", body, "prompts/get")
    if (!response.ok) {
      return jsonRpcError(id, -32603, response.message)
    }
    if (!Array.isArray(response.data.messages)) {
      opts.onDiagnostic?.("expose: proxy prompts/get invalid response")
      return jsonRpcError(id, -32603, "tool bridge returned invalid response")
    }
    const result: Record<string, unknown> = { messages: response.data.messages }
    if (typeof response.data.description === "string") {
      result.description = response.data.description
    }
    if (isRecord(response.data._meta)) {
      result._meta = response.data._meta
    }
    return JSON.stringify({ jsonrpc: "2.0", id, result })
  }

  async function handle(line: string): Promise<string | null> {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      return null
    }
    if (!isRecord(msg)) return null
    const id = msg.id
    const method = msg.method
    const params = isRecord(msg.params) ? msg.params : {}

    if (method === "initialize") {
      return JSON.stringify({ jsonrpc: "2.0", id, result: initializeResult })
    }
    if (method === "initialized") return null
    if (method === "tools/list") {
      if (proxyMode) return proxyToolsList(id)
      const tools = [...adapters.values()].map((adapter) => ({
        name: adapter.toolName,
        description: adapter.description,
        inputSchema: adapter.inputSchema,
      }))
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools } })
    }
    if (method === "tools/call") {
      if (proxyMode) return proxyToolsCall(id, params)
      const name = typeof params.name === "string" ? params.name : undefined
      const args = isRecord(params.arguments) ? params.arguments : {}
      const adapter = name === undefined ? undefined : adapters.get(name)
      if (adapter === undefined) {
        opts.onDiagnostic?.(`expose: unknown tool: ${name ?? "<missing>"}`)
        return jsonRpcError(id, -32601, "method not found")
      }
      try {
        const result = await adapter.execute(args)
        return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: result.text }] } })
      } catch (err) {
        const phase = err instanceof CapabilityError ? err.phase : "call"
        opts.onDiagnostic?.(`expose: adapter failure: capability=${adapter.id} tool=${adapter.toolName} phase=${phase}`)
        return jsonRpcError(id, -32603, `${adapter.id} failed in phase ${phase}`)
      }
    }
    if (proxyMode && activeSurfaces.has("resources")) {
      if (method === "resources/list") {
        return proxyMetadataList(id, params, "/resources/list", "resources/list", "resources")
      }
      if (method === "resources/templates/list") {
        return proxyMetadataList(
          id,
          params,
          "/resources/templates/list",
          "resources/templates/list",
          "resourceTemplates",
        )
      }
      if (method === "resources/read") {
        return proxyResourcesRead(id, params)
      }
    }
    if (proxyMode && activeSurfaces.has("prompts")) {
      if (method === "prompts/list") {
        return proxyMetadataList(id, params, "/prompts/list", "prompts/list", "prompts")
      }
      if (method === "prompts/get") {
        return proxyPromptsGet(id, params)
      }
    }
    if (id !== undefined) {
      return jsonRpcError(id, -32601, "method not found")
    }
    return null
  }

  return { handle, toolNames: () => [...adapters.keys()] }
}

export async function runAggregator(): Promise<void> {
  const rawAllowlist = parseEnvAllowlist(process.env[ENV_ALLOWLIST])
  const bridgeUrl = normalizeBridgeUrl(process.env[ENV_BRIDGE_URL])
  const bridgeToken = nonEmptyString(process.env[ENV_BRIDGE_TOKEN])
  const proxyActive = bridgeUrl !== undefined && bridgeToken !== undefined
  const surfaces = parseEnvSurfaces(process.env[ENV_MCP_SURFACES])
  const server = createAggregator({
    allowlist: proxyActive ? rawAllowlist : normalizeAllowlist(rawAllowlist),
    bridgeUrl: proxyActive ? bridgeUrl : undefined,
    bridgeToken: proxyActive ? bridgeToken : undefined,
    surfaces: proxyActive ? surfaces : undefined,
    onDiagnostic: (message) => process.stderr.write(`${message}\n`),
  })

  let buf = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buf += typeof chunk === "string" ? chunk : String(chunk)
    let idx
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      void server
        .handle(line)
        .then((response) => {
          if (response !== null && response.length > 0) process.stdout.write(`${response}\n`)
        })
        .catch(() => {
          // Best-effort delivery: a response failure must never hang the stdio loop.
        })
    }
  })
  process.stdin.on("end", () => process.exit(0))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runAggregator()
}
