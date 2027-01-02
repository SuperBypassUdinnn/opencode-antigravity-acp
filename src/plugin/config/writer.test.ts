// Purpose: Unit tests for the atomic config writer: v2 saves, legacy backups, concurrency, and output hygiene.
// Key Components: writeUserConfig and backupPrivateFile suites over temp dirs with a fake fs.
// Data & Logic Flow: Vitest suites exercise writeUserConfig and backupPrivateFile with temp dirs and fake fs, asserting backup size/SHA-256/mode, removed and preserved keys, single-backup behavior, concurrent-write serialization with distinct timestamps, and that emails/tokens never appear in results.
// Key Components: writeUserConfig, backupPrivateFile, OBSOLETE_CONFIG_KEYS

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import {
  backupPrivateFile,
  migrateUserConfigV2ToV3,
  migrateV2ConfigObject,
  OBSOLETE_CONFIG_KEYS,
  writeUserConfig,
} from "./writer";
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
  return join(join(home, ".local", "state", "opencode-antigravity-provider"), "legacy-backups");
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

describe("writeUserConfig normal v3 save", () => {
  it("writes a new v3 config with mode 0600 and creates no backup", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_sandbox: true, debug: true },
      reason: "settings-save",
      env,
    });

    expect(result.config.config_version).toBe(3);
    expect(result.config.acp_sandbox).toBe(true);
    expect(result.config.debug).toBe(true);
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual([]);
    expect(result.backup).toBeUndefined();
    expect(fileMode(configPath(dir))).toBe(0o600);
    expect(JSON.parse(readConfigRaw(dir))).toMatchObject({
      config_version: 3,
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
    expect(JSON.parse(readConfigRaw(dir)).config_version).toBe(3);
    const leftovers = readdirSync(dir).filter((name) => name.startsWith(".antigravity.json") && name !== "antigravity.json");
    expect(leftovers).toEqual([]);
  });

  it("preserves unknown keys from updates without a backup on an already clean v3 file", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 3, acp_sandbox: true });

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_idle_ms: 120000, custom_tool: "keep-me" },
      reason: "settings-save",
      env,
    });

    const content = JSON.parse(readConfigRaw(dir));
    expect(content.custom_tool).toBe("keep-me");
    expect(content.acp_idle_ms).toBe(120000);
    expect(content.config_version).toBe(3);
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual(["custom_tool"]);
    expect(result.backup).toBeUndefined();
    expect(backupFiles(home)).toEqual([]);
  });

  it("forces config_version to 3 on every write", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 3, acp_sandbox: true });

    const result = await writeUserConfig({
      directory: dir,
      updates: { config_version: 2 },
      reason: "explicit-migration",
      env,
    });

    expect(result.config.config_version).toBe(3);
    expect(JSON.parse(readConfigRaw(dir)).config_version).toBe(3);
    expect(result.backup).toBeUndefined();
  });

  it("removes optional keys when updated to null (JSON-RPC unset sentinel)", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);

    const setResult = await writeUserConfig({
      directory: dir,
      updates: { acp_thought_level: "high" },
      reason: "settings-save",
      env,
    });
    expect(setResult.config.acp_thought_level).toBe("high");
    expect(JSON.parse(readConfigRaw(dir)).acp_thought_level).toBe("high");

    const unsetResult = await writeUserConfig({
      directory: dir,
      updates: { acp_thought_level: null },
      reason: "settings-save",
      env,
    });
    const rawAfter = JSON.parse(readConfigRaw(dir)) as Record<string, unknown>;
    expect("acp_thought_level" in rawAfter).toBe(false);
    expect(unsetResult.config.acp_thought_level).toBeUndefined();
    expect(unsetResult.backup).toBeUndefined();
  });

  it("reverts a defaulted key to its schema default when updated to null", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 3, acp_idle_ms: 120000 });

    const result = await writeUserConfig({
      directory: dir,
      updates: { acp_idle_ms: null },
      reason: "settings-save",
      env,
    });
    expect(result.config.acp_idle_ms).toBe(600000);
    expect("acp_idle_ms" in (JSON.parse(readConfigRaw(dir)) as Record<string, unknown>)).toBe(false);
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
    expect(JSON.parse(readConfigRaw(dir))).toMatchObject({ config_version: 3, acp_sandbox: false });
    expect(result.removedKeys).toEqual([]);
    expect(result.preservedUnknownKeys).toEqual([]);
    expect(backupFiles(home)).toHaveLength(1);
  });

  it("backs up legacy-key content before replacing the file", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 3, log_dir: "/old/log/dir", auto_update: true, acp_sandbox: true });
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
    writeConfig(dir, { config_version: 3, totally_unknown_key: 1, acp_sandbox: true });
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

  it("makes only one backup and does not back up a subsequent clean v3 save", async () => {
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

describe("backupPrivateFile verification failure", () => {
  it("unlinks the orphan backup when size verification fails and never deletes a verified backup", async () => {
    const home = makeRoot();
    const configDir = join(home, ".config", "opencode");
    mkdirSync(configDir, { recursive: true });
    const sourcePath = join(configDir, "antigravity.json");
    const sourceBytes = Buffer.from('{"config_version": 2}', "utf-8");
    writeFileSync(sourcePath, sourceBytes, "utf-8");
    const backupsDir = resolvePluginPaths(injectedEnv(home)).backupsDir;

    // Fake fs whose verification re-read returns wrong-size bytes for the
    // backup path, forcing the size-mismatch branch (and orphan cleanup).
    const fakeFs: typeof fs = {
      ...fs,
      readFileSync: ((path: unknown) => {
        if (String(path) === sourcePath) {
          return sourceBytes;
        }
        return Buffer.from("wrong-size-bytes");
      }) as unknown as typeof fs.readFileSync,
    };

    await expect(
      backupPrivateFile(sourcePath, backupsDir, "label", new Date("2026-12-20T00:00:00Z"), fakeFs),
    ).rejects.toThrow(/size mismatch/);
    // The unverified orphan is gone; the backup directory is empty.
    expect(existsSync(backupsDir)).toBe(true);
    expect(readdirSync(backupsDir)).toEqual([]);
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

  it("rejects non-object JSON without overwriting or creating a backup", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    const env = injectedEnv(home);
    writeFileSync(configPath(dir), '["not","an","object"]', "utf-8");

    await expect(
      writeUserConfig({ directory: dir, updates: { acp_sandbox: true }, reason: "settings-save", env }),
    ).rejects.toThrow(/JSON object/);

    expect(readConfigRaw(dir)).toBe('["not","an","object"]');
    expect(backupFiles(home)).toEqual([]);
  });

  it("leaves the original untouched when final validation fails and creates no backup", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 3, acp_sandbox: true });

    await expect(
      writeUserConfig({ directory: dir, updates: { acp_idle_ms: "not-a-number" }, reason: "settings-save", env }),
    ).rejects.toThrow();

    expect(JSON.parse(readConfigRaw(dir))).toEqual({ config_version: 3, acp_sandbox: true });
    expect(backupFiles(home)).toEqual([]);
  });
});

