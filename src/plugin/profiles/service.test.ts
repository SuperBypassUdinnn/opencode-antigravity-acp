// Purpose: Unit tests for src/plugin/profiles/service.ts covering ProfileService list/create/setDefault/resolveForSession/bindSession/deleteProfile with locked config writes.
// Data & Logic Flow: vitest suites build a fixture with loadConfigState/writeUserConfig stubs and assert profile lifecycle behavior, id validation, max_profiles limits, stale binding removal, and home ownership.
// Key Components: ProfileService, ProfileServiceDeps, ProfileInfo, createFixture

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfigState } from "../config/loader";
import { writeUserConfig } from "../config/writer";
import { DEFAULT_CONFIG, type AntigravityConfig } from "../config/schema";
import type { PluginPaths } from "../paths";
import { createSessionProfileStore } from "./store";
import { ProfileService, type ProfileServiceDeps } from "./service";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-service-test-"));
  roots.push(root);
  return root;
}

interface Fixture {
  root: string;
  paths: PluginPaths;
  env: NodeJS.ProcessEnv;
  realHome: string;
  sessionBindings: ReturnType<typeof createSessionProfileStore>;
  diagnostics: string[];
  activity: { hasLiveRuntime: ReturnType<typeof vi.fn>; hasLiveTurn: ReturnType<typeof vi.fn> };
  writeConfig: (config: AntigravityConfig) => void;
  newService: () => ProfileService;
}

function createFixture(): Fixture {
  const root = makeRoot();
  const realHome = join(root, "home");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  mkdirSync(realHome, { recursive: true });
  // OPENCODE_CONFIG_DIR makes the loader's user config path match the path the
  // service writes through writeUserConfig.
  const env = { HOME: realHome, OPENCODE_CONFIG_DIR: configDir } as NodeJS.ProcessEnv;

  const paths: PluginPaths = {
    configDir,
    stateDir,
    backupsDir: join(stateDir, "legacy-backups"),
    profilesDir: join(stateDir, "profiles"),
    userConfigPath: join(configDir, "antigravity.json"),
  };

  let stored: AntigravityConfig = { ...DEFAULT_CONFIG };
  const configPath = join(configDir, "antigravity.json");
  const writeConfig = (config: AntigravityConfig): void => {
    stored = config;
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config), "utf-8");
  };

  const storage: Map<string, unknown> = new Map();
  const sessionBindings = createSessionProfileStore({
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => {
      storage.set(key, value);
    },
    remove: async (key: string) => {
      storage.delete(key);
    },
  });

  const diagnostics: string[] = [];
  const activity = {
    hasLiveRuntime: vi.fn(() => false),
    hasLiveTurn: vi.fn(() => false),
  };

  const newService = (): ProfileService =>
    new ProfileService({
      paths,
      realHome,
      loadState: (directory: string) => loadConfigState(directory, env),
      writeUserConfig: (input) => writeUserConfig({ ...input, directory: configDir, env }),
      sessionBindings,
      activity,
      onDiagnostic: (message: string) => {
        diagnostics.push(message);
      },
    } as ProfileServiceDeps);

  return { root, paths, env, realHome, sessionBindings, diagnostics, activity, writeConfig, newService };
}

function readConfigFile(path: string): AntigravityConfig {
  return JSON.parse(readFileSync(path, "utf-8")) as AntigravityConfig;
}

describe("ProfileService.list", () => {
  it("lists only the builtin default profile when no named profiles exist", async () => {
    const f = createFixture();
    const service = f.newService();

    const infos = await service.list();

    expect(infos).toEqual([
      {
        id: "default",
        home: f.realHome,
        builtin: true,
        ownership: "builtin",
        currentDefault: true,
      },
    ]);
  });

  it("lists named profiles with ownership and current default flags", async () => {
    const f = createFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha", "home");
    const betaHome = join(f.paths.profilesDir, "beta", "home");
    mkdirSync(alphaHome, { recursive: true });
    mkdirSync(betaHome, { recursive: true });
    writeFileSync(
      join(alphaHome, ".opencode-antigravity-acp-owner.json"),
      JSON.stringify({ version: 1, profileId: "alpha" }),
      "utf8",
    );

    f.writeConfig({
      ...DEFAULT_CONFIG,
      profiles: {
        alpha: { home: alphaHome },
        beta: { home: betaHome },
      },
    });

    const service = f.newService();
    const infos = await service.list();

    expect(infos).toEqual([
      { id: "default", home: f.realHome, builtin: true, ownership: "builtin", currentDefault: true },
      { id: "alpha", home: alphaHome, builtin: false, ownership: "plugin", currentDefault: false },
      { id: "beta", home: betaHome, builtin: false, ownership: "user", currentDefault: false },
    ]);
  });
});

