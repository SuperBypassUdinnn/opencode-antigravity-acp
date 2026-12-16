import type { AcpPermissionOption } from "./types"
import type { GeminiContent } from "./session-map"

export type AcpRequestKind = "primary" | "title" | "compaction" | "generate"

export type AcpSessionKey =
  | { kind: "primary"; openCodeSessionID: string }
  | { kind: "aux"; openCodeSessionID: string; requestKind: "title" | "compaction" | "generate" }

export interface AcpSessionRecord {
  v: 1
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
  load(openCodeSessionID: string): Promise<AcpSessionRecord | undefined>
  save(record: AcpSessionRecord): Promise<void>
  remove(openCodeSessionID: string): Promise<void>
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
