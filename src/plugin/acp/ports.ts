// Purpose: Define ACP port interfaces: session keys/records/stores, permission/elicitation types, MCP catalog, form/tool-part gateways.
// Data & Logic Flow: Ports declare contracts used by the router, runtime, and transport; sessionKeyId and isPrimaryKey classify keys.
// Key Components: AcpSessionKey, AcpSessionRecord, SessionStore, PermissionGateway, FormGateway, ToolPartGateway, McpCatalog.

import type { AcpPermissionOption } from "./types"
import type { GeminiContent } from "./session-map"

export type AcpRequestKind = "primary" | "title" | "compaction" | "generate"

export type AcpSessionKey =
  | { kind: "primary"; openCodeSessionID: string }
  | { kind: "aux"; openCodeSessionID: string; requestKind: "title" | "compaction" | "generate" }

export interface AcpSessionRecord {
  v: 1
  keyID: string
  openCodeSessionID: string
  agySessionID: string
  modelID: string
  fingerprints: string[]
  mcpServers: string[]
  mcpSignature: string
  updatedAt: string
}

export interface AcpSystemPart {
  text: string
  key?: string
}

export interface AcpMcpServer {
  name: string
  command?: string
  args?: string[]
  env?: { name: string; value: string }[]
  url?: string
  type?: "http"
  headers?: Record<string, string>
}

export interface AcpPermissionRequest {
  agySessionID: string
  openCodeSessionID: string
  toolName: string
  toolTitle?: string
  toolKind?: string
  args?: Record<string, unknown>
  options: AcpPermissionOption[]
}

export type AcpPermissionDecision = "allow" | "deny" | "cancel"

export interface AcpElicitationRequest {
  agySessionID: string
  message: string
  requestedSchema: Record<string, unknown>
}

export type AcpElicitationResult =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "cancel" }
  | { action: "error"; message: string }

export interface SessionIdentity {
  resolve(input: { sessionID?: string; requestKind: AcpRequestKind }): AcpSessionKey
}

export interface SessionStore {
  load(keyID: string): Promise<AcpSessionRecord | undefined>
  save(record: AcpSessionRecord): Promise<void>
  remove(keyID: string): Promise<void>
}

export interface PermissionGateway {
  request(request: AcpPermissionRequest): Promise<AcpPermissionDecision>
}

export interface McpCatalog {
  list(): Promise<AcpMcpServer[]>
  signature(servers: AcpMcpServer[]): string
}

export interface FormGateway {
  request(
    request: AcpElicitationRequest,
    meta: { openCodeSessionID: string; headless: boolean },
  ): Promise<AcpElicitationResult>
  cancelAll(openCodeSessionID: string): Promise<void>
}

/**
 * One agy tool_call / tool_call_update notification reduced to the fields the
 * tool-part gateway needs. `toolCallId` is the agy live-wire id (the `id`
 * fallback is resolved by the caller); `content` carries terminal output text
 * chunks when agy sends them.
 */
export interface AcpToolCallObservation {
  toolCallId: string
  name?: string
  title?: string
  status?: string
  rawInput?: Record<string, unknown>
  content?: Array<{ type?: string; text?: string }>
}

/**
 * Reflects agy tool calls into the OpenCode transcript as display-only tool
 * parts through the host's `ctx.session.toolPart` API. Hosts without that API
 * have no gateway and the synthesizer keeps narrating tool calls as text
 * (feature F-004 contract). Each method resolves whether the host applied the
 * update, so the caller can fall back to narration when it did not.
 */
export interface ToolPartGateway {
  reflect(observation: AcpToolCallObservation, meta: { openCodeSessionID: string }): Promise<boolean>
}

export interface PromptPolicy {
  systemParts(parts: AcpSystemPart[]): AcpSystemPart[]
  filterContents(contents: GeminiContent[]): GeminiContent[]
  fingerprint(contents: GeminiContent[]): string
}

export interface CredentialSource {
  describe(): Promise<{ accountId?: string; label?: string }>
}

export function sessionKeyId(key: AcpSessionKey): string {
  return key.kind === "primary"
    ? `primary:${key.openCodeSessionID}`
    : `aux:${key.openCodeSessionID}:${key.requestKind}`
}

export function isPrimaryKey(key: AcpSessionKey): boolean {
  return key.kind === "primary"
}
