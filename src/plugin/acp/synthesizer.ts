/**
 * Incremental SSE frame synthesis for ACP turns.
 *
 * Purpose: Convert AcpUpdate notifications and turn results into native generativelanguage SSE frames with occupancy-derived usage, delivered progressively.
 * Data & Logic Flow: onUpdate enqueues frames and tracks attributed occupancy; onTurnDone resolves usage via resolveTurnUsage and closes with STOP frame; fail emits error frame then closes.
 * Key Components: SseSynthesizer class; start/onUpdate/onTurnDone/fail/stream/chunks; frame buffer; stream controller; promptEstimateTokens; resolveTurnUsage.
 *
 * Purpose:
 *     Convert AcpUpdate notifications and the AcpTurnResult into native
 *     generativelanguage SSE `data: ...` frames (@ai-sdk/google parses
 *     `{"candidates":[...]}` at the top level) and deliver them
 *     progressively. `stream()` returns a ReadableStream that flushes frames
 *     buffered before the stream was created and delivers frames pushed
 *     afterwards as they arrive, staying open until onTurnDone() or fail()
 *     closes it. `fail(error)` delivers a mid-turn failure inside the stream
 *     as a final text part with finishReason "STOP" plus a warning log,
 *     because the @ai-sdk/google stream parser cannot surface a mid-stream
 *     error envelope. A consumer-cancelled stream detaches its controller
 *     and drops later updates so an abandoned turn cannot enqueue onto a
 *     closed controller.
 *
 * Data & Logic Flow:
 *     onUpdate() accumulates text/thought/narration/usage and enqueues one
 *     frame per notification into the shared buffer and, once a controller is
 *     attached by stream(), directly to the controller. onTurnDone(result)
 *     appends the final finishReason "STOP" frame carrying occupancy-derived
 *     prompt and scaled cache usage (falling back to promptEstimateTokens)
 *     and closes the stream. fail(error) appends a final error text part,
 *     logs a warning, and closes the stream. chunks() returns the buffered
 *     frames for the non-streaming :generateContent path.
 *
 * Key Components:
 *     SseSynthesizer class, start()/onUpdate()/onTurnDone()/fail()/stream()
 *     /chunks(), the frame buffer, the attached ReadableStream controller.
 */
import type { AcpTurnResult, AcpUpdate, AcpUsageTokens } from "./types"
import type { AcpToolNarrationMode } from "./dialect"
import { toolFailureStatus } from "./dialect"
import {
  formatStructuredToolFailure,
  formatStructuredToolNarration,
  hasIdentityFields,
  resolveToolNarrationIdentity,
  type ResolvedToolNarrationIdentity,
} from "./tool-display"
import type { AcpToolCallObservation, AcpToolContentBlock, AcpToolContentChunk } from "./ports"
import { clampOccupancyPromptTokens, diffStepUsage, hasUsageAdvanced, resolveTurnUsage } from "./turn-usage"
import type { VerifiedWindow } from "./verified-window"

// Format authority (one `data: ` JSON line per frame, the native
// generativelanguage SSE shape that @ai-sdk/google parses: candidates at the
// top level, NOT the Antigravity backend envelope {response:{...}}. The wire
// path unwraps that envelope in the streaming transformer; the ACP path feeds
// the SDK directly, so any wrapper makes the SDK see zero candidates and end
// with an unknown finish reason):
//   data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"..."}],"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":N,"candidatesTokenCount":N,"totalTokenCount":N,"cachedContentTokenCount":N}}\n\n
// Mid-stream text/thought/narration deltas omit finishReason and carry only
// the new text, because agy agent_message_chunk notifications are deltas and
// the SDK concatenates parts. Only the final onTurnDone frame carries
// finishReason "STOP" plus usageMetadata; it has no content so the full turn
// text is not appended twice.
//
// Mid-turn failures: the @ai-sdk/google stream parser cannot surface a
// mid-stream error payload as an error part (an {"error": ...} data line is
// silently parsed as an empty chunk). A failure is therefore delivered as a
// final text part whose text is the error message and whose finishReason is
// "STOP", with a warning logged. The stream is closed after the frame.
const CANDIDATE_INDEX = 0
const CONTENT_ROLE = "model"
const DEFAULT_TOOL_START_BARRIER_TIMEOUT_MS = 250

