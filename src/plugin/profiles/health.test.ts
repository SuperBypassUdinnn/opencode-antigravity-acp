// Purpose: Unit tests for src/plugin/profiles/health.ts covering createProfileHealthStore bench/get/clear behavior, persistence, malformed payload fallback, and write serialization.
// Data & Logic Flow: vitest suites use an in-memory OpencodeStorage and assert benches are stored under account/health (with migration from profile/health), cleared on clearBench/removeBench, survive store recreation, and serialize concurrent writes.
// Key Components: createProfileHealthStore, ProfileHealthStore, BenchRecord, makeStorage, benchRecord

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { OpencodeStorage } from "../acp/host/opencode-session-store"
import { createSessionProfileStore } from "./store"
import type { ProfileRuntimeManager } from "./runtime-manager"
import {
  HEALTH_KEY,
  LEGACY_HEALTH_KEY,
  ProfileHealthService,
  createProfileHealthStore,
  type BenchRecord,
  type ProfileHealthStore,
} from "./health"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-health-test-"))
  roots.push(root)
  return root
}

function makeStorage(): {
  storage: OpencodeStorage
  raw: Map<string, unknown>
} {
  const raw = new Map<string, unknown>()
  const storage: OpencodeStorage = {
    get: (key: string) => Promise.resolve(raw.get(key)),
    set: (key: string, value: unknown) => {
      raw.set(key, value)
      return Promise.resolve()
    },
    remove: (key: string) => {
      raw.delete(key)
      return Promise.resolve()
    },
  }
  return { storage, raw }
}

const benchRecord = (overrides: Partial<BenchRecord> = {}): BenchRecord => ({
  kind: "tos_disabled",
  message: "account disabled",
  appealUrl: "https://antigravity.google.com/appeal",
  recordedAt: new Date().toISOString(),
  ...overrides,
})

describe("createProfileHealthStore", () => {
  it("returns undefined for a profile with no bench", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await expect(store.getBench("alpha")).resolves.toBeUndefined()
  })

  it("benches a profile and returns the record with a recordedAt stamp", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    const record = await store.bench("alpha", { kind: "license_required", message: "license required" })
    expect(record.kind).toBe("license_required")
    expect(record.message).toBe("license required")
    expect(record.appealUrl).toBeUndefined()
    expect(typeof record.recordedAt).toBe("string")
    expect(new Date(record.recordedAt).toISOString()).toBe(record.recordedAt)
  })

  it("preserves an explicitly supplied recordedAt", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    const recordedAt = "2026-12-20T10:00:00.000Z"
    const record = await store.bench("alpha", { kind: "tos_disabled", message: "tos", recordedAt })
    expect(record.recordedAt).toBe(recordedAt)
  })

  it("gets the benched record after benching", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("alpha", benchRecord({ kind: "verification_required", message: "verify" }))
    const got = await store.getBench("alpha")
    expect(got).toMatchObject({
      kind: "verification_required",
      message: "verify",
      appealUrl: "https://antigravity.google.com/appeal",
    })
  })

  it("clears a bench so a subsequent getBench returns undefined", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("alpha", benchRecord())
    await store.clearBench("alpha")
    await expect(store.getBench("alpha")).resolves.toBeUndefined()
  })

  it("benches are independent per profile", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("alpha", benchRecord({ kind: "tos_disabled", message: "alpha tos" }))
    await store.bench("beta", benchRecord({ kind: "license_required", message: "beta license" }))
    expect((await store.getBench("alpha"))?.kind).toBe("tos_disabled")
    expect((await store.getBench("beta"))?.kind).toBe("license_required")
    expect((await store.getBench("default"))).toBeUndefined()
  })

  it("persists benches across store instances", async () => {
    const { storage } = makeStorage()
    await createProfileHealthStore(storage).bench("alpha", benchRecord({ kind: "license_required", message: "license" }))
    const second = createProfileHealthStore(storage)
    const got = await second.getBench("alpha")
    expect(got).toMatchObject({ kind: "license_required", message: "license" })
  })

  it("re-benching overwrites the previous record", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("alpha", benchRecord({ kind: "tos_disabled", message: "first" }))
    await store.bench("alpha", benchRecord({ kind: "verification_required", message: "second" }))
    const got = await store.getBench("alpha")
    expect(got?.kind).toBe("verification_required")
    expect(got?.message).toBe("second")
  })

  it("stores no raw identity or user prompt, only the bench record", async () => {
    const { storage, raw } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("alpha", benchRecord({ message: "tos disabled" }))
    const stored = raw.get(HEALTH_KEY)
    const json = JSON.stringify(stored)
    expect(json).not.toContain("prompt")
    expect(json).not.toContain("identity")
    expect(json).toContain("tos disabled")
  })

  it("falls back to an empty store for a malformed payload", async () => {
    const { storage, raw } = makeStorage()
    raw.set(HEALTH_KEY, "not-json")
    const store = createProfileHealthStore(storage)
    await expect(store.getBench("alpha")).resolves.toBeUndefined()
    await expect(store.bench("alpha", benchRecord())).resolves.toMatchObject({ kind: "tos_disabled" })
  })

  it("serializes concurrent bench writes without clobbering", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await Promise.all([
      store.bench("alpha", benchRecord({ message: "one" })),
      store.bench("alpha", benchRecord({ message: "two" })),
    ])
    const got = await store.getBench("alpha")
    expect(got?.message).toMatch(/^(one|two)$/)
  })
})

