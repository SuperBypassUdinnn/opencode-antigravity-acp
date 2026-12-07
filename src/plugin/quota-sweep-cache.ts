/**
 * Shared quota-sweep cache and single-flight slot.
 *
 * Purpose:
 *     Every plugin location (and every hot-reloaded setup) used to run its own
 *     full network sweep of the account pool, so N locations starting together
 *     produced N x pool-size quota calls seconds apart - a clean correlation
 *     signal for Google's abuse systems (2026-12-07 incident: 26 accounts
 *     swept in ~5 s, repeated four times in one morning).
 *
 * Data & Logic Flow:
 *     checkAccountsQuota joins an in-flight sweep, then serves per-account
 *     results from this cache while they are younger than the caller's TTL
 *     only accounts with no fresh entry are fetched over the network. The
 *     winning caller publishes full-fidelity results here; joiners read them
 *     without carrying the winner's mutated account objects.
 *
 * Key Components:
 *     sharedState (globalThis Symbol.for slot - survives module reimports),
 *     sweepAccountKey, freshSweepEntry, storeSweepEntry, joinSharedSweep,
 *     ownSharedSweep, resetSweepCacheForTests.
 */

import type { QuotaSummary } from "./quota"

export interface SharedSweepEntry {
  email?: string
  quota: QuotaSummary
  fetchedAt: number
}

interface SharedState {
  entries: Map<string, SharedSweepEntry>
  /** The owner's fetch section resolving with its collected entries; null when no sweep runs. */
  inflight: Promise<Map<string, SharedSweepEntry>> | null
}

const STATE_SYMBOL = Symbol.for("opencode-antigravity-auth.quota-sweep-cache")
const MAX_ENTRIES = 500
const PRUNE_WINDOW_MS = 3_600_000

function sharedState(): SharedState {
  const holder = globalThis as typeof globalThis & { [STATE_SYMBOL]?: SharedState }
  if (!holder[STATE_SYMBOL]) {
    holder[STATE_SYMBOL] = { entries: new Map(), inflight: null }
  }
  return holder[STATE_SYMBOL]!
}

/** Stable cross-location identity: email when present, else a token prefix. */
export function sweepAccountKey(account: { email?: string; refreshToken: string }): string {
  return account.email || `token:${account.refreshToken.slice(0, 24)}`
}

/** Returns the entry only when it is strictly younger than maxAgeMs. */
export function freshSweepEntry(key: string, maxAgeMs: number, now: number): SharedSweepEntry | undefined {
  if (maxAgeMs <= 0) return undefined
  const entry = sharedState().entries.get(key)
  if (!entry) return undefined
  if (now - entry.fetchedAt >= maxAgeMs) return undefined
  return entry
}

export function storeSweepEntry(
  key: string,
  entry: { email?: string; quota: QuotaSummary },
  now: number,
): void {
  const state = sharedState()
  if (state.entries.size >= MAX_ENTRIES) {
    const cutoff = now - PRUNE_WINDOW_MS
    for (const [existingKey, existing] of state.entries) {
      if (existing.fetchedAt < cutoff) state.entries.delete(existingKey)
    }
  }
  state.entries.set(key, { ...entry, fetchedAt: now })
}

/** Wait for the current network sweep (if any) and return its collected
 * per-account entries, or undefined when no sweep is running. */
export async function joinSharedSweep(): Promise<Map<string, SharedSweepEntry> | undefined> {
  const state = sharedState()
  if (!state.inflight) return undefined
  try {
    return await state.inflight
  } catch {
    // The winner's failures are per-account; a joiner re-fetches its own
    // stale accounts instead of inheriting the error.
    return undefined
  }
}

/** The slot promise while a sweep owns it, else null. */
export function activeSweep(): Promise<Map<string, SharedSweepEntry>> | null {
  return sharedState().inflight
}

/** Publish this caller's fetch section as the shared in-flight sweep. The
 * run callback resolves with the entries it collected; joiners awaiting the
 * slot receive that map. */
export function startSharedSweep(
  run: () => Promise<Map<string, SharedSweepEntry>>,
): Promise<Map<string, SharedSweepEntry>> {
  const state = sharedState()
  const mine = run()
  const wrapped = mine.catch(() => new Map<string, SharedSweepEntry>())
  state.inflight = wrapped
  const clear = () => {
    if (state.inflight === wrapped) state.inflight = null
  }
  wrapped.then(clear, clear)
  return mine
}

export function resetSweepCacheForTests(): void {
  const state = sharedState()
  state.entries.clear()
  state.inflight = null
}
