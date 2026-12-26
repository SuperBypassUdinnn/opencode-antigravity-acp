// Purpose: Unit tests for src/plugin/profiles/home.ts covering prepareNamedProfileHome validation, ownership markers, removal, and ensureAuxHome behavior.
// Data & Logic Flow: vitest suites create temp roots and PluginPaths, call the home functions, and assert plugin/user ownership, error codes, marker files, and mode 0700.
// Key Components: prepareNamedProfileHome, validateCustomHome, inspectProfileOwnership, removeProfileHome, ensureAuxHome, PreparedProfileHome

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import type { PluginPaths } from "../paths";
import {
  ensureAuxHome,
  inspectProfileOwnership,
  prepareNamedProfileHome,
  removeProfileHome,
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
  it("creates a plugin-owned managed home with mode 0700 and an owner marker", async () => {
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

    const home = join(paths.profilesDir, "alpha", "home");
    expect(result.value.home).toBe(home);
    expect(result.value.ownership).toBe("plugin");
    expect(result.value.created).toBe(true);
    expect((statSync(home).mode & 0o777)).toBe(0o700);

    const marker = JSON.parse(readFileSync(join(home, ".opencode-antigravity-acp-owner.json"), "utf8"));
    expect(marker).toEqual({ version: 1, profileId: "alpha" });
  });

  it("does not recreate an existing managed home", async () => {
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

    expect(second.value.created).toBe(false);
    expect(second.value.ownership).toBe("plugin");
    expect(second.value.home).toBe(first.value.home);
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
    expect(existsSync(join(customHome, ".opencode-antigravity-acp-owner.json"))).toBe(false);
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
    expect(existsSync(join(customHome, ".opencode-antigravity-acp-owner.json"))).toBe(false);
  });
});

describe("inspectProfileOwnership", () => {
  it("reports plugin ownership for a valid marker with a matching id", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8");

    expect(await inspectProfileOwnership(home, "alpha")).toBe("plugin");
  });

  it("reports user ownership for a marker belonging to another profile", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 1, profileId: "beta" }), "utf8");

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
    writeFileSync(join(home, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8");
    writeFileSync(join(home, "secret.txt"), "token", "utf8");

    expect(await removeProfileHome(home, "alpha")).toBe("removed");
    expect(existsSync(home)).toBe(false);
  });

  it("retains a directory marked for another profile", async () => {
    const root = makeRoot();
    const home = join(root, "managed");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 1, profileId: "beta" }), "utf8");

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

describe("ensureAuxHome", () => {
  it("creates aux-home under an existing profile home with mode 0700", async () => {
    const root = makeRoot();
    const profileHome = join(root, "profile-home");
    mkdirSync(profileHome, { recursive: true });

    const auxHome = await ensureAuxHome(profileHome);

    expect(auxHome).toBe(join(profileHome, "aux-home"));
    expect(statSync(auxHome).isDirectory()).toBe(true);
    expect(statSync(auxHome).mode & 0o777).toBe(0o700);
  });

  it("does not create a missing profile home", async () => {
    const profileHome = join(makeRoot(), "missing-profile-home");

    await expect(ensureAuxHome(profileHome)).rejects.toThrow();
    expect(existsSync(profileHome)).toBe(false);
  });
});
