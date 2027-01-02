// Purpose: Tier 1 zero-cache-miss live configuration reference: an AntigravityConfig handle that reloads from disk only when the user or project config file fingerprint (mtimeMs, size, existence) changes, with change-gated subscriber notification.
// Data & Logic Flow: createLiveConfigRef captures the (userPath, projectPath) fingerprint at construction; current() re-stats cheaply and calls load() only on fingerprint change; refresh() always reloads and notifies subscribers only when JSON.stringify(config) differs; subscribe returns an unsubscribe that isolates failing listeners.
// Key Components: TIER1_HOT_RELOAD_KEYS, LiveConfigRef, LiveConfigRefOptions, createLiveConfigRef, statFingerprint

import { statSync } from "node:fs";
import {
  getProjectConfigPath,
  getUserConfigPath,
  loadConfigState,
} from "./loader";
import type { AntigravityConfig, SettingKey } from "./schema";

// ---------------------------------------------------------------------------
// Tier 1 zero-cache-miss hot-reload keys
// ---------------------------------------------------------------------------

/**
 * Setting keys that apply on the very next turn through LiveConfigRef with
 * zero restartPending and zero agy child respawn. Tier 2/3 keys (tool/MCP
 * surface, deid, agy spawn flags) intentionally remain outside this set and
 * mark restartPending in SettingsService instead.
 */
export const TIER1_HOT_RELOAD_KEYS: ReadonlySet<SettingKey> = new Set([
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
]);

// ---------------------------------------------------------------------------
// File fingerprint helpers
// ---------------------------------------------------------------------------

interface FileFingerprint {
  readonly exists: boolean;
  readonly mtimeMs: number;
  readonly size: number;
}

interface LiveFingerprint {
  readonly user: FileFingerprint;
  readonly project: FileFingerprint;
}

function statFingerprint(path: string): FileFingerprint {
  try {
    const stat = statSync(path);
    return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Fail-open: a missing or unreadable config file is treated as absent so
    // the loader falls back to defaults instead of crashing a turn.
    if (code === "ENOENT" || code === "EACCES") {
      return { exists: false, mtimeMs: 0, size: 0 };
    }
    throw error;
  }
}

function liveFingerprint(directory: string, env?: NodeJS.ProcessEnv): LiveFingerprint {
  return {
    user: statFingerprint(getUserConfigPath(env)),
    project: statFingerprint(getProjectConfigPath(directory)),
  };
}

function fingerprintsEqual(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.exists === b.exists && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

// ---------------------------------------------------------------------------
// LiveConfigRef
// ---------------------------------------------------------------------------

export interface LiveConfigRef {
  current(): AntigravityConfig;
  refresh(): AntigravityConfig;
  subscribe(
    listener: (next: AntigravityConfig, prev: AntigravityConfig) => void,
  ): () => void;
}

export interface LiveConfigRefOptions {
  readonly directory: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly initial?: AntigravityConfig;
  readonly load?: typeof loadConfigState;
}

export function createLiveConfigRef(opts: LiveConfigRefOptions): LiveConfigRef {
  const directory = opts.directory;
  const env = opts.env;
  const load = opts.load ?? loadConfigState;

  let cachedConfig: AntigravityConfig | undefined;
  let cachedFingerprint: LiveFingerprint | undefined;

  const listeners = new Set<
    (next: AntigravityConfig, prev: AntigravityConfig) => void
  >();

  function notify(next: AntigravityConfig, prev: AntigravityConfig): void {
    for (const listener of [...listeners]) {
      try {
        listener(next, prev);
      } catch (error) {
        // Listener faults are isolated: one failing listener never breaks
        // the remaining subscribers.
        void error;
      }
    }
  }

  function currentFingerprint(): LiveFingerprint {
    return liveFingerprint(directory, env);
  }

  function ensureLoaded(): AntigravityConfig {
    const fingerprint = currentFingerprint();
    if (
      cachedConfig !== undefined &&
      cachedFingerprint !== undefined &&
      fingerprintsEqual(fingerprint.user, cachedFingerprint.user) &&
      fingerprintsEqual(fingerprint.project, cachedFingerprint.project)
    ) {
      return cachedConfig;
    }
    const next =
      opts.initial !== undefined && cachedConfig === undefined
        ? opts.initial
        : load(directory, env).config;
    cachedConfig = next;
    cachedFingerprint = fingerprint;
    return next;
  }

  return {
    current(): AntigravityConfig {
      return ensureLoaded();
    },
    refresh(): AntigravityConfig {
      const next = load(directory, env).config;
      const prev = cachedConfig ?? next;
      cachedConfig = next;
      cachedFingerprint = currentFingerprint();
      if (JSON.stringify(next) !== JSON.stringify(prev)) {
        notify(next, prev);
      }
      return next;
    },
    subscribe(
      listener: (next: AntigravityConfig, prev: AntigravityConfig) => void,
    ): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
