// Purpose: Unit tests for src/plugin/profiles/store.ts covering createSessionProfileStore get/set/remove/bindings/removeProfileBindings, persistence, malformed fallback, and write serialization.
// Data & Logic Flow: vitest suites use in-memory OpencodeStorage and assert bindings persist across instances, serialize concurrent writes/removes, fall back to empty on malformed values, and clear per-profile bindings.
// Key Components: createSessionProfileStore, SessionProfileStore, inMemoryStorage, rawBindings

import { afterEach, describe, expect, it } from "vitest";

import type { OpencodeStorage } from "../acp/host/opencode-session-store";
import { createSessionProfileStore, type SessionProfileStore } from "./store";

const BINDINGS_KEY = "profile/session-bindings";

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
