/**
 * Provenance-aware v2 configuration loader.
 *
 * Loads configuration from the user config file and the project config file,
 * parses every present key against its registry schema, merges valid values
 * in defaults → user → project order, and reports per-key diagnostics without
 * failing the whole load on a single bad key.
 *
 * Priority (lowest to highest):
 *   1. Schema defaults (DEFAULT_CONFIG)
 *   2. User config file (getUserConfigPath)
 *   3. Project config file (getProjectConfigPath)
 *
 * `profiles`, `default_profile` and `max_profiles` are user-only keys: they
 * are accepted from the user file, but ignored from the project file with a
 * `user-only-ignored` diagnostic while other valid project keys still apply.
 *
 * No file is ever written by this module.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  DEFAULT_CONFIG,
  type AntigravityConfig,
  type SettingKey,
  settingDefinition,
} from "./schema";
import { createLogger } from "../logger";

const log = createLogger("config");

/**
 * Removed native keys that are obsolete in v2. Present in a config file they
 * produce a `legacy-key` diagnostic and are ignored. Kept in sync with the
 * obsolete-key set used by config writes (Task 4).
 */
export const OBSOLETE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "account_selection_strategy",
  "auto_resume",
  "auto_update",
  "cli_first",
  "claude_tool_hardening",
  "compact_system_prompt",
  "compact_system_prompt_chars",
  "empty_response_max_attempts",
  "empty_response_retry_delay_ms",
  "free_tier_first",
  "google_search",
  "keep_thinking",
  "log_dir",
  "max_rate_limit_wait_seconds",
  "native_envelope",
  "pid_offset_enabled",
  "proactive_refresh_buffer_seconds",
  "proactive_refresh_check_interval_seconds",
  "proactive_token_refresh",
  "quota_fallback",
  "recovery",
  "resume_text",
  "sanitize_payload_scope",
  "session_recovery",
  "signature_cache",
  "switch_on_first_rate_limit",
  "thinking",
  "quiet_mode",
  "web_search",
]);

export interface ConfigDiagnostic {
  severity: "error" | "warning";
  code:
    | "invalid-json"
    | "invalid-value"
    | "legacy-key"
    | "unknown-key"
    | "user-only-ignored"
    | "invalid-profile-reference"
    | "profile-limit-exceeded";
  key?: string;
  source: "user" | "project";
  path: string;
  message: string;
}

export interface ConfigSource {
  scope: "user" | "project";
  path: string;
  exists: boolean;
  version?: number;
}

export interface LoadedConfig {
  config: AntigravityConfig;
  usable: boolean;
  diagnostics: ConfigDiagnostic[];
  provenance: Record<string, "default" | "user" | "project">;
  ignoredKeys: Array<{ key: string; source: "user" | "project"; path: string; reason: string }>;
  sources: { user: ConfigSource; project: ConfigSource };
}

type FileRead =
  | { ok: true; value: unknown; version: number | undefined }
  | { ok: false; code: "missing" | "unreadable" | "invalid-json"; path: string };

// =============================================================================
// Path utilities
// =============================================================================

/**
 * Get the config directory path with the following precedence:
 *   1. OPENCODE_CONFIG_DIR from the supplied env (or process env)
 *   2. XDG_CONFIG_HOME from the supplied env (or process env)
 *   3. <HOME>/.config where HOME comes from the supplied env, then process
 *      env, then os.homedir()
 *
 * The injected `env` is read but never mutated, so tests can isolate the user
 * config path in a temp directory without touching the real HOME.
 */
function getConfigDir(env?: NodeJS.ProcessEnv): string {
  const e = env ?? process.env;
  if (e.OPENCODE_CONFIG_DIR) {
    return e.OPENCODE_CONFIG_DIR;
  }
  const home = e.HOME ?? process.env.HOME ?? homedir();
  const xdgConfig = e.XDG_CONFIG_HOME ?? join(home, ".config");
  return join(xdgConfig, "opencode");
}

/**
 * Get the user-level config file path. The optional `env` is injected by
 * callers and tests; process env is only the fallback.
 */
export function getUserConfigPath(env?: NodeJS.ProcessEnv): string {
  return join(getConfigDir(env), "antigravity.json");
}

