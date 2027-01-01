// Purpose: Unit tests for createMcpCatalogRefreshController (Task 8).
// Data & Logic Flow: debounce coalescing, baseline semantics, deferred
// computes, in-flight follow-up, error diagnostics, onReloadFailure, dispose
// semantics, and absence of interval timers. Timers are injected for full
// determinism; no real time elapses.
import { describe, expect, it } from "vitest"
import {
  MCP_CATALOG_REFRESH_DEBOUNCE_MS,
  createMcpCatalogRefreshController,
  type McpCatalogRefreshController,
  type McpCatalogRefreshControllerOptions,
} from "./catalog-refresh"

interface ScheduledTimer {
  callback: () => void
  delay: number
  cancelled: boolean
  cancel(): void
}

interface Harness {
  controller: McpCatalogRefreshController
  scheduled: ScheduledTimer[]
  diagnostics: Array<{ level: "warn" | "debug"; message: string }>
  onChangedCalls: string[]
  reloadFailures: string[]
  computeCount: number
  setComputeImpl(impl: () => Promise<string | undefined>): void
  setComputeReject(reject: boolean): void
  fire(index: number): void
  tick(): Promise<void>
}

function makeHarness(opts: Partial<McpCatalogRefreshControllerOptions> = {}): Harness {
  const scheduled: ScheduledTimer[] = []
  const diagnostics: Array<{ level: "warn" | "debug"; message: string }> = []
  const onChangedCalls: string[] = []
  const reloadFailures: string[] = []
  let computeCount = 0
  let computeImpl: (() => Promise<string | undefined>) | undefined
  let computeReject = false

  const controller = createMcpCatalogRefreshController({
    computeSignature: async () => {
      computeCount += 1
      if (computeImpl !== undefined) return computeImpl()
      if (computeReject) throw new Error("compute failed")
      return `sig-${computeCount}`
    },
    onChanged: async (signature: string) => {
      onChangedCalls.push(signature)
    },
    onDiagnostic: (level, message) => {
      diagnostics.push({ level, message })
    },
    onReloadFailure: (message) => {
      reloadFailures.push(message)
    },
    scheduleTimer: (callback, delay) => {
      // Each scheduled timer replaces the previous one, mirroring the
      // controller's single-pending-timer invariant.
      for (const handle of scheduled) handle.cancelled = true
      scheduled.splice(0, scheduled.length)
      const handle: ScheduledTimer = {
        callback,
        delay,
        cancelled: false,
        cancel: () => { handle.cancelled = true },
      }
      scheduled.push(handle)
      return handle
    },
    cancelTimer: (timer) => {
      timer.cancel()
    },
    ...opts,
  })

  const fire = (index: number): void => {
    const handle = scheduled.splice(index, 1)[0]!
    handle.callback()
  }

  return {
    controller,
    scheduled,
    diagnostics,
    onChangedCalls,
    reloadFailures,
    get computeCount(): number {
      return computeCount
    },
    setComputeImpl(impl: () => Promise<string | undefined>): void {
      computeImpl = impl
    },
    setComputeReject(reject: boolean): void {
      computeReject = reject
    },
    fire,
    // Drain every queued microtask so async computes/callbacks settle.
    tick: async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        // eslint-disable-next-line no-restricted-globals
        setTimeout(resolve, 0)
      })
    },
  }
}

describe("MCP_CATALOG_REFRESH_DEBOUNCE_MS", () => {
  it("is a positive exported constant", () => {
    expect(typeof MCP_CATALOG_REFRESH_DEBOUNCE_MS).toBe("number")
    expect(MCP_CATALOG_REFRESH_DEBOUNCE_MS).toBeGreaterThan(0)
  })
})

