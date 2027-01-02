// Purpose: AI SDK v3 `LanguageModelV3` adapter that routes model calls through the
// structured ACP turn seam (`AcpTransport.startStructuredTurn`), with optional
// round-trip host-tool resume via `RoundTripModelHook`.
// Data & Logic Flow: `doStream` builds a case-insensitive `Headers` from
// `options.headers`, extracts the session id, notifies `onToolsObserved` when tools
// are present, optionally resumes a suspended round-trip turn (returning its stream
// immediately without starting a new `agy` turn), otherwise converts the v3 prompt to
// Gemini contents and starts a structured turn through a buffering sink so early
// `onUpdate` frames are never dropped. The returned `ReadableStream` carries
// `AcpV3StreamAdapter` parts; `ReadableStream.cancel()` propagates to
// `handle.cancel()` and `roundTrip.onStreamCancel()`. `doGenerate` collects
// `doStream` into a single generate result.

import type { AcpTransport } from "../transport"
import type { AcpTurnHandle, AcpTurnOutcome, AcpTurnSink } from "../runtime"
import type { AcpTurnResult, AcpUpdate } from "../types"
import type { AcpToolNarrationMode } from "../dialect"
import type { BridgedCallTracker } from "../../expose/host-server"
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { convertV3PromptToGemini } from "./prompt-converter"
import { AcpV3StreamAdapter } from "./stream-adapter"

export interface RoundTripModelHook {
  tryResume(
    sessionID: string,
    prompt: LanguageModelV3Prompt,
  ): Promise<ReadableStream<LanguageModelV3StreamPart> | undefined>
  registerTurn(input: {
    sessionID: string
    adapter: AcpV3StreamAdapter
    handle: AcpTurnHandle
    onDone: Promise<void>
  }): void
  onStreamCancel(sessionID: string): void
}

