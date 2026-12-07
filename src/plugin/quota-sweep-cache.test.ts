import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  activeSweep,
  freshSweepEntry,
  joinSharedSweep,
  resetSweepCacheForTests,
  startSharedSweep,
  storeSweepEntry,
  sweepAccountKey,
  type SharedSweepEntry,
} from "./quota-sweep-cache"

const NOW = 1_800_000_000_000

function entry(overrides: Record<string, unknown> = {}) {
  return {
    email: "a@gmail.com",
    quota: { groups: { gemini: { remainingFraction: 1, modelCount: 1 } }, modelCount: 1 },
    ...overrides,
  }
}

describe("shared quota sweep cache", () => {
  beforeEach(() => {
    resetSweepCacheForTests()
  })

  it("derives the key from email when present and from the token otherwise", () => {
    expect(sweepAccountKey({ email: "a@gmail.com", refreshToken: "tok" })).toBe("a@gmail.com")
    expect(sweepAccountKey({ refreshToken: "tok-abcdef" })).toBe("token:tok-abcdef")
  })

  it("serves a stored entry only within its TTL", () => {
    storeSweepEntry("a@gmail.com", entry(), NOW)
    expect(freshSweepEntry("a@gmail.com", 60_000, NOW + 59_999)).toBeDefined()
    expect(freshSweepEntry("a@gmail.com", 60_000, NOW + 60_000)).toBeUndefined()
    expect(freshSweepEntry("missing@gmail.com", 60_000, NOW)).toBeUndefined()
  })

  it("persists entries across module reimports (globalThis Symbol.for)", async () => {
    storeSweepEntry("a@gmail.com", entry(), NOW)
    vi.resetModules()
    const reimported = await import("./quota-sweep-cache")
    expect(reimported.freshSweepEntry("a@gmail.com", 60_000, NOW + 1)).toBeDefined()
  })

  it("prunes stale entries once the store exceeds the entry cap", () => {
    // Fill the store with old entries plus one fresh sentinel.
    for (let i = 0; i < 520; i++) {
      storeSweepEntry(`old-${i}@gmail.com`, { email: `old-${i}@gmail.com`, quota: { groups: {}, modelCount: 0 } }, NOW - 7_200_000)
    }
    storeSweepEntry("sentinel@gmail.com", entry(), NOW)

    // One more store triggers the prune; the fresh sentinel must survive it.
    storeSweepEntry("trigger@gmail.com", { email: "trigger@gmail.com", quota: { groups: {}, modelCount: 0 } }, NOW)
    expect(freshSweepEntry("sentinel@gmail.com", 60_000, NOW)).toBeDefined()
    expect(freshSweepEntry("old-0@gmail.com", 60_000, NOW)).toBeUndefined()
  })

  it("joins an in-flight sweep and receives the owner's collected entries", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve; })
    const collected = new Map<string, SharedSweepEntry>([["a@gmail.com", { ...entry(), fetchedAt: NOW }]])

    const owner = startSharedSweep(async () => {
      await gate
      return collected
    })
    const joiner = joinSharedSweep()

    release()
    const [ownerEntries, joinedEntries] = await Promise.all([owner, joiner])
    expect(joinedEntries?.get("a@gmail.com")).toBeDefined()
    expect(ownerEntries?.get("a@gmail.com")).toBeDefined()
  })

  it("join returns undefined when no sweep is in flight", async () => {
    await expect(joinSharedSweep()).resolves.toBeUndefined()
  })

  it("activeSweep exposes the slot only while it runs", async () => {
    expect(activeSweep()).toBeNull()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve; })
    const owner = startSharedSweep(async () => {
      await gate
      return new Map()
    })
    expect(activeSweep()).not.toBeNull()
    release()
    await owner
    // The slot clears in a microtask chained after the owner's settlement.
    await new Promise((resolve) => setImmediate(resolve))
    expect(activeSweep()).toBeNull()
  })
})

afterEach(() => {
  vi.useRealTimers()
})