describe("ProfileService.create", () => {
  it("creates a managed plugin-owned home and writes profiles.<id>.home to the user config only", async () => {
    const f = createFixture();
    const service = f.newService();
    const alphaHome = join(f.paths.profilesDir, "alpha", "home");

    const info = await service.create({ id: "alpha" });

    expect(info).toEqual({
      id: "alpha",
      home: alphaHome,
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    });
    expect(existsSync(alphaHome)).toBe(true);
    expect(
      JSON.parse(readFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), "utf8")),
    ).toEqual({ version: 1, profileId: "alpha" });

    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.config_version).toBe(2);
    expect(config.profiles).toEqual({ alpha: { home: alphaHome } });
    expect(config.default_profile).toBe("default");
  });

  it("accepts a pre-existing custom absolute directory as user-owned without a marker", async () => {
    const f = createFixture();
    const customHome = join(f.root, "custom-home");
    mkdirSync(customHome, { recursive: true });
    const service = f.newService();

    const info = await service.create({ id: "alpha", home: customHome });

    expect(info).toEqual({
      id: "alpha",
      home: customHome,
      builtin: false,
      ownership: "user",
      currentDefault: false,
    });
    expect(existsSync(join(customHome, ".opencode-antigravity-acp-owner.json"))).toBe(false);
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ alpha: { home: customHome } });
  });

  it.each([
    "default",
    "BadId",
    "has space",
    "has/slash",
    "a".repeat(33),
  ])("rejects a reserved or invalid id: %s", async (id) => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.create({ id })).rejects.toThrow();
    // Validation fails before any config write, so no config file exists yet.
    expect(existsSync(f.paths.userConfigPath)).toBe(false);
  });

  it("accepts an id starting with a digit, per the profile id regex", async () => {
    const f = createFixture();
    const service = f.newService();

    const info = await service.create({ id: "123start" });
    expect(info.id).toBe("123start");
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({
      "123start": { home: info.home },
    });
  });

  it("rejects a duplicate id", async () => {
    const f = createFixture();
    const service = f.newService();

    await service.create({ id: "alpha" });
    await expect(service.create({ id: "alpha" })).rejects.toThrow(/already exists/);
  });

  it("counts named profiles only against max_profiles", async () => {
    const f = createFixture();
    const service = f.newService();

    for (const id of ["alpha", "beta", "gamma", "delta", "epsilon"]) {
      await service.create({ id });
    }
    await expect(service.create({ id: "zeta" })).rejects.toThrow(/limit|maximum/i);
  });

  it("respects a lower max_profiles from config", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, max_profiles: 2 });
    const service = f.newService();

    await service.create({ id: "alpha" });
    await service.create({ id: "beta" });
    await expect(service.create({ id: "gamma" })).rejects.toThrow(/limit|maximum/i);
  });
});

describe("ProfileService.setDefault", () => {
  it("rejects a missing id", async () => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.setDefault("nope")).rejects.toThrow(/not found/);
    await expect(service.setDefault("default")).resolves.toBeUndefined();
  });

  it("persists default_profile and flips the currentDefault flag", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    await service.setDefault("alpha");

    const infos = await service.list();
    expect(infos.find((info) => info.id === "alpha")?.currentDefault).toBe(true);
    expect(infos.find((info) => info.id === "default")?.currentDefault).toBe(false);
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("alpha");
  });
});

