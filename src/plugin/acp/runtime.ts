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
 *     startTurn() -> establishAndDispatch() (ensureConnection, planTurn
 *     including freshCompaction at leading compaction checkpoints,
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
 *     beginActivity()/endActivity() (idle accounting), AcpSessionMap planner
 *     (delta, replayFresh, freshCompaction).
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import type {
  AcpInitializeInfo,
  AcpModelInfo,
  AcpPermissionOption,
  AcpServerRequest,
  AcpSessionInfo,
  AcpTurnResult,
  AcpUpdate,
} from "./types"
import { AcpConnection, type AcpConnectionOptions } from "./connection"
import type { SpawnAcpProcess } from "./connection"
import {
  AcpSessionMap,
  AGY_MAX_PROMPT_BYTES,
  COMPACTION_CHECKPOINT_TAG,
  fingerprintForVersion,
  geminiPartsToAcpBlocks,
  isCompactionCheckpoint,
  MAX_PREFIX_CHUNKS,
  planChunkedPrefix,
  totalTextBytes,
} from "./session-map"
import type { AcpSessionCheckpoint, FingerprintVersion, GeminiContent, TurnPlan } from "./session-map"
import { estimatePromptTokens } from "./turn-usage"
import { classifyNoticeText, type AcpNotice, type AcpNoticeKind } from "./dialect"
import { selectPermissionOption } from "./permission-map"
import { analyzeWorkspaceRuleDedupe, filterReasoningParts } from "./prompt-policy"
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
  CompactionEpochSignal,
  FormGateway,
  McpCatalog,
  PermissionGateway,
  SessionCacheReason,
  SessionCacheState,
  SessionCacheStateUpdate,
  SessionIdentity,
  SessionStore,
} from "./ports"
import { isPrimaryKey, normalizeSessionCacheUpdate, sessionKeyId } from "./ports"
import { mcpSignature } from "./mcp-mirror"
import type { AuxiliaryToolGuard } from "./aux-guard"
import type { VerifiedWindow } from "./verified-window"
import type { ProfileInfo } from "../profiles/service"
import { managedGeminiDir } from "../config/schema"
import { buildBridgeEntry } from "../expose/bridge"
import { normalizeAllowlist } from "../expose/aggregator"
import {
  HARD_DENYLIST,
  expandAllowlistTokens,
  isHardDenylisted,
  isToolAllowlisted,
} from "../expose/allowlist"
import { nonEmptyString } from "../expose/guards"

/**
 * Maximum time the runtime waits for a permission decision before answering
 * `cancelled`. Bound so a stalled gateway cannot hold an agy turn open
 * indefinitely.
 */
export const PERMISSION_WAIT_MS = 30_000

/**
 * Maximum time (ms) a replayFresh or load-fallback prefix prompt may run
 * before being cancelled and rejected so a stalled replay cannot hang turns.
 */
export const REPLAY_TIMEOUT_MS = 60_000

/**
 * Default delay (ms) before retrying a transient cold-start `session/load`
 * failure once. Injectable via `AcpRuntimeOptions.loadRetryDelayMs` for tests.
 */
export const LOAD_RETRY_DELAY_MS = 500

/**
 * Default inactivity TTL (ms) for Claude models before a warm primary session
 * is marked cold (reason: "ttl"), matching Anthropic's 5-minute cache TTL.
 */
export const DEFAULT_CLAUDE_CACHE_TTL_MS = 5 * 60_000

/**
 * Default inactivity TTL (ms) for Gemini models before a warm primary session
 * is marked cold (reason: "ttl"), matching Gemini's server-side implicit/explicit
 * cache lifetime (empirically ~97% hit rate through 60 minutes).
 */
export const DEFAULT_GEMINI_CACHE_TTL_MS = 60 * 60_000

/**
 * Resolve the cache inactivity TTL (ms) for a session's last committed model.
 * An explicit `overrideMs` (including `0` to disable TTL expiry) always wins;
 * otherwise Claude models use 5 minutes and Gemini models use 60 minutes.
 */
export function resolveCacheTtlMs(modelId: string | undefined, overrideMs?: number): number {
  if (overrideMs !== undefined) return overrideMs
  if (modelId !== undefined && /^claude\b/i.test(modelId)) {
    return DEFAULT_CLAUDE_CACHE_TTL_MS
  }
  return DEFAULT_GEMINI_CACHE_TTL_MS
}

/**
 * Suffix appended to warm in-place compaction prompts to instruct agy not to
 * invoke any tools (layer 1 of the three-layer tool-free guardrail).
 */
export const IN_PLACE_NO_TOOLS_NOTE = "Respond directly from the conversation above. Do not call any tools."

function chunkAckFooter(index: number, total: number): string {
  return `\n\n[Context chunk ${index}/${total} for the upcoming request. Do not call any tools and do not answer or summarize yet. Reply only: ACK]`
}

