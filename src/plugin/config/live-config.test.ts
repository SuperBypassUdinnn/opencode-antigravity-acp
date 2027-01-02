// Purpose: Unit tests for LiveConfigRef: Tier 1 hot-reload key set membership/exclusions, fingerprint-based lazy reload, refresh notification semantics, and fail-open stat behavior.
// Data & Logic Flow: Vitest suites assert TIER1_HOT_RELOAD_KEYS membership/exclusions, createLiveConfigRef lazy load count, mtime-driven reload on current(), unconditional reload with change-gated notification on refresh(), subscribe/unsubscribe, and listener fault isolation.
// Key Components: TIER1_HOT_RELOAD_KEYS, LiveConfigRef, createLiveConfigRef

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import type { AntigravityConfig } from "./schema";
import { DEFAULT_CONFIG } from "./schema";
import {
  TIER1_HOT_RELOAD_KEYS,
  createLiveConfigRef,
} from "./live-config";
import { loadConfigState } from "./loader";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "antigravity-live-config-"));
}

function writeUserConfig(userDir: string, content: Record<string, unknown>): void {
  writeFileSync(join(userDir, "antigravity.json"), JSON.stringify(content), "utf-8");
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function envWithUserDir(userDir: string): NodeJS.ProcessEnv {
  return { OPENCODE_CONFIG_DIR: userDir };
}

describe("TIER1_HOT_RELOAD_KEYS", () => {
  const expected: Array<keyof AntigravityConfig> = [
    "acp_tool_display",
    "acp_tool_narration",
    "acp_permission_fallback",
    "acp_compaction_strategy",
    "acp_thought_level",
    "acp_aux_requests",
    "acp_max_concurrent_children",
    "acp_revert_checkpoints",
    "acp_revert_max_forks_per_process",
    "acp_revert_prune_on_recycle",
    "acp_subagent_shadow_sessions",
    "acp_native_subagent_guard",
    "acp_native_subagent_allowlist",
    "acp_native_shell_guard",
    "acp_native_shell_allowlist",
    "acp_footer_show_email",
    "acp_footer_show_quota",
    "debug",
  ];

  it("contains exactly the Tier 1 zero-cache-miss keys", () => {
    expect([...TIER1_HOT_RELOAD_KEYS].sort()).toEqual([...expected].sort());
    expect(TIER1_HOT_RELOAD_KEYS.size).toBe(expected.length);
  });

  it("excludes Tier 2 and Tier 3 keys that require restartPending", () => {
    const excluded: Array<keyof AntigravityConfig> = [
      "acp_tool_expose",
      "acp_tool_expose_allowlist",
      "acp_mcp_transport",
      "acp_mcp_scope",
      "acp_mcp_include",
      "acp_mcp_exclude",
      "acp_deid_mode",
      "agy_path",
      "acp_min_version",
      "acp_sandbox",
      "acp_auto_approve",
      "acp_gemini_dir",
      "acp_home_mirror",
      "acp_idle_ms",
    ];
    for (const key of excluded) {
      expect(TIER1_HOT_RELOAD_KEYS.has(key)).toBe(false);
    }
  });
});

describe("createLiveConfigRef fail-open and defaults", () => {
  let dir: string;
  let userDir: string;

  beforeEach(() => {
    dir = makeTempDir();
    userDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(userDir, { recursive: true, force: true });
  });

  it("returns defaults without throwing when no config files exist", () => {
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
    });
    expect(ref.current()).toEqual(DEFAULT_CONFIG);
    expect(ref.current().acp_tool_narration).toBe("summary");
    expect(ref.current().acp_tool_display).toBe("auto");
  });

  it("uses the initial config without loading when provided", () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    writeUserConfig(userDir, { acp_tool_narration: "full" });
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      initial: { ...DEFAULT_CONFIG, acp_tool_narration: "off" },
      load,
    });
    expect(ref.current().acp_tool_narration).toBe("off");
    expect(load).toHaveBeenCalledTimes(0);
  });
});

describe("createLiveConfigRef fingerprint reload", () => {
  let dir: string;
  let userDir: string;

  beforeEach(() => {
    dir = makeTempDir();
    userDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(userDir, { recursive: true, force: true });
  });

  it("loads once on first current() and skips redundant loads while mtime is unchanged", () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    writeUserConfig(userDir, { acp_tool_narration: "full" });
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      load,
    });
    expect(ref.current().acp_tool_narration).toBe("full");
    expect(load).toHaveBeenCalledTimes(1);
    expect(ref.current().acp_tool_narration).toBe("full");
    expect(ref.current().acp_tool_narration).toBe("full");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reloads on current() when the user config file mtime changes", async () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    writeUserConfig(userDir, { acp_tool_narration: "summary" });
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      load,
    });
    expect(ref.current().acp_tool_narration).toBe("summary");
    await sleepMs(25);
    writeUserConfig(userDir, { acp_tool_narration: "full" });
    expect(ref.current().acp_tool_narration).toBe("full");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("refresh() unconditionally reloads even when mtime is unchanged", () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    writeUserConfig(userDir, { acp_tool_narration: "summary" });
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      load,
    });
    ref.current();
    expect(load).toHaveBeenCalledTimes(1);
    ref.refresh();
    expect(load).toHaveBeenCalledTimes(2);
    ref.refresh();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("refresh() notifies subscribe listeners only when the effective config changes", async () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    writeUserConfig(userDir, { acp_tool_narration: "summary" });
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      load,
    });
    ref.current();

    const notifications: Array<string> = [];
    const unsubscribe = ref.subscribe((next, prev) => {
      notifications.push(`${prev.acp_tool_narration}->${next.acp_tool_narration}`);
    });

    // Same content on disk: refresh reloads but notifies nothing.
    ref.refresh();
    expect(notifications).toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);

    // Content change: next refresh notifies once.
    await sleepMs(25);
    writeUserConfig(userDir, { acp_tool_narration: "full" });
    ref.refresh();
    expect(notifications).toEqual(["summary->full"]);
    expect(ref.current().acp_tool_narration).toBe("full");

    unsubscribe();
    await sleepMs(25);
    writeUserConfig(userDir, { acp_tool_narration: "off" });
    ref.refresh();
    expect(notifications).toEqual(["summary->full"]);
  });

  it("a failing listener never breaks other listeners", async () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    writeUserConfig(userDir, { acp_tool_narration: "summary" });
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      load,
    });
    ref.current();

    const good: Array<string> = [];
    const badUnsubscribe = ref.subscribe(() => {
      throw new Error("listener boom");
    });
    ref.subscribe((next) => {
      good.push(next.acp_tool_narration);
    });

    await sleepMs(25);
    writeUserConfig(userDir, { acp_tool_narration: "full" });
    ref.refresh();
    expect(good).toEqual(["full"]);
    badUnsubscribe();
  });

  it("current() reflects the latest Tier 1 values after project config mtime change", async () => {
    const load = vi.fn((directory: string, env?: NodeJS.ProcessEnv) =>
      loadConfigState(directory, env),
    );
    const projectDir = join(dir, ".opencode");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "antigravity.json"), JSON.stringify({}), "utf-8");
    const ref = createLiveConfigRef({
      directory: dir,
      env: envWithUserDir(userDir),
      load,
    });
    expect(ref.current().acp_tool_display).toBe("auto");
    await sleepMs(25);
    writeFileSync(
      join(projectDir, "antigravity.json"),
      JSON.stringify({ acp_tool_display: "narration" }),
      "utf-8",
    );
    expect(ref.current().acp_tool_display).toBe("narration");
    expect(load).toHaveBeenCalledTimes(2);
  });
});
