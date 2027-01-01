// Purpose: Debounced bridge MCP catalog refresh controller (Task 8).
// Data & Logic Flow: `trigger` schedules a single debounced compute; triggers
// within the window coalesce, and triggers arriving while a compute is in
// flight coalesce into at most one follow-up. The first successful non-undefined
// signature establishes the baseline without calling `onChanged`; later changed
// signatures call `onChanged` once. Errors are caught and reported through
// diagnostics/`onReloadFailure`; the controller never throws. No interval
// timers are ever created. Pure logic: injectable timers for deterministic tests.
export const MCP_CATALOG_REFRESH_DEBOUNCE_MS = 250

export interface McpCatalogRefreshControllerOptions {
  computeSignature: () => Promise<string | undefined>
  onChanged: (signature: string) => Promise<void> | void
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  onReloadFailure?: (message: string, error: unknown) => void
  debounceMs?: number
  scheduleTimer?: (callback: () => void, delay: number) => McpCatalogRefreshTimer
  cancelTimer?: (timer: McpCatalogRefreshTimer) => void
}

interface McpCatalogRefreshTimer {
  cancel(): void
}

export interface McpCatalogRefreshController {
  trigger(reason: string): void
  flush(): Promise<void>
  dispose(): void
  baselineSignature(): string | undefined
}

export function createMcpCatalogRefreshController(
  opts: McpCatalogRefreshControllerOptions,
): McpCatalogRefreshController {
  const {
    computeSignature,
    onChanged,
    onDiagnostic = () => {},
    onReloadFailure,
    debounceMs = MCP_CATALOG_REFRESH_DEBOUNCE_MS,
    scheduleTimer = defaultScheduleTimer,
    cancelTimer = defaultCancelTimer,
  } = opts

  let baseline: string | undefined = undefined
  let timer: McpCatalogRefreshTimer | undefined = undefined
  let computeInFlight = false
  let pendingFollowUp = false
  let disposed = false

  const clearTimer = (): void => {
    if (timer !== undefined) {
      cancelTimer(timer)
      timer = undefined
    }
  }

  const handleSignature = async (signature: string | undefined): Promise<void> => {
    if (signature === undefined) {
      // Deferred: keep any existing baseline and record no reload.
      return
    }
    if (baseline === undefined) {
      // First successful signature establishes the baseline without reloading.
      baseline = signature
      return
    }
    if (signature === baseline) return
    baseline = signature
    try {
      await onChanged(signature)
    } catch (error) {
      onDiagnostic("warn", "ACP: bridge catalog refresh callback failed", {
        error: error instanceof Error ? error.name : String(error),
      })
      onReloadFailure?.("bridge catalog reload failed", error)
    }
  }

  const runCompute = async (): Promise<void> => {
    computeInFlight = true
    let signature: string | undefined
    try {
      signature = await computeSignature()
    } catch (error) {
      onDiagnostic("warn", "ACP: bridge catalog signature computation failed; keeping previous baseline", {
        error: error instanceof Error ? error.name : String(error),
      })
      signature = undefined
    }
    computeInFlight = false
    if (disposed) {
      // Ignore late completions after disposal.
      return
    }
    await handleSignature(signature)
    if (!disposed && pendingFollowUp) {
      pendingFollowUp = false
      schedule(runComputeTimer)
    }
  }

  const runComputeTimer = (): void => {
    timer = undefined
    void runCompute()
  }

  const schedule = (callback: () => void): void => {
    clearTimer()
    timer = scheduleTimer(callback, debounceMs)
  }

  return {
    trigger(reason: string): void {
      if (disposed) return
      if (computeInFlight) {
        pendingFollowUp = true
        return
      }
      schedule(runComputeTimer)
    },
    async flush(): Promise<void> {
      if (disposed) return
      clearTimer()
      if (computeInFlight) return
      await runCompute()
    },
    dispose(): void {
      disposed = true
      clearTimer()
    },
    baselineSignature(): string | undefined {
      return baseline
    },
  }
}

function defaultScheduleTimer(callback: () => void, delay: number): McpCatalogRefreshTimer {
  const handle = setTimeout(callback, delay)
  return { cancel: () => clearTimeout(handle) }
}

function defaultCancelTimer(timer: McpCatalogRefreshTimer): void {
  timer.cancel()
}
