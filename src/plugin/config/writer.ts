// Purpose: Atomically writes the user config with mode 0600, verified private backups for legacy/unknown content, v2-to-v3 migration, obsolete-key removal, unknown-key preservation, and plugin-lock serialization.
// Data & Logic Flow: writeUserConfig projects legacy/v2 existing content via migrateV2ConfigObject, merges DEFAULT_CONFIG with existing and updates, drops obsolete keys, validates against AntigravityConfigSchema, takes withPluginLock on the config path, backs up legacy/unknown content to legacy-backups/ with SHA-256 verification, then writes via temp file, fsync, and atomic rename. migrateUserConfigV2ToV3 runs a one-way backed-up migration under the same lock.
// Key Components: writeUserConfig, migrateV2ConfigObject, migrateUserConfigV2ToV3, OBSOLETE_CONFIG_KEYS, withPluginLock, backupPrivateFile, BackupInfo, WriteUserConfigResult, fsyncDirectory

/**
 * Atomic config writes, verified private backups, v2-to-v3 migration, and the
 * obsolete-key set.
 *
 * Writes go to a temporary file in the target directory, are fsynced with
 * mode `0600`, and are renamed over the target atomically. Before the first
 * rewrite of v1, v2, legacy-key, or unknown-key content, a mode `0600` backup
 * is written inside the mode `0700` `legacy-backups/` state directory and its
 * size and SHA-256 are verified. A normal v3 settings save creates no backup.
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
  isValidAccountId,
  settingDefinition,
} from "./schema"

/**
 * Removed native and v2 keys that are obsolete in v3. The single authoritative
 * definition: imported by the loader and used by config writes and migration
 * instead of being duplicated.
 */
export const OBSOLETE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "account_selection_strategy",
  "acp_auto_compact_override",
  "acp_footer_show_profile",
  "auto_resume",
  "auto_update",
  "builtin_profile_name",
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
  "max_profiles",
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function resolveLegacyBuiltinName(raw: Record<string, unknown>): string {
  const candidate = raw.builtin_profile_name
  return typeof candidate === "string" && isValidAccountId(candidate) ? candidate : "system"
}

/**
 * Transform a v2 (or v1/missing-version with legacy profile keys) config object
 * into a v3 config object without touching the filesystem.
 *
 * Returns `migrated: false` unchanged when `raw.config_version === 3`.
 */
export function migrateV2ConfigObject(
  raw: Record<string, unknown>,
  options?: { builtinHome?: string; includeBuiltin?: boolean },
): { config: Record<string, unknown>; removedKeys: string[]; migrated: boolean } {
  if (raw.config_version === 3) {
    return { config: { ...raw }, removedKeys: [], migrated: false }
  }

  const next: Record<string, unknown> = { ...raw }
  const legacyBuiltin = resolveLegacyBuiltinName(raw)

  const accounts: Record<string, unknown> = {}
  if (isPlainRecord(raw.accounts)) {
    for (const [id, entry] of Object.entries(raw.accounts)) {
      accounts[id] = isPlainRecord(entry) ? { ...entry } : entry
    }
  }
  if (isPlainRecord(raw.profiles)) {
    for (const [id, entry] of Object.entries(raw.profiles)) {
      accounts[id] = isPlainRecord(entry) ? { ...entry } : entry
    }
  }
  if (
    options?.includeBuiltin === true &&
    typeof options.builtinHome === "string" &&
    options.builtinHome.length > 0 &&
    !Object.prototype.hasOwnProperty.call(accounts, legacyBuiltin)
  ) {
    accounts[legacyBuiltin] = { home: options.builtinHome }
  }

  const hasAccounts = Object.keys(accounts).length > 0
  let defaultAccount = ""
  if (!hasAccounts) {
    defaultAccount = ""
  } else if (typeof raw.default_profile === "string") {
    defaultAccount = raw.default_profile === "default" ? legacyBuiltin : raw.default_profile
  } else if (typeof raw.default_account === "string") {
    defaultAccount = raw.default_account
  } else if (Object.prototype.hasOwnProperty.call(accounts, legacyBuiltin)) {
    defaultAccount = legacyBuiltin
  }

  delete next.profiles
  delete next.default_profile

  const removedKeys: string[] = []
  for (const key of Object.keys(next)) {
    if (OBSOLETE_CONFIG_KEYS.has(key)) {
      delete next[key]
      removedKeys.push(key)
    }
  }

  next.config_version = 3
  next.accounts = accounts
  next.default_account = defaultAccount

  return {
    config: next,
    removedKeys: removedKeys.sort(),
    migrated: true,
  }
}

/**
 * True when the existing file content is v1, v2, legacy-key, or unknown-key
 * content: its `config_version` is not 3, or it carries an obsolete key or a
 * key that is not a registered v3 setting.
 */
