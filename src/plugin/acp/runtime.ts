/**
 * Turn execution for the ACP transport: session establishment, planning,
 * prompt delivery, notice classification, and session-map commitment.
 *
 * Purpose: Own per-turn agy lifecycle: establish/reuse session, dispatch prompt in background, surface updates to sink.
 * Data & Logic Flow: startTurn establishes the session, backgrounds conn.prompt; commitTurn persists session-map record on success.
 * Key Components: AcpRuntime, AcpTurnInput/Sink/Handle, per-session sessionQueues, AcpSessionMap planner.
 *
 * Purpose:
 *     Own the per-turn lifecycle against the agy ACP child: establish (or
 *     reuse) a session, dispatch the prompt in the background, and surface
 *     every update through a caller-supplied sink. `startTurn` resolves once
 *     the session is established and the prompt is dispatched, not when the
 *     turn completes; the returned `handle.done` settles when the turn ends.
 *     Turns for one OpenCode session are serialised through a per-session
 *     queue that releases on turn completion, so two turns for the same
 *     session never interleave inside a single agy session.
 *
 * Data & Logic Flow:
 *     startTurn() -> establishAndDispatch() (ensureConnection, planTurn,
 *     establishFreshSession/loadSession/forkSession, setModel,
 *     applyTurnConfig) -> beginActivity() -> conn.prompt()
 *     runs in the background with every update pushed to the sink ->
 *     startTurn resolves at dispatch. On prompt completion, commitTurn()
 *     commits the session map and persists the
 *     record, then doneResolve settles handle.done. On prompt or commit
 *     failure, enrichTurnFailure() and doneReject settle handle.done. Idle
 *     accounting: beginActivity()/endActivity() span the background prompt so
 *     the idle timer does not fire mid-stream; onIdle() closes the connection.
 *
 * Key Components:
 *     AcpRuntime class, AcpTurnInput, AcpTurnSink, AcpTurnHandle,
 *     AcpTurnOutcome, sessionQueues (per-session serialisation),
 *     beginActivity()/endActivity() (idle accounting), AcpSessionMap planner.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type {
  AcpInitializeInfo,
  AcpPermissionOption,
  AcpServerRequest,
  AcpSessionInfo,
  AcpTurnResult,
  AcpUpdate,
} from "./types"
import { AcpConnection, type AcpConnectionOptions } from "./connection"
import type { SpawnAcpProcess } from "./connection"
import { AcpSessionMap, geminiPartsToAcpBlocks } from "./session-map"
import type { GeminiContent, TurnPlan } from "./session-map"
import { classifyNoticeText, type AcpNotice } from "./dialect"
import { selectPermissionOption } from "./permission-map"
import { filterReasoningParts } from "./prompt-policy"
import { detectSoftFailure } from "../compaction/soft-errors"
import { childRegistry, type ChildRegistry, type Slot } from "./child-registry"
import type { AcpTransportConfig } from "./transport"
import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  AcpMcpServer,
  AcpPermissionDecision,
  AcpPermissionRequest,
  AcpRequestKind,
  AcpSessionKey,
  AcpSessionRecord,
  FormGateway,
  McpCatalog,
  PermissionGateway,
  SessionIdentity,
  SessionStore,
} from "./ports"
import { isPrimaryKey, sessionKeyId } from "./ports"
import { mcpSignature } from "./mcp-mirror"
import type { AuxiliaryToolGuard } from "./aux-guard"
import type { VerifiedWindow } from "./verified-window"
import type { ProfileInfo } from "../profiles/service"
import { managedGeminiDir } from "../config/schema"

/**
 * Maximum time the runtime waits for a permission decision before answering
 * `cancelled`. Bound so a stalled gateway cannot hold an agy turn open
 * indefinitely.
 */
export const PERMISSION_WAIT_MS = 30_000

/**
 * Extract the notice-relevant text from a session/update notification:
 * agent_message_chunk content text, or a string `notice` field. Undefined
 * when the update carries neither. Shared by live turns and prefix replay so
 * both paths classify account notices identically (spec 6.3).
 */
function noticeTextFromUpdate(update: AcpUpdate): string | undefined {
  const kind = String(update.update["sessionUpdate"] ?? "")
  if (kind === "agent_message_chunk") {
    const content = update.update["content"]
    if (content && typeof content === "object") {
      const text = (content as { text?: unknown }).text
      if (typeof text === "string") return text
    }
    return undefined
  }
  if (typeof update.update["notice"] === "string") {
    return update.update["notice"] as string
  }
  return undefined
}

/**
 * Configuration for the ACP runtime lazy singleton lifecycle.
 */
export interface AcpRuntimeOptions {
  config: AcpTransportConfig
  cwd: string
  identity: SessionIdentity
  store: SessionStore
  mcp: McpCatalog
  spawnProcess?: SpawnAcpProcess
  registry?: ChildRegistry
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  permission: PermissionGateway
  forms?: FormGateway
  // Invoked with every classified notice (TOS, verification, license, auth,
  // quota, security) after classification. Benching kinds (TOS, verification,
  // license) are persisted by the caller; auth/quota/security are non-benching.
  onNotice?: (notice: AcpNotice) => void
  // Per-model verified-window storage (spec 7.1.1). When present, the runtime
  // persists attributed context occupancy under per-model keys so concurrent
  // sessions for different models never clobber each other.
  verifiedWindowStore?: { read(modelId: string): Promise<VerifiedWindow | undefined>; write(modelId: string, window: VerifiedWindow): Promise<void> }
  // Auxiliary tool guard: enforced for non-primary (auxiliary) turns before the
  // prompt is delivered. Uses the S7 deny-all mechanism so aux sessions execute
  // no workspace tools.
  auxiliaryTools?: AuxiliaryToolGuard
  // The plugin-managed auxiliary gemini dir this stack's dedicated auxiliary
  // agy child is spawned with (`--gemini-dir`). The guard seeds the same
  // directory with deny-all settings, so aux sessions are tool-free while
  // sharing the profile's HOME credentials (S7).
  auxGeminiDir?: string
  // Outbound deid transform (system prompt + contents masking) applied to every
  // turn in establishAndDispatch. Undefined when deid is not active: zero
  // behavior change.
  deid?: (systemPrompt: string | undefined, contents: GeminiContent[]) => {
    systemPrompt: string | undefined
    contents: GeminiContent[]
  }
  // Inbound deid transform (display restore) applied to every emitted session
  // update inside emitUpdate. Undefined when deid is not active.
  inboundTransform?: (update: AcpUpdate) => AcpUpdate
}

export interface AcpTurnInput {
  key: AcpSessionKey
  modelId: string
  contents: GeminiContent[]
  systemPrompt?: string
  // True when the turn is non-interactive (e.g. `opencode run`), so elicitation
  // is declined and agy falls back to the numbered text question.
  headless?: boolean
  // Reasoning effort resolved from the request body thinking config
  // (`low`, `medium`, `high`, `xhigh`); undefined leaves agy's default in
  // place and never sends `session/set_config_option`.
  thoughtLevel?: string
  // ACP mode carried by the turn; applied through the same per-turn config
  // mechanism as `thoughtLevel`. Populated by the transport from the
  // `x-opencode-agent` header via `resolveAcpMode`; undefined leaves agy's
  // default in place and never sends `session/set_config_option("mode")`.
  mode?: string
  // The profile the turn runs under. Required for auxiliary turns so the
  // auxiliary tool guard can enforce the per-profile deny-all settings; absent
  // for primary turns.
  profile?: ProfileInfo
}

export interface AcpTurnSink {
  onUpdate(update: AcpUpdate): void
}

export interface AcpTurnHandle {
  done: Promise<AcpTurnOutcome>
}

export interface AcpTurnOutcome {
  sessionId: string
  modelId: string
  result?: AcpTurnResult
}

/** Per-attempt establishment facts for the resource-exhausted degrade retry:
 *  whether the system-prompt append could have been attached to the session
 *  and how many MCP servers were mirrored into it. */
interface TurnAttempt {
  appendPossible: boolean
  mcpCount: number
}

/** One dispatched turn: the establishment result plus the background prompt
 *  promise and the bookkeeping inputs for commitTurn. */
interface TurnDispatch {
  sessionId: string
  plan: TurnPlan
  committed: boolean
  newDeltaModelId: string
  contents: GeminiContent[]
  mcpServers: AcpMcpServer[]
  promptPromise: Promise<AcpTurnResult>
}

