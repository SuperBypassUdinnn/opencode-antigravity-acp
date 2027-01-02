// Purpose: Stateless dashboard service for listing, saving, and migrating v3 configuration; re-reads config on every call, writes only the user config via writeUserConfig, and blocks profile lifecycle keys from settings saves.
// Data & Logic Flow: list builds SettingView for every registry key with effective value, provenance, validation status, editable flag, and risk; save validates unknown/not-editable/risky keys, requires confirmation for risky writes, then calls writeUserConfig and marks restart pending for changed spawn keys; migrate refuses invalid JSON and otherwise writes with reason explicit-migration.
// Key Components: SettingsService, SettingView, SaveResult, MigrateResult, SettingsServiceDeps, PROFILE_LIFECYCLE_KEYS

/**
 * Settings service for the dashboard: list, save, and explicit migration of
 * the v3 configuration.
 *
 * The service is stateless: configuration is re-read through loadConfigState
 * on every call, so another process's save is observed without any persistent
 * restart-pending state. Writes go to the user config only, never the project
 * file, through writeUserConfig (atomic, mode 0600, obsolete-key removal,
 * unknown-key preservation).
 *
 * config_version, accounts, and default_account are lifecycle keys owned by
 * the account service and config format; they are not editable through the
 * dashboard settings save.
 */

import { z } from "zod"
import { type AntigravityConfig, DEFAULT_CONFIG, SETTINGS, settingDefinition, type SettingKey } from "./config/registry"
import { loadConfigState, type ConfigDiagnostic, type LoadedConfig } from "./config/loader"
import { TIER1_HOT_RELOAD_KEYS } from "./config/live-config"
import { migrateUserConfigV2ToV3, writeUserConfig, type BackupInfo } from "./config/writer"
import { createLogger } from "./logger"

const log = createLogger("settings-service")

const PROFILE_LIFECYCLE_KEYS: readonly SettingKey[] = [
  "config_version",
  "accounts",
  "default_account",
]

const FORK_ONLY_BRIDGE_KEYS: readonly SettingKey[] = [
  "acp_native_subagent_guard",
  "acp_native_subagent_allowlist",
  "acp_native_shell_guard",
  "acp_native_shell_allowlist",
]

const UPSTREAM_BRIDGE_LOCK_REASON =
  "Requires OpenCode fork with ctx.session.tool.{execute,definitions}; use native on upstream OpenCode."
const UPSTREAM_MODE_A_LOCK_REASON =
  "Requires OpenCode fork with ctx.session.tool for Mode A tool bridging."
const UPSTREAM_TOOL_EXPOSE_LOCK_REASON =
  "Requires OpenCode fork with ctx.session.tool; bridging OpenCode built-in/local tools is unavailable on upstream OpenCode."
const UPSTREAM_SHADOW_SESSION_LOCK_REASON =
  "Requires OpenCode fork with ctx.session.shadow; mirroring native subagents into shadow sessions is unavailable on upstream OpenCode."
const NATIVE_TOOL_PARTS_NOTE =
  "Native tool parts are active on this host; tool call cards override text narration, which remains the fallback when native parts are unavailable."
const DEGRADED_BRIDGE_MCP_NOTE =
  "Resources and prompts require OpenCode fork ctx.mcp APIs; bridge runs tools-only on this host."
const BRIDGE_ROUND_TRIP_NOTE =
  "Stock OpenCode executes exposed tools through the round-trip bridge (no zero-round-trip ctx.session.tool)."

export interface HostCapabilities {
  sessionTool: boolean
  mcpHost?: boolean
  toolPart?: boolean
  shadowSession?: boolean
  languageModelBridge?: boolean
}

const DEFAULT_HOST_CAPABILITIES: Required<HostCapabilities> = {
  sessionTool: true,
  mcpHost: true,
  toolPart: true,
  shadowSession: true,
  languageModelBridge: false,
}

export interface SettingView {
  key: SettingKey
  effective: unknown
  defaultValue: unknown
  valueType: "boolean" | "enum" | "number" | "string" | "string-array"
  enumValues?: readonly string[]
  optional?: boolean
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
  locked?: boolean
  lockedReason?: string
  lockedValues?: readonly string[]
  hostNote?: string
  projectOverride?: { value: unknown; path: string }
}

/**
 * Unwrap ZodDefault/ZodOptional wrappers in Zod v4 and describe the setting's
 * value shape for typed dashboard editing.
 */