describe("renameBench", () => {
  it("moves a bench record from fromID to toID and deletes the old key", async () => {
    const { storage, raw } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("pro-old", benchRecord({ message: "old bench" }))
    await store.bench("pro-other", benchRecord({ message: "other bench" }))

    const migrated = await store.renameBench("pro-old", "pro-new")

    expect(migrated).toBe(true)
    expect((await store.getBench("pro-new"))?.message).toBe("old bench")
    expect((await store.getBench("pro-old"))).toBeUndefined()
    expect((await store.getBench("pro-other"))?.message).toBe("other bench")
    const stored = JSON.stringify(raw.get(HEALTH_KEY))
    expect(stored).toContain("pro-new")
    expect(stored).not.toContain("pro-old")
  })

  it("migrates the legacy default alias via extraFromAliases", async () => {
    const { storage, raw } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("default", benchRecord({ message: "legacy default bench" }))

    const migrated = await store.renameBench("system", "local-main", ["default"])

    expect(migrated).toBe(true)
    expect((await store.getBench("local-main"))?.message).toBe("legacy default bench")
    expect((await store.getBench("default"))).toBeUndefined()
    expect((await store.getBench("system"))).toBeUndefined()
  })

  it("prefers fromID when both fromID and an alias have benches and removes the stale alias", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("system", benchRecord({ message: "system bench" }))
    await store.bench("default", benchRecord({ message: "legacy bench" }))

    const migrated = await store.renameBench("system", "local-main", ["default"])

    expect(migrated).toBe(true)
    expect((await store.getBench("local-main"))?.message).toBe("system bench")
    expect((await store.getBench("system"))).toBeUndefined()
    expect((await store.getBench("default"))).toBeUndefined()
  })

  it("returns false when neither fromID nor any alias has a bench", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("pro-other", benchRecord({ message: "other bench" }))

    const migrated = await store.renameBench("pro-old", "pro-new", ["default"])

    expect(migrated).toBe(false)
    expect((await store.getBench("pro-new"))).toBeUndefined()
    expect((await store.getBench("pro-old"))).toBeUndefined()
    expect((await store.getBench("pro-other"))?.message).toBe("other bench")
  })

  it("is a clean no-op when fromID equals toID with no alias match", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("pro-old", benchRecord({ message: "bench" }))

    const migrated = await store.renameBench("pro-old", "pro-old")

    expect(migrated).toBe(false)
    expect((await store.getBench("pro-old"))?.message).toBe("bench")
  })

  it("migrates an alias bench even when fromID equals toID", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("default", benchRecord({ message: "legacy bench" }))

    const migrated = await store.renameBench("system", "system", ["default"])

    expect(migrated).toBe(true)
    expect((await store.getBench("system"))?.message).toBe("legacy bench")
    expect((await store.getBench("default"))).toBeUndefined()
  })

  it("keeps fromID and removes stale alias when fromID equals toID and both exist", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("system", benchRecord({ message: "system bench" }))
    await store.bench("default", benchRecord({ message: "legacy bench" }))

    const migrated = await store.renameBench("system", "system", ["default"])

    expect(migrated).toBe(true)
    expect((await store.getBench("system"))?.message).toBe("system bench")
    expect((await store.getBench("default"))).toBeUndefined()
  })

  it("persists renamed benches across store instances", async () => {
    const { storage } = makeStorage()
    await createProfileHealthStore(storage).bench("pro-old", benchRecord({ message: "bench" }))
    const second = createProfileHealthStore(storage)
    const migrated = await second.renameBench("pro-old", "pro-new")

    expect(migrated).toBe(true)
    expect((await second.getBench("pro-new"))?.message).toBe("bench")
    expect((await second.getBench("pro-old"))).toBeUndefined()
  })
})

