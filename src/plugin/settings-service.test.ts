// Purpose: Unit tests for SettingsService list, save, and migrate: provenance, backups, and key migration.
// Key Components: SettingsService list/save/migrate suites with OPENCODE_CONFIG_DIR pinned to temp dirs.
// Data & Logic Flow: Vitest suites use isolated temp dirs with OPENCODE_CONFIG_DIR pinned, exercise list/save/migrate through a real SettingsService with writeUserConfig writing to disk, and assert settings views, result codes, written config contents, backup counts, and restart-pending keys.
// Key Components: SettingsService, createFixture, SettingsService.list/save/migrate

/**
 * Settings service tests (Task 13).
 *
 * Isolated temp directories; the loader's user config path is pinned through
 * OPENCODE_CONFIG_DIR so the real HOME is never touched. writeUserConfig is
 * exercised for real (atomic writes, backups, obsolete-key removal).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG, SETTINGS, type AntigravityConfig, type SettingKey } from "./config/registry";
import { writeUserConfig } from "./config/writer";
import { SettingsService } from "./settings-service";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-settings-test-"));
  roots.push(root);
  return root;
}

interface Fixture {
  root: string;
  configDir: string;
  directory: string;
  env: NodeJS.ProcessEnv & { HOME: string };
  writeConfig: (config: Record<string, unknown>) => void;
  readConfig: () => AntigravityConfig;
  newService: () => SettingsService;
  restartPendingKeys: string[];
}

function createFixture(): Fixture {
  const root = makeRoot();
  const configDir = join(root, "config");
  const directory = join(root, "project");
  const home = join(root, "home");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(directory, { recursive: true });
  mkdirSync(home, { recursive: true });
  // Pin the loader's user config path to the temp dir; never touch real HOME.
  const env = { HOME: home, OPENCODE_CONFIG_DIR: configDir } as NodeJS.ProcessEnv & { HOME: string };

  let stored: Record<string, unknown> = { ...DEFAULT_CONFIG };
  const configPath = join(configDir, "antigravity.json");
  const writeConfig = (config: Record<string, unknown>): void => {
    stored = { ...config };
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify(stored), "utf-8");
  };
  const readConfig = (): AntigravityConfig =>
    JSON.parse(readFileSync(configPath, "utf-8")) as AntigravityConfig;

  const restartPendingKeys: string[] = [];
  const newService = (): SettingsService => {
    const deps = {
      directory,
      configDirectory: configDir,
      env,
      markRestartPending: (keys: string[]) => {
        restartPendingKeys.push(...keys);
      },
    };
    return new SettingsService(deps);
  };

  // Seed a valid v2 user config so reads never fail on a missing file.
  writeConfig({ ...DEFAULT_CONFIG });

  return { root, configDir, directory, env, writeConfig, readConfig, newService, restartPendingKeys };
}

describe("SettingsService.list", () => {
  it("exposes every registry key with default provenance when no config exists", async () => {
    const f = createFixture();
    // No config file: every key falls back to the schema default.
    rmSync(join(f.configDir, "antigravity.json"), { force: true });
    const service = f.newService();

    const { settings, diagnostics, ignoredKeys } = await service.list();

    expect(settings.length).toBe(SETTINGS.length);
    for (const view of settings) {
      expect(view.provenance).toBe("default");
      expect(view.effective).toEqual(view.defaultValue);
      expect(view.validation).toBe("valid");
      expect(view.sourcePath).toBeUndefined();
    }
    expect(diagnostics).toEqual([]);
    expect(ignoredKeys).toEqual([]);
  });

  it("shows user provenance for values written to the user config", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_idle_ms: 120000, debug: true });
    const service = f.newService();

    const idle = (await service.list()).settings.find((s) => s.key === "acp_idle_ms")!;
    expect(idle.provenance).toBe("user");
    expect(idle.effective).toBe(120000);
    expect(idle.sourcePath).toBe(join(f.configDir, "antigravity.json"));

    const debug = (await service.list()).settings.find((s) => s.key === "debug")!;
    expect(debug.provenance).toBe("user");
    expect(debug.effective).toBe(true);
  });

  it("shows project overrides read-only with their source path", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG });
    mkdirSync(join(f.directory, ".opencode"), { recursive: true });
    writeFileSync(
      join(f.directory, ".opencode", "antigravity.json"),
      JSON.stringify({ acp_idle_ms: 300000 }),
      "utf-8",
    );
    const service = f.newService();

    const idle = (await service.list()).settings.find((s) => s.key === "acp_idle_ms")!;
    expect(idle.provenance).toBe("project");
    expect(idle.effective).toBe(300000);
    expect(idle.editable).toBe(false);
    expect(idle.projectOverride).toEqual({ value: 300000, path: join(f.directory, ".opencode", "antigravity.json") });
    expect(idle.sourcePath).toBe(join(f.directory, ".opencode", "antigravity.json"));
  });

  it("reports a project accounts key as user-only-ignored while other project keys apply", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_idle_ms: 90000 });
    mkdirSync(join(f.directory, ".opencode"), { recursive: true });
    writeFileSync(
      join(f.directory, ".opencode", "antigravity.json"),
      JSON.stringify({ accounts: { x: { home: "/tmp/x" } }, acp_idle_ms: 300000 }),
      "utf-8",
    );
    const service = f.newService();

    const { diagnostics, ignoredKeys, settings } = await service.list();
    const ignored = ignoredKeys.find((i) => i.key === "accounts" && i.source === "project");
    expect(ignored).toBeDefined();
    expect(ignored!.reason).toContain("user-only");
    const diagnostic = diagnostics.find((d) => d.code === "user-only-ignored" && d.key === "accounts");
    expect(diagnostic).toBeDefined();
    // acp_idle_ms is not user-only, so the project override applies over the user value.
    const idle = settings.find((s) => s.key === "acp_idle_ms")!;
    expect(idle.provenance).toBe("project");
    expect(idle.effective).toBe(300000);
    expect(idle.editable).toBe(false);
    expect(idle.projectOverride).toEqual({ value: 300000, path: join(f.directory, ".opencode", "antigravity.json") });
    expect(idle.sourcePath).toBe(join(f.directory, ".opencode", "antigravity.json"));
  });

  it("reports legacy acp_auto_compact_override as a legacy-key diagnostic", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_auto_compact_override: "85%" });
    const service = f.newService();

    const { settings, diagnostics } = await service.list();
    expect(settings.find((s) => String(s.key) === "acp_auto_compact_override")).toBeUndefined();
    expect(diagnostics.some((d) => d.key === "acp_auto_compact_override" && d.code === "legacy-key")).toBe(true);
  });

  it("exposes Zod-derived valueType, enumValues, and optional metadata", async () => {
    const f = createFixture();
    const service = f.newService();

    const { settings } = await service.list();
    const byKey = new Map(settings.map((s) => [s.key, s]));

    expect(byKey.get("acp_sandbox")).toMatchObject({ valueType: "boolean" });
    expect(byKey.get("acp_sandbox")?.enumValues).toBeUndefined();
    expect(byKey.get("acp_sandbox")?.optional).toBeUndefined();

    expect(byKey.get("acp_compaction_strategy")).toMatchObject({
      valueType: "enum",
      enumValues: ["in-place", "aux"],
    });
    expect(byKey.get("acp_compaction_strategy")?.optional).toBeUndefined();

    expect(byKey.get("acp_thought_level")).toMatchObject({
      valueType: "enum",
      enumValues: ["low", "medium", "high", "xhigh"],
      optional: true,
    });

    expect(byKey.get("acp_idle_ms")).toMatchObject({ valueType: "number" });
    expect(byKey.get("agy_path")).toMatchObject({ valueType: "string" });
    expect(byKey.get("acp_mcp_include")).toMatchObject({ valueType: "string-array" });
  });
});

describe("SettingsService.save", () => {
  it("writes a normal v2 key to the user config only and creates no backup", async () => {
    const f = createFixture();
    const service = f.newService();

    const result = await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.path).toBe(join(f.configDir, "antigravity.json"));
    expect(result.value.removedKeys).toEqual([]);
    expect(result.value.preservedUnknownKeys).toEqual([]);
    expect(f.readConfig().acp_idle_ms).toBe(120000);
    expect(result.value.backup).toBeUndefined();
  });

  it("writes saves to the config directory, never the project directory", async () => {
    const f = createFixture();
    const service = f.newService();

    const result = await service.save({ updates: { acp_idle_ms: 123456 }, confirmRisky: false });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.path).toBe(join(f.configDir, "antigravity.json"));
    expect(existsSync(join(f.directory, "antigravity.json"))).toBe(false);
    expect(f.readConfig().acp_idle_ms).toBe(123456);
  });

  it("requires confirmation for acp_auto_approve=true and writes nothing without it", async () => {
    const f = createFixture();
    const service = f.newService();

    const result = await service.save({ updates: { acp_auto_approve: true }, confirmRisky: false });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected not ok");
    expect(result.code).toBe("confirmation-required");
    expect(result.keys).toContain("acp_auto_approve");
    expect(f.readConfig().acp_auto_approve).toBe(false);
  });

  it("requires confirmation for acp_permission_fallback=allow and writes nothing without it", async () => {
    const f = createFixture();
    const service = f.newService();

    const result = await service.save({ updates: { acp_permission_fallback: "allow" }, confirmRisky: false });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected not ok");
    expect(result.code).toBe("confirmation-required");
    expect(result.keys).toContain("acp_permission_fallback");
    expect(f.readConfig().acp_permission_fallback).toBe("deny");
  });

  it("succeeds for a confirmed risky save", async () => {
    const f = createFixture();
    const service = f.newService();

    const result = await service.save({ updates: { acp_auto_approve: true }, confirmRisky: true });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(f.readConfig().acp_auto_approve).toBe(true);
  });

  it("preserves accounts and unknown keys when saving an ACP key", async () => {
    const f = createFixture();
    f.writeConfig({
      ...DEFAULT_CONFIG,
      accounts: { work: { home: "/tmp/work-home" } },
      default_account: "work",
      acp_mcp_include: ["some-server"],
      unknown_custom_key: "preserve-me",
    });
    const service = f.newService();

    const result = await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected not ok");
    const config = f.readConfig();
    expect(config.accounts).toEqual({ work: { home: "/tmp/work-home" } });
    expect(config.default_account).toBe("work");
    expect((config as Record<string, unknown>).unknown_custom_key).toBe("preserve-me");
    expect(result.value.preservedUnknownKeys).toContain("unknown_custom_key");
  });

  it("removes legacy acp_auto_compact_override on explicit save", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_auto_compact_override: "85%" });
    const service = f.newService();

    const result = await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.removedKeys).toContain("acp_auto_compact_override");
    expect((f.readConfig() as Record<string, unknown>).acp_auto_compact_override).toBeUndefined();
  });

  it("rejects non-editable lifecycle keys with not-editable and unknown keys with validation", async () => {
    const f = createFixture();
    const service = f.newService();

    for (const key of ["config_version", "accounts", "default_account"]) {
      const notEditable = await service.save({ updates: { [key]: "x" }, confirmRisky: false });
      expect(notEditable.ok).toBe(false);
      if (!notEditable.ok) {
        expect(notEditable.code).toBe("not-editable");
        expect(notEditable.keys).toContain(key);
      }
    }

    const unknown = await service.save({ updates: { totally_fake_key: 1 }, confirmRisky: false });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe("validation");
    }
    expect(f.readConfig().default_account).toBe("");
  });

  it("removes obsolete native keys while preserving unknown keys on save", async () => {
    const f = createFixture();
    f.writeConfig({
      ...DEFAULT_CONFIG,
      google_search: true,
      thinking: "keep-thinking",
      unknown_custom_key: "preserve-me",
      acp_idle_ms: 90000,
    });
    const service = f.newService();

    const result = await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected not ok");
    const config = f.readConfig();
    expect((config as Record<string, unknown>).google_search).toBeUndefined();
    expect((config as Record<string, unknown>).thinking).toBeUndefined();
    expect((config as Record<string, unknown>).unknown_custom_key).toBe("preserve-me");
    expect(result.value.removedKeys).toContain("google_search");
    expect(result.value.removedKeys).toContain("thinking");
    expect(result.value.preservedUnknownKeys).toContain("unknown_custom_key");
  });

  it("calls markRestartPending only for changed spawn-time keys", async () => {
    const f = createFixture();
    const service = f.newService();

    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });
    await service.save({ updates: { acp_sandbox: true }, confirmRisky: false });
    await service.save({ updates: { debug: true }, confirmRisky: false });
    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false }); // unchanged

    expect(f.restartPendingKeys).toEqual(["acp_idle_ms", "acp_sandbox"]);
  });

  it("marks a spawn-time key restartPending on list after save until cleared", async () => {
    const f = createFixture();
    const service = f.newService();

    const idle = (await service.list()).settings.find((s) => s.key === "acp_idle_ms")!;
    expect(idle.restartPending).toBe(false);

    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    const pending = (await service.list()).settings.find((s) => s.key === "acp_idle_ms")!;
    expect(pending.restartPending).toBe(true);
    expect(f.restartPendingKeys).toContain("acp_idle_ms");
  });

  it("clears restartPending when a spawn key is saved back to its saved value", async () => {
    const f = createFixture();
    const service = f.newService();

    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });
    expect((await service.list()).settings.find((s) => s.key === "acp_idle_ms")!.restartPending).toBe(true);

    // Saving the same saved value is not a change: clears the pending flag.
    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });
    expect((await service.list()).settings.find((s) => s.key === "acp_idle_ms")!.restartPending).toBe(false);
  });

  it("clears restartPending via clearRestartPending for named keys or all keys", async () => {
    const f = createFixture();
    const service = f.newService();

    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });
    await service.save({ updates: { acp_sandbox: true }, confirmRisky: false });
    expect((await service.list()).settings.find((s) => s.key === "acp_idle_ms")!.restartPending).toBe(true);
    expect((await service.list()).settings.find((s) => s.key === "acp_sandbox")!.restartPending).toBe(true);

    service.clearRestartPending(["acp_idle_ms"]);
    expect((await service.list()).settings.find((s) => s.key === "acp_idle_ms")!.restartPending).toBe(false);
    expect((await service.list()).settings.find((s) => s.key === "acp_sandbox")!.restartPending).toBe(true);

    service.clearRestartPending();
    expect((await service.list()).settings.find((s) => s.key === "acp_sandbox")!.restartPending).toBe(false);
  });

  it("never marks Tier 1 keys restartPending, marks Tier 2/3 keys, and invokes onSaved", async () => {
    const savedKeys: string[] = [];
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      markRestartPending: (keys: string[]) => {
        f.restartPendingKeys.push(...keys);
      },
      onSaved: (keys: SettingKey[]) => {
        savedKeys.push(...keys);
      },
    });

    await service.save({ updates: { acp_tool_display: "native" }, confirmRisky: false });
    await service.save({ updates: { debug: true }, confirmRisky: false });
    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    // Tier 1 (acp_tool_display, debug) never mark restartPending; Tier 3 spawn key acp_idle_ms does.
    expect(f.restartPendingKeys).toEqual(["acp_idle_ms"]);
    expect(savedKeys).toEqual(["acp_tool_display", "debug", "acp_idle_ms"]);

    const list = await service.list();
    const byKey = new Map(list.settings.map((s) => [s.key, s]));
    expect(byKey.get("acp_tool_display")!.restartPending).toBe(false);
    expect(byKey.get("debug")!.restartPending).toBe(false);
    expect(byKey.get("acp_idle_ms")!.restartPending).toBe(true);
  });
});

describe("SettingsService.migrate", () => {
  it("creates one backup and reports removed keys for legacy user config", async () => {
    const f = createFixture();
    // Legacy v1 content: no config_version: 2 and an obsolete native key.
    f.writeConfig({ config_version: 1, google_search: true, auto_update: true, acp_idle_ms: 90000 });
    const service = f.newService();

    const result = await service.migrate();

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.removedKeys).toContain("google_search");
    expect(result.value.removedKeys).toContain("auto_update");
    expect(result.value.backup).toBeDefined();
    expect(result.value.backup!.size).toBeGreaterThan(0);
    expect(result.value.backup!.sha256).toBeDefined();
    const backupDir = join(f.env.HOME, ".local", "state", "opencode-antigravity-provider", "legacy-backups");
    expect(readdirSync(backupDir).length).toBe(1);
    // Config is now valid v3.
    expect(f.readConfig().config_version).toBe(3);
    expect((f.readConfig() as Record<string, unknown>).google_search).toBeUndefined();
    // Migration writes the user config, never the project directory.
    expect(existsSync(join(f.directory, "antigravity.json"))).toBe(false);
  });

  it("migrates v2 config with profiles and retired keys to v3 with a backup", async () => {
    const f = createFixture()
    f.writeConfig({
      config_version: 2,
      profiles: { work: { home: "/tmp/work" } },
      default_profile: "work",
      builtin_profile_name: "system",
      max_profiles: 5,
      acp_footer_show_profile: true,
    })
    const service = f.newService()

    const result = await service.migrate()

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.value.backup).toBeDefined()
    expect(result.value.removedKeys).toEqual([
      "acp_footer_show_profile",
      "builtin_profile_name",
      "max_profiles",
    ])
    const saved = f.readConfig()
    expect(saved.config_version).toBe(3)
    expect(saved.accounts).toEqual({ work: { home: "/tmp/work" } })
    expect(saved.default_account).toBe("work")
  })

  it("fails without writing when the user config is invalid JSON", async () => {
    const f = createFixture();
    const configPath = join(f.configDir, "antigravity.json");
    writeFileSync(configPath, "{ not valid json", "utf-8");
    const service = f.newService();

    const result = await service.migrate();

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected not ok");
    expect(result.code).toBe("invalid-json");
    expect(readFileSync(configPath, "utf-8")).toBe("{ not valid json");
    const backupDir = join(f.env.HOME, ".local", "state", "opencode-antigravity-provider", "legacy-backups");
    expect(existsSync(backupDir)).toBe(false);
  });

  it("migrates valid v3 config without a setting change and creates no backup", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_idle_ms: 120000 });
    const service = f.newService();

    const result = await service.migrate();

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.removedKeys).toEqual([]);
    expect(result.value.backup).toBeUndefined();
    expect(f.readConfig().acp_idle_ms).toBe(120000);
  });

  it("does not fail user migration when project .opencode/antigravity.json contains invalid JSON", async () => {
    const f = createFixture();
    f.writeConfig({
      config_version: 2,
      profiles: { work: { home: "/tmp/work" } },
      default_profile: "work",
      max_profiles: 5,
    });
    const projectDir = join(f.directory, ".opencode");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "antigravity.json"), "{ invalid project json", "utf-8");
    const service = f.newService();

    const result = await service.migrate();

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.removedKeys).toEqual(["max_profiles"]);
    expect(f.readConfig().config_version).toBe(3);
    expect(f.readConfig().accounts).toEqual({ work: { home: "/tmp/work" } });
    expect(f.readConfig().default_account).toBe("work");
  });

  it("preserves legacy system account via resolveBuiltinHome during v2-to-v3 migration", async () => {
    const f = createFixture();
    f.writeConfig({
      config_version: 2,
      profiles: { work: { home: "/tmp/work" } },
      default_profile: "default",
      builtin_profile_name: "system",
      max_profiles: 5,
      custom_unknown: "keep-me",
    });
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      resolveBuiltinHome: (name) => ({ home: `/derived/${name}`, include: true }),
    });

    const result = await service.migrate();

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.backup).toBeDefined();
    expect(result.value.removedKeys).toEqual(["builtin_profile_name", "max_profiles"]);
    expect(result.value.preservedUnknownKeys).toEqual(["custom_unknown"]);
    const saved = f.readConfig() as Record<string, unknown>;
    expect(saved.config_version).toBe(3);
    expect(saved.default_account).toBe("system");
    expect(saved.accounts).toEqual({
      work: { home: "/tmp/work" },
      system: { home: "/derived/system" },
    });
    expect(saved.custom_unknown).toBe("keep-me");
  });
});

describe("SettingsService host capability locks", () => {
  it("locks bridge transport and Mode A keys when ctx.session.tool is absent", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: { sessionTool: false, mcpHost: false, toolPart: false },
    });

    const { settings } = await service.list();
    const transport = settings.find((s) => s.key === "acp_mcp_transport")!;
    expect(transport.editable).toBe(true);
    expect(transport.locked).toBeUndefined();
    expect(transport.lockedValues).toEqual(["bridge"]);
    expect(transport.lockedReason).toContain("ctx.session.tool");

    for (const key of [
      "acp_native_subagent_guard",
      "acp_native_subagent_allowlist",
      "acp_native_shell_guard",
      "acp_native_shell_allowlist",
    ]) {
      const view = settings.find((s) => s.key === key)!;
      expect(view.editable).toBe(false);
      expect(view.locked).toBe(true);
      expect(view.lockedReason).toContain("ctx.session.tool");
    }

    const expose = settings.find((s) => s.key === "acp_tool_expose")!;
    expect(expose.editable).toBe(false);
    expect(expose.locked).toBe(true);
    expect(expose.lockedReason).toContain("ctx.session.tool");

    const exposeAllowlist = settings.find((s) => s.key === "acp_tool_expose_allowlist")!;
    expect(exposeAllowlist.editable).toBe(false);
    expect(exposeAllowlist.locked).toBe(true);
    expect(exposeAllowlist.lockedReason).toContain("ctx.session.tool");

    const blockedBridge = await service.save({
      updates: { acp_mcp_transport: "bridge" },
      confirmRisky: false,
    });
    expect(blockedBridge.ok).toBe(false);
    if (!blockedBridge.ok) {
      expect(blockedBridge.code).toBe("not-editable");
      expect(blockedBridge.message).toContain("ctx.session.tool");
    }

    const blockedGuard = await service.save({
      updates: { acp_native_shell_guard: false },
      confirmRisky: false,
    });
    expect(blockedGuard.ok).toBe(false);
    if (!blockedGuard.ok) {
      expect(blockedGuard.code).toBe("not-editable");
    }

    const allowedNative = await service.save({
      updates: { acp_mcp_transport: "native" },
      confirmRisky: false,
    });
    expect(allowedNative.ok).toBe(true);
    expect(f.readConfig().acp_mcp_transport).toBe("native");
  });

  it("reports tools-only host note when ctx.session.tool exists without ctx.mcp APIs", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: { sessionTool: true, mcpHost: false, toolPart: true },
    });

    const { settings } = await service.list();
    const transport = settings.find((s) => s.key === "acp_mcp_transport")!;
    expect(transport.lockedValues).toBeUndefined();
    expect(transport.hostNote).toContain("tools-only");
    const saved = await service.save({
      updates: { acp_mcp_transport: "bridge" },
      confirmRisky: false,
    });
    expect(saved.ok).toBe(true);
  });

  it("locks shadow sessions when ctx.session.shadow is absent", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: { sessionTool: true, mcpHost: true, toolPart: true, shadowSession: false },
    });

    const { settings } = await service.list();
    const shadow = settings.find((s) => s.key === "acp_subagent_shadow_sessions")!;
    expect(shadow.editable).toBe(false);
    expect(shadow.locked).toBe(true);
    expect(shadow.lockedReason).toContain("ctx.session.shadow");
  });

  it("reports a native tool parts narration host note when the host exposes tool parts", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: { sessionTool: true, mcpHost: true, toolPart: true, shadowSession: true },
    });

    const { settings } = await service.list();
    const narration = settings.find((s) => s.key === "acp_tool_narration")!;
    expect(narration.hostNote).toContain("Native tool parts are active on this host");
    expect(narration.hostNote).toContain("override text narration");
  });

  it("leaves shadow sessions unlocked when ctx.session.shadow is present", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: { sessionTool: true, mcpHost: true, toolPart: true, shadowSession: true },
    });

    const { settings } = await service.list();
    const shadow = settings.find((s) => s.key === "acp_subagent_shadow_sessions")!;
    expect(shadow.locked).toBeUndefined();
    expect(shadow.editable).toBe(true);
  });

  it("unlocks bridge settings on stock 2.7.0+ hosts with the language model bridge", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: {
        sessionTool: false,
        mcpHost: false,
        toolPart: false,
        shadowSession: false,
        languageModelBridge: true,
      },
    });

    const { settings } = await service.list();
    const byKey = new Map(settings.map((s) => [s.key, s]));

    for (const key of [
      "acp_tool_expose",
      "acp_tool_expose_allowlist",
      "acp_native_subagent_guard",
      "acp_native_subagent_allowlist",
      "acp_native_shell_guard",
      "acp_native_shell_allowlist",
    ]) {
      const view = byKey.get(key as SettingKey)!;
      expect(view.editable).toBe(true);
      expect(view.locked).toBeUndefined();
      expect(view.hostNote).toContain("round-trip bridge");
    }

    const transport = byKey.get("acp_mcp_transport")!;
    expect(transport.editable).toBe(true);
    expect(transport.locked).toBeUndefined();
    expect(transport.lockedValues).toBeUndefined();
    expect(transport.hostNote).toContain("tools-only");

    const narration = byKey.get("acp_tool_narration")!;
    expect(narration.hostNote).toContain("Native tool parts are active on this host");
    expect(narration.hostNote).toContain("override text narration");

    const shadow = byKey.get("acp_subagent_shadow_sessions")!;
    expect(shadow.editable).toBe(false);
    expect(shadow.locked).toBe(true);
    expect(shadow.lockedReason).toContain("ctx.session.shadow");
  });

  it("allows saving acp_mcp_transport=bridge on stock hosts with the language model bridge", async () => {
    const f = createFixture();
    const service = new SettingsService({
      directory: f.directory,
      configDirectory: f.configDir,
      env: f.env,
      hostCapabilities: { sessionTool: false, mcpHost: false, toolPart: false, languageModelBridge: true },
    });

    const result = await service.save({
      updates: { acp_mcp_transport: "bridge" },
      confirmRisky: false,
    });
    expect(result.ok).toBe(true);
    expect(f.readConfig().acp_mcp_transport).toBe("bridge");
  });
});
