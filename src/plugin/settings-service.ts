// Purpose: Stateless dashboard service for listing, saving, and migrating v2 configuration; re-reads config on every call, writes only the user config via writeUserConfig, and blocks profile lifecycle keys from settings saves.
// Data & Logic Flow: list builds SettingView for every registry key with effective value, provenance, validation status, editable flag, and risk; save validates unknown/not-editable/risky keys, requires confirmation for risky writes, then calls writeUserConfig and marks restart pending for changed spawn keys; migrate refuses invalid JSON and otherwise writes with reason explicit-migration.
// Key Components: SettingsService, SettingView, SaveResult, MigrateResult, SettingsServiceDeps, PROFILE_LIFECYCLE_KEYS

/**
 * Settings service for the dashboard: list, save, and explicit migration of
 * the v2 configuration.
 *
 * The service is stateless: configuration is re-read through loadConfigState
 * on every call, so another process's save is observed without any persistent
 * restart-pending state. Writes go to the user config only, never the project
 * file, through writeUserConfig (atomic, mode 0600, obsolete-key removal,
 * unknown-key preservation).
 *
 * config_version, profiles, default_profile and max_profiles are lifecycle
 * keys owned by the profile service and config format; they are not editable
 * through the dashboard settings save.
 */

import { type AntigravityConfig, DEFAULT_CONFIG, SETTINGS, settingDefinition, type SettingKey } from "./config/registry"
import { loadConfigState, type ConfigDiagnostic, type LoadedConfig } from "./config/loader"
import { writeUserConfig, type BackupInfo } from "./config/writer"
import { parseCompactionOverride } from "./compaction/override"
import { createLogger } from "./logger"

const log = createLogger("settings-service")

const PROFILE_LIFECYCLE_KEYS: readonly SettingKey[] = [
  "config_version",
  "profiles",
  "default_profile",
  "max_profiles",
]

export interface SettingView {
  key: SettingKey
  effective: unknown
  defaultValue: unknown
  provenance: "default" | "user" | "project"
  sourcePath?: string
  validation: "valid" | "invalid-fallback"
  validationMessage?: string
  channel: (typeof SETTINGS)[number]["channel"]
  applies: (typeof SETTINGS)[number]["applies"]
  editable: boolean
  risk: "normal" | "risky"
  restartPending: boolean
  description: string
  reason?: string
  projectOverride?: { value: unknown; path: string }
}

interface MigrationSummary {
  path: string
  backup?: BackupInfo
  removedKeys: string[]
  preservedUnknownKeys: string[]
}

export interface SettingsServiceDeps {
  /** Project/session directory used to evaluate project-level overrides. */
  directory: string
  /** User config directory that owns `antigravity.json` (write target). */
  configDirectory: string
  env?: NodeJS.ProcessEnv
  markRestartPending?: (keys: SettingKey[]) => void
}

interface SaveOk {
  ok: true
  value: MigrationSummary
  config: AntigravityConfig
}
interface SaveErr {
  ok: false
  code: "validation" | "confirmation-required" | "not-editable"
  message: string
  keys?: string[]
}
export type SaveResult = SaveOk | SaveErr

interface MigrateOk {
  ok: true
  value: MigrationSummary
}
interface MigrateErr {
  ok: false
  code: "invalid-json"
  message: string
}
export type MigrateResult = MigrateOk | MigrateErr

export class SettingsService {
  private readonly directory: string
  private readonly configDirectory: string
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly markRestartPending: (keys: SettingKey[]) => void

  constructor(deps: SettingsServiceDeps) {
    this.directory = deps.directory
    this.configDirectory = deps.configDirectory
    this.env = deps.env
    this.markRestartPending = deps.markRestartPending ?? (() => undefined)
  }

