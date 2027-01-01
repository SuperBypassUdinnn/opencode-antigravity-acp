// Purpose: Tests createOpencodeSessionStore: AcpSessionRecords persisted under acp/session/<namespace>/<keyID> with legacy unkeyed-path migration.
// Data & Logic Flow: save, load, and remove key records by keyID; load migrates legacy acp/session/<namespace>/<sessionID> records, re-saves keyed, removes the legacy path; bad versions surface as errors.
// Key Components: createOpencodeSessionStore, OpencodeStorage, AcpSessionRecord, decodeRecord, legacy migration, namespaces.

import { describe, expect, it } from "vitest"
import type { AcpSessionRecord } from "../ports"
import {
  SHARED_PRIMARY_NAMESPACE,
  createOpencodeSessionStore,
  createSharedAwareSessionStore,
} from "./opencode-session-store"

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

  it("preserves fingerprintVersion when persisted and omits it on legacy records", async () => {
    const v2Record: AcpSessionRecord = { ...record, keyID: "primary:ses_v2", fingerprintVersion: 2 }
    await store.save(v2Record)
    expect(await store.load("primary:ses_v2")).toEqual(v2Record)

    await store.save({ ...record, keyID: "primary:ses_legacy_fp" })
    const loaded = await store.load("primary:ses_legacy_fp")
    expect(loaded?.fingerprintVersion).toBeUndefined()
  })

  it("preserves compactionEpoch across round-trips and drops invalid or empty values", async () => {
    const epochRecord: AcpSessionRecord = {
      ...record,
      keyID: "primary:ses_epoch",
      compactionEpoch: "msg_cmp_1",
    }
    await store.save(epochRecord)
    expect(await store.load("primary:ses_epoch")).toEqual(epochRecord)

    storage.set("acp/session/default/primary:ses_epoch_empty", {
      ...record,
      keyID: "primary:ses_epoch_empty",
      compactionEpoch: "",
    })
    expect((await store.load("primary:ses_epoch_empty"))?.compactionEpoch).toBeUndefined()

    storage.set("acp/session/default/primary:ses_epoch_invalid", {
      ...record,
      keyID: "primary:ses_epoch_invalid",
      compactionEpoch: 123,
    })
    expect((await store.load("primary:ses_epoch_invalid"))?.compactionEpoch).toBeUndefined()
  })

  it("preserves checkpoints and pendingPruneSessionIDs across round-trips and drops invalid entries", async () => {
    const cpRecord: AcpSessionRecord = {
      ...record,
      keyID: "primary:ses_cp",
      fingerprintVersion: 2,
      checkpoints: [
        { agySessionID: "cp-1", fingerprints: ["fp-0", "fp-1"], fingerprintVersion: 2 },
        { agySessionID: "cp-2", fingerprints: ["fp-0"] },
      ],
      pendingPruneSessionIDs: ["old-1", "old-2"],
    }
    await store.save(cpRecord)
    expect(await store.load("primary:ses_cp")).toEqual(cpRecord)

    storage.set("acp/session/default/primary:ses_cp_mixed", {
      ...record,
      keyID: "primary:ses_cp_mixed",
      checkpoints: [
        null,
        { agySessionID: 42, fingerprints: [] },
        { agySessionID: "cp-ok", fingerprints: ["fp-0", 123], fingerprintVersion: 99 },
      ],
      pendingPruneSessionIDs: ["", 7, "prune-ok"],
    })
    const loaded = await store.load("primary:ses_cp_mixed")
    expect(loaded?.checkpoints).toEqual([{ agySessionID: "cp-ok", fingerprints: ["fp-0"] }])
    expect(loaded?.pendingPruneSessionIDs).toEqual(["prune-ok"])

    storage.set("acp/session/default/primary:ses_cp_empty", {
      ...record,
      keyID: "primary:ses_cp_empty",
      checkpoints: [],
      pendingPruneSessionIDs: [],
    })
    const emptyLoaded = await store.load("primary:ses_cp_empty")
    expect(emptyLoaded?.checkpoints).toBeUndefined()
    expect(emptyLoaded?.pendingPruneSessionIDs).toBeUndefined()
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

  describe("shared-aware session store", () => {
    function makeBackingStorage() {
      const map = new Map<string, unknown>()
      const opencodeStorage = {
        get: (key: string) => Promise.resolve(map.get(key)),
        set: (key: string, value: unknown) => {
          map.set(key, value)
          return Promise.resolve()
        },
        remove: (key: string) => {
          map.delete(key)
          return Promise.resolve()
        },
      }
      return { map, opencodeStorage }
    }

    it("exports SHARED_PRIMARY_NAMESPACE as 'shared'", () => {
      expect(SHARED_PRIMARY_NAMESPACE).toBe("shared")
    })

    it("saves primary keys under acp/session/shared/ and aux keys under acp/session/<profile>/", async () => {
      const { map, opencodeStorage } = makeBackingStorage()
      const alphaStore = createSharedAwareSessionStore({
        storage: opencodeStorage,
        profileNamespace: "alpha",
        sharedPrimary: true,
      })
      const betaStore = createSharedAwareSessionStore({
        storage: opencodeStorage,
        profileNamespace: "beta",
        sharedPrimary: true,
      })
      const auxRecord: AcpSessionRecord = {
        ...record,
        keyID: "aux:ses_abc:title",
        agySessionID: "agy-alpha-title",
      }

      await alphaStore.save(record)
      await alphaStore.save(auxRecord)

      expect(map.has("acp/session/shared/primary:ses_abc")).toBe(true)
      expect(map.has("acp/session/alpha/primary:ses_abc")).toBe(false)
      expect(map.has("acp/session/alpha/aux:ses_abc:title")).toBe(true)
      expect(map.has("acp/session/shared/aux:ses_abc:title")).toBe(false)

      expect(await betaStore.load("primary:ses_abc")).toEqual(record)
      expect(await betaStore.load("aux:ses_abc:title")).toBeUndefined()
      expect(await alphaStore.load("aux:ses_abc:title")).toEqual(auxRecord)
    })

    it("reads through and migrates a pre-existing profile-scoped primary key into shared", async () => {
      const { map, opencodeStorage } = makeBackingStorage()
      map.set("acp/session/alpha/primary:ses_abc", record)

      const alphaStore = createSharedAwareSessionStore({
        storage: opencodeStorage,
        profileNamespace: "alpha",
        sharedPrimary: true,
      })

      expect(await alphaStore.load("primary:ses_abc")).toEqual(record)
      expect(map.get("acp/session/shared/primary:ses_abc")).toEqual(record)
      expect(map.has("acp/session/alpha/primary:ses_abc")).toBe(false)
    })

    it("preserves the profile-scoped record when writing to shared fails during migration", async () => {
      const { map, opencodeStorage } = makeBackingStorage()
      map.set("acp/session/alpha/primary:ses_abc", record)
      const failingSetStorage = {
        ...opencodeStorage,
        set: () => Promise.reject(new Error("disk full")),
      }

      const alphaStore = createSharedAwareSessionStore({
        storage: failingSetStorage,
        profileNamespace: "alpha",
        sharedPrimary: true,
      })

      expect(await alphaStore.load("primary:ses_abc")).toEqual(record)
      expect(map.has("acp/session/shared/primary:ses_abc")).toBe(false)
      expect(map.get("acp/session/alpha/primary:ses_abc")).toEqual(record)
    })

    it("reads through and migrates a legacy unkeyed primary record into shared", async () => {
      const { map, opencodeStorage } = makeBackingStorage()
      const legacyRecord = {
        v: 1,
        agySessionID: "agy-legacy-shared",
        modelID: "gemini-2.5",
        fingerprints: ["fp-1"],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: "2026-12-16T00:00:00.000Z",
      }
      map.set("acp/session/alpha/ses_old", legacyRecord)

      const alphaStore = createSharedAwareSessionStore({
        storage: opencodeStorage,
        profileNamespace: "alpha",
        sharedPrimary: true,
      })

      const loaded = await alphaStore.load("primary:ses_old")
      expect(loaded).toEqual({
        ...legacyRecord,
        keyID: "primary:ses_old",
        openCodeSessionID: "ses_old",
      })
      expect(map.get("acp/session/shared/primary:ses_old")).toEqual(loaded)
      expect(map.has("acp/session/alpha/ses_old")).toBe(false)
    })

    it("removes shared primary key and best-effort cleans profile-scoped primary keys", async () => {
      const { map, opencodeStorage } = makeBackingStorage()
      map.set("acp/session/shared/primary:ses_abc", record)
      map.set("acp/session/alpha/primary:ses_abc", record)
      map.set("acp/session/alpha/ses_abc", record)
      map.set("acp/session/alpha/aux:ses_abc:title", { ...record, keyID: "aux:ses_abc:title" })

      const alphaStore = createSharedAwareSessionStore({
        storage: opencodeStorage,
        profileNamespace: "alpha",
        sharedPrimary: true,
      })

      await alphaStore.remove("primary:ses_abc")
      expect(map.has("acp/session/shared/primary:ses_abc")).toBe(false)
      expect(map.has("acp/session/alpha/primary:ses_abc")).toBe(false)
      expect(map.has("acp/session/alpha/ses_abc")).toBe(false)
      expect(map.has("acp/session/alpha/aux:ses_abc:title")).toBe(true)

      await alphaStore.remove("aux:ses_abc:title")
      expect(map.has("acp/session/alpha/aux:ses_abc:title")).toBe(false)
    })

    it("keeps all keys profile-scoped when sharedPrimary is false", async () => {
      const { map, opencodeStorage } = makeBackingStorage()
      const isolatedStore = createSharedAwareSessionStore({
        storage: opencodeStorage,
        profileNamespace: "alpha",
        sharedPrimary: false,
      })

      await isolatedStore.save(record)
      await isolatedStore.save({ ...record, keyID: "aux:ses_abc:title" })

      expect(map.has("acp/session/alpha/primary:ses_abc")).toBe(true)
      expect(map.has("acp/session/shared/primary:ses_abc")).toBe(false)
      expect(map.has("acp/session/alpha/aux:ses_abc:title")).toBe(true)
    })
  })
})