describe("writeUserConfig concurrency", () => {
  it("serializes two concurrent writers without losing unknown keys", async () => {
    const home = makeRoot();
    const dir = join(home, ".config", "opencode");
    const env = injectedEnv(home);
    writeConfig(dir, { config_version: 3, my_unknown_a: 1, acp_sandbox: true });

    // Distinct `now` values keep the two timestamped backup names distinct
    // regardless of millisecond collision or serialization order.
    const nowB = new Date("2026-12-20T08:00:00.000Z");
    const nowC = new Date("2026-12-20T08:00:00.001Z");

    await Promise.all([
      writeUserConfig({ directory: dir, updates: { my_unknown_b: 2 }, reason: "settings-save", env, now: nowB }),
      writeUserConfig({ directory: dir, updates: { my_unknown_c: 3 }, reason: "settings-save", env, now: nowC }),
    ]);

    const content = JSON.parse(readConfigRaw(dir));
    expect(content.my_unknown_a).toBe(1);
    expect(content.my_unknown_b).toBe(2);
    expect(content.my_unknown_c).toBe(3);
    expect(content.acp_sandbox).toBe(true);
    expect(content.config_version).toBe(3);
    // Each serialized rewrite of unknown-key content creates its own backup;
    // distinct `now` values make the filenames deterministic.
    const backups = backupFiles(home);
    expect(backups).toHaveLength(2);
    expect(new Set(backups).size).toBe(2);
    for (const name of backups) {
      expect(name).toMatch(/^settings-save-.*\.bak$/);
    }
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
      access_token: "5d4896a36d531e6681027b5a",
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
    expect(output).not.toContain("50a00efb1bae8c5e12359f");
    expect(result.config).not.toHaveProperty("account_email");
    expect(result.config).not.toHaveProperty("access_token");
  });
});

describe("OBSOLETE_CONFIG_KEYS v3 additions", () => {
  it("includes max_profiles, builtin_profile_name, and acp_footer_show_profile", () => {
    expect(OBSOLETE_CONFIG_KEYS.has("max_profiles")).toBe(true)
    expect(OBSOLETE_CONFIG_KEYS.has("builtin_profile_name")).toBe(true)
    expect(OBSOLETE_CONFIG_KEYS.has("acp_footer_show_profile")).toBe(true)
  })
})