type DeferredEntry =
  | { kind: "frame"; frame: string; textEndsWithNewline?: boolean }
  | { kind: "gate"; done: boolean; narrationLines: string[] }
  | { kind: "finish"; finalize: () => void }

interface AccumulatedUsage {
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  totalTokens: number
}

const EMPTY_USAGE: AccumulatedUsage = {
  inputTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  totalTokens: 0,
}

type SessionUpdateKind = string

function asTextBlock(value: unknown): { text: string } | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  if (typeof record.text !== "string") return undefined
  return { text: record.text }
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function extractTurnUsageMeta(update: Record<string, unknown>): AcpUsageTokens | undefined {
  const meta = update["_meta"]
  if (!meta || typeof meta !== "object") return undefined
  const antigravity = (meta as Record<string, unknown>)["antigravity"]
  if (!antigravity || typeof antigravity !== "object") return undefined
  const raw = (antigravity as Record<string, unknown>)["turnUsage"]
  if (!raw || typeof raw !== "object") return undefined
  const record = raw as Record<string, unknown>
  const inputTokens = asNumber(record["inputTokens"])
  const outputTokens = asNumber(record["outputTokens"])
  const thoughtTokens = asNumber(record["thoughtTokens"])
  const cachedReadTokens = asNumber(record["cachedReadTokens"])
  const cachedWriteTokens = asNumber(record["cachedWriteTokens"])
  const totalTokens = asNumber(record["totalTokens"])
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    thoughtTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    thoughtTokens: thoughtTokens ?? 0,
    cachedReadTokens: cachedReadTokens ?? 0,
    cachedWriteTokens: cachedWriteTokens ?? 0,
    totalTokens: totalTokens ?? 0,
  }
}

function mapToolContentBlock(value: unknown): AcpToolContentBlock | undefined {
  if (value === null || typeof value !== "object") return undefined
  const raw = value as Record<string, unknown>
  const mapped: AcpToolContentBlock = {}
  if (typeof raw.type === "string") mapped.type = raw.type
  if (typeof raw.text === "string") mapped.text = raw.text
  if (typeof raw.path === "string") mapped.path = raw.path
  if (typeof raw.oldText === "string") mapped.oldText = raw.oldText
  if (typeof raw.newText === "string") mapped.newText = raw.newText
  return Object.keys(mapped).length > 0 ? mapped : undefined
}

export class SseSynthesizer {
  private readonly modelId: string
  private readonly promptEstimateTokens: number
  public readonly displayMode: "native" | "narration"
  private readonly onToolObservation: ((observation: AcpToolCallObservation) => Promise<boolean>) | undefined
  private readonly toolStartBarrierTimeoutMs: number
  private frames: string[] = []
  private text = ""
  private thinking = ""
  private usage: AccumulatedUsage = { ...EMPTY_USAGE }
  private peakOccupancy = { used: 0, size: 0 }
  private lastAttributedUsed = 0
  private prevCumulativeTurnUsage: AcpUsageTokens | undefined
  private lastCumulativeTurnUsage: AcpUsageTokens | undefined
  private toolNarration: AcpToolNarrationMode = "summary"
  // Tool-call keys (agy tool-call id, falling back to title then status)
  // already narrated in summary mode, so each call emits exactly one line.
  private seenCallKeys = new Set<string>()
  // Tool-call ids already gated by the native start barrier this turn so
  // subsequent updates for the same call remain non-blocking.
  private startedToolIds = new Set<string>()
  // Keys whose failure line was already emitted, so a failure is reported
  // once per call even when several failed status updates arrive.
  private reportedFailureKeys = new Set<string>()
  // Per-turn resolved narration identity keyed by tool call id, so sparse
  // tool_call_update frames retain the canonical name and target.
  private toolIdentities = new Map<string, ResolvedToolNarrationIdentity>()
  // Full-mode transitions already emitted this turn, keyed by
  // `${callKey}\0${status}`, so distinct calls with identical title + status
  // are never deduplicated away.
  private seenFullTransitions = new Set<string>()
  // Per-turn epoch incremented on start()/cancel() so late observation
  // callbacks from a prior turn cannot affect the current turn.
  private generation = 0
  // FIFO queue preserving SSE ordering behind in-flight native toolPart.start
  // observations. Empty whenever no start barrier is pending.
  private deferredQueue: DeferredEntry[] = []
  private lastEmittedEndsWithNewline = true
  private barrierTimers = new Set<ReturnType<typeof setTimeout>>()
  private flushWaiters: Array<() => void> = []
  private streamClosed = false
  // Turn attribution state (spec 7.1.1). A usage_update is attributed to the
  // turn only after the session/prompt frame was written (promptWritten) and
  // the turn produced output (outputProduced: text, reasoning, tool call, or
  // plan). setup/resume notifications arriving before are dropped.
  private promptWritten = false
  private outputProduced = false
  // True once at least one usage_update has been attributed this turn, so
  // onTurnDone can report the verified window without confusing a genuine
  // { used: 0, size: 0 } observation with "nothing recorded".
  private attributed = false
  // Last clamped promptTokenCount emitted in a progressive mid-turn usage
  // frame, used to deduplicate unchanged usage_update notifications.
  private lastEmittedPromptTokens = 0
  // The ReadableStream controller, attached once stream() is called. Frames
  // pushed before the controller exists are buffered by frames[] and flushed
  // when the stream starts; frames pushed afterwards are enqueued directly.
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null
  // Once true, onTurnDone() and fail() push their final frame and close the
  // stream. Guards against a double close.
  private finished = false
  // Set when the consumer cancels the stream (host aborted the turn). The
  // agy turn keeps running, but its updates must not touch the closed
  // controller or grow the frame buffer.
  private cancelled = false
  // Invoked in onTurnDone with the verified per-model window when at least one
  // usage_update was attributed to this turn; wired by the transport to the
  // runtime's per-model storage (spec 7.1.1).
  private onVerifiedWindow?: (modelId: string, window: VerifiedWindow) => void
  // Invoked once when the SSE stream consumer cancels so the runtime can emit
  // `session/cancel` and release the session queue promptly.
  private onCancel?: () => void
  private cancelNotified = false

