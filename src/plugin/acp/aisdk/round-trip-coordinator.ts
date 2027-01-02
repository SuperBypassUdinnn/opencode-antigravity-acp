// Purpose: Fail-closed per-session turn-bridge state machine for the stock upstream
// round-trip host-tool bridge. `suspendCall` parks host-tool calls behind an
// `AcpV3StreamAdapter` step closed with `finishReason: "tool-calls"`; `tryResume`
// resolves them from trailing `tool-result` prompt parts and returns the next stream
// so the same `agy` turn continues. Every failure mode tears the bridge down
// fail-closed: user cancel (F1), orphaned prompt mismatch (F2a), session abort
// (F2b), per-call watchdog timeout (F2c), and `agy` turn termination (F3), plus
// plugin disposal (F5).
// Data & Logic Flow: `registerTurn` installs one `TurnStreamBridge` per session,
// tearing down any superseded orphan first; `suspendCall` arms a per-call watchdog,
// buffers the call in `batchBuffer`, and flushes to `pendingCalls` via
// `adapter.emitRoundTripToolCalls` when the 25 ms coalesce timer fires or `maxBatch`
// is reached; calls arriving while `"awaiting_resume"` go to `queuedCalls`;
// `tryResume` matches pending calls against `extractTrailingToolResults`, resolves
// matched calls with normalized `SessionToolExecuteResult`s, drains queued calls, and
// returns `adapter.attachNextStream()`; teardown paths reject every buffered,
// pending, and queued call, cancel `agy`, clear all timers, and remove the bridge
// entry. All timers are unref'd so they never leak event loop handles.

