/**
 * Incremental SSE frame synthesis for ACP turns.
 *
 * Purpose: Convert AcpUpdate notifications and turn results into native generativelanguage SSE frames, delivered progressively.
 * Data & Logic Flow: onUpdate enqueues frames; onTurnDone closes with STOP frame; fail emits error frame then closes.
 * Key Components: SseSynthesizer class; start/onUpdate/onTurnDone/fail/stream/chunks; frame buffer; stream controller.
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
 *     error envelope.
 *
 * Data & Logic Flow:
 *     onUpdate() accumulates text/thought/narration/usage and enqueues one
 *     frame per notification into the shared buffer and, once a controller is
 *     attached by stream(), directly to the controller. onTurnDone(result)
 *     appends the final finishReason "STOP" frame carrying turn-result usage
 *     and closes the stream. fail(error) appends a final error text part,
 *     logs a warning, and closes the stream. chunks() returns the buffered
 *     frames for the non-streaming :generateContent path.
 *
 * Key Components:
 *     SseSynthesizer class, start()/onUpdate()/onTurnDone()/fail()/stream()
 *     /chunks(), the frame buffer, the attached ReadableStream controller.
 */
import type { AcpTurnResult, AcpUpdate } from "./types"
import type { AcpToolNarrationMode } from "./dialect"
import { formatToolFailure, formatToolNarration, toolFailureStatus } from "./dialect"
import type { AcpToolCallObservation } from "./ports"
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
  return typeof value === "number" ? value : undefined
}

export class SseSynthesizer {
  private readonly modelId: string
  public readonly displayMode: "native" | "narration"
  private readonly onToolObservation: ((observation: AcpToolCallObservation) => Promise<boolean>) | undefined
  private frames: string[] = []
  private text = ""
  private thinking = ""
  private usage: AccumulatedUsage = { ...EMPTY_USAGE }
  private peakOccupancy = { used: 0, size: 0 }
  private lastTitle: string | undefined
  private lastStatus: string | undefined
  private toolNarration: AcpToolNarrationMode = "summary"
  // Tool-call keys (agy tool-call id, falling back to title then status)
  // already narrated in summary mode, so each call emits exactly one line.
  private seenCallKeys = new Set<string>()
  // Keys whose failure line was already emitted, so a failure is reported
  // once per call even when several failed status updates arrive.
  private reportedFailureKeys = new Set<string>()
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
  // The ReadableStream controller, attached once stream() is called. Frames
  // pushed before the controller exists are buffered by frames[] and flushed
  // when the stream starts; frames pushed afterwards are enqueued directly.
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null
  // Once true, onTurnDone() and fail() push their final frame and close the
  // stream. Guards against a double close.
  private finished = false
  // Invoked in onTurnDone with the verified per-model window when at least one
  // usage_update was attributed to this turn; wired by the transport to the
  // runtime's per-model storage (spec 7.1.1).
  private onVerifiedWindow?: (modelId: string, window: VerifiedWindow) => void

  constructor(opts: {
    modelId: string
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
  }) {
    this.modelId = opts.modelId
    this.displayMode = opts.displayMode ?? "narration"
    this.toolNarration = opts.toolNarration ?? "summary"
    this.onToolObservation = opts.onToolObservation
    this.onVerifiedWindow = opts.onVerifiedWindow
  }

  start(): void {
    this.frames = []
    this.text = ""
    this.thinking = ""
    this.usage = { ...EMPTY_USAGE }
    this.peakOccupancy = { used: 0, size: 0 }
    this.lastTitle = undefined
    this.lastStatus = undefined
    this.seenCallKeys.clear()
    this.reportedFailureKeys.clear()
    this.finished = false
    this.controller = null
    // Turn attribution is per-turn: reset so a usage_update from a previous
    // turn is never attributed to this one.
    this.promptWritten = false
    this.outputProduced = false
    this.attributed = false
  }

  /** Records that this turn's session/prompt frame was written to agy. */
  markPromptWritten(): void {
    this.promptWritten = true
  }