function isBenchingNoticeKind(kind: AcpNoticeKind): boolean {
  return kind === "tos_disabled" || kind === "verification_required" || kind === "license_required"
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function createAbortError(message = "ACP request aborted"): Error {
  const err = new Error(message)
  err.name = "AbortError"
  return err
}

interface NoticeCandidate {
  text: string
  notice: AcpNotice
}

/**
 * Extract and classify notice-relevant text from a session/update
 * notification: agent_message_chunk content text, or a string `notice` field.
 * Undefined when the update carries neither. Shared by live turns and prefix
 * replay so both paths classify account notices identically (spec 6.3).
 * Agent message chunks use the strict in-band classifier because they also
 * carry ordinary assistant prose and code.
 */
function noticeCandidateFromUpdate(update: AcpUpdate): NoticeCandidate | undefined {
  const kind = String(update.update["sessionUpdate"] ?? "")
  if (kind === "agent_message_chunk") {
    const content = update.update["content"]
    if (content && typeof content === "object") {
      const text = (content as { text?: unknown }).text
      if (typeof text === "string") {
        return { text, notice: classifyNoticeText(text, "agent_message") }
      }
    }
    return undefined
  }
  if (typeof update.update["notice"] === "string") {
    const text = update.update["notice"] as string
    return { text, notice: classifyNoticeText(text, "structured") }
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
  // Invoked whenever session/new, session/load, or session/fork returns a
  // non-empty availableModels list. Fail-open: callback errors never fail turns.
  onAvailableModels?: (models: readonly AcpModelInfo[]) => void
  // Per-model verified-window storage (spec 7.1.1). When present, the runtime
  // persists attributed context occupancy under per-model keys so concurrent
  // sessions for different models never clobber each other.
  verifiedWindowStore?: { read(modelId: string): Promise<VerifiedWindow | undefined>; write(modelId: string, window: VerifiedWindow): Promise<void> }
  // Auxiliary tool guard: enforced for non-primary (auxiliary) turns before the
  // prompt is delivered. Uses the S7 deny-all mechanism so aux sessions execute
  // no workspace tools.
  auxiliaryTools?: AuxiliaryToolGuard
  // The auxiliary gemini dir this stack's dedicated auxiliary agy child is
  // spawned with (`--gemini-dir`), paired with `--cli_dir_name`
  // (`auxCliDirName`, default `"aux"`). The guard seeds
  // `<auxGeminiDir>/antigravity-cli/<auxCliDirName>/settings.json` with
  // deny-all settings so aux sessions share the profile's single primary login
  // while remaining tool-free (S7, R9).
  auxGeminiDir?: string
  // CLI settings subdir passed via `--cli_dir_name` for the dedicated
  // auxiliary child. Defaults to `"aux"`.
  auxCliDirName?: string
  // Outbound deid transform (system prompt + contents masking) applied to every
  // turn in establishAndDispatch. Undefined when deid is not active: zero
  // behavior change.
  deid?: (systemPrompt: string | undefined, contents: GeminiContent[]) => {
    systemPrompt: string | undefined
    contents: GeminiContent[]
  }
  // Optional deid text masker used to match workspace AGENTS.md blocks that an
  // upstream host plugin pseudonymized before reaching the runtime. Never
  // unmasks the prompt.
  deidMaskText?: (text: string) => string
  // Inbound deid transform (display restore) applied to every emitted session
  // update inside emitUpdate. Undefined when deid is not active.
  inboundTransform?: (update: AcpUpdate) => AcpUpdate
  // Optional post-turn callback invoked once per dispatched turn completion
  // (e.g. strict-mode deid shim heartbeat watch). Receives the agy session id
  // and a sink emitter for flushing buffered inbound tail updates.
  postTurn?: (sessionId: string, emitUpdate: (update: AcpUpdate) => void) => void
  // Policy-enforcer state hook (P-20261230-01): invoked whenever an agy
  // conversation id becomes mapped to an OpenCode session id, before any
  // prompt dispatch, so the provisioned PreToolUse guard sees the mapping.
  // Fail-open: a callback failure never fails the turn.
  onConversationMapped?: (conversationId: string, openCodeSessionID: string) => void
  // Delay (ms) before retrying a transient cold-start session/load failure
  // once. Defaults to LOAD_RETRY_DELAY_MS (500 ms); tests inject 0.
  loadRetryDelayMs?: number
  // Local inactivity TTL (ms) before a warm primary session is emitted as
  // cold (reason: "ttl"). When omitted, uses model-aware defaults via
  // resolveCacheTtlMs (60 min Gemini, 5 min Claude); 0 disables.
  cacheTtlMs?: number
  // Called with a batch of session cache-state transitions (warm / cold).
  // Fail-open: callback errors never interrupt turns or lifecycle cleanup.
  onSessionCacheStateChange?: (updates: SessionCacheStateUpdate[]) => void
  // Tool exposure resolved from acp_tool_expose / acp_tool_expose_allowlist.
  // When enabled with a non-empty allowlist, a single opencode-tools bridge
  // server is appended to every resolved MCP list. When bridgeUrl and
  // bridgeToken are also non-empty, both are forwarded into buildBridgeEntry
  // and primary allowlisted opencode-tools hops auto-select allow_once for
  // single-gate OpenCode permission evaluation. When `mcpSurfaces` is present
  // (bridge MCP mode), the bridge is appended even when `enabled` is false and
  // `ACP_MCP_SURFACES` is forwarded into the bridge entry.
  toolExposure?: {
    enabled: boolean
    allowlist: string[]
    bridgeUrl?: string
    bridgeToken?: string
    resolveBridgeToken?: (openCodeSessionID: string) => string | undefined
    isToolPermitted?: (toolName: string) => boolean
    mcpSurfaces?: ReadonlyArray<"tools" | "resources" | "prompts">
  }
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
  // The OpenCode session's project directory, passed as the per-session
  // `session/new` cwd so agy operates where the session lives (Phase 2c,
  // spec 8.2). Undefined falls back to the runtime's cwd (the host location).
  cwd?: string
  // Parsed `x-opencode-compaction-epoch` header for primary turns; auxiliary
  // turns never carry it. Authoritative signals drive the compaction-epoch
  // planning path in AcpSessionMap; non-authoritative preserves the legacy
  // `<conversation-checkpoint>` tag fallback.
  compactionEpoch?: CompactionEpochSignal
  // Optional caller abort signal forwarded from HTTP fetch/stream cancellation.
  signal?: AbortSignal
}

export interface AcpTurnSink {
  onUpdate(update: AcpUpdate): void
}

export interface AcpTurnHandle {
  done: Promise<AcpTurnOutcome>
  cancel?: () => void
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
  nextAgySessionId?: string
  nextCheckpoints?: AcpSessionCheckpoint[]
  nextPendingPrune?: string[]
  /** Clears per-turn abort/active-session tracking once prompt settles. */
  cleanupCancel: () => void
}

/** Snapshot state captured before an in-place compaction runs on a primary session. */
interface PendingInPlaceCompaction {
  agySessionID: string
  modelID: string
  compactionModelID?: string
  preSnapshotID: string
  preFingerprints: string[]
  preFingerprintVersion?: FingerprintVersion
  preCompactionEpoch?: string
  preCheckpoints?: AcpSessionCheckpoint[]
  prePendingPrune?: string[]
}

/** Dispatched warm in-place compaction prompt and failure-handling hooks. */
interface InPlaceCompactionDispatch {
  sessionId: string
  promptPromise: Promise<AcpTurnResult>
  cleanup: () => void
  finishFailure: (err: unknown) => Promise<{ shouldFallback: boolean; error: Error }>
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
  // Auxiliary agy session ids tracked separately so cross-profile tool-bridge
  // lookups fail closed for non-primary sessions.
  private readonly auxAgySessionIds = new Set<string>()
  // agy session ids currently executing an in-place compaction turn (layer 2
  // permission/elicitation deny-all guardrail).
  private readonly activeCompactionAgySessionIds = new Set<string>()
  // Uncommitted in-place compaction snapshots keyed by OpenCode session id.
  private readonly pendingInPlaceCompactions = new Map<string, PendingInPlaceCompaction>()
  private readonly spawnProcess: SpawnAcpProcess | undefined
  private readonly mcp: McpCatalog
  private readonly permission: PermissionGateway
  private readonly forms: FormGateway | undefined
  private readonly permissionWaitMs: number
  private readonly loadRetryDelayMs: number
  private readonly cacheTtlMsOverride: number | undefined
  private readonly onSessionCacheStateChange?: (updates: SessionCacheStateUpdate[]) => void
  private readonly sessionCacheStates = new Map<string, SessionCacheState>()
  private readonly sessionLastModelId = new Map<string, string>()
  private readonly cacheTtlTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly registry: ChildRegistry
  private connection: AcpConnection | null = null
  private auxiliaryConnection: AcpConnection | null = null
  private auxGeminiDir: string | undefined
  private readonly auxCliDirName: string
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
  private flags = {
    tosDisabled: false,
    verificationRequired: false,
    licenseRequired: false,
  }
  private readonly sessionMap = new AcpSessionMap()
  private noticeMessage = ""
  private noticeAppealUrl = ""
  // Per-connection set of agy session ids confirmed resident in that child's
  // memory (via session/new, session/load, or session/fork). Keyed by
  // AcpConnection so primary and auxiliary connections stay isolated and so a
  // respawn or sibling session never suppresses session/load for another
  // persisted session.
  private readonly loadedSessions = new WeakMap<AcpConnection, Set<string>>()
  // Last applied MCP server signature per connection and agy session id, used
  // to detect drift on already-loaded primary sessions and trigger reload.
  private readonly appliedMcpSignature = new WeakMap<AcpConnection, Map<string, string>>()
  // Monotonic generation bumped by `requestMcpRefresh()`. A session whose
  // applied generation differs from the current generation is treated as MCP
  // drifted even when the signature is unchanged, forcing the next primary
  // turn to reload descriptors via session/load.
  private mcpRefreshGeneration = 0
  // Applied generation per connection and agy session id, recorded alongside
  // the applied signature on session/new, session/load, and session/fork.
  private readonly appliedMcpGeneration = new WeakMap<AcpConnection, Map<string, number>>()
  private readonly systemPromptAppendCache = new Map<
    AcpConnection,
    { supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" } | null
  >()
  private systemPromptDegraded = false
  private isolatedDir: string | null = null
  // Number of proactive session/fork calls executed on the current primary
  // child connection; reset whenever the primary connection closes/recycles.
  private primaryForkCount = 0
  // Evicted or abandoned checkpoint session ids eligible for opt-in unlink
  // once the primary child closes/recycles (no open FDs remain).
  private readonly pendingPruneIDs = new Set<string>()
  // Active abort hook per queueKey so handle.cancel() or HTTP AbortSignal
  // cancels the in-flight agy session once.
  private readonly activeCancelByQueueKey = new Map<string, () => void>()
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  private readonly onNotice?: (notice: AcpNotice) => void
  private readonly onAvailableModels?: (models: readonly AcpModelInfo[]) => void
  // Per-model verified-window storage; undefined when no storage is wired.
  private readonly verifiedWindowStore?: {
    read(modelId: string): Promise<VerifiedWindow | undefined>
    write(modelId: string, window: VerifiedWindow): Promise<void>
  }
  // Auxiliary tool guard (S7), enforced for non-primary turns before the
  // prompt is delivered.
  private readonly auxiliaryTools?: AuxiliaryToolGuard
  // Last applied session config values per connection and agy session id, so
  // a reused session only receives `session/set_config_option` for values that
  // changed, and auxiliary connection churn never wipes primary state.
  private readonly appliedConfig = new WeakMap<
    AcpConnection,
    Map<string, { thoughtLevel?: string; mode?: string }>
  >()
  // Outbound deid transform applied to every turn; undefined when deid is off.
  private readonly deid?: (systemPrompt: string | undefined, contents: GeminiContent[]) => {
    systemPrompt: string | undefined
    contents: GeminiContent[]
  }
  // Optional deid text masker for workspace rule dedupe matching.
  private readonly deidMaskText?: (text: string) => string
  // Inbound deid transform applied to every emitted session update; undefined
  // when deid is off.
  private readonly inboundTransform?: (update: AcpUpdate) => AcpUpdate
  // Optional post-turn callback invoked once per dispatched turn completion.
  private readonly postTurn?: (sessionId: string, emitUpdate: (update: AcpUpdate) => void) => void
  // Optional policy-enforcer mapping callback; invoked before prompt dispatch.
  private readonly onConversationMapped?: (conversationId: string, openCodeSessionID: string) => void
  // Tool exposure resolved from acp_tool_expose / acp_tool_expose_allowlist.
  private readonly toolExposure?: {
    enabled: boolean
    allowlist: string[]
    bridgeUrl?: string
    bridgeToken?: string
    resolveBridgeToken?: (openCodeSessionID: string) => string | undefined
    isToolPermitted?: (toolName: string) => boolean
    mcpSurfaces?: ReadonlyArray<"tools" | "resources" | "prompts">
  }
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
    this.loadRetryDelayMs =
      opts.loadRetryDelayMs !== undefined && opts.loadRetryDelayMs >= 0
        ? opts.loadRetryDelayMs
        : LOAD_RETRY_DELAY_MS
    this.cacheTtlMsOverride =
      opts.cacheTtlMs !== undefined && opts.cacheTtlMs >= 0
        ? opts.cacheTtlMs
        : undefined
    this.onSessionCacheStateChange = opts.onSessionCacheStateChange
    this.registry = opts.registry ?? childRegistry
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
    this.onNotice = opts.onNotice
    this.onAvailableModels = opts.onAvailableModels
    this.verifiedWindowStore = opts.verifiedWindowStore
    this.auxiliaryTools = opts.auxiliaryTools
    this.auxGeminiDir = opts.auxGeminiDir
    this.auxCliDirName =
      opts.auxCliDirName && opts.auxCliDirName.length > 0 ? opts.auxCliDirName : "aux"
    this.deid = opts.deid
    this.deidMaskText = opts.deidMaskText
    this.inboundTransform = opts.inboundTransform
    this.postTurn = opts.postTurn
    this.onConversationMapped = opts.onConversationMapped
    this.toolExposure = opts.toolExposure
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
   * Bump the MCP refresh generation so the next primary turn on an already
   * loaded session reloads its MCP descriptors via session/load (best-effort,
   * never throws; no work while disposed). The reload happens lazily on the
   * next turn and records the new generation alongside the applied signature.
   */
  requestMcpRefresh(): void {
    if (this.disposed) return
    this.mcpRefreshGeneration += 1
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
    if (this.activeCompactionAgySessionIds.has(agySessionID)) {
      this.onDiagnostic("debug", "ACP: denying permission request during in-place compaction", {
        agySessionID,
        openCodeSessionID,
      })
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
    const autoAllowTool = this.shouldAutoAllowBridgedTool(agySessionID, request)
    if (autoAllowTool !== undefined) {
      const option = selectPermissionOption(request.options, "allow")
      if (option !== undefined) {
        this.onDiagnostic("debug", "ACP: auto-allowing primary allowlisted opencode-tools hop", {
          agySessionID,
          openCodeSessionID,
          tool: autoAllowTool,
        })
        conn.respondPermissionSelected(req.id, option.optionId)
        return
      }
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
   * same turn; a cancelled form answers `cancel` and immediately sends
   * `session/cancel` to stop the active agy turn; any error (headless turn,
   * denied permission, unsupported schema, timeout) answers a JSON-RPC error
   * without cancelling so agy falls back to the numbered text question.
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
    if (this.activeCompactionAgySessionIds.has(agySessionID)) {
      this.onDiagnostic("debug", "ACP: rejecting elicitation request during in-place compaction", {
        agySessionID,
        openCodeSessionID,
      })
      conn.failServerRequest(req.id, "elicitation is not available during compaction")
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
      conn.cancelSession(agySessionID)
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
    const previous = this.sessionQueues.get(queueKey) ?? Promise.resolve()
    const canTryInPlace =
      input.key.kind === "aux" &&
      input.key.requestKind === "compaction" &&
      (this.config.compactionStrategy ?? "in-place") === "in-place"

    let doneResolve!: (value: AcpTurnOutcome) => void
    let doneReject!: (reason: unknown) => void
    const done: Promise<AcpTurnOutcome> = new Promise((resolve, reject) => {
      doneResolve = resolve
      doneReject = reject
    })

    let preDispatchCancelled = false
    const cancel = (): void => {
      preDispatchCancelled = true
      const activeCancel = this.activeCancelByQueueKey.get(queueKey)
      if (activeCancel !== undefined) {
        activeCancel()
      }
    }

    const started = previous.then(async () => {
      if (preDispatchCancelled || input.signal?.aborted) {
        throw createAbortError()
      }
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
            dispatch.cleanupCancel()
            await this.commitTurn(
              input,
              dispatch.plan,
              dispatch.committed,
              dispatch.newDeltaModelId,
              dispatch.sessionId,
              result,
              dispatch.contents,
              dispatch.mcpServers,
              dispatch.nextAgySessionId,
              dispatch.nextCheckpoints,
              dispatch.nextPendingPrune,
            )
            doneResolve({ sessionId: dispatch.sessionId, modelId: input.modelId, result })
          },
          async (err) => {
            dispatch.cleanupCancel()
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
        ).catch((err) => {
          dispatch.cleanupCancel()
          doneReject(this.enrichTurnFailure(err))
        })
      }

      const runAuxTurn = async (): Promise<void> => {
        try {
          finish(await this.establishAndDispatch(input, guardedSink, attempt), false)
        } catch (err) {
          if (!this.canDegradeOnResourceExhausted(err, attempt, delivered)) throw err
          await this.degradeSystemPromptForResourceExhausted(queueKey)
          finish(await this.establishAndDispatch(input, guardedSink, attempt), true)
        }
      }

      if (canTryInPlace) {
        const primaryQueueKey = sessionKeyId({
          kind: "primary",
          openCodeSessionID: input.key.openCodeSessionID,
        })
        const primaryPrevious = this.sessionQueues.get(primaryQueueKey) ?? Promise.resolve()
        let releasePrimaryImpl!: () => void
        let primaryReleased = false
        const releasePrimary = (): void => {
          if (primaryReleased) return
          primaryReleased = true
          releasePrimaryImpl()
        }
        const primaryGate = new Promise<void>((resolve) => {
          releasePrimaryImpl = resolve
        })
        const primaryNext = primaryPrevious.then(() => primaryGate, () => primaryGate)
        this.sessionQueues.set(primaryQueueKey, primaryNext)
        const clearPrimaryQueue = (): void => {
          if (this.sessionQueues.get(primaryQueueKey) === primaryNext) {
            this.sessionQueues.delete(primaryQueueKey)
          }
        }
        primaryNext.then(clearPrimaryQueue, clearPrimaryQueue)

        try {
          await primaryPrevious.catch(() => undefined)
          if (preDispatchCancelled || input.signal?.aborted) {
            releasePrimary()
            throw createAbortError()
          }
          const inPlace = await this.tryDispatchInPlaceCompaction(
            input,
            guardedSink,
            queueKey,
            () => preDispatchCancelled,
          )
          if (inPlace === null) {
            releasePrimary()
            await runAuxTurn()
            return
          }
          inPlace.promptPromise.then(
            (result) => {
              inPlace.cleanup()
              releasePrimary()
              if (
                this.activityCount === 0 &&
                this.connection !== null &&
                this.primaryForkCount >= (this.config.revertMaxForksPerProcess ?? 24)
              ) {
                void this.recyclePrimaryConnection()
              }
              doneResolve({ sessionId: inPlace.sessionId, modelId: input.modelId, result })
            },
            async (err) => {
              inPlace.cleanup()
              const outcome = await inPlace.finishFailure(err)
              releasePrimary()
              if (!outcome.shouldFallback) {
                doneReject(outcome.error)
                return
              }
              if (delivered) {
                this.onDiagnostic(
                  "warn",
                  "ACP: in-place compaction failed after partial stream; falling back to aux",
                  {
                    openCodeSessionID: input.key.openCodeSessionID,
                    agySessionID: inPlace.sessionId,
                    error: outcome.error.message,
                  },
                )
              }
              try {
                await runAuxTurn()
              } catch (auxErr) {
                doneReject(this.enrichTurnFailure(auxErr))
              }
            },
          ).catch((err) => {
            inPlace.cleanup()
            releasePrimary()
            doneReject(this.enrichTurnFailure(err))
          })
          return
        } catch (err) {
          releasePrimary()
          throw err
        }
      }

      await runAuxTurn()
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
    return { done, cancel }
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
    let conn = isPrimaryKey(input.key)
      ? await this.ensureConnection()
      : await this.ensureAuxiliaryConnection()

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

    // Per-session agy workdir (Phase 2c, spec 8.2): the OpenCode session's
    // project directory becomes the session/new cwd; the child process cwd
    // stays the host location and every fallback (missing or empty cwd) keeps
    // today's behavior.
    const cwdSource = input.cwd !== undefined && input.cwd.length > 0 ? "input.cwd" : "host-fallback"
    const sessionCwd = cwdSource === "input.cwd" && input.cwd !== undefined ? input.cwd : this.cwd

    // agy auto-loads `<sessionCwd>/AGENTS.md` into `<RULE[...]>`; drop the
    // byte-identical OpenCode `Instructions from:` copy before deid runs so it
    // is not billed twice in the session context. Log structured miss reasons
    // without ever emitting prompt contents.
    let systemPrompt: string | undefined
    if (input.systemPrompt === undefined) {
      systemPrompt = undefined
    } else {
      const dedupe = analyzeWorkspaceRuleDedupe(
        input.systemPrompt,
        [sessionCwd],
        undefined,
        this.deidMaskText,
      )
      systemPrompt = dedupe.result
      this.onDiagnostic("debug", "ACP: analyzed workspace rule deduplication", {
        sessionCwd,
        cwdSource,
        entries: dedupe.entries,
      })
    }

    // Deid outbound injection: mask the system prompt and contents before any
    // plan or prompt is computed from them. An engine() throw propagates and
    // fails the turn before conn.prompt is dispatched (spec section 7).
    const deidTurn: { systemPrompt: string | undefined; contents: GeminiContent[] } = this.deid
      ? this.deid(systemPrompt, contents)
      : { systemPrompt, contents }

    // Restore the persisted record so the plan uses the stored fingerprints and
    // agy session id instead of the in-memory map alone. Applies to primary and
    // auxiliary keys alike, each persisted under its own keyed id. A storage
    // failure degrades to a warning and the in-memory state.
    let persisted: AcpSessionRecord | undefined
    try {
      const record = await this.store.load(key)
      persisted = record
      if (record) {
        this.sessionMap.restore(
          key,
          record.agySessionID,
          record.modelID,
          record.fingerprints,
          record.fingerprintVersion ?? 1,
          record.checkpoints,
          record.pendingPruneSessionIDs,
          record.compactionEpoch,
        )
        for (const staleId of record.pendingPruneSessionIDs ?? []) {
          this.pendingPruneIDs.add(staleId)
        }
      }
    } catch (error) {
      this.onDiagnostic("warn", "ACP: failed to load persisted session record", {
        keyID: key,
        openCodeSessionID: input.key.openCodeSessionID,
        error: String(error),
      })
    }

    let plan = this.sessionMap.planTurn(key, deidTurn.contents, input.compactionEpoch)
    // Resolve live MCP servers per primary turn so toggles and config edits
    // take effect without restarting agy. Auxiliary turns always receive []
    // and never call mcp.list() or inject opencode-tools.
    const primary = isPrimaryKey(input.key)
    const mcpServers = primary ? await this.resolveLiveMcpServers(input.key.openCodeSessionID) : []
    const liveMcpSig = mcpSignature(mcpServers)
    attempt.mcpCount = mcpServers.length

    let priorMapped = this.sessionMap.get(key)
    if (primary && priorMapped === undefined) {
      this.onDiagnostic("debug", "ACP: establishing primary session on unmapped profile", {
        openCodeSessionID: input.key.openCodeSessionID,
        planKind: plan.kind,
        contentsCount: deidTurn.contents.length,
        hasCheckpoint:
          deidTurn.contents.length > 0 &&
          deidTurn.contents[0] !== undefined &&
          isCompactionCheckpoint(deidTurn.contents[0]),
        promptEstimateTokens: estimatePromptTokens(deidTurn.systemPrompt, deidTurn.contents),
      })
    }
    const maxCheckpoints = primary ? (this.config.revertCheckpoints ?? 0) : 0
    let sessionId: string
    let newDeltaModelId = ""
    let promptBlocks = plan.promptBlocks
    let prefixChunks: ReturnType<typeof geminiPartsToAcpBlocks>[] = []
    let committed = false
    let nextAgySessionId: string | undefined
    let nextCheckpoints: AcpSessionCheckpoint[] | undefined = priorMapped?.checkpoints
    let nextPendingPrune: string[] | undefined = priorMapped?.pendingPruneSessionIDs
    const queuePendingPrune = (ids: Iterable<string>): void => {
      const merged = new Set(nextPendingPrune ?? [])
      for (const id of ids) {
        if (id && UUID_RE.test(id)) {
          merged.add(id)
          this.pendingPruneIDs.add(id)
        }
      }
      nextPendingPrune = merged.size > 0 ? [...merged] : undefined
    }
    const pendingCompaction = primary
      ? this.pendingInPlaceCompactions.get(input.key.openCodeSessionID)
      : undefined
    if (pendingCompaction !== undefined) {
      this.pendingInPlaceCompactions.delete(input.key.openCodeSessionID)
      if (plan.kind === "freshCompaction") {
        queuePendingPrune([pendingCompaction.preSnapshotID])
      } else {
        await this.rollbackInPlaceCompaction(input.key.openCodeSessionID, pendingCompaction, {
          cwd: sessionCwd,
          mcpServers,
        })
        priorMapped = this.sessionMap.get(key)
        nextCheckpoints = priorMapped?.checkpoints
        nextPendingPrune = priorMapped?.pendingPruneSessionIDs
        plan = this.sessionMap.planTurn(key, deidTurn.contents, input.compactionEpoch)
        promptBlocks = plan.promptBlocks
      }
    }
    const runReplayFresh = async (
      prefixBlocks: ReturnType<typeof geminiPartsToAcpBlocks>,
    ): Promise<{ sessionId: string; modelId: string }> => {
      if (priorMapped !== undefined) {
        const abandoned = [
          priorMapped.agySessionId,
          ...(priorMapped.checkpoints ?? []).map((cp) => cp.agySessionID),
        ]
        queuePendingPrune(abandoned)
        nextCheckpoints = []
      }
      const info = await this.establishFreshSession(
        conn,
        sessionCwd,
        deidTurn.systemPrompt,
        systemPromptSupported,
        mcpServers,
      )
      await conn.setModel(info.sessionId, input.modelId, info.models.availableModels)
      await this.applyTurnConfig(conn, info.sessionId, input)
      if (prefixBlocks.length > 0) {
        // Register session routing before replay starts so permission/tool
        // callbacks emitted by agy during replay resolve the OpenCode session.
        this.recordConversationMapping(info.sessionId, input.key.openCodeSessionID)
        if (!primary) {
          this.auxAgySessionIds.add(info.sessionId)
        }
        let replayNotice: string | null = null
        this.beginActivity()
        try {
          await this.runBoundedReplay(
            conn,
            info.sessionId,
            prefixBlocks,
            (update) => {
              // replay prefix: consume updates without emitting to the client,
              // but still classify account notices (spec 6.3)
              if (replayNotice !== null) return
              const candidate = noticeCandidateFromUpdate(update)
              if (candidate === undefined) return
              const notice = candidate.notice
              if (notice.kind !== "none" && notice.kind !== "security_warning") {
                replayNotice =
                  notice.kind === "tos_disabled" && notice.appealUrl
                    ? `${notice.message} ${notice.appealUrl}`
                    : notice.message
              }
            },
            input.signal,
            key,
          )
        } finally {
          this.endActivity()
        }
        if (replayNotice !== null) {
          throw new Error(replayNotice)
        }
      }
      // Commit only the delivered prefix (the replayed transcript). The
      // current message is committed in commitTurn once the prompt settles.
      const effectiveModelId = input.modelId || info.models.currentModelId
      this.sessionMap.commitFresh(key, info.sessionId, effectiveModelId, deidTurn.contents.slice(0, -1), {
        checkpoints: nextCheckpoints,
        pendingPruneSessionIDs: nextPendingPrune,
      })
      return { sessionId: info.sessionId, modelId: effectiveModelId }
    }

    const trimCheckpoints = (list: AcpSessionCheckpoint[]): AcpSessionCheckpoint[] => {
      const next = [...list]
      if (maxCheckpoints <= 0) {
        queuePendingPrune(next.map((cp) => cp.agySessionID))
        return []
      }
      while (next.length > maxCheckpoints) {
        const evicted = next.shift()
        if (evicted !== undefined) queuePendingPrune([evicted.agySessionID])
      }
      return next
    }

    try {
      if (plan.kind === "restoreCheckpoint" && priorMapped !== undefined) {
        const checkpoints = priorMapped.checkpoints ?? []
        const cp = checkpoints[plan.checkpointIndex]
        if (cp === undefined) {
          const last = deidTurn.contents[deidTurn.contents.length - 1]
          const replayed = await runReplayFresh(
            geminiPartsToAcpBlocks(deidTurn.contents.slice(0, -1).flatMap((content) => content.parts)),
          )
          sessionId = replayed.sessionId
          newDeltaModelId = replayed.modelId
          promptBlocks = last ? geminiPartsToAcpBlocks(last.parts) : []
        } else {
          try {
            const alreadyLoaded = this.loadedSet(conn).has(cp.agySessionID)
            const appliedSig = this.appliedMcpSignature.get(conn)?.get(cp.agySessionID)
            const appliedGen = this.appliedMcpGeneration.get(conn)?.get(cp.agySessionID)
            const mcpDrifted =
              primary && alreadyLoaded && (appliedSig !== liveMcpSig || appliedGen !== this.mcpRefreshGeneration)
            let availableModels: AcpSessionInfo["models"]["availableModels"] | undefined
            if (!alreadyLoaded || mcpDrifted) {
              const info = await conn.loadSession(
                cp.agySessionID,
                sessionCwd,
                (update) => {
                  const candidate = noticeCandidateFromUpdate(update)
                  if (candidate === undefined) return
                  const notice = candidate.notice
                  if (notice.kind === "none" || notice.kind === "security_warning") return
                  throw new Error(
                    notice.kind === "tos_disabled" && notice.appealUrl
                      ? `${notice.message} ${notice.appealUrl}`
                      : notice.message,
                  )
                },
                mcpServers,
              )
              this.markSessionLoaded(conn, info.sessionId)
              this.recordAppliedMcpSignature(conn, info.sessionId, liveMcpSig)
              this.recordAppliedMcpGeneration(conn, info.sessionId, this.mcpRefreshGeneration)
              this.emitAvailableModels(info.models.availableModels)
              newDeltaModelId = info.models.currentModelId
              availableModels = info.models.availableModels
            } else {
              newDeltaModelId = priorMapped.modelId
            }
            const abandoned: string[] = []
            if (priorMapped.agySessionId !== cp.agySessionID) {
              abandoned.push(priorMapped.agySessionId)
            }
            for (const newer of checkpoints.slice(plan.checkpointIndex + 1)) {
              if (newer.agySessionID !== cp.agySessionID) {
                abandoned.push(newer.agySessionID)
              }
            }
            queuePendingPrune(abandoned)
            const survivingBefore = checkpoints.slice(0, plan.checkpointIndex)
            let branchId = cp.agySessionID
            let keepCheckpoint = false
            if (maxCheckpoints > 0 && typeof conn.forkSession === "function") {
              try {
                const forked = await conn.forkSession(cp.agySessionID, sessionCwd, mcpServers)
                this.primaryForkCount += 1
                branchId = forked.sessionId
                keepCheckpoint = true
                this.markSessionLoaded(conn, branchId)
                this.recordAppliedMcpSignature(conn, branchId, liveMcpSig)
                this.recordAppliedMcpGeneration(conn, branchId, this.mcpRefreshGeneration)
                this.emitAvailableModels(forked.models.availableModels)
                newDeltaModelId = forked.models.currentModelId || newDeltaModelId
                availableModels = forked.models.availableModels ?? availableModels
              } catch (forkErr) {
                this.onDiagnostic("warn", "ACP: fork from revert checkpoint failed; reusing checkpoint directly", {
                  checkpointID: cp.agySessionID,
                  openCodeSessionID: input.key.openCodeSessionID,
                  error: String(forkErr),
                })
              }
            }
            sessionId = branchId
            nextAgySessionId = branchId
            nextCheckpoints = trimCheckpoints(
              keepCheckpoint ? [...survivingBefore, cp] : survivingBefore,
            )
            await conn.setModel(sessionId, input.modelId, availableModels)
            await this.applyTurnConfig(conn, sessionId, input)
            newDeltaModelId = input.modelId || newDeltaModelId
            this.onDiagnostic("debug", "ACP: restored revert checkpoint", {
              checkpointID: cp.agySessionID,
              activeSessionID: sessionId,
              openCodeSessionID: input.key.openCodeSessionID,
              keptFrozen: keepCheckpoint,
            })
          } catch (loadErr) {
            if (classifyNoticeText(String(loadErr)).kind !== "none") {
              throw this.enrichTurnFailure(loadErr)
            }
            this.unmarkSessionLoaded(conn, cp.agySessionID)
            nextAgySessionId = undefined
            queuePendingPrune([cp.agySessionID])
            this.onDiagnostic("warn", "ACP: revert checkpoint load failed; falling back to replayFresh", {
              checkpointID: cp.agySessionID,
              openCodeSessionID: input.key.openCodeSessionID,
              error: String(loadErr),
            })
            const last = deidTurn.contents[deidTurn.contents.length - 1]
            const replayed = await runReplayFresh(
              geminiPartsToAcpBlocks(deidTurn.contents.slice(0, -1).flatMap((content) => content.parts)),
            )
            sessionId = replayed.sessionId
            newDeltaModelId = replayed.modelId
            promptBlocks = last ? geminiPartsToAcpBlocks(last.parts) : []
          }
        }
      } else if (plan.kind === "replayFresh") {
        const replayed = await runReplayFresh(plan.prefixBlocks)
        sessionId = replayed.sessionId
        newDeltaModelId = replayed.modelId
      } else if (plan.kind === "freshCompaction") {
        if (priorMapped !== undefined) {
          queuePendingPrune([
            priorMapped.agySessionId,
            ...(priorMapped.checkpoints ?? []).map((cp) => cp.agySessionID),
          ])
          nextCheckpoints = []
        }
        // Compaction checkpoint boundary: open a fresh agy session and send
        // all post-compaction blocks untrimmed. Deliberately do not commit
        // before the main prompt settles, so an establishment or prompt
        // failure leaves the prior mapping untouched for retry.
        const info = await this.establishFreshSession(
          conn,
          sessionCwd,
          deidTurn.systemPrompt,
          systemPromptSupported,
          mcpServers,
        )
        sessionId = info.sessionId
        newDeltaModelId = input.modelId || info.models.currentModelId
        await conn.setModel(sessionId, input.modelId, info.models.availableModels)
        await this.applyTurnConfig(conn, sessionId, input)
      } else {
        const mapped = this.sessionMap.get(key)
        const alreadyLoaded = mapped !== undefined && this.loadedSet(conn).has(mapped.agySessionId)
        const appliedSig = mapped ? this.appliedMcpSignature.get(conn)?.get(mapped.agySessionId) : undefined
        const appliedGen = mapped ? this.appliedMcpGeneration.get(conn)?.get(mapped.agySessionId) : undefined
        const mcpDrifted =
          primary && alreadyLoaded && (appliedSig !== liveMcpSig || appliedGen !== this.mcpRefreshGeneration)
        if (mapped && alreadyLoaded && !mcpDrifted) {
          sessionId = mapped.agySessionId
          if (input.modelId !== mapped.modelId) {
            await conn.setModel(sessionId, input.modelId)
          }
          await this.applyTurnConfig(conn, sessionId, input)
        } else if (mapped) {
          // Probe verdict (agy 1.6.4, isolated --gemini-dir, unbilled):
          // in-process session/load on the same AcpConnection initializes
          // newly added MCP servers without restarting agy (alpha stayed warm,
          // beta ran server/discover -> initialize -> tools/list and appeared
          // under antigravity-cli/mcp/). On drift we reload via
          // conn.loadSession with live mcpServers and fall back to replayFresh
          // on non-notice errors. Unverified without a billed turn: model
          // tools/call against beta and whether removing a server detaches it
          // from the active tool list.
          if (mcpDrifted) {
            this.onDiagnostic(
              "debug",
              "ACP: MCP signature drifted on active session; reloading via session/load",
              {
                agySessionID: mapped.agySessionId,
                openCodeSessionID: input.key.openCodeSessionID,
                mcpCount: mcpServers.length,
              },
            )
          } else if (persisted && persisted.mcpSignature !== liveMcpSig) {
            this.onDiagnostic(
              "warn",
              "ACP: live MCP server list differs from the persisted signature; loading with live list",
              {
                agySessionID: mapped.agySessionId,
                openCodeSessionID: input.key.openCodeSessionID,
                mcpCount: mcpServers.length,
              },
            )
          }
          const persistentGeminiRoot = primary ? this.resolvePruneGeminiRoot() : undefined
          const onLoadUpdate = (update: AcpUpdate): void => {
            // Replayed in-band notices (e.g. TOS text) must be classified,
            // not skipped — a non-none/non-security_warning notice throws
            // into the same enrichTurnFailure path (spec 6.3, section 8).
            const candidate = noticeCandidateFromUpdate(update)
            if (candidate === undefined) return
            const notice = candidate.notice
            if (notice.kind === "none" || notice.kind === "security_warning") return
            throw new Error(
              notice.kind === "tos_disabled" && notice.appealUrl
                ? `${notice.message} ${notice.appealUrl}`
                : notice.message,
            )
          }
          let loadedInfo: AcpSessionInfo | undefined
          let permanentMissingError: unknown
          try {
            loadedInfo = await conn.loadSession(
              mapped.agySessionId,
              sessionCwd,
              onLoadUpdate,
              mcpServers,
            )
          } catch (err) {
            if (classifyNoticeText(String(err)).kind !== "none") {
              throw this.enrichTurnFailure(err)
            }
            if (isPermanentSessionMissing(err, mapped.agySessionId, persistentGeminiRoot)) {
              permanentMissingError = err
            } else {
              // Transient load error (timeout, SQLite lock/busy, disconnect,
              // or unknown error while the DB still exists): retry once after
              // loadRetryDelayMs, re-ensuring the connection if it died.
              this.onDiagnostic("debug", "ACP: transient loadSession error; retrying once", {
                agySessionID: mapped.agySessionId,
                openCodeSessionID: input.key.openCodeSessionID,
                delayMs: this.loadRetryDelayMs,
                error: err instanceof Error ? err.message : String(err),
              })
              await waitWithAbort(this.loadRetryDelayMs, input.signal)
              if (!conn.isAlive()) {
                this.unmarkSessionLoaded(conn, mapped.agySessionId)
                conn = primary
                  ? await this.ensureConnection()
                  : await this.ensureAuxiliaryConnection()
              }
              try {
                loadedInfo = await conn.loadSession(
                  mapped.agySessionId,
                  sessionCwd,
                  onLoadUpdate,
                  mcpServers,
                )
              } catch (retryErr) {
                if (classifyNoticeText(String(retryErr)).kind !== "none") {
                  throw this.enrichTurnFailure(retryErr)
                }
                if (isPermanentSessionMissing(retryErr, mapped.agySessionId, persistentGeminiRoot)) {
                  permanentMissingError = retryErr
                } else {
                  this.unmarkSessionLoaded(conn, mapped.agySessionId)
                  const reason = retryErr instanceof Error ? retryErr.message : String(retryErr)
                  this.onDiagnostic(
                    "warn",
                    "ACP: loadSession failed after retry; preserving session mapping to prevent context loss",
                    {
                      agySessionID: mapped.agySessionId,
                      openCodeSessionID: input.key.openCodeSessionID,
                      error: reason,
                    },
                  )
                  throw new Error(
                    `ACP: failed to load existing agy session ${mapped.agySessionId} after retry (${reason}); session mapping preserved so context is not lost. Retry the turn.`,
                  )
                }
              }
            }
          }
          if (loadedInfo !== undefined) {
            sessionId = loadedInfo.sessionId
            this.markSessionLoaded(conn, sessionId)
            this.recordAppliedMcpSignature(conn, sessionId, liveMcpSig)
            this.recordAppliedMcpGeneration(conn, sessionId, this.mcpRefreshGeneration)
            this.emitAvailableModels(loadedInfo.models.availableModels)
            await conn.setModel(sessionId, input.modelId, loadedInfo.models.availableModels)
            await this.applyTurnConfig(conn, sessionId, input)
            newDeltaModelId = input.modelId || loadedInfo.models.currentModelId
          } else {
            // Permanent missing session (-32002 / session or conversation not
            // found / absent .db under a known persistent gemini root): drop
            // the stale mapping, establish a fresh session, and recover with
            // chunked replay (planChunkedPrefix, preserving > 16 KB).
            this.unmarkSessionLoaded(conn, mapped.agySessionId)
            queuePendingPrune([
              mapped.agySessionId,
              ...(mapped.checkpoints ?? []).map((cp) => cp.agySessionID),
            ])
            nextCheckpoints = []
            this.onDiagnostic("warn", "ACP: persisted agy session missing; recovering with chunked replay", {
              keyID: key,
              agySessionID: mapped.agySessionId,
              openCodeSessionID: input.key.openCodeSessionID,
              error:
                permanentMissingError instanceof Error
                  ? permanentMissingError.message
                  : String(permanentMissingError),
            })
            await this.store.remove(key).catch((removeError) => {
              this.onDiagnostic(
                "warn",
                "ACP: failed to remove persisted session record after load failure",
                { keyID: key, openCodeSessionID: input.key.openCodeSessionID, error: String(removeError) },
              )
            })
            const info = await this.establishFreshSession(
              conn,
              sessionCwd,
              deidTurn.systemPrompt,
              systemPromptSupported,
              mcpServers,
            )
            sessionId = info.sessionId
            await conn.setModel(sessionId, input.modelId, info.models.availableModels)
            await this.applyTurnConfig(conn, sessionId, input)
            newDeltaModelId = input.modelId || info.models.currentModelId
            if (deidTurn.contents.length > 0) {
              // Register session routing before replay starts so permission/tool
              // callbacks emitted by agy during replay resolve the OpenCode session.
              this.recordConversationMapping(sessionId, input.key.openCodeSessionID)
              if (!primary) {
                this.auxAgySessionIds.add(sessionId)
              }
              let replayNotice: string | null = null
              this.beginActivity()
              try {
                await this.runBoundedReplay(
                  conn,
                  sessionId,
                  geminiPartsToAcpBlocks(deidTurn.contents.slice(0, -1).flatMap((content) => content.parts)),
                  (update) => {
                    if (replayNotice !== null) return
                    const candidate = noticeCandidateFromUpdate(update)
                    if (candidate === undefined) return
                    const notice = candidate.notice
                    if (notice.kind === "none" || notice.kind === "security_warning") return
                    replayNotice =
                      notice.kind === "tos_disabled" && notice.appealUrl
                        ? `${notice.message} ${notice.appealUrl}`
                        : notice.message
                  },
                  input.signal,
                  key,
                )
              } finally {
                this.endActivity()
              }
              if (replayNotice !== null) {
                throw new Error(replayNotice)
              }
            }
            const last = deidTurn.contents[deidTurn.contents.length - 1]
            promptBlocks = last ? geminiPartsToAcpBlocks(last.parts) : []
            // Commit only the delivered prefix (the replayed transcript). The
            // current message is committed in commitTurn once the prompt
            // settles, so a failed load/replay leaves the mapping unchanged.
            this.sessionMap.commitFresh(key, sessionId, input.modelId || info.models.currentModelId, deidTurn.contents.slice(0, -1), {
              checkpoints: nextCheckpoints,
              pendingPruneSessionIDs: nextPendingPrune,
            })
            committed = true
          }
        } else {
          const info = await this.establishFreshSession(
            conn,
            sessionCwd,
            deidTurn.systemPrompt,
            systemPromptSupported,
            mcpServers,
          )
          sessionId = info.sessionId
          await conn.setModel(sessionId, input.modelId, info.models.availableModels)
          await this.applyTurnConfig(conn, sessionId, input)
          newDeltaModelId = input.modelId || info.models.currentModelId
        }

        // Proactive user-turn checkpointing (Option B, reverse-fork snapshot):
        // before extending an existing primary session, snapshot it via
        // session/fork and keep running on the active sessionId. In agy 1.6.4,
        // session/fork assigns a new backend sessionID to the fork (resetting
        // Gemini prompt cache to 0), while keeping the source session's backend
        // sessionID and prompt cache warm. Fail-open on fork error.
        if (
          primary &&
          !committed &&
          mapped !== undefined &&
          maxCheckpoints > 0 &&
          typeof conn.forkSession === "function"
        ) {
          try {
            const snapshot = await conn.forkSession(sessionId, sessionCwd, mcpServers)
            this.primaryForkCount += 1
            this.markSessionLoaded(conn, snapshot.sessionId)
            this.recordAppliedMcpSignature(conn, snapshot.sessionId, liveMcpSig)
            this.recordAppliedMcpGeneration(conn, snapshot.sessionId, this.mcpRefreshGeneration)
            this.emitAvailableModels(snapshot.models.availableModels)
            // The frozen snapshot already contains the assistant reply from
            // the previous turn, which OpenCode only echoes back in this delta's
            // request contents (between mapped.fingerprints.length and the new
            // trailing user prompt). Include contiguous leading model messages so
            // reverting the new user message matches cp.fingerprints exactly;
            // stop before any unseen user message.
            const fp = fingerprintForVersion(mapped.fingerprintVersion)
            const checkpointFingerprints = [...mapped.fingerprints]
            for (let i = mapped.fingerprints.length; i < deidTurn.contents.length - 1; i++) {
              const item = deidTurn.contents[i]
              if (item === undefined || item.role !== "model") break
              checkpointFingerprints.push(fp(item))
            }
            nextCheckpoints = trimCheckpoints([
              ...(mapped.checkpoints ?? []),
              {
                agySessionID: snapshot.sessionId,
                fingerprints: checkpointFingerprints,
                ...(mapped.fingerprintVersion !== undefined
                  ? { fingerprintVersion: mapped.fingerprintVersion }
                  : {}),
              },
            ])
          } catch (forkErr) {
            this.onDiagnostic("warn", "ACP: proactive checkpoint fork failed; continuing on active session", {
              agySessionID: sessionId,
              openCodeSessionID: input.key.openCodeSessionID,
              error: String(forkErr),
            })
          }
        }
      }
    } catch (err) {
      throw this.enrichTurnFailure(err)
    }
    // Record the agy session -> OpenCode session mapping so permission requests
    // for this agy session are routed to the right OpenCode session. Also
    // publishes the mapping to the policy-enforcer state before prompt dispatch.
    this.recordConversationMapping(sessionId, input.key.openCodeSessionID)

    if (isPrimaryKey(input.key)) {
      this.auxAgySessionIds.delete(sessionId)
      this.onDiagnostic("debug", "ACP session established", {
        agySessionID: sessionId,
        openCodeSessionID: input.key.openCodeSessionID,
      })
    } else {
      this.auxAgySessionIds.add(sessionId)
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

    // Guard fresh establishment turns (freshCompaction or unmapped delta, e.g.
    // cold auxiliary compaction) against agy's ~190 KB `<USER_REQUEST>` tail
    // truncation by sending oversized history in bounded ACK chunks and keeping
    // the final message (instruction or latest user prompt) isolated intact.
    if (
      (plan.kind === "freshCompaction" || (plan.kind === "delta" && priorMapped === undefined)) &&
      deidTurn.contents.length >= 2 &&
      totalTextBytes(promptBlocks) > AGY_MAX_PROMPT_BYTES
    ) {
      const first = deidTurn.contents[0]
      const last = deidTurn.contents[deidTurn.contents.length - 1]
      if (last !== undefined) {
        const prefixBlocks = geminiPartsToAcpBlocks(
          deidTurn.contents.slice(0, -1).flatMap((content) => content.parts),
        )
        const plannedChunks = planChunkedPrefix(prefixBlocks, {
          maxChunkBytes: AGY_MAX_PROMPT_BYTES - 256,
          maxChunks: MAX_PREFIX_CHUNKS,
          preserveHead:
            first !== undefined &&
            (isCompactionCheckpoint(first) || input.compactionEpoch?.authoritative === true),
        })
        prefixChunks = plannedChunks.chunks
        promptBlocks = geminiPartsToAcpBlocks(last.parts)
        if (plannedChunks.omittedChunks > 0) {
          this.onDiagnostic(
            "warn",
            "ACP: omitted older middle context chunks to stay within agy per-prompt ceiling",
            {
              openCodeSessionID: input.key.openCodeSessionID,
              isAux: !primary,
              keptChunks: plannedChunks.chunks.length,
              omittedChunks: plannedChunks.omittedChunks,
              omittedBytes: plannedChunks.omittedBytes,
            },
          )
        }
        const finalBytes = totalTextBytes(promptBlocks)
        if (finalBytes > AGY_MAX_PROMPT_BYTES) {
          this.onDiagnostic(
            "warn",
            "ACP: final prompt turn exceeds agy per-prompt byte limit",
            {
              openCodeSessionID: input.key.openCodeSessionID,
              isAux: !primary,
              finalBytes,
              limitBytes: AGY_MAX_PROMPT_BYTES,
            },
          )
        }
      }
    }

    this.beginActivity()
    this.headlessByAgySession.set(sessionId, input.headless === true)
    const sendCancel = this.createCancelSender(conn, sessionId)
    this.activeCancelByQueueKey.set(key, sendCancel)
    const onAbort = (): void => sendCancel()
    input.signal?.addEventListener("abort", onAbort, { once: true })
    if (input.signal?.aborted) sendCancel()
    const cleanupCancel = (): void => {
      input.signal?.removeEventListener("abort", onAbort)
      if (this.activeCancelByQueueKey.get(key) === sendCancel) {
        this.activeCancelByQueueKey.delete(key)
      }
    }
    let failure: Error | null = null
    const promptPromise = (async (): Promise<AcpTurnResult> => {
      try {
        for (let i = 0; i < prefixChunks.length; i++) {
          if (input.signal?.aborted) {
            throw createAbortError()
          }
          const chunk = prefixChunks[i]
          if (chunk === undefined || chunk.length === 0) continue
          const chunkBlocks = [
            ...chunk,
            { type: "text" as const, text: chunkAckFooter(i + 1, prefixChunks.length) },
          ]
          await conn.prompt(sessionId, chunkBlocks, (update) => {
            if (failure !== null) return
            const inspected = this.inspectUpdateNotice(update)
            if (inspected !== null) {
              failure = inspected.error
            }
          })
          if (failure !== null) throw failure
        }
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
          const inspected = this.inspectUpdateNotice(update)
          if (inspected !== null) {
            failure = inspected.error
            return
          }
          sink.onUpdate(update)
        })
        if (failure !== null) throw failure
        return result
      } catch (err) {
        if (isSessionNotFoundError(err)) {
          this.unmarkSessionLoaded(conn, sessionId)
          this.onDiagnostic(
            "warn",
            "ACP: agy reported session not found during prompt; cleared connection load state so the next turn reloads it",
            { agySessionID: sessionId, openCodeSessionID: input.key.openCodeSessionID },
          )
        }
        throw err
      } finally {
        this.headlessByAgySession.delete(sessionId)
        this.endActivity()
        if (
          this.activityCount === 0 &&
          this.connection !== null &&
          this.primaryForkCount >= (this.config.revertMaxForksPerProcess ?? 24)
        ) {
          void this.recyclePrimaryConnection()
        }
        try {
          this.postTurn?.(sessionId, (update) => sink.onUpdate(update))
        } catch {
          // Post-turn callbacks (e.g. heartbeat watch) must never fail the turn.
        }
      }
    })()

    return {
      sessionId,
      plan,
      committed,
      newDeltaModelId,
      contents: deidTurn.contents,
      mcpServers,
      promptPromise,
      nextAgySessionId,
      nextCheckpoints,
      nextPendingPrune,
      cleanupCancel,
    }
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
    nextAgySessionId?: string,
    nextCheckpoints?: AcpSessionCheckpoint[],
    nextPendingPrune?: string[],
  ): Promise<void> {
    const key = sessionKeyId(input.key)
    const cleanPendingPrune = nextPendingPrune?.filter((id) => this.pendingPruneIDs.has(id))
    const nextState = {
      ...(nextCheckpoints !== undefined ? { checkpoints: nextCheckpoints } : {}),
      ...(cleanPendingPrune !== undefined && cleanPendingPrune.length > 0
        ? { pendingPruneSessionIDs: cleanPendingPrune }
        : {}),
      // Commit compactionEpoch only on a successful turn (commitTurn runs only
      // after the prompt settles). Authoritative: persist the epoch (undefined
      // for "none" clears a previously stored epoch). Non-authoritative:
      // absent key preserves the existing compactionEpoch. Never committed on
      // failure because commitTurn is not reached then.
      ...(input.compactionEpoch?.authoritative === true ? { compactionEpoch: input.compactionEpoch.epoch } : {}),
    }
    if (plan.kind === "delta" && !committed) {
      const mapped = this.sessionMap.get(key)
      if (mapped) {
        this.sessionMap.commitDelta(key, mapped, contents.slice(plan.sentCount), {
          ...(nextAgySessionId !== undefined ? { agySessionId: nextAgySessionId } : {}),
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(plan.driftResync === true ? { replaceFingerprints: contents } : {}),
          ...nextState,
        })
      } else {
        this.sessionMap.commitFresh(key, sessionId, newDeltaModelId, contents, nextState)
      }
    } else {
      // Establishment paths (replayFresh, freshCompaction, restoreCheckpoint)
      // and the committed respawned-load replay commit full contents only on
      // success. A prompt failure never reaches this branch, so the mapping is
      // left unchanged or invalidated, never advanced with an undelivered
      // message.
      this.sessionMap.commitFresh(key, sessionId, newDeltaModelId, contents, nextState)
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
        ...(mapped.fingerprintVersion !== undefined
          ? { fingerprintVersion: mapped.fingerprintVersion }
          : {}),
        ...(mapped.checkpoints !== undefined && mapped.checkpoints.length > 0
          ? { checkpoints: mapped.checkpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) }
          : {}),
        ...(mapped.pendingPruneSessionIDs !== undefined && mapped.pendingPruneSessionIDs.length > 0
          ? { pendingPruneSessionIDs: [...mapped.pendingPruneSessionIDs] }
          : {}),
        ...(mapped.compactionEpoch !== undefined ? { compactionEpoch: mapped.compactionEpoch } : {}),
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
      if (isPrimaryKey(input.key)) {
        this.sessionLastModelId.set(input.key.openCodeSessionID, mapped.modelId)
        this.setSessionCacheStates([
          { sessionID: input.key.openCodeSessionID, state: "warm", updatedAt: Date.now() },
        ])
      }
    }
  }

  private emitAvailableModels(models: readonly AcpModelInfo[] | undefined): void {
    if (this.onAvailableModels === undefined || models === undefined || models.length === 0) return
    try {
      this.onAvailableModels(models)
    } catch (error) {
      this.onDiagnostic("debug", "ACP: availableModels observation callback failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private recordConversationMapping(conversationId: string, openCodeSessionID: string): void {
    this.agyToOpenCodeSession.set(conversationId, openCodeSessionID)
    if (this.onConversationMapped === undefined) return
    try {
      this.onConversationMapped(conversationId, openCodeSessionID)
    } catch (error) {
      this.onDiagnostic("debug", "ACP: policy-enforcer conversation mapping update failed", {
        agySessionID: conversationId,
        openCodeSessionID,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  resolveSessionContext(agySessionId: string): { openCodeSessionID: string; isAux: boolean } | undefined {
    const openCodeSessionID = this.agyToOpenCodeSession.get(agySessionId)
    if (openCodeSessionID === undefined) return undefined
    return { openCodeSessionID, isAux: this.auxAgySessionIds.has(agySessionId) }
  }

  /**
   * True when the given OpenCode session currently has an active in-place
   * compaction turn on this runtime. Used by the loopback bridge to reject
   * bridge calls with 403 `compaction_in_progress`.
   */
  isCompactionActive(openCodeSessionID: string): boolean {
    for (const agySessionID of this.activeCompactionAgySessionIds) {
      if (this.agyToOpenCodeSession.get(agySessionID) === openCodeSessionID) return true
    }
    return false
  }

  forgetSession(
    openCodeSessionID: string,
    scope: "all" | AcpRequestKind = "all",
    opts?: { skipStoreRemove?: boolean },
  ): void {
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
        this.unmarkSessionLoadedEverywhere(mapped.agySessionId)
      }
      this.sessionMap.delete(key)
      this.sessionOpenCodeIDs.delete(key)
    }
    if (scope === "all" || scope === "primary") {
      this.pendingInPlaceCompactions.delete(openCodeSessionID)
      this.markSessionCold(openCodeSessionID, "reset")
    }
    void this.forms?.cancelAll(openCodeSessionID).catch((error) => {
      this.onDiagnostic("warn", "ACP: failed to cancel pending forms", {
        openCodeSessionID,
        error: String(error),
      })
    })
    if (opts?.skipStoreRemove === true) return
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
    const affected = new Set<string>(this.sessionCacheStates.keys())
    for (const openCodeSessionID of this.sessionOpenCodeIDs.values()) {
      affected.add(openCodeSessionID)
    }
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
    this.agyToOpenCodeSession.clear()
    this.auxAgySessionIds.clear()
    this.activeCompactionAgySessionIds.clear()
    this.pendingInPlaceCompactions.clear()
    // Identity-level invalidation drops every agy session of both connections,
    // so no stale load or per-session config tracking may survive it.
    this.clearConnectionState(this.connection)
    this.clearConnectionState(this.auxiliaryConnection)
    if (affected.size > 0) {
      const updatedAt = Date.now()
      this.setSessionCacheStates(
        [...affected].map((sessionID) => ({ sessionID, state: "cold", reason: "reset", updatedAt })),
      )
    }
  }

  private createCancelSender(
    conn: AcpConnection,
    sessionId: string,
    message = "ACP: failed to send session/cancel",
  ): () => void {
    let cancelSent = false
    return (): void => {
      if (cancelSent) return
      cancelSent = true
      try {
        if (conn.isAlive()) conn.cancelSession(sessionId)
      } catch (cancelErr) {
        this.onDiagnostic("warn", message, {
          agySessionID: sessionId,
          error: String(cancelErr),
        })
      }
    }
  }

  private inspectUpdateNotice(
    update: AcpUpdate,
    deferInvalidation = false,
  ): { error: Error; invalidating: boolean } | null {
    const candidate = noticeCandidateFromUpdate(update)
    if (candidate === undefined) return null
    const softFailure = detectSoftFailure(candidate.text)
    if (softFailure !== undefined) {
      return { error: new Error(`agy soft failure: ${softFailure.message}`), invalidating: false }
    }
    const notice = candidate.notice
    if (notice.kind !== "none") {
      this.onNotice?.(notice)
    }
    if (notice.kind === "none" || notice.kind === "security_warning") return null
    let invalidating = false
    if (notice.kind === "tos_disabled" || notice.kind === "license_required") {
      this.markFlagged(notice.kind === "license_required" ? "licenseRequired" : "tosDisabled")
      this.noticeMessage = notice.message
      this.noticeAppealUrl = notice.appealUrl ?? ""
      if (deferInvalidation) {
        invalidating = true
      } else {
        this.invalidateAllSessions()
      }
    } else if (notice.kind === "verification_required") {
      this.markFlagged("verificationRequired")
      this.noticeMessage = notice.message
    } else if (notice.kind === "auth_failure") {
      if (deferInvalidation) {
        invalidating = true
      } else {
        this.invalidateAllSessions()
      }
    }
    const msg =
      (notice.kind === "tos_disabled" || notice.kind === "license_required") && notice.appealUrl
        ? `${notice.message} ${notice.appealUrl}`
        : notice.message
    return { error: new Error(msg), invalidating }
  }

  private async tryDispatchInPlaceCompaction(
    input: AcpTurnInput,
    sink: AcpTurnSink,
    auxQueueKey: string,
    isCancelled: () => boolean,
  ): Promise<InPlaceCompactionDispatch | null> {
    const openCodeSessionID = input.key.openCodeSessionID
    const logIneligible = (reason: string, extra?: Record<string, unknown>): null => {
      this.onDiagnostic("debug", "ACP: in-place compaction ineligible; falling back to aux", {
        openCodeSessionID,
        reason,
        ...extra,
      })
      return null
    }
    const conn = this.connection
    if (conn === null || !conn.isAlive()) return logIneligible("connection_unavailable")

    const primaryKeyID = sessionKeyId({ kind: "primary", openCodeSessionID })
    let mapped = this.sessionMap.get(primaryKeyID)
    if (mapped === undefined) {
      const record = await this.store.load(primaryKeyID).catch(() => undefined)
      if (record === undefined) return logIneligible("no_primary_mapping")
      mapped = {
        agySessionId: record.agySessionID,
        modelId: record.modelID,
        fingerprints: [...record.fingerprints],
        fingerprintVersion: record.fingerprintVersion ?? 1,
        ...(record.compactionEpoch !== undefined ? { compactionEpoch: record.compactionEpoch } : {}),
        ...(record.checkpoints !== undefined
          ? { checkpoints: record.checkpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) }
          : {}),
        ...(record.pendingPruneSessionIDs !== undefined
          ? { pendingPruneSessionIDs: [...record.pendingPruneSessionIDs] }
          : {}),
      }
    }
    if (!this.loadedSet(conn).has(mapped.agySessionId)) {
      return logIneligible("not_loaded", { agySessionID: mapped.agySessionId })
    }

    const filteredContents = filterReasoningParts(input.contents)
    const deidTurn: { systemPrompt: string | undefined; contents: GeminiContent[] } = this.deid
      ? this.deid(input.systemPrompt, filteredContents)
      : { systemPrompt: input.systemPrompt, contents: filteredContents }

    const last = deidTurn.contents[deidTurn.contents.length - 1]
    if (last === undefined || last.role !== "user") {
      return logIneligible("last_not_user", { agySessionID: mapped.agySessionId })
    }

    const pending = this.pendingInPlaceCompactions.get(openCodeSessionID)
    const isNudge =
      pending !== undefined &&
      pending.agySessionID === mapped.agySessionId &&
      (pending.compactionModelID ?? pending.modelID) === input.modelId
    if (!isNudge) {
      if (pending !== undefined) {
        return logIneligible("pending_mismatch", {
          agySessionID: mapped.agySessionId,
          pendingAgySessionID: pending.agySessionID,
          pendingModelID: pending.modelID,
        })
      }
      const first = deidTurn.contents[0]
      if (deidTurn.contents.length < 2 || first === undefined) {
        return logIneligible("transcript_too_short", {
          agySessionID: mapped.agySessionId,
          contentsCount: deidTurn.contents.length,
        })
      }
      const fp = fingerprintForVersion(mapped.fingerprintVersion)
      if (mapped.fingerprints.length === 0 || fp(first) !== mapped.fingerprints[0]) {
        return logIneligible("first_fingerprint_mismatch", {
          agySessionID: mapped.agySessionId,
          mappedFingerprints: mapped.fingerprints.length,
        })
      }
    }

    const sessionCwd = input.cwd !== undefined && input.cwd.length > 0 ? input.cwd : this.cwd
    const mcpServers = await this.resolveLiveMcpServers(openCodeSessionID)
    let activePending = pending
    if (!isNudge) {
      if (typeof conn.forkSession !== "function") {
        this.onDiagnostic("warn", "ACP: forkSession unavailable; falling back to aux compaction", {
          openCodeSessionID,
          agySessionID: mapped.agySessionId,
        })
        return null
      }
      try {
        const snapshot = await conn.forkSession(mapped.agySessionId, sessionCwd, mcpServers)
        this.primaryForkCount += 1
        this.emitAvailableModels(snapshot.models.availableModels)
        activePending = {
          agySessionID: mapped.agySessionId,
          modelID: mapped.modelId,
          compactionModelID: input.modelId,
          preSnapshotID: snapshot.sessionId,
          preFingerprints: [...mapped.fingerprints],
          ...(mapped.fingerprintVersion !== undefined
            ? { preFingerprintVersion: mapped.fingerprintVersion }
            : {}),
          ...(mapped.compactionEpoch !== undefined
            ? { preCompactionEpoch: mapped.compactionEpoch }
            : {}),
          ...(mapped.checkpoints !== undefined
            ? { preCheckpoints: mapped.checkpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) }
            : {}),
          ...(mapped.pendingPruneSessionIDs !== undefined
            ? { prePendingPrune: [...mapped.pendingPruneSessionIDs] }
            : {}),
        }
        this.pendingInPlaceCompactions.set(openCodeSessionID, activePending)
      } catch (forkErr) {
        this.onDiagnostic("warn", "ACP: pre-compaction forkSession failed; falling back to aux", {
          openCodeSessionID,
          agySessionID: mapped.agySessionId,
          error: String(forkErr),
        })
        return null
      }
      if (input.modelId !== mapped.modelId) {
        try {
          await conn.setModel(mapped.agySessionId, input.modelId)
        } catch (setModelErr) {
          this.onDiagnostic("warn", "ACP: setModel failed for cross-model in-place compaction; rolling back", {
            openCodeSessionID,
            agySessionID: mapped.agySessionId,
            requestedModelID: input.modelId,
            mappedModelID: mapped.modelId,
            error: String(setModelErr),
          })
          await this.rollbackInPlaceCompaction(openCodeSessionID, activePending, {
            cwd: sessionCwd,
            mcpServers,
          })
          return null
        }
      }
    }

    if (activePending === undefined) return null
    const promptBlocks = [
      ...geminiPartsToAcpBlocks(last.parts),
      { type: "text" as const, text: IN_PLACE_NO_TOOLS_NOTE },
    ]
    const sessionId = mapped.agySessionId
    this.recordConversationMapping(sessionId, openCodeSessionID)
    this.auxAgySessionIds.delete(sessionId)
    this.activeCompactionAgySessionIds.add(sessionId)
    this.headlessByAgySession.set(sessionId, input.headless === true)
    this.beginActivity()

    const sendCancel = this.createCancelSender(conn, sessionId)
    this.activeCancelByQueueKey.set(auxQueueKey, sendCancel)
    const onAbort = (): void => sendCancel()
    input.signal?.addEventListener("abort", onAbort, { once: true })
    if (input.signal?.aborted) sendCancel()
    const cleanup = (): void => {
      input.signal?.removeEventListener("abort", onAbort)
      if (this.activeCancelByQueueKey.get(auxQueueKey) === sendCancel) {
        this.activeCancelByQueueKey.delete(auxQueueKey)
      }
    }

    let failure: Error | null = null
    let toolCallTripwired = false
    let deferredInvalidation = false
    const promptPromise = (async (): Promise<AcpTurnResult> => {
      try {
        const result = await conn.prompt(sessionId, promptBlocks, (update) => {
          if (failure !== null) return
          if (String(update.update["sessionUpdate"] ?? "") === "tool_call") {
            toolCallTripwired = true
            sendCancel()
            failure = new Error("in-place compaction aborted: unexpected tool_call")
            return
          }
          const inspected = this.inspectUpdateNotice(update, true)
          if (inspected !== null) {
            deferredInvalidation = inspected.invalidating
            failure = inspected.error
            return
          }
          sink.onUpdate(update)
        })
        if (failure !== null) throw failure
        try {
          this.postTurn?.(sessionId, (update) => sink.onUpdate(update))
        } catch {
          // Post-turn callbacks (e.g. heartbeat watch) must never fail the turn.
        }
        return result
      } catch (err) {
        if (isSessionNotFoundError(err)) {
          this.unmarkSessionLoaded(conn, sessionId)
        }
        throw err
      } finally {
        this.activeCompactionAgySessionIds.delete(sessionId)
        this.headlessByAgySession.delete(sessionId)
        this.endActivity()
      }
    })()

    const finishFailure = async (err: unknown): Promise<{ shouldFallback: boolean; error: Error }> => {
      await this.rollbackInPlaceCompaction(openCodeSessionID, activePending, {
        cwd: sessionCwd,
        mcpServers,
      })
      const rawMessage = err instanceof Error ? err.message : String(err)
      const notice = classifyNoticeText(rawMessage)
      const wasCallerAbort =
        !toolCallTripwired &&
        (input.signal?.aborted === true || isCancelled() || (err instanceof Error && err.name === "AbortError"))
      const wasBenching = isBenchingNoticeKind(notice.kind)
      let finalError: Error
      if (deferredInvalidation) {
        this.invalidateAllSessions()
        finalError = err instanceof Error ? err : new Error(rawMessage)
      } else if (notice.kind !== "none" && failure === null) {
        finalError = this.enrichTurnFailure(err)
      } else {
        finalError = err instanceof Error ? err : new Error(rawMessage)
      }
      if (
        this.activityCount === 0 &&
        this.connection !== null &&
        this.primaryForkCount >= (this.config.revertMaxForksPerProcess ?? 24)
      ) {
        void this.recyclePrimaryConnection()
      }
      return { shouldFallback: !wasCallerAbort && !wasBenching, error: finalError }
    }

    return { sessionId, promptPromise, cleanup, finishFailure }
  }

  private async rollbackInPlaceCompaction(
    openCodeSessionID: string,
    pending: PendingInPlaceCompaction,
    opts?: { cwd?: string; mcpServers?: AcpMcpServer[] },
  ): Promise<void> {
    const primaryKeyID = sessionKeyId({ kind: "primary", openCodeSessionID })
    this.pendingInPlaceCompactions.delete(openCodeSessionID)
    const conn = this.connection
    if (conn === null || !conn.isAlive()) {
      await this.invalidatePrimaryAfterRollbackFailure(
        primaryKeyID,
        openCodeSessionID,
        pending,
        new Error("primary connection is not alive"),
      )
      return
    }
    const mcpServers = opts?.mcpServers ?? await this.resolveLiveMcpServers(openCodeSessionID)
    const liveMcpSig = mcpSignature(mcpServers)
    const sessionCwd = opts?.cwd ?? this.cwd
    try {
      const info = await conn.loadSession(
        pending.preSnapshotID,
        sessionCwd,
        (update) => {
          const candidate = noticeCandidateFromUpdate(update)
          if (candidate === undefined) return
          const notice = candidate.notice
          if (notice.kind === "none" || notice.kind === "security_warning") return
          throw new Error(
            (notice.kind === "tos_disabled" || notice.kind === "license_required") && notice.appealUrl
              ? `${notice.message} ${notice.appealUrl}`
              : notice.message,
          )
        },
        mcpServers,
      )
      const restoredSessionId = info.sessionId
      this.markSessionLoaded(conn, restoredSessionId)
      this.recordAppliedMcpSignature(conn, restoredSessionId, liveMcpSig)
      this.recordAppliedMcpGeneration(conn, restoredSessionId, this.mcpRefreshGeneration)
      this.emitAvailableModels(info.models.availableModels)
      this.recordConversationMapping(restoredSessionId, openCodeSessionID)
      this.unmarkSessionLoaded(conn, pending.agySessionID)
      const mergedPrune = new Set(pending.prePendingPrune ?? [])
      if (UUID_RE.test(pending.agySessionID)) {
        mergedPrune.add(pending.agySessionID)
        this.pendingPruneIDs.add(pending.agySessionID)
      }
      const nextPendingPrune = mergedPrune.size > 0 ? [...mergedPrune] : undefined
      const restoredModelId = pending.modelID || info.models.currentModelId
      this.sessionMap.restore(
        primaryKeyID,
        restoredSessionId,
        restoredModelId,
        pending.preFingerprints,
        pending.preFingerprintVersion ?? 1,
        pending.preCheckpoints,
        nextPendingPrune,
        pending.preCompactionEpoch,
      )
      const record: AcpSessionRecord = {
        v: 1,
        keyID: primaryKeyID,
        openCodeSessionID,
        agySessionID: restoredSessionId,
        modelID: restoredModelId,
        fingerprints: [...pending.preFingerprints],
        ...(pending.preFingerprintVersion !== undefined
          ? { fingerprintVersion: pending.preFingerprintVersion }
          : {}),
        ...(pending.preCompactionEpoch !== undefined
          ? { compactionEpoch: pending.preCompactionEpoch }
          : {}),
        ...(pending.preCheckpoints !== undefined && pending.preCheckpoints.length > 0
          ? { checkpoints: pending.preCheckpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) }
          : {}),
        ...(nextPendingPrune !== undefined && nextPendingPrune.length > 0
          ? { pendingPruneSessionIDs: [...nextPendingPrune] }
          : {}),
        mcpServers: mcpServers.map((server) => server.name),
        mcpSignature: liveMcpSig,
        updatedAt: new Date().toISOString(),
      }
      await this.store.save(record).catch((saveErr) => {
        this.onDiagnostic("warn", "ACP: failed to persist rolled-back primary session record", {
          keyID: primaryKeyID,
          openCodeSessionID,
          error: String(saveErr),
        })
      })
      this.onDiagnostic("debug", "ACP: rolled back primary session after in-place compaction", {
        openCodeSessionID,
        pollutedSessionID: pending.agySessionID,
        restoredSessionID: restoredSessionId,
      })
    } catch (loadErr) {
      await this.invalidatePrimaryAfterRollbackFailure(primaryKeyID, openCodeSessionID, pending, loadErr)
    }
  }

  private async invalidatePrimaryAfterRollbackFailure(
    primaryKeyID: string,
    openCodeSessionID: string,
    pending: PendingInPlaceCompaction,
    error: unknown,
  ): Promise<void> {
    this.unmarkSessionLoadedEverywhere(pending.agySessionID)
    this.unmarkSessionLoadedEverywhere(pending.preSnapshotID)
    if (UUID_RE.test(pending.agySessionID)) this.pendingPruneIDs.add(pending.agySessionID)
    if (UUID_RE.test(pending.preSnapshotID)) this.pendingPruneIDs.add(pending.preSnapshotID)
    this.sessionMap.delete(primaryKeyID)
    this.sessionOpenCodeIDs.delete(primaryKeyID)
    this.markSessionCold(openCodeSessionID, "reset")
    this.onDiagnostic("warn", "ACP: in-place compaction rollback failed; invalidated primary mapping", {
      keyID: primaryKeyID,
      openCodeSessionID,
      preSnapshotID: pending.preSnapshotID,
      error: String(error),
    })
    await this.store.remove(primaryKeyID).catch((removeErr) => {
      this.onDiagnostic("warn", "ACP: failed to remove primary session record after rollback failure", {
        keyID: primaryKeyID,
        openCodeSessionID,
        error: String(removeErr),
      })
    })
  }

  /**
   * Resolve the live MCP server list for a primary turn. Never cached across
   * turns so server toggles and config edits take effect on the next turn.
   * Auxiliary turns must never call this (they always receive `[]`). A catalog
   * failure logs a warning and falls back to an empty catalog list so the turn
   * proceeds without catalog servers.
   */
  private async resolveLiveMcpServers(openCodeSessionID?: string): Promise<AcpMcpServer[]> {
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
    return this.maybeAppendBridge(servers, openCodeSessionID)
  }

  /**
   * True when both non-empty loopback bridge credentials are configured and a
   * non-null opencode-tools bridge entry resolves, and exposure is active
   * either through `enabled` or through `mcpSurfaces` (bridge MCP mode without
   * `acp_tool_expose`).
   */
  private isBridgedBridgeActive(): boolean {
    const exposure = this.toolExposure
    if (!exposure) return false
    if (nonEmptyString(exposure.bridgeUrl) === undefined) return false
    if (nonEmptyString(exposure.bridgeToken) === undefined) return false
    if (!exposure.enabled && exposure.mcpSurfaces === undefined) return false
    return (
      buildBridgeEntry({
        allowlist: exposure.allowlist,
        bridgeUrl: exposure.bridgeUrl,
        bridgeToken: exposure.bridgeToken,
        mcpSurfaces: exposure.mcpSurfaces,
      }) !== null
    )
  }

  /**
   * Return the inner opencode-tools tool name when a session/request_permission
   * request satisfies the single-gate ACP-hop auto-allow contract (Spec 4.3):
   * primary session only, exposure enabled with active bridge credentials and a
   * non-null bridge entry, outer call_mcp_tool targeting opencode-tools, and
   * an inner ToolName outside HARD_DENYLIST that passes isToolPermitted (or
   * isToolAllowlisted by default). Returns undefined to fail closed to the
   * normal permission gateway.
   */
  private shouldAutoAllowBridgedTool(
    agySessionID: string,
    request: AcpPermissionRequest,
  ): string | undefined {
    if (this.auxAgySessionIds.has(agySessionID)) return undefined
    const exposure = this.toolExposure
    if (!exposure || !this.isBridgedBridgeActive()) return undefined
    if (request.toolName !== "call_mcp_tool") return undefined
    const args = request.args
    if (args === undefined || args === null || typeof args !== "object") return undefined
    if (args["ServerName"] !== "opencode-tools") return undefined
    const rawToolName = args["ToolName"]
    if (typeof rawToolName !== "string") return undefined
    const innerToolName = rawToolName.trim()
    if (innerToolName.length === 0 || innerToolName !== rawToolName) return undefined
    if (isHardDenylisted({ id: innerToolName, name: innerToolName })) return undefined
    if (exposure.isToolPermitted !== undefined) {
      try {
        if (exposure.isToolPermitted(innerToolName) !== true) return undefined
      } catch (error) {
        this.onDiagnostic("warn", "ACP: isToolPermitted hook threw; falling back to permission gateway", {
          agySessionID,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
      return innerToolName
    }
    // MCP-only mode (enabled false, mcpSurfaces present) without the permit
    // hook does not auto-allow: fall through to the permission gateway. The
    // allowlist fallback only applies when exposure is enabled.
    if (!exposure.enabled) return undefined
    return isToolAllowlisted({ id: innerToolName, name: innerToolName }, exposure.allowlist)
      ? innerToolName
      : undefined
  }

  /**
   * Append the opencode-tools bridge to the resolved MCP list when tool
   * exposure is active (enabled, or `mcpSurfaces` present for bridge MCP mode)
   * and a non-null bridge entry resolves. A null bridge appends nothing and
   * emits no diagnostic (I3 silence). The bridge is appended after whatever
   * the catalog returned, so catalog servers are preserved. Never logs bridge
   * credentials, URLs, or allowlist entries beyond counts.
   */
  private maybeAppendBridge(servers: AcpMcpServer[], openCodeSessionID?: string): AcpMcpServer[] {
    const exposure = this.toolExposure
    if (!exposure || (!exposure.enabled && exposure.mcpSurfaces === undefined)) return servers
    let bridgeToken = exposure.bridgeToken
    if (exposure.mcpSurfaces !== undefined && exposure.resolveBridgeToken !== undefined) {
      if (nonEmptyString(openCodeSessionID) === undefined) {
        this.onDiagnostic("warn", "ACP: bridge session token requested without session id; omitting opencode-tools")
        return servers
      }
      try {
        const minted = nonEmptyString(exposure.resolveBridgeToken(openCodeSessionID!))
        if (minted === undefined) {
          this.onDiagnostic("warn", "ACP: failed to mint per-session bridge token; omitting opencode-tools", {
            openCodeSessionID,
          })
          return servers
        }
        bridgeToken = minted
      } catch (error) {
        this.onDiagnostic("warn", "ACP: per-session bridge token resolver threw; omitting opencode-tools", {
          openCodeSessionID,
          errorType: error instanceof Error ? error.name : typeof error,
        })
        return servers
      }
    }
    const bridge = buildBridgeEntry({
      allowlist: exposure.allowlist,
      bridgeUrl: exposure.bridgeUrl,
      bridgeToken,
      mcpSurfaces: exposure.mcpSurfaces,
    })
    if (bridge === null) return servers
    const bridgeActive =
      nonEmptyString(exposure.bridgeUrl) !== undefined &&
      nonEmptyString(bridgeToken) !== undefined
    const capabilityCount = bridgeActive
      ? expandAllowlistTokens(exposure.allowlist).filter((token) => !HARD_DENYLIST.has(token)).length
      : normalizeAllowlist(exposure.allowlist).length
    const fields: Record<string, unknown> = {
      allowlistSize: exposure.allowlist.length,
      capabilityCount,
      bridgeActive,
    }
    if (exposure.mcpSurfaces !== undefined) {
      fields.mcpSurfaces = [...exposure.mcpSurfaces].join(",")
      fields.mcpSurfaceCount = exposure.mcpSurfaces.length
    }
    this.onDiagnostic("debug", "ACP: tool exposure bridge injected into resolved MCP servers", fields)
    return [...servers, bridge]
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

  private async runBoundedReplay(
    conn: AcpConnection,
    sessionId: string,
    blocks: ReturnType<typeof geminiPartsToAcpBlocks>,
    onUpdate: (update: AcpUpdate) => void,
    signal: AbortSignal | undefined,
    queueKey: string,
  ): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError()
    }
    const sendCancel = this.createCancelSender(conn, sessionId, "ACP: failed to cancel replay prompt")
    this.activeCancelByQueueKey.set(queueKey, sendCancel)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const firstBlock = blocks[0]
    const plannedChunks = planChunkedPrefix(blocks, {
      maxChunkBytes: AGY_MAX_PROMPT_BYTES - 256,
      maxChunks: MAX_PREFIX_CHUNKS,
      preserveHead:
        firstBlock !== undefined &&
        firstBlock.type === "text" &&
        firstBlock.text.trimStart().startsWith(COMPACTION_CHECKPOINT_TAG),
    })
    const replayChunks = plannedChunks.chunks.length > 0 ? plannedChunks.chunks : [blocks]
    try {
      await Promise.race([
        (async () => {
          for (let i = 0; i < replayChunks.length; i++) {
            if (signal?.aborted) {
              throw createAbortError("ACP replay aborted")
            }
            const chunk = replayChunks[i]
            if (chunk === undefined || chunk.length === 0) continue
            const chunkBlocks =
              replayChunks.length > 1
                ? [...chunk, { type: "text" as const, text: chunkAckFooter(i + 1, replayChunks.length) }]
                : chunk
            await conn.prompt(sessionId, chunkBlocks, onUpdate)
          }
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            sendCancel()
            reject(new Error(`ACP replay timed out after ${REPLAY_TIMEOUT_MS}ms`))
          }, REPLAY_TIMEOUT_MS)
          if (signal !== undefined) {
            onAbort = () => {
              sendCancel()
              reject(createAbortError("ACP replay aborted"))
            }
            signal.addEventListener("abort", onAbort, { once: true })
          }
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort)
      }
      if (this.activeCancelByQueueKey.get(queueKey) === sendCancel) {
        this.activeCancelByQueueKey.delete(queueKey)
      }
    }
  }

  endActivity(): void {
    if (this.activityCount > 0) {
      this.activityCount -= 1
    }
    if (this.activityCount === 0) {
      this.armIdleTimer()
    }
  }

  async close(reason: "idle" | "closed" = "closed"): Promise<void> {
    this.removeIsolatedDir()
    this.primaryForkCount = 0
    this.activeCompactionAgySessionIds.clear()
    this.pendingInPlaceCompactions.clear()
    const affected = this.openCodeSessionsOnConnection(this.connection)
    const conn = this.connection
    if (conn !== null) {
      // Clear per-connection session tracking before closing the child so the
      // `exited()` handler does not race and emit a duplicate `cold/closed`
      // transition for a planned idle recycle.
      this.clearConnectionState(conn)
      if (this.connection === conn) {
        this.connection = null
      }
      try {
        await conn.close()
        this.onDiagnostic("debug", "ACP child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP child close failed", {
          error: String(error),
        })
      }
    }
    // On persistent roots (managed/custom/inherit), an idle child recycle
    // keeps agy's conversation DB intact and resumes via session/load, where
    // server-side prompt cache stays warm under its model-aware TTL. Isolated
    // roots delete their temp dir on close, forcing replayFresh.
    const markColdOnClose = reason !== "idle" || this.config.mcpScope === "isolated"
    if (markColdOnClose && affected.length > 0) {
      const updatedAt = Date.now()
      this.setSessionCacheStates(
        affected.map((sessionID) => ({ sessionID, state: "cold", reason, updatedAt })),
      )
    }
    this.releaseSlot()
  }

  private async recyclePrimaryConnection(): Promise<void> {
    if (this.activityCount > 0 || this.connection === null) return
    this.clearIdleTimer()
    this.onDiagnostic("debug", "ACP: recycling primary child after fork threshold", {
      primaryForkCount: this.primaryForkCount,
      threshold: this.config.revertMaxForksPerProcess ?? 24,
    })
    await this.close()
    if (this.config.revertPruneOnRecycle === true) {
      this.pruneExpiredSessions()
    }
  }

  private resolvePruneGeminiRoot(): string | undefined {
    switch (this.config.mcpScope) {
      case "custom":
        return this.config.geminiDir.length > 0 ? this.config.geminiDir : undefined
      case "managed":
        return managedGeminiDir()
      case "inherit": {
        const home = this.config.spawnEnv?.HOME ?? homedir()
        return home.length > 0 ? join(home, ".gemini") : undefined
      }
      case "isolated":
        return undefined
    }
  }

  private pruneExpiredSessions(): void {
    if (this.connection !== null || this.pendingPruneIDs.size === 0) return
    const root = this.resolvePruneGeminiRoot()
    if (root === undefined) return
    const convDir = join(root, "antigravity-cli", "conversations")
    if (!existsSync(convDir)) return
    const protectedIds = this.sessionMap.activeAndRetainedSessionIds()
    const pruned = new Set<string>()
    for (const id of [...this.pendingPruneIDs]) {
      if (!UUID_RE.test(id) || protectedIds.has(id)) {
        if (protectedIds.has(id)) this.pendingPruneIDs.delete(id)
        continue
      }
      const base = join(convDir, `${id}.db`)
      let failed = false
      for (const suffix of ["", "-wal", "-shm"]) {
        const target = base + suffix
        if (!existsSync(target)) continue
        try {
          unlinkSync(target)
        } catch (error) {
          failed = true
          this.onDiagnostic("warn", "ACP: failed to prune expired checkpoint db", {
            sessionID: id,
            path: target,
            error: String(error),
          })
        }
      }
      if (!failed) {
        pruned.add(id)
        this.pendingPruneIDs.delete(id)
      }
    }
    if (pruned.size > 0) {
      this.sessionMap.removePendingPruneIds(pruned)
      this.onDiagnostic("debug", "ACP: pruned expired checkpoint db files", {
        count: pruned.size,
      })
    }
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
    const primaryConn = this.connection
    const auxConn = this.auxiliaryConnection
    const affected = this.openCodeSessionsOnConnection(primaryConn)
    this.removeIsolatedDir()
    if (primaryConn !== null) {
      try {
        await primaryConn.close()
        this.onDiagnostic("debug", "ACP child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP child close failed", {
          error: String(error),
        })
      }
      this.connection = null
    }
    if (auxConn !== null) {
      try {
        await auxConn.close()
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
    this.agyToOpenCodeSession.clear()
    this.auxAgySessionIds.clear()
    this.activeCompactionAgySessionIds.clear()
    this.pendingInPlaceCompactions.clear()
    // The connections (and every agy session they held) are disposed, so drop
    // all per-connection load and config tracking.
    this.clearConnectionState(primaryConn)
    this.clearConnectionState(auxConn)
    this.clearCacheTtlTimers()
    if (affected.length > 0) {
      const updatedAt = Date.now()
      this.setSessionCacheStates(
        affected.map((sessionID) => ({ sessionID, state: "cold", reason: "closed", updatedAt })),
      )
    }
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
      void this.close("idle")
        .then(() => {
          if (this.config.revertPruneOnRecycle === true) {
            this.pruneExpiredSessions()
          }
        })
        .catch((error) => {
          this.onDiagnostic("warn", "ACP: idle close or prune failed", {
            error: String(error),
          })
        })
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
            if (this.config.ensureGeminiDir === true) {
              mkdirSync(this.config.geminiDir, { recursive: true, mode: 0o700 })
            } else {
              throw new Error(
                `acp_gemini_dir does not exist or is not a directory: "${this.config.geminiDir}"`,
              )
            }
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
        // The profile-specific spawn env (real HOME and caches retained, S1
        // credential variables stripped) is used as-is.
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
      this.activityCount = 0
      this.armIdleTimer()
      connection.process.exited().then(() => {
        const affected = this.openCodeSessionsOnConnection(connection)
        this.removeIsolatedDir()
        this.releaseSlot()
        this.clearConnectionState(connection)
        if (this.connection === connection) {
          this.connection = null
          this.primaryForkCount = 0
        }
        if (affected.length > 0) {
          const updatedAt = Date.now()
          this.setSessionCacheStates(
            affected.map((sessionID) => ({ sessionID, state: "cold", reason: "closed", updatedAt })),
          )
        }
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
   * `auxGeminiDir` as `--gemini-dir` and `auxCliDirName` as `--cli_dir_name`,
   * and answers every server-side permission or elicitation request cancelled,
   * because auxiliary sessions must never execute tools or be approved on the
   * wire (S7 defense-in-depth, R9).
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
        cliDirName: this.auxCliDirName,
        disableTelemetry: this.config.disableTelemetry,
        // The profile-specific spawn env (real HOME and caches retained, S1
        // credential variables stripped) is used as-is.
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
      connection.process.exited().then(() => {
        this.releaseAuxiliarySlot()
        this.clearConnectionState(connection)
        if (this.auxiliaryConnection === connection) {
          this.auxiliaryConnection = null
        }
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
      this.unmarkSessionLoadedEverywhere(mapped.agySessionId)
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

  private loadedSet(conn: AcpConnection): Set<string> {
    let set = this.loadedSessions.get(conn)
    if (!set) {
      set = new Set()
      this.loadedSessions.set(conn, set)
    }
    return set
  }

  private markSessionLoaded(conn: AcpConnection, sessionId: string): void {
    this.loadedSet(conn).add(sessionId)
  }

  private unmarkSessionLoaded(conn: AcpConnection, sessionId: string): void {
    this.loadedSessions.get(conn)?.delete(sessionId)
    this.appliedConfig.get(conn)?.delete(sessionId)
    this.appliedMcpSignature.get(conn)?.delete(sessionId)
    this.appliedMcpGeneration.get(conn)?.delete(sessionId)
  }

  private mcpSignatureMap(conn: AcpConnection): Map<string, string> {
    let map = this.appliedMcpSignature.get(conn)
    if (!map) {
      map = new Map()
      this.appliedMcpSignature.set(conn, map)
    }
    return map
  }

  private recordAppliedMcpSignature(conn: AcpConnection, sessionId: string, signature: string): void {
    this.mcpSignatureMap(conn).set(sessionId, signature)
  }

  private mcpGenerationMap(conn: AcpConnection): Map<string, number> {
    let map = this.appliedMcpGeneration.get(conn)
    if (!map) {
      map = new Map()
      this.appliedMcpGeneration.set(conn, map)
    }
    return map
  }

  private recordAppliedMcpGeneration(conn: AcpConnection, sessionId: string, generation: number): void {
    this.mcpGenerationMap(conn).set(sessionId, generation)
  }

  private unmarkSessionLoadedEverywhere(sessionId: string): void {
    if (this.connection !== null) this.unmarkSessionLoaded(this.connection, sessionId)
    if (this.auxiliaryConnection !== null) this.unmarkSessionLoaded(this.auxiliaryConnection, sessionId)
  }

  private configMap(conn: AcpConnection): Map<string, { thoughtLevel?: string; mode?: string }> {
    let map = this.appliedConfig.get(conn)
    if (!map) {
      map = new Map()
      this.appliedConfig.set(conn, map)
    }
    return map
  }

  getSessionCacheState(openCodeSessionID: string): SessionCacheState | undefined {
    return this.sessionCacheStates.get(openCodeSessionID)
  }

  markSessionCold(openCodeSessionID: string, reason: SessionCacheReason): void {
    this.setSessionCacheStates([
      { sessionID: openCodeSessionID, state: "cold", reason, updatedAt: Date.now() },
    ])
  }

  private openCodeSessionsOnConnection(conn: AcpConnection | null): string[] {
    const affected = new Set<string>()
    if (conn !== null) {
      const loaded = this.loadedSessions.get(conn)
      if (loaded !== undefined) {
        for (const agySessionId of loaded) {
          if (this.auxAgySessionIds.has(agySessionId)) continue
          const openCodeSessionID = this.agyToOpenCodeSession.get(agySessionId)
          if (openCodeSessionID !== undefined) affected.add(openCodeSessionID)
        }
      }
    }
    if (conn === this.connection) {
      for (const [sessionID, state] of this.sessionCacheStates) {
        if (state.state === "warm") affected.add(sessionID)
      }
    }
    return [...affected]
  }

  private clearCacheTtlTimer(sessionID: string): void {
    const existing = this.cacheTtlTimers.get(sessionID)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.cacheTtlTimers.delete(sessionID)
    }
  }

  private clearCacheTtlTimers(): void {
    for (const timer of this.cacheTtlTimers.values()) {
      clearTimeout(timer)
    }
    this.cacheTtlTimers.clear()
  }

  private setSessionCacheStates(updates: SessionCacheStateUpdate[]): void {
    if (updates.length === 0) return
    const emitted: SessionCacheStateUpdate[] = []
    for (const update of updates) {
      const next = normalizeSessionCacheUpdate(update)
      const prev = this.sessionCacheStates.get(update.sessionID)
      this.sessionCacheStates.set(update.sessionID, next)
      if (next.state === "warm") {
        this.clearCacheTtlTimer(update.sessionID)
        const ttlMs = resolveCacheTtlMs(
          this.sessionLastModelId.get(update.sessionID),
          this.cacheTtlMsOverride,
        )
        if (ttlMs > 0 && !this.disposed) {
          const timer = setTimeout(() => {
            this.cacheTtlTimers.delete(update.sessionID)
            const current = this.sessionCacheStates.get(update.sessionID)
            if (current?.state === "warm") {
              this.setSessionCacheStates([
                { sessionID: update.sessionID, state: "cold", reason: "ttl", updatedAt: Date.now() },
              ])
            }
          }, ttlMs)
          timer.unref?.()
          this.cacheTtlTimers.set(update.sessionID, timer)
        }
      } else {
        this.clearCacheTtlTimer(update.sessionID)
      }
      const changed =
        prev === undefined ||
        prev.state !== next.state ||
        (prev.state === "cold" && next.state === "cold" && prev.reason !== next.reason)
      if (changed) {
        emitted.push(update)
      }
    }
    if (emitted.length === 0 || this.onSessionCacheStateChange === undefined) return
    try {
      this.onSessionCacheStateChange(emitted)
    } catch (error) {
      this.onDiagnostic("debug", "ACP: onSessionCacheStateChange callback failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private clearConnectionState(conn: AcpConnection | null): void {
    if (!conn) return
    this.loadedSessions.delete(conn)
    this.appliedConfig.delete(conn)
    this.appliedMcpSignature.delete(conn)
    this.appliedMcpGeneration.delete(conn)
  }

  /**
   * Apply per-turn session config options to an agy session: `thought_level`
   * from the selected variant's tier (`input.thoughtLevel`), falling back to
   * the configured `acp_thought_level` only when the variant carries none, and
   * `mode` through the same mechanism. When neither source provides a value,
   * nothing is sent and agy's own default applies.
   *
   * The last applied values are tracked per connection and agy session id, so
   * only the diff is sent: a reused session switching variant mid-session
   * receives exactly one `session/set_config_option` on the next turn. A
   * rejection never fails the turn; the rejected value's tracking entry is
   * cleared so the next turn retries it.
   */
  private async applyTurnConfig(
    conn: AcpConnection,
    sessionId: string,
    input: { thoughtLevel?: string; mode?: string },
  ): Promise<void> {
    const config = this.configMap(conn)
    const previous = config.get(sessionId)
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
    config.set(sessionId, now)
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
      const info = await conn.newSession(cwd, meta, mcpServers)
      this.markSessionLoaded(conn, info.sessionId)
      this.recordAppliedMcpSignature(conn, info.sessionId, mcpSignature(mcpServers))
      this.recordAppliedMcpGeneration(conn, info.sessionId, this.mcpRefreshGeneration)
      this.emitAvailableModels(info.models.availableModels)
      return info
    } catch (err) {
      if (meta !== undefined && !this.systemPromptDegraded) {
        this.systemPromptDegraded = true
        console.warn(
          "ACP: systemPrompt.append rejected by agy; degrading to no-append for this conversation",
        )
        const info = await conn.newSession(cwd, undefined, mcpServers)
        this.markSessionLoaded(conn, info.sessionId)
        this.recordAppliedMcpSignature(conn, info.sessionId, mcpSignature(mcpServers))
        this.recordAppliedMcpGeneration(conn, info.sessionId, this.mcpRefreshGeneration)
        this.emitAvailableModels(info.models.availableModels)
        return info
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

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError())
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(createAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function isSessionNotFoundError(err: unknown): boolean {
  if (err !== null && typeof err === "object" && (err as { code?: unknown }).code === -32002) {
    return true
  }
  const message = err instanceof Error ? err.message : String(err)
  return message.includes("-32002") || /session not found|conversation not found/i.test(message)
}

function isPermanentSessionMissing(
  err: unknown,
  agySessionId: string,
  persistentGeminiRoot: string | undefined,
): boolean {
  if (isSessionNotFoundError(err)) return true
  if (persistentGeminiRoot === undefined || persistentGeminiRoot.length === 0) return false
  if (!existsSync(persistentGeminiRoot)) return false
  const convDir = join(persistentGeminiRoot, "antigravity-cli", "conversations")
  try {
    // A dangling conversations symlink (e.g. shared dir unmounted/moved) must
    // not be mistaken for a deleted session database.
    if (lstatSync(convDir).isSymbolicLink() && !existsSync(convDir)) return false
  } catch {
    // Directory genuinely absent under an existing persistent root -> db missing.
  }
  return !existsSync(join(convDir, `${agySessionId}.db`))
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

