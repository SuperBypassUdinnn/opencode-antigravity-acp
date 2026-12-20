/**
 * Auxiliary tool guard: enforces that auxiliary agy sessions (`title`,
 * `compaction`, `generate`) execute no workspace tools.
 *
 * Spike S7 verified that a dedicated agy state directory whose
 * `antigravity-cli/settings.json` carries `permissions.deny` for
 * `command(*)`, `read_file(*)`, `write_file(*)`, `read_url(*)`,
 * `execute_url(*)` and `mcp(*)` blocks all listed tools even with
 * `agentMode: "auto"` and `toolPermission: "always-proceed"`. Because agy
 * permissions are per state directory (not per ACP session on a shared
 * connection), auxiliary sessions must use a dedicated auxiliary connection
 * whose plugin-managed `--gemini-dir` is seeded with those deny-all settings,
 * while sharing the profile's `HOME` credentials.
 *
 * `prepare` is invoked by the ACP runtime after an auxiliary session is
 * established and before `conn.prompt`. It idempotently writes the deny-all
 * settings into the auxiliary gemini dir. Text instructions alone are never
 * enforcement: the settings file is the enforcement, and it is (re)verified on
 * every aux prompt and re-written if the dir is recreated.
 *
 * No prompt contents are passed to or logged by the guard; only the agy
 * connection, session id and profile are supplied.
 */

import { join } from "node:path"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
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
  // the dir is derived from the profile home as
  // `<profile.home>/antigravity-acp-aux-gemini`.
  auxGeminiDir?: string
}

export function createAuxiliaryToolGuard(options: CreateAuxiliaryToolGuardOptions): AuxiliaryToolGuard {
  const log = createLogger("aux-guard")

  const desiredSettings = JSON.stringify(
    { permissions: { deny: [...AUX_PERMISSIONS_DENY] } },
    null,
    2,
  ) + "\n"

  return {
    async prepare({ conn, sessionId, profile }): Promise<void> {
      // The aux connection's plugin-managed gemini dir: dedicated to this
      // profile stack's auxiliary sessions, distinct from the primary session's
      // dir, while sharing the profile's HOME credentials.
      const geminiDir = options.auxGeminiDir ?? join(profile.home, "antigravity-acp-aux-gemini")
      const settingsDir = join(geminiDir, "antigravity-cli")
      const settingsPath = join(settingsDir, AUX_SETTINGS_FILENAME)

      mkdirSync(settingsDir, { recursive: true })

      let current: string | undefined
      try {
        current = readFileSync(settingsPath, "utf8")
      } catch {
        // No settings file yet: create it below.
      }

      // Idempotent: only write when the dir was just recreated or the settings
      // differ from the deny-all shape. This re-verifies the settings on every
      // aux prompt and repairs them if the gemini dir is recreated.
      if (current !== desiredSettings) {
        writeFileSync(settingsPath, desiredSettings, { mode: 0o600 })
      }

      log.debug("ACP auxiliary guard: deny-all settings ensured", {
        agySessionID: sessionId,
        profileID: profile.id,
        geminiDir,
      })
    },
  }
}