  onUpdate(u: AcpUpdate): void {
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
        let toolSummary: string | undefined
        let rawInputRecord: Record<string, unknown> | undefined
        if (rawInput !== null && typeof rawInput === "object") {
          const record = rawInput as Record<string, unknown>
          rawInputRecord = record
          if (typeof record.toolSummary === "string") {
            toolSummary = record.toolSummary
          }
        }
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
          ? content.map((chunk) => ({
              type: chunk && typeof chunk === "object" && typeof (chunk as { type?: unknown }).type === "string"
                ? (chunk as { type: string }).type
                : undefined,
              text: chunk && typeof chunk === "object" && typeof (chunk as { text?: unknown }).text === "string"
                ? (chunk as { text: string }).text
                : undefined,
            }))
          : undefined
        const call = { title: titleStr, status: statusStr, toolSummary }

        if (this.onToolObservation) {
          const observation: AcpToolCallObservation = {
            toolCallId: toolCallIdStr ?? idStr ?? "",
            ...(nameStr !== undefined ? { name: nameStr } : {}),
            ...(titleStr !== undefined ? { title: titleStr } : {}),
            ...(statusStr !== undefined ? { status: statusStr } : {}),
            ...(rawInputRecord !== undefined ? { rawInput: rawInputRecord } : {}),
            ...(contentChunks !== undefined ? { content: contentChunks } : {}),
          }
          // Fire-and-forget: onUpdate stays synchronous and the SSE frames keep
          // flowing. A host that displayed the call suppresses the narration
          // line; a refused reflection (unknown id, no active step, failure)
          // resolves false and narrates instead. The fallback runs in a later
          // microtask, so its frame lands after any text deltas that arrived in
          // between -- narration order relative to text is not contractual.
          void this.onToolObservation(observation)
            .then((displayed) => {
              if (displayed) return
              this.narrateToolCall(call, toolCallIdStr, idStr)
            })
            .catch(() => {
              // Non-critical: the reflection failing only means the call was
              // not displayed as a tool part, and the narration below restores
              // the transcript line the host would have replaced.
              this.narrateToolCall(call, toolCallIdStr, idStr)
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
        // dropped. Token counters come from the turn result.
        if (!this.promptWritten || !this.outputProduced) return
        const used = asNumber(u.update["used"])
        const size = asNumber(u.update["size"])
        if (used !== undefined) {
          this.peakOccupancy.used = Math.max(this.peakOccupancy.used, used)
          this.attributed = true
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
    call: { title?: string; status?: string; toolSummary?: string },
    toolCallIdStr: string | undefined,
    idStr: string | undefined,
  ): void {
    const statusStr = call.status
    const titleStr = call.title

    if (this.toolNarration === "off") {
      return
    }

    if (this.toolNarration === "full") {
      if (titleStr === this.lastTitle && statusStr === this.lastStatus) {
        return
      }
      this.lastTitle = titleStr
      this.lastStatus = statusStr
      const narration = formatToolNarration(call, "full")
      if (narration) {
        this.enqueueNarrationLine(narration)
      }
      return
    }

    // summary mode: one narration line per tool call, keyed by the agy
    // toolCallId (the live wire field) with id as fallback, then title,
    // then status; updates with no derivable key are skipped.
    const key = toolCallIdStr ?? idStr ?? titleStr ?? statusStr
    if (key === undefined) {
      return
    }
    if (this.seenCallKeys.has(key)) {
      if (
        toolFailureStatus(statusStr) &&
        !this.reportedFailureKeys.has(key)
      ) {
        this.reportedFailureKeys.add(key)
        const failure = formatToolFailure(call)
        if (failure) {
          this.enqueueNarrationLine(failure)
        }
      }
      return
    }
    this.seenCallKeys.add(key)
    if (toolFailureStatus(statusStr)) {
      this.reportedFailureKeys.add(key)
      const failure = formatToolFailure(call)
      if (failure) {
        this.enqueueNarrationLine(failure)
      }
    } else {
      const narration = formatToolNarration(call, "summary")
      if (narration) {
        this.enqueueNarrationLine(narration)
      }
    }
  }

  onTurnDone(result: AcpTurnResult): void {
    if (this.finished) return
    this.finished = true
    // Report the verified per-model window to the runtime's per-model storage
    // when this turn attributed at least one usage_update (spec 7.1.1).
    if (this.attributed && this.onVerifiedWindow) {
      this.onVerifiedWindow(this.modelId, { used: this.peakOccupancy.used, size: this.peakOccupancy.size })
    }
    const resolved = result.usage ?? this.usage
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
        promptTokenCount: resolved.inputTokens,
        candidatesTokenCount: resolved.outputTokens,
        totalTokenCount: resolved.totalTokens,
        thoughtsTokenCount: resolved.thoughtTokens,
        // agy reports prompt-cache hits in the ACP turn result; surfacing them
        // as Gemini's cachedContentTokenCount lets the host show the cache
        // hit rate (cached tokens are a subset of promptTokenCount, the
        // Gemini convention @ai-sdk/google maps to cacheRead).
        cachedContentTokenCount: resolved.cachedReadTokens,
      },
    }
    this.enqueue(`data: ${JSON.stringify(frame)}\n\n`)
    this.close()
  }

  /**
   * Deliver a mid-turn failure inside the stream and close it. The error is
   * emitted as a final text part with finishReason "STOP" because the
   * @ai-sdk/google stream parser cannot represent a mid-stream error payload.
   * A warning is logged so the failure is observable outside the stream.
   */
  fail(error: Error): void {
    if (this.finished) return
    this.finished = true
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
        self.controller = controller
        // Frames pushed before the stream was created are buffered; flush
        // them now. Frames pushed afterwards are enqueued directly by
        // enqueue(). The stream stays open until onTurnDone() or fail()
        // closes it.
        for (const chunk of self.frames) {
          controller.enqueue(new TextEncoder().encode(chunk))
        }
        if (self.finished) {
          controller.close()
        }
      },
    })
  }

  private enqueue(frame: string): void {
    this.frames.push(frame)
    if (this.controller !== null) {
      this.controller.enqueue(new TextEncoder().encode(frame))
    }
  }

  private close(): void {
    if (this.controller !== null) {
      this.controller.close()
    }
  }

  /**
   * Emits one narration line. The line is newline-terminated so consecutive
   * tool calls occupy one line each in the transcript instead of running
   * together, and so a following answer starts on its own line.
   */
  private enqueueNarrationLine(line: string): void {
    this.enqueueTextDelta(`${line}\n`)
  }

  private enqueueTextDelta(text: string): void {
    this.enqueue(`data: ${JSON.stringify({
      candidates: [
        {
          index: CANDIDATE_INDEX,
          content: { role: CONTENT_ROLE, parts: [{ text }] },
        },
      ],
    })}\n\n`)
  }

  private enqueueThinkingDelta(thinking: string): void {
    this.enqueue(`data: ${JSON.stringify({
      candidates: [
        {
          index: CANDIDATE_INDEX,
          content: { role: CONTENT_ROLE, parts: [{ text: thinking, thought: true }] },
        },
      ],
    })}\n\n`)
  }
}
