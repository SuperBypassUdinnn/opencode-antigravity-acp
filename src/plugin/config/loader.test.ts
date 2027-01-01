// Purpose: Unit tests for the v2 config loader covering path resolution, defaults, merge order, per-key validation, profile diagnostics, and the loadConfig wrapper.
// Data & Logic Flow: Vitest suites drive loadConfigState/loadConfig with temp-dir configs and injected env, asserting config, usability, diagnostics, provenance, ignored keys, and source versions.
// Key Components: config paths, loadConfigState with no config files, merge order, user-only keys, fail-soft validation, invalid JSON, unknown/legacy keys, profile diagnostics, provenance, loadConfig wrapper

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import {
  type ConfigDiagnostic,
  type LoadedConfig,
  loadConfig,
  loadConfigState,
  getProjectConfigPath,
  getUserConfigPath,
} from "./loader";
import { DEFAULT_CONFIG } from "./schema";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-loader-test-"));
  roots.push(root);
  return root;
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function writeConfig(path: string, value: unknown): void {
  ensureDir(join(path, ".."));
  writeFileSync(path, JSON.stringify(value), "utf-8");
}

function injectedEnv(home: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return { HOME: home, ...extra } as NodeJS.ProcessEnv;
}

function diagnosticsByCode(loaded: LoadedConfig, code: LoadedConfig["diagnostics"][number]["code"]): ConfigDiagnostic[] {
  return loaded.diagnostics.filter((d) => d.code === code);
}

describe("config paths", () => {
  it("getUserConfigPath resolves from injected XDG_CONFIG_HOME", () => {
    const home = makeRoot();
    const xdg = join(home, "xdg-config");
    expect(getUserConfigPath(injectedEnv(home, { XDG_CONFIG_HOME: xdg }))).toBe(
      join(xdg, "opencode", "antigravity.json"),
    );
  });

  it("getUserConfigPath resolves from injected HOME with fallback to .config/opencode", () => {
    const home = makeRoot();
    expect(getUserConfigPath(injectedEnv(home))).toBe(
      join(home, ".config", "opencode", "antigravity.json"),
    );
  });

  it("getUserConfigPath honors injected OPENCODE_CONFIG_DIR", () => {
    const home = makeRoot();
    const configDir = join(home, "config-dir");
    expect(getUserConfigPath(injectedEnv(home, { OPENCODE_CONFIG_DIR: configDir }))).toBe(
      join(configDir, "antigravity.json"),
    );
  });

  it("getUserConfigPath never mutates process.env.HOME", () => {
    const original = process.env.HOME;
    const home = makeRoot();
    const path = getUserConfigPath(injectedEnv(home));
    expect(path).toContain("antigravity.json");
    expect(process.env.HOME).toBe(original);
    loadConfigState(makeRoot(), injectedEnv(home));
    expect(process.env.HOME).toBe(original);
  });

  it("getProjectConfigPath resolves under the project directory", () => {
    const directory = makeRoot();
    expect(getProjectConfigPath(directory)).toBe(join(directory, ".opencode", "antigravity.json"));
  });
});

describe("loadConfigState with no config files", () => {
  it("returns defaults, is usable, and reports no diagnostics", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    const userPath = getUserConfigPath(env);
    const projectPath = getProjectConfigPath(root);

    const loaded = loadConfigState(root, env);

    expect(loaded.config).toEqual(DEFAULT_CONFIG);
    expect(loaded.usable).toBe(true);
    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.ignoredKeys).toEqual([]);
    expect(loaded.provenance).toEqual({
      ...Object.fromEntries(Object.keys(DEFAULT_CONFIG).map((key) => [key, "default"])),
      acp_thought_level: "default",
    } as LoadedConfig["provenance"]);
    expect(loaded.sources).toEqual({
      user: { scope: "user", path: userPath, exists: false },
      project: { scope: "project", path: projectPath, exists: false },
    });
  });
});