/**
 * Get the project-level config file path: `<directory>/.opencode/antigravity.json`.
 */
export function getProjectConfigPath(directory: string): string {
  return join(directory, ".opencode", "antigravity.json");
}

// =============================================================================
// File reading
// =============================================================================

function readConfigFile(path: string): FileRead {
  if (!existsSync(path)) {
    return { ok: false, code: "missing", path };
  }
  let content: string;
  try {
    content = readFileSync(path, "utf-8");
  } catch (error) {
    log.warn("Failed to read config file", { path, error: String(error) });
    return { ok: false, code: "unreadable", path };
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    if (error instanceof SyntaxError) {
      log.warn("Invalid JSON in config file", { path, error: error.message });
    } else {
      log.warn("Failed to parse config file", { path, error: String(error) });
    }
    return { ok: false, code: "invalid-json", path };
  }
  let version: number | undefined;
  if (isPlainObject(value)) {
    const declared = (value as Record<string, unknown>).config_version;
    version = typeof declared === "number" ? declared : undefined;
  }
  return { ok: true, value, version };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// =============================================================================
// Per-key parsing
// =============================================================================

/**
 * Parse a single present key against its registry schema. A malformed value
 * is reported by the caller as invalid-value with a schema-default fallback,
 * so valid sibling keys are never dropped.
 */
function parsePresentKey(key: string, rawValue: unknown): { ok: true; value: unknown } | { ok: false } {
  const definition = settingDefinition(key);
  if (!definition) {
    return { ok: false };
  }
  try {
    return { ok: true, value: definition.schema.parse(rawValue) };
  } catch (error) {
    log.warn("Invalid value for config key", { key, error: String(error) });
    return { ok: false };
  }
}

// =============================================================================
// Main loader
// =============================================================================

function configDiagnostic(
  code: ConfigDiagnostic["code"],
  severity: ConfigDiagnostic["severity"],
  source: "user" | "project",
  path: string,
  message: string,
  key?: string,
): ConfigDiagnostic {
  return { severity, code, key, source, path, message };
}

function ignoredEntry(
  key: string,
  source: "user" | "project",
  path: string,
  reason: string,
): LoadedConfig["ignoredKeys"][number] {
  return { key, source, path, reason };
}

function applySource(
  input: unknown,
  source: "user" | "project",
  path: string,
  config: Record<string, unknown>,
  provenance: LoadedConfig["provenance"],
  diagnostics: ConfigDiagnostic[],
  ignoredKeys: LoadedConfig["ignoredKeys"],
): void {
  if (!isPlainObject(input)) {
    return;
  }
  for (const [key, rawValue] of Object.entries(input)) {
    // Optional root metadata; excluded from the registry and never reported.
    if (key === "$schema") {
      continue;
    }
    const definition = settingDefinition(key);
    if (!definition) {
      if (OBSOLETE_CONFIG_KEYS.has(key)) {
        diagnostics.push(
          configDiagnostic(
            "legacy-key",
            "warning",
            source,
            path,
            `obsolete native key "${key}" is ignored in the v2 config`,
            key,
          ),
        );
        ignoredKeys.push(ignoredEntry(key, source, path, "obsolete native key; ignored in v2 config"));
      } else {
        diagnostics.push(
          configDiagnostic(
            "unknown-key",
            "warning",
            source,
            path,
            `unknown key "${key}" is not a registered v2 setting and is ignored`,
            key,
          ),
        );
        ignoredKeys.push(ignoredEntry(key, source, path, "not a registered v2 setting; ignored"));
      }
      continue;
    }
    // User-only keys are accepted from the user file only; the project file
    // must not override profile ownership.
    if (source === "project" && definition.scope === "user") {
      diagnostics.push(
        configDiagnostic(
          "user-only-ignored",
          "warning",
          source,
          path,
          `user-only key "${key}" from the project config is ignored; only the user config may set it`,
          key,
        ),
      );
      ignoredKeys.push(ignoredEntry(key, source, path, "user-only setting; project config ignored it"));
      continue;
    }
    const parsed = parsePresentKey(key, rawValue);
    if (!parsed.ok) {
      diagnostics.push(
        configDiagnostic(
          "invalid-value",
          "warning",
          source,
          path,
          `invalid value for key "${key}"; falling back to the schema default`,
          key,
        ),
      );
      continue;
    }
    const settingKey = key as SettingKey;
    config[settingKey] = parsed.value;
    provenance[settingKey] = source;
  }
}

export function loadConfigState(directory: string, env?: NodeJS.ProcessEnv): LoadedConfig {
  const userPath = getUserConfigPath(env);
  const projectPath = getProjectConfigPath(directory);

  const userRead = readConfigFile(userPath);
  const projectRead = readConfigFile(projectPath);

  const configRecord: Record<string, unknown> = { ...structuredClone(DEFAULT_CONFIG) };
  const diagnostics: ConfigDiagnostic[] = [];
  const ignoredKeys: LoadedConfig["ignoredKeys"] = [];
  const provenance: LoadedConfig["provenance"] = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    provenance[key] = "default";
  }
  provenance["acp_thought_level"] = "default";

  let usable = true;

  if (!userRead.ok) {
    if (userRead.code === "invalid-json" || userRead.code === "unreadable") {
      usable = false;
      diagnostics.push(
        configDiagnostic(
          "invalid-json",
          "error",
          "user",
          userPath,
          `could not load the user config file at ${userPath}; falling back to defaults`,
        ),
      );
    }
  } else {
    applySource(userRead.value, "user", userPath, configRecord, provenance, diagnostics, ignoredKeys);
  }

  if (!projectRead.ok) {
    if (projectRead.code === "invalid-json" || projectRead.code === "unreadable") {
      usable = false;
      diagnostics.push(
        configDiagnostic(
          "invalid-json",
          "error",
          "project",
          projectPath,
          `could not load the project config file at ${projectPath}; falling back to defaults`,
        ),
      );
    }
  } else {
    applySource(projectRead.value, "project", projectPath, configRecord, provenance, diagnostics, ignoredKeys);
  }

  // Cross-field profile validation runs after the merge: default_profile must
  // reference an existing named profile (or the built-in default), and the
  // named profile count may not exceed max_profiles.
  const defaultProfile = configRecord.default_profile as string;
  const profiles = configRecord.profiles as Record<string, unknown>;
  const maxProfiles = configRecord.max_profiles as number;

  if (
    defaultProfile !== "default" &&
    !Object.prototype.hasOwnProperty.call(profiles, defaultProfile)
  ) {
    diagnostics.push(
      configDiagnostic(
        "invalid-profile-reference",
        "warning",
        "user",
        userPath,
        `default_profile "${defaultProfile}" is not "default" or a defined named profile; the built-in "default" profile is used`,
        "default_profile",
      ),
    );
  }
  const namedProfileCount = Object.keys(profiles).length;
  if (namedProfileCount > maxProfiles) {
    diagnostics.push(
      configDiagnostic(
        "profile-limit-exceeded",
        "warning",
        "user",
        userPath,
        `named profiles (${namedProfileCount}) exceed max_profiles (${maxProfiles}); profile creation beyond the limit is blocked`,
        "profiles",
      ),
    );
  }

  return {
    config: configRecord as AntigravityConfig,
    usable,
    diagnostics,
    provenance,
    ignoredKeys,
    sources: {
      user: {
        scope: "user",
        path: userPath,
        exists: existsSync(userPath),
        version: userRead.ok ? userRead.version : undefined,
      },
      project: {
        scope: "project",
        path: projectPath,
        exists: existsSync(projectPath),
        version: projectRead.ok ? projectRead.version : undefined,
      },
    },
  };
}

export function loadConfig(directory: string): AntigravityConfig {
  return loadConfigState(directory).config;
}

// =============================================================================
// Compatibility helpers (kept for existing index.ts exports)
// =============================================================================

/**
 * Check whether a config file exists at the given path.
 */
export function configExists(path: string): boolean {
  return existsSync(path);
}

/**
 * Get the default logs directory.
 */
export function getDefaultLogsDir(): string {
  return join(getConfigDir(), "antigravity-logs");
}