  constructor(opts: {
    modelId: string
    promptEstimateTokens: number
    /**
     * "native" when the host exposes display-only tool parts (narration is
     * then gated on the gateway: displayed calls never enter model text, a
     * refused reflection falls back to narration); "narration" otherwise,
     * controlled by `acp_tool_narration`.
     */
    displayMode?: "native" | "narration"
    toolNarration?: AcpToolNarrationMode
    /**
     * When wired (OpenCode core with display-only tool parts), every tool_call
     * notification is reflected into the transcript as a native tool part and
     * the `[tool]` text narration is suppressed for calls the host displayed;
     * a refused reflection (`false`) falls back to narration. Hosts without
     * the API leave this undefined and narration behaves exactly as before.
     */
    onToolObservation?: (observation: AcpToolCallObservation) => Promise<boolean>
    /**
     * Invoked in onTurnDone with the verified per-model window when at least
     * one usage_update was attributed to this turn. The transport wires this to
     * the runtime's per-model storage (spec 7.1.1).
     */
    onVerifiedWindow?: (modelId: string, window: VerifiedWindow) => void
    /**
     * Maximum time (ms) a native tool-start observation holds subsequent SSE
     * content frames before the FIFO barrier opens. Defaults to 250 ms.
     */
    toolStartBarrierTimeoutMs?: number
    /**
     * Invoked once when the consumer cancels the SSE stream.
     */
    onCancel?: () => void
  }) {
    this.modelId = opts.modelId
    this.promptEstimateTokens = opts.promptEstimateTokens
    this.displayMode = opts.displayMode ?? "narration"
    this.toolNarration = opts.toolNarration ?? "summary"
    this.onToolObservation = opts.onToolObservation
    this.onVerifiedWindow = opts.onVerifiedWindow
    this.toolStartBarrierTimeoutMs = opts.toolStartBarrierTimeoutMs ?? DEFAULT_TOOL_START_BARRIER_TIMEOUT_MS
    this.onCancel = opts.onCancel
  }