export interface AcpLanguageModelDeps {
  modelId: string
  resolveTurnStack: (
    sessionID: string | undefined,
    modelId: string,
  ) => Promise<{ stack: { transport: Pick<AcpTransport, "startStructuredTurn"> } }>
  bridgedCalls?: BridgedCallTracker
  onToolsObserved?: (sessionID: string, tools: LanguageModelV3CallOptions["tools"]) => void
  roundTrip?: RoundTripModelHook
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

export function createAcpLanguageModelV3(deps: AcpLanguageModelDeps): LanguageModelV3 {
  const doStream = async (options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> => {
    // Case-insensitive header lookup via `Headers`.
    const headers = new Headers()
    if (options.headers !== undefined) {
      for (const [name, value] of Object.entries(options.headers)) {
        if (value !== undefined) {
          headers.set(name, value)
        }
      }
    }

    const sessionID = headers.get("x-opencode-session-id") ?? headers.get("x-opencode-session") ?? undefined

    // Tool observation never breaks a turn: targeted try/catch with a diagnostic.
    if (sessionID !== undefined && options.tools !== undefined) {
      try {
        deps.onToolsObserved?.(sessionID, options.tools)
      } catch (error) {
        deps.onDiagnostic?.(
          "warn",
          "ACP: onToolsObserved failed; tool observation will not block the turn",
          {
            sessionID,
            error: error instanceof Error ? error.message : String(error),
          },
        )
      }
    }

    // Round-trip resume: if a suspended turn is waiting for this prompt, return its
    // stream immediately without starting a new `agy` turn.
    if (sessionID !== undefined && deps.roundTrip !== undefined) {
      const resumed = await deps.roundTrip.tryResume(sessionID, options.prompt)
      if (resumed !== undefined) {
        return { stream: resumed }
      }
    }

    const { contents, systemPrompt } = convertV3PromptToGemini(options.prompt)
    // `providerOptions` is carried in the body so `resolveAcpThoughtLevel` falls back
    // to the request body thinking config identically to the HTTP fetch path.
    const body = options.providerOptions !== undefined ? { providerOptions: options.providerOptions } : undefined

    const { stack } = await deps.resolveTurnStack(sessionID, deps.modelId)

    // Buffer any early `onUpdate` frames emitted by `startTurn` before the adapter
    // exists, then switch the sink to forward all live updates directly into the
    // adapter once constructed.
    let liveAdapter: AcpV3StreamAdapter | undefined
    const bufferedUpdates: AcpUpdate[] = []
    const sink: AcpTurnSink = {
      onUpdate: (update) => {
        if (liveAdapter !== undefined) {
          liveAdapter.onUpdate(update)
        } else {
          bufferedUpdates.push(update)
        }
      },
    }

    const turnSession = await stack.transport.startStructuredTurn(
      {
        modelId: deps.modelId,
        contents,
        systemPrompt,
        headers,
        body,
        ...(options.abortSignal !== undefined ? { signal: options.abortSignal } : {}),
      },
      sink,
    )

    // Compaction turns are forced to narration; otherwise the resolved tool display
    // mode ("auto" falls through to native tool parts on the AISDK path) applies.
    const displayMode: "native" | "narration" =
      turnSession.isCompaction || turnSession.toolDisplay === "narration" ? "narration" : "native"
    const toolNarration: AcpToolNarrationMode = turnSession.isCompaction ? "off" : turnSession.toolNarration

    const adapter = new AcpV3StreamAdapter({
      modelId: turnSession.modelId,
      promptEstimateTokens: turnSession.promptEstimateTokens,
      displayMode,
      toolNarration,
      isCompaction: turnSession.isCompaction,
      sessionID: sessionID ?? "",
      bridgedCalls: deps.bridgedCalls,
      onVerifiedWindow: turnSession.recordVerifiedWindow,
      onCancel: () => {
        turnSession.handle.cancel?.()
        if (sessionID !== undefined && deps.roundTrip !== undefined) {
          deps.roundTrip.onStreamCancel(sessionID)
        }
      },
    })

    adapter.start()
    for (const update of bufferedUpdates) {
      adapter.onUpdate(update)
    }
    bufferedUpdates.length = 0
    liveAdapter = adapter
    adapter.markPromptWritten()

    const onDone = turnSession.handle.done.then(
      (outcome: AcpTurnOutcome) => {
        adapter.onTurnDone(outcome.result ?? { stopReason: "end_turn" })
        turnSession.notifyParentTurnEnd(turnEndOutcome(outcome.result?.stopReason))
      },
      (error: unknown) => {
        adapter.fail(error)
        turnSession.notifyParentTurnEnd(isAbortOrCancelError(error) ? "cancelled" : "failed")
      },
    )

    if (
      sessionID !== undefined &&
      !turnSession.isCompaction &&
      turnSession.requestKind === "primary" &&
      deps.roundTrip !== undefined
    ) {
      deps.roundTrip.registerTurn({ sessionID, adapter, handle: turnSession.handle, onDone })
    }

    return { stream: adapter.stream() }
  }

  const doGenerate = async (options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> => {
    const { stream } = await doStream(options)
    const content: LanguageModelV3Content[] = []
    let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: undefined }
    const usage: LanguageModelV3Usage = {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    }
    let textBuffer = ""
    let reasoningBuffer = ""

    const flushText = (): void => {
      if (textBuffer.length > 0) {
        content.push({ type: "text", text: textBuffer })
        textBuffer = ""
      }
    }
    const flushReasoning = (): void => {
      if (reasoningBuffer.length > 0) {
        content.push({ type: "reasoning", text: reasoningBuffer })
        reasoningBuffer = ""
      }
    }

    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const part = value!
        switch (part.type) {
          case "text-delta":
            textBuffer += part.delta
            break
          case "reasoning-delta":
            reasoningBuffer += part.delta
            break
          case "tool-call": {
            flushText()
            flushReasoning()
            content.push({
              type: "tool-call",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input,
            })
            break
          }
          case "tool-result": {
            flushText()
            flushReasoning()
            content.push({
              type: "tool-result",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              result: part.result,
              isError: part.isError,
            })
            break
          }
          case "error":
            throw part.error
          case "finish":
            finishReason = part.finishReason
            usage.inputTokens = part.usage.inputTokens
            usage.outputTokens = part.usage.outputTokens
            break
          default:
            break
        }
      }
    } finally {
      reader.releaseLock()
    }

    flushText()
    flushReasoning()

    return { content, finishReason, usage, warnings: [] }
  }

  return {
    specificationVersion: "v3",
    provider: "antigravity-provider",
    modelId: deps.modelId,
    supportedUrls: {},
    doStream,
    doGenerate,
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