/**
 * Turn execution for the ACP transport: session establishment, planning,
 * prompt delivery, notice classification, and session-map commitment.
 *
 * The runtime owns the agy child connection (lazy spawn, idle timer, respawn
 * on unexpected exit, slot admission) and the AcpSessionMap. The transport
 * owns fetch parsing, header reading, the Gemini body parse, and SSE
 * assembly; it calls `turn` per request and feeds updates to its
 * `SseSynthesizer`.
 *
 * Idle accounting: after `ensureConnection` resolves a timer of `idleMs`
 * arms. Any connection activity resets it via `beginActivity`/`endActivity`.
 * Idle must not fire while a turn is active — `turn` keeps `activityCount`
 * elevated for the duration of the prompt.
 */
export class AcpRuntime {
  private readonly config: AcpTransportConfig
  private readonly cwd: string
  private readonly identity: SessionIdentity
  private readonly store: SessionStore
  // One serialisation queue per OpenCode session id. Turns for the same
  // session never interleave; turns for different sessions stay concurrent.
  private readonly sessionQueues = new Map<string, Promise<unknown>>()
  // OpenCode session id per mapped session key, so identity-level
  // invalidation can drop the persisted records as well as the in-memory map.
  private readonly sessionOpenCodeIDs = new Map<string, string>()
  // agy session id to OpenCode session id, filled when a session is created,
  // loaded, or forked, used to route permission requests to the right session.
  private readonly agyToOpenCodeSession = new Map<string, string>()
  private readonly spawnProcess: SpawnAcpProcess | undefined
  private readonly mcp: McpCatalog
  private readonly permission: PermissionGateway
  private readonly forms: FormGateway | undefined
  private readonly permissionWaitMs: number
  private readonly registry: ChildRegistry
  private connection: AcpConnection | null = null
  private auxiliaryConnection: AcpConnection | null = null
  private auxGeminiDir: string | undefined
  private slot: Slot | null = null
  private auxiliarySlot: Slot | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private activityCount = 0
  // Headless turns, keyed by the agy session id of the in-flight turn. Set
  // when `conn.prompt` starts and cleared when it ends, so a server request
  // arriving mid-turn can consult it (elicitation and permission requests).
  private readonly headlessByAgySession = new Map<string, boolean>()
  private spawnPromise: Promise<AcpConnection> | null = null
  private auxiliarySpawnPromise: Promise<AcpConnection> | null = null
  // One wait bound timer per in-flight permission wait: concurrent permission
  // requests time out independently and none of them survives dispose().
  private readonly permissionTimers = new Set<ReturnType<typeof setTimeout>>()
  // The MCP list resolved once per agy session (per connection). Reset when
  // the child respawns so the new session re-resolves from the current catalog.
  private mcpServersCache: AcpMcpServer[] | null = null
  private flags = {
    tosDisabled: false,
    verificationRequired: false,
    licenseRequired: false,
  }
  private readonly sessionMap = new AcpSessionMap()
  private noticeMessage = ""
  private noticeAppealUrl = ""
  private connectionJustRespawned = false
  private readonly systemPromptAppendCache = new Map<
    AcpConnection,
    { supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" } | null
  >()
  private systemPromptDegraded = false
  private isolatedDir: string | null = null
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  private readonly onNotice?: (notice: AcpNotice) => void
  // Per-model verified-window storage; undefined when no storage is wired.
  private readonly verifiedWindowStore?: {
    read(modelId: string): Promise<VerifiedWindow | undefined>
    write(modelId: string, window: VerifiedWindow): Promise<void>
  }
  // Auxiliary tool guard (S7), enforced for non-primary turns before the
  // prompt is delivered.
  private readonly auxiliaryTools?: AuxiliaryToolGuard
  // Last applied session config values per agy session id, so a reused session
  // only receives `session/set_config_option` for values that changed.
  private readonly appliedConfig = new Map<string, { thoughtLevel?: string; mode?: string }>()
  // Outbound deid transform applied to every turn; undefined when deid is off.
  private readonly deid?: (systemPrompt: string | undefined, contents: GeminiContent[]) => {
    systemPrompt: string | undefined
    contents: GeminiContent[]
  }
  // Inbound deid transform applied to every emitted session update; undefined
  // when deid is off.
  private readonly inboundTransform?: (update: AcpUpdate) => AcpUpdate
  // Permission requests currently awaiting a gateway decision, keyed by agy
  // session id and then by JSON-RPC request id so concurrent requests from
  // parallel tool calls stay independent. While a request is pending, a tool
  // call belonging to the same toolCallId whose normalized target diverges
  // fails closed (spec 7.1.1).
  private readonly pendingPermissions = new Map<
    string,
    Map<number | string, { reqId: number | string; target: ToolTarget; toolCallId?: string }>
  >()

  constructor(opts: AcpRuntimeOptions) {
    this.config = opts.config
    this.cwd = opts.cwd
    this.identity = opts.identity
    this.store = opts.store
    this.spawnProcess = opts.spawnProcess
    this.mcp = opts.mcp
    this.permission = opts.permission
    this.forms = opts.forms
    this.permissionWaitMs = opts.config.permissionWaitMs ?? PERMISSION_WAIT_MS
    this.registry = opts.registry ?? childRegistry
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
    this.onNotice = opts.onNotice
    this.verifiedWindowStore = opts.verifiedWindowStore
    this.auxiliaryTools = opts.auxiliaryTools
    this.auxGeminiDir = opts.auxGeminiDir
    this.deid = opts.deid
    this.inboundTransform = opts.inboundTransform
  }

  /**
   * Records observed context occupancy against the model's verified window.
   * Writes are per-model keyed and merge peaks (max used / max size), so
   * concurrent sessions sharing a model refine the same window without
   * clobbering each other's observations downwards (spec 7.1.1).
   */
  async recordVerifiedWindow(modelId: string, window: VerifiedWindow): Promise<void> {
    if (this.verifiedWindowStore === undefined) return
    const current = await this.verifiedWindowStore.read(modelId).catch(() => undefined)
    const merged: VerifiedWindow = {
      used: Math.max(current?.used ?? 0, window.used),
      size: Math.max(current?.size ?? 0, window.size),
    }
    await this.verifiedWindowStore.write(modelId, merged)
  }

  ensureConnection(): Promise<AcpConnection> {
    if (this.disposed) {
      return Promise.reject(new Error("runtime disposed"))
    }
    if (this.connection !== null && this.connection.isAlive()) {
      return Promise.resolve(this.connection)
    }
    if (this.spawnPromise !== null) {
      return this.spawnPromise
    }
    this.spawnPromise = this.spawnConnection()
    return this.spawnPromise
  }

  /**
   * Lazily spawn (or reuse) the dedicated auxiliary agy connection for this
   * profile stack. The auxiliary child runs with the profile's spawn env
   * (same HOME, same blocked-var stripping) but its own plugin-managed
   * `--gemini-dir`, seeded with deny-all settings by the guard, so auxiliary
   * turns are tool-free and isolated from primary sessions (S7).
   */
  ensureAuxiliaryConnection(): Promise<AcpConnection> {
    if (this.disposed) {
      return Promise.reject(new Error("runtime disposed"))
    }
    if (this.auxiliaryConnection !== null && this.auxiliaryConnection.isAlive()) {
      return Promise.resolve(this.auxiliaryConnection)
    }
    if (this.auxiliarySpawnPromise !== null) {
      return this.auxiliarySpawnPromise
    }
    this.auxiliarySpawnPromise = this.spawnAuxiliaryConnection()
    return this.auxiliarySpawnPromise
  }

  isAlive(): boolean {
    return this.connection !== null && this.connection.isAlive()
  }

  /** True while a turn's background prompt is in flight (activityCount > 0). */
  isActive(): boolean {
    return this.activityCount > 0
  }

  markFlagged(flag: "tosDisabled" | "verificationRequired" | "licenseRequired"): void {
    this.flags[flag] = true
  }

  getFlags(): { tosDisabled: boolean; verificationRequired: boolean; licenseRequired: boolean } {
    return { ...this.flags }
  }

  /**
   * Answer a server-to-client request (e.g. session/request_permission) from
   * the agy child. Permission requests are routed through the configured
   * permission gateway, keyed by the OpenCode session id mapped to the agy
   * session id. Identity signals invalidate the session map so no stale agy
   * session survives an account boundary.
   */
  private async handleServerRequest(req: AcpServerRequest): Promise<void> {
    const conn = this.connection
    if (!conn) return
    if (req.method !== "session/request_permission" && req.method !== "elicitation/create") {
      conn.failServerRequest(req.id, "method not found")
      return
    }
    if (req.method === "elicitation/create") {
      await this.handleElicitationRequest(req)
      return
    }
    const params = req.params as {
      sessionId?: string
      agySessionID?: string
      // agy nests the tool call under `toolCall`; some shapes pass the fields
      // at the top level, so both are accepted.
      toolCall?: {
        toolCallId?: string
        id?: string
        name?: string
        title?: string
        kind?: string
        args?: Record<string, unknown>
        rawInput?: Record<string, unknown>
        locations?: unknown
        diffs?: unknown
      }
      toolCallId?: string
      toolName?: string
      toolTitle?: string
      toolKind?: string
      args?: Record<string, unknown>
      rawInput?: Record<string, unknown>
      locations?: unknown
      diffs?: unknown
      options?: AcpPermissionOption[]
    } | undefined
    // The agy session id is carried by the request itself, so the permission
    // request can be routed to the OpenCode session that owns the agy session.
    const agySessionID =
      typeof params?.sessionId === "string"
        ? params.sessionId
        : typeof params?.agySessionID === "string"
          ? params.agySessionID
          : undefined
    // A permission request without an agy session id cannot be routed.
    if (agySessionID === undefined) {
      this.onDiagnostic("warn", "ACP: permission request without agy session id")
      conn.respondPermissionCancelled(req.id)
      return
    }
    const openCodeSessionID = this.agyToOpenCodeSession.get(agySessionID)
    // An unmapped agy session may not execute tools: answer cancelled.
    if (openCodeSessionID === undefined) {
      this.onDiagnostic("warn", "ACP: permission request for unknown agy session", { agySessionID })
      conn.respondPermissionCancelled(req.id)
      return
    }
    const toolCall = params?.toolCall ?? {}
    const request: AcpPermissionRequest = {
      agySessionID,
      openCodeSessionID,
      toolName:
        typeof toolCall.name === "string"
          ? toolCall.name
          : typeof params?.toolName === "string"
            ? params.toolName
            : "",
      toolTitle:
        typeof toolCall.title === "string"
          ? toolCall.title
          : typeof params?.toolTitle === "string"
            ? params.toolTitle
            : undefined,
      toolKind:
        typeof toolCall.kind === "string"
          ? toolCall.kind
          : typeof params?.toolKind === "string"
            ? params.toolKind
            : undefined,
      args:
        toolCall.args !== undefined
          ? toolCall.args
          : toolCall.rawInput !== undefined
            ? toolCall.rawInput
            : params?.args !== undefined
              ? params.args
              : params?.rawInput,
      options: Array.isArray(params?.options) ? params.options : [],
    }
    const toolCallId =
      nonEmptyToolCallId(toolCall.toolCallId) ??
      nonEmptyToolCallId(toolCall.id) ??
      nonEmptyToolCallId(params?.toolCallId)
    // Record the pending permission target before waiting for the decision, so
    // a tool call/update for the same tool call that arrives mid-turn and
    // diverges from the approved target fails closed instead of being executed.
    const pendingForSession = this.pendingPermissions.get(agySessionID) ?? new Map()
    this.pendingPermissions.set(agySessionID, pendingForSession)
    pendingForSession.set(req.id, {
      reqId: req.id,
      target: normalizeToolTarget({
        toolKind: request.toolKind,
        toolName: request.toolName.length > 0 ? request.toolName : undefined,
        args: request.args,
        locations: toolCall.locations ?? params?.locations,
        diffs: toolCall.diffs ?? params?.diffs,
      }),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
    })
    let decision: AcpPermissionDecision
    try {
      decision = await this.waitForPermission(request)
    } catch {
      // A fault while waiting for the decision must never grant execution.
      decision = "cancel"
    }
    // The target-binding guard may already have answered cancelled for this
    // request (a diverging tool call arrived while the decision was pending).
    const pendingAfter = this.pendingPermissions.get(agySessionID)
    if (pendingAfter === undefined || !pendingAfter.has(req.id)) {
      return
    }
    pendingAfter.delete(req.id)
    if (pendingAfter.size === 0) {
      this.pendingPermissions.delete(agySessionID)
    }
    if (decision === "cancel") {
      conn.respondPermissionCancelled(req.id)
      return
    }
    const option = selectPermissionOption(request.options, decision)
    // No selectable option for the decision means cancellation.
    if (option === undefined) {
      conn.respondPermissionCancelled(req.id)
      return
    }
    conn.respondPermissionSelected(req.id, option.optionId)
  }

  /**
   * Wait for a permission decision while keeping the child's activity count
   * elevated so the idle timer does not close the connection mid-flight. The
   * wait is bounded by `PERMISSION_WAIT_MS`; a timed-out decision is answered
   * `cancelled`.
   */
  private async waitForPermission(request: AcpPermissionRequest): Promise<AcpPermissionDecision> {
    this.beginActivity()
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        this.permission.request(request),
        new Promise<AcpPermissionDecision>((resolve) => {
          timer = setTimeout(() => {
            this.permissionTimers.delete(timer!)
            this.onDiagnostic("warn", "ACP: permission wait bound exceeded; answering cancelled", {
              agySessionID: request.agySessionID,
              toolName: request.toolName,
              waitMs: this.permissionWaitMs,
            })
            resolve("cancel")
          }, this.permissionWaitMs)
          this.permissionTimers.add(timer)
        }),
      ])
    } finally {
      this.endActivity()
      // Clear this wait's own timer only: concurrent permission waits keep
      // their independent wait bounds.
      if (timer !== null) {
        clearTimeout(timer)
        this.permissionTimers.delete(timer)
      }
    }
  }

  private clearPermissionTimers(): void {
    for (const timer of this.permissionTimers) {
      clearTimeout(timer)
    }
    this.permissionTimers.clear()
  }

  /**
   * Answer an `elicitation/create` server request from the agy child through
   * the form gateway. Accept replies complete the question tool inside the
   * same turn; a cancelled form answers `cancel` (tool skipped); any error
   * (headless turn, denied permission, unsupported schema, timeout) answers a
   * JSON-RPC error so agy falls back to the numbered text question.
   */
  private async handleElicitationRequest(req: AcpServerRequest): Promise<void> {
    const conn = this.connection
    if (!conn) return
    if (!this.forms) {
      this.onDiagnostic("warn", "ACP: elicitation request with no form gateway wired")
      conn.failServerRequest(req.id, "elicitation is not available")
      return
    }
    const params = req.params as {
      sessionId?: string
      agySessionID?: string
      message?: string
      requestedSchema?: unknown
    } | undefined
    const agySessionID =
      typeof params?.sessionId === "string"
        ? params.sessionId
        : typeof params?.agySessionID === "string"
          ? params.agySessionID
          : undefined
    if (agySessionID === undefined) {
      this.onDiagnostic("warn", "ACP: elicitation request without agy session id")
      conn.failServerRequest(req.id, "elicitation request without agy session id")
      return
    }
    const openCodeSessionID = this.agyToOpenCodeSession.get(agySessionID)
    if (openCodeSessionID === undefined) {
      this.onDiagnostic("warn", "ACP: elicitation request for unknown agy session", { agySessionID })
      conn.failServerRequest(req.id, "unknown agy session")
      return
    }
    const headless = this.headlessByAgySession.get(agySessionID) === true
    const request: AcpElicitationRequest = {
      agySessionID,
      message: typeof params?.message === "string" ? params.message : "",
      requestedSchema:
        params !== undefined &&
        params.requestedSchema !== null &&
        typeof params.requestedSchema === "object"
          ? (params.requestedSchema as Record<string, unknown>)
          : {},
    }
    let result: AcpElicitationResult
    try {
      result = await this.forms.request(request, { openCodeSessionID, headless })
    } catch (error) {
      this.onDiagnostic("warn", "ACP: form gateway failed", {
        agySessionID,
        openCodeSessionID,
        error: String(error),
      })
      conn.failServerRequest(req.id, "elicitation failed")
      return
    }
    if (result.action === "accept") {
      conn.respondToServerRequest(req.id, { action: "accept", content: result.content })
      return
    }
    if (result.action === "cancel") {
      conn.respondToServerRequest(req.id, { action: "cancel" })
      return
    }
    conn.failServerRequest(req.id, result.message)
  }

  /**
   * Execute one turn: reject when the TOS or verification flags are set,
   * establish or reuse an agy session, deliver the prompt, classify any
   * account notices, commit the session map, persist the record, and return
   * the session id. Turns for the same OpenCode session id are serialised
   * through a per-session queue so they never interleave; turns for
   * different sessions stay concurrent. The queue entry is released in a
   * finally block so a failed turn never blocks later turns of the session.
   */
  /**
   * Start a turn and return a handle whose `done` promise settles when the
   * turn ends. Session establishment is awaited, so `startTurn` rejects when
   * the agy session cannot be established. The prompt is dispatched in the
   * background: `startTurn` resolves as soon as the session is established and
   * `conn.prompt` has been called, not when the turn completes. Every update
   * is pushed to `sink.onUpdate` as it arrives.
   *
   * Turns for the same OpenCode session id are serialised through a
   * per-session queue: the next turn waits for the previous turn's `done`, so
   * two prompts for one session never interleave inside a single agy session.
   * `beginActivity`/`endActivity` span the background prompt, so the idle
   * timer does not fire while a turn is streaming.
   */
  async startTurn(input: AcpTurnInput, sink: AcpTurnSink): Promise<AcpTurnHandle> {
    const flags = this.getFlags()
    if (flags.tosDisabled) {
      throw new Error(`${this.noticeMessage}${this.noticeAppealUrl ? " " + this.noticeAppealUrl : ""}`.trim())
    }
    if (flags.verificationRequired) {
      throw new Error(this.noticeMessage)
    }
    if (flags.licenseRequired) {
      throw new Error(`${this.noticeMessage}${this.noticeAppealUrl ? " " + this.noticeAppealUrl : ""}`.trim())
    }

    const queueKey = sessionKeyId(input.key)
    let previous = this.sessionQueues.get(queueKey) ?? Promise.resolve()

    let doneResolve!: (value: AcpTurnOutcome) => void
    let doneReject!: (reason: unknown) => void
    const done: Promise<AcpTurnOutcome> = new Promise((resolve, reject) => {
      doneResolve = resolve
      doneReject = reject
    })

    const started = previous.then(async () => {
      // One degrade-retry: when the first attempt fails with a resource
      // exhausted (429) rejection before any update reached the sink while the
      // session carried both the system-prompt append and mirrored MCP
      // servers, drop the append and retry once on a fresh session. agy 1.6.3
      // rejects that session shape from its backend with 429.
      let delivered = false
      const guardedSink: AcpTurnSink = {
        onUpdate: (update) => {
          delivered = true
          sink.onUpdate(update)
        },
      }
      const attempt: TurnAttempt = { appendPossible: false, mcpCount: 0 }

      // Wire the background prompt's completion to the handle's `done`
      // promise without awaiting it here: `startTurn` resolves at dispatch,
      // not at completion.
      const finish = (dispatch: TurnDispatch, isRetry: boolean): void => {
        dispatch.promptPromise.then(
          async (result) => {
            await this.commitTurn(
              input,
              dispatch.plan,
              dispatch.committed,
              dispatch.newDeltaModelId,
              dispatch.sessionId,
              result,
              dispatch.contents,
              dispatch.mcpServers,
            )
            doneResolve({ sessionId: dispatch.sessionId, modelId: input.modelId, result })
          },
          async (err) => {
            if (isRetry || !this.canDegradeOnResourceExhausted(err, attempt, delivered)) {
              doneReject(this.enrichTurnFailure(err))
              return
            }
            try {
              await this.degradeSystemPromptForResourceExhausted(queueKey)
              finish(await this.establishAndDispatch(input, guardedSink, attempt), true)
            } catch (retryErr) {
              doneReject(this.enrichTurnFailure(retryErr))
            }
          },
        ).catch((err) => doneReject(this.enrichTurnFailure(err)))
      }

      try {
        finish(await this.establishAndDispatch(input, guardedSink, attempt), false)
      } catch (err) {
        if (!this.canDegradeOnResourceExhausted(err, attempt, delivered)) throw err
        await this.degradeSystemPromptForResourceExhausted(queueKey)
        finish(await this.establishAndDispatch(input, guardedSink, attempt), true)
      }
    })

    const next = started.then(() => done)
    this.sessionQueues.set(queueKey, next)
    const clearQueue = (): void => {
      if (this.sessionQueues.get(queueKey) === next) {
        this.sessionQueues.delete(queueKey)
      }
    }
    next.then(clearQueue, clearQueue)

    await started
    return { done }
  }

  /**
   * Establish (or reuse) the agy session and dispatch the prompt without
   * awaiting its completion. Returns everything the caller needs to wire the
   * handle's `done` promise, plus the completion bookkeeping inputs.
   * `beginActivity` is called here and `endActivity` is called when the
   * returned `promptPromise` settles, so the idle timer is held off for the
   * whole background prompt.
   */
  private async establishAndDispatch(
    input: AcpTurnInput,
    sink: AcpTurnSink,
    attempt: TurnAttempt,
  ): Promise<TurnDispatch> {
    const conn = isPrimaryKey(input.key)
      ? await this.ensureConnection()
      : await this.ensureAuxiliaryConnection()
    const wasRespawned = this.connectionJustRespawned
    this.connectionJustRespawned = false

    let systemPromptSupported = false
    if (input.systemPrompt !== undefined && !this.systemPromptDegraded) {
      const cached = this.systemPromptAppendCache.get(conn)
      if (cached === null || cached === undefined) {
        const validation = await validateSystemPromptAppend(conn)
        this.systemPromptAppendCache.set(conn, validation)
        systemPromptSupported = validation.supported
        if (!validation.supported) {
          console.warn(
            "ACP: systemPrompt.append not supported by agy; degrading to no-append for this turn",
          )
        }
      } else {
        systemPromptSupported = cached.supported
      }
    }
    // Fresh sessions attach the append only when it is supported and not
    // already degraded; reused and forked sessions may carry it from when they
    // were established, so the same flag gates the degrade retry.
    attempt.appendPossible = systemPromptSupported

    const key = sessionKeyId(input.key)
    this.sessionOpenCodeIDs.set(key, input.key.openCodeSessionID)

    // Reasoning is stored in OpenCode and never replayed to agy: filter
    // reasoning parts from the outgoing contents before planning the turn and
    // before any fingerprint is computed (spec D7, 10).
    const contents = filterReasoningParts(input.contents)

    // Deid outbound injection: mask the system prompt and contents before any
    // plan or prompt is computed from them. An engine() throw propagates and
    // fails the turn before conn.prompt is dispatched (spec section 7).
    const deidTurn: { systemPrompt: string | undefined; contents: GeminiContent[] } = this.deid
      ? this.deid(input.systemPrompt, contents)
      : { systemPrompt: input.systemPrompt, contents }

    // Restore the persisted record so the plan uses the stored fingerprints and
    // agy session id instead of the in-memory map alone. Applies to primary and
    // auxiliary keys alike, each persisted under its own keyed id. A storage
    // failure degrades to a warning and the in-memory state.
    let persisted: AcpSessionRecord | undefined
    try {
      const record = await this.store.load(key)
      persisted = record
      if (record) {
        this.sessionMap.restore(key, record.agySessionID, record.modelID, record.fingerprints)
      }
    } catch (error) {
      this.onDiagnostic("warn", "ACP: failed to load persisted session record", {
        keyID: key,
        openCodeSessionID: input.key.openCodeSessionID,
        error: String(error),
      })
    }

    const plan = this.sessionMap.planTurn(key, deidTurn.contents)
    // Resolve the MCP list once per agy session; every session establishment
    // path in this turn reuses the same resolved list.
    const mcpServers = await this.resolvedMcpServers()
    attempt.mcpCount = mcpServers.length

    let sessionId: string
    let newDeltaModelId = ""
    let promptBlocks = plan.promptBlocks
    let committed = false
    try {
      if (plan.kind === "forkAndContinue") {
        const forked = await conn.forkSession(plan.forkFrom, this.cwd, mcpServers)
        sessionId = forked.sessionId
        newDeltaModelId = forked.models.currentModelId
        await conn.setModel(sessionId, input.modelId, forked.models.availableModels)
        await this.applyTurnConfig(conn, sessionId, input)
        // Deliberately do not commit here: the forked session only holds the
        // delivered prefix until the prompt settles. The full contents are
        // committed in commitTurn on success, so a failed prompt leaves the
        // mapping unchanged instead of advancing past an undelivered message.
      } else if (plan.kind === "replayFresh") {
        const info = await this.establishFreshSession(
          conn,
          this.cwd,
          deidTurn.systemPrompt,
          systemPromptSupported,
          mcpServers,
        )
        sessionId = info.sessionId
        newDeltaModelId = info.models.currentModelId
        await conn.setModel(sessionId, input.modelId, info.models.availableModels)
        await this.applyTurnConfig(conn, sessionId, input)
        if (plan.prefixBlocks.length > 0) {
          let replayNotice: string | null = null
          await conn.prompt(info.sessionId, plan.prefixBlocks, (update) => {
            // replay prefix: consume updates without emitting to the client,
            // but still classify account notices (spec 6.3)
            if (replayNotice !== null) return
            const noticeText = noticeTextFromUpdate(update)
            if (noticeText === undefined) return
            const notice = classifyNoticeText(noticeText)
            if (notice.kind !== "none" && notice.kind !== "security_warning") {
              replayNotice =
                notice.kind === "tos_disabled" && notice.appealUrl
                  ? `${notice.message} ${notice.appealUrl}`
                  : notice.message
            }
          })
          if (replayNotice !== null) {
            throw new Error(replayNotice)
          }
        }
        // Commit only the delivered prefix (the replayed transcript). The
        // current message is committed in commitTurn once the prompt settles.
        this.sessionMap.commitFresh(key, info.sessionId, info.models.currentModelId, deidTurn.contents.slice(0, -1))
      } else {
        const mapped = this.sessionMap.get(key)
        if (mapped && !wasRespawned) {
          sessionId = mapped.agySessionId
        } else if (mapped && wasRespawned) {
          // Rebuild the MCP list from the recorded server names against the
          // current catalog so a reload never re-sends stale definitions.
          const loadServers = await this.rebuiltMcpServers(persisted)
          try {
            const info = await conn.loadSession(
              mapped.agySessionId,
              this.cwd,
              // Replayed in-band notices (e.g. TOS text) must be classified,
              // not skipped — a non-none/non-security_warning notice throws
              // into the same enrichTurnFailure path (spec 6.3, section 8).
              (update) => {
                const noticeText = noticeTextFromUpdate(update)
                if (noticeText === undefined) return
                const notice = classifyNoticeText(noticeText)
                if (notice.kind === "none" || notice.kind === "security_warning") return
                throw new Error(
                  notice.kind === "tos_disabled" && notice.appealUrl
                    ? `${notice.message} ${notice.appealUrl}`
                    : notice.message,
                )
              },
              loadServers,
            )
            sessionId = info.sessionId
            await conn.setModel(sessionId, input.modelId, info.models.availableModels)
            await this.applyTurnConfig(conn, sessionId, input)
            newDeltaModelId = info.models.currentModelId
          } catch (err) {
            // An identity-level notice (tos, verification, auth) carried by
            // session/load is surfaced to the caller via enrichTurnFailure;
            // anything else is a transient load failure: remove the persisted
            // record, establish a fresh session, and replay the visible
            // transcript through the existing replay path (spec 7.4).
            if (classifyNoticeText(String(err)).kind !== "none") {
              throw this.enrichTurnFailure(err)
            }
            await this.store.remove(input.key.openCodeSessionID).catch((removeError) => {
              this.onDiagnostic(
                "warn",
                "ACP: failed to remove persisted session record after load failure",
                { openCodeSessionID: input.key.openCodeSessionID, error: String(removeError) },
              )
            })
            const info = await this.establishFreshSession(
              conn,
              this.cwd,
              deidTurn.systemPrompt,
              systemPromptSupported,
              mcpServers,
            )
            sessionId = info.sessionId
            await conn.setModel(sessionId, input.modelId, info.models.availableModels)
            await this.applyTurnConfig(conn, sessionId, input)
            newDeltaModelId = info.models.currentModelId
            if (deidTurn.contents.length > 0) {
              let replayNotice: string | null = null
              await conn.prompt(
                sessionId,
                geminiPartsToAcpBlocks(deidTurn.contents.slice(0, -1).flatMap((content) => content.parts)),
                (update) => {
                  if (replayNotice !== null) return
                  const noticeText = noticeTextFromUpdate(update)
                  if (noticeText === undefined) return
                  const notice = classifyNoticeText(noticeText)
                  if (notice.kind === "none" || notice.kind === "security_warning") return
                  replayNotice =
                    notice.kind === "tos_disabled" && notice.appealUrl
                      ? `${notice.message} ${notice.appealUrl}`
                      : notice.message
                },
              )
              if (replayNotice !== null) {
                throw new Error(replayNotice)
              }
            }
            const last = deidTurn.contents[deidTurn.contents.length - 1]
            promptBlocks = last ? geminiPartsToAcpBlocks(last.parts) : []
            // Commit only the delivered prefix (the replayed transcript). The
            // current message is committed in commitTurn once the prompt
            // settles, so a failed load/replay leaves the mapping unchanged.
            this.sessionMap.commitFresh(key, sessionId, info.models.currentModelId, deidTurn.contents.slice(0, -1))
            committed = true
          }
        } else {
          const info = await this.establishFreshSession(
            conn,
            this.cwd,
            deidTurn.systemPrompt,
            systemPromptSupported,
            mcpServers,
          )
          sessionId = info.sessionId
          await conn.setModel(sessionId, input.modelId, info.models.availableModels)
          await this.applyTurnConfig(conn, sessionId, input)
          newDeltaModelId = info.models.currentModelId
        }
      }
    } catch (err) {
      throw this.enrichTurnFailure(err)
    }
    // Record the agy session -> OpenCode session mapping so permission requests
    // for this agy session are routed to the right OpenCode session.
    this.agyToOpenCodeSession.set(sessionId, input.key.openCodeSessionID)

    if (isPrimaryKey(input.key)) {
      this.onDiagnostic("debug", "ACP session established", {
        agySessionID: sessionId,
        openCodeSessionID: input.key.openCodeSessionID,
      })
    }

    // Auxiliary turns enforce the S7 tool-free mechanism before any prompt is
    // delivered: the guard verifies/ensures the deny-all settings on the
    // auxiliary connection path. A guard failure rejects only this aux turn;
    // primary turns are unaffected and no prompt contents enter the guard.
    // A missing profile fails the guard closed with an explicit error rather
    // than an ungraceful TypeError inside the guard.
    if (!isPrimaryKey(input.key) && this.auxiliaryTools !== undefined) {
      if (input.profile === undefined) {
        throw new Error("auxiliary turn requires a profile")
      }
      await this.auxiliaryTools.prepare({ conn, sessionId, profile: input.profile })
    }

    this.beginActivity()
    this.headlessByAgySession.set(sessionId, input.headless === true)
    let failure: Error | null = null
    const promptPromise = (async (): Promise<AcpTurnResult> => {
      try {
        const result = await conn.prompt(sessionId, promptBlocks, (update) => {
          if (failure !== null) return
          // Approval target binding: while a permission request is pending for
          // this agy session, a tool_call/tool_call_update whose normalized
          // target diverges from the pending permission's target fails closed:
          // answer cancelled to the permission and drop the update so no
          // unapproved work is narrated (spec 7.1.1).
          const kind = String(update.update["sessionUpdate"] ?? "")
          if (kind === "tool_call" || kind === "tool_call_update") {
            const pendingForSession = this.pendingPermissions.get(sessionId)
            if (pendingForSession !== undefined && pendingForSession.size > 0) {
              const target = normalizeToolTarget(update.update)
              const updateToolCallId = toolCallIdFromUpdate(update.update)
              let cancelled = false
              for (const [pendingKey, pending] of [...pendingForSession]) {
                if (updateToolCallId !== undefined && pending.toolCallId !== undefined) {
                  // Identity known on both sides: only the same tool call is
                  // bound to this permission; updates for sibling calls in a
                  // parallel batch are unrelated.
                  if (updateToolCallId !== pending.toolCallId) continue
                  if (targetsEqual(pending.target, target)) continue
                  conn.respondPermissionCancelled(pending.reqId)
                  pendingForSession.delete(pendingKey)
                  cancelled = true
                  continue
                }
                // Identity unavailable on at least one side. A target that
                // matches a pending permission is that permission's own tool
                // call; a diverging update matches no pending target and
                // cannot be attributed to a sibling, so it fails closed.
                if (
                  [...pendingForSession.values()].some((pendingEntry) =>
                    targetsEqual(pendingEntry.target, target),
                  )
                ) {
                  continue
                }
                conn.respondPermissionCancelled(pending.reqId)
                pendingForSession.delete(pendingKey)
                cancelled = true
              }
              if (pendingForSession.size === 0) {
                this.pendingPermissions.delete(sessionId)
              }
              if (cancelled) {
                return // fail the tool part: no narration of unapproved work
              }
            }
            // Headless `ask_question`: agy carries the question as a tool_call
            // alongside an `elicitation/create`. The plugin declines the
            // elicitation (headless turns never show a form), but agy 1.6.0 can
            // leave the tool call pending and hang the turn waiting for a
            // result. Answer it via a client-to-server session/update
            // (tool_call_update, completed) so agy proceeds past the tool call
            // and falls back to the numbered text question instead of hanging.
            if (this.headlessByAgySession.get(sessionId) === true) {
              const name =
                typeof update.update["name"] === "string" ? update.update["name"] : undefined
              const title =
                typeof update.update["title"] === "string" ? update.update["title"] : undefined
              const toolCallId =
                typeof update.update["toolCallId"] === "string" ? update.update["toolCallId"] : undefined
              if ((name === "ask_question" || title === "ask_question") && toolCallId !== undefined) {
                conn.notifyToolCallUpdate(sessionId, toolCallId)
              }
            }
          }
          const noticeText = noticeTextFromUpdate(update)
          if (noticeText !== undefined) {
            // A soft failure returned as assistant text (e.g. an invalid
            // compaction threshold) is rejected as an agy/plugin error and is
            // never synthesized as model text (spec 7.3).
            const softFailure = detectSoftFailure(noticeText)
            if (softFailure !== undefined) {
              failure = new Error(`agy soft failure: ${softFailure.message}`)
              return
            }
            const notice = classifyNoticeText(noticeText)
            if (notice.kind !== "none") {
              this.onNotice?.(notice)
            }
            if (notice.kind !== "none" && notice.kind !== "security_warning") {
              // tos_disabled and license_required -> flag + invalidateAll;
              // verification_required -> verificationRequired only;
              // auth_failure -> invalidateAll WITHOUT any flag.
              if (notice.kind === "tos_disabled" || notice.kind === "license_required") {
                this.markFlagged(notice.kind === "license_required" ? "licenseRequired" : "tosDisabled")
                this.noticeMessage = notice.message
                this.noticeAppealUrl = notice.appealUrl ?? ""
                this.invalidateAllSessions()
              } else if (notice.kind === "verification_required") {
                this.markFlagged("verificationRequired")
                this.noticeMessage = notice.message
              } else if (notice.kind === "auth_failure") {
                this.invalidateAllSessions()
              }
              const msg =
                (notice.kind === "tos_disabled" || notice.kind === "license_required") && notice.appealUrl
                  ? `${notice.message} ${notice.appealUrl}`
                  : notice.message
              failure = new Error(msg)
              return
            }
          }
          sink.onUpdate(update)
        })
        if (failure !== null) throw failure
        return result
      } finally {
        this.headlessByAgySession.delete(sessionId)
        this.endActivity()
      }
    })()

    return { sessionId, plan, committed, newDeltaModelId, contents: deidTurn.contents, mcpServers, promptPromise }
  }

  /**
   * Commit the session map and persist the record after a background prompt
   * completes successfully. Mirrors the post-prompt bookkeeping of the former
   * synchronous `turn` entry point.
   */
  private async commitTurn(
    input: AcpTurnInput,
    plan: TurnPlan,
    committed: boolean,
    newDeltaModelId: string,
    sessionId: string,
    result: AcpTurnResult,
    contents: GeminiContent[],
    mcpServers: AcpMcpServer[],
  ): Promise<void> {
    const key = sessionKeyId(input.key)
    if (plan.kind === "delta" && !committed) {
      const mapped = this.sessionMap.get(key)
      if (mapped) {
        const sentCount = (plan as { sentCount: number }).sentCount
        this.sessionMap.commitDelta(key, mapped, contents.slice(sentCount))
      } else {
        this.sessionMap.commitFresh(key, sessionId, newDeltaModelId, contents)
      }
    } else {
      // Establishment paths (forkAndContinue, replayFresh) and the committed
      // respawned-load replay committed only the delivered prefix before the
      // prompt. The full contents are now in the agy session, so commit them
      // on success. A prompt failure never reaches this branch, so the mapping
      // is left unchanged or invalidated, never advanced with an undelivered
      // message.
      this.sessionMap.commitFresh(key, sessionId, newDeltaModelId, contents)
    }

    // Persist the record after every successful turn, primary and auxiliary
    // alike, each keyed by its own session key id. A storage failure degrades
    // to a warning and keeps the in-memory state.
    const mapped = this.sessionMap.get(key)
    if (mapped) {
      const record: AcpSessionRecord = {
        v: 1,
        keyID: key,
        openCodeSessionID: input.key.openCodeSessionID,
        agySessionID: mapped.agySessionId,
        modelID: mapped.modelId,
        fingerprints: [...mapped.fingerprints],
        // Only server names and the signature are persisted: environment
        // values, headers, and URLs never reach plugin storage.
        mcpServers: mcpServers.map((server) => server.name),
        mcpSignature: mcpSignature(mcpServers),
        updatedAt: new Date().toISOString(),
      }
      try {
        await this.store.save(record)
      } catch (error) {
        this.onDiagnostic("warn", "ACP: failed to persist session record", {
          keyID: key,
          openCodeSessionID: input.key.openCodeSessionID,
          error: String(error),
        })
        throw error
      }
    }
  }

  forgetSession(openCodeSessionID: string, scope: "all" | AcpRequestKind = "all"): void {
    const keys: string[] = []
    if (scope === "all") {
      keys.push(sessionKeyId({ kind: "primary", openCodeSessionID }))
      keys.push(sessionKeyId({ kind: "aux", openCodeSessionID, requestKind: "title" }))
      keys.push(sessionKeyId({ kind: "aux", openCodeSessionID, requestKind: "compaction" }))
      keys.push(sessionKeyId({ kind: "aux", openCodeSessionID, requestKind: "generate" }))
    } else if (scope === "primary") {
      keys.push(sessionKeyId({ kind: "primary", openCodeSessionID }))
    } else {
      keys.push(sessionKeyId({ kind: "aux", openCodeSessionID, requestKind: scope }))
    }
    for (const key of keys) {
      const mapped = this.sessionMap.get(key)
      if (mapped !== undefined) {
        this.appliedConfig.delete(mapped.agySessionId)
      }
      this.sessionMap.delete(key)
      this.sessionOpenCodeIDs.delete(key)
    }
    void this.forms?.cancelAll(openCodeSessionID).catch((error) => {
      this.onDiagnostic("warn", "ACP: failed to cancel pending forms", {
        openCodeSessionID,
        error: String(error),
      })
    })
    for (const key of keys) {
      void this.store.remove(key).catch((error) => {
        this.onDiagnostic("warn", "ACP: failed to remove persisted session record", {
          keyID: key,
          error: String(error),
        })
      })
    }
  }

  /**
   * Invalidate every mapped session: identity-level notices (tos_disabled,
   * auth_failure) mean no stale agy session may survive an account boundary,
   * so the in-memory map and every persisted record are dropped. Record
   * removal failures log a warning and are otherwise ignored.
   */
  private invalidateAllSessions(): void {
    this.sessionMap.invalidateAll()
    for (const keyID of this.sessionOpenCodeIDs.keys()) {
      void this.store.remove(keyID).catch((error) => {
        this.onDiagnostic("warn", "ACP: failed to remove persisted session record after invalidation", {
          keyID,
          error: String(error),
        })
      })
    }
    this.sessionOpenCodeIDs.clear()
    // Identity-level invalidation drops every agy session of this connection,
    // so no stale per-session config tracking may survive it.
    this.appliedConfig.clear()
  }

  /**
   * Resolve the MCP server list once per agy session (per connection). The
   * result is cached until the child respawns. A catalog failure must not
   * fail the turn: a warning is logged and an empty list is used, so the turn
   * proceeds without MCP servers.
   */
  private async resolvedMcpServers(): Promise<AcpMcpServer[]> {
    if (this.mcpServersCache !== null) return this.mcpServersCache
    const start = Date.now()
    let servers: AcpMcpServer[]
    try {
      servers = await this.mcp.list()
    } catch (error) {
      const elapsed = Date.now() - start
      this.onDiagnostic("warn", "ACP: failed to resolve MCP servers from the catalog", {
        source: "catalog",
        error: String(error),
        elapsedMs: elapsed,
      })
      servers = []
    }
    this.mcpServersCache = servers
    return servers
  }

  /**
   * Rebuild the MCP list for `session/load` from the recorded server names
   * against the current catalog. Logs a warning for a recorded name that no
   * longer exists and when the rebuilt signature differs from the recorded
   * one. Environment values, headers and URLs are never logged.
   */
  private async rebuiltMcpServers(record: AcpSessionRecord | undefined): Promise<AcpMcpServer[]> {
    const all = await this.resolvedMcpServers()
    const names = record?.mcpServers ?? []
    const servers = all.filter((server) => names.includes(server.name))
    for (const name of names) {
      if (!servers.some((server) => server.name === name)) {
        this.onDiagnostic(
          "warn",
          `ACP: recorded MCP server "${name}" is no longer in the catalog; omitting it`,
        )
      }
    }
    if (record && mcpSignature(servers) !== record.mcpSignature) {
      this.onDiagnostic("warn", "ACP: rebuilt MCP server list differs from the persisted signature")
    }
    return servers
  }

  /**
   * Call this for the duration of an active operation so the idle timer does
   * not fire mid-flight. Every begin must be matched by an end. Idle only
   * fires once activityCount returns to 0.
   */
  beginActivity(): void {
    this.activityCount += 1
    this.armIdleTimer()
  }

  endActivity(): void {
    if (this.activityCount > 0) {
      this.activityCount -= 1
    }
    if (this.activityCount === 0) {
      this.armIdleTimer()
    }
  }

  async close(): Promise<void> {
    this.removeIsolatedDir()
    if (this.connection !== null) {
      try {
        await this.connection.close()
        this.onDiagnostic("debug", "ACP child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP child close failed", {
          error: String(error),
        })
      }
      this.connection = null
    }
    this.releaseSlot()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearIdleTimer()
    this.clearPermissionTimers()
    this.spawnPromise = null
    this.auxiliarySpawnPromise = null
    if (this.forms) {
      for (const openCodeSessionID of this.sessionOpenCodeIDs.values()) {
        await this.forms.cancelAll(openCodeSessionID).catch((error) => {
          this.onDiagnostic("warn", "ACP: failed to cancel pending forms on dispose", {
            openCodeSessionID,
            error: String(error),
          })
        })
      }
    }
    this.removeIsolatedDir()
    if (this.connection !== null) {
      try {
        await this.connection.close()
        this.onDiagnostic("debug", "ACP child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP child close failed", {
          error: String(error),
        })
      }
      this.connection = null
    }
    if (this.auxiliaryConnection !== null) {
      try {
        await this.auxiliaryConnection.close()
        this.onDiagnostic("debug", "ACP auxiliary child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP auxiliary child close failed", {
          error: String(error),
        })
      }
      this.auxiliaryConnection = null
    }
    this.releaseSlot()
    this.releaseAuxiliarySlot()
    // The connections (and every agy session they held) are disposed, so drop
    // all per-session config tracking.
    this.appliedConfig.clear()
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.onIdle()
    }, this.config.idleMs)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private onIdle(): void {
    if (this.activityCount > 0) {
      this.armIdleTimer()
      return
    }
    this.clearIdleTimer()
    if (this.connection !== null) {
      void this.close()
    }
  }

  private removeIsolatedDir(): void {
    if (this.isolatedDir === null) return
    const dir = this.isolatedDir
    this.isolatedDir = null
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore a missing directory
    }
  }

  private fsExistsDir(path: string): boolean {
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  }

  /** Release the slot held by this connection, exactly once, idempotently. */
  private releaseSlot(): void {
    if (this.slot !== null) {
      this.slot.release()
      this.slot = null
    }
  }

  private async spawnConnection(): Promise<AcpConnection> {
    // Acquire a child slot before spawning; it is released on every exit path
    // (spawn failure, dispose, idle close, unexpected child exit) so the
    // queue can never deadlock.
    const slot = await this.registry.acquire()
    if (this.disposed) {
      slot.release()
      throw new Error("runtime disposed")
    }
    this.slot = slot
    try {
      let geminiDir: string | undefined
      switch (this.config.mcpScope) {
        case "managed":
          geminiDir = managedGeminiDir()
          // The managed directory is persistent: it is created on spawn and is
          // never deleted on dispose or idle close, so agy conversation state
          // and the mirrored MCP registry survive across sessions.
          mkdirSync(geminiDir, { recursive: true })
          this.onDiagnostic("debug", `ACP managed gemini dir: ${geminiDir}`)
          break
        case "inherit":
          geminiDir = undefined
          break
        case "custom":
          if (!this.fsExistsDir(this.config.geminiDir)) {
            throw new Error(
              `acp_gemini_dir does not exist or is not a directory: "${this.config.geminiDir}"`,
            )
          }
          geminiDir = this.config.geminiDir
          this.onDiagnostic("debug", `ACP gemini dir: ${this.config.geminiDir}`)
          break
        case "isolated":
          geminiDir = mkdtempSync(join(tmpdir(), "agy-acp-gemini-"))
          this.isolatedDir = geminiDir
          break
      }
      const opts: AcpConnectionOptions = {
        command: this.config.agyPath,
        minVersion: this.config.minVersion,
        cwd: this.cwd,
        sandbox: this.config.sandbox,
        autoApprove: this.config.autoApprove,
        geminiDir,
        disableTelemetry: this.config.disableTelemetry,
        // The profile-specific spawn env (HOME set to the profile home,
        // credential variables stripped) is used as-is; real HOME is never
        // merged back in.
        env: this.config.spawnEnv,
        onDiagnostic: this.onDiagnostic,
        spawnProcess: this.spawnProcess,
        onServerRequest: (req) => void this.handleServerRequest(req),
        inboundTransform: this.inboundTransform,
      }
      const connection = await AcpConnection.spawn(opts)
      this.spawnPromise = null
      if (this.disposed) {
        void connection.close()
        this.removeIsolatedDir()
        this.releaseSlot()
        this.connection = null
        throw new Error("runtime disposed")
      }
      this.connection = connection
      this.connectionJustRespawned = true
      this.mcpServersCache = null
      // A fresh connection carries fresh agy sessions, so no config tracking
      // from the previous connection may survive it.
      this.appliedConfig.clear()
      this.activityCount = 0
      this.armIdleTimer()
      connection.process.exited().then(() => {
        this.removeIsolatedDir()
        this.releaseSlot()
        this.connection = null
        // The child died and every agy session of this connection died with it;
        // drop all per-session config tracking.
        this.appliedConfig.clear()
      })
      return connection
    } catch (err) {
      this.spawnPromise = null
      this.removeIsolatedDir()
      this.releaseSlot()
      throw err
    }
  }

  /**
   * Lazily spawn (or reuse) the dedicated auxiliary agy connection for this
   * profile stack. Mirrors `spawnConnection` but uses this stack's
   * `auxGeminiDir` as `--gemini-dir` and answers every server-side permission
   * or elicitation request cancelled, because auxiliary sessions must never
   * execute tools or be approved on the wire (S7 defense-in-depth).
   */
  private async spawnAuxiliaryConnection(): Promise<AcpConnection> {
    const slot = await this.registry.acquire()
    if (this.disposed) {
      slot.release()
      throw new Error("runtime disposed")
    }
    this.auxiliarySlot = slot
    try {
      const opts: AcpConnectionOptions = {
        command: this.config.agyPath,
        minVersion: this.config.minVersion,
        cwd: this.cwd,
        sandbox: this.config.sandbox,
        autoApprove: this.config.autoApprove,
        geminiDir: this.auxGeminiDir,
        disableTelemetry: this.config.disableTelemetry,
        // The profile-specific spawn env (HOME set to the profile home,
        // credential variables stripped) is used as-is; real HOME is never
        // merged back in.
        env: this.config.spawnEnv,
        onDiagnostic: this.onDiagnostic,
        spawnProcess: this.spawnProcess,
        onServerRequest: (req) => void this.handleAuxiliaryServerRequest(req),
        inboundTransform: this.inboundTransform,
      }
      const connection = await AcpConnection.spawn(opts)
      this.auxiliarySpawnPromise = null
      if (this.disposed) {
        void connection.close()
        this.releaseAuxiliarySlot()
        this.auxiliaryConnection = null
        throw new Error("runtime disposed")
      }
      this.auxiliaryConnection = connection
      this.connectionJustRespawned = true
      // A fresh connection carries fresh agy sessions, so no config tracking
      // from the previous connection may survive it.
      this.appliedConfig.clear()
      connection.process.exited().then(() => {
        this.auxiliaryConnection = null
        this.releaseAuxiliarySlot()
        // The child died and every agy session of this connection died with it;
        // drop all per-session config tracking.
        this.appliedConfig.clear()
      })
      return connection
    } catch (err) {
      this.auxiliarySpawnPromise = null
      this.releaseAuxiliarySlot()
      throw err
    }
  }

  /** Release the auxiliary connection's registry slot, exactly once, idempotently. */
  private releaseAuxiliarySlot(): void {
    if (this.auxiliarySlot !== null) {
      this.auxiliarySlot.release()
      this.auxiliarySlot = null
    }
  }

  /**
   * Answer a server-to-client request arriving on the auxiliary connection.
   * Deny-all means agy should not ask and the plugin must never approve on aux:
   * permission requests are answered cancelled and elicitation is unavailable.
   */
  private async handleAuxiliaryServerRequest(req: AcpServerRequest): Promise<void> {
    const conn = this.auxiliaryConnection
    if (!conn) return
    if (req.method === "session/request_permission") {
      conn.respondPermissionCancelled(req.id)
      return
    }
    if (req.method === "elicitation/create") {
      conn.failServerRequest(req.id, "elicitation is not available on auxiliary sessions")
      return
    }
    conn.failServerRequest(req.id, "method not found")
  }

  /**
   * Classify a turn-step failure (session establishment or prompt rejection)
   * through the dialect, apply the account-state contract (spec 6.3), and
   * return the error to rethrow. Identity signals invalidate the session map
   * so no stale agy session survives an account boundary; tos/verification
   * kinds persist their flags. No retry.
   */
  private enrichTurnFailure(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err)
    const notice = classifyNoticeText(message)
    if (notice.kind !== "none") {
      this.onNotice?.(notice)
    }
    if (notice.kind === "tos_disabled" || notice.kind === "license_required") {
      this.markFlagged(notice.kind === "license_required" ? "licenseRequired" : "tosDisabled")
      this.invalidateAllSessions()
    } else if (notice.kind === "verification_required") {
      this.markFlagged("verificationRequired")
    } else if (notice.kind === "auth_failure") {
      this.invalidateAllSessions()
    }
    const appeal =
      (notice.kind === "tos_disabled" || notice.kind === "license_required") && notice.appealUrl
        ? ` ${notice.appealUrl}`
        : ""
    return new Error(`${message}${appeal}`)
  }

  /**
   * True when a failed turn may be retried once with the system-prompt append
   * dropped: nothing has been streamed to the sink yet, the session carried
   * both the append and mirrored MCP servers, no degrade has happened yet, and
   * the failure is a resource-exhausted (429) rejection. agy 1.6.3 rejects
   * sessions created with that combination from its backend; sessions without
   * either half are unaffected and a genuine quota error without the append
   * keeps failing without a retry.
   */
  private canDegradeOnResourceExhausted(
    err: unknown,
    attempt: TurnAttempt,
    delivered: boolean,
  ): boolean {
    if (delivered || this.systemPromptDegraded) return false
    if (!attempt.appendPossible || attempt.mcpCount === 0) return false
    const message = err instanceof Error ? err.message : String(err)
    return (
      classifyNoticeText(message).kind === "quota_exhausted" ||
      /resource[\s_-]?exhausted|\(code 429\)|HTTP 429\b/i.test(message)
    )
  }

  /**
   * Turn off the system-prompt append for the runtime and drop the failed
   * session so the retry establishes a fresh, append-free session with the
   * same MCP mirror.
   */
  private async degradeSystemPromptForResourceExhausted(keyID: string): Promise<void> {
    this.systemPromptDegraded = true
    const mapped = this.sessionMap.get(keyID)
    this.sessionMap.delete(keyID)
    if (mapped !== undefined) {
      this.appliedConfig.delete(mapped.agySessionId)
    }
    this.onDiagnostic(
      "warn",
      "ACP: resource exhausted with systemPrompt.append and mirrored MCP servers; retrying once without the append",
      { keyID },
    )
    try {
      await this.store.remove(keyID)
    } catch (error) {
      this.onDiagnostic("warn", "ACP: failed to remove persisted session record after resource exhaustion", {
        keyID,
        error: String(error),
      })
    }
  }

  /**
   * Apply per-turn session config options to an agy session: `thought_level`
   * from the selected variant's tier (`input.thoughtLevel`), falling back to
   * the configured `acp_thought_level` only when the variant carries none, and
   * `mode` through the same mechanism. When neither source provides a value,
   * nothing is sent and agy's own default applies.
   *
   * The last applied values are tracked per agy session id, so only the diff
   * is sent: a reused session switching variant mid-session receives exactly
   * one `session/set_config_option` on the next turn. A rejection never fails
   * the turn; the rejected value's tracking entry is cleared so the next turn
   * retries it.
   */
  private async applyTurnConfig(
    conn: AcpConnection,
    sessionId: string,
    input: { thoughtLevel?: string; mode?: string },
  ): Promise<void> {
    const previous = this.appliedConfig.get(sessionId)
    const pending: Array<{ configId: string; value: string }> = []
    const effectiveThoughtLevel = input.thoughtLevel ?? this.config.acp_thought_level
    if (effectiveThoughtLevel !== undefined && previous?.thoughtLevel !== effectiveThoughtLevel) {
      pending.push({ configId: "thought_level", value: effectiveThoughtLevel })
    }
    if (input.mode !== undefined && previous?.mode !== input.mode) {
      pending.push({ configId: "mode", value: input.mode })
    }
    if (pending.length === 0) return
    const now: { thoughtLevel?: string; mode?: string } = { ...previous }
    try {
      for (const { configId, value } of pending) {
        await conn.setConfigOption(sessionId, configId, value)
        if (configId === "thought_level") {
          now.thoughtLevel = value
        } else {
          now.mode = value
        }
      }
    } catch (error) {
      this.onDiagnostic(
        "warn",
        "ACP: failed to apply thought_level to agy session; agy's default applies for this turn",
        { agySessionID: sessionId, error: String(error) },
      )
      // Clear the rejected value(s) so the next turn retries them instead of
      // silently treating them as applied.
      for (const { configId } of pending) {
        if (configId === "thought_level") {
          now.thoughtLevel = undefined
        } else {
          now.mode = undefined
        }
      }
    }
    this.appliedConfig.set(sessionId, now)
  }

  /**
   * Establish a fresh agy session, attaching the OpenCode system prompt via
   * `session/new` params `_meta: { antigravity: { systemPrompt: { append:
   * <text>} } }` when the probe says supported (spec D7, section 8). A
   * rejection of that session/new degrades ONCE to a plain session/new
   * without append plus a one-time warning; subsequent sessions skip the
   * attach.
   */
  private async establishFreshSession(
    conn: AcpConnection,
    cwd: string,
    systemPrompt: string | undefined,
    systemPromptSupported: boolean,
    mcpServers: AcpMcpServer[],
  ): Promise<AcpSessionInfo> {
    const meta =
      systemPromptSupported && systemPrompt !== undefined && !this.systemPromptDegraded
        ? { antigravity: { systemPrompt: { append: systemPrompt } } }
        : undefined
    try {
      return await conn.newSession(cwd, meta, mcpServers)
    } catch (err) {
      if (meta !== undefined && !this.systemPromptDegraded) {
        this.systemPromptDegraded = true
        console.warn(
          "ACP: systemPrompt.append rejected by agy; degrading to no-append for this conversation",
        )
        return await conn.newSession(cwd, undefined, mcpServers)
      }
      throw err
    }
  }
}