describe("user config merge order", () => {
  it("applies user values over defaults and records user provenance", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    writeConfig(getUserConfigPath(env), { debug: true, acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.debug).toBe(true);
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(loaded.config.acp_idle_ms).toBe(600000);
    expect(loaded.provenance.debug).toBe("user");
    expect(loaded.provenance.acp_sandbox).toBe("user");
    expect(loaded.provenance.agy_path).toBe("default");
    expect(loaded.diagnostics).toEqual([]);
  });

  it("project config overrides user config for shared keys", () => {
    const root = makeRoot();
    const home = makeRoot();
    const env = injectedEnv(home);
    writeConfig(getUserConfigPath(env), { acp_sandbox: true, debug: true });
    writeConfig(getProjectConfigPath(root), { acp_sandbox: false, acp_idle_ms: 120000 });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.acp_sandbox).toBe(false);
    expect(loaded.config.acp_idle_ms).toBe(120000);
    expect(loaded.config.debug).toBe(true);
    expect(loaded.provenance.acp_sandbox).toBe("project");
    expect(loaded.provenance.acp_idle_ms).toBe("project");
    expect(loaded.provenance.debug).toBe("user");
  });

  it("records config_version from the user file as the source version", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    writeConfig(getUserConfigPath(env), { config_version: 3 });

    const loaded = loadConfigState(root, env);

    expect(loaded.sources.user.exists).toBe(true);
    expect(loaded.sources.user.version).toBe(3);
    expect(loaded.config.config_version).toBe(3);
  });

  it("projects a v2 user config in memory as v3 fail-open with a warning diagnostic", () => {
    const root = makeRoot()
    const env = injectedEnv(root)
    const userPath = getUserConfigPath(env)
    writeConfig(userPath, {
      config_version: 2,
      profiles: { work: { home: "/w" } },
      default_profile: "work",
      builtin_profile_name: "system",
      max_profiles: 5,
      acp_footer_show_profile: true,
      acp_sandbox: true,
    })

    const loaded = loadConfigState(root, env)

    expect(loaded.usable).toBe(true)
    expect(loaded.sources.user.version).toBe(2)
    expect(loaded.config.config_version).toBe(3)
    expect(loaded.config.accounts).toEqual({ work: { home: "/w" } })
    expect(loaded.config.default_account).toBe("work")
    expect(loaded.config.acp_sandbox).toBe(true)
    expect(loaded.diagnostics.some((d) => d.severity === "warning" && d.source === "user")).toBe(true)
    expect(diagnosticsByCode(loaded, "invalid-profile-reference")).toEqual([])
  })
});