describe("ProfileService.resolveForSession", () => {
  it("binds the current default to a new session", async () => {
    const f = createFixture();
    const service = f.newService();

    const info = await service.resolveForSession("session-1");

    expect(info).toEqual({
      id: "default",
      home: f.realHome,
      builtin: true,
      ownership: "builtin",
      currentDefault: true,
    });
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "default" });
  });

  it("keeps an existing binding after the default changes", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.setDefault("alpha");

    const first = await service.resolveForSession("session-1");
    expect(first.id).toBe("alpha");

    await service.setDefault("default");
    const second = await service.resolveForSession("session-1");
    expect(second.id).toBe("alpha");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "alpha" });

    const third = await service.resolveForSession("session-2");
    expect(third.id).toBe("default");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "alpha", "session-2": "default" });
  });

  it("removes a stale binding, binds the current default, and calls onDiagnostic", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.bindSession("session-1", "alpha");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "alpha" });

    f.writeConfig({ ...DEFAULT_CONFIG });

    const info = await service.resolveForSession("session-1");
    expect(info.id).toBe("default");
    expect(info.home).toBe(f.realHome);
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "default" });
    expect(f.diagnostics).toHaveLength(1);
    expect(f.diagnostics[0]).toContain("session-1");
    expect(f.diagnostics[0]).toContain("alpha");
  });
});

describe("ProfileService.bindSession", () => {
  it("binds a session and returns the previous binding", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    const first = await service.bindSession("session-1", "alpha");
    expect(first).toEqual({});
    const second = await service.bindSession("session-1", "default");
    expect(second).toEqual({ previous: "alpha" });
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "default" });
  });

  it("rejects a missing profile", async () => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.bindSession("session-1", "nope")).rejects.toThrow(/not found/);
  });
});

describe("ProfileService.deleteProfile", () => {
  it("rejects the builtin default profile", async () => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.deleteProfile("default", { deleteHome: true })).rejects.toThrow(
      /cannot be deleted/i,
    );
  });

  it("rejects the current default_profile", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.setDefault("alpha");

    await expect(service.deleteProfile("alpha", { deleteHome: true })).rejects.toThrow(
      /default_profile/i,
    );
  });

  it("rejects a profile with a live runtime or a live turn", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    f.activity.hasLiveRuntime.mockReturnValueOnce(true);
    await expect(service.deleteProfile("alpha", { deleteHome: true })).rejects.toThrow(/live/i);

    f.activity.hasLiveTurn.mockReturnValueOnce(true);
    await expect(service.deleteProfile("alpha", { deleteHome: true })).rejects.toThrow(/live/i);
  });

  it("deletes a named profile, clears dormant bindings only after deletion, and removes a plugin-owned home", async () => {
    const f = createFixture();
    const service = f.newService();
    const info = await service.create({ id: "alpha" });
    await service.bindSession("session-1", "alpha");
    await service.bindSession("session-2", "alpha");
    await service.bindSession("session-3", "default");

    const result = await service.deleteProfile("alpha", { deleteHome: true });

    expect(result).toEqual({
      deleted: true,
      clearedSessions: ["session-1", "session-2"],
      homeStatus: "removed",
    });
    expect(existsSync(info.home)).toBe(false);
    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.profiles).toEqual({});
    expect(config.default_profile).toBe("default");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-3": "default" });
  });

  it("retains the home when deleteHome is false", async () => {
    const f = createFixture();
    const service = f.newService();
    const info = await service.create({ id: "alpha" });

    const result = await service.deleteProfile("alpha", { deleteHome: false });

    expect(result.homeStatus).toBe("retained");
    expect(existsSync(info.home)).toBe(true);
  });

  it("reports a user-owned home as not-owned and retains it", async () => {
    const f = createFixture();
    const service = f.newService();
    const customHome = join(f.root, "custom-home");
    mkdirSync(customHome, { recursive: true });
    const info = await service.create({ id: "alpha", home: customHome });
    expect(info.ownership).toBe("user");

    const result = await service.deleteProfile("alpha", { deleteHome: true });

    expect(result.homeStatus).toBe("not-owned");
    expect(existsSync(customHome)).toBe(true);
  });

  it("only changes default_profile through an explicit setDefault", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    await service.deleteProfile("alpha", { deleteHome: true });
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("default");
  });
});