import type { AcpTurnHandle } from "../runtime"
import type { AcpV3StreamAdapter } from "./stream-adapter"
import type { RoundTripModelHook } from "./language-model"
import type { LanguageModelV3StreamPart, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { SessionToolExecuteResult } from "../../expose/host-server"
import { extractTrailingToolResults } from "./prompt-converter"
import { isRecord } from "../../expose/guards"

export const ROUND_TRIP_TIMEOUT_MS = 300_000
export const ROUND_TRIP_COALESCE_MS = 25
export const ROUND_TRIP_MAX_BATCH = 8
export const ROUND_TRIP_MAX_BUFFERED_UPDATES = 256

export interface RoundTripCoordinatorOptions {
  timeoutMs?: number
  coalesceMs?: number
  maxBatch?: number
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

interface PendingCall {
  callID: string
  tool: string
  input: unknown
  resolve: (result: SessionToolExecuteResult) => void
  watchdog: NodeJS.Timeout | null
  settled: boolean
}

interface TurnStreamBridge {
  sessionID: string
  state: "streaming" | "awaiting_resume"
  adapter: AcpV3StreamAdapter
  handle: AcpTurnHandle
  onDone: Promise<void>
  batchBuffer: PendingCall[]
  pendingCalls: Map<string, PendingCall>
  queuedCalls: PendingCall[]
  coalesceTimer: NodeJS.Timeout | null
}

export class RoundTripCoordinator implements RoundTripModelHook {
  private readonly timeoutMs: number
  private readonly coalesceMs: number
  private readonly maxBatch: number
  private readonly onDiagnostic: RoundTripCoordinatorOptions["onDiagnostic"]
  private readonly bridges = new Map<string, TurnStreamBridge>()

  constructor(options: RoundTripCoordinatorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? ROUND_TRIP_TIMEOUT_MS
    this.coalesceMs = options.coalesceMs ?? ROUND_TRIP_COALESCE_MS
    this.maxBatch = options.maxBatch ?? ROUND_TRIP_MAX_BATCH
    this.onDiagnostic = options.onDiagnostic
  }

  registerTurn(input: {
    sessionID: string
    adapter: AcpV3StreamAdapter
    handle: AcpTurnHandle
    onDone: Promise<void>
  }): void {
    const { sessionID, adapter, handle, onDone } = input

    const superseded = this.bridges.get(sessionID)
    if (superseded !== undefined) {
      this.tearDownBridge(superseded, "Superseded by new turn")
    }

    const bridge: TurnStreamBridge = {
      sessionID,
      state: "streaming",
      adapter,
      handle,
      onDone,
      batchBuffer: [],
      pendingCalls: new Map(),
      queuedCalls: [],
      coalesceTimer: null,
    }
    this.bridges.set(sessionID, bridge)

    // F3: if the `agy` turn settles while calls are suspended, fail-closed: reject
    // every suspended call, clear timers, and remove the bridge entry. The two
    // `then` handlers guarantee the chain never rejects so nothing is left
    // unhandled when a turn fails mid-suspension.
    void onDone
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (this.bridges.get(sessionID) !== bridge) return
        if (bridge.pendingCalls.size > 0 || bridge.batchBuffer.length > 0 || bridge.queuedCalls.length > 0) {
          this.tearDownBridge(bridge, "ACP turn terminated before tool result delivery")
        } else {
          this.bridges.delete(sessionID)
        }
      })
  }

  async suspendCall(
    sessionID: string,
    call: { callID: string; tool: string; input: unknown },
  ): Promise<SessionToolExecuteResult> {
    const bridge = this.bridges.get(sessionID)
    if (bridge === undefined) {
      return { status: "error", callID: call.callID, error: { message: "No active turn for round-trip execution" } }
    }

    const deferred = createDeferred<SessionToolExecuteResult>()
    const pendingCall: PendingCall = {
      callID: call.callID,
      tool: call.tool,
      input: call.input,
      resolve: deferred.resolve,
      watchdog: null,
      settled: false,
    }
    this.armWatchdog(bridge, pendingCall)

    if (bridge.state === "streaming") {
      bridge.batchBuffer.push(pendingCall)
      if (bridge.coalesceTimer === null) {
        bridge.coalesceTimer = setTimeout(() => {
          bridge.coalesceTimer = null
          this.flushBridge(bridge)
        }, this.coalesceMs)
        bridge.coalesceTimer.unref?.()
      }
      if (bridge.batchBuffer.length >= this.maxBatch) {
        this.flushBridge(bridge)
      }
    } else {
      bridge.queuedCalls.push(pendingCall)
    }

    return deferred.promise
  }

  async tryResume(
    sessionID: string,
    prompt: LanguageModelV3Prompt,
  ): Promise<ReadableStream<LanguageModelV3StreamPart> | undefined> {
    const bridge = this.bridges.get(sessionID)
    if (bridge === undefined) return undefined

    const trailingResults = extractTrailingToolResults(prompt)

    if (bridge.state !== "awaiting_resume" || bridge.pendingCalls.size === 0) {
      return undefined
    }

    const matched = new Map<string, PendingCall>()
    for (const [callID, pendingCall] of bridge.pendingCalls) {
      if (trailingResults.has(callID)) matched.set(callID, pendingCall)
    }

    // Review Focus #2 / F2a: the user interrupted the host tool and sent a new
    // prompt without matching tool results. Tear the orphaned bridge down
    // fail-closed before the fresh turn starts.
    if (matched.size === 0) {
      this.onDiagnostic?.(
        "warn",
        "ACP: round-trip bridge orphaned by new prompt without matching tool results",
        { sessionID },
      )
      this.tearDownBridge(bridge, "Interrupted by new prompt")
      return undefined
    }

    const nextStream = bridge.adapter.attachNextStream()

    for (const [callID, pendingCall] of matched) {
      if (pendingCall.settled) continue
      pendingCall.settled = true
      if (pendingCall.watchdog !== null) {
        clearTimeout(pendingCall.watchdog)
        pendingCall.watchdog = null
      }
      const extracted = trailingResults.get(callID)!
      if (!extracted.isError) {
        pendingCall.resolve({
          status: "completed",
          callID,
          content: normalizeContent(extracted.output),
          output: extracted.output,
        })
      } else {
        pendingCall.resolve({
          status: "error",
          callID,
          error: { message: errorMessage(extracted.output) },
        })
      }
      bridge.pendingCalls.delete(callID)
    }

    if (bridge.queuedCalls.length > 0) {
      const drained = bridge.queuedCalls.splice(0, this.maxBatch)
      for (const pendingCall of drained) {
        bridge.pendingCalls.set(pendingCall.callID, pendingCall)
      }
      bridge.adapter.emitRoundTripToolCalls(
        drained.map((pendingCall) => ({
          toolCallId: pendingCall.callID,
          toolName: pendingCall.tool,
          input: pendingCall.input,
        })),
      )
      // Stay in "awaiting_resume": the drained batch awaits its own results.
    } else {
      bridge.state = "streaming"
    }

    return nextStream
  }

  onStreamCancel(sessionID: string): void {
    const bridge = this.bridges.get(sessionID)
    if (bridge === undefined) return
    this.onDiagnostic?.("warn", "ACP: round-trip bridge torn down by stream cancel", { sessionID })
    this.tearDownBridge(bridge, "Turn cancelled by user")
  }

  abortSession(sessionID: string, reason: string): void {
    const bridge = this.bridges.get(sessionID)
    if (bridge === undefined) return
    this.onDiagnostic?.("warn", "ACP: round-trip bridge aborted", { sessionID, reason })
    this.tearDownBridge(bridge, reason)
  }

  dispose(): void {
    for (const sessionID of [...this.bridges.keys()]) {
      this.abortSession(sessionID, "Plugin disposed")
    }
  }

  private armWatchdog(bridge: TurnStreamBridge, pendingCall: PendingCall): void {
    pendingCall.watchdog = setTimeout(() => {
      if (pendingCall.settled) return
      if (this.bridges.get(bridge.sessionID) !== bridge) return
      this.onDiagnostic?.(
        "warn",
        "ACP: round-trip call watchdog expired",
        { sessionID: bridge.sessionID, callID: pendingCall.callID },
      )
      this.tearDownBridge(bridge, "Round-trip tool execution timed out")
    }, this.timeoutMs)
    pendingCall.watchdog.unref?.()
  }

  private flushBridge(bridge: TurnStreamBridge): void {
    if (bridge.coalesceTimer !== null) {
      clearTimeout(bridge.coalesceTimer)
      bridge.coalesceTimer = null
    }
    const batch = [...bridge.batchBuffer]
    bridge.batchBuffer.length = 0
    for (const pendingCall of batch) {
      bridge.pendingCalls.set(pendingCall.callID, pendingCall)
    }
    bridge.state = "awaiting_resume"
    bridge.adapter.emitRoundTripToolCalls(
      batch.map((pendingCall) => ({
        toolCallId: pendingCall.callID,
        toolName: pendingCall.tool,
        input: pendingCall.input,
      })),
    )
  }

  private tearDownBridge(bridge: TurnStreamBridge, reason: string): void {
    if (this.bridges.get(bridge.sessionID) !== bridge) return

    const allCalls = [
      ...bridge.batchBuffer,
      ...bridge.pendingCalls.values(),
      ...bridge.queuedCalls,
    ]
    const errorResult = (callID: string): SessionToolExecuteResult => ({
      status: "error",
      callID,
      error: { message: reason },
    })
    for (const pendingCall of allCalls) {
      if (!pendingCall.settled) {
        pendingCall.settled = true
        pendingCall.resolve(errorResult(pendingCall.callID))
      }
      if (pendingCall.watchdog !== null) {
        clearTimeout(pendingCall.watchdog)
        pendingCall.watchdog = null
      }
    }
    bridge.batchBuffer.length = 0
    bridge.pendingCalls.clear()
    bridge.queuedCalls.length = 0
    if (bridge.coalesceTimer !== null) {
      clearTimeout(bridge.coalesceTimer)
      bridge.coalesceTimer = null
    }
    bridge.handle.cancel?.()
    this.bridges.delete(bridge.sessionID)
  }
}

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((result) => {
    resolve = result
  })
  return { promise, resolve }
}

function normalizeContent(output: unknown): ReadonlyArray<Record<string, unknown>> {
  if (Array.isArray(output) && output.every(isRecord)) return output
  if (isRecord(output)) return [output]
  const text = output === null || output === undefined ? "" : String(output)
  return [{ type: "text", text }]
}

function errorMessage(output: unknown): string {
  if (typeof output === "string") return output
  if (isRecord(output)) {
    if (typeof output.message === "string") return output.message
    if (typeof output.reason === "string") return output.reason
  }
  return output === null || output === undefined ? "unknown error" : String(output)
}