describe("project config user-only keys", () => {
  it("ignores a user-only key from the project while applying a shared project key", () => {
    const root = makeRoot();
    const home = makeRoot();
    const env = injectedEnv(home);
    const projectPath = getProjectConfigPath(root);
    writeConfig(getUserConfigPath(env), {});
    writeConfig(projectPath, { accounts: { "my-account": { home: "/p" } }, acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(loaded.config.accounts).toEqual({});
    expect(loaded.provenance.accounts).toBe("default");
    expect(loaded.provenance.acp_sandbox).toBe("project");

    const ignored = diagnosticsByCode(loaded, "user-only-ignored");
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatchObject({
      severity: "warning",
      code: "user-only-ignored",
      key: "accounts",
      source: "project",
      path: projectPath,
    });
    expect(loaded.ignoredKeys).toHaveLength(1);
    expect(loaded.ignoredKeys[0]).toMatchObject({
      key: "accounts",
      source: "project",
      path: projectPath,
      reason: expect.stringContaining("user-only"),
    });
  });

  it("reports user-only keys even when the project value is invalid", () => {
    const root = makeRoot();
    const env = injectedEnv(makeRoot());
    const projectPath = getProjectConfigPath(root);
    writeConfig(projectPath, { accounts: "not-an-object", acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.config.acp_sandbox).toBe(true);
    expect(diagnosticsByCode(loaded, "user-only-ignored")).toHaveLength(1);
    expect(diagnosticsByCode(loaded, "invalid-value")).toHaveLength(0);
    expect(loaded.ignoredKeys).toHaveLength(1);
  });
});

describe("per-key fail-soft validation", () => {
  it("falls back to the schema default for one invalid key without dropping valid siblings", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    const userPath = getUserConfigPath(env);
    writeConfig(userPath, { debug: "not-a-boolean", acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.debug).toBe(false);
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(loaded.provenance.debug).toBe("default");
    expect(loaded.provenance.acp_sandbox).toBe("user");

    const invalid = diagnosticsByCode(loaded, "invalid-value");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toMatchObject({
      severity: "warning",
      code: "invalid-value",
      key: "debug",
      source: "user",
      path: userPath,
      message: expect.stringContaining("debug"),
    });
  });

  it("reports retired v2 keys as legacy-key while keeping sibling keys", () => {
    const root = makeRoot()
    const env = injectedEnv(root)
    writeConfig(getUserConfigPath(env), {
      config_version: 3,
      max_profiles: 5,
      builtin_profile_name: "system",
      acp_footer_show_profile: true,
      acp_sandbox: true,
    })

    const loaded = loadConfigState(root, env)

    expect(loaded.usable).toBe(true)
    expect(loaded.config.acp_sandbox).toBe(true)
    expect(diagnosticsByCode(loaded, "legacy-key").map((d) => d.key).sort()).toEqual([
      "acp_footer_show_profile",
      "builtin_profile_name",
      "max_profiles",
    ])
  })

  it("treats an unreadable existing file as unusable", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    const userPath = getUserConfigPath(env);
    // A directory at the config path exists but cannot be read as a file.
    mkdirSync(userPath, { recursive: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(false);
    expect(loaded.config).toEqual(DEFAULT_CONFIG);
    expect(loaded.sources.user.exists).toBe(true);
    expect(diagnosticsByCode(loaded, "invalid-json")).toHaveLength(1);
    expect(diagnosticsByCode(loaded, "invalid-json")[0]?.severity).toBe("error");
    expect(diagnosticsByCode(loaded, "invalid-json")[0]?.source).toBe("user");
  });
});

describe("invalid JSON", () => {
  it("sets usable to false, returns defaults, and reports invalid-json", () => {
    const root = makeRoot();
    const home = makeRoot();
    const env = injectedEnv(home);
    const userPath = getUserConfigPath(env);
    const projectPath = getProjectConfigPath(root);
    ensureDir(join(userPath, ".."));
    writeFileSync(userPath, "{broken", "utf-8");
    writeConfig(projectPath, { acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(false);
    expect(loaded.config).toEqual({ ...DEFAULT_CONFIG, acp_sandbox: true });
    expect(diagnosticsByCode(loaded, "invalid-json")).toHaveLength(1);
    expect(diagnosticsByCode(loaded, "invalid-json")[0]).toMatchObject({
      severity: "error",
      code: "invalid-json",
      source: "user",
      path: userPath,
    });
  });

  it("keeps user values usable when the project file has invalid JSON", () => {
    const root = makeRoot();
    const home = makeRoot();
    const env = injectedEnv(home);
    const projectPath = getProjectConfigPath(root);
    writeConfig(getUserConfigPath(env), { debug: true });
    ensureDir(join(projectPath, ".."));
    writeFileSync(projectPath, "{broken", "utf-8");

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(false);
    expect(loaded.config.debug).toBe(true);
    expect(diagnosticsByCode(loaded, "invalid-json")[0]?.source).toBe("project");
    expect(diagnosticsByCode(loaded, "invalid-json")[0]?.path).toBe(projectPath);
  });
});

describe("unknown and legacy keys", () => {
  it("reports and ignores unknown keys while applying valid keys", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    const userPath = getUserConfigPath(env);
    writeConfig(userPath, { totally_unknown_key: 1, another_one: "x", acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(loaded.config).not.toHaveProperty("totally_unknown_key");
    expect(loaded.config).not.toHaveProperty("another_one");

    const unknown = diagnosticsByCode(loaded, "unknown-key");
    expect(unknown).toHaveLength(2);
    expect(unknown.map((d) => d.key).sort()).toEqual(["another_one", "totally_unknown_key"]);
    expect(unknown[0]!.source).toBe("user");
    expect(unknown[0]!.path).toBe(userPath);

    expect(loaded.ignoredKeys).toHaveLength(2);
    expect(loaded.ignoredKeys.map((k) => k.key).sort()).toEqual(["another_one", "totally_unknown_key"]);
    expect(loaded.ignoredKeys[0]?.reason).toBeDefined();
  });

  it("reports and ignores legacy keys while applying valid keys", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    const userPath = getUserConfigPath(env);
    writeConfig(userPath, { log_dir: "/some/log/dir", auto_update: true, acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(loaded.config).not.toHaveProperty("log_dir");
    expect(loaded.config).not.toHaveProperty("auto_update");

    const legacy = diagnosticsByCode(loaded, "legacy-key");
    expect(legacy.map((d) => d.key).sort()).toEqual(["auto_update", "log_dir"]);
    expect(legacy.every((d) => d.source === "user" && d.path === userPath)).toBe(true);

    expect(loaded.ignoredKeys.map((k) => k.key).sort()).toEqual(["auto_update", "log_dir"]);
    expect(loaded.ignoredKeys.every((k) => k.reason.includes("obsolete"))).toBe(true);
  });

  it("ignores the optional root $schema metadata without reporting unknown-key", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    writeConfig(getUserConfigPath(env), { "$schema": "https://example.com/schema.json", acp_sandbox: true });

    const loaded = loadConfigState(root, env);

    expect(loaded.usable).toBe(true);
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(diagnosticsByCode(loaded, "unknown-key")).toEqual([]);
    expect(diagnosticsByCode(loaded, "legacy-key")).toEqual([]);
  });
});

describe("cross-field account diagnostics", () => {
  it("reports invalid-profile-reference when default_account names a missing account", () => {
    const root = makeRoot()
    const env = injectedEnv(root)
    const userPath = getUserConfigPath(env)
    writeConfig(userPath, { config_version: 3, default_account: "ghost", accounts: {} })

    const loaded = loadConfigState(root, env)

    expect(loaded.usable).toBe(true)
    expect(loaded.config.default_account).toBe("ghost")
    const refs = diagnosticsByCode(loaded, "invalid-profile-reference")
    expect(refs).toHaveLength(1)
    expect(refs[0]).toMatchObject({
      severity: "warning",
      code: "invalid-profile-reference",
      key: "default_account",
      source: "user",
      path: userPath,
      message: expect.stringContaining("ghost"),
    })
  })

  it("allows empty default_account when accounts is empty", () => {
    const root = makeRoot()
    const env = injectedEnv(root)
    writeConfig(getUserConfigPath(env), { config_version: 3, default_account: "", accounts: {} })

    const loaded = loadConfigState(root, env)

    expect(loaded.usable).toBe(true)
    expect(diagnosticsByCode(loaded, "invalid-profile-reference")).toEqual([])
  })

  it("allows more than 10 accounts with no profile-limit-exceeded diagnostic", () => {
    const root = makeRoot()
    const env = injectedEnv(root)
    const accounts: Record<string, { home: string }> = {}
    for (let i = 0; i < 12; i++) {
      accounts[`acct-${i}`] = { home: `/acct-${i}` }
    }
    writeConfig(getUserConfigPath(env), {
      config_version: 3,
      default_account: "acct-0",
      accounts,
    })

    const loaded = loadConfigState(root, env)

    expect(loaded.usable).toBe(true)
    expect(Object.keys(loaded.config.accounts)).toHaveLength(12)
    expect(diagnosticsByCode(loaded, "invalid-profile-reference")).toEqual([])
    expect(loaded.diagnostics).toEqual([])
  })
})

describe("provenance per winning key", () => {
  it("records default, user, and project provenance for the winning value of each key", () => {
    const root = makeRoot();
    const home = makeRoot();
    const env = injectedEnv(home);
    writeConfig(getUserConfigPath(env), { debug: true, acp_sandbox: true });
    writeConfig(getProjectConfigPath(root), { debug: false, acp_idle_ms: 900000 });

    const loaded = loadConfigState(root, env);

    expect(loaded.config.debug).toBe(false);
    expect(loaded.provenance.debug).toBe("project");
    expect(loaded.config.acp_sandbox).toBe(true);
    expect(loaded.provenance.acp_sandbox).toBe("user");
    expect(loaded.config.acp_idle_ms).toBe(900000);
    expect(loaded.provenance.acp_idle_ms).toBe("project");
    expect(loaded.provenance.agy_path).toBe("default");
    expect(loaded.provenance.default_account).toBe("default");
  });

  it("keeps user provenance for a user-only key that the project also sets", () => {
    const root = makeRoot();
    const home = makeRoot();
    const env = injectedEnv(home);
    writeConfig(getUserConfigPath(env), { config_version: 3, default_account: "a", accounts: { a: { home: "/a" } } });
    writeConfig(getProjectConfigPath(root), { default_account: "b" });

    const loaded = loadConfigState(root, env);

    expect(loaded.config.default_account).toBe("a");
    expect(loaded.provenance.default_account).toBe("user");
    expect(diagnosticsByCode(loaded, "user-only-ignored")[0]?.key).toBe("default_account");
  });
});

describe("loadConfig convenience wrapper", () => {
  it("returns the loaded config object", () => {
    const root = makeRoot();
    const env = injectedEnv(root);
    writeConfig(getUserConfigPath(env), { acp_sandbox: true });

    const config = loadConfig(root, env);

    expect(config.acp_sandbox).toBe(true);
    expect(config.agy_path).toBe("agy");
  });
});
