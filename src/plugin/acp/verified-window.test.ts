// Purpose: Tests createVerifiedWindowStore: per-model verified context windows persisted under namespaced storage keys.
// Data & Logic Flow: write stores used and size under acp/verified-window/<namespace>/<modelId>; read returns it or undefined for missing or garbage values; models and namespaces are isolated.
// Key Components: createVerifiedWindowStore, VerifiedWindowStore, VerifiedWindow, namespace isolation.

import { describe, expect, it } from "vitest"
import type { OpencodeStorage } from "./host/opencode-session-store"
import { createVerifiedWindowStore, type VerifiedWindow, type VerifiedWindowStore } from "./verified-window"

function memoryStorage(): OpencodeStorage {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string): Promise<unknown> => store.get(key),
    set: async (key: string, value: unknown): Promise<void> => { store.set(key, value) },
    remove: async (key: string): Promise<void> => { store.delete(key) },
  }
}

describe("createVerifiedWindowStore", () => {
  it("round-trips a verified window under its per-model key", async () => {
    const storage = memoryStorage()
    const store: VerifiedWindowStore = createVerifiedWindowStore(storage, "profile-1")
    const modelId = "gemini-4-neon-high"
    await store.write(modelId, { used: 400_000, size: 1_048_576 })
    const read = await store.read(modelId)
    expect(read).toEqual({ used: 400_000, size: 1_048_576 })
  })

  it("reads undefined for a model with no verified window", async () => {
    const storage = memoryStorage()
    const store: VerifiedWindowStore = createVerifiedWindowStore(storage, "profile-1")
    expect(await store.read("gemini-4-neon-high")).toBeUndefined()
  })

  it("isolates per-model keys: one model's write does not clobber another", async () => {
    const storage = memoryStorage()
    const store: VerifiedWindowStore = createVerifiedWindowStore(storage, "profile-1")
    await store.write("gemini-4-neon-high", { used: 400_000, size: 1_048_576 })
    await store.write("claude-opus-5-5", { used: 150_000, size: 200_000 })
    expect(await store.read("gemini-4-neon-high")).toEqual({ used: 400_000, size: 1_048_576 })
    expect(await store.read("claude-opus-5-5")).toEqual({ used: 150_000, size: 200_000 })
  })

  it("isolates profiles: the same model id in different namespaces is independent", async () => {
    const storage = memoryStorage()
    const storeA: VerifiedWindowStore = createVerifiedWindowStore(storage, "profile-a")
    const storeB: VerifiedWindowStore = createVerifiedWindowStore(storage, "profile-b")
    await storeA.write("gemini-4-neon-high", { used: 400_000, size: 1_048_576 })
    await storeB.write("gemini-4-neon-high", { used: 100_000, size: 1_048_576 })
    expect(await storeA.read("gemini-4-neon-high")).toEqual({ used: 400_000, size: 1_048_576 })
    expect(await storeB.read("gemini-4-neon-high")).toEqual({ used: 100_000, size: 1_048_576 })
  })

  it("ignores garbage stored under a model key", async () => {
    const storage = memoryStorage()
    const store: VerifiedWindowStore = createVerifiedWindowStore(storage, "profile-1")
    await storage.set(`acp/verified-window/profile-1/gemini-4-neon-high`, "not-a-window")
    expect(await store.read("gemini-4-neon-high")).toBeUndefined()
  })
})