  start(): void {
    this.generation += 1
    this.clearBarrierTimers()
    this.deferredQueue = []
    this.lastEmittedEndsWithNewline = true
    this.resolveFlushWaiters()
    this.frames = []
    this.text = ""
    this.thinking = ""
    this.usage = { ...EMPTY_USAGE }
    this.peakOccupancy = { used: 0, size: 0 }
    this.lastAttributedUsed = 0
    this.prevCumulativeTurnUsage = undefined
    this.lastCumulativeTurnUsage = undefined
    this.seenCallKeys.clear()
    this.startedToolIds.clear()
    this.reportedFailureKeys.clear()
    this.toolIdentities.clear()
    this.seenFullTransitions.clear()
    this.finished = false
    this.cancelled = false
    this.streamClosed = false
    this.controller = null
    // Turn attribution is per-turn: reset so a usage_update from a previous
    // turn is never attributed to this one.
    this.promptWritten = false
    this.outputProduced = false
    this.attributed = false
    this.lastEmittedPromptTokens = 0
  }

  /** Records that this turn's session/prompt frame was written to agy. */
  markPromptWritten(): void {
    this.promptWritten = true
  }

  onUpdate(u: AcpUpdate): void {
    if (this.cancelled) return
    const kind = String(u.update["sessionUpdate"] ?? "")

    switch (kind) {
      case "agent_message_chunk": {
        const block = asTextBlock(u.update["content"])
        if (block) {
          this.text += block.text
          this.enqueueTextDelta(block.text)
          this.outputProduced = true
        }
        return
      }
      case "agent_thought_chunk": {
        const block = asTextBlock(u.update["content"])
        if (block) {
          this.thinking += block.text
          this.enqueueThinkingDelta(block.text)
          this.outputProduced = true
        }
        return
      }
      case "tool_call":
      case "tool_call_update": {
        // A tool call is turn output, so a subsequent usage_update may be
        // attributed to this turn (spec 7.1.1).
        this.outputProduced = true
        const rawInput = u.update["rawInput"]
        let rawInputRecord: Record<string, unknown> | undefined
        if (rawInput !== null && typeof rawInput === "object") {
          rawInputRecord = rawInput as Record<string, unknown>
        }
        const kind = u.update["kind"]
        const kindStr = typeof kind === "string" ? kind : undefined
        const title = u.update["title"]
        const status = u.update["status"]
        const titleStr = typeof title === "string" ? title : undefined
        const statusStr = typeof status === "string" ? status : undefined
        const toolCallId = u.update["toolCallId"]
        const toolCallIdStr =
          typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined
        const id = u.update["id"]
        const idStr = typeof id === "string" && id.length > 0 ? id : undefined
        const name = u.update["name"]
        const nameStr = typeof name === "string" && name.length > 0 ? name : undefined
        const content = u.update["content"]
        const contentChunks: AcpToolCallObservation["content"] = Array.isArray(content)
          ? content.flatMap((chunk): AcpToolContentChunk[] => {
              const mapped = mapToolContentBlock(chunk)
              if (mapped === undefined) return []
              const nested = mapToolContentBlock((chunk as { content?: unknown }).content)
              return [nested === undefined ? mapped : { ...mapped, content: nested }]
            })
          : undefined
        const rawOutput =
          u.update["rawOutput"] !== undefined ? u.update["rawOutput"] : u.update["output"]
        const call: AcpToolCallObservation = {
          toolCallId: toolCallIdStr ?? idStr ?? "",
          ...(nameStr !== undefined ? { name: nameStr } : {}),
          ...(kindStr !== undefined ? { kind: kindStr } : {}),
          ...(titleStr !== undefined ? { title: titleStr } : {}),
          ...(statusStr !== undefined ? { status: statusStr } : {}),
          ...(rawInputRecord !== undefined ? { rawInput: rawInputRecord } : {}),
          ...(contentChunks !== undefined ? { content: contentChunks } : {}),
          ...(rawOutput !== undefined ? { rawOutput } : {}),
        }

        if (this.onToolObservation) {
          const gen = this.generation
          const effectiveToolId = toolCallIdStr ?? idStr
          const shouldGate =
            this.displayMode === "native" &&
            effectiveToolId !== undefined &&
            !this.startedToolIds.has(effectiveToolId)

          if (shouldGate) {
            // Hold subsequent content frames (text, reasoning, and final STOP)
            // behind this first native toolPart.start observation so post-tool
            // deltas do not overtake displayStart on the host. Timeout only
            // releases the FIFO gate; narration fallback stays coupled strictly
            // to the real promise outcome to prevent duplicate card + line.
            this.startedToolIds.add(effectiveToolId)
            const gate: Extract<DeferredEntry, { kind: "gate" }> = {
              kind: "gate",
              done: false,
              narrationLines: [],
            }
            this.deferredQueue.push(gate)
            let timer: ReturnType<typeof setTimeout> | undefined
            const release = (): void => {
              if (timer !== undefined) {
                clearTimeout(timer)
                this.barrierTimers.delete(timer)
                timer = undefined
              }
              if (gate.done || gen !== this.generation || this.cancelled) return
              gate.done = true
              this.drainQueue()
            }
            timer = setTimeout(release, this.toolStartBarrierTimeoutMs)
            this.barrierTimers.add(timer)

            const fallbackNarration = (): void => {
              if (gate.done) {
                this.narrateToolCall(call, toolCallIdStr, idStr, true)
                return
              }
              this.narrateToolCall(call, toolCallIdStr, idStr, (line) => {
                gate.narrationLines.push(line)
              })
            }

            void this.onToolObservation(call)
              .then((displayed) => {
                if (gen !== this.generation || this.cancelled || this.streamClosed) {
                  release()
                  return
                }
                if (!displayed) {
                  fallbackNarration()
                }
                release()
              })
              .catch(() => {
                // Non-critical: reflection failed, so restore the transcript
                // narration line before releasing buffered post-tool frames.
                if (gen !== this.generation || this.cancelled || this.streamClosed) {
                  release()
                  return
                }
                fallbackNarration()
                release()
              })
            return
          }

          // Non-gated observation (narration mode, id-less call, or update to
          // an already-started tool call): keep streaming unblocked.
          void this.onToolObservation(call)
            .then((displayed) => {
              if (displayed || gen !== this.generation || this.cancelled || this.streamClosed) return
              this.narrateToolCall(call, toolCallIdStr, idStr, true)
            })
            .catch(() => {
              // Non-critical: the reflection failing only means the call was
              // not displayed as a tool part, and the narration below restores
              // the transcript line the host would have replaced.
              if (gen !== this.generation || this.cancelled || this.streamClosed) return
              this.narrateToolCall(call, toolCallIdStr, idStr, true)
            })
          return
        }

        this.narrateToolCall(call, toolCallIdStr, idStr)
        return
      }
      case "usage_update": {
        // usage_update carries context occupancy (`used`, `size`) against the
        // model window, not token counters (spec 7.1.1). Attribute it to the
        // turn only after the session/prompt frame was written AND the turn
        // produced output; setup/resume notifications arriving before are
        // dropped. Progressive occupancy-only usageMetadata frames are emitted
        // whenever clamped `used` changes so mid-turn consumers and aborted
        // turns observe live occupancy; final counters come from onTurnDone.
        if (!this.promptWritten) return
        // Capture `_meta.antigravity.turnUsage` as soon as the prompt is written:
        // when step 1 triggers a tool call without a preceding thought/text chunk,
        // agy emits step 1's `usage_update` just before `tool_call` (while
        // `outputProduced` is still false). Recording the baseline snapshot here
        // ensures step 2's cumulative delta does not include step 1.
        const metaUsage = extractTurnUsageMeta(u.update)
        if (metaUsage !== undefined) {
          if (
            this.lastCumulativeTurnUsage === undefined ||
            hasUsageAdvanced(metaUsage, this.lastCumulativeTurnUsage)
          ) {
            this.prevCumulativeTurnUsage = this.lastCumulativeTurnUsage
            this.lastCumulativeTurnUsage = metaUsage
          }
        }
        if (!this.outputProduced) return
        const used = asNumber(u.update["used"])
        const size = asNumber(u.update["size"])
        if (used !== undefined) {
          this.peakOccupancy.used = Math.max(this.peakOccupancy.used, used)
          if (used > 0) this.lastAttributedUsed = used
          this.attributed = true
          // Emit monotonic peak occupancy mid-turn so fluctuating agy usage_update
          // notifications (e.g. during internal subagents or tool steps) never
          // bounce the live context meter downward before onTurnDone.
          const clampedPeak = clampOccupancyPromptTokens(this.modelId, this.peakOccupancy.used)
          if (clampedPeak > this.lastEmittedPromptTokens) {
            this.lastEmittedPromptTokens = clampedPeak
            this.enqueueUsageDelta(clampedPeak)
          }
        }
        if (size !== undefined) {
          this.peakOccupancy.size = Math.max(this.peakOccupancy.size, size)
          this.attributed = true
        }
        return
      }
      default:
        // session_info_update / available_commands_update ignored
        return
    }
  }

