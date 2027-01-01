// Purpose: Idempotent realtime symlink mirroring of user-level Gemini config assets (skills, MCP config) from `<REAL_HOME>/.gemini` into derived profile roots while blocking credential and state paths.
// Data & Logic Flow: validateMirrorEntry rejects traversal, absolute, empty-segment, backslash, and deny-listed paths; ensureHomeMirror inspects each target via lstatSync, keeps matching links untouched, warns on foreign symlinks, replaces empty regular files, and backs up non-empty files/dirs before linking.
// Key Components: DEFAULT_HOME_MIRROR_ENTRIES, validateMirrorEntry, ensureHomeMirror, HomeMirrorResult

import {
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs"
import type { Stats } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { createLogger } from "../logger"
import { errnoCode } from "./home"

const log = createLogger("home-mirror")
const MAX_BACKUP_ATTEMPTS = 1000
const BACKUP_SUFFIX = ".pre-mirror-backup"

export const DEFAULT_HOME_MIRROR_ENTRIES = [
  "config/skills.json",
  "config/mcp_config.json",
] as const

/** The acp_home_mirror entry that names the user's global Gemini MCP config file. */
export const MCP_CONFIG_MIRROR_ENTRY = "config/mcp_config.json"

/**
 * Returns true when `entry` is a valid mirror entry that normalizes exactly to
 * the plugin-owned `config/mcp_config.json` mirror entry. Invalid entries are
 * not mirror entries.
 */
export function isMcpConfigMirrorEntry(entry: string): boolean {
  const validation = validateMirrorEntry(entry)
  if (!validation.ok) return false
  return validation.normalized === MCP_CONFIG_MIRROR_ENTRY
}

/**
 * Result of `cleanupBridgeMcpMirrorLink`. `removed` only for plugin-owned
 * symlinks that were unlinked; `missing` when nothing was there;
 * `foreign-symlink`/`regular-file` for user-owned targets left untouched with
 * a warning; `error` on filesystem failure.
 */
type McpBridgeMirrorCleanupStatus = "removed" | "missing" | "foreign-symlink" | "regular-file" | "error"

export interface McpBridgeMirrorCleanupResult {
  entry: string
  status: McpBridgeMirrorCleanupStatus
  target: string
  reason?: string
}

/**
 * Best-effort cleanup of the plugin-owned `config/mcp_config.json` mirror link
 * in a derived profile gemini root when bridge transport is active. Never
 * deletes or modifies regular files or foreign symlinks, and never writes into
 * user Gemini roots.
 */
export function cleanupBridgeMcpMirrorLink(input: {
  geminiRoot: string
  userGeminiRoot: string
  onDiagnostic?: DiagnosticFn
}): McpBridgeMirrorCleanupResult {
  const { geminiRoot, userGeminiRoot, onDiagnostic } = input
  const entry = MCP_CONFIG_MIRROR_ENTRY
  const source = join(userGeminiRoot, entry)
  const target = join(geminiRoot, entry)

  let targetStat: Stats | undefined
  try {
    targetStat = lstatOrUndefined(target)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    emitDiagnostic(
      onDiagnostic,
      "warn",
      `Failed to inspect acp_home_mirror mirror target; leaving it untouched`,
      { entry, target, error: message },
    )
    return { entry, status: "error", target, reason: message }
  }

  if (targetStat === undefined) {
    emitDiagnostic(onDiagnostic, "debug", "acp_home_mirror mirror target absent; nothing to remove", {
      entry,
      target,
    })
    return { entry, status: "missing", target }
  }

  if (targetStat.isSymbolicLink()) {
    let currentLink: string
    try {
      currentLink = readlinkSync(target)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      emitDiagnostic(
        onDiagnostic,
        "warn",
        `Failed to read acp_home_mirror mirror symlink target; leaving it untouched`,
        { entry, target, error: message },
      )
      return { entry, status: "error", target, reason: message }
    }
    if (symlinkPointsToSource(target, currentLink, source)) {
      try {
        unlinkSync(target)
        emitDiagnostic(onDiagnostic, "debug", "Removed plugin-owned acp_home_mirror mirror symlink", {
          entry,
          target,
          source,
        })
        return { entry, status: "removed", target }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        emitDiagnostic(
          onDiagnostic,
          "warn",
          `Failed to remove acp_home_mirror mirror symlink; leaving it untouched`,
          { entry, target, error: message },
        )
        return { entry, status: "error", target, reason: message }
      }
    }
    emitDiagnostic(
      onDiagnostic,
      "warn",
      "Existing mirror target is a foreign symlink; leaving it untouched",
      { entry, target, currentLink, expected: source },
    )
    return { entry, status: "foreign-symlink", target, reason: `points to ${currentLink}` }
  }

  if (targetStat.isFile() && targetStat.size === 0) {
    emitDiagnostic(
      onDiagnostic,
      "debug",
      "Existing mirror target is an empty regular file; leaving it untouched",
      { entry, target },
    )
    return { entry, status: "regular-file", target, reason: "empty file left untouched" }
  }

  emitDiagnostic(
    onDiagnostic,
    "warn",
    "Existing mirror target is a regular file or directory; leaving it untouched",
    { entry, target },
  )
  return { entry, status: "regular-file", target, reason: "left untouched" }
}

const EXACT_OR_PREFIX_DENY = [
  "antigravity-cli",
  "google_accounts.json",
  "state.json",
  "installation_id",
  "trustedFolders.json",
  "config/config.json",
  "config/projects",
] as const

type HomeMirrorEntryStatus =
  | "linked"
  | "already-linked"
  | "replaced-empty"
  | "backed-up-and-linked"
  | "foreign-symlink"
  | "rejected"
  | "error"

interface HomeMirrorEntryResult {
  entry: string
  status: HomeMirrorEntryStatus
  target?: string
  backupPath?: string
  reason?: string
}

export interface HomeMirrorResult {
  entries: HomeMirrorEntryResult[]
}

type DiagnosticFn = (
  level: "warn" | "debug",
  message: string,
  fields?: Record<string, unknown>,
) => void

function emitDiagnostic(
  onDiagnostic: DiagnosticFn | undefined,
  level: "warn" | "debug",
  message: string,
  fields?: Record<string, unknown>,
): void {
  if (onDiagnostic !== undefined) {
    onDiagnostic(level, message, fields)
    return
  }
  if (level === "warn") {
    log.warn(message, fields)
  } else {
    log.debug(message, fields)
  }
}

function symlinkPointsToSource(target: string, currentLink: string, source: string): boolean {
  if (currentLink === source) {
    return true
  }
  if (resolve(dirname(target), currentLink) === resolve(source)) {
    return true
  }
  try {
    return realpathSync(target) === realpathSync(source)
  } catch {
    // Dangling or unreadable target/source: lexical checks above did not match.
    return false
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (err) {
    if (errnoCode(err) === "ENOENT") {
      return undefined
    }
    throw err
  }
}

function linkTypeForSource(source: string): "dir" | "file" {
  try {
    return statSync(source).isDirectory() ? "dir" : "file"
  } catch {
    // Missing or dangling source: create a file symlink so a later-created
    // file becomes visible immediately without re-running mirror setup.
    return "file"
  }
}

function isDeniedMirrorPath(normalized: string, segments: readonly string[]): boolean {
  for (const denied of EXACT_OR_PREFIX_DENY) {
    if (normalized === denied || normalized.startsWith(`${denied}/`)) {
      return true
    }
  }
  for (const segment of segments) {
    if (segment.startsWith("antigravity-oauth-token")) {
      return true
    }
  }
  return false
}

export function validateMirrorEntry(
  entry: string,
): { ok: true; normalized: string } | { ok: false; reason: string } {
  if (entry.length === 0 || entry.trim().length === 0) {
    return { ok: false, reason: "entry must be a non-empty relative path" }
  }
  if (entry.includes("\\")) {
    return { ok: false, reason: "backslashes are not permitted in mirror entries" }
  }
  if (entry.startsWith("/")) {
    return { ok: false, reason: "absolute paths are not permitted in mirror entries" }
  }
  const segments = entry.split("/")
  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, reason: "empty path segment is not permitted in mirror entries" }
    }
    if (segment === "." || segment === "..") {
      return { ok: false, reason: "relative traversal segment is not permitted in mirror entries" }
    }
  }
  const normalized = segments.join("/")
  if (isDeniedMirrorPath(normalized, segments)) {
    return { ok: false, reason: `mirror entry "${normalized}" is deny-listed` }
  }
  return { ok: true, normalized }
}