function describeSettingType(schema: z.ZodType): {
  valueType: SettingView["valueType"]
  enumValues?: readonly string[]
  optional?: boolean
} {
  let current: z.ZodType = schema
  let optional = false

  while (true) {
    if (current instanceof z.ZodOptional) {
      optional = true
      current = current.unwrap() as z.ZodType
      continue
    }
    if (current instanceof z.ZodDefault) {
      current = current.unwrap() as z.ZodType
      continue
    }
    break
  }

  const optionalField = optional ? { optional: true } : {}
  if (current instanceof z.ZodBoolean) {
    return { valueType: "boolean", ...optionalField }
  }
  if (current instanceof z.ZodNumber) {
    return { valueType: "number", ...optionalField }
  }
  if (current instanceof z.ZodEnum) {
    const enumValues = current.options.filter((value): value is string => typeof value === "string")
    return { valueType: "enum", enumValues, ...optionalField }
  }
  if (current instanceof z.ZodArray && current.element instanceof z.ZodString) {
    return { valueType: "string-array", ...optionalField }
  }
  if (current instanceof z.ZodLiteral) {
    if (typeof current.value === "number") return { valueType: "number", ...optionalField }
    if (typeof current.value === "boolean") return { valueType: "boolean", ...optionalField }
  }
  return { valueType: "string", ...optionalField }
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
  /** Invoked with the keys whose values actually changed after a successful
   * user-config write. Used to refresh Tier 1 live config without restart. */
  onSaved?: (keys: SettingKey[]) => void
  /** Optional resolver preserving the legacy builtin account during v2-to-v3 migration. */
  resolveBuiltinHome?: (legacyBuiltinName: string) => { home: string; include: boolean }
  /** Detected OpenCode host capabilities; omitted defaults to full fork capabilities. */
  hostCapabilities?: HostCapabilities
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
  private readonly onSaved: (keys: SettingKey[]) => void
  private readonly resolveBuiltinHome: SettingsServiceDeps["resolveBuiltinHome"]
  private readonly hostCapabilities: Required<HostCapabilities>
  private readonly pendingRestartKeys = new Set<SettingKey>()

  constructor(deps: SettingsServiceDeps) {
    this.directory = deps.directory
    this.configDirectory = deps.configDirectory
    this.env = deps.env
    this.markRestartPending = deps.markRestartPending ?? (() => undefined)
    this.onSaved = deps.onSaved ?? (() => undefined)
    this.resolveBuiltinHome = deps.resolveBuiltinHome
    this.hostCapabilities = {
      sessionTool: deps.hostCapabilities?.sessionTool ?? DEFAULT_HOST_CAPABILITIES.sessionTool,
      mcpHost: deps.hostCapabilities?.mcpHost ?? DEFAULT_HOST_CAPABILITIES.mcpHost,
      toolPart: deps.hostCapabilities?.toolPart ?? DEFAULT_HOST_CAPABILITIES.toolPart,
      shadowSession: deps.hostCapabilities?.shadowSession ?? DEFAULT_HOST_CAPABILITIES.shadowSession,
      languageModelBridge:
        deps.hostCapabilities?.languageModelBridge ?? DEFAULT_HOST_CAPABILITIES.languageModelBridge,
    }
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
      const hostConstraint = this.describeHostConstraint(key)
      const editable = this.isEditable(key) && provenance !== "project" && hostConstraint.locked !== true
      const invalid = loaded.diagnostics.find(
        (diagnostic) => diagnostic.key === key && diagnostic.code === "invalid-value",
      )
      const projectOverride =
        provenance === "project"
          ? { value: effective, path: loaded.sources.project.path }
          : undefined
      const typeInfo = describeSettingType(def.schema)

      settings.push({
        key,
        effective,
        defaultValue: def.defaultValue,
        ...typeInfo,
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
        restartPending: this.pendingRestartKeys.has(key),
        description: def.description,
        reason: def.reason,
        ...(hostConstraint.locked === true ? { locked: true } : {}),
        ...(hostConstraint.lockedReason !== undefined ? { lockedReason: hostConstraint.lockedReason } : {}),
        ...(hostConstraint.lockedValues !== undefined ? { lockedValues: hostConstraint.lockedValues } : {}),
        ...(hostConstraint.hostNote !== undefined ? { hostNote: hostConstraint.hostNote } : {}),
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
    const lockMessages: string[] = []
    const validationErrors: string[] = []
    const riskyKeys: string[] = []
    const changedSpawnKeys: SettingKey[] = []
    const changedKeys: SettingKey[] = []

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
      const nextValue = value === null || value === undefined ? def.defaultValue : value
      const hostConstraint = this.describeHostConstraint(settingKey)
      if (hostConstraint.locked === true) {
        notEditableKeys.push(key)
        if (hostConstraint.lockedReason !== undefined) {
          lockMessages.push(`${key}: ${hostConstraint.lockedReason}`)
        }
        continue
      }
      if (
        typeof nextValue === "string" &&
        hostConstraint.lockedValues !== undefined &&
        hostConstraint.lockedValues.includes(nextValue)
      ) {
        notEditableKeys.push(key)
        lockMessages.push(
          `${key}=${nextValue}: ${hostConstraint.lockedReason ?? "value unavailable on this OpenCode host"}`,
        )
        continue
      }
      const changed = configRecord[settingKey] !== nextValue
      const isTier1OrDashboard = TIER1_HOT_RELOAD_KEYS.has(settingKey) || def.channel === "dashboard"
      if (changed) {
        changedKeys.push(settingKey)
        // Tier 1 keys (hot-reloaded live on the next turn) and dashboard-only
        // keys never mark restartPending; only Tier 2/3 keys do.
        if (!isTier1OrDashboard) {
          changedSpawnKeys.push(settingKey)
          this.pendingRestartKeys.add(settingKey)
        }
      } else if (!isTier1OrDashboard) {
        // Saved back to its current saved value: no restart needed.
        this.pendingRestartKeys.delete(settingKey)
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
      const suffix = lockMessages.length > 0 ? ` (${lockMessages.join("; ")})` : ""
      return {
        ok: false,
        code: "not-editable",
        message: `setting(s) not editable through the dashboard: ${notEditableKeys.join(", ")}${suffix}`,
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

    try {
      this.onSaved(changedKeys)
    } catch (error) {
      log.warn(`settings-service onSaved callback failed`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }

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

  /** Clear in-memory restart-pending state for the given spawn-time keys, or
   * all pending spawn keys when called with no arguments. Used when a profile
   * stack is recreated/reloaded so the pending flag matches process lifetime. */
  clearRestartPending(keys?: SettingKey[]): void {
    if (keys === undefined) {
      this.pendingRestartKeys.clear()
      return
    }
    for (const key of keys) {
      this.pendingRestartKeys.delete(key)
    }
  }

  async migrate(): Promise<MigrateResult> {
    const loaded = loadConfigState(this.directory, this.env)
    const userInvalid = loaded.diagnostics.some(
      (diagnostic) => diagnostic.source === "user" && diagnostic.code === "invalid-json",
    )
    if (userInvalid) {
      return {
        ok: false,
        code: "invalid-json",
        message: `user config at ${loaded.sources.user.path} is invalid JSON; migration refused`,
      }
    }

    if (
      this.resolveBuiltinHome !== undefined &&
      loaded.sources.user.exists &&
      loaded.sources.user.version !== 3
    ) {
      let migrated: Awaited<ReturnType<typeof migrateUserConfigV2ToV3>>
      try {
        migrated = await migrateUserConfigV2ToV3({
          directory: this.configDirectory,
          env: this.env,
          resolveBuiltinHome: this.resolveBuiltinHome,
        })
      } catch (error) {
        return {
          ok: false,
          code: "invalid-json",
          message: `migration failed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (migrated.migrated) {
        const preservedUnknownKeys = loaded.diagnostics
          .filter((diagnostic) => diagnostic.source === "user" && diagnostic.code === "unknown-key" && diagnostic.key !== undefined)
          .map((diagnostic) => diagnostic.key!)
          .sort()
        return {
          ok: true,
          value: {
            path: migrated.path,
            backup: migrated.backup,
            removedKeys: migrated.removedKeys,
            preservedUnknownKeys,
          },
        }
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

  private describeHostConstraint(key: SettingKey): {
    locked?: boolean
    lockedReason?: string
    lockedValues?: readonly string[]
    hostNote?: string
  } {
    const hasBridge = this.hostCapabilities.sessionTool || this.hostCapabilities.languageModelBridge === true
    const hasNativeToolDisplay = this.hostCapabilities.toolPart || this.hostCapabilities.languageModelBridge === true
    const bridgeOnlyHost =
      !this.hostCapabilities.sessionTool && this.hostCapabilities.languageModelBridge === true

    if (key === "acp_mcp_transport") {
      if (!hasBridge) {
        // "auto" and "native" stay unlocked on upstream OpenCode; only the
        // bridge value (unavailable without ctx.session.tool) is locked out.
        return {
          lockedValues: ["bridge"],
          lockedReason: UPSTREAM_BRIDGE_LOCK_REASON,
        }
      }
      // Stock OpenCode 2.7.0+ with the round-trip bridge keeps "bridge"
      // unlocked but runs tools-only: resources and prompts require fork ctx.mcp.
      if (bridgeOnlyHost || !this.hostCapabilities.mcpHost) {
        return { hostNote: DEGRADED_BRIDGE_MCP_NOTE }
      }
      return {}
    }
    if (!hasBridge) {
      if (FORK_ONLY_BRIDGE_KEYS.includes(key)) {
        return {
          locked: true,
          lockedReason: UPSTREAM_MODE_A_LOCK_REASON,
        }
      }
      if (key === "acp_tool_expose" || key === "acp_tool_expose_allowlist") {
        return { locked: true, lockedReason: UPSTREAM_TOOL_EXPOSE_LOCK_REASON }
      }
    } else if (bridgeOnlyHost) {
      // Stock OpenCode 2.7.0+ executes exposed tools through the round-trip
      // bridge; these keys stay unlocked but carry a host note.
      if (
        FORK_ONLY_BRIDGE_KEYS.includes(key) ||
        key === "acp_tool_expose" ||
        key === "acp_tool_expose_allowlist"
      ) {
        return { hostNote: BRIDGE_ROUND_TRIP_NOTE }
      }
    }
    if (!this.hostCapabilities.shadowSession && key === "acp_subagent_shadow_sessions") {
      return { locked: true, lockedReason: UPSTREAM_SHADOW_SESSION_LOCK_REASON }
    }
    if (hasNativeToolDisplay && key === "acp_tool_narration") {
      return { hostNote: NATIVE_TOOL_PARTS_NOTE }
    }
    return {}
  }
}
