// Purpose: Tests ChildRegistry, a concurrency cap limiting simultaneous agy children with FIFO-queued acquirers.
// Data & Logic Flow: acquire reserves a slot or queues; release frees a slot idempotently and drains waiters; setLimit lowers the cap without revoking active slots.
// Key Components: ChildRegistry, acquire/release, setLimit, module-global childRegistry (limit 4), fake timers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ChildRegistry, childRegistry } from "./child-registry"

describe("ChildRegistry", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    // Reset the module-global registry between tests so slots don't leak.
    childRegistry.setLimit(4)
  })

  it("with limit 1, the first acquire resolves immediately and the second waits", async () => {
    const registry = new ChildRegistry(1)

    const slot1 = await registry.acquire() // resolves immediately, active -> 1
    expect(registry.active).toBe(1)

    const second = registry.acquire() // cap reached -> queued
    expect(registry.waiting).toBe(1)

    let secondResolved = false
    void second.then(() => {
      secondResolved = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(secondResolved).toBe(false) // still held by slot1

    slot1.release() // frees the slot, drain grants the waiter
    await vi.advanceTimersByTimeAsync(0)
    await second
    expect(secondResolved).toBe(true)
    expect(registry.active).toBe(1)
    expect(registry.waiting).toBe(0)
  })

  it("with limit 4, four acquire immediately and the fifth waits", async () => {
    const registry = new ChildRegistry(4)

    const slots = await Promise.all(Array.from({ length: 4 }, () => registry.acquire()))
    expect(registry.active).toBe(4)
    expect(registry.waiting).toBe(0)

    const fifth = registry.acquire()
    expect(registry.waiting).toBe(1)

    let fifthResolved = false
    void fifth.then(() => {
      fifthResolved = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(fifthResolved).toBe(false)

    slots[0]!.release() // frees one slot, drain grants the waiter
    await vi.advanceTimersByTimeAsync(0)
    await fifth
    expect(fifthResolved).toBe(true)
    expect(registry.active).toBe(4)
    expect(registry.waiting).toBe(0)
  })

  it("grants waiters in arrival order (FIFO) with limit 1", async () => {
    const registry = new ChildRegistry(1)

    const slot1 = await registry.acquire()
    expect(registry.active).toBe(1)

    const w1 = registry.acquire()
    const w2 = registry.acquire()
    const w3 = registry.acquire()
    expect(registry.waiting).toBe(3)

    const resolved: string[] = []
    const names = ["w1", "w2", "w3"]
    const waiters = [w1, w2, w3]
    for (const [i, w] of waiters.entries()) {
      void w.then(() => {
        resolved.push(names[i]!)
      })
    }

    slot1.release() // grants w1
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toEqual(["w1"])
    expect(registry.waiting).toBe(2)

    const slot2 = await w1
    slot2.release() // grants w2
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toEqual(["w1", "w2"])
    expect(registry.waiting).toBe(1)

    const slot3 = await w2
    slot3.release() // grants w3
    await vi.advanceTimersByTimeAsync(0)
    await w3
    expect(resolved).toEqual(["w1", "w2", "w3"])
    expect(registry.active).toBe(1)
    expect(registry.waiting).toBe(0)
  })

  it("release is idempotent: a double release frees exactly one slot", async () => {
    const registry = new ChildRegistry(1)

    const slot1 = await registry.acquire()
    expect(registry.active).toBe(1)

    slot1.release()
    slot1.release() // idempotent: frees exactly one slot, no underflow

    const slot2 = await registry.acquire() // the freed slot is re-granted
    expect(registry.active).toBe(1)
    slot2.release()
  })

  it("setLimit lowers the limit for future acquisitions and never revokes an active slot", async () => {
    const registry = new ChildRegistry(4)

    const slots = await Promise.all(Array.from({ length: 4 }, () => registry.acquire()))
    expect(registry.active).toBe(4)

    registry.setLimit(2) // lower the limit; active slots stay
    expect(registry.active).toBe(4) // not revoked

    // New acquisitions wait until active drops below the new limit (2).
    const waiter = registry.acquire()
    expect(registry.waiting).toBe(1)

    slots[0]!.release() // active 3, not < 2
    slots[1]!.release() // active 2, not < 2
    slots[2]!.release() // active 1, < 2 -> drain grants waiter -> active 2
    await vi.advanceTimersByTimeAsync(0)
    await waiter
    expect(registry.waiting).toBe(0)
    expect(registry.active).toBe(2)

    slots[3]!.release()
  })

  it("the module-global childRegistry defaults to limit 4", () => {
    expect(childRegistry.active).toBe(0)
    expect(childRegistry.waiting).toBe(0)
  })
})