function findFreeBackupPath(target: string): string {
  for (let attempt = 0; attempt < MAX_BACKUP_ATTEMPTS; attempt += 1) {
    const candidate =
      attempt === 0 ? `${target}${BACKUP_SUFFIX}` : `${target}${BACKUP_SUFFIX}-${attempt}`
    if (lstatOrUndefined(candidate) === undefined) {
      return candidate
    }
  }
  throw new Error(`No free backup path for ${target} after ${MAX_BACKUP_ATTEMPTS} attempts`)
}

/**
 * Mirror allowlisted user-level Gemini config assets from `userGeminiRoot`
 * into a derived profile `geminiRoot` via symlinks. Fail-open and idempotent:
 * existing links pointing to the expected source are left alone, foreign
 * symlinks are preserved with a warning, empty regular files are replaced, and
 * non-empty regular files or directories are moved to a `.pre-mirror-backup`
 * path before linking.
 */
export function ensureHomeMirror(input: {
  geminiRoot: string
  userGeminiRoot: string
  entries: readonly string[]
  onDiagnostic?: DiagnosticFn
}): HomeMirrorResult {
  const { geminiRoot, userGeminiRoot, entries, onDiagnostic } = input
  const results: HomeMirrorEntryResult[] = []

  for (const entry of entries) {
    const validation = validateMirrorEntry(entry)
    if (!validation.ok) {
      emitDiagnostic(onDiagnostic, "warn", "Rejected invalid acp_home_mirror entry", {
        entry,
        reason: validation.reason,
      })
      results.push({ entry, status: "rejected", reason: validation.reason })
      continue
    }

    const normalized = validation.normalized
    const source = join(userGeminiRoot, normalized)
    const target = join(geminiRoot, normalized)

    try {
      const targetStat = lstatOrUndefined(target)

      if (targetStat === undefined) {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        symlinkSync(source, target, linkTypeForSource(source))
        emitDiagnostic(onDiagnostic, "debug", "Mirrored user gemini asset via symlink", {
          entry: normalized,
          source,
          target,
        })
        results.push({ entry: normalized, status: "linked", target })
        continue
      }

      if (targetStat.isSymbolicLink()) {
        const currentLink = readlinkSync(target)
        if (symlinkPointsToSource(target, currentLink, source)) {
          results.push({ entry: normalized, status: "already-linked", target })
          continue
        }
        emitDiagnostic(
          onDiagnostic,
          "warn",
          "Existing mirror target is a symlink pointing elsewhere; leaving it untouched",
          { entry: normalized, target, currentLink, expected: source },
        )
        results.push({
          entry: normalized,
          status: "foreign-symlink",
          target,
          reason: `points to ${currentLink}`,
        })
        continue
      }

      if (targetStat.isFile() && targetStat.size === 0) {
        unlinkSync(target)
        symlinkSync(source, target, linkTypeForSource(source))
        emitDiagnostic(onDiagnostic, "debug", "Replaced empty file with user gemini mirror symlink", {
          entry: normalized,
          source,
          target,
        })
        results.push({ entry: normalized, status: "replaced-empty", target })
        continue
      }

      const backupPath = findFreeBackupPath(target)
      renameSync(target, backupPath)
      symlinkSync(source, target, linkTypeForSource(source))
      emitDiagnostic(
        onDiagnostic,
        "warn",
        "Backed up existing non-empty target before restoring user gemini mirror symlink",
        { entry: normalized, target, backupPath, source },
      )
      results.push({ entry: normalized, status: "backed-up-and-linked", target, backupPath })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      emitDiagnostic(onDiagnostic, "warn", "Failed to mirror user gemini asset", {
        entry: normalized,
        source,
        target,
        error: message,
      })
      results.push({ entry: normalized, status: "error", target, reason: message })
    }
  }

  return { entries: results }
}
