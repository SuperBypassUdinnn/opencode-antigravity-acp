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

import { DEFAULT_CONFIG, SETTINGS, type AntigravityConfig } from "./config/registry";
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

  it("reports a project profiles key as user-only-ignored while other project keys apply", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_idle_ms: 90000 });
    mkdirSync(join(f.directory, ".opencode"), { recursive: true });
    writeFileSync(
      join(f.directory, ".opencode", "antigravity.json"),
      JSON.stringify({ profiles: { x: { home: "/tmp/x" } }, acp_idle_ms: 300000 }),
      "utf-8",
    );
    const service = f.newService();

    const { diagnostics, ignoredKeys, settings } = await service.list();
    const ignored = ignoredKeys.find((i) => i.key === "profiles" && i.source === "project");
    expect(ignored).toBeDefined();
    expect(ignored!.reason).toContain("user-only");
    const diagnostic = diagnostics.find((d) => d.code === "user-only-ignored" && d.key === "profiles");
    expect(diagnostic).toBeDefined();
    // acp_idle_ms is not user-only, so the project override applies over the user value.
    const idle = settings.find((s) => s.key === "acp_idle_ms")!;
    expect(idle.provenance).toBe("project");
    expect(idle.effective).toBe(300000);
    expect(idle.editable).toBe(false);
    expect(idle.projectOverride).toEqual({ value: 300000, path: join(f.directory, ".opencode", "antigravity.json") });
    expect(idle.sourcePath).toBe(join(f.directory, ".opencode", "antigravity.json"));
  });

  it("marks an invalid compaction value as invalid-fallback with the default effective", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, acp_auto_compact_override: "not-a-percent" });
    const service = f.newService();

    const { settings, diagnostics } = await service.list();
    const compact = settings.find((s) => s.key === "acp_auto_compact_override")!;
    expect(compact.validation).toBe("invalid-fallback");
    expect(compact.validationMessage).toBeDefined();
    expect(compact.effective).toBe("85%");
    expect(diagnostics.some((d) => d.key === "acp_auto_compact_override" && d.code === "invalid-value")).toBe(true);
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

  it("preserves profiles and unknown keys when saving an ACP key", async () => {
    const f = createFixture();
    f.writeConfig({
      ...DEFAULT_CONFIG,
      profiles: { work: { home: "/tmp/work-home" } },
      acp_mcp_include: ["some-server"],
      unknown_custom_key: "preserve-me",
    });
    const service = f.newService();

    const result = await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected not ok");
    const config = f.readConfig();
    expect(config.profiles).toEqual({ work: { home: "/tmp/work-home" } });
    expect((config as Record<string, unknown>).unknown_custom_key).toBe("preserve-me");
    expect(result.value.preservedUnknownKeys).toContain("unknown_custom_key");
  });

  it("rejects invalid compaction text with a validation error", async () => {
    const f = createFixture();
    const service = f.newService();

    const result = await service.save({ updates: { acp_auto_compact_override: "99%" }, confirmRisky: false });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected not ok");
    expect(result.code).toBe("validation");
    expect(f.readConfig().acp_auto_compact_override).toBe("85%");
  });

  it("rejects non-editable keys with not-editable and unknown keys with validation", async () => {
    const f = createFixture();
    const service = f.newService();

    const notEditable = await service.save({ updates: { max_profiles: 99 }, confirmRisky: false });
    expect(notEditable.ok).toBe(false);
    if (!notEditable.ok) {
      expect(notEditable.code).toBe("not-editable");
      expect(notEditable.keys).toContain("max_profiles");
    }

    const unknown = await service.save({ updates: { totally_fake_key: 1 }, confirmRisky: false });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.code).toBe("validation");
    }
    expect(f.readConfig().max_profiles).toBe(5);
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
    await service.save({ updates: { acp_auto_compact_override: "50%" }, confirmRisky: false });
    await service.save({ updates: { debug: true }, confirmRisky: false });
    await service.save({ updates: { acp_idle_ms: 120000 }, confirmRisky: false }); // unchanged

    expect(f.restartPendingKeys).toEqual(["acp_idle_ms", "acp_auto_compact_override"]);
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
    const backupDir = join(f.env.HOME, ".local", "state", "opencode-antigravity-acp", "legacy-backups");
    expect(readdirSync(backupDir).length).toBe(1);
    // Config is now valid v2.
    expect(f.readConfig().config_version).toBe(2);
    expect((f.readConfig() as Record<string, unknown>).google_search).toBeUndefined();
    // Migration writes the user config, never the project directory.
    expect(existsSync(join(f.directory, "antigravity.json"))).toBe(false);
  });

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
    const backupDir = join(f.env.HOME, ".local", "state", "opencode-antigravity-acp", "legacy-backups");
    expect(existsSync(backupDir)).toBe(false);
  });

  it("migrates valid v2 config without a setting change and creates no backup", async () => {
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
});
