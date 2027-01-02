// Purpose: Unit tests for src/plugin/profiles/home.ts covering prepareNamedProfileHome validation, ownership markers, and home removal behavior.
// Data & Logic Flow: vitest suites create temp roots and PluginPaths, call the home functions, and assert plugin/user ownership, error codes, marker files, and mode 0700.
// Key Components: prepareNamedProfileHome, validateCustomHome, inspectProfileOwnership, removeProfileHome, PreparedProfileHome

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import type { PluginPaths } from "../paths";
import {
  BUILTIN_STORAGE_ID,
  MANAGED_MIGRATION_MARKER,
  STAGING_PREFIX,
  builtinProfileHome,
  createStagingAccountHome,
  ensureBuiltinProfileHome,
  inspectProfileOwnership,
  migrateLegacyManagedRoot,
  prepareNamedProfileHome,
  promoteStagingAccountHome,
  pruneStaleStagingHomes,
  removeProfileHome,
  removeStagingAccountHome,
  swapStagingTokensIntoHome,
  updateOwnerMarkerProfileId,
  type PreparedProfileHome,
  type PrepareProfileHomeResult,
} from "./home";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-home-test-"));
  roots.push(root);
  return root;
}

function makePaths(stateDir: string): PluginPaths {
  return {
    configDir: join(stateDir, "config"),
    stateDir,
    backupsDir: join(stateDir, "backups"),
    profilesDir: join(stateDir, "profiles"),
    sharedConversationsDir: join(stateDir, "shared", "conversations"),
    userConfigPath: join(stateDir, "config", "antigravity.json"),
  };
}

function expectHomeError(result: PrepareProfileHomeResult, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
    expect(typeof result.message).toBe("string");
  }
}