/**
 * The initialize capability `_meta.antigravity.systemPrompt.append` is the
 * only non-polluting signal agy gives for append support (probe-verified on
 * 1.5.29: initialize advertises it under agentCapabilities._meta). The exact
 * attachment point stays a live-probe open item; "session-new-param" is the
 * assumed shape. A billed prompt-based probe is deliberately avoided.
 */
export async function validateSystemPromptAppend(
  conn: { initialize: AcpInitializeInfo },
): Promise<{ supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" }> {
  const caps = conn.initialize.agentCapabilities as {
    _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } }
  }
  const supported = caps._meta?.antigravity?.systemPrompt?.append === true
  return { supported, shape: supported ? "session-new-param" : "unsupported" }
}

/**
 * The normalized target of an agy tool call, used for approval target binding.
 * `kind`/`name` identify the operation; `locations`, `rawInput` and `diffs`
 * carry the operation's arguments so any mutation of an approved call is
 * detected.
 */
export interface ToolTarget {
  kind?: string
  name?: string
  locations?: unknown
  rawInput?: unknown
  diffs?: unknown
}

/**
 * Reduce an agy permission request or tool call notification to a comparable
 * target. Permission requests expose `toolKind`/`toolName`/`args`; tool call
 * notifications may also expose `kind`/`name`/`locations`/`rawInput`/`diffs`.
 */
