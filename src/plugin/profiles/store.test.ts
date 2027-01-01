// Purpose: Unit tests for src/plugin/profiles/store.ts covering createSessionProfileStore get/set/remove/bindings/removeProfileBindings, persistence, malformed fallback, and write serialization.
// Data & Logic Flow: vitest suites use in-memory OpencodeStorage and assert bindings persist across instances, serialize concurrent writes/removes, fall back to empty on malformed values, and clear per-profile bindings.
// Key Components: createSessionProfileStore, SessionProfileStore, inMemoryStorage, rawBindings

import { afterEach, describe, expect, it } from "vitest";

import type { OpencodeStorage } from "../acp/host/opencode-session-store";
import {
  BINDINGS_KEY,
  LEGACY_BINDINGS_KEY,
  createSessionProfileStore,
  type SessionProfileStore,
} from "./store";

function inMemoryStorage(map: Map<string, unknown> = new Map<string, unknown>()): OpencodeStorage {
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => {
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
}

function rawBindings(map: Map<string, unknown>): Record<string, string> {
  const raw = map.get(BINDINGS_KEY);
  const record = raw as { bindings?: unknown } | undefined;
  const bindings = record && typeof record === "object" ? record.bindings : undefined;
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) return {};
  return bindings as Record<string, string>;
}

describe("createSessionProfileStore", () => {
  it("starts with an empty binding map", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    expect(await store.get("session-1")).toBeUndefined();
    expect(await store.bindings()).toEqual({});
  });

  it("persists bindings across store instances sharing one storage", async () => {
    const map = new Map<string, unknown>();
    const storage = inMemoryStorage(map);
    const storeA = createSessionProfileStore(storage);
    await storeA.set("session-1", "profile-alpha");
    await storeA.set("session-2", "profile-beta");

    const storeB = createSessionProfileStore(storage);
    expect(await storeB.get("session-1")).toBe("profile-alpha");
    expect(await storeB.get("session-2")).toBe("profile-beta");
    expect(await storeB.bindings()).toEqual({
      "session-1": "profile-alpha",
      "session-2": "profile-beta",
    });
    expect(rawBindings(map)).toEqual({
      "session-1": "profile-alpha",
      "session-2": "profile-beta",
    });
  });

  it("overwrites an existing binding for a session", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "profile-alpha");
    await store.set("session-1", "profile-beta");
    expect(await store.get("session-1")).toBe("profile-beta");
    expect(await store.bindings()).toEqual({ "session-1": "profile-beta" });
  });

  it("removes a single binding", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "profile-alpha");
    await store.set("session-2", "profile-beta");
    await store.remove("session-1");
    expect(await store.get("session-1")).toBeUndefined();
    expect(await store.get("session-2")).toBe("profile-beta");
    expect(await store.bindings()).toEqual({ "session-2": "profile-beta" });
    expect(await store.bindings()).not.toHaveProperty("session-1");
  });

  it("removing a missing binding is a no-op", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.remove("session-1");
    expect(await store.bindings()).toEqual({});
  });

  it("removes all bindings for one profile and returns their session ids", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "profile-alpha");
    await store.set("session-2", "profile-alpha");
    await store.set("session-3", "profile-beta");

    const cleared = await store.removeProfileBindings("profile-alpha");
    expect(cleared).toEqual(["session-1", "session-2"]);
    expect(await store.get("session-1")).toBeUndefined();
    expect(await store.get("session-2")).toBeUndefined();
    expect(await store.get("session-3")).toBe("profile-beta");
    expect(await store.bindings()).toEqual({ "session-3": "profile-beta" });
  });

  it("removeProfileBindings for an unknown profile returns an empty list", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "profile-alpha");
    const cleared = await store.removeProfileBindings("profile-nope");
    expect(cleared).toEqual([]);
    expect(await store.get("session-1")).toBe("profile-alpha");
  });

  it("falls back to an empty map for a malformed stored value", async () => {
    const map = new Map<string, unknown>();
    const storage = inMemoryStorage(map);
    const store = createSessionProfileStore(storage);

    map.set(BINDINGS_KEY, "not-json-at-all");
    expect(await store.bindings()).toEqual({});
    expect(await store.get("session-1")).toBeUndefined();

    map.set(BINDINGS_KEY, { v: 2, bindings: { "session-1": "profile-alpha" } });
    expect(await store.bindings()).toEqual({});
    expect(await store.get("session-1")).toBeUndefined();

    map.set(BINDINGS_KEY, { v: 1, bindings: ["not", "an", "object"] });
    expect(await store.bindings()).toEqual({});

    map.set(BINDINGS_KEY, { v: 1, bindings: { "session-1": 42 } });
    expect(await store.bindings()).toEqual({});

    // Writes still work after a malformed value was read.
    await store.set("session-1", "profile-alpha");
    expect(await store.get("session-1")).toBe("profile-alpha");
    expect(await store.bindings()).toEqual({ "session-1": "profile-alpha" });
  });

  it("serializes concurrent writes without losing updates", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    const total = 50;
    await Promise.all(
      Array.from({ length: total }, (_, i) => store.set(`session-${i}`, `profile-${i}`)),
    );
    const bindings = await store.bindings();
    expect(Object.keys(bindings)).toHaveLength(total);
    for (let i = 0; i < total; i++) {
      expect(bindings[`session-${i}`]).toBe(`profile-${i}`);
    }
  });

  it("serializes concurrent removes against concurrent sets", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    for (let i = 0; i < 40; i++) {
      await store.set(`session-${i}`, `profile-${i % 5}`);
    }
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.remove(`session-${i}`)),
    );
    const bindings = await store.bindings();
    expect(Object.keys(bindings)).toHaveLength(20);
    for (let i = 20; i < 40; i++) {
      expect(bindings[`session-${i}`]).toBe(`profile-${i % 5}`);
    }
    for (let i = 0; i < 20; i++) {
      expect(bindings[`session-${i}`]).toBeUndefined();
    }
  });

  it("keeps one of the concurrent values written to the same key", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    const values = Array.from({ length: 20 }, (_, i) => `profile-${i}`);
    await Promise.all(values.map((profile) => store.set("shared-session", profile)));
    const bindings = await store.bindings();
    expect(values).toContain(bindings["shared-session"]);
  });
});