  /**
   * The F-004 text narration for one tool call, exactly as emitted before the
   * tool-part gateway existed. Runs when no gateway is wired (older OpenCode
   * hosts) or when the host refused to display the call as a tool part.
   */
  private narrateToolCall(
    observation: AcpToolCallObservation,
    toolCallIdStr: string | undefined,
    idStr: string | undefined,
    emit: boolean | ((line: string) => void) = false,
  ): void {
    if (this.toolNarration === "off") {
      return
    }

    const statusStr = observation.status
    const callKey = toolCallIdStr ?? idStr ?? observation.title ?? statusStr
    if (callKey === undefined) {
      return
    }

    // Resolve (or reuse) the per-call identity so sparse tool_call_update
    // frames retain the canonical name and target (Review Focus #1).
    const prior = this.toolIdentities.get(callKey)
    const resolved = resolveToolNarrationIdentity(observation)
    const identity = prior && !hasIdentityFields(observation) ? prior : resolved
    this.toolIdentities.set(callKey, identity)

    if (this.toolNarration === "full") {
      // Dedup strictly per (call, status) so two distinct calls with
      // identical title + status are never dropped.
      const transitionKey = `${callKey}\0${statusStr ?? ""}`
      if (this.seenFullTransitions.has(transitionKey)) {
        return
      }
      this.seenFullTransitions.add(transitionKey)
      const narration = formatStructuredToolNarration(observation, "full", identity)
      if (narration) {
        this.enqueueNarrationLine(narration, emit)
      }
      return
    }

    // summary mode: one narration line per tool call, keyed by the agy
    // toolCallId (the live wire field) with id as fallback, then title,
    // then status; updates with no derivable key are skipped.
    if (this.seenCallKeys.has(callKey)) {
      if (
        toolFailureStatus(statusStr) &&
        !this.reportedFailureKeys.has(callKey)
      ) {
        this.reportedFailureKeys.add(callKey)
        const failure = formatStructuredToolFailure(observation, identity)
        if (failure) {
          this.enqueueNarrationLine(failure, emit)
        }
      }
      return
    }
    this.seenCallKeys.add(callKey)
    if (toolFailureStatus(statusStr)) {
      this.reportedFailureKeys.add(callKey)
      const failure = formatStructuredToolFailure(observation, identity)
      if (failure) {
        this.enqueueNarrationLine(failure, emit)
      }
    } else {
      const narration = formatStructuredToolNarration(observation, "summary", identity)
      if (narration) {
        this.enqueueNarrationLine(narration, emit)
      }
    }
  }

