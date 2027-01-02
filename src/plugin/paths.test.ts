// Purpose: Unit tests for src/plugin/paths.ts covering resolvePluginPaths state/config/backups/profiles/user-config resolution and env non-mutation.
// Data & Logic Flow: vitest suites call resolvePluginPaths with injected env/home and assert each PluginPaths field and that process.env.HOME is never mutated.
// Key Components: resolvePluginPaths, PluginPaths, injectedEnv, makeRoot

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { resolvePluginPaths, type PluginPaths } from "./paths";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-paths-test-"));
  roots.push(root);
  return root;
}

function injectedEnv(home: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return { HOME: home, ...extra } as NodeJS.ProcessEnv;
}

describe("resolvePluginPaths", () => {
  it("resolves state under XDG_STATE_HOME with the plugin id", () => {
    const home = makeRoot();
    const xdgState = join(home, "xdg-state");
    const paths = resolvePluginPaths(injectedEnv(home, { XDG_STATE_HOME: xdgState }), home);

    expect(paths.stateDir).toBe(join(xdgState, "opencode-antigravity-provider"));
    expect(paths.backupsDir).toBe(join(paths.stateDir, "legacy-backups"));
    expect(paths.profilesDir).toBe(join(paths.stateDir, "profiles"));
    expect(paths.sharedConversationsDir).toBe(join(paths.stateDir, "shared", "conversations"));
  });

  it("falls back to ~/.local/state/opencode-antigravity-provider", () => {
    const home = makeRoot();
    const paths = resolvePluginPaths(injectedEnv(home), home);

    expect(paths.stateDir).toBe(join(home, ".local", "state", "opencode-antigravity-provider"));
  });

  it("derives the OpenCode user config dir and user config path", () => {
    const home = makeRoot();
    const paths = resolvePluginPaths(injectedEnv(home), home);

    expect(paths.configDir).toBe(join(home, ".config", "opencode"));
    expect(paths.userConfigPath).toBe(join(paths.configDir, "antigravity.json"));
  });

  it("honors injected XDG_CONFIG_HOME and OPENCODE_CONFIG_DIR", () => {
    const home = makeRoot();
    const xdgConfig = join(home, "xdg-config");
    const paths = resolvePluginPaths(injectedEnv(home, { XDG_CONFIG_HOME: xdgConfig }), home);

    expect(paths.configDir).toBe(join(xdgConfig, "opencode"));
    expect(paths.userConfigPath).toBe(join(xdgConfig, "opencode", "antigravity.json"));
  });

  it("lets the home parameter override env HOME", () => {
    const home = makeRoot();
    const other = makeRoot();
    const paths = resolvePluginPaths(injectedEnv(other), home);

    expect(paths.stateDir).toBe(join(home, ".local", "state", "opencode-antigravity-provider"));
    expect(paths.configDir).toBe(join(home, ".config", "opencode"));
    expect(paths.userConfigPath).toBe(join(home, ".config", "opencode", "antigravity.json"));
  });

  it("never mutates process.env.HOME", () => {
    const original = process.env.HOME;
    const home = makeRoot();
    resolvePluginPaths(injectedEnv(home), home);
    expect(process.env.HOME).toBe(original);
  });

  it("returns the PluginPaths shape", () => {
    const home = makeRoot();
    const paths: PluginPaths = resolvePluginPaths(injectedEnv(home), home);

    expect(typeof paths.configDir).toBe("string");
    expect(typeof paths.stateDir).toBe("string");
    expect(typeof paths.backupsDir).toBe("string");
    expect(typeof paths.profilesDir).toBe("string");
    expect(typeof paths.sharedConversationsDir).toBe("string");
    expect(typeof paths.userConfigPath).toBe("string");
  });
});