describe("createMcpCatalogRefreshController", () => {
  it("coalesces multiple triggers within the window into one compute", async () => {
    const h = makeHarness()
    h.controller.trigger("a")
    h.controller.trigger("b")
    h.controller.trigger("c")
    expect(h.scheduled).toHaveLength(1)
    expect(h.scheduled[0]?.delay).toBe(MCP_CATALOG_REFRESH_DEBOUNCE_MS)
    expect(h.onChangedCalls).toHaveLength(0)

    h.fire(0)
    await h.tick()
    expect(h.controller.baselineSignature()).toBe("sig-1")
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.computeCount).toBe(1)
  })

  it("establishes the first baseline without calling onChanged", async () => {
    const h = makeHarness()
    h.controller.trigger("reason")
    h.fire(0)
    await h.tick()
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.controller.baselineSignature()).toBe("sig-1")
  })

  it("calls onChanged once for a changed signature", async () => {
    const h = makeHarness()
    h.controller.trigger("a")
    h.fire(0)
    await h.tick()
    h.setComputeImpl(async () => "sig-2")
    h.controller.trigger("b")
    h.fire(0)
    await h.tick()
    expect(h.onChangedCalls).toEqual(["sig-2"])
    expect(h.controller.baselineSignature()).toBe("sig-2")
  })

  it("does not reload when the signature is unchanged", async () => {
    const h = makeHarness()
    h.controller.trigger("a")
    h.fire(0)
    await h.tick()
    h.setComputeImpl(async () => "sig-1")
    h.controller.trigger("b")
    h.fire(0)
    await h.tick()
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.controller.baselineSignature()).toBe("sig-1")
  })

  it("coalesces repeated changes during an in-flight compute into one follow-up", async () => {
    const h = makeHarness()
    let resolveFirst!: (value: string | undefined) => void
    const first = new Promise<string | undefined>((resolve) => {
      resolveFirst = resolve
    })
    h.setComputeImpl(async () => {
      await first
      return "sig-1"
    })
    h.controller.trigger("a")
    h.fire(0)
    // Compute is now in flight.
    h.controller.trigger("b")
    h.controller.trigger("c")
    expect(h.scheduled).toHaveLength(0)

    resolveFirst("sig-1")
    await h.tick()
    // Exactly one follow-up is scheduled after the in-flight compute settles.
    expect(h.scheduled).toHaveLength(1)
    expect(h.scheduled[0]?.delay).toBe(MCP_CATALOG_REFRESH_DEBOUNCE_MS)

    h.fire(0)
    await h.tick()
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.controller.baselineSignature()).toBe("sig-1")
  })

  it("flush cancels a pending timer and runs one compute synchronously", async () => {
    const h = makeHarness()
    h.controller.trigger("a")
    expect(h.scheduled).toHaveLength(1)
    await h.controller.flush()
    expect(h.scheduled.every((t) => t.cancelled)).toBe(true)
    expect(h.controller.baselineSignature()).toBe("sig-1")
    expect(h.onChangedCalls).toHaveLength(0)
    await h.tick()
    expect(h.computeCount).toBe(1)
  })

  it("defers the baseline when compute returns undefined", async () => {
    const h = makeHarness()
    h.setComputeImpl(async () => undefined)
    h.controller.trigger("a")
    h.fire(0)
    await h.tick()
    expect(h.controller.baselineSignature()).toBeUndefined()
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.computeCount).toBe(1)

    h.setComputeImpl(async () => "sig-1")
    h.controller.trigger("session")
    h.fire(0)
    await h.tick()
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.controller.baselineSignature()).toBe("sig-1")
  })

  it("logs a warn diagnostic and keeps the baseline when compute rejects", async () => {
    const h = makeHarness()
    h.controller.trigger("a")
    h.fire(0)
    await h.tick()
    expect(h.controller.baselineSignature()).toBe("sig-1")

    h.setComputeReject(true)
    h.controller.trigger("b")
    h.fire(0)
    await h.tick()
    expect(h.controller.baselineSignature()).toBe("sig-1")
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.diagnostics).toHaveLength(1)
    expect(h.diagnostics[0]!.level).toBe("warn")
  })

  it("logs a warn diagnostic and calls onReloadFailure when onChanged rejects", async () => {
    const h = makeHarness({
      onChanged: async () => {
        throw new Error("callback failed")
      },
    })
    h.controller.trigger("a")
    h.fire(0)
    await h.tick()
    h.setComputeImpl(async () => "sig-2")
    h.controller.trigger("b")
    h.fire(0)
    await h.tick()
    // The callback ran (baseline advanced) but threw: warn diagnostic +
    // onReloadFailure, no crash.
    expect(h.controller.baselineSignature()).toBe("sig-2")
    expect(h.diagnostics.some((d) => d.level === "warn")).toBe(true)
    expect(h.reloadFailures).toEqual(["bridge catalog reload failed"])
  })

  it("dispose cancels pending timers and ignores late completions", async () => {
    const h = makeHarness()
    let resolveFirst!: (value: string | undefined) => void
    const first = new Promise<string | undefined>((resolve) => {
      resolveFirst = resolve
    })
    h.setComputeImpl(async () => {
      await first
      return "sig-1"
    })
    h.controller.trigger("a")
    h.fire(0)
    h.controller.dispose()
    resolveFirst("sig-1")
    await h.tick()
    expect(h.controller.baselineSignature()).toBeUndefined()
    expect(h.onChangedCalls).toHaveLength(0)
    expect(h.diagnostics).toHaveLength(0)
  })

  it("dispose during in-flight onChanged does not schedule a follow-up timer", async () => {
    const onChangedCalls: string[] = []
    let resolveFirst!: (value: string | undefined) => void
    let resolveSecond!: (value: string | undefined) => void
    const first = new Promise<string | undefined>((resolve) => {
      resolveFirst = resolve
    })
    const second = new Promise<string | undefined>((resolve) => {
      resolveSecond = resolve
    })
    let computeCall = 0
    const h = makeHarness({
      computeSignature: async () => {
        computeCall += 1
        return computeCall === 1 ? first : second
      },
      onChanged: async (signature: string) => {
        onChangedCalls.push(signature)
        // Slow onChanged so dispose() lands while it is in flight.
        await h.tick()
      },
    })
    h.controller.trigger("a")
    h.fire(0)
    resolveFirst("sig-1")
    await h.tick() // first compute -> "sig-1" baseline (no onChanged)
    expect(h.controller.baselineSignature()).toBe("sig-1")
    // Second compute -> "sig-2" triggers onChanged (suspended in-flight).
    h.controller.trigger("b")
    h.fire(0)
    resolveSecond("sig-2")
    await h.tick()
    expect(onChangedCalls).toEqual(["sig-2"])
    // Dispose while onChanged is in flight.
    h.controller.dispose()
    await h.tick() // onChanged resumes; runCompute sees disposed=true -> no schedule
    expect(h.scheduled).toHaveLength(0)
  })

  it("triggers after dispose are no-ops", () => {
    const h = makeHarness()
    h.controller.dispose()
    h.controller.trigger("post-dispose")
    expect(h.scheduled).toHaveLength(0)
  })
})
