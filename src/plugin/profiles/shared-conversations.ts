// Purpose: Idempotent setup and legacy migration linking plugin-managed `<geminiRoot>/antigravity-cli/conversations` to the shared OpenCode-scoped conversations directory.
// Data & Logic Flow: ensureSharedConversationsLink ensures both directories exist (0700), inspects the target via lstatSync, preserves foreign/dangling symlinks and self-aliased directories fail-open, migrates regular files from legacy directories with atomic link+unlink moves (EEXIST routes to non-overwriting conflict backups; EXDEV/EPERM/ENOTSUP/ENOSYS fall back to COPYFILE_EXCL copy+unlink), and replaces the empty directory with a symlink.
// Key Components: SharedConversationsResult, ensureSharedConversationsLink, moveFileNoOverwrite, moveIntoBackupDir, unlinkedResult

import {
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs"
import type { Stats } from "node:fs"
import { join } from "node:path"

import { createLogger } from "../logger"
import { errnoCode } from "./home"


const log = createLogger("shared-conversations")
const CLI_DIR_NAME = "antigravity-cli"
const CONVERSATIONS_DIR_NAME = "conversations"
const CONFLICT_BACKUP_DIR_NAME = "conversations.conflict-backup"
const LINK_FALLBACK_CODES = new Set(["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"])
const MAX_BACKUP_ATTEMPTS = 1000


export interface SharedConversationsResult {
  linked: boolean
  migratedFiles: number
  conflictFiles: number
  reason?: "already-linked" | "foreign-symlink" | "error"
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
  if (level === "warn") {
    log.warn(message, fields)
  } else {
    log.debug(message, fields)
  }
  onDiagnostic?.(level, message, fields)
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


function unlinkedResult(
  reason: "foreign-symlink" | "error",
  migratedFiles = 0,
  conflictFiles = 0,
): SharedConversationsResult {
  return { linked: false, migratedFiles, conflictFiles, reason }
}


/**
 * Moves a regular file without ever replacing `dst`. `linkSync` and
 * `COPYFILE_EXCL` both fail atomically with `EEXIST` when `dst` exists, which
 * callers use for collision detection. If removing `src` fails after the
 * link/copy succeeded, the error propagates and both files remain.
 */
function moveFileNoOverwrite(src: string, dst: string): void {
  try {
    linkSync(src, dst)
  } catch (err) {
    const code = errnoCode(err)
    if (code === undefined || !LINK_FALLBACK_CODES.has(code)) {
      throw err
    }
    copyFileSync(src, dst, constants.COPYFILE_EXCL)
  }
  unlinkSync(src)
}


function moveIntoBackupDir(src: string, backupDir: string, entryName: string): void {
  const stamp = Date.now()
  for (let attempt = 0; attempt < MAX_BACKUP_ATTEMPTS; attempt += 1) {
    const name = attempt === 0 ? entryName : `${entryName}.${stamp}-${attempt}`
    try {
      moveFileNoOverwrite(src, join(backupDir, name))
      return
    } catch (err) {
      if (errnoCode(err) !== "EEXIST") {
        throw err
      }
    }
  }
  throw new Error(`No free backup name for ${entryName} after ${MAX_BACKUP_ATTEMPTS} attempts`)
}


export function ensureSharedConversationsLink(input: {
  geminiRoot: string
  sharedConversationsDir: string
  onDiagnostic?: DiagnosticFn
}): SharedConversationsResult {
  const { geminiRoot, sharedConversationsDir, onDiagnostic } = input
  let migratedFiles = 0
  let conflictFiles = 0

  try {
    mkdirSync(sharedConversationsDir, { recursive: true, mode: 0o700 })
    const cliDir = join(geminiRoot, CLI_DIR_NAME)
    mkdirSync(cliDir, { recursive: true, mode: 0o700 })

    const target = join(cliDir, CONVERSATIONS_DIR_NAME)
    const targetStat = lstatOrUndefined(target)

    if (targetStat === undefined) {
      symlinkSync(sharedConversationsDir, target, "dir")
      emitDiagnostic(onDiagnostic, "debug", "Linked conversations directory to shared store", {
        target,
        sharedConversationsDir,
      })
      return { linked: true, migratedFiles: 0, conflictFiles: 0 }
    }

    if (targetStat.isSymbolicLink()) {
      const sharedReal = realpathSync(sharedConversationsDir)
      let targetReal: string
      try {
        targetReal = realpathSync(target)
      } catch (err) {
        if (errnoCode(err) === "ENOENT") {
          emitDiagnostic(
            onDiagnostic,
            "warn",
            "Existing conversations symlink is dangling; leaving it untouched",
            { target },
          )
          return unlinkedResult("foreign-symlink")
        }
        throw err
      }

      if (targetReal === sharedReal) {
        return {
          linked: true,
          migratedFiles: 0,
          conflictFiles: 0,
          reason: "already-linked",
        }
      }

      emitDiagnostic(
        onDiagnostic,
        "warn",
        "Existing conversations symlink points outside shared store; leaving it untouched",
        { target, targetReal },
      )
      return unlinkedResult("foreign-symlink")
    }

    if (!targetStat.isDirectory()) {
      emitDiagnostic(
        onDiagnostic,
        "warn",
        "Existing conversations path is neither a directory nor a symlink; leaving it untouched",
        { target },
      )
      return unlinkedResult("error")
    }

    if (realpathSync(target) === realpathSync(sharedConversationsDir)) {
      return { linked: true, migratedFiles: 0, conflictFiles: 0, reason: "already-linked" }
    }

    const entries = readdirSync(target, { withFileTypes: true })
    const nonRegularEntries = entries.filter((entry) => !entry.isFile())
    if (nonRegularEntries.length > 0) {
      emitDiagnostic(
        onDiagnostic,
        "warn",
        "Existing conversations directory contains non-regular entries; skipping migration to avoid data loss",
        { target, nonRegularCount: nonRegularEntries.length },
      )
      return unlinkedResult("error")
    }

    const conflictBackupDir = join(cliDir, CONFLICT_BACKUP_DIR_NAME)
    for (const entry of entries) {
      const src = join(target, entry.name)
      try {
        moveFileNoOverwrite(src, join(sharedConversationsDir, entry.name))
        migratedFiles += 1
      } catch (err) {
        if (errnoCode(err) !== "EEXIST") {
          throw err
        }
        mkdirSync(conflictBackupDir, { recursive: true, mode: 0o700 })
        moveIntoBackupDir(src, conflictBackupDir, entry.name)
        conflictFiles += 1
      }
    }

    rmdirSync(target)
    symlinkSync(sharedConversationsDir, target, "dir")

    if (conflictFiles > 0) {
      emitDiagnostic(
        onDiagnostic,
        "warn",
        "Backed up conflicting legacy conversation files instead of overwriting shared store",
        { conflictBackupDir, conflictFiles, migratedFiles },
      )
    } else if (migratedFiles > 0) {
      emitDiagnostic(onDiagnostic, "debug", "Migrated legacy conversation files into shared store", {
        target,
        sharedConversationsDir,
        migratedFiles,
      })
    }

    return { linked: true, migratedFiles, conflictFiles }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    emitDiagnostic(onDiagnostic, "warn", "Failed to link shared conversations directory", {
      geminiRoot,
      sharedConversationsDir,
      error: message,
      migratedFiles,
      conflictFiles,
    })
    return unlinkedResult("error", migratedFiles, conflictFiles)
  }
}
