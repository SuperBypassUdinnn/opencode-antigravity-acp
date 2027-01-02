// Purpose: Define ACP port interfaces: session keys/records/stores, permission/elicitation types, MCP catalog, form/tool-part gateways.
// Data & Logic Flow: Ports declare contracts used by the router, runtime, and transport; sessionKeyId and isPrimaryKey classify keys.
// Key Components: AcpSessionKey, AcpSessionRecord, SessionStore, PermissionGateway, FormGateway, ToolPartGateway, McpCatalog.

import type { AcpPermissionOption } from "./types"
import type { FingerprintVersion, GeminiContent } from "./session-map"

export type AcpRequestKind = "primary" | "title" | "compaction" | "generate"

export type AcpSessionKey =
  | { kind: "primary"; openCodeSessionID: string }
  | { kind: "aux"; openCodeSessionID: string; requestKind: "title" | "compaction" | "generate" }

/** Parsed `x-opencode-compaction-epoch` header: non-authoritative (stock host,
 * keep the legacy `<conversation-checkpoint>` tag fallback) or authoritative
 * (fork host), where `epoch === undefined` means the fork sent `"none"` /
 * `""` and the session is back at pre-compaction history. */
export type CompactionEpochSignal =
  | { readonly authoritative: false }
  | { readonly authoritative: true; readonly epoch: string | undefined }

export interface AcpCheckpoint {
  agySessionID: string
  fingerprints: string[]
  fingerprintVersion?: FingerprintVersion
}

export interface AcpSessionRecord {
  v: 1
  keyID: string
  openCodeSessionID: string
  agySessionID: string
  modelID: string
  fingerprints: string[]
  fingerprintVersion?: FingerprintVersion
  compactionEpoch?: string
  checkpoints?: AcpCheckpoint[]
  pendingPruneSessionIDs?: string[]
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

export interface AcpToolContentBlock {
  type?: string
  text?: string
  path?: string
  oldText?: string
  newText?: string
}

export interface AcpToolContentChunk extends AcpToolContentBlock {
  /** Nested ACP content block, as agy sends on completed tool_call_update frames. */
  content?: AcpToolContentBlock
}

/**
 * One agy tool_call / tool_call_update notification reduced to the fields the
 * tool-part gateway needs. `toolCallId` is the agy live-wire id (the `id`
 * fallback is resolved by the caller); `content` carries terminal output text
 * chunks when agy sends them, either flat or nested in a content block.
 */
export interface AcpToolCallObservation {
  toolCallId: string
  name?: string
  kind?: string
  title?: string
  status?: string
  rawInput?: Record<string, unknown>
  content?: Array<AcpToolContentChunk>
  /** Fallback terminal output when agy sends rawOutput or output without content chunks. */
  rawOutput?: unknown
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

/**
 * Scoped, content-free attribution sink for tools agy executes itself
 * (P-20261227-01): records which OpenCode session's tool calls touched which
 * file paths, so the attribution layer can register claims for ACP-runtime
 * edits that never pass through the host's tool hooks. Paths only, never file
 * contents. Implementations must never throw, must stay silent for turns
 * without a session header, and must not affect display or narration.
 */
export interface EditAttributionBridge {
  record(observation: AcpToolCallObservation, meta: { openCodeSessionID: string }): void
}

/**
 * External child session bridge for agy subagents (option 3b): observes
 * invoke_subagent tool calls on the ACP wire and mirrors them into shadow
 * OpenCode child sessions (metadata `source: "subagent"`), read-only and
 * non-continuable, execution still owned by agy. Implementations must never
 * throw and must not affect display, narration, or turn flow.
 */
export interface SubagentSessionBridge {
  record(observation: AcpToolCallObservation, meta: { openCodeSessionID: string }): void
  onParentTurnEnd?(meta: {
    openCodeSessionID: string
    outcome: "completed" | "cancelled" | "failed"
  }): void
  dispose?(): void
}

export interface PromptPolicy {
  systemParts(parts: AcpSystemPart[]): AcpSystemPart[]
  filterContents(contents: GeminiContent[]): GeminiContent[]
  fingerprint(contents: GeminiContent[]): string
}

export interface CredentialSource {
  describe(): Promise<{ accountId?: string; label?: string }>
}

export type SessionCacheReason = "idle" | "ttl" | "restart" | "reset" | "closed" | "account"

export type SessionCacheState =
  | { readonly state: "warm"; readonly updatedAt?: number }
  | { readonly state: "cold"; readonly reason?: SessionCacheReason; readonly updatedAt?: number }
  | { readonly state: "unknown" }

export interface SessionCacheStateUpdate {
  readonly sessionID: string
  readonly state: "warm" | "cold" | "unknown"
  readonly reason?: SessionCacheReason
  readonly updatedAt?: number
}

export function normalizeSessionCacheUpdate(update: SessionCacheStateUpdate): SessionCacheState {
  if (update.state === "warm") {
    return { state: "warm", ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}) }
  }
  if (update.state === "cold") {
    return {
      state: "cold",
      ...(update.reason !== undefined ? { reason: update.reason } : {}),
      ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
    }
  }
  return { state: "unknown" }
}

export function sessionKeyId(key: AcpSessionKey): string {
  return key.kind === "primary"
    ? `primary:${key.openCodeSessionID}`
    : `aux:${key.openCodeSessionID}:${key.requestKind}`
}

export function isPrimaryKey(key: AcpSessionKey): boolean {
  return key.kind === "primary"
}
