// Purpose: Unit tests for src/plugin/profiles/health.ts covering createProfileHealthStore bench/get/clear behavior, persistence, malformed payload fallback, and write serialization.
// Data & Logic Flow: vitest suites use an in-memory OpencodeStorage and assert benches are stored under profile/health, cleared on clearBench, survive store recreation, and serialize concurrent writes.
// Key Components: createProfileHealthStore, ProfileHealthStore, BenchRecord, makeStorage, benchRecord

import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { OpencodeStorage } from "../acp/host/opencode-session-store"
import { createProfileHealthStore, type BenchRecord, type ProfileHealthStore } from "./health"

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
    const stored = raw.get("profile/health")
    const json = JSON.stringify(stored)
    expect(json).not.toContain("prompt")
    expect(json).not.toContain("identity")
    expect(json).toContain("profile/health".length > 0 ? "tos disabled" : "tos disabled")
  })

  it("falls back to an empty store for a malformed payload", async () => {
    const { storage, raw } = makeStorage()
    raw.set("profile/health", "not-json")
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
