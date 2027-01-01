// Purpose: Structural runtime detection and Promise adapter for the OpenCode fork's resource/prompt ctx.mcp host APIs.
// Data & Logic Flow: detectMcpHostAPI checks the four canonical method names on a record-typed host without importing fork types; when all four exist it returns an adapter that calls each method with the host as this, unwraps { location, data }, and returns data while rejecting malformed envelopes.
// Key Components: MCP_HOST_METHOD_NAMES, BridgeSurface, BridgeMcpHostAPI, detectMcpHostAPI

import { isRecord } from "./guards"

export const MCP_HOST_METHOD_NAMES = ["resources", "readResource", "prompts", "prompt"] as const

export type McpHostMethodName = (typeof MCP_HOST_METHOD_NAMES)[number]

export type BridgeSurface = "tools" | "resources" | "prompts"

export interface McpHostResource {
  server: string
  name: string
  uri: string
  description?: string
  mimeType?: string
}

export interface McpHostResourceTemplate {
  server: string
  name: string
  uriTemplate: string
  description?: string
  mimeType?: string
}

interface McpHostResourceData {
  resources: McpHostResource[]
  templates: McpHostResourceTemplate[]
}

interface McpHostResourceTextContent {
  type: "text"
  uri: string
  text: string
  mimeType?: string
  _meta?: Record<string, unknown>
}

interface McpHostResourceBlobContent {
  type: "blob"
  uri: string
  blob: string
  mimeType?: string
  _meta?: Record<string, unknown>
}

type McpHostResourceContent = McpHostResourceTextContent | McpHostResourceBlobContent

interface McpHostReadResourceData {
  server: string
  uri: string
  contents: McpHostResourceContent[]
}

interface McpHostPromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface McpHostPrompt {
  server: string
  name: string
  title?: string
  description?: string
  arguments?: McpHostPromptArgument[]
}

interface McpHostPromptMessage {
  role: "user" | "assistant"
  content: unknown
}

interface McpHostPromptResult {
  description?: string
  messages: McpHostPromptMessage[]
  _meta?: Record<string, unknown>
}

interface McpHostResourcesInput {
  sessionID: string
  server?: string
}

interface McpHostReadResourceInput {
  sessionID: string
  server: string
  uri: string
}

interface McpHostPromptsInput {
  sessionID: string
  server?: string
}

interface McpHostPromptInput {
  sessionID: string
  server: string
  name: string
  args?: Record<string, unknown>
}

export interface BridgeMcpHostAPI {
  resources(input: McpHostResourcesInput): Promise<McpHostResourceData>
  readResource(input: McpHostReadResourceInput): Promise<McpHostReadResourceData | undefined>
  prompts(input: McpHostPromptsInput): Promise<McpHostPrompt[]>
  prompt(input: McpHostPromptInput): Promise<McpHostPromptResult | undefined>
}

export interface McpHostApiDetection {
  available: boolean
  missing: ReadonlyArray<McpHostMethodName>
  api?: BridgeMcpHostAPI
}

function unwrapHostResult<T>(method: McpHostMethodName, result: unknown): T {
  if (!isRecord(result) || !Object.hasOwn(result, "data")) {
    throw new Error(`MCP host ${method} returned malformed response`)
  }
  return result.data as T
}

async function invokeHost<T>(
  host: Record<string, unknown>,
  method: McpHostMethodName,
  input: unknown,
): Promise<T> {
  const fn = host[method]
  if (typeof fn !== "function") {
    throw new Error(`MCP host method ${method} is unavailable`)
  }
  const raw: unknown = await fn.call(host, input)
  return unwrapHostResult<T>(method, raw)
}

export function detectMcpHostAPI(mcp: unknown): McpHostApiDetection {
  if (!isRecord(mcp)) {
    return { available: false, missing: [...MCP_HOST_METHOD_NAMES] }
  }
  const missing = MCP_HOST_METHOD_NAMES.filter((name) => typeof mcp[name] !== "function")
  if (missing.length > 0) {
    return { available: false, missing }
  }
  const api: BridgeMcpHostAPI = {
    resources: (input) => invokeHost<McpHostResourceData>(mcp, "resources", input),
    readResource: (input) => invokeHost<McpHostReadResourceData | undefined>(mcp, "readResource", input),
    prompts: (input) => invokeHost<McpHostPrompt[]>(mcp, "prompts", input),
    prompt: (input) => invokeHost<McpHostPromptResult | undefined>(mcp, "prompt", input),
  }
  return { available: true, missing: [], api }
}
