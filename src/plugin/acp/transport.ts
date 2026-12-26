/**
 * HTTP fetch interceptor for ACP model requests: request parsing, SSE/JSON
 * assembly, and early response return.
 *
 * Purpose: Parse ACP fetch requests, resolve session key from headers, delegate to AcpRuntime.startTurn, stream the response.
 * Data & Logic Flow: fetch parses path/body/headers, resolves identity, builds SseSynthesizer, starts turn, returns stream.
 * Key Components: AcpTransport, AcpTransportConfig, fetch, systemPromptText, createMemorySessionStore.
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
 *     carrying agy's turn-result usage) or `synthesizer.fail(error)` on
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
 *     createMemorySessionStore(), emptyMcpCatalog.
 */
import { AcpRuntime } from "./runtime"
import type { ChildRegistry } from "./child-registry"
import type { AcpConnection, SpawnAcpProcess } from "./connection"
import { SseSynthesizer } from "./synthesizer"
import type { AcpToolNarrationMode } from "./dialect"
import type { GeminiContent } from "./session-map"
import { createOpencodeSessionIdentity, requestKindFromHeader } from "./host/opencode-session-identity"
import type {
  AcpRequestKind,
  AcpSessionRecord,
  FormGateway,
  McpCatalog,
  PermissionGateway,
  SessionIdentity,
  SessionStore,
  ToolPartGateway,
} from "./ports"
import { createOpencodePermissionGateway } from "./host/opencode-permission-gateway"
import type { ProfileInfo } from "../profiles/service"
import { XHIGH_TIER_BUDGET } from "../config/models"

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
  // Per-profile spawn environment (HOME set to the profile home, credential
  // variables stripped). Used as-is for the agy child; real HOME is never merged
  // back in. AGY_CLI_DISABLE_AUTO_UPDATE is always added by the connection.
  spawnEnv?: NodeJS.ProcessEnv
  // The profile this transport's stack runs under, passed to auxiliary turns so
  // the guard can enforce the per-profile deny-all settings.
  profile?: ProfileInfo
  // Display-only tool part gateway: reflects agy tool calls into the OpenCode
  // transcript as native tool parts on cores that expose ctx.session.toolPart.
  // Undefined on older cores; the synthesizer then narrates tool calls as text.
  toolParts?: ToolPartGateway
  // The `thought_level` applied when a turn carries no variant thinking tier;
  // unset leaves agy's own default in place and never sends `session/set_config_option`.
  acp_thought_level?: string
  // Deid integration gating, read from acp_deid_integration / acp_deid_mode.
  acpDeidIntegration?: boolean
  acpDeidMode?: "partial" | "strict"
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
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

    const variantHeader = headers.get("x-opencode-model-variant") ?? undefined
    const thoughtLevel = resolveAcpThoughtLevel(variantHeader, body)
    // The resolved tier (header first, body thinking config as fallback) is
    // also what composes the tiered wire model id, so hosts that forward the
    // tier only in the body still select the tiered agy model.
    const turnModelId = composeAcpModelId(modelId, thoughtLevel)
    const sessionID = headers.get("x-opencode-session-id") ?? headers.get("x-opencode-session") ?? undefined
    const requestKind = requestKindFromHeader(headers.get("x-opencode-acp-kind") ?? undefined)
    const key = this.identity.resolve({ sessionID, requestKind })
    // With acp_aux_requests=skip, auxiliary request kinds are rejected locally
    // before any agy session is established or spawned. Primary requests are
    // unaffected.
    if (this.config.auxRequests === "skip" && requestKind !== "primary") {
      throw new Error(
        `auxiliary ${requestKind} requests are disabled: acp_aux_requests is set to "skip"`,
      )
    }
    const agentHeader = headers.get("x-opencode-agent") ?? undefined
    const mode = resolveAcpMode(agentHeader, requestKind)
    // A turn is pre-classified as headless when no OpenCode client header is
    // present (direct callers) or the host exposes no form bridge at all
    // (`formsAvailable`). `opencode run` sends the client header and the server
    // form bridge exists, so its non-interactive status is detected by the form
    // gateway when the run client auto-cancels the created form; the gateway
    // answers the elicitation with an error so agy falls back to the numbered
    // text question instead of waiting on an unanswered form.
    const headless = headers.get("x-opencode-client") === null || this.config.formsAvailable === false

    const toolParts = this.config.toolParts
    const synthesizer = new SseSynthesizer({
      modelId,
      displayMode: synthesizerDisplayMode(toolParts),
      toolNarration: this.config.toolNarration ?? "summary",
      // Tool parts need the OpenCode session the turn belongs to; without the
      // header (callers outside OpenCode) there is nothing to publish onto.
      ...(toolParts && sessionID
        ? {
            onToolObservation: (observation) =>
              toolParts.reflect(observation, { openCodeSessionID: sessionID }),
          }
        : {}),
      // Persist the verified per-model window (usage_update occupancy) under a
      // per-model storage key once the turn settles (spec 7.1.1).
      onVerifiedWindow: (modelId, window) => {
        void this.runtime.recordVerifiedWindow(modelId, window)
      },
    })
    synthesizer.start()

    const handle = await this.runtime.startTurn(
      { key, modelId: turnModelId, contents, systemPrompt, headless, thoughtLevel, mode, profile: this.profile },
      { onUpdate: (update) => synthesizer.onUpdate(update) },
    )
    // The prompt frame was written to agy when startTurn resolved: attribute
    // usage_update observations to this turn only from here on (spec 7.1.1).
    synthesizer.markPromptWritten()
    handle.done.then((outcome) => {
      synthesizer.onTurnDone(outcome.result ?? { stopReason: "end_turn" })
    }).catch((error) => {
      synthesizer.fail(error)
    })

    if (stream) {
      return new Response(synthesizer.stream(), {
        headers: { "content-type": "text/event-stream" },
      })
    }
    const outcome = await handle.done
    synthesizer.onTurnDone(outcome.result ?? { stopReason: "end_turn" })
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

