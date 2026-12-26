// Purpose: Tests createOpencodeSessionStore: AcpSessionRecords persisted under acp/session/<namespace>/<keyID> with legacy unkeyed-path migration.
// Data & Logic Flow: save, load, and remove key records by keyID; load migrates legacy acp/session/<namespace>/<sessionID> records, re-saves keyed, removes the legacy path; bad versions surface as errors.
// Key Components: createOpencodeSessionStore, OpencodeStorage, AcpSessionRecord, decodeRecord, legacy migration, namespaces.

import { describe, expect, it } from "vitest"
import type { AcpSessionRecord } from "../ports"
import { createOpencodeSessionStore } from "./opencode-session-store"

const record: AcpSessionRecord = {
  v: 1,
  keyID: "primary:ses_abc",
  openCodeSessionID: "ses_abc",
  agySessionID: "agy_123",
  modelID: "gemini-2.5",
  fingerprints: [],
  mcpServers: [],
  mcpSignature: "",
  updatedAt: "2026-12-16T00:00:00.000Z",
}

function fakeStorage(): Map<string, unknown> {
  return new Map<string, unknown>()
}

describe("opencode session store", () => {
  const storage = fakeStorage()
  const store = createOpencodeSessionStore({
    get: (key) => Promise.resolve(storage.get(key)),
    set: (key, value) => {
      storage.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      storage.delete(key)
      return Promise.resolve()
    },
  })

  it("round-trips a record keyed by keyID", async () => {
    await store.save(record)
    expect(await store.load("primary:ses_abc")).toEqual(record)
  })

  it("returns undefined for an unknown key", async () => {
    expect(await store.load("primary:ses_missing")).toBeUndefined()
  })

  it("migrates a legacy unkeyed record to the keyed store on load", async () => {
    const legacySessionID = "ses_legacy"
    const legacyRecord = {
      v: 1,
      agySessionID: "agy-legacy",
      modelID: "gemini-2.5",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: "2026-12-16T00:00:00.000Z",
      // Pre-Task-11 records were stored under the unkeyed path and had no keyID.
    }
    storage.set(`acp/session/default/${legacySessionID}`, legacyRecord)

    const migrated = await store.load(`primary:${legacySessionID}`)

    expect(migrated).toEqual({
      ...legacyRecord,
      keyID: `primary:${legacySessionID}`,
      openCodeSessionID: legacySessionID,
    })
    // Re-saved under the keyed path ...
    expect(storage.get(`acp/session/default/primary:${legacySessionID}`)).toEqual(migrated)
    // ... and the legacy path is removed so the record is not stranded.
    expect(storage.has(`acp/session/default/${legacySessionID}`)).toBe(false)
  })

  it("removes a record by keyID", async () => {
    await store.save(record)
    await store.remove("primary:ses_abc")
    expect(await store.load("primary:ses_abc")).toBeUndefined()
  })

  it("ignores a record with an unknown version", async () => {
    await store.save({ ...record, v: 99 } as unknown as AcpSessionRecord)
    expect(await store.load("primary:ses_abc")).toBeUndefined()
  })

  it("surfaces storage errors to the caller", async () => {
    const failing = createOpencodeSessionStore({
      get: async () => {
        throw new Error("storage down")
      },
      set: async () => {
        throw new Error("storage down")
      },
      remove: async () => {
        throw new Error("storage down")
      },
    })
    await expect(failing.save(record)).rejects.toThrow("storage down")
  })

  describe("namespaces", () => {
    function makeStores() {
      const storage = new Map<string, unknown>()
      const opencodeStorage = {
        get: (key: string) => Promise.resolve(storage.get(key)),
        set: (key: string, value: unknown) => { storage.set(key, value); return Promise.resolve() },
        remove: (key: string) => { storage.delete(key); return Promise.resolve() },
      }
      return {
        storage,
        defaultStore: createOpencodeSessionStore(opencodeStorage),
        namedStore: createOpencodeSessionStore(opencodeStorage, "alpha"),
      }
    }

    it("defaults the namespace to 'default'", async () => {
      const { storage, defaultStore } = makeStores()
      await defaultStore.save(record)
      expect(storage.has("acp/session/default/primary:ses_abc")).toBe(true)
      expect(await defaultStore.load("primary:ses_abc")).toEqual(record)
    })

    it("prefixes keys with acp/session/<namespace>/", async () => {
      const { storage, namedStore } = makeStores()
      await namedStore.save(record)
      expect(storage.has("acp/session/alpha/primary:ses_abc")).toBe(true)
      expect(storage.has("acp/session/default/primary:ses_abc")).toBe(false)
      expect(await namedStore.load("primary:ses_abc")).toEqual(record)
    })

    it("isolates identical session ids across namespaces", async () => {
      const { storage, defaultStore, namedStore } = makeStores()
      const alphaRecord = { ...record, keyID: "aux:ses_abc:title", agySessionID: "agy-alpha" }
      const defaultRecord = { ...record, keyID: "primary:ses_abc", agySessionID: "agy-default" }
      await namedStore.save(alphaRecord)
      await defaultStore.save(defaultRecord)
      expect(await namedStore.load("aux:ses_abc:title")).toEqual(alphaRecord)
      expect(await defaultStore.load("primary:ses_abc")).toEqual(defaultRecord)
    })

    it("removes only the namespaced record", async () => {
      const { storage, namedStore } = makeStores()
      await namedStore.save(record)
      await namedStore.remove("primary:ses_abc")
      expect(await namedStore.load("primary:ses_abc")).toBeUndefined()
    })
  })
})
