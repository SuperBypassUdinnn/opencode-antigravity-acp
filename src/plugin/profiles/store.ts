// Purpose: Persistent session-to-profile binding store versioned under profile/session-bindings in the OpenCode session store.
// Data & Logic Flow: createSessionProfileStore serializes read-modify-write cycles, versions the bindings payload, falls back to an empty map on malformed data, and supports per-profile binding removal.
// Key Components: SessionProfileStore, createSessionProfileStore, BINDINGS_KEY, BINDINGS_VERSION, BindingsPayload

/**
 * Persistent session -> profile bindings.
 *
 * One versioned map is stored under the `profile/session-bindings` key of the
 * OpenCode session store. Writes are serialized per store instance so
 * concurrent read-modify-write cycles cannot clobber each other. A malformed
 * stored value falls back to an empty map.
 */

import type { OpencodeStorage } from "../acp/host/opencode-session-store"

export interface SessionProfileStore {
  get(sessionID: string): Promise<string | undefined>
  set(sessionID: string, profileID: string): Promise<void>
  remove(sessionID: string): Promise<void>
  bindings(): Promise<Record<string, string>>
  removeProfileBindings(profileID: string): Promise<string[]>
}

const BINDINGS_KEY = "profile/session-bindings"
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

  async function readBindings(): Promise<Record<string, string>> {
    const raw = await storage.get(BINDINGS_KEY)
    return parseBindings(raw)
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
        const bindings = await readBindings()
        bindings[sessionID] = profileID
        await writeBindings(bindings)
      })
    },

    async remove(sessionID: string): Promise<void> {
      await serialize(async () => {
        const bindings = await readBindings()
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
        const bindings = await readBindings()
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
  }
}
