// Purpose: Persistent session-to-account binding store versioned under account/session-bindings with copy-then-delete migration from profile/session-bindings in the OpenCode session store.
// Data & Logic Flow: createSessionProfileStore serializes read-modify-write cycles, migrates legacy v1 bindings by writing account/session-bindings before removing profile/session-bindings, falls back to an empty map on malformed data, and supports per-account binding removal.
// Key Components: SessionProfileStore, createSessionProfileStore, RESERVED_LEGACY_PROFILE_ID, BINDINGS_KEY, LEGACY_BINDINGS_KEY, BINDINGS_VERSION, BindingsPayload

/**
 * Persistent session -> account bindings.
 *
 * One versioned map is stored under the `account/session-bindings` key of the
 * OpenCode session store, migrating legacy `profile/session-bindings` entries
 * via copy-then-delete on first read. Writes are serialized per store instance
 * so concurrent read-modify-write cycles cannot clobber each other. A malformed
 * stored value falls back to an empty map.
 */

import type { OpencodeStorage } from "../acp/host/opencode-session-store"

export interface SessionProfileStore {
  get(sessionID: string): Promise<string | undefined>
  set(sessionID: string, profileID: string): Promise<void>
  remove(sessionID: string): Promise<void>
  bindings(): Promise<Record<string, string>>
  removeProfileBindings(profileID: string): Promise<string[]>
  renameProfileBindings(
    fromID: string,
    toID: string,
    extraFromAliases?: readonly string[],
  ): Promise<string[]>
}

export const RESERVED_LEGACY_PROFILE_ID = "default"

export const BINDINGS_KEY = "account/session-bindings"
export const LEGACY_BINDINGS_KEY = "profile/session-bindings"
const BINDINGS_VERSION = 1

interface BindingsPayload {
  v: number
  bindings: Record<string, string>
}

function parseBindings(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object") {
    return {}
  }
  const record = raw as { v?: unknown; bindings?: unknown }
  if (record.v !== BINDINGS_VERSION) {
    return {}
  }
  const bindings = record.bindings
  if (bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) {
    return {}
  }
  const result: Record<string, string> = {}
  for (const [sessionID, profileID] of Object.entries(bindings as Record<string, unknown>)) {
    if (typeof profileID === "string") {
      result[sessionID] = profileID
    }
  }
  return result
}

export function createSessionProfileStore(storage: OpencodeStorage): SessionProfileStore {
  let writeChain: Promise<unknown> = Promise.resolve()

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn)
    writeChain = next.catch(() => undefined)
    return next
  }

  async function readBindingsLocked(): Promise<Record<string, string>> {
    const raw = await storage.get(BINDINGS_KEY)
    if (raw !== undefined) {
      return parseBindings(raw)
    }
    const legacyRaw = await storage.get(LEGACY_BINDINGS_KEY)
    if (legacyRaw === undefined) {
      return {}
    }
    const migrated = parseBindings(legacyRaw)
    if (Object.keys(migrated).length === 0) {
      return {}
    }
    let copied = false
    try {
      await writeBindings(migrated)
      copied = true
    } catch {
      // Leave the legacy key untouched so migration retries on the next read.
    }
    if (copied && typeof storage.remove === "function") {
      try {
        await storage.remove(LEGACY_BINDINGS_KEY)
      } catch {
        // Best-effort cleanup of the migrated legacy key.
      }
    }
    return migrated
  }

  async function readBindings(): Promise<Record<string, string>> {
    const raw = await storage.get(BINDINGS_KEY)
    if (raw !== undefined) {
      return parseBindings(raw)
    }
    const legacyRaw = await storage.get(LEGACY_BINDINGS_KEY)
    if (legacyRaw === undefined) {
      return {}
    }
    const migrated = parseBindings(legacyRaw)
    if (Object.keys(migrated).length === 0) {
      return {}
    }
    return serialize(() => readBindingsLocked())
  }

  async function writeBindings(bindings: Record<string, string>): Promise<void> {
    await storage.set(BINDINGS_KEY, { v: BINDINGS_VERSION, bindings })
  }

  return {
    async get(sessionID: string): Promise<string | undefined> {
      const bindings = await readBindings()
      return bindings[sessionID]
    },

    async set(sessionID: string, profileID: string): Promise<void> {
      await serialize(async () => {
        const bindings = await readBindingsLocked()
        bindings[sessionID] = profileID
        await writeBindings(bindings)
      })
    },

    async remove(sessionID: string): Promise<void> {
      await serialize(async () => {
        const bindings = await readBindingsLocked()
        if (bindings[sessionID] === undefined) {
          return
        }
        delete bindings[sessionID]
        await writeBindings(bindings)
      })
    },

    async bindings(): Promise<Record<string, string>> {
      return readBindings()
    },

    async removeProfileBindings(profileID: string): Promise<string[]> {
      return serialize(async () => {
        const bindings = await readBindingsLocked()
        const cleared: string[] = []
        for (const [sessionID, boundProfile] of Object.entries(bindings)) {
          if (boundProfile === profileID) {
            delete bindings[sessionID]
            cleared.push(sessionID)
          }
        }
        await writeBindings(bindings)
        return cleared
      })
    },

    async renameProfileBindings(
      fromID: string,
      toID: string,
      extraFromAliases: readonly string[] = [],
    ): Promise<string[]> {
      return serialize(async () => {
        const bindings = await readBindingsLocked()
        const sources = new Set([fromID, ...extraFromAliases])
        const updated: string[] = []
        for (const [sessionID, boundProfile] of Object.entries(bindings)) {
          if (sources.has(boundProfile) && boundProfile !== toID) {
            bindings[sessionID] = toID
            updated.push(sessionID)
          }
        }
        if (updated.length > 0) {
          await writeBindings(bindings)
        }
        return updated
      })
    },
  }
}
