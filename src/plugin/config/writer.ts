// Purpose: Atomically writes the user config with mode 0600, verified private backups for legacy/unknown content, obsolete-key removal, unknown-key preservation, and plugin-lock serialization.
// Data & Logic Flow: writeUserConfig merges DEFAULT_CONFIG with existing and updates, drops obsolete keys, validates against AntigravityConfigSchema, takes withPluginLock on the config path, backs up legacy/unknown content to legacy-backups/ with SHA-256 verification, then writes via temp file, fsync, and atomic rename.
// Key Components: writeUserConfig, OBSOLETE_CONFIG_KEYS, withPluginLock, backupPrivateFile, BackupInfo, WriteUserConfigResult, fsyncDirectory

/**
 * Atomic config writes, verified private backups, and the obsolete-key set.
 *
 * Writes go to a temporary file in the target directory, are fsynced with
 * mode `0600`, and are renamed over the target atomically. Before the first
 * rewrite of v1, legacy-key, or unknown-key content, a mode `0600` backup is
 * written inside the mode `0700` `legacy-backups/` state directory and its
 * size and SHA-256 are verified. A normal v2 settings save creates no backup.
 *
 * All mutations are wrapped in `withPluginLock` so concurrent plugin
 * instances serialize on a state-adjacent lock target.
 *
 * No account email, token, or secret is ever logged or included in results.
 */

import { createHash } from "node:crypto"
import * as fs from "node:fs"
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { lock } from "proper-lockfile"

import { resolvePluginPaths } from "../paths"
import {
  AntigravityConfigSchema,
  type AntigravityConfig,
  DEFAULT_CONFIG,
  settingDefinition,
} from "./schema"

/**
 * Removed native keys that are obsolete in v2. The single authoritative
 * definition: imported by the loader (Task 3) and used by config writes
 * (Task 4) instead of being duplicated.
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
])

export interface BackupInfo {
  path: string
  sha256: string
  size: number
}

export interface WriteUserConfigResult {
  path: string
  backup?: BackupInfo
  removedKeys: string[]
  preservedUnknownKeys: string[]
  config: AntigravityConfig
}

/**
 * Serialize config writes, profile creation, and profile/home deletion
 * across plugin instances. The lock target is the state file itself, so the
 * lockfile lands state-adjacent (next to the file being mutated).
 */
export async function withPluginLock<T>(lockTarget: string, fn: () => Promise<T>): Promise<T> {
  const release = await lock(lockTarget, { stale: 30_000, realpath: false, retries: { retries: 8, minTimeout: 10, maxTimeout: 80 } })
  try {
    return await fn()
  } finally {
    await release()
  }
}

/**
 * Copy `sourcePath` into `backupDir` with mode `0600`, fsync it, then verify
 * byte size and SHA-256 against the original. The backup directory is created
 * with mode `0700`. Throws if the copy or verification fails; the original is
 * never touched and a verified backup is never deleted.
 */
export async function backupPrivateFile(
  sourcePath: string,
  backupDir: string,
  label: string,
  now: Date = new Date(),
  fsModule: typeof fs = fs,
): Promise<BackupInfo> {
  mkdirRecursive(backupDir, 0o700)

  const source = fsModule.readFileSync(sourcePath)
  const size = source.length
  const sha256 = createHash("sha256").update(source).digest("hex")

  const timestamp = now.toISOString().replace(/[:.]/g, "-")
  const backupPath = join(backupDir, `${label}-${timestamp}.bak`)
  const fd = fsModule.openSync(backupPath, "w", 0o600)
  try {
    fsModule.fchmodSync(fd, 0o600)
    fsModule.writeSync(fd, source)
    fsModule.fsyncSync(fd)
  } finally {
    fsModule.closeSync(fd)
  }

  const backup = fsModule.readFileSync(backupPath)
  if (backup.length !== size) {
    try {
      fsModule.unlinkSync(backupPath)
    } catch {
      // Best effort: never delete a verified backup; this one is unverified.
    }
    throw new Error(`backup verification failed: size mismatch for ${sourcePath}`)
  }
  if (createHash("sha256").update(backup).digest("hex") !== sha256) {
    try {
      fsModule.unlinkSync(backupPath)
    } catch {
      // Best effort: never delete a verified backup; this one is unverified.
    }
    throw new Error(`backup verification failed: SHA-256 mismatch for ${sourcePath}`)
  }

  return { path: backupPath, sha256, size }
}

