// Purpose: Unit tests for src/plugin/profiles/email-hashes.ts covering SHA-256 normalization, CRUD operations, persistence, write serialization, malformed fallback, and plaintext-email rejection.
// Data & Logic Flow: vitest suites use an in-memory OpencodeStorage to verify hashAccountEmail normalization and AccountEmailHashStore operations under account/email-hashes.
// Key Components: hashAccountEmail, createAccountEmailHashStore, EMAIL_HASHES_KEY, EMAIL_HASHES_VERSION

import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"

import type { OpencodeStorage } from "../acp/host/opencode-session-store"
import {
  EMAIL_HASHES_KEY,
  EMAIL_HASHES_VERSION,
  createAccountEmailHashStore,
  hashAccountEmail,
} from "./email-hashes"

function inMemoryStorage(map: Map<string, unknown> = new Map<string, unknown>()): OpencodeStorage {
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => {
      map.set(key, value)
    },
    remove: async (key: string) => {
      map.delete(key)
    },
  }
}

describe("hashAccountEmail", () => {
  it("computes lowercase hex sha256 after trimming and lowercasing", () => {
    const expected = createHash("sha256").update("alice.smith@example.com", "utf8").digest("hex")
    expect(hashAccountEmail("alice.smith@example.com")).toBe(expected)
    expect(hashAccountEmail("  Alice.Smith@EXAMPLE.COM \n")).toBe(expected)
    expect(expected).toMatch(/^[0-9a-f]{64}$/)
  })

  it("produces distinct hashes for distinct addresses", () => {
    expect(hashAccountEmail("a@example.com")).not.toBe(hashAccountEmail("b@example.com"))
  })
})

describe("createAccountEmailHashStore", () => {
  it("exports expected storage key and version constants", () => {
    expect(EMAIL_HASHES_KEY).toBe("account/email-hashes")
    expect(EMAIL_HASHES_VERSION).toBe(1)
  })

  it("starts empty and supports set/get/findAccountByHash/remove/all across instances", async () => {
    const map = new Map<string, unknown>()
    const storage = inMemoryStorage(map)
    const storeA = createAccountEmailHashStore(storage)
    const aliceHash = hashAccountEmail("Alice@Example.com")
    const bobHash = hashAccountEmail("bob@example.com")

    expect(await storeA.get("acc-1")).toBeUndefined()
    expect(await storeA.findAccountByHash(aliceHash)).toBeUndefined()
    expect(await storeA.all()).toEqual({})

    await storeA.set("acc-1", aliceHash)
    await storeA.set("acc-2", bobHash)

    const storeB = createAccountEmailHashStore(storage)
    expect(await storeB.get("acc-1")).toBe(aliceHash)
    expect(await storeB.get("acc-2")).toBe(bobHash)
    expect(await storeB.findAccountByHash(aliceHash)).toBe("acc-1")
    expect(await storeB.findAccountByHash(bobHash)).toBe("acc-2")
    expect(await storeB.all()).toEqual({ "acc-1": aliceHash, "acc-2": bobHash })

    await storeB.remove("acc-1")
    expect(await storeB.get("acc-1")).toBeUndefined()
    expect(await storeB.findAccountByHash(aliceHash)).toBeUndefined()
    expect(await storeB.all()).toEqual({ "acc-2": bobHash })

    // Removing a missing account is a no-op.
    await storeB.remove("missing")
    expect(await storeB.all()).toEqual({ "acc-2": bobHash })
  })

  it("stores no plaintext email under account/email-hashes and rejects emails passed to set", async () => {
    const map = new Map<string, unknown>()
    const store = createAccountEmailHashStore(inMemoryStorage(map))
    const email = "secret.person@example.com"
    await store.set("acc-1", hashAccountEmail(email))

    const serialized = JSON.stringify(map.get(EMAIL_HASHES_KEY))
    expect(serialized).not.toContain(email)
    expect(serialized).not.toContain("secret.person")
    expect(serialized).not.toContain("@")

    await expect(store.set("acc-2", email)).rejects.toThrow(/plaintext email/i)
    expect(await store.get("acc-2")).toBeUndefined()
  })

  it("falls back to an empty map for malformed payloads and allows subsequent writes", async () => {
    const map = new Map<string, unknown>()
    const store = createAccountEmailHashStore(inMemoryStorage(map))

    map.set(EMAIL_HASHES_KEY, "bad")
    expect(await store.all()).toEqual({})

    map.set(EMAIL_HASHES_KEY, { v: 2, hashes: { "acc-1": "deadbeef" } })
    expect(await store.all()).toEqual({})

    map.set(EMAIL_HASHES_KEY, { v: 1, hashes: ["not-an-object"] })
    expect(await store.all()).toEqual({})

    map.set(EMAIL_HASHES_KEY, { v: 1, hashes: { "acc-1": 42, "acc-2": "" } })
    expect(await store.all()).toEqual({})

    const hash = hashAccountEmail("valid@example.com")
    await store.set("acc-1", hash)
    expect(await store.get("acc-1")).toBe(hash)
  })

  it("serializes concurrent set and remove operations without losing updates", async () => {
    const store = createAccountEmailHashStore(inMemoryStorage())
    const total = 40
    await Promise.all(
      Array.from({ length: total }, (_, i) => store.set(`acc-${i}`, hashAccountEmail(`user${i}@example.com`))),
    )
    expect(Object.keys(await store.all())).toHaveLength(total)

    await Promise.all(
      Array.from({ length: 15 }, (_, i) => store.remove(`acc-${i}`)),
    )
    const remaining = await store.all()
    expect(Object.keys(remaining)).toHaveLength(total - 15)
    for (let i = 0; i < 15; i++) {
      expect(remaining[`acc-${i}`]).toBeUndefined()
    }
    for (let i = 15; i < total; i++) {
      expect(remaining[`acc-${i}`]).toBe(hashAccountEmail(`user${i}@example.com`))
    }
  })

  it("returns a copy from all() so callers cannot mutate internal state", async () => {
    const map = new Map<string, unknown>()
    const store = createAccountEmailHashStore(inMemoryStorage(map))
    const hash = hashAccountEmail("alice@example.com")
    await store.set("acc-1", hash)
    const snapshot = await store.all()
    snapshot["acc-injected"] = "deadbeef"
    expect(await store.get("acc-injected")).toBeUndefined()
  })
})