describe("renameProfileBindings", () => {
  it("rewrites every binding pointing to fromID and returns the updated session ids", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "pro-old");
    await store.set("session-2", "pro-old");
    await store.set("session-3", "pro-other");
    await store.set("session-4", "pro-new");

    const updated = await store.renameProfileBindings("pro-old", "pro-new");

    expect(updated.sort()).toEqual(["session-1", "session-2"]);
    expect(await store.get("session-1")).toBe("pro-new");
    expect(await store.get("session-2")).toBe("pro-new");
    expect(await store.get("session-3")).toBe("pro-other");
    expect(await store.get("session-4")).toBe("pro-new");
    expect(await store.bindings()).toEqual({
      "session-1": "pro-new",
      "session-2": "pro-new",
      "session-3": "pro-other",
      "session-4": "pro-new",
    });
  });

  it("migrates legacy default bindings via extraFromAliases", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "system");
    await store.set("session-2", "default");
    await store.set("session-3", "default");
    await store.set("session-4", "named");

    const updated = await store.renameProfileBindings("system", "local-main", ["default"]);

    expect(updated.sort()).toEqual(["session-1", "session-2", "session-3"]);
    expect(await store.get("session-1")).toBe("local-main");
    expect(await store.get("session-2")).toBe("local-main");
    expect(await store.get("session-3")).toBe("local-main");
    expect(await store.get("session-4")).toBe("named");
  });

  it("prefers fromID and still migrates matching aliases only", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "pro-old");
    await store.set("session-2", "default");
    await store.set("session-3", "pro-other");

    const updated = await store.renameProfileBindings("pro-old", "pro-new", ["default"])

    expect(updated.sort()).toEqual(["session-1", "session-2"])
    expect(await store.get("session-1")).toBe("pro-new")
    expect(await store.get("session-2")).toBe("pro-new")
    expect(await store.get("session-3")).toBe("pro-other")
  });

  it("fromID equal to toID with no alias matches is a no-op", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "pro-old");
    await store.set("session-2", "pro-other");

    const updated = await store.renameProfileBindings("pro-old", "pro-old");

    expect(updated).toEqual([]);
    expect(await store.bindings()).toEqual({ "session-1": "pro-old", "session-2": "pro-other" });
  });

  it("fromID equal to toID still migrates matching aliases", async () => {
    const store = createSessionProfileStore(inMemoryStorage());
    await store.set("session-1", "system");
    await store.set("session-2", "default");

    const updated = await store.renameProfileBindings("system", "system", ["default"]);

    expect(updated).toEqual(["session-2"]);
    expect(await store.get("session-1")).toBe("system");
    expect(await store.get("session-2")).toBe("system");
  });

  it("renames bindings in one serialized write and leaves an empty store clean", async () => {
    const store = createSessionProfileStore(inMemoryStorage());

    const updated = await store.renameProfileBindings("pro-old", "pro-new", ["default"]);

    expect(updated).toEqual([]);
    expect(await store.bindings()).toEqual({});
  });

  it("persists renamed bindings across store instances sharing storage", async () => {
    const map = new Map<string, unknown>();
    const storage = inMemoryStorage(map);
    const storeA = createSessionProfileStore(storage);
    await storeA.set("session-1", "pro-old");

    const storeB = createSessionProfileStore(storage);
    const updated = await storeB.renameProfileBindings("pro-old", "pro-new");

    expect(updated).toEqual(["session-1"]);
    const storeC = createSessionProfileStore(storage);
    expect(await storeC.get("session-1")).toBe("pro-new");
  });
});