describe("migrateV2ConfigObject", () => {
  it("returns migrated: false for already-v3 config without changing keys", () => {
    const raw = { config_version: 3, accounts: { a: { home: "/a" } }, default_account: "a" }
    const result = migrateV2ConfigObject(raw)
    expect(result.migrated).toBe(false)
    expect(result.removedKeys).toEqual([])
    expect(result.config).toEqual(raw)
  })

  it("migrates v2 profiles, aliases default to legacy builtin_profile_name, drops retired keys, and keeps unknown keys", () => {
    const raw = {
      config_version: 2,
      profiles: { work: { home: "/w" } },
      default_profile: "default",
      builtin_profile_name: "main",
      max_profiles: 5,
      acp_footer_show_profile: false,
      third_party_key: "keep",
    }
    const result = migrateV2ConfigObject(raw, {
      builtinHome: "/builtin/home",
      includeBuiltin: true,
    })
    expect(result.migrated).toBe(true)
    expect(result.removedKeys).toEqual([
      "acp_footer_show_profile",
      "builtin_profile_name",
      "max_profiles",
    ])
    expect(result.config).toEqual({
      config_version: 3,
      accounts: {
        work: { home: "/w" },
        main: { home: "/builtin/home" },
      },
      default_account: "main",
      third_party_key: "keep",
    })
  })

  it("sets default_account to empty string when accounts is empty after migration", () => {
    const result = migrateV2ConfigObject({
      config_version: 2,
      profiles: {},
      default_profile: "default",
    })
    expect(result.migrated).toBe(true)
    expect(result.config.accounts).toEqual({})
    expect(result.config.default_account).toBe("")
  })
})

describe("migrateUserConfigV2ToV3", () => {
  it("returns migrated: false when config file does not exist", async () => {
    const home = makeRoot()
    const dir = join(home, ".config", "opencode")
    const result = await migrateUserConfigV2ToV3({ directory: dir, env: injectedEnv(home) })
    expect(result).toEqual({ migrated: false, removedKeys: [], path: configPath(dir) })
    expect(existsSync(configPath(dir))).toBe(false)
  })

  it("refuses invalid JSON without overwriting or creating an empty config", async () => {
    const home = makeRoot()
    const dir = join(home, ".config", "opencode")
    mkdirSync(dir, { recursive: true })
    writeFileSync(configPath(dir), "{not-json", "utf-8")

    await expect(
      migrateUserConfigV2ToV3({ directory: dir, env: injectedEnv(home) }),
    ).rejects.toThrow(/invalid JSON/i)
    expect(readConfigRaw(dir)).toBe("{not-json")
    expect(backupFiles(home)).toEqual([])
  })

  it("skips already-v3 files idempotently without creating a backup", async () => {
    const home = makeRoot()
    const dir = join(home, ".config", "opencode")
    writeConfig(dir, { config_version: 3, accounts: {}, default_account: "" })

    const result = await migrateUserConfigV2ToV3({ directory: dir, env: injectedEnv(home) })
    expect(result.migrated).toBe(false)
    expect(result.backup).toBeUndefined()
    expect(result.removedKeys).toEqual([])
    expect(backupFiles(home)).toEqual([])
  })

  it("creates a mode 0600 backup in a mode 0700 dir, writes v3 atomically, and preserves unknown keys", async () => {
    const home = makeRoot()
    const dir = join(home, ".config", "opencode")
    const env = injectedEnv(home)
    writeConfig(dir, {
      config_version: 2,
      profiles: { "free-tier": { home: "/ft" } },
      default_profile: "default",
      builtin_profile_name: "system",
      max_profiles: 5,
      acp_footer_show_profile: true,
      custom_flag: "preserve-me",
    })
    const originalHash = sha256OfFile(configPath(dir))

    const result = await migrateUserConfigV2ToV3({
      directory: dir,
      env,
      resolveBuiltinHome: (name) => ({ home: `/derived/${name}`, include: true }),
    })

    expect(result.migrated).toBe(true)
    expect(result.backup).toBeDefined()
    expect(sha256OfFile(result.backup!.path)).toBe(originalHash)
    expect(fileMode(result.backup!.path)).toBe(0o600)
    expect(fileMode(backupsDirFor(home))).toBe(0o700)
    expect(fileMode(configPath(dir))).toBe(0o600)
    expect(result.removedKeys).toEqual([
      "acp_footer_show_profile",
      "builtin_profile_name",
      "max_profiles",
    ])
    const written = JSON.parse(readConfigRaw(dir))
    expect(written).toEqual({
      config_version: 3,
      accounts: {
        "free-tier": { home: "/ft" },
        system: { home: "/derived/system" },
      },
      default_account: "system",
      custom_flag: "preserve-me",
    })
  })
})