function normalizeToolTarget(source: {
  toolKind?: unknown
  toolName?: unknown
  kind?: unknown
  name?: unknown
  args?: unknown
  rawInput?: unknown
  locations?: unknown
  diffs?: unknown
}): ToolTarget {
  const kind =
    typeof source.toolKind === "string"
      ? source.toolKind
      : typeof source.kind === "string"
        ? source.kind
        : undefined
  const name =
    typeof source.toolName === "string"
      ? source.toolName
      : typeof source.name === "string"
        ? source.name
        : undefined
  const rawInput =
    typeof source.rawInput === "object" && source.rawInput !== null
      ? source.rawInput
      : typeof source.args === "object" && source.args !== null
        ? source.args
        : undefined
  return { kind, name, locations: source.locations, rawInput, diffs: source.diffs }
}

function nonEmptyToolCallId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function toolCallIdFromUpdate(update: Record<string, unknown>): string | undefined {
  return nonEmptyToolCallId(update["toolCallId"] ?? update["id"])
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * True when two tool targets are identical. Any field difference (including a
 * field present on only one side) means the targets diverge.
 */
function targetsEqual(a: ToolTarget, b: ToolTarget): boolean {
  return (
    a.kind === b.kind &&
    a.name === b.name &&
    jsonEqual(a.locations, b.locations) &&
    jsonEqual(a.rawInput, b.rawInput) &&
    jsonEqual(a.diffs, b.diffs)
  )
}

