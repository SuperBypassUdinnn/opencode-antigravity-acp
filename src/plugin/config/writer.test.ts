import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { writeUserConfig } from "./writer";
import { resolvePluginPaths } from "../paths";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-writer-test-"));
  roots.push(root);
  return root;
}

function injectedEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home } as NodeJS.ProcessEnv;
}

function configPath(dir: string): string {
  return join(dir, "antigravity.json");
}

function backupsDirFor(home: string): string {
  return join(join(home, ".local", "state", "opencode-antigravity-acp"), "legacy-backups");
}

function writeConfig(dir: string, value: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath(dir), JSON.stringify(value), "utf-8");
}

function readConfigRaw(dir: string): string {
  return readFileSync(configPath(dir), "utf-8");
}

function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

function sha256OfBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256OfFile(path: string): string {
  return sha256OfBuffer(readFileSync(path));
}

function backupFiles(home: string): string[] {
  const dir = backupsDirFor(home);
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe("writeUserConfig normal v2 save", () => {
  it("writes a new v2 config with mode 0600 and creates no backup", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_sandbox: true, debug: true },
      reason: "settings-save",
      env,
    });

    expect(result.config.config_version).toBe(2);
    expect(result.config.acp_sandbox).toBe(true);
    expect(result.config.debug).toBe(true);
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual([]);
    expect(result.backup).toBeUndefined();
    expect(fileMode(configPath(dir))).toBe(0o600);
    expect(JSON.parse(readConfigRaw(dir))).toMatchObject({
      config_version: 2,
      acp_sandbox: true,
      debug: true,
    });
    expect(backupFiles(home)).toEqual([]);
  });

  it("creates the config directory when missing and writes atomically", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode", "nested");
    const env = injectedEnv(home);

    await writeUserConfig({
      directory: dir,
      updates: { acp_sandbox: true },
      reason: "settings-save",
      env,
    });

    expect(fileMode(configPath(dir))).toBe(0o600);
    expect(JSON.parse(readConfigRaw(dir)).config_version).toBe(2);
    const leftovers = readdirSync(dir).filter((name) => name.startsWith(".antigravity.json") && name !== "antigravity.json");
    expect(leftovers).toEqual([]);
  });

  it("preserves unknown keys from updates without a backup on an already clean v2 file", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, acp_sandbox: true });

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_idle_ms: 120000, custom_tool: "keep-me" },
      reason: "settings-save",
      env,
    });

    const content = JSON.parse(readConfigRaw(dir));
    expect(content.custom_tool).toBe("keep-me");
    expect(content.acp_idle_ms).toBe(120000);
    expect(content.config_version).toBe(2);
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual(["custom_tool"]);
    expect(result.backup).toBeUndefined();
    expect(backupFiles(home)).toEqual([]);
  });

  it("forces config_version to 2 on every write", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, acp_sandbox: true });

    const result = await writeUserConfig({
      directory: dir,
      updates: { config_version: 1 },
      reason: "explicit-migration",
      env,
    });

    expect(result.config.config_version).toBe(2);
    expect(JSON.parse(readConfigRaw(dir)).config_version).toBe(2);
    expect(result.backup).toBeUndefined();
  });
});

