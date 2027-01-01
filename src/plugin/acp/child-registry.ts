// Purpose: Cap concurrent agy acp child processes across host locations, handing out slots FIFO and queuing requests at the cap.
// Data & Logic Flow: acquire grants a slot or enqueues FIFO; release frees one slot idempotently; setLimit adjusts the cap.
// Key Components: ChildRegistry class, Slot class, childRegistry singleton.

/**
 * Process-global admission control for `agy acp` child processes.
 *
 * OpenCode loads the plugin once per project location, so a machine with many
 * known locations can end up with several `agy acp` children at once. This
 * registry caps the number of live children across all host locations and hands
 * out slots FIFO. When the cap is reached, requests wait — they are never
 * failed fast.
 *
 * The cap is per OpenCode process (module-global), not across instances. A
 * saturated registry queues requests FIFO; `release()` is idempotent (a double
 * release frees exactly one slot); `setLimit` lowers the limit for future
 * acquisitions without revoking active slots. Every granted slot must be
 * released on every exit path so the queue can never deadlock.
 */
export class ChildRegistry {
  private limit: number
  private activeCount = 0
  private readonly queue: Array<{ resolve: (slot: Slot) => void }> = []

  constructor(limit: number) {
    if (limit < 1) {
      throw new Error(`ChildRegistry limit must be >= 1, got ${limit}`)
    }
    this.limit = limit
  }

  /** Number of slots currently granted (active children). */
  get active(): number {
    return this.activeCount
  }

  /** Number of requests waiting for a slot. */
  get waiting(): number {
    return this.queue.length
  }

  /** Lower (or raise) the limit for future acquisitions. Active slots are never revoked. */
  setLimit(limit: number): void {
    if (limit < 1) {
      throw new Error(`ChildRegistry limit must be >= 1, got ${limit}`)
    }
    this.limit = limit
    this.drain()
  }

  /** Acquire a slot, waiting FIFO when the cap is reached. Never fails fast. */
  async acquire(): Promise<Slot> {
    if (this.activeCount < this.limit && this.queue.length === 0) {
      this.activeCount += 1
      return new Slot(this)
    }
    return new Promise<Slot>((resolve) => {
      this.queue.push({ resolve })
      this.drain()
    })
  }

  /** Grant the next waiter a slot if one is free. Called after every release or limit change. */
  private drain(): void {
    while (this.activeCount < this.limit && this.queue.length > 0) {
      const waiter = this.queue.shift()!
      this.activeCount += 1
      waiter.resolve(new Slot(this))
    }
  }

  /** Release exactly one granted slot. Idempotent: subsequent calls are no-ops. */
  release(slot: Slot): void {
    if (!slot.released) {
      slot.released = true
      this.activeCount -= 1
      if (this.activeCount < 0) {
        this.activeCount = 0
      }
      this.drain()
    }
  }
}

/** A granted slot. Calling `release()` frees it exactly once. */
export class Slot {
  released = false
  private readonly registry: ChildRegistry

  constructor(registry: ChildRegistry) {
    this.registry = registry
  }

  release(): void {
    this.registry.release(this)
  }
}

/** Module-global registry, default limit 4. One per OpenCode process. */
export const childRegistry = new ChildRegistry(4)