describe("ProfileHealthService.retryAfterReview", () => {
  it("clears shared primary records for sessions still bound to the benched profile and preserves rebound sessions", async () => {
    const { storage, raw } = makeStorage()
    const store = createProfileHealthStore(storage)
    const sessionBindings = createSessionProfileStore(storage)
    await store.bench("alpha", benchRecord({ message: "alpha benched" }))
    await sessionBindings.set("ses_still_alpha", "alpha")
    await sessionBindings.set("ses_moved_to_beta", "beta")

    const makeRecord = (keyID: string, sessionID: string) => ({
      v: 1,
      keyID,
      openCodeSessionID: sessionID,
      agySessionID: `agy-${keyID}`,
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    raw.set("acp/session/shared/primary:ses_still_alpha", makeRecord("primary:ses_still_alpha", "ses_still_alpha"))
    raw.set("acp/session/alpha/aux:ses_still_alpha:title", makeRecord("aux:ses_still_alpha:title", "ses_still_alpha"))
    raw.set("acp/session/shared/primary:ses_moved_to_beta", makeRecord("primary:ses_moved_to_beta", "ses_moved_to_beta"))
    raw.set("acp/session/beta/aux:ses_moved_to_beta:title", makeRecord("aux:ses_moved_to_beta:title", "ses_moved_to_beta"))

    const manager = {
      clearProfile: vi.fn(async (profileID: string) => {
        await sessionBindings.removeProfileBindings(profileID)
      }),
      usesSharedConversations: vi.fn(() => true),
    } as unknown as ProfileRuntimeManager

    const service = new ProfileHealthService({
      store,
      manager,
      sessionBindings,
      storage,
      builtinName: "system",
    })

    await service.retryAfterReview("alpha")

    expect(await store.getBench("alpha")).toBeUndefined()
    expect(raw.has("acp/session/shared/primary:ses_still_alpha")).toBe(false)
    expect(raw.has("acp/session/alpha/aux:ses_still_alpha:title")).toBe(false)
    expect(raw.has("acp/session/shared/primary:ses_moved_to_beta")).toBe(true)
    expect(raw.has("acp/session/beta/aux:ses_moved_to_beta:title")).toBe(true)
    expect(await sessionBindings.get("ses_still_alpha")).toBeUndefined()
    expect(await sessionBindings.get("ses_moved_to_beta")).toBe("beta")
  })

  it("preserves shared primary record if a session is rebound concurrently before cleanup", async () => {
    const { storage, raw } = makeStorage()
    const store = createProfileHealthStore(storage)
    const sessionBindings = createSessionProfileStore(storage)
    await store.bench("alpha", benchRecord({ message: "alpha benched" }))
    await sessionBindings.set("ses_race", "alpha")

    raw.set("acp/session/shared/primary:ses_race", {
      v: 1,
      keyID: "primary:ses_race",
      openCodeSessionID: "ses_race",
      agySessionID: "agy-race",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    raw.set("acp/session/alpha/aux:ses_race:title", {
      v: 1,
      keyID: "aux:ses_race:title",
      openCodeSessionID: "ses_race",
      agySessionID: "agy-race-title",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })

    const manager = {
      clearProfile: vi.fn(async () => {
        // Simulate a concurrent switch moving ses_race to beta before retry deletes records.
        await sessionBindings.set("ses_race", "beta")
      }),
      usesSharedConversations: vi.fn(() => true),
    } as unknown as ProfileRuntimeManager

    const service = new ProfileHealthService({
      store,
      manager,
      sessionBindings,
      storage,
      builtinName: "system",
    })

    await service.retryAfterReview("alpha")

    expect(raw.has("acp/session/shared/primary:ses_race")).toBe(true)
    expect(raw.has("acp/session/alpha/aux:ses_race:title")).toBe(false)
    expect(await sessionBindings.get("ses_race")).toBe("beta")
  })
})

describe("ProfileHealthService legacy default aliasing (builtinName: system)", () => {
  function makeService(builtinName: string | (() => string) = "system"): {
    service: ProfileHealthService
    store: ReturnType<typeof createProfileHealthStore>
    raw: Map<string, unknown>
    manager: ProfileRuntimeManager
    clearProfileSpy: ReturnType<typeof vi.fn>
    sessionBindings: ReturnType<typeof createSessionProfileStore>
  } {
    const raw = new Map<string, unknown>()
    const storage: OpencodeStorage = {
      get: (key: string) => Promise.resolve(raw.get(key)),
      set: (key: string, value: unknown) => { raw.set(key, value); return Promise.resolve() },
      remove: (key: string) => { raw.delete(key); return Promise.resolve() },
    }
    const store = createProfileHealthStore(storage)
    const sessionBindings = createSessionProfileStore(storage)
    const clearProfileSpy = vi.fn(async (profileID: string) => {
      await sessionBindings.removeProfileBindings(profileID)
    })
    const manager = {
      clearProfile: clearProfileSpy,
      usesSharedConversations: vi.fn(() => true),
    } as unknown as ProfileRuntimeManager
    const service = new ProfileHealthService({
      store,
      manager,
      sessionBindings,
      storage,
      builtinName,
    })
    return { service, store, raw, manager, clearProfileSpy, sessionBindings }
  }

  it("get('default') finds a bench stored under the built-in system profile", async () => {
    const { service, store } = makeService()
    await store.bench("system", benchRecord({ message: "system bench" }))
    await expect(service.get("default")).resolves.toMatchObject({ message: "system bench" })
  })

  it("get('system') finds a bench stored under the legacy default alias", async () => {
    const { service, store } = makeService()
    await store.bench("default", benchRecord({ message: "legacy default bench" }))
    await expect(service.get("system")).resolves.toMatchObject({ message: "legacy default bench" })
    await expect(service.get("default")).resolves.toMatchObject({ message: "legacy default bench" })
  })

  it("retryAfterReview('default') clears both default and system benches and sessions bound to either", async () => {
    const { service, store, sessionBindings, raw } = makeService()
    await store.bench("system", benchRecord({ message: "system bench" }))
    await store.bench("default", benchRecord({ message: "legacy bench" }))
    await sessionBindings.set("ses_builtin", "system")
    await sessionBindings.set("ses_legacy", "default")

    const primary = {
      v: 1, keyID: "primary:ses_x", openCodeSessionID: "ses_x",
      agySessionID: "agy-x", modelID: "gemini-4-neon-high", fingerprints: [],
      mcpServers: [], mcpSignature: "", updatedAt: new Date().toISOString(),
    }
    raw.set("acp/session/shared/primary:ses_builtin", { ...primary, keyID: "primary:ses_builtin", openCodeSessionID: "ses_builtin" })
    raw.set("acp/session/shared/primary:ses_legacy", { ...primary, keyID: "primary:ses_legacy", openCodeSessionID: "ses_legacy" })

    await service.retryAfterReview("default")

    expect(await store.getBench("system")).toBeUndefined()
    expect(await store.getBench("default")).toBeUndefined()
    expect(await sessionBindings.get("ses_builtin")).toBeUndefined()
    expect(await sessionBindings.get("ses_legacy")).toBeUndefined()
  })

  it("retryAfterReview('system') clears both system and default benches and sessions bound to either", async () => {
    const { service, store, sessionBindings, raw } = makeService()
    await store.bench("system", benchRecord({ message: "system bench" }))
    await store.bench("default", benchRecord({ message: "legacy bench" }))
    await sessionBindings.set("ses_builtin", "system")
    await sessionBindings.set("ses_legacy", "default")

    const primary = {
      v: 1, keyID: "primary:ses_x", openCodeSessionID: "ses_x",
      agySessionID: "agy-x", modelID: "gemini-4-neon-high", fingerprints: [],
      mcpServers: [], mcpSignature: "", updatedAt: new Date().toISOString(),
    }
    raw.set("acp/session/shared/primary:ses_builtin", { ...primary, keyID: "primary:ses_builtin", openCodeSessionID: "ses_builtin" })
    raw.set("acp/session/shared/primary:ses_legacy", { ...primary, keyID: "primary:ses_legacy", openCodeSessionID: "ses_legacy" })

    await service.retryAfterReview("system")

    expect(await store.getBench("system")).toBeUndefined()
    expect(await store.getBench("default")).toBeUndefined()
    expect(await sessionBindings.get("ses_builtin")).toBeUndefined()
    expect(await sessionBindings.get("ses_legacy")).toBeUndefined()
  })

  it("tracks live built-in rename via dynamic builtinName resolver", async () => {
    let currentBuiltin = "system"
    const { service, store, clearProfileSpy, sessionBindings } = makeService(() => currentBuiltin)

    // Rename built-in from "system" to "work-local" after construction.
    currentBuiltin = "work-local"
    await store.bench("work-local", benchRecord({ message: "renamed builtin bench" }))
    await sessionBindings.set("ses_renamed", "work-local")

    await expect(service.get("default")).resolves.toMatchObject({ message: "renamed builtin bench" })
    await expect(service.get("system")).resolves.toBeUndefined()

    await service.retryAfterReview("default")

    expect(await store.getBench("work-local")).toBeUndefined()
    expect(clearProfileSpy).toHaveBeenCalledWith("work-local")
    expect(clearProfileSpy).toHaveBeenCalledWith("default")
    expect(clearProfileSpy).not.toHaveBeenCalledWith("system")
    expect(await sessionBindings.get("ses_renamed")).toBeUndefined()
  })

  it("keeps named profiles isolated from built-in and legacy default benches", async () => {
    const { service, store, clearProfileSpy, sessionBindings } = makeService("system")
    await store.bench("default", benchRecord({ message: "legacy default bench" }))
    await store.bench("system", benchRecord({ message: "system bench" }))
    await sessionBindings.set("ses_default", "default")
    await sessionBindings.set("ses_system", "system")

    await expect(service.get("work")).resolves.toBeUndefined()

    await service.retryAfterReview("work")

    expect(await store.getBench("default")).toMatchObject({ message: "legacy default bench" })
    expect(await store.getBench("system")).toMatchObject({ message: "system bench" })
    expect(clearProfileSpy).toHaveBeenCalledTimes(1)
    expect(clearProfileSpy).toHaveBeenCalledWith("work")
    expect(await sessionBindings.get("ses_default")).toBe("default")
    expect(await sessionBindings.get("ses_system")).toBe("system")
  })
})

describe("removeBench and legacy storage migration", () => {
  it("removeBench clears a bench record like clearBench", async () => {
    const { storage } = makeStorage()
    const store = createProfileHealthStore(storage)
    await store.bench("alpha", benchRecord({ kind: "license_required", message: "license" }))
    await store.removeBench("alpha")
    await expect(store.getBench("alpha")).resolves.toBeUndefined()
  })

  it("copies profile/health to account/health before deleting legacy key", async () => {
    const raw = new Map<string, unknown>()
    const ops: string[] = []
    const record: BenchRecord = {
      kind: "verification_required",
      message: "verify account",
      appealUrl: "https://example.com/appeal",
      recordedAt: "2026-12-20T10:00:00.000Z",
    }
    raw.set(LEGACY_HEALTH_KEY, { v: 1, benches: { alpha: record } })
    raw.set("acp/session/shared/primary:ses-1", { v: 1, agySessionID: "agy-1" })

    const storage: OpencodeStorage = {
      get: async (key: string) => {
        ops.push(`get:${key}`)
        return raw.get(key)
      },
      set: async (key: string, value: unknown) => {
        ops.push(`set:${key}`)
        raw.set(key, value)
      },
      remove: async (key: string) => {
        ops.push(`remove:${key}`)
        raw.delete(key)
      },
    }

    const store = createProfileHealthStore(storage)
    const got = await store.getBench("alpha")
    expect(got).toEqual(record)
    expect(raw.get(HEALTH_KEY)).toEqual({ v: 1, benches: { alpha: record } })
    expect(raw.has(LEGACY_HEALTH_KEY)).toBe(false)
    expect(raw.get("acp/session/shared/primary:ses-1")).toEqual({ v: 1, agySessionID: "agy-1" })

    const setIdx = ops.indexOf(`set:${HEALTH_KEY}`)
    const removeIdx = ops.indexOf(`remove:${LEGACY_HEALTH_KEY}`)
    expect(setIdx).toBeGreaterThan(-1)
    expect(removeIdx).toBeGreaterThan(setIdx)
  })

  it("keeps legacy profile/health untouched if writing account/health throws and retries next read", async () => {
    const raw = new Map<string, unknown>()
    const record = benchRecord({ kind: "tos_disabled", message: "tos", recordedAt: "2026-12-20T00:00:00.000Z" })
    const legacyPayload = { v: 1, benches: { alpha: record } }
    raw.set(LEGACY_HEALTH_KEY, legacyPayload)
    let failWrite = true
    const removeCalls: string[] = []

    const storage: OpencodeStorage = {
      get: async (key: string) => raw.get(key),
      set: async (key: string, value: unknown) => {
        if (failWrite) {
          throw new Error("write failed")
        }
        raw.set(key, value)
      },
      remove: async (key: string) => {
        removeCalls.push(key)
        raw.delete(key)
      },
    }

    const store = createProfileHealthStore(storage)
    expect(await store.getBench("alpha")).toEqual(record)
    expect(raw.has(HEALTH_KEY)).toBe(false)
    expect(raw.get(LEGACY_HEALTH_KEY)).toEqual(legacyPayload)
    expect(removeCalls).toEqual([])

    failWrite = false
    expect(await store.getBench("alpha")).toEqual(record)
    expect(raw.get(HEALTH_KEY)).toEqual(legacyPayload)
    expect(raw.has(LEGACY_HEALTH_KEY)).toBe(false)
    expect(removeCalls).toEqual([LEGACY_HEALTH_KEY])
  })

  it("prefers account/health when both keys exist", async () => {
    const { storage, raw } = makeStorage()
    const newRecord = benchRecord({ message: "new bench" })
    const oldRecord = benchRecord({ message: "old bench" })
    raw.set(HEALTH_KEY, { v: 1, benches: { alpha: newRecord } })
    raw.set(LEGACY_HEALTH_KEY, { v: 1, benches: { alpha: oldRecord } })

    const store = createProfileHealthStore(storage)
    expect((await store.getBench("alpha"))?.message).toBe("new bench")
    expect(raw.get(LEGACY_HEALTH_KEY)).toEqual({ v: 1, benches: { alpha: oldRecord } })
  })

  it("ignores malformed or empty legacy payloads without writing or deleting", async () => {
    const raw = new Map<string, unknown>()
    const sets: string[] = []
    const removes: string[] = []
    const storage: OpencodeStorage = {
      get: async (key: string) => raw.get(key),
      set: async (key: string, value: unknown) => {
        sets.push(key)
        raw.set(key, value)
      },
      remove: async (key: string) => {
        removes.push(key)
        raw.delete(key)
      },
    }
    const store = createProfileHealthStore(storage)

    raw.set(LEGACY_HEALTH_KEY, "corrupt")
    expect(await store.getBench("alpha")).toBeUndefined()
    expect(sets).toEqual([])
    expect(removes).toEqual([])

    raw.set(LEGACY_HEALTH_KEY, { v: 1, benches: {} })
    expect(await store.getBench("alpha")).toBeUndefined()
    expect(sets).toEqual([])
    expect(removes).toEqual([])
  })

  it("completes migration copy when storage omits remove", async () => {
    const raw = new Map<string, unknown>()
    const record = benchRecord({ message: "copied bench" })
    raw.set(LEGACY_HEALTH_KEY, { v: 1, benches: { alpha: record } })
    const storage = {
      get: async (key: string) => raw.get(key),
      set: async (key: string, value: unknown) => {
        raw.set(key, value)
      },
    } as unknown as OpencodeStorage

    const store = createProfileHealthStore(storage)
    expect(await store.getBench("alpha")).toEqual(record)
    expect(raw.get(HEALTH_KEY)).toEqual({ v: 1, benches: { alpha: record } })
  })

  it("serializes first-read legacy migration against concurrent bench without dropping new writes", async () => {
    const raw = new Map<string, unknown>()
    const legacyRecord = benchRecord({ kind: "tos_disabled", message: "legacy bench", recordedAt: "2026-12-20T00:00:00.000Z" })
    const newRecord = benchRecord({ kind: "license_required", message: "new bench", recordedAt: "2026-12-21T00:00:00.000Z" })
    raw.set(LEGACY_HEALTH_KEY, { v: 1, benches: { legacy: legacyRecord } })

    let pauseFirstLegacyRead = true
    let releaseLegacyRead: (() => void) | undefined
    const firstLegacyReadPaused = new Promise<void>((resolve) => {
      releaseLegacyRead = resolve
    })
    let legacyReadStartedResolve: (() => void) | undefined
    const legacyReadStarted = new Promise<void>((resolve) => {
      legacyReadStartedResolve = resolve
    })

    const storage: OpencodeStorage = {
      get: async (key: string) => {
        const value = raw.get(key)
        if (key === LEGACY_HEALTH_KEY && pauseFirstLegacyRead) {
          pauseFirstLegacyRead = false
          legacyReadStartedResolve?.()
          await firstLegacyReadPaused
        }
        return value
      },
      set: async (key: string, value: unknown) => {
        raw.set(key, value)
      },
      remove: async (key: string) => {
        raw.delete(key)
      },
    }

    const store = createProfileHealthStore(storage)
    const getPromise = store.getBench("legacy")
    await legacyReadStarted

    await store.bench("fresh", newRecord)
    releaseLegacyRead?.()

    expect(await getPromise).toEqual(legacyRecord)
    expect(await store.getBench("legacy")).toEqual(legacyRecord)
    expect(await store.getBench("fresh")).toEqual(newRecord)
    expect(raw.has(LEGACY_HEALTH_KEY)).toBe(false)
  })
})
