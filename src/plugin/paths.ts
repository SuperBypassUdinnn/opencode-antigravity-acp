// Purpose: Resolves plugin state/config paths (configDir, stateDir, backupsDir, profilesDir, sharedConversationsDir, userConfigPath) from injected env/home with XDG fallbacks, never mutating inputs so tests can isolate temp directories.
// Data & Logic Flow: resolvePluginPaths reads HOME/XDG_STATE_HOME/XDG_CONFIG_HOME/OPENCODE_CONFIG_DIR from env (with homedir fallback) and composes stateDir under XDG_STATE_HOME/opencode-antigravity-provider and configDir under the OpenCode config dir, returning a PluginPaths object.
// Key Components: PluginPaths, resolvePluginPaths, resolveHome

/**
 * Plugin state and config path resolution for opencode-antigravity-provider.
 *
 * State lives at `$XDG_STATE_HOME/opencode-antigravity-provider` (or
 * `~/.local/state/opencode-antigravity-provider` fallback) and is owned by the
 * plugin: backups, profile homes, and runtime state go there. The user config
 * follows the existing OpenCode user config resolution (XDG_CONFIG_HOME or
 * `~/.config/opencode`, ending in `antigravity.json`).
 *
 * The injected `env` and `home` arguments are read but never mutated, so tests
 * and callers can isolate paths in temp directories without touching the real
 * HOME or any XDG environment variable.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export interface PluginPaths {
  configDir: string;
  stateDir: string;
  backupsDir: string;
  profilesDir: string;
  sharedConversationsDir: string;
  userConfigPath: string;
}

function resolveHome(env: NodeJS.ProcessEnv, home?: string): string {
  return home ?? env.HOME ?? process.env.HOME ?? homedir();
}

export function resolvePluginPaths(env?: NodeJS.ProcessEnv, home?: string): PluginPaths {
  const e = env ?? process.env;
  const resolvedHome = resolveHome(e, home);

  const xdgState = e.XDG_STATE_HOME ?? join(resolvedHome, ".local", "state");
  const stateDir = join(xdgState, "opencode-antigravity-provider");

  const xdgConfig = e.XDG_CONFIG_HOME ?? join(resolvedHome, ".config");
  const configDir = e.OPENCODE_CONFIG_DIR ?? join(xdgConfig, "opencode");

  return {
    configDir,
    stateDir,
    backupsDir: join(stateDir, "legacy-backups"),
    profilesDir: join(stateDir, "profiles"),
    sharedConversationsDir: join(stateDir, "shared", "conversations"),
    userConfigPath: join(configDir, "antigravity.json"),
  };
}
