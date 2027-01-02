// Purpose: Tests for the process-wide aisdk fetch indirection (active-router).
// Data & Logic Flow: registers fetches across simulated plugin generations and
// asserts delegation always targets the newest registration, stale cleanups
// are no-ops, the registry is shared across module re-evaluations (globalThis),
// and an empty registry throws the disposed diagnostic.
// Key Components: setActiveRouter, clearActiveRouter, activeFetch

import { describe, expect, it, vi } from "vitest"

import type { AcpTurnHandle } from "./runtime"
import type { AcpRequestKind, AcpSessionKey } from "./ports"
import type {
  StructuredTurnParams,
  StructuredTurnSession,
} from "./transport"
import {
  activeFetch,
  activeTurnResolver,
  clearActiveRouter,
  clearActiveTurnResolver,
  DISPOSED_MESSAGE,
  setActiveRouter,
  setActiveTurnResolver,
  type TurnStackResolver,
} from "./active-router"

const fetchA = async () => new Response("a")
const fetchB = async () => new Response("b")

const emptySession: StructuredTurnSession = {
  handle: {
    done: Promise.resolve({ sessionId: "s", modelId: "m" }),
    cancel: undefined,
  } as unknown as AcpTurnHandle,
  key: { kind: "primary", openCodeSessionID: "s" } as AcpSessionKey,
  sessionID: "s",
  requestKind: "primary" as AcpRequestKind,
  isCompaction: false,
  modelId: "m",
  promptEstimateTokens: 0,
  toolDisplay: "auto",
  toolNarration: "summary",
  recordVerifiedWindow: () => undefined,
  notifyParentTurnEnd: () => undefined,
}

const resolverA: TurnStackResolver = async () => ({
  stack: { transport: { startStructuredTurn: async () => emptySession } },
})

const resolverB: TurnStackResolver = async () => ({
  stack: { transport: { startStructuredTurn: async () => emptySession } },
})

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

describe("active turn resolver indirection", () => {
  it("delegates to the newest registered turn resolver", () => {
    const genA = setActiveTurnResolver(resolverA)
    const genB = setActiveTurnResolver(resolverB)
    expect(genB).toBe(genA + 1)
    expect(activeTurnResolver()).toBe(resolverB)
    clearActiveTurnResolver(genB)
    expect(() => activeTurnResolver()).toThrow(DISPOSED_MESSAGE)
    clearActiveTurnResolver(genA)
  })

  it("a stale cleanup does not clear a newer registration", () => {
    const genA = setActiveTurnResolver(resolverA)
    const genB = setActiveTurnResolver(resolverB)
    expect(activeTurnResolver()).toBe(resolverB)
    // genA is stale; clearing it must not remove resolverB.
    clearActiveTurnResolver(genA)
    expect(activeTurnResolver()).toBe(resolverB)
    clearActiveTurnResolver(genB)
    expect(() => activeTurnResolver()).toThrow(DISPOSED_MESSAGE)
  })

  it("clearing the active generation leaves no resolver and throws the disposed diagnostic", () => {
    const gen = setActiveTurnResolver(resolverA)
    clearActiveTurnResolver(gen)
    expect(() => activeTurnResolver()).toThrow(DISPOSED_MESSAGE)
  })

  it("isolates sibling locations so setup in one location never hijacks another", () => {
    const locA = "/workspace/repo-a"
    const locB = "/workspace/repo-b"
    const genA1 = setActiveTurnResolver(resolverA, locA)
    const genB = setActiveTurnResolver(resolverB, locB)

    expect(activeTurnResolver(locA)).toBe(resolverA)
    expect(activeTurnResolver(locB)).toBe(resolverB)

    const resolverA2: TurnStackResolver = async () => resolverB(undefined, "gemini-4-neon")
    const genA2 = setActiveTurnResolver(resolverA2, locA)
    clearActiveTurnResolver(genA1, locA)
    expect(activeTurnResolver(locA)).toBe(resolverA2)
    expect(activeTurnResolver(locB)).toBe(resolverB)

    clearActiveTurnResolver(genA2, locA)
    expect(() => activeTurnResolver(locA)).toThrow(DISPOSED_MESSAGE)
    expect(activeTurnResolver(locB)).toBe(resolverB)

    const genA3 = setActiveTurnResolver(resolverA, locA)
    expect(genA3).toBeGreaterThan(genA2)
    clearActiveTurnResolver(genA2, locA)
    expect(activeTurnResolver(locA)).toBe(resolverA)

    clearActiveTurnResolver(genA3, locA)
    clearActiveTurnResolver(genB, locB)
  })

  it("shares the registry across module re-evaluations", async () => {
    vi.resetModules()
    const first = await import("./active-router")
    vi.resetModules()
    const second = await import("./active-router")
    expect(first).not.toBe(second)

    const genFirst = first.setActiveTurnResolver(resolverA)
    expect(second.activeTurnResolver()).toBe(resolverA)
    expect(first.activeTurnResolver()).toBe(resolverA)

    const genSecond = second.setActiveTurnResolver(resolverB)
    expect(first.activeTurnResolver()).toBe(resolverB)

    first.clearActiveTurnResolver(genFirst)
    expect(first.activeTurnResolver()).toBe(resolverB)

    second.clearActiveTurnResolver(genSecond)
    expect(() => first.activeTurnResolver()).toThrow(DISPOSED_MESSAGE)
  })

  it("the resolved turn resolver can start a structured turn", async () => {
    const gen = setActiveTurnResolver(resolverA)
    try {
      const resolver = activeTurnResolver()
      const result = await resolver(undefined, "gemini-4-neon")
      expect(result.stack.transport.startStructuredTurn).toBeDefined()
      const session = await result.stack.transport.startStructuredTurn(
        { modelId: "gemini-4-neon", contents: [], headers: new Headers(), body: {} },
        { onUpdate: () => undefined },
      )
      expect(session.modelId).toBe("m")
      expect(session.toolNarration).toBe("summary")
    } finally {
      clearActiveTurnResolver(gen)
    }
  })
})
