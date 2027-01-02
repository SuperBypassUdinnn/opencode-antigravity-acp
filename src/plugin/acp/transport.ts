/**
 * HTTP fetch interceptor for ACP model requests: request parsing, SSE/JSON
 * assembly, and early response return.
 *
 * Purpose: Parse ACP fetch requests, resolve session key from headers, delegate to AcpRuntime.startTurn, stream the response.
 * Data & Logic Flow: fetch parses path/body/headers, resolves identity, estimates outbound prompt tokens, builds SseSynthesizer, starts turn, returns stream.
 * Key Components: AcpTransport, AcpTransportConfig, fetch, systemPromptText, estimatePromptTokens, createMemorySessionStore.
 *
 * Purpose:
 *     Parse an incoming `models/<id>:streamGenerateContent` (or
 *     `:generateContent`) request, resolve the OpenCode session key from the
 *     `x-opencode-session-id` / `x-opencode-acp-kind` headers, delegate turn
 *     execution to `AcpRuntime.startTurn`, and return
 *     `new Response(synthesizer.stream(), { "content-type":
 *     "text/event-stream" })` as soon as the turn handle is available --
 *     before the turn completes. `handle.done` then runs
 *     `synthesizer.onTurnDone(result)` (final `finishReason: "STOP"` frame
 *     carrying occupancy-derived prompt and scaled cache usage) or
 *     `synthesizer.fail(error)` on
 *     failure, so a mid-turn failure is delivered inside the stream and the
 *     stream closes. The non-streaming `:generateContent` path awaits
 *     `handle.done` and assembles the buffered `chunks()` into one JSON
 *     response. Runtime and protocol modules never import
 *     `@opencode/plugin` or `@opencode/schema`.
 *
 * Data & Logic Flow:
 *     fetch() -> parse path/body/headers -> identity.resolve({ sessionID,
 *     requestKind }) -> build SseSynthesizer -> startTurn(input, { onUpdate:
 *     synthesizer.onUpdate }) -> return stream Response immediately ->
 *     background prompt streams frames into the sink -> handle.done resolves
 *     with onTurnDone (close) or rejects with fail (error frame + close).
 *     Failure before the first byte rejects the fetch; failure after the
 *     first byte is delivered inside the stream so the client never hangs on
 *     an open stream.
 *
 * Key Components:
 *     AcpTransport class, AcpTransportConfig, fetch(), systemPromptText(),
 *     estimatePromptTokens() (outbound fallback estimate passed to
 *     SseSynthesizer), createMemorySessionStore(), emptyMcpCatalog.
 */
import { AcpRuntime } from "./runtime"
import type { AcpTurnHandle, AcpTurnSink } from "./runtime"
import type { ChildRegistry } from "./child-registry"
import type { AcpConnection, SpawnAcpProcess } from "./connection"
import { SseSynthesizer } from "./synthesizer"
import { estimatePromptTokens } from "./turn-usage"
import type { AcpToolNarrationMode } from "./dialect"
import type { GeminiContent } from "./session-map"
import type { VerifiedWindow } from "./verified-window"
import { createOpencodeSessionIdentity, requestKindFromHeader } from "./host/opencode-session-identity"
import type {
  AcpRequestKind,
  AcpSessionKey,
  AcpSessionRecord,
  AcpToolCallObservation,
  CompactionEpochSignal,
  EditAttributionBridge,
  FormGateway,
  McpCatalog,
  PermissionGateway,
  SessionIdentity,
  SessionStore,
  SubagentSessionBridge,
  ToolPartGateway,
} from "./ports"
import { createOpencodePermissionGateway } from "./host/opencode-permission-gateway"
import type { ProfileInfo } from "../profiles/service"
import { XHIGH_TIER_BUDGET } from "./model-tiers"

/**
 * Inlined from the deleted `src/plugin/request-helpers.ts`: extracts the
 * variant thinking config from OpenCode's `providerOptions.google` and the
 * `generationConfig` fallback. Only the fields used by `resolveAcpThinkingTier`
 * are implemented.
 */
interface AcpVariantThinkingConfig {
  thinkingLevel?: string
  thinkingBudget?: number
}