describe("writeUserConfig backup before legacy rewrite", () => {
  it("backs up v1 content (no config_version) before replacing the file", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    const original = JSON.stringify({ acp_sandbox: true });
    writeConfig(dir, { acp_sandbox: true });
    const originalHash = sha256OfBuffer(Buffer.from(original, "utf-8"));
    const originalSize = Buffer.byteLength(original, "utf-8");

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_sandbox: false },
      reason: "explicit-migration",
      env,
    });

    expect(result.backup).toBeDefined();
    expect(result.backup!.size).toBe(originalSize);
    expect(sha256OfFile(result.backup!.path)).toBe(originalHash);
    expect(fileMode(result.backup!.path)).toBe(0o600);
    expect(fileMode(backupsDirFor(home))).toBe(0o700);
    expect(JSON.parse(readConfigRaw(dir))).toMatchObject({ config_version: 2, acp_sandbox: false });
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual([]);
    expect(backupFiles(home)).toHaveLength(1);
  });

  it("backs up legacy-key content before replacing the file", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, log_dir: "/old/log/dir", auto_update: true, acp_sandbox: true });
    const originalHash = sha256OfFile(configPath(dir));
    const originalSize = statSync(configPath(dir)).size;

    const result = await writeUserConfig({
      directory: dir,
      updates: { debug: true },
      reason: "settings-save",
      env,
    });

    expect(result.backup).toBeDefined();
    expect(result.backup!.size).toBe(originalSize);
    expect(sha256OfFile(result.backup!.path)).toBe(originalHash);
    expect(fileMode(result.backup!.path)).toBe(0o600);
    expect(fileMode(backupsDirFor(home))).toBe(0o700);
    const content = JSON.parse(readConfigRaw(dir));
    expect(content.log_dir).toBeUndefined();
    expect(content.auto_update).toBeUndefined();
    expect(content.debug).toBe(true);
    expect(result.removedKeys.sort()).toEqual(["auto_update", "log_dir"]);
    expect(result.preservedUnknownKeys).toEqual([]);
    expect(backupFiles(home)).toHaveLength(1);
  });

  it("backs up unknown-key content while preserving the unknown keys", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, totally_unknown_key: 1, acp_sandbox: true });
    const originalHash = sha256OfFile(configPath(dir));

    const result = await writeUserConfig({
      directory: dir,
      updates: { debug: true },
      reason: "settings-save",
      env,
    });

    expect(result.backup).toBeDefined();
    expect(sha256OfFile(result.backup!.path)).toBe(originalHash);
    expect(fileMode(result.backup!.path)).toBe(0o600);
    const content = JSON.parse(readConfigRaw(dir));
    expect(content.totally_unknown_key).toBe(1);
    expect(content.debug).toBe(true);
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual(["totally_unknown_key"]);
    expect(backupFiles(home)).toHaveLength(1);
  });

  it("makes only one backup and does not back up a subsequent clean v2 save", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, web_search: true });
    const first = await writeUserConfig({
        directory: dir,
        updates: { acp_sandbox: true },
        reason: "explicit-migration",
        env,
      });
      expect(first.backup).toBeDefined();

      const second = await writeUserConfig({
        directory: dir,
        updates: { debug: true },
        reason: "settings-save",
        env,
      });
      expect(second.backup).toBeUndefined();
      expect(JSON.parse(readConfigRaw(dir)).debug).toBe(true);
      expect(JSON.parse(readConfigRaw(dir)).web_search).toBeUndefined();
      expect(backupFiles(home)).toHaveLength(1);
    });

  it("names backups with the reason label and a timestamp", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, web_search: true });

    const result = await writeUserConfig({
      directory: dir,
      updates: {},
      reason: "explicit-migration",
      env,
    });

    const files = backupFiles(home);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^explicit-migration-.*\.bak$/);
    expect(result.backup!.path).toBe(join(backupsDirFor(home), files[0]!));
  });
});

describe("writeUserConfig failure preservation", () => {
  it("leaves an invalid-JSON original untouched and creates no backup", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    const env = injectedEnv(home);
    writeFileSync(configPath(dir), "{broken", "utf-8");

    await expect(
      writeUserConfig({ directory: dir, updates: { acp_sandbox: true }, reason: "settings-save", env }),
    ).rejects.toThrow();

    expect(readConfigRaw(dir)).toBe("{broken");
    expect(backupFiles(home)).toEqual([]);
  });

  it("leaves the original untouched when final validation fails and creates no backup", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, acp_sandbox: true });

    await expect(
      writeUserConfig({ directory: dir, updates: { max_profiles: "not-a-number" }, reason: "settings-save", env }),
    ).rejects.toThrow();

    expect(JSON.parse(readConfigRaw(dir))).toEqual({ config_version: 2, acp_sandbox: true });
    expect(backupFiles(home)).toEqual([]);
  });
});

describe("writeUserConfig concurrency", () => {
  it("serializes two concurrent writers without losing unknown keys", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 2, my_unknown_a: 1, acp_sandbox: true });

    await Promise.all([
      writeUserConfig({ directory: dir, updates: { my_unknown_b: 2 }, reason: "settings-save", env }),
      writeUserConfig({ directory: dir, updates: { my_unknown_c: 3 }, reason: "settings-save", env }),
    ]);

    const content = JSON.parse(readConfigRaw(dir));
    expect(content.my_unknown_a).toBe(1);
    expect(content.my_unknown_b).toBe(2);
    expect(content.my_unknown_c).toBe(3);
    expect(content.acp_sandbox).toBe(true);
    expect(content.config_version).toBe(2);
    // The first serialized rewrite of unknown-key content backs up once.
    expect(backupFiles(home)).toHaveLength(1);
  });
});

describe("writeUserConfig output hygiene", () => {
  it("never includes account emails or tokens in the result", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, {
      config_version: 2,
      account_email: "user@example.com",
      access_token: "secret-token-value",
      acp_sandbox: true,
    });

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_sandbox: false },
      reason: "settings-save",
      env,
    });

    const output = JSON.stringify(result);
    expect(output).not.toContain("user@example.com");
    expect(output).not.toContain("secret-token-value");
    expect(result.config).not.toHaveProperty("account_email");
    expect(result.config).not.toHaveProperty("access_token");
  });
});
