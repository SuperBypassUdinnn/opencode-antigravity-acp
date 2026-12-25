// Purpose: Removes the legacy antigravity-accounts.json only after a verified private backup (mode 0600 in mode 0700 legacy-backups/), never parsing or logging account contents, and never deleting backups.
// Data & Logic Flow: cleanupLegacyAccounts returns absent when no accounts file exists; otherwise takes withPluginLock, re-checks under lock, backs up via backupPrivateFile, unlinks the original, fsyncs the config dir, and returns purged; any failure returns preserved with the original left intact.
// Key Components: cleanupLegacyAccounts, LegacyAccountsResult, LEGACY_ACCOUNTS_FILE

/**
 * Legacy native account cleanup.
 *
 * Copies `antigravity-accounts.json` from the OpenCode user config directory
 * into `legacy-backups/` (mode `0600` backup inside a mode `0700` directory),
 * verifies size and SHA-256, and only then unlinks the original. The account
 * file is never parsed or logged: no email, token, or identifier enters a
 * diagnostic or result. Backups are never deleted automatically.
 *
 * Cleanup runs only when explicitly called after the effective config passes
 * v2 load and validation; this module wires no startup call.
 */

import { closeSync, existsSync, fsyncSync, openSync, unlinkSync } from "node:fs"
import { join } from "node:path"

import { backupPrivateFile, type BackupInfo, fsyncDirectory, withPluginLock } from "../config/writer"
import type { PluginPaths } from "../paths"

const LEGACY_ACCOUNTS_FILE = "antigravity-accounts.json"

export type LegacyAccountsResult =
  | { status: "absent" }
  | { status: "purged"; backup: BackupInfo }
  | { status: "preserved"; reason: string; backup?: BackupInfo }

/**
 * Remove the legacy native accounts file after a verified private backup.
 * Returns `absent` when there is nothing to clean up, `purged` when the file
 * was copied, verified, and unlinked, or `preserved` when a failure left the
 * original in place (the backup is never deleted).
 */
export async function cleanupLegacyAccounts(input: {
  configDir: string
  paths: PluginPaths
  now?: Date
}): Promise<LegacyAccountsResult> {
  const { configDir, paths, now } = input
  const accountsPath = join(configDir, LEGACY_ACCOUNTS_FILE)

  // Nothing to clean up: avoid taking the lock (and creating it) when the
  // legacy file is absent, so a no-op cleanup stays a true no-op.
  if (!existsSync(accountsPath)) {
    return { status: "absent" }
  }

  try {
    return await withPluginLock(accountsPath, async () => {
      // Re-check under the lock: another instance may have purged it first.
      if (!existsSync(accountsPath)) {
        return { status: "absent" }
      }
      const backup = await backupPrivateFile(accountsPath, paths.backupsDir, "antigravity-accounts", now)
      unlinkSync(accountsPath)
      fsyncDirectory(configDir)
      return { status: "purged", backup }
    })
  } catch (error) {
    // Any failure (lock, copy, verification, or unlink) preserves the
    // original and reports the stage; backups are never deleted.
    return {
      status: "preserved",
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