function isLegacyOrUnknownContent(existing: Record<string, unknown> | undefined): boolean {
  if (!existing) {
    return false
  }
  const version = existing["config_version"]
  if (version !== 3) {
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

function writeAtomicPrivateJson(directory: string, configPath: string, data: Record<string, unknown>): void {
  const tempPath = join(directory, `.antigravity.json.tmp-${process.pid}-${Date.now()}`)
  const content = JSON.stringify(data, null, 2)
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
}

/**
 * Perform a one-way backed-up v2-to-v3 migration of `antigravity.json` under
 * `withPluginLock`. Missing files and already-v3 files are no-ops. Invalid JSON
 * throws without overwriting the file or creating a backup.
 */
export async function migrateUserConfigV2ToV3(input: {
  directory: string
  env?: NodeJS.ProcessEnv
  now?: Date
  resolveBuiltinHome?: (legacyBuiltinName: string) => { home: string; include: boolean }
}): Promise<{ migrated: boolean; backup?: BackupInfo; removedKeys: string[]; path: string }> {
  const { directory, env, now = new Date(), resolveBuiltinHome } = input
  const configPath = join(directory, "antigravity.json")
  const backupsDir = resolvePluginPaths(env).backupsDir

  if (!existsSync(configPath)) {
    return { migrated: false, removedKeys: [], path: configPath }
  }

  return withPluginLock(configPath, async () => {
    if (!existsSync(configPath)) {
      return { migrated: false, removedKeys: [], path: configPath }
    }

    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(configPath, "utf-8"))
    } catch (error) {
      throw new Error(`cannot migrate user config: ${configPath} contains invalid JSON (${String(error)})`)
    }
    if (!isPlainRecord(raw)) {
      throw new Error(`cannot migrate user config: ${configPath} must contain a JSON object`)
    }
    if (raw.config_version === 3) {
      return { migrated: false, removedKeys: [], path: configPath }
    }

    const legacyBuiltin = resolveLegacyBuiltinName(raw)
    const builtin = resolveBuiltinHome?.(legacyBuiltin)
    const migrated = migrateV2ConfigObject(raw, {
      builtinHome: builtin?.home,
      includeBuiltin: builtin?.include,
    })

    const parsed = AntigravityConfigSchema.safeParse(migrated.config)
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ")
      throw new Error(`failed to validate migrated v3 user config for ${configPath}: ${issues}`)
    }

    const backup = await backupPrivateFile(configPath, backupsDir, "v2-to-v3-migration", now)
    writeAtomicPrivateJson(directory, configPath, migrated.config)

    return {
      migrated: true,
      backup,
      removedKeys: migrated.removedKeys,
      path: configPath,
    }
  })
}

/**
 * Write the user config atomically. `directory` is the config directory
 * containing `antigravity.json`; `env` resolves the state directory for
 * backups. Unknown keys are preserved, known obsolete keys are dropped, v2
 * inputs are migrated in place to v3 after backup, and the result is validated
 * against the v3 schema before anything is written.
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
      let raw: unknown
      try {
        raw = JSON.parse(readFileSync(configPath, "utf-8"))
      } catch (error) {
        throw new Error(`cannot write user config: ${configPath} contains invalid JSON (${String(error)})`)
      }
      if (!isPlainRecord(raw)) {
        throw new Error(`cannot write user config: ${configPath} must contain a JSON object`)
      }
      existing = raw
    }

    const removedKeys: string[] = []
    let base: Record<string, unknown> | undefined = existing
    if (existing && existing.config_version !== 3) {
      const hasLegacyProfileKeys =
        existing.config_version === 2 ||
        Object.prototype.hasOwnProperty.call(existing, "profiles") ||
        Object.prototype.hasOwnProperty.call(existing, "default_profile")
      if (hasLegacyProfileKeys) {
        const migrated = migrateV2ConfigObject(existing)
        base = migrated.config
        removedKeys.push(...migrated.removedKeys)
      }
    }

    const merged: Record<string, unknown> = { ...DEFAULT_CONFIG }
    if (base) {
      for (const [key, value] of Object.entries(base)) {
        merged[key] = value
      }
    }
    for (const [key, value] of Object.entries(updates)) {
      if (value === null || value === undefined) {
        delete merged[key]
      } else {
        merged[key] = value
      }
    }

    for (const key of Object.keys(merged)) {
      if (OBSOLETE_CONFIG_KEYS.has(key)) {
        delete merged[key]
        if (!removedKeys.includes(key)) {
          removedKeys.push(key)
        }
      }
    }
    merged.config_version = 3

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

    writeAtomicPrivateJson(directory, configPath, merged)

    return {
      path: configPath,
      backup,
      removedKeys: removedKeys.sort(),
      preservedUnknownKeys,
      config: parsed.data as AntigravityConfig,
    }
  })
}