describe("legacy storage migration", () => {
  it("copies profile/session-bindings to account/session-bindings before deleting legacy key", async () => {
    const map = new Map<string, unknown>()
    const ops: string[] = []
    map.set(LEGACY_BINDINGS_KEY, {
      v: 1,
      bindings: { "session-1": "acc-1", "session-2": "acc-2" },
    })
    map.set("acp/session/shared/primary:session-1", { v: 1, agySessionID: "agy-1" })

    const storage: OpencodeStorage = {
      get: async (key: string) => {
        ops.push(`get:${key}`)
        return map.get(key)
      },
      set: async (key: string, value: unknown) => {
        ops.push(`set:${key}`)
        map.set(key, value)
      },
      remove: async (key: string) => {
        ops.push(`remove:${key}`)
        map.delete(key)
      },
    }

    const store = createSessionProfileStore(storage)
    expect(await store.get("session-1")).toBe("acc-1")
    expect(await store.bindings()).toEqual({ "session-1": "acc-1", "session-2": "acc-2" })

    expect(map.get(BINDINGS_KEY)).toEqual({
      v: 1,
      bindings: { "session-1": "acc-1", "session-2": "acc-2" },
    })
    expect(map.has(LEGACY_BINDINGS_KEY)).toBe(false)
    expect(map.get("acp/session/shared/primary:session-1")).toEqual({ v: 1, agySessionID: "agy-1" })

    const setIdx = ops.indexOf(`set:${BINDINGS_KEY}`)
    const removeIdx = ops.indexOf(`remove:${LEGACY_BINDINGS_KEY}`)
    expect(setIdx).toBeGreaterThan(-1)
    expect(removeIdx).toBeGreaterThan(setIdx)
  })

  it("keeps legacy key untouched if writing account/session-bindings throws and retries next read", async () => {
    const map = new Map<string, unknown>()
    const legacyPayload = { v: 1, bindings: { "session-1": "acc-1" } }
    map.set(LEGACY_BINDINGS_KEY, legacyPayload)
    let failWrite = true
    const removeCalls: string[] = []

    const storage: OpencodeStorage = {
      get: async (key: string) => map.get(key),
      set: async (key: string, value: unknown) => {
        if (failWrite) {
          throw new Error("disk full")
        }
        map.set(key, value)
      },
      remove: async (key: string) => {
        removeCalls.push(key)
        map.delete(key)
      },
    }

    const store = createSessionProfileStore(storage)
    expect(await store.get("session-1")).toBe("acc-1")
    expect(map.has(BINDINGS_KEY)).toBe(false)
    expect(map.get(LEGACY_BINDINGS_KEY)).toEqual(legacyPayload)
    expect(removeCalls).toEqual([])

    failWrite = false
    expect(await store.get("session-1")).toBe("acc-1")
    expect(map.get(BINDINGS_KEY)).toEqual(legacyPayload)
    expect(map.has(LEGACY_BINDINGS_KEY)).toBe(false)
    expect(removeCalls).toEqual([LEGACY_BINDINGS_KEY])
  })

  it("prefers account/session-bindings when both keys exist", async () => {
    const map = new Map<string, unknown>()
    map.set(BINDINGS_KEY, { v: 1, bindings: { "session-1": "new-acc" } })
    map.set(LEGACY_BINDINGS_KEY, { v: 1, bindings: { "session-1": "old-acc" } })

    const store = createSessionProfileStore(inMemoryStorage(map))
    expect(await store.get("session-1")).toBe("new-acc")
    expect(map.get(LEGACY_BINDINGS_KEY)).toEqual({ v: 1, bindings: { "session-1": "old-acc" } })
  })

  it("ignores malformed or empty legacy payloads without writing or deleting", async () => {
    const map = new Map<string, unknown>()
    const sets: string[] = []
    const removes: string[] = []
    const storage: OpencodeStorage = {
      get: async (key: string) => map.get(key),
      set: async (key: string, value: unknown) => {
        sets.push(key)
        map.set(key, value)
      },
      remove: async (key: string) => {
        removes.push(key)
        map.delete(key)
      },
    }
    const store = createSessionProfileStore(storage)

    map.set(LEGACY_BINDINGS_KEY, "corrupt")
    expect(await store.bindings()).toEqual({})
    expect(sets).toEqual([])
    expect(removes).toEqual([])

    map.set(LEGACY_BINDINGS_KEY, { v: 1, bindings: {} })
    expect(await store.bindings()).toEqual({})
    expect(sets).toEqual([])
    expect(removes).toEqual([])
  })

  it("completes migration copy when storage omits remove", async () => {
    const map = new Map<string, unknown>()
    map.set(LEGACY_BINDINGS_KEY, { v: 1, bindings: { "session-1": "acc-1" } })
    const storage = {
      get: async (key: string) => map.get(key),
      set: async (key: string, value: unknown) => {
        map.set(key, value)
      },
    } as unknown as OpencodeStorage

    const store = createSessionProfileStore(storage)
    expect(await store.get("session-1")).toBe("acc-1")
    expect(map.get(BINDINGS_KEY)).toEqual({ v: 1, bindings: { "session-1": "acc-1" } })
  })

  it("serializes first-read legacy migration against concurrent set without dropping new writes", async () => {
    const map = new Map<string, unknown>()
    map.set(LEGACY_BINDINGS_KEY, { v: 1, bindings: { "legacy-session": "acc-legacy" } })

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
        const value = map.get(key)
        if (key === LEGACY_BINDINGS_KEY && pauseFirstLegacyRead) {
          pauseFirstLegacyRead = false
          legacyReadStartedResolve?.()
          await firstLegacyReadPaused
        }
        return value
      },
      set: async (key: string, value: unknown) => {
        map.set(key, value)
      },
      remove: async (key: string) => {
        map.delete(key)
      },
    }

    const store = createSessionProfileStore(storage)
    const getPromise = store.get("legacy-session")
    await legacyReadStarted

    await store.set("new-session", "acc-new")
    releaseLegacyRead?.()

    expect(await getPromise).toBe("acc-legacy")
    expect(await store.bindings()).toEqual({
      "legacy-session": "acc-legacy",
      "new-session": "acc-new",
    })
    expect(map.has(LEGACY_BINDINGS_KEY)).toBe(false)
  })
});