describe("prepareNamedProfileHome", () => {
  it("creates a plugin-owned managed home under a UUID storage dir with a v2 owner marker", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });

    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: undefined,
      paths,
      realHome,
      existingProfiles: {},
    });

    if (!result.ok) {
      throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    }

    expect(result.value.ownership).toBe("plugin");
    expect(result.value.created).toBe(true);
    expect((statSync(result.value.home).mode & 0o777)).toBe(0o700);

    // The storage directory is a stable UUID decoupled from the mutable profile id.
    const storageDir = dirname(result.value.home);
    const storageId = basename(storageDir);
    expect(storageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(storageId).not.toBe("alpha");
    expect(result.value.home).toBe(join(paths.profilesDir, storageId, "home"));

    const marker = JSON.parse(
      readFileSync(join(result.value.home, ".opencode-antigravity-provider-owner.json"), "utf8"),
    );
    expect(marker.version).toBe(2);
    expect(marker.storageId).toBe(storageId);
    expect(marker.profileId).toBe("alpha");
    expect(
      (statSync(join(result.value.home, ".opencode-antigravity-provider-owner.json")).mode & 0o777),
    ).toBe(0o600);
  });

  it("allocates a fresh UUID storage dir on each managed-home preparation", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });

    const first = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: undefined,
      paths,
      realHome,
      existingProfiles: {},
    });
    if (!first.ok) throw new Error(`unexpected ${first.code}: ${first.message}`);

    const second = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: undefined,
      paths,
      realHome,
      existingProfiles: {},
    });
    if (!second.ok) throw new Error(`unexpected ${second.code}: ${second.message}`);

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(first.value.created).toBe(true);
    expect(first.value.ownership).toBe("plugin");
    expect(basename(dirname(first.value.home))).toMatch(uuid);
    expect(second.value.created).toBe(true);
    expect(second.value.ownership).toBe("plugin");
    expect(basename(dirname(second.value.home))).toMatch(uuid);
    expect(second.value.home).not.toBe(first.value.home);
  });

  it("rejects the filesystem root", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: "/",
      paths,
      realHome: join(root, "real-home"),
      existingProfiles: {},
    });
    expectHomeError(result, "reserved-path");
  });

  it("rejects the exact real HOME", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: realHome,
      paths,
      realHome,
      existingProfiles: {},
    });
    expectHomeError(result, "reserved-path");
  });

  it("rejects ancestors of the real HOME", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const realHome = join(root, "deep", "nested", "home");
    mkdirSync(realHome, { recursive: true });
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: join(root, "deep"),
      paths,
      realHome,
      existingProfiles: {},
    });
    expectHomeError(result, "reserved-path");
  });

  it("rejects system directories", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: "/usr",
      paths,
      realHome: join(root, "real-home"),
      existingProfiles: {},
    });
    expectHomeError(result, "system-path");
  });

  it("rejects symlinked final paths", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const linkTarget = join(root, "link-target");
    mkdirSync(linkTarget, { recursive: true });
    const symlinkPath = join(root, "link-home");
    symlinkSync(linkTarget, symlinkPath);
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: symlinkPath,
      paths,
      realHome: join(root, "real-home"),
      existingProfiles: {},
    });
    expectHomeError(result, "symlink-path");
  });

  it("rejects duplicate paths already used by another profile", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const customHome = join(root, "custom-home");
    mkdirSync(customHome, { recursive: true });
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: customHome,
      paths,
      realHome: join(root, "real-home"),
      existingProfiles: { beta: { home: customHome } },
    });
    expectHomeError(result, "duplicate-path");
  });

  it("rejects paths nested inside another profile home", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const parentHome = join(root, "profile-beta-home");
    mkdirSync(parentHome, { recursive: true });
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: join(parentHome, "child"),
      paths,
      realHome: join(root, "real-home"),
      existingProfiles: { beta: { home: parentHome } },
    });
    expectHomeError(result, "nested-path");
  });

  it("rejects relative paths", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: "relative/path",
      paths,
      realHome: join(root, "real-home"),
      existingProfiles: {},
    });
    expectHomeError(result, "invalid-path");
  });

  it("accepts a pre-existing custom absolute directory as user-owned without a marker", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const customHome = join(root, "custom-home");
    mkdirSync(customHome, { recursive: true });
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });

    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: customHome,
      paths,
      realHome,
      existingProfiles: {},
    });

    if (!result.ok) {
      throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    }

    expect(result.value.home).toBe(customHome);
    expect(result.value.ownership).toBe("user");
    expect(result.value.created).toBe(false);
    expect(existsSync(join(customHome, ".opencode-antigravity-provider-owner.json"))).toBe(false);
  });

  it("creates a missing custom directory as user-owned without a marker", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const customHome = join(root, "custom-home");
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });

    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: customHome,
      paths,
      realHome,
      existingProfiles: {},
    });

    if (!result.ok) {
      throw new Error(`expected ok, got ${result.code}: ${result.message}`);
    }

    expect(result.value.home).toBe(customHome);
    expect(result.value.ownership).toBe("user");
    expect(result.value.created).toBe(true);
    expect(existsSync(customHome)).toBe(true);
    expect(existsSync(join(customHome, ".opencode-antigravity-provider-owner.json"))).toBe(false);
  });
});

describe("builtinProfileHome and ensureBuiltinProfileHome", () => {
  it("returns <profilesDir>/builtin/home", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    expect(builtinProfileHome(paths)).toBe(join(paths.profilesDir, BUILTIN_STORAGE_ID, "home"));
  });

  it("creates 0700 directories and a 0600 v2 owner marker idempotently", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));

    const first = ensureBuiltinProfileHome({ paths, profileID: "system" });
    expect(first).toEqual({
      home: join(paths.profilesDir, BUILTIN_STORAGE_ID, "home"),
      ownership: "plugin",
      created: true,
    });
    expect(statSync(dirname(first.home)).mode & 0o777).toBe(0o700);
    expect(statSync(first.home).mode & 0o777).toBe(0o700);

    const markerPath = join(first.home, ".opencode-antigravity-provider-owner.json");
    expect(statSync(markerPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      version: 2,
      storageId: BUILTIN_STORAGE_ID,
      profileId: "system",
    });

    updateOwnerMarkerProfileId(first.home, "system", "work-local");
    const second = ensureBuiltinProfileHome({ paths, profileID: "system" });
    expect(second.created).toBe(false);
    expect(second.home).toBe(first.home);
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      version: 2,
      storageId: BUILTIN_STORAGE_ID,
      profileId: "work-local",
    });
  });
});