  onTurnDone(result: AcpTurnResult): void {
    if (this.finished || this.cancelled) return
    this.finished = true
    // Report the verified per-model window to the runtime's per-model storage
    // when this turn attributed at least one usage_update (spec 7.1.1).
    if (this.attributed && this.onVerifiedWindow) {
      this.onVerifiedWindow(this.modelId, { used: this.peakOccupancy.used, size: this.peakOccupancy.size })
    }
    let lastStepUsage: AcpUsageTokens | undefined
    if (this.outputProduced && this.lastCumulativeTurnUsage !== undefined) {
      if (result.usage !== undefined && hasUsageAdvanced(result.usage, this.lastCumulativeTurnUsage)) {
        lastStepUsage = diffStepUsage(result.usage, this.lastCumulativeTurnUsage)
      } else {
        lastStepUsage = diffStepUsage(this.lastCumulativeTurnUsage, this.prevCumulativeTurnUsage)
      }
    }
    const occupancy = this.attributed
      ? {
          used: this.lastAttributedUsed > 0 ? this.lastAttributedUsed : this.peakOccupancy.used,
          size: this.peakOccupancy.size,
        }
      : undefined
    const resolved = resolveTurnUsage({
      modelId: this.modelId,
      usage: result.usage ?? this.lastCumulativeTurnUsage ?? this.usage,
      occupancy,
      promptEstimateTokens: this.promptEstimateTokens,
      lastStepUsage,
    })
    // Gemini closes a stream with a finish-only chunk; repeating the turn text
    // here would make the SDK append the whole message a second time.
    const frame = {
      candidates: [
        {
          index: CANDIDATE_INDEX,
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: resolved.promptTokens,
        candidatesTokenCount: resolved.outputTokens,
        totalTokenCount: resolved.totalTokens,
        thoughtsTokenCount: resolved.thoughtTokens,
        // Prompt comes from attributed usage_update occupancy (falling back to
        // the outbound prompt estimate); cachedContentTokenCount is scaled from
        // the turn result's cache-read share so cache never exceeds prompt.
        cachedContentTokenCount: resolved.cachedContentTokens,
      },
    }
    const finalize = (): void => {
      if (this.cancelled || this.streamClosed) return
      this.enqueue(`data: ${JSON.stringify(frame)}\n\n`)
      this.close()
    }
    if (this.deferredQueue.length > 0) {
      this.deferredQueue.push({ kind: "finish", finalize })
      return
    }
    finalize()
  }

  /**
   * Resolves once all deferred content frames and any queued final `STOP`
   * frame have drained. Non-streaming callers should await this after
   * `onTurnDone()` before reading `chunks()`.
   */
  flush(): Promise<void> {
    if (this.deferredQueue.length === 0 || this.cancelled || this.streamClosed) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.flushWaiters.push(resolve)
    })
  }

  /**
   * Deliver a mid-turn failure inside the stream and close it. The error is
   * emitted as a final text part with finishReason "STOP" because the
   * @ai-sdk/google stream parser cannot represent a mid-stream error payload.
   * A warning is logged so the failure is observable outside the stream. A
   * failure arriving after the consumer cancelled the stream is dropped
   * silently: the abandoned turn's outcome is intentionally not observable.
   */
  fail(error: Error): void {
    if (this.finished || this.cancelled) return
    this.finished = true
    this.clearBarrierTimers()
    const pending = this.deferredQueue
    this.deferredQueue = []
    for (const entry of pending) {
      if (entry.kind === "gate") {
        for (const line of entry.narrationLines) {
          this.enqueueNarrationLine(line, true)
        }
      } else if (entry.kind === "frame") {
        this.enqueue(entry.frame)
        if (entry.textEndsWithNewline !== undefined) {
          this.lastEmittedEndsWithNewline = entry.textEndsWithNewline
        }
      }
    }
    if (this.attributed && this.onVerifiedWindow) {
      this.onVerifiedWindow(this.modelId, { used: this.peakOccupancy.used, size: this.peakOccupancy.size })
    }
    const message = String(error.message ?? error)
    this.enqueue(
      `data: ${JSON.stringify({
        candidates: [
          {
            index: CANDIDATE_INDEX,
            content: { role: CONTENT_ROLE, parts: [{ text: message }] },
            finishReason: "STOP",
          },
        ],
      })}\n\n`,
    )
    import("../logger").then(({ createLogger }) => {
      createLogger("acp-synthesizer").warn("ACP: turn failed; delivering error in stream", { message })
    }).catch(() => {
      // Logger unavailable (e.g. circular module evaluation at load time); the
      // error is already delivered in-stream, so logging is best-effort only.
    })
    this.close()
    this.resolveFlushWaiters()
  }

  chunks(): string[] {
    return this.frames
  }

  /** Peak context occupancy (`used`, `size`) observed during the turn. */
  occupancy(): { used: number; size: number } {
    return { ...this.peakOccupancy }
  }

  stream(): ReadableStream<Uint8Array> {
    const self = this
    return new ReadableStream<Uint8Array>({
      start(controller): void {
        // A stream created after the consumer cancelled the turn stays closed:
        // no buffered frame may reach a fresh controller for an abandoned turn.
        if (self.cancelled) {
          controller.close()
          return
        }
        self.controller = controller
        // Frames pushed before the stream was created are buffered; flush
        // them now. Frames pushed afterwards are enqueued directly by
        // enqueue(). The stream stays open until onTurnDone() or fail()
        // closes it.
        for (const chunk of self.frames) {
          controller.enqueue(new TextEncoder().encode(chunk))
        }
        if (self.streamClosed) {
          controller.close()
        }
      },
      cancel(): void {
        self.cancelled = true
        self.generation += 1
        self.clearBarrierTimers()
        self.deferredQueue = []
        self.resolveFlushWaiters()
        self.controller = null
        self.toolIdentities.clear()
        self.seenFullTransitions.clear()
        if (!self.cancelNotified) {
          self.cancelNotified = true
          self.onCancel?.()
        }
      },
    })
  }

  private clearBarrierTimers(): void {
    for (const timer of this.barrierTimers) {
      clearTimeout(timer)
    }
    this.barrierTimers.clear()
  }

  private resolveFlushWaiters(): void {
    if (this.flushWaiters.length === 0) return
    const waiters = this.flushWaiters
    this.flushWaiters = []
    for (const resolve of waiters) {
      resolve()
    }
  }

  private drainQueue(): void {
    while (this.deferredQueue.length > 0) {
      const entry = this.deferredQueue[0]!
      if (entry.kind === "gate" && !entry.done) return
      this.deferredQueue.shift()
      if (entry.kind === "gate") {
        for (const line of entry.narrationLines) {
          this.enqueueNarrationLine(line, true)
        }
      } else if (entry.kind === "frame") {
        this.enqueue(entry.frame)
        if (entry.textEndsWithNewline !== undefined) {
          this.lastEmittedEndsWithNewline = entry.textEndsWithNewline
        }
      } else if (entry.kind === "finish") {
        entry.finalize()
      }
    }
    this.resolveFlushWaiters()
  }

  private enqueueContentFrame(frame: string, textEndsWithNewline?: boolean): void {
    if (this.cancelled || this.streamClosed) return
    if (this.deferredQueue.length > 0) {
      this.deferredQueue.push({
        kind: "frame",
        frame,
        ...(textEndsWithNewline !== undefined ? { textEndsWithNewline } : {}),
      })
      return
    }
    this.enqueue(frame)
    if (textEndsWithNewline !== undefined) {
      this.lastEmittedEndsWithNewline = textEndsWithNewline
    }
  }

  private enqueue(frame: string): void {
    if (this.cancelled || this.streamClosed) return
    this.frames.push(frame)
    if (this.controller !== null) {
      this.controller.enqueue(new TextEncoder().encode(frame))
    }
  }

  private close(): void {
    if (this.streamClosed) return
    this.streamClosed = true
    if (this.controller !== null) {
      this.controller.close()
    }
  }

  /**
   * Emits one narration line. Prepends a newline only when preceding emitted
   * text did not end with one, and terminates with a newline so consecutive
   * tool calls and any following answer each start on their own line.
   */
  private enqueueNarrationLine(line: string, emit: boolean | ((line: string) => void) = false): void {
    if (typeof emit === "function") {
      emit(line)
      return
    }
    if (this.cancelled || this.streamClosed) return
    const prefix = this.lastEmittedEndsWithNewline ? "" : "\n"
    this.enqueueTextDelta(`${prefix}${line}\n`, emit)
  }

  private enqueueTextDelta(text: string, emit = false): void {
    const textEndsWithNewline = text.length > 0 ? text.endsWith("\n") : undefined
    const frame = `data: ${JSON.stringify({
      candidates: [
        {
          index: CANDIDATE_INDEX,
          content: { role: CONTENT_ROLE, parts: [{ text }] },
        },
      ],
    })}\n\n`
    if (emit) {
      this.enqueue(frame)
      if (textEndsWithNewline !== undefined) {
        this.lastEmittedEndsWithNewline = textEndsWithNewline
      }
      return
    }
    this.enqueueContentFrame(frame, textEndsWithNewline)
  }

  private enqueueThinkingDelta(thinking: string): void {
    this.enqueueContentFrame(`data: ${JSON.stringify({
      candidates: [
        {
          index: CANDIDATE_INDEX,
          content: { role: CONTENT_ROLE, parts: [{ text: thinking, thought: true }] },
        },
      ],
    })}\n\n`)
  }

  /**
   * Emits a progressive occupancy-only usageMetadata frame mid-turn.
   * Omits `candidates` and cache/output counters because agy's `usage_update`
   * carries context occupancy only; the final `onTurnDone` frame supplies the
   * complete resolved usageMetadata.
   */
  private enqueueUsageDelta(promptTokens: number): void {
    this.enqueue(`data: ${JSON.stringify({
      usageMetadata: {
        promptTokenCount: promptTokens,
        totalTokenCount: promptTokens,
      },
    })}\n\n`)
  }
}