  async list(): Promise<{
    settings: SettingView[]
    diagnostics: ConfigDiagnostic[]
    ignoredKeys: LoadedConfig["ignoredKeys"]
  }> {
    const loaded = loadConfigState(this.directory, this.env)
    const settings: SettingView[] = []

    for (const def of SETTINGS) {
      const key = def.key
      const configRecord = loaded.config as Record<string, unknown>
      const effective = configRecord[key]
      const provenance = loaded.provenance[key] ?? "default"
      const editable = this.isEditable(key) && provenance !== "project"
      const invalid = loaded.diagnostics.find(
        (diagnostic) => diagnostic.key === key && diagnostic.code === "invalid-value",
      )
      const projectOverride =
        provenance === "project"
          ? { value: effective, path: loaded.sources.project.path }
          : undefined

      settings.push({
        key,
        effective,
        defaultValue: def.defaultValue,
        provenance,
        sourcePath:
          provenance === "user"
            ? loaded.sources.user.path
            : provenance === "project"
              ? loaded.sources.project.path
              : undefined,
        validation: invalid === undefined ? "valid" : "invalid-fallback",
        validationMessage: invalid?.message,
        channel: def.channel,
        applies: def.applies,
        editable,
        risk: def.risk ?? "normal",
        restartPending: false,
        description: def.description,
        reason: def.reason,
        ...(projectOverride === undefined ? {} : { projectOverride }),
      })
    }

    return {
      settings,
      diagnostics: loaded.diagnostics,
      ignoredKeys: loaded.ignoredKeys,
    }
  }

  async save(input: {
    updates: Record<string, unknown>
    confirmRisky: boolean
  }): Promise<SaveResult> {
    const { updates, confirmRisky } = input
    const loaded = loadConfigState(this.directory, this.env)
    const configRecord = loaded.config as Record<string, unknown>

    const notEditableKeys: string[] = []
    const validationErrors: string[] = []
    const riskyKeys: string[] = []
    const changedSpawnKeys: SettingKey[] = []

    for (const [key, value] of Object.entries(updates)) {
      const settingKey = key as SettingKey
      const def = settingDefinition(key)
      if (def === undefined) {
        validationErrors.push(`unknown setting key "${key}"`)
        continue
      }
      if (!this.isEditable(settingKey)) {
        notEditableKeys.push(key)
        continue
      }
      if (settingKey === "acp_auto_compact_override" && typeof value === "string") {
        const parsed = parseCompactionOverride(value)
        if (!parsed.ok) {
          validationErrors.push(parsed.message)
          continue
        }
      }
      if (configRecord[settingKey] !== value && def.applies === "spawn") {
        changedSpawnKeys.push(settingKey)
      }
      if (
        (settingKey === "acp_auto_approve" && value === true) ||
        (settingKey === "acp_permission_fallback" && value === "allow")
      ) {
        riskyKeys.push(settingKey)
      }
    }

    // Never mutate state on validation failure.
    if (notEditableKeys.length > 0) {
      return {
        ok: false,
        code: "not-editable",
        message: `setting(s) not editable through the dashboard: ${notEditableKeys.join(", ")}`,
        keys: notEditableKeys,
      }
    }
    if (validationErrors.length > 0) {
      return { ok: false, code: "validation", message: validationErrors.join("; ") }
    }

    if (riskyKeys.length > 0 && confirmRisky !== true) {
      return {
        ok: false,
        code: "confirmation-required",
        message: `risky setting(s) require explicit confirmation: ${riskyKeys.join(", ")}`,
        keys: riskyKeys,
      }
    }

    let result: Awaited<ReturnType<typeof writeUserConfig>>
    try {
      result = await writeUserConfig({
        directory: this.configDirectory,
        updates,
        reason: "settings-save",
        env: this.env,
      })
    } catch (error) {
      return {
        ok: false,
        code: "validation",
        message: `failed to write user config: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    this.markRestartPending(changedSpawnKeys)

    return {
      ok: true,
      value: {
        path: result.path,
        backup: result.backup,
        removedKeys: result.removedKeys,
        preservedUnknownKeys: result.preservedUnknownKeys,
      },
      config: result.config,
    }
  }

  async migrate(): Promise<MigrateResult> {
    const loaded = loadConfigState(this.directory, this.env)
    if (!loaded.usable) {
      return {
        ok: false,
        code: "invalid-json",
        message: `user config at ${loaded.sources.user.path} is invalid JSON; migration refused`,
      }
    }

    let result: Awaited<ReturnType<typeof writeUserConfig>>
    try {
      result = await writeUserConfig({
        directory: this.configDirectory,
        updates: {},
        reason: "explicit-migration",
        env: this.env,
      })
    } catch (error) {
      return {
        ok: false,
        code: "invalid-json",
        message: `migration failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    return {
      ok: true,
      value: {
        path: result.path,
        backup: result.backup,
        removedKeys: result.removedKeys,
        preservedUnknownKeys: result.preservedUnknownKeys,
      },
    }
  }

  private isEditable(key: SettingKey): boolean {
    return !PROFILE_LIFECYCLE_KEYS.includes(key)
  }
}