describe("migrateLegacyManagedRoot", () => {
  it("moves legacyRoot to <builtinHome>/.gemini, preserves symlinks, and writes marker 0600", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const builtinHome = builtinProfileHome(paths);
    const legacyRoot = join(root, "legacy-gemini");
    const sharedDir = join(root, "shared-conversations");
    mkdirSync(join(legacyRoot, "antigravity-cli"), { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    symlinkSync(sharedDir, join(legacyRoot, "antigravity-cli", "conversations"), "dir");
    writeFileSync(join(legacyRoot, "sentinel.txt"), "keep", "utf8");

    const result = migrateLegacyManagedRoot({ builtinHome, legacyRoot });

    const targetGemini = join(builtinHome, ".gemini");
    expect(result).toEqual({ status: "migrated", from: legacyRoot, to: targetGemini });
    expect(existsSync(legacyRoot)).toBe(false);
    expect(readFileSync(join(targetGemini, "sentinel.txt"), "utf8")).toBe("keep");
    expect(lstatSync(join(targetGemini, "antigravity-cli", "conversations")).isSymbolicLink()).toBe(true);

    const markerPath = join(targetGemini, MANAGED_MIGRATION_MARKER);
    expect(statSync(markerPath).mode & 0o777).toBe(0o600);
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { from: string; migratedAt: string };
    expect(marker.from).toBe(legacyRoot);
    expect(typeof marker.migratedAt).toBe("string");
  });

  it("returns already-present without touching legacyRoot when <builtinHome>/.gemini exists", () => {
    const root = makeRoot();
    const builtinHome = join(root, "builtin", "home");
    const legacyRoot = join(root, "legacy-gemini");
    mkdirSync(join(builtinHome, ".gemini"), { recursive: true });
    mkdirSync(legacyRoot, { recursive: true });

    expect(migrateLegacyManagedRoot({ builtinHome, legacyRoot })).toEqual({ status: "already-present" });
    expect(existsSync(legacyRoot)).toBe(true);
  });

  it("returns no-legacy-root when legacyRoot does not exist", () => {
    const root = makeRoot();
    const builtinHome = join(root, "builtin", "home");
    expect(migrateLegacyManagedRoot({ builtinHome, legacyRoot: join(root, "missing") })).toEqual({
      status: "no-legacy-root",
    });
  });

  it.each(["EXDEV", "EPERM"])("falls back to legacy mode without deleting data on %s", (code) => {
    const root = makeRoot();
    const builtinHome = join(root, "builtin", "home");
    const legacyRoot = join(root, "legacy-gemini");
    mkdirSync(legacyRoot, { recursive: true });
    const diagnostics: Array<{ level: string; message: string }> = [];

    const result = migrateLegacyManagedRoot({
      builtinHome,
      legacyRoot,
      rename: () => {
        const err = new Error(`rename failed: ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      },
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    });

    expect(result).toEqual({
      status: "fallback-legacy",
      from: legacyRoot,
      errorCode: code,
      message: `rename failed: ${code}`,
    });
    expect(existsSync(legacyRoot)).toBe(true);
    expect(existsSync(join(builtinHome, ".gemini", MANAGED_MIGRATION_MARKER))).toBe(false);
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true);
  });
});

describe("prepareNamedProfileHome ownership recognition", () => {
  it("reports plugin ownership for a managed home created with a v2 marker", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });

    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: undefined,
      paths,
      realHome,
      existingProfiles: {},
    });
    if (!result.ok) throw new Error(`unexpected ${result.code}: ${result.message}`);

    expect(await inspectProfileOwnership(result.value.home, "alpha")).toBe("plugin");
    expect(await inspectProfileOwnership(result.value.home, "beta")).toBe("user");
    expect((statSync(dirname(result.value.home)).mode & 0o777)).toBe(0o700);
    expect((statSync(result.value.home).mode & 0o777)).toBe(0o700);
  });

  it("recognizes legacy v1 markers as plugin ownership without moving directories", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 1, profileId: "alpha" }),
      "utf8",
    );

    expect(await inspectProfileOwnership(home, "alpha")).toBe("plugin");
    expect(await removeProfileHome(home, "alpha")).toBe("removed");
    expect(existsSync(home)).toBe(false);
  });

  it("recognizes v2 markers as plugin ownership and removes v2-marked homes", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    const storageId = "11111111-1111-1111-1111-111111111111";
    writeFileSync(
      join(home, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 2, storageId, profileId: "alpha" }),
      "utf8",
    );

    expect(await inspectProfileOwnership(home, "alpha")).toBe("plugin");
    expect(await removeProfileHome(home, "alpha")).toBe("removed");
    expect(existsSync(home)).toBe(false);
  });

  it("rejects a v2 marker missing storageId or with an empty storageId", async () => {
    const root = makeRoot();
    const missingStorageHome = join(root, "missing-storage");
    const emptyStorageHome = join(root, "empty-storage");
    mkdirSync(missingStorageHome, { recursive: true });
    mkdirSync(emptyStorageHome, { recursive: true });
    writeFileSync(
      join(missingStorageHome, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 2, profileId: "alpha" }),
      "utf8",
    );
    writeFileSync(
      join(emptyStorageHome, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 2, storageId: "", profileId: "alpha" }),
      "utf8",
    );

    expect(await inspectProfileOwnership(missingStorageHome, "alpha")).toBe("user");
    expect(await inspectProfileOwnership(emptyStorageHome, "alpha")).toBe("user");
    expect(() => updateOwnerMarkerProfileId(missingStorageHome, "alpha", "beta")).toThrow(
      /ERR_OWNER_MARKER_MISSING/,
    );
    expect(() => updateOwnerMarkerProfileId(emptyStorageHome, "alpha", "beta")).toThrow(
      /ERR_OWNER_MARKER_MISSING/,
    );
  });
});

describe("updateOwnerMarkerProfileId", () => {
  it("updates a v2 marker profile id atomically, preserving version, storage id, and directory path", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    const storageId = "11111111-1111-1111-1111-111111111111";
    writeFileSync(
      join(home, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 2, storageId, profileId: "alpha" }),
      "utf8",
    );
    chmodSync(join(home, ".opencode-antigravity-provider-owner.json"), 0o600);

    updateOwnerMarkerProfileId(home, "alpha", "beta");

    const marker = JSON.parse(
      readFileSync(join(home, ".opencode-antigravity-provider-owner.json"), "utf8"),
    );
    expect(marker).toEqual({ version: 2, storageId, profileId: "beta" });
    expect((statSync(join(home, ".opencode-antigravity-provider-owner.json")).mode & 0o777)).toBe(0o600);
    expect(await inspectProfileOwnership(home, "beta")).toBe("plugin");
    expect(await inspectProfileOwnership(home, "alpha")).toBe("user");
    expect(existsSync(home)).toBe(true);
  });

  it("updates a v1 marker profile id preserving version 1 with no storage id", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 1, profileId: "alpha" }),
      "utf8",
    );

    updateOwnerMarkerProfileId(home, "alpha", "beta");

    const marker = JSON.parse(
      readFileSync(join(home, ".opencode-antigravity-provider-owner.json"), "utf8"),
    );
    expect(marker).toEqual({ version: 1, profileId: "beta" });
    expect(await inspectProfileOwnership(home, "beta")).toBe("plugin");
  });

  it("renames a prepared managed home end to end so removeProfileHome recognizes the new id", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const realHome = join(root, "real-home");
    mkdirSync(realHome, { recursive: true });

    const result = await prepareNamedProfileHome({
      profileID: "alpha",
      configuredHome: undefined,
      paths,
      realHome,
      existingProfiles: {},
    });
    if (!result.ok) throw new Error(`unexpected ${result.code}: ${result.message}`);

    updateOwnerMarkerProfileId(result.value.home, "alpha", "beta");

    expect(await inspectProfileOwnership(result.value.home, "beta")).toBe("plugin");
    expect(await inspectProfileOwnership(result.value.home, "alpha")).toBe("user");
    expect(await removeProfileHome(result.value.home, "beta")).toBe("removed");
    expect(existsSync(result.value.home)).toBe(false);
  });

  it("throws and leaves the directory untouched when there is no plugin marker", async () => {
    const root = makeRoot();
    const home = join(root, "custom");
    mkdirSync(home, { recursive: true });

    expect(() => updateOwnerMarkerProfileId(home, "alpha", "beta")).toThrow(/ERR_OWNER_MARKER_MISSING.*no plugin owner marker/i);
    expect(existsSync(join(home, ".opencode-antigravity-provider-owner.json"))).toBe(false);
    expect(existsSync(home)).toBe(true);
  });

  it("throws when the marker profile id does not match the old id", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({
        version: 2,
        storageId: "22222222-2222-2222-2222-222222222222",
        profileId: "alpha",
      }),
      "utf8",
    );

    expect(() => updateOwnerMarkerProfileId(home, "gamma", "beta")).toThrow(/ERR_OWNER_MARKER_MISMATCH.*is for profile "alpha", not "gamma"/);
    const marker = JSON.parse(
      readFileSync(join(home, ".opencode-antigravity-provider-owner.json"), "utf8"),
    );
    expect(marker.profileId).toBe("alpha");
  });

  it("throws ERR_OWNER_MARKER_VERSION for an unknown marker version", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 99, profileId: "alpha" }),
      "utf8",
    );

    expect(() => updateOwnerMarkerProfileId(home, "alpha", "beta")).toThrow(/ERR_OWNER_MARKER_VERSION/);
  });

  it("throws for a missing home path", async () => {
    const root = makeRoot();
    expect(() => updateOwnerMarkerProfileId(join(root, "missing"), "alpha", "beta")).toThrow(/ERR_OWNER_MARKER_MISSING/);
  });
});

describe("inspectProfileOwnership", () => {
  it("reports plugin ownership for a valid marker with a matching id", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-provider-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8");

    expect(await inspectProfileOwnership(home, "alpha")).toBe("plugin");
  });

  it("reports user ownership for a marker belonging to another profile", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-provider-owner.json"), JSON.stringify({ version: 1, profileId: "beta" }), "utf8");

    expect(await inspectProfileOwnership(home, "alpha")).toBe("user");
  });

  it("reports user ownership for a directory without a marker", async () => {
    const root = makeRoot();
    const home = join(root, "custom");
    mkdirSync(home, { recursive: true });

    expect(await inspectProfileOwnership(home, "alpha")).toBe("user");
  });

  it("reports invalid for a missing path", async () => {
    const root = makeRoot();
    expect(await inspectProfileOwnership(join(root, "missing"), "alpha")).toBe("invalid");
  });

  it("reports invalid for a symlinked path", async () => {
    const root = makeRoot();
    const target = join(root, "target");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(root, "link"));

    expect(await inspectProfileOwnership(join(root, "link"), "alpha")).toBe("invalid");
  });
});

describe("removeProfileHome", () => {
  it("removes a non-symlink plugin-marked directory with a matching id", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-provider-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8");
    writeFileSync(join(home, "secret.txt"), "token", "utf8");

    expect(await removeProfileHome(home, "alpha")).toBe("removed");
    expect(existsSync(home)).toBe(false);
  });

  it("retains a directory marked for another profile", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-provider-owner.json"), JSON.stringify({ version: 1, profileId: "beta" }), "utf8");

    expect(await removeProfileHome(home, "alpha")).toBe("not-owned");
    expect(existsSync(home)).toBe(true);
  });

  it("retains an unowned directory", async () => {
    const root = makeRoot();
    const home = join(root, "custom");
    mkdirSync(home, { recursive: true });

    expect(await removeProfileHome(home, "alpha")).toBe("retained");
    expect(existsSync(home)).toBe(true);
  });

  it("retains a missing path", async () => {
    const root = makeRoot();
    expect(await removeProfileHome(join(root, "missing"), "alpha")).toBe("retained");
  });

  it("does not follow symlinks or delete symlink targets outside the directory", async () => {
    const root = makeRoot();
    const targetDir = join(root, "target-dir");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "kept.txt"), "kept", "utf8");
    symlinkSync(targetDir, join(root, "link-home"));

    expect(await removeProfileHome(join(root, "link-home"), "alpha")).toBe("not-owned");
    expect(existsSync(join(targetDir, "kept.txt"))).toBe(true);
  });
});

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("staging account home lifecycle", () => {
  it("createStagingAccountHome creates <profilesDir>/.staging-<uuid>/home with mode 0700", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));

    const result = createStagingAccountHome(paths);

    expect(result.stagingID).toMatch(UUID_V4_RE);
    expect(STAGING_PREFIX).toBe(".staging-");
    expect(result.stagingDir).toBe(join(paths.profilesDir, `${STAGING_PREFIX}${result.stagingID}`));
    expect(result.home).toBe(join(result.stagingDir, "home"));
    expect(statSync(paths.profilesDir).mode & 0o777).toBe(0o700);
    expect(statSync(result.stagingDir).mode & 0o777).toBe(0o700);
    expect(statSync(result.home).mode & 0o777).toBe(0o700);
  });

  it("promoteStagingAccountHome atomically renames staging dir and writes v2 owner marker 0600", async () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const staging = createStagingAccountHome(paths);
    writeFileSync(join(staging.home, "sentinel.txt"), "keep", "utf8");

    const promoted = promoteStagingAccountHome({ paths, stagingID: staging.stagingID });

    expect(promoted.accountID).toBe(staging.stagingID);
    expect(promoted.home).toBe(join(paths.profilesDir, staging.stagingID, "home"));
    expect(existsSync(staging.stagingDir)).toBe(false);
    expect(readFileSync(join(promoted.home, "sentinel.txt"), "utf8")).toBe("keep");

    const markerPath = join(promoted.home, ".opencode-antigravity-provider-owner.json");
    expect(statSync(markerPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      version: 2,
      storageId: staging.stagingID,
      profileId: staging.stagingID,
    });
    expect(await inspectProfileOwnership(promoted.home, staging.stagingID)).toBe("plugin");
  });

  it("promoteStagingAccountHome rejects a missing staging dir", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const stagingID = "33333333-3333-4333-8333-333333333333";

    expect(() => promoteStagingAccountHome({ paths, stagingID })).toThrow(/staging directory missing/i);
  });

  it("promoteStagingAccountHome rejects a symlinked staging dir", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    mkdirSync(paths.profilesDir, { recursive: true });
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const stagingID = "11111111-1111-4111-8111-111111111111";
    symlinkSync(outside, join(paths.profilesDir, `${STAGING_PREFIX}${stagingID}`));

    expect(() => promoteStagingAccountHome({ paths, stagingID })).toThrow(/symlink/i);
    expect(existsSync(outside)).toBe(true);
  });

  it("promoteStagingAccountHome rejects non-UUIDv4 staging IDs", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));

    for (const badID of [
      "not-a-uuid",
      "11111111-1111-1111-8111-111111111111", // version 1
      "11111111-1111-4111-1111-111111111111", // invalid variant
      "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", // uppercase
      "../escape",
    ]) {
      expect(() => promoteStagingAccountHome({ paths, stagingID: badID })).toThrow(/invalid staging account id/i);
    }
  });

  it("removeStagingAccountHome deletes a staging directory, is a no-op when missing, and never follows symlinks", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const staging = createStagingAccountHome(paths);
    writeFileSync(join(staging.home, "data.txt"), "temp", "utf8");

    removeStagingAccountHome(staging.stagingDir);
    expect(existsSync(staging.stagingDir)).toBe(false);

    // Missing path is a no-op.
    expect(() => removeStagingAccountHome(staging.stagingDir)).not.toThrow();

    // Symlink target must never be deleted.
    const targetDir = join(root, "outside-target");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "kept.txt"), "kept", "utf8");
    const linkDir = join(paths.profilesDir, `${STAGING_PREFIX}link`);
    symlinkSync(targetDir, linkDir);

    removeStagingAccountHome(linkDir);
    expect(existsSync(join(targetDir, "kept.txt"))).toBe(true);
  });

  it("pruneStaleStagingHomes removes only stale non-active non-symlink staging directories", () => {
    const root = makeRoot();
    const paths = makePaths(join(root, "state"));
    const stale = createStagingAccountHome(paths);
    const active = createStagingAccountHome(paths);
    const fresh = createStagingAccountHome(paths);
    const regular = join(paths.profilesDir, "22222222-2222-4222-8222-222222222222");
    mkdirSync(join(regular, "home"), { recursive: true });
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "kept.txt"), "kept", "utf8");
    const symStaging = join(paths.profilesDir, `${STAGING_PREFIX}sym-old`);
    symlinkSync(outside, symStaging);

    const nowMs = Date.now();
    const twoHoursAgo = new Date(nowMs - 2 * 3_600_000);
    utimesSync(stale.stagingDir, twoHoursAgo, twoHoursAgo);
    utimesSync(active.stagingDir, twoHoursAgo, twoHoursAgo);
    utimesSync(regular, twoHoursAgo, twoHoursAgo);

    const pruned = pruneStaleStagingHomes(paths, {
      activeIDs: new Set([active.stagingID]),
      maxAgeMs: 3_600_000,
      nowMs,
    });

    expect(pruned).toBe(1);
    expect(existsSync(stale.stagingDir)).toBe(false);
    expect(existsSync(active.stagingDir)).toBe(true);
    expect(existsSync(fresh.stagingDir)).toBe(true);
    expect(existsSync(regular)).toBe(true);
    expect(existsSync(join(outside, "kept.txt"))).toBe(true);
  });
});

describe("swapStagingTokensIntoHome", () => {
  it("moves only regular non-symlink antigravity-oauth-token* files via rename and creates target dir 0700", () => {
    const root = makeRoot();
    const stagingHome = join(root, "staging-home");
    const targetHome = join(root, "target-home");
    const stagingCli = join(stagingHome, ".gemini", "antigravity-cli");
    mkdirSync(stagingCli, { recursive: true });

    const externalSecret = join(root, "external-token");
    writeFileSync(externalSecret, "do-not-move", "utf8");
    writeFileSync(join(stagingCli, "antigravity-oauth-token"), "new-token-a", "utf8");
    writeFileSync(join(stagingCli, "antigravity-oauth-token.bak"), "new-token-b", "utf8");
    writeFileSync(join(stagingCli, "other.json"), "ignore", "utf8");
    symlinkSync(externalSecret, join(stagingCli, "antigravity-oauth-token-link"));

    const result = swapStagingTokensIntoHome({ stagingHome, targetHome });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.moved.sort()).toEqual([
        "antigravity-oauth-token",
        "antigravity-oauth-token.bak",
      ]);
    }
    const targetCli = join(targetHome, ".gemini", "antigravity-cli");
    expect(statSync(targetCli).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(targetCli, "antigravity-oauth-token"), "utf8")).toBe("new-token-a");
    expect(readFileSync(join(targetCli, "antigravity-oauth-token.bak"), "utf8")).toBe("new-token-b");
    expect(existsSync(join(stagingCli, "antigravity-oauth-token"))).toBe(false);
    expect(existsSync(join(targetCli, "other.json"))).toBe(false);
    expect(existsSync(join(targetCli, "antigravity-oauth-token-link"))).toBe(false);
    expect(readFileSync(externalSecret, "utf8")).toBe("do-not-move");
  });

  it("returns no-token when staging has no regular antigravity-oauth-token* file", () => {
    const root = makeRoot();
    const stagingHome = join(root, "staging-home");
    const targetHome = join(root, "target-home");
    const stagingCli = join(stagingHome, ".gemini", "antigravity-cli");
    mkdirSync(stagingCli, { recursive: true });
    writeFileSync(join(stagingCli, "unrelated.txt"), "nope", "utf8");

    const externalSecret = join(root, "external");
    writeFileSync(externalSecret, "ext", "utf8");
    symlinkSync(externalSecret, join(stagingCli, "antigravity-oauth-token"));

    const result = swapStagingTokensIntoHome({ stagingHome, targetHome });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("no-token");
    }
    expect(existsSync(targetHome)).toBe(false);
  });

  it("returns rename-failed on EXDEV without modifying existing target files", () => {
    const root = makeRoot();
    const stagingHome = join(root, "staging-home");
    const targetHome = join(root, "target-home");
    const stagingCli = join(stagingHome, ".gemini", "antigravity-cli");
    const targetCli = join(targetHome, ".gemini", "antigravity-cli");
    mkdirSync(stagingCli, { recursive: true });
    mkdirSync(targetCli, { recursive: true });
    writeFileSync(join(stagingCli, "antigravity-oauth-token"), "new", "utf8");
    writeFileSync(join(targetCli, "antigravity-oauth-token"), "existing", "utf8");

    const result = swapStagingTokensIntoHome({
      stagingHome,
      targetHome,
      rename: () => {
        const err = new Error("cross-device link") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("rename-failed");
      expect(result.message).toMatch(/EXDEV/);
    }
    expect(readFileSync(join(targetCli, "antigravity-oauth-token"), "utf8")).toBe("existing");
    expect(readFileSync(join(stagingCli, "antigravity-oauth-token"), "utf8")).toBe("new");
  });

  it("returns rename-failed when targetHome/.gemini is a symlink without touching the link target", () => {
    const root = makeRoot();
    const stagingHome = join(root, "staging-home");
    const targetHome = join(root, "target-home");
    const externalGemini = join(root, "external-gemini");
    const stagingCli = join(stagingHome, ".gemini", "antigravity-cli");
    mkdirSync(stagingCli, { recursive: true });
    mkdirSync(targetHome, { recursive: true });
    mkdirSync(join(externalGemini, "antigravity-cli"), { recursive: true });
    writeFileSync(join(stagingCli, "antigravity-oauth-token"), "new", "utf8");
    symlinkSync(externalGemini, join(targetHome, ".gemini"));

    const result = swapStagingTokensIntoHome({ stagingHome, targetHome });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("rename-failed");
    }
    expect(existsSync(join(externalGemini, "antigravity-cli", "antigravity-oauth-token"))).toBe(false);
    expect(readFileSync(join(stagingCli, "antigravity-oauth-token"), "utf8")).toBe("new");
  });

  it("returns rename-failed when targetHome/.gemini/antigravity-cli is a symlink without touching the link target", () => {
    const root = makeRoot();
    const stagingHome = join(root, "staging-home");
    const targetHome = join(root, "target-home");
    const externalCli = join(root, "external-cli");
    const stagingCli = join(stagingHome, ".gemini", "antigravity-cli");
    mkdirSync(stagingCli, { recursive: true });
    mkdirSync(join(targetHome, ".gemini"), { recursive: true });
    mkdirSync(externalCli, { recursive: true });
    writeFileSync(join(stagingCli, "antigravity-oauth-token"), "new", "utf8");
    symlinkSync(externalCli, join(targetHome, ".gemini", "antigravity-cli"));

    const result = swapStagingTokensIntoHome({ stagingHome, targetHome });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("rename-failed");
    }
    expect(existsSync(join(externalCli, "antigravity-oauth-token"))).toBe(false);
    expect(readFileSync(join(stagingCli, "antigravity-oauth-token"), "utf8")).toBe("new");
  });
});
