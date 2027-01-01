// Purpose: Strict-mode post-turn shim heartbeat watcher that diagnoses hook errors and silent hooks using counters only.
// Data & Logic Flow: snapshots the initial heartbeat counters via readHeartbeat; toolCallSeen marks that the host observed a tool call during the current turn; postTurn diffs pre/error counters against the last snapshot, emits at most one diagnostic per occurrence via onDiagnostic, never diagnoses deny count changes, and never throws.
// Key Components: createStrictWatch

import { readHeartbeat } from "./shim-core"

export function createStrictWatch(opts: {
  heartbeatPath: string
  onDiagnostic: (message: string) => void
}): { toolCallSeen(): void; postTurn(): void } {
  const initial = readHeartbeat(opts.heartbeatPath)
  let lastPre = initial?.counts.pre ?? 0
  let lastError = initial?.counts.error ?? 0
  let sawToolCall = false

  function emit(message: string): void {
    try {
      opts.onDiagnostic(message)
    } catch {
      // Diagnostic delivery must never break post-turn bookkeeping.
    }
  }

  function toolCallSeen(): void {
    sawToolCall = true
  }

  function postTurn(): void {
    try {
      const current = readHeartbeat(opts.heartbeatPath)
      const currentPre = current?.counts.pre ?? lastPre
      const currentError = current?.counts.error ?? lastError

      const errorDelta = currentError - lastError
      if (errorDelta > 0) {
        emit(`deid strict: agy shim hook errors increased by ${errorDelta} this turn`)
      }
      if (sawToolCall && currentPre <= lastPre) {
        emit("deid strict: agy shim hooks did not run for tool calls this turn (silent hook)")
      }

      if (current !== null) {
        lastPre = currentPre
        lastError = currentError
      }
    } catch {
      // Never throw from post-turn heartbeat inspection.
    } finally {
      sawToolCall = false
    }
  }

  return { toolCallSeen, postTurn }
}