function mkdirRecursive(dir: string, mode: number): void {
  mkdirSync(dir, { recursive: true, mode })
  chmodSync(dir, mode)
}

/**
 * True when the existing file content is v1, legacy-key, or unknown-key
 * content: it lacks `config_version: 2`, or it carries an obsolete native key
 * or a key that is not a registered v2 setting.
 */
function isLegacyOrUnknownContent(existing: Record<string, unknown> | undefined): boolean {
  if (!existing) {
    return false
  }
  const version = existing["config_version"]
  if (version === undefined || version === 1) {
    return true
  }
  for (const key of Object.keys(existing)) {
    if (key === "$schema") {
      continue
    }
    if (OBSOLETE_CONFIG_KEYS.has(key) || settingDefinition(key) === undefined) {
      return true
    }
  }
  return false
}

export function fsyncDirectory(dir: string): void {
  let dirFd: number | null = null
  try {
    dirFd = openSync(dir, "r")
    fsyncSync(dirFd)
  } catch {
    // Best effort: the rename itself is already atomic.
  } finally {
    if (dirFd !== null) {
      closeSync(dirFd)
    }
  }
}

/**
 * Write the user config atomically. `directory` is the config directory
 * containing `antigravity.json`; `env` resolves the state directory for
 * backups. Unknown keys are preserved, known obsolete keys are dropped, and
 * the result is validated against the v2 schema before anything is written.
 */
export async function writeUserConfig(input: {
  directory: string
  updates: Record<string, unknown>
  reason: "settings-save" | "explicit-migration"
  env?: NodeJS.ProcessEnv
  now?: Date
}): Promise<WriteUserConfigResult> {
  const { directory, updates, reason, env, now = new Date() } = input
  const configPath = join(directory, "antigravity.json")
  const backupsDir = resolvePluginPaths(env).backupsDir

  // The lock target's parent must exist before locking; the directory is
  // created idempotently outside the lock so lock acquisition cannot hang.
  mkdirSync(directory, { recursive: true })

  return withPluginLock(configPath, async () => {
    let existing: Record<string, unknown> | undefined
    if (existsSync(configPath)) {
      try {
        existing = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>
      } catch (error) {
        throw new Error(`cannot write user config: ${configPath} contains invalid JSON (${String(error)})`)
      }
    }

    const merged: Record<string, unknown> = { ...DEFAULT_CONFIG }
    if (existing) {
      for (const [key, value] of Object.entries(existing)) {
        merged[key] = value
      }
    }
    for (const [key, value] of Object.entries(updates)) {
      merged[key] = value
    }

    const removedKeys: string[] = []
    for (const key of Object.keys(merged)) {
      if (OBSOLETE_CONFIG_KEYS.has(key)) {
        delete merged[key]
        removedKeys.push(key)
      }
    }
    merged.config_version = 2

    const parsed = AntigravityConfigSchema.safeParse(merged)
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ")
      throw new Error(`failed to validate user config for ${configPath}: ${issues}`)
    }

    const preservedUnknownKeys = Object.keys(merged)
      .filter((key) => key !== "$schema" && !OBSOLETE_CONFIG_KEYS.has(key) && settingDefinition(key) === undefined)
      .sort()

    let backup: BackupInfo | undefined
    if (isLegacyOrUnknownContent(existing)) {
      backup = await backupPrivateFile(configPath, backupsDir, reason, now)
    }

    const tempPath = join(directory, `.antigravity.json.tmp-${process.pid}-${Date.now()}`)
    const content = JSON.stringify(merged, null, 2)
    const fd = openSync(tempPath, "w", 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeSync(fd, content)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tempPath, configPath)
    fsyncDirectory(directory)

    return {
      path: configPath,
      backup,
      removedKeys: removedKeys.sort(),
      preservedUnknownKeys,
      config: parsed.data as AntigravityConfig,
    }
  })
}
