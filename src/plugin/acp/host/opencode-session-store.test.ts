import { describe, expect, it } from "vitest"
import type { AcpSessionRecord } from "../ports"
import { createOpencodeSessionStore } from "./opencode-session-store"

const record: AcpSessionRecord = {
  v: 1,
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

  it("round-trips a record", async () => {
    await store.save(record)
    expect(await store.load("ses_abc")).toEqual(record)
  })

  it("returns undefined for an unknown session", async () => {
    expect(await store.load("ses_missing")).toBeUndefined()
  })

  it("removes a record", async () => {
    await store.save(record)
    await store.remove("ses_abc")
    expect(await store.load("ses_abc")).toBeUndefined()
  })

  it("ignores a record with an unknown version", async () => {
    await store.save({ ...record, v: 99 } as unknown as AcpSessionRecord)
    expect(await store.load("ses_abc")).toBeUndefined()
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
})
