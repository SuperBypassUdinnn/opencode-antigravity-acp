// Purpose: Tests for the process-wide aisdk fetch indirection (active-router).
// Data & Logic Flow: registers fetches across simulated plugin generations and
// asserts delegation always targets the newest registration, stale cleanups
// are no-ops, the registry is shared across module re-evaluations (globalThis),
// and an empty registry throws the disposed diagnostic.
// Key Components: setActiveRouter, clearActiveRouter, activeFetch

import { describe, expect, it, vi } from "vitest"

import { activeFetch, clearActiveRouter, setActiveRouter } from "./active-router"

const fetchA = async () => new Response("a")
const fetchB = async () => new Response("b")

describe("active router indirection", () => {
  it("delegates to the newest registered fetch", () => {
    const genA = setActiveRouter(fetchA)
    const genB = setActiveRouter(fetchB)
    expect(genB).toBe(genA + 1)
    expect(activeFetch()).toBe(fetchB)
    clearActiveRouter(genB)
  })

  it("a stale cleanup does not clear a newer registration", () => {
    const genA = setActiveRouter(fetchA)
    setActiveRouter(fetchB)
    clearActiveRouter(genA)
    expect(activeFetch()).toBe(fetchB)
    clearActiveRouter(genA + 1)
    expect(() => activeFetch()).toThrow(/disposed/)
  })

  it("clearing the active generation leaves no router and throws the disposed diagnostic", () => {
    const gen = setActiveRouter(fetchA)
    clearActiveRouter(gen)
    expect(() => activeFetch()).toThrow(/disposed/)
  })

  it("isolates sibling locations so setup in one location never hijacks another", () => {
    const locA = "/workspace/repo-a"
    const locB = "/workspace/repo-b"
    const genA1 = setActiveRouter(fetchA, locA)
    const genB = setActiveRouter(fetchB, locB)

    // Registering location B must not overwrite location A's router.
    expect(activeFetch(locA)).toBe(fetchA)
    expect(activeFetch(locB)).toBe(fetchB)

    // Reloading location A updates only location A; stale cleanup is a no-op.
    const fetchA2 = async () => new Response("a2")
    const genA2 = setActiveRouter(fetchA2, locA)
    clearActiveRouter(genA1, locA)
    expect(activeFetch(locA)).toBe(fetchA2)
    expect(activeFetch(locB)).toBe(fetchB)

    // Clearing location A does not disturb location B; monotonic token prevents reuse.
    clearActiveRouter(genA2, locA)
    expect(() => activeFetch(locA)).toThrow(/disposed/)
    expect(activeFetch(locB)).toBe(fetchB)

    const genA3 = setActiveRouter(fetchA, locA)
    expect(genA3).toBeGreaterThan(genA2)
    clearActiveRouter(genA2, locA)
    expect(activeFetch(locA)).toBe(fetchA)

    clearActiveRouter(genA3, locA)
    clearActiveRouter(genB, locB)
  })

  it("shares the registry across module re-evaluations", async () => {
    // A host reload can re-evaluate the module graph (require.cache cleared),
    // producing a fresh module instance. Closures bound to the old instance
    // must still see registrations made by the new one.
    vi.resetModules()
    const first = await import("./active-router")
    vi.resetModules()
    const second = await import("./active-router")
    expect(first).not.toBe(second)

    const genFirst = first.setActiveRouter(fetchA)
    expect(second.activeFetch()).toBe(fetchA)

    const genSecond = second.setActiveRouter(fetchB)
    // The old module instance's closure delegates to the newest registration.
    expect(first.activeFetch()).toBe(fetchB)

    // The old cleanup runs with its own stale generation token: no-op.
    first.clearActiveRouter(genFirst)
    expect(first.activeFetch()).toBe(fetchB)

    second.clearActiveRouter(genSecond)
    expect(() => first.activeFetch()).toThrow(/disposed/)
  })
})