function extractAcpVariantThinkingConfig(
  providerOptions: Record<string, unknown> | undefined,
  generationConfig?: Record<string, unknown> | undefined
): AcpVariantThinkingConfig | undefined {
  const result: AcpVariantThinkingConfig = {}
  const google = (providerOptions?.google) as Record<string, unknown> | undefined
  if (google) {
    if (typeof google.thinkingLevel === "string") {
      result.thinkingLevel = google.thinkingLevel
    } else if (google.thinkingConfig && typeof google.thinkingConfig === "object") {
      const tc = google.thinkingConfig as Record<string, unknown>
      if (typeof tc.thinkingLevel === "string") {
        result.thinkingLevel = tc.thinkingLevel
      } else if (typeof tc.thinkingBudget === "number") {
        result.thinkingBudget = tc.thinkingBudget
      }
    }
  }
  if (result.thinkingBudget === undefined && !result.thinkingLevel && generationConfig) {
    if (generationConfig.thinkingConfig && typeof generationConfig.thinkingConfig === "object") {
      const tc = generationConfig.thinkingConfig as Record<string, unknown>
      if (typeof tc.thinkingLevel === "string") {
        result.thinkingLevel = tc.thinkingLevel
      } else if (typeof tc.thinkingBudget === "number") {
        result.thinkingBudget = tc.thinkingBudget
      }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/**
 * Inlined from the deleted `src/plugin/transform/model-resolver.ts`: converts a
 * numeric thinking budget to a Gemini 3 thinking level.
 */
function budgetToAcpGemini3Level(budget: number): "low" | "medium" | "high" | "xhigh" {
  if (budget >= XHIGH_TIER_BUDGET) return "xhigh"
  if (budget <= 8192) return "low"
  if (budget <= 16384) return "medium"
  return "high"
}

/**
 * Extract the system prompt text from a Gemini `systemInstruction` value,
 * which may be a plain string or `{ parts: [{ text }] }`. Returns undefined
 * when no text is present.
 */
function systemPromptText(systemInstruction: unknown): string | undefined {
  if (typeof systemInstruction === "string") return systemInstruction
  if (systemInstruction && typeof systemInstruction === "object") {
    const parts = (systemInstruction as { parts?: unknown }).parts
    if (Array.isArray(parts)) {
      const texts = parts
        .filter(
          (p): p is { text: string } =>
            typeof p === "object" && p !== null && typeof (p as { text?: unknown }).text === "string",
        )
        .map((p) => (p as { text: string }).text)
      if (texts.length > 0) return texts.join("\n")
    }
  }
  return undefined
}

/**
 * Resolve the selected variant thinking tier from a parsed request body.
 * `thinkingLevel` wins directly; otherwise a numeric `thinkingBudget` maps
 * through `budgetToGemini3Level`. The `xhigh` variant arrives serialized as
 * the `XHIGH_TIER_BUDGET` sentinel, so the budget channel maps back to
 * `xhigh` and must never be clamped to `high`. Returns `undefined` when the
 * body carries no thinking config.
 */
export function resolveAcpThinkingTier(body: Record<string, unknown>): string | undefined {
  const config = extractAcpVariantThinkingConfig(
    body.providerOptions as Record<string, unknown> | undefined,
    body.generationConfig as Record<string, unknown> | undefined,
  )
  if (config?.thinkingLevel) return config.thinkingLevel
  if (typeof config?.thinkingBudget === "number") return budgetToAcpGemini3Level(config.thinkingBudget)
  return undefined
}

/**
 * The thinking tiers agy advertises through `session/set_config_option("thought_level")`.
 * Any variant id outside this set is ignored: an unknown tier never sends an
 * invalid value to agy.
 */
const THOUGHT_LEVELS = new Set(["low", "medium", "high", "xhigh"])

/**
 * Resolve the turn's reasoning tier. The `x-opencode-model-variant` header,
 * forwarded by the `model.request` hook from the selected model ref, is
 * authoritative: when it names an advertised tier it wins outright. Otherwise
 * the request body's thinking config is the fallback via
 * `resolveAcpThinkingTier`, so hosts that forward a tier in the body still
 * work. Returns `undefined` when neither source names an advertised tier.
 */
export function resolveAcpThoughtLevel(
  variantHeader: string | undefined,
  body: Record<string, unknown>,
): string | undefined {
  if (variantHeader !== undefined && THOUGHT_LEVELS.has(variantHeader)) {
    return variantHeader
  }
  return resolveAcpThinkingTier(body)
}

/**
 * Compose the agy wire model id from the requested base model id and the
 * selected variant tier. OpenCode registers a tier family as one base model
 * with tier variants (`gemini-4-neon` + variant `high`), while agy advertises
 * and applies `session/set_model` by the tiered id (`gemini-4-neon-high`). A
 * base id and an advertised variant tier compose to the tiered wire id; an id
 * that already carries a tier suffix, or a request without an advertised
 * tier, is returned unchanged. `AcpConnection.setModel` falls back to the
 * base id when agy rejects the tiered one.
 */
export function composeAcpModelId(modelId: string, variantTier: string | undefined): string {
  if (variantTier === undefined || !THOUGHT_LEVELS.has(variantTier)) return modelId
  if (/-(minimal|low|medium|high|xhigh)$/.test(modelId)) return modelId
  return `${modelId}-${variantTier}`
}

/**
 * Resolve the agy session mode carried by an OpenCode turn. Only the `plan`
 * agent on a primary (`chat`) turn maps to agy's `plan` session mode. Every
 * other agent id, a missing header, and aux request kinds (`title`,
 * `compaction`, `generate`) resolve to `undefined`: send nothing and let
 * agy's default apply. `accept-edits` and `auto` must never be sent -- agy's
 * permission gateway is the only approval path, and those modes would approve
 * edits inside agy without asking OpenCode. A custom OpenCode agent literally
 * named `auto` or `accept-edits` therefore still resolves to `undefined`.
 */
export function resolveAcpMode(agentHeader: string | undefined, kind: AcpRequestKind): string | undefined {
  if (agentHeader === "plan" && kind === "primary") return "plan"
  return undefined
}

/**
 * Parse the `x-opencode-compaction-epoch` request header into a compaction
 * epoch signal. Absent header (`null`) means a stock OpenCode host: keep the
 * legacy `<conversation-checkpoint>` tag fallback. An authoritative fork host
 * always sends the header: `""` / `"none"` means pre-compaction history
 * (`epoch: undefined`), any other trimmed value is the compaction epoch id.
 */
export function parseCompactionEpochHeader(header: string | null): CompactionEpochSignal {
  if (header === null) return { authoritative: false }
  const trimmed = header.trim()
  if (trimmed === "" || trimmed.toLowerCase() === "none") return { authoritative: true, epoch: undefined }
  return { authoritative: true, epoch: trimmed }
}

/**
 * Session identity is taken from the OpenCode request headers:
 * `x-opencode-session-id`, falling back to `x-opencode-session`. A missing
 * header yields no session id and the identity port falls back to an
 * ephemeral key (callers outside OpenCode). The request kind comes from
 * `x-opencode-acp-kind` via `requestKindFromHeader`; missing means primary.
 * The transport builds the key with `identity.resolve` and hands it to the
 * runtime, which keys persistence and the session map by the OpenCode session
 * id.
 */

/**
 * Configuration for the ACP transport lazy singleton lifecycle.
 */
export interface AcpTransportConfig {
  agyPath: string
  minVersion: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
  autoApprove: boolean
  mcpScope: "managed" | "isolated" | "inherit" | "custom"
  geminiDir: string
  // The effective acp_mcp_transport value. undefined is treated as "native".
  mcpTransport?: "native" | "bridge"
  // When true, a missing custom geminiDir is created on spawn (used for the
  // derived named-profile root <profile.home>/.gemini). Explicit user
  // acp_gemini_dir configuration keeps the strict missing-directory error.
  ensureGeminiDir?: boolean
  homeMirror?: string[]
  disableTelemetry: boolean
  maxConcurrentChildren: number
  toolNarration?: AcpToolNarrationMode
  // Bound for waiting on a permission decision. Defaults to PERMISSION_WAIT_MS
  // in the runtime when not set.
  permissionWaitMs?: number
  mcp?: McpCatalog
  forms?: FormGateway
  // Whether the host exposes a form-capable client surface (`ctx.session.form`).
  // When false, turns are headless for elicitation purposes: no client is able
  // to answer an elicitation form, so agy falls back to the numbered text
  // question instead of waiting on a form nobody can fill.
  formsAvailable?: boolean
  // Whether auxiliary (title/compaction/generate) requests proceed through agy
  // ("agy") or are rejected locally before spawning ("skip").
  auxRequests?: "agy" | "skip"
  // Where eligible compaction requests run when auxRequests is "agy":
  // "in-place" reuses the warm loaded primary session with tool-free gating
  // and automatic aux fallback; "aux" always uses the isolated auxiliary child.
  compactionStrategy?: "in-place" | "aux"
  // Per-profile spawn environment (real HOME and cache paths retained for
  // runtime children, S1 credential variables stripped, named profiles pinned
  // to file-token storage). Used as-is for the agy child;
  // AGY_CLI_DISABLE_AUTO_UPDATE is always added by the connection.
  spawnEnv?: NodeJS.ProcessEnv
  // The profile this transport's stack runs under, passed to auxiliary turns so
  // the guard can enforce the per-profile deny-all settings.
  profile?: ProfileInfo
  // Display-only tool part gateway: reflects agy tool calls into the OpenCode
  // transcript as native tool parts on cores that expose ctx.session.toolPart.
  // Undefined on older cores; the synthesizer then narrates tool calls as text.
  toolParts?: ToolPartGateway
  // Content-free edit attribution sink (P-20261227-01): records which OpenCode
  // session's agy tool calls touched which paths. Observations are recorded
  // even when tool parts are unavailable; turns without a session header are
  // never recorded. Recording never affects display or narration.
  editAttribution?: EditAttributionBridge
  // Shadow external child sessions for agy subagents (option 3b): mirrors
  // invoke_subagent tool calls into read-only OpenCode child sessions with
  // standard subagent metadata. Recording never affects display or narration.
  subagentSessions?: SubagentSessionBridge
  // Resolves the OpenCode session's project directory for the per-session
  // `session/new` cwd (Phase 2c, spec 8.2). Undefined or a failed resolution
  // falls back to the runtime cwd (the host location).
  cwdForSession?: (sessionID: string) => Promise<string | undefined>
  // The `thought_level` applied when a turn carries no variant thinking tier;
  // unset leaves agy's own default in place and never sends `session/set_config_option`.
  acp_thought_level?: string
  // Deid integration gating, read from acp_deid_integration / acp_deid_mode / acp_deid_strict_*.
  acpDeidIntegration?: boolean
  acpDeidMode?: "partial" | "strict"
  acpDeidStrictMediaExtensions?: string[]
  acpDeidStrictDenyTools?: string[]
  // Tool exposure resolved from acp_tool_expose / acp_tool_expose_allowlist,
  // with optional loopback bridge credentials and per-tool permit hook.
  toolExposure?: {
    enabled: boolean
    allowlist: string[]
    bridgeUrl?: string
    bridgeToken?: string
    resolveBridgeToken?: (openCodeSessionID: string) => string | undefined
    isToolPermitted?: (toolName: string) => boolean
    mcpSurfaces?: ReadonlyArray<"tools" | "resources" | "prompts">
  }
  // Proactive session/fork checkpointing (Option B). Defaults to 0 in
  // bare runtime fixtures so existing tests stay unchanged; v2.ts forwards
  // registry defaults (5 / 24 / false).
  revertCheckpoints?: number
  revertMaxForksPerProcess?: number
  revertPruneOnRecycle?: boolean
  // Resolves live Tier 1 turn-level config on every turn. Each field is
  // optional and falls back to the matching static AcpTransportConfig field
  // when absent. Kept out of `AcpRuntime` reads so existing runtime behavior
  // is unchanged; only `startStructuredTurn` (and the `fetch` path that shares
  // it) consumes it.
  resolveTurnConfig?: () => TurnLiveConfig
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

/**
 * Tier 1 turn-level knobs that `AcpTransport` / `SseSynthesizer` /
 * `AcpLanguageModelV3` can read dynamically per turn through
 * `resolveTurnConfig`. Every field is optional and falls back to the static
 * `AcpTransportConfig.*` default when absent.
 */
export interface TurnLiveConfig {
  toolDisplay?: "auto" | "native" | "narration"
  toolNarration?: AcpToolNarrationMode
  auxRequests?: "agy" | "skip"
  compactionStrategy?: "in-place" | "aux"
  thoughtLevel?: string
  permissionFallback?: "deny" | "allow"
  revertCheckpoints?: number
  revertMaxForksPerProcess?: number
  revertPruneOnRecycle?: boolean
  subagentShadowSessions?: boolean
}

/**
 * Parameters for a direct structured turn through `AcpTransport.startStructuredTurn`.
 * The caller parses the request into `GeminiContent[]` and supplies the sink that
 * receives agy updates; the transport resolves session identity, Tier 1 config,
 * and turn establishment.
 */
export interface StructuredTurnParams {
  modelId: string
  contents: GeminiContent[]
  systemPrompt?: string
  headers: Headers
  body?: Record<string, unknown>
  signal?: AbortSignal
}

/**
 * Result of `AcpTransport.startStructuredTurn`: the established turn handle,
 * session key, and bookkeeping callbacks the caller wires into turn completion.
 */
export interface StructuredTurnSession {
  handle: AcpTurnHandle
  key: AcpSessionKey
  sessionID?: string
  requestKind: AcpRequestKind
  isCompaction: boolean
  modelId: string
  promptEstimateTokens: number
  toolDisplay: "auto" | "native" | "narration"
  toolNarration: AcpToolNarrationMode
  recordVerifiedWindow: (modelId: string, window: VerifiedWindow) => void
  notifyParentTurnEnd: (outcome: "completed" | "cancelled" | "failed") => void
}

/** Derives the synthesizer display mode from the detected tool-part capability:
 * "native" when the host exposes display-only tool parts, "narration"
 * otherwise. The transport passes this to the SseSynthesizer constructor. */
export function synthesizerDisplayMode(toolParts: ToolPartGateway | undefined): "native" | "narration" {
  return toolParts ? "native" : "narration"
}

/**
 * Thin wrapper around the ACP runtime. The transport parses the fetch
 * request, assembles the Gemini SSE response, and owns the
 * `SseSynthesizer`; turn execution (session establishment, planning, prompt
 * delivery, notice classification, session-map commitment) lives in
 * `AcpRuntime`.
 */
export class AcpTransport {
  private readonly runtime: AcpRuntime
  private readonly identity: SessionIdentity
  private readonly store: SessionStore
  private readonly config: AcpTransportConfig
  private readonly profile: ProfileInfo | undefined

  constructor(opts: {
    config: AcpTransportConfig
    cwd: string
    runtime?: AcpRuntime
    identity?: SessionIdentity
    store?: SessionStore
    spawnProcess?: SpawnAcpProcess
    registry?: ChildRegistry
    permission?: PermissionGateway
    forms?: FormGateway
    profile?: ProfileInfo
  }) {
    this.config = opts.config
    this.identity = opts.identity ?? createOpencodeSessionIdentity()
    this.store = opts.store ?? createMemorySessionStore()
    this.profile = opts.profile
    this.runtime =
      opts.runtime ??
      new AcpRuntime({
        config: opts.config,
        cwd: opts.cwd,
        identity: this.identity,
        store: this.store,
        mcp: opts.config.mcp ?? emptyMcpCatalog,
        forms: opts.forms,
        spawnProcess: opts.spawnProcess,
        registry: opts.registry,
        onDiagnostic: opts.config.onDiagnostic,
        toolExposure: opts.config.toolExposure,
        permission: opts.permission ?? createOpencodePermissionGateway({
          assert: async () => {
            throw new Error("ACP permission bridge is not wired to ctx.permission.assert")
          },
          fallback: opts.config.permissionFallback,
          onDiagnostic: opts.config.onDiagnostic ?? (() => {}),
        }),
      })
  }

  ensureConnection(): Promise<AcpConnection> {
    return this.runtime.ensureConnection()
  }

  isAlive(): boolean {
    return this.runtime.isAlive()
  }

  markFlagged(flag: "tosDisabled" | "verificationRequired" | "licenseRequired"): void {
    this.runtime.markFlagged(flag)
  }

  getFlags(): { tosDisabled: boolean; verificationRequired: boolean; licenseRequired: boolean } {
    return this.runtime.getFlags()
  }

  forgetSession(key: string): void {
    this.runtime.forgetSession(key)
  }

  close(): Promise<void> {
    return this.runtime.close()
  }

  beginActivity(): void {
    this.runtime.beginActivity()
  }

  endActivity(): void {
    this.runtime.endActivity()
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose()
  }

  /**
   * Establish a direct structured turn shared by `fetch()` and the AISDK
   * `AcpLanguageModelV3` path. Reads live Tier 1 overrides on every turn
   * (falling back to static config), enforces `acp_aux_requests === "skip"`
   * for non-primary turns before any agy session is established or spawned,
   * and returns a `StructuredTurnSession` whose `recordVerifiedWindow` is a
   * no-op on compaction turns and whose idempotent `notifyParentTurnEnd`
   * guards `parentTurnEnded` and `subagentShadowSessions !== false`.
   */
  async startStructuredTurn(params: StructuredTurnParams, sink: AcpTurnSink): Promise<StructuredTurnSession> {
    // Read live Tier 1 overrides on every turn, falling back to static config.
    const live = this.config.resolveTurnConfig?.() ?? {}
    const toolDisplay = live.toolDisplay ?? "auto"
    const toolNarration = live.toolNarration ?? this.config.toolNarration ?? "summary"
    const auxRequests = live.auxRequests ?? this.config.auxRequests ?? "agy"
    const subagentShadowSessions = live.subagentShadowSessions !== false

    const headers = params.headers
    const body = params.body ?? {}
    const variantHeader = headers.get("x-opencode-model-variant") ?? undefined
    // Header first, body thinking config as fallback, then the live/static
    // acp_thought_level default. An advertised tier always wins.
    const thoughtLevel = resolveAcpThoughtLevel(variantHeader, body) ?? live.thoughtLevel ?? this.config.acp_thought_level
    const turnModelId = composeAcpModelId(params.modelId, thoughtLevel)
    const sessionID = headers.get("x-opencode-session-id") ?? headers.get("x-opencode-session") ?? undefined
    const requestKind = requestKindFromHeader(headers.get("x-opencode-acp-kind") ?? undefined)
    const isCompaction = requestKind === "compaction"

    // Auxiliary requests are rejected locally before any agy session is
    // established or spawned when acp_aux_requests is "skip".
    if (auxRequests === "skip" && requestKind !== "primary") {
      throw new Error(
        `auxiliary ${requestKind} requests are disabled: acp_aux_requests is set to "skip"`,
      )
    }

    const agentHeader = headers.get("x-opencode-agent") ?? undefined
    const mode = resolveAcpMode(agentHeader, requestKind)
    const headless = headers.get("x-opencode-client") === null || this.config.formsAvailable === false
    const compactionEpoch =
      requestKind === "primary" ? parseCompactionEpochHeader(headers.get("x-opencode-compaction-epoch")) : undefined
    const key = this.identity.resolve({ sessionID, requestKind })

    const promptEstimateTokens = estimatePromptTokens(params.systemPrompt, params.contents)

    let sessionCwd: string | undefined
    if (sessionID !== undefined && this.config.cwdForSession !== undefined) {
      sessionCwd = await this.config.cwdForSession(sessionID).catch((error: unknown) => {
        this.config.onDiagnostic?.("warn", "ACP: cwdForSession failed; using the runtime cwd", {
          sessionID,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      })
    }

    const handle = await this.runtime.startTurn(
      {
        key,
        modelId: turnModelId,
        contents: params.contents,
        systemPrompt: params.systemPrompt,
        headless,
        thoughtLevel,
        mode,
        profile: this.profile,
        cwd: sessionCwd,
        ...(compactionEpoch !== undefined ? { compactionEpoch } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      },
      { onUpdate: (update) => sink.onUpdate(update) },
    )

    const isPrimaryTurn = requestKind === "primary" && !isCompaction
    let parentTurnEnded = false
    const notifyParentTurnEnd = (outcome: "completed" | "cancelled" | "failed"): void => {
      if (!isPrimaryTurn || !sessionID || parentTurnEnded || !subagentShadowSessions) return
      parentTurnEnded = true
      try {
        this.config.subagentSessions?.onParentTurnEnd?.({ openCodeSessionID: sessionID, outcome })
      } catch (error) {
        this.config.onDiagnostic?.("debug", "ACP: shadow subagent onParentTurnEnd failed", {
          openCodeSessionID: sessionID,
          outcome,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    const recordVerifiedWindow: StructuredTurnSession["recordVerifiedWindow"] = (
      modelId: string,
      window: VerifiedWindow,
    ): void => {
      if (isCompaction) return
      void this.runtime.recordVerifiedWindow(modelId, window)
    }

    return {
      handle,
      key,
      sessionID,
      requestKind,
      isCompaction,
      modelId: turnModelId,
      promptEstimateTokens,
      toolDisplay,
      toolNarration,
      recordVerifiedWindow,
      notifyParentTurnEnd,
    }
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    let url: URL
    let bodyStr: string | undefined
    if (input instanceof Request) {
      url = new URL(input.url)
      bodyStr = await input.text()
    } else {
      url = input instanceof URL ? input : new URL(String(input))
      bodyStr = typeof init?.body === "string" ? init.body : undefined
    }
    const body = bodyStr ? JSON.parse(bodyStr) : {}
    const m = url.pathname.match(/\/models\/([^/:]+):(streamGenerateContent|generateContent)$/)
    if (!m) {
      throw new Error(`Unsupported ACP request path: ${url.pathname}`)
    }
    const modelId = m[1]!
    const stream = m[2] === "streamGenerateContent"
    const contents = (body.contents as GeminiContent[] | undefined) ?? []
    const systemInstruction = body.systemInstruction

    const systemPrompt =
      systemInstruction !== undefined ? systemPromptText(systemInstruction) : undefined
    const headers =
      input instanceof Request
        ? input.headers
        : init?.headers !== undefined
          ? new Headers(init.headers)
          : new Headers()

    const sessionID = headers.get("x-opencode-session-id") ?? headers.get("x-opencode-session") ?? undefined
    const requestKind = requestKindFromHeader(headers.get("x-opencode-acp-kind") ?? undefined)
    const isCompaction = requestKind === "compaction"

    // Live Tier 1 config read once per turn; startStructuredTurn reads the same
    // source so the synthesizer and the turn stay consistent.
    const live = this.config.resolveTurnConfig?.() ?? {}
    const toolDisplay = live.toolDisplay ?? "auto"
    const toolNarration = live.toolNarration ?? this.config.toolNarration ?? "summary"
    const displayMode = isCompaction
      ? "narration"
      : toolDisplay === "narration"
        ? "narration"
        : toolDisplay === "native"
          ? "native"
          : synthesizerDisplayMode(this.config.toolParts)
    const synthesizerToolNarration = isCompaction ? "off" : toolNarration

    const toolParts = this.config.toolParts
    const editAttribution = this.config.editAttribution
    const subagentSessions = this.config.subagentSessions
    const promptEstimateTokens = estimatePromptTokens(systemPrompt, contents)
    let cancelTurn: (() => void) | undefined
    const synthesizer = new SseSynthesizer({
      modelId,
      promptEstimateTokens,
      displayMode,
      toolNarration: synthesizerToolNarration,
      onCancel: () => {
        cancelTurn?.()
      },
      // Tool parts need the OpenCode session the turn belongs to; without the
      // header (callers outside OpenCode) there is nothing to publish onto and
      // nothing to attribute either, so the bridge stays silent (P-20261227-01
      // scoping). With a session, the bridge records path-only observations
      // alongside the reflection and never influences its narration result.
      // Compaction turns suppress tool observation so no tool cards, edit
      // attribution, or shadow subagents are recorded.
      ...(!isCompaction && sessionID && toolDisplay !== "narration" && (toolParts || editAttribution || subagentSessions)
        ? {
            onToolObservation: async (observation: AcpToolCallObservation) => {
              if (editAttribution) editAttribution.record(observation, { openCodeSessionID: sessionID })
              if (subagentSessions) subagentSessions.record(observation, { openCodeSessionID: sessionID })
              if (!toolParts) return false
              return toolParts.reflect(observation, { openCodeSessionID: sessionID })
            },
          }
        : {}),
      // Persist the verified per-model window (usage_update occupancy) under a
      // per-model storage key once the turn settles (spec 7.1.1). Compaction
      // turns omit this callback so they cannot pollute the verified window.
      ...(!isCompaction
        ? {
            onVerifiedWindow: (modelId, window) => {
              void this.runtime.recordVerifiedWindow(modelId, window)
            },
          }
        : {}),
    })
    synthesizer.start()

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const session = await this.startStructuredTurn(
      {
        modelId,
        contents,
        systemPrompt,
        headers,
        body,
        ...(signal ? { signal } : {}),
      },
      { onUpdate: (update) => synthesizer.onUpdate(update) },
    )
    cancelTurn = session.handle.cancel
    // The prompt frame was written to agy when startTurn resolved: attribute
    // usage_update observations to this turn only from here on (spec 7.1.1).
    synthesizer.markPromptWritten()

    session.handle.done.then((outcome) => {
      synthesizer.onTurnDone(outcome.result ?? { stopReason: "end_turn" })
      session.notifyParentTurnEnd(turnEndOutcome(outcome.result?.stopReason))
    }).catch((error) => {
      synthesizer.fail(error)
      session.notifyParentTurnEnd(isAbortOrCancelError(error) ? "cancelled" : "failed")
    })

    if (stream) {
      return new Response(synthesizer.stream(), {
        headers: { "content-type": "text/event-stream" },
      })
    }
    const outcome = await session.handle.done
    synthesizer.onTurnDone(outcome.result ?? { stopReason: "end_turn" })
    session.notifyParentTurnEnd(turnEndOutcome(outcome.result?.stopReason))
    await synthesizer.flush()
    const chunks = synthesizer.chunks()
    let text = ""
    for (const chunk of chunks) {
      const m2 = chunk.match(/^data: (.+)$/m)
      if (m2) {
        try {
          const frame = JSON.parse(m2[1]!)
          const parts = frame.candidates?.[0]?.content?.parts
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (part && typeof part === "object" && typeof (part as { text?: string }).text === "string") {
                text += (part as { text: string }).text
              }
            }
          }
        } catch {
          // ignore malformed frames when assembling the non-stream body
        }
      }
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
      }),
      { headers: { "content-type": "application/json" } },
    )
  }
}

function turnEndOutcome(stopReason: string | undefined): "completed" | "cancelled" {
  return stopReason === "cancelled" || stopReason === "canceled" ? "cancelled" : "completed"
}

function isAbortOrCancelError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === "AbortError") return true
  return /\b(abort|aborted|cancel|canceled|cancelled)\b/i.test(error.message)
}

function createMemorySessionStore(): SessionStore {
  const records = new Map<string, AcpSessionRecord>()
  return {
    load: async (openCodeSessionID: string): Promise<AcpSessionRecord | undefined> =>
      records.get(openCodeSessionID),
    save: async (record: AcpSessionRecord): Promise<void> => {
      records.set(record.openCodeSessionID, record)
    },
    remove: async (openCodeSessionID: string): Promise<void> => {
      records.delete(openCodeSessionID)
    },
  }
}

/**
 * A catalog that mirrors no MCP servers. Used as the default when the
 * transport is constructed without one; the runtime then runs turns without
 * MCP servers instead of failing.
 */
const emptyMcpCatalog: McpCatalog = {
  list: async () => [],
  signature: () => "",
}

/**
 * Moved to `src/plugin/acp/runtime.ts` with the turn logic; re-exported here
 * so existing imports (`./transport`) keep working.
 */
export { validateSystemPromptAppend } from "./runtime"

