/**
 * Verified per-model context windows (spec 7.1.1, adopted C1).
 *
 * Purpose: Record usage_update context occupancy per model and persist verified windows under per-model storage keys.
 * Data & Logic Flow: per-model store at acp/verified-window/<namespace>/<modelId>; write stores, read returns, peaks merge by max.
 * Key Components: VerifiedWindow, VerifiedWindowStore, createVerifiedWindowStore.
 *
 * Purpose:
 *     `usage_update` carries context occupancy (`used`, `size`) against the
 *     model window. The plugin records occupancy against the model window for
 *     alignment and persists verified per-model windows under per-model storage
 *     keys, so concurrent sessions for different models never clobber each
 *     other. The advertised catalog window is never sourced from `usage_update`
 *     (S3); verified windows refine alignment inputs only.
 *
 * Data & Logic Flow:
 *     createVerifiedWindowStore(storage, namespace) -> VerifiedWindowStore keyed
 *     by model id at `acp/verified-window/<namespace>/<modelId>`. write() stores
 *     the observed window; read() returns it. The runtime merges peaks
 *     (max used / max size) so a verified window only ever grows from observed
 *     turns and two sessions sharing one model cannot clobber each other's
 *     observations downwards.
 *
 * Key Components: VerifiedWindow, VerifiedWindowStore,
 *     createVerifiedWindowStore.
 */

import type { OpencodeStorage } from "./host/opencode-session-store"

export interface VerifiedWindow {
  /** Peak context occupancy observed for the model, in tokens. */
  used: number
  /** The model's context window size observed from usage_update, in tokens. */
  size: number
}

export interface VerifiedWindowStore {
  read(modelId: string): Promise<VerifiedWindow | undefined>
  write(modelId: string, window: VerifiedWindow): Promise<void>
}

/**
 * Builds a per-model verified-window store backed by OpenCode storage.
 * Keys are per model id (`acp/verified-window/<namespace>/<modelId>`), so
 * concurrent sessions for different models are isolated by key.
 */
export function createVerifiedWindowStore(storage: OpencodeStorage, namespace: string): VerifiedWindowStore {
  const prefix = `acp/verified-window/${namespace}/`
  return {
    async read(modelId: string): Promise<VerifiedWindow | undefined> {
      const raw = await storage.get(`${prefix}${modelId}`)
      if (!raw || typeof raw !== "object") return undefined
      const record = raw as Partial<VerifiedWindow>
      if (typeof record.used !== "number" || typeof record.size !== "number") return undefined
      return { used: record.used, size: record.size }
    },
    async write(modelId: string, window: VerifiedWindow): Promise<void> {
      await storage.set(`${prefix}${modelId}`, window)
    },
  }
}
