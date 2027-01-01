// Purpose: Auxiliary tool guard enforcing no workspace tools in aux agy sessions via a deny-all settings file.
// Data & Logic Flow: The guard derives the aux gemini dir and prepare() idempotently writes deny-all settings on every aux prompt.
// Key Components: AUX_PERMISSIONS_DENY, AuxiliaryToolGuard, CreateAuxiliaryToolGuardOptions, createAuxiliaryToolGuard.

/**
 * Auxiliary tool guard: enforces that auxiliary agy sessions (`title`,
 * `compaction`, `generate`) execute no workspace tools.
 *
 * Spike S7 verified that a dedicated agy state directory whose
 * `settings.json` carries `permissions.deny` for `command(*)`, `read_file(*)`,
 * `write_file(*)`, `read_url(*)`, `execute_url(*)` and `mcp(*)` blocks all
 * listed tools even with `agentMode: "auto"` and `toolPermission:
 * "always-proceed"`. Spawning the auxiliary child with `--cli_dir_name aux`
 * redirects its CLI settings and logs to
 * `<gemini-dir>/antigravity-cli/aux/` while sharing the profile's single
 * primary login under `<profile.home>/.gemini`.
 *
 * `prepare` is invoked by the ACP runtime after an auxiliary session is
 * established and before `conn.prompt`. It idempotently writes the deny-all
 * settings into the auxiliary `cli_dir_name` subdir. Primary settings at
 * `<profile.home>/.gemini/antigravity-cli/settings.json` are never modified.
 * Text instructions alone are never enforcement: the settings file is the
 * enforcement, and it is (re)verified on every aux prompt and re-written if
 * the dir is recreated.
 *
 * No prompt contents are passed to or logged by the guard; only the agy
 * connection, session id and profile are supplied. All file system access is
 * asynchronous (`fs/promises`) so no synchronous fs work runs on the shared
 * connection's event loop. Directory derivation, path precomputation, directory
 * creation, settings read, and conditional write are split into small
 * single-responsibility steps.
 */

import { join } from "node:path"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { AcpConnection } from "./connection"
import type { ProfileInfo } from "../profiles/service"
import { createLogger } from "../logger"

export const AUX_PERMISSIONS_DENY: readonly string[] = [
  "command(*)",
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
]

const DEFAULT_AUX_CLI_DIR_NAME = "aux"
const AUX_SETTINGS_FILENAME = "settings.json"

export interface AuxiliaryToolGuard {
  prepare(input: {
    conn: AcpConnection
    sessionId: string
    profile: ProfileInfo
  }): Promise<void>
}

export interface CreateAuxiliaryToolGuardOptions {
  onDiagnostic: (
    level: "warn" | "debug",
    message: string,
    fields?: Record<string, unknown>,
  ) => void
  // Override for the auxiliary gemini dir, primarily for tests. When absent
  // the dir is derived from the profile home as `<profile.home>/.gemini`.
  auxGeminiDir?: string
  // Subdirectory under `<auxGeminiDir>/antigravity-cli/` where auxiliary
  // deny-all settings live (matches `--cli_dir_name`). Defaults to `"aux"`.
  auxCliDirName?: string
}

export function createAuxiliaryToolGuard(options: CreateAuxiliaryToolGuardOptions): AuxiliaryToolGuard {
  const log = createLogger("aux-guard")
  const auxCliDirName =
    options.auxCliDirName && options.auxCliDirName.length > 0
      ? options.auxCliDirName
      : DEFAULT_AUX_CLI_DIR_NAME

  const desiredSettings = JSON.stringify(
    { permissions: { deny: [...AUX_PERMISSIONS_DENY] } },
    null,
    2,
  ) + "\n"

  // Derive the auxiliary gemini dir for a profile. Shared by the guard and the
  // runtime so both the settings subdir and the aux child's `--gemini-dir`
  // resolve to `<profile.home>/.gemini`, allowing auxiliary turns to share the
  // profile's single primary login while `--cli_dir_name <auxCliDirName>`
  // isolates settings.json (S7, R9).
  const auxGeminiDir = (profile: ProfileInfo): string =>
    options.auxGeminiDir ?? join(profile.home, ".gemini")

  // Precompute paths under a gemini dir (no fs access).
  const settingsDir = (geminiDir: string): string => join(geminiDir, "antigravity-cli", auxCliDirName)
  const settingsPath = (geminiDir: string): string => join(settingsDir(geminiDir), AUX_SETTINGS_FILENAME)

  // Single-responsibility steps used by `prepare` (N-3).
  async function ensureDirectory(geminiDir: string): Promise<void> {
    await mkdir(settingsDir(geminiDir), { recursive: true })
  }

  async function readSettings(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, "utf8")
    } catch {
      // No settings file yet: create it below.
      return undefined
    }
  }

  async function writeSettings(path: string): Promise<void> {
    await writeFile(path, desiredSettings, { mode: 0o600 })
  }

  return {
    async prepare(input): Promise<void> {
      const { sessionId, profile } = input
      // `input.conn` is the dedicated auxiliary connection the turn runs on;
      // the guard enforces through the settings file under that connection's
      // aux cli_dir_name subdir, not through prompt contents.
      void input.conn
      const geminiDir = auxGeminiDir(profile)
      const path = settingsPath(geminiDir)

      await ensureDirectory(geminiDir)

      const current = await readSettings(path)

      // Idempotent: only write when the dir was just recreated or the settings
      // differ from the deny-all shape. This re-verifies the settings on every
      // aux prompt and repairs them if the dir is recreated or tampered.
      if (current !== desiredSettings) {
        await writeSettings(path)
      }

      log.debug("ACP auxiliary guard: deny-all settings ensured", {
        agySessionID: sessionId,
        profileID: profile.id,
        geminiDir,
        cliDirName: auxCliDirName,
      })
    },
  }
}
