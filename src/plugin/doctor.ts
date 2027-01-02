// Purpose: Collects a read-only Doctor report of agy/ACP/profile/config/legacy/backup/session state for the dashboard, never writing or repairing anything and excluding all secrets from the report.
// Data & Logic Flow: collectDoctorReport loads config via loadConfigState, calls probeAgy once, feature-detects the tool-part API, then collects active profile, benches, stale session mappings, legacy artifacts, migration backups, and compaction diagnostics into a DoctorReport.
// Key Components: collectDoctorReport, DoctorReport, CollectDoctorReportInput, listLegacyArtifacts, LEGACY_ARTIFACT_NAMES

/**
 * Doctor diagnostics for opencode-antigravity-provider.
 *
 * Doctor is read-only: it collects agy, ACP, profile, configuration, legacy,
 * backup and session state into a report and never repairs, writes, or
 * deletes anything during collection.
 *
 * The agy state it reports (resolved path, version, reachability, benches,
 * profiles) is the state of the host the plugin runs on, so a remote client
 * can distinguish "agy missing on the server" from a client-side issue
 * (spec Section 7.4, remote amendment).
 *
 * No secret value, token, or backup content ever enters the report: config
 * values, backup contents, and account credentials are excluded, and
 * diagnostics carry only validation reasons, paths, and URLs. The dashboard RPC
 * may attach the cached active-account email in memory for TUI display only.
 */

import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

import { loadConfigState, type ConfigDiagnostic, type LoadedConfig } from "./config/index"
import { DEFAULT_CONFIG, managedGeminiDir } from "./config/schema"
import type { PluginPaths } from "./paths"
import { readHeartbeat, type ShimHeartbeat } from "./deid/shim-core"
import { detectVault } from "./deid/engine-host"
import { deidAdapterPaths, resolveGeminiRoot } from "./deid/provision"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS, buildStrictPosture, type StrictMediaSource } from "./deid/strict-settings"
import { normalizeAllowlist } from "./expose/aggregator"
import { ALLOWLIST_PRESETS, expandAllowlistTokens, HARD_DENYLIST } from "./expose/allowlist"
import { detectSessionToolAPI } from "./expose/host-server"
import { detectMcpHostAPI } from "./expose/mcp-host"
import type { McpBridgeRuntimeStatus } from "./expose/bridge-plan"
import { detectToolPartAPI } from "./acp/host/opencode-tool-part-gateway"
import type { SessionProfileStore } from "./profiles/store"
import type { ProfileHealthStore, BenchRecord } from "./profiles/health"
import type { LegacyAccountsResult } from "./migration/legacy-accounts"
import { builtinProfileHome, inspectProfileOwnership } from "./profiles/home"
import { usesBuiltinDerivedRoot } from "./profiles/service"
import {
  DEFAULT_HOME_MIRROR_ENTRIES,
  isMcpConfigMirrorEntry,
  validateMirrorEntry,
} from "./profiles/home-mirror"

const COMPACTION_PERCENT_MIN = 50
const COMPACTION_PERCENT_MAX = 95
const COMPACTION_TOKEN_FLOOR = 131_072

interface DoctorIncident {
  scope: "profile" | "config" | "runtime"
  message: string
  appealUrl?: string
}

export interface DoctorReport {
  agy: {
    path: string
    version?: string
    reachable: boolean
    error?: string
  }
  acp: {
    available: boolean
    capabilities: string[]
    error?: string
  }
  activeProfile?: {
    id: string
    home: string
    ownership: "builtin" | "plugin" | "user"
    accountEmail?: string
  }
  benches: Array<{ profileID: string; record: BenchRecord }>
  config: {
    usable: boolean
    schemaVersion?: number
    latestSchemaVersion?: number
    userConfigExists?: boolean
    needsMigration?: boolean
    diagnostics: ConfigDiagnostic[]
    ignoredKeys: LoadedConfig["ignoredKeys"]
    provenance: LoadedConfig["provenance"]
  }
  deid: {
    integration: boolean
    mode: "partial" | "strict"
    active: boolean
    vaultDetected: boolean
    vaultReadable: boolean
    hooks: Array<{
      geminiRoot?: string
      provisioned: boolean
      heartbeat: ShimHeartbeat | null
    }>
    diagnostics: string[]
    strict: {
      denyRulesArmed: boolean
      mediaListSource: StrictMediaSource
      mediaExtensionCount: number
      inboundScan: "active" | "off"
    }
  }
  migrationBackups: string[]
  legacyArtifacts: string[]
  legacyAccountsStatus?: LegacyAccountsResult
  compaction: {
    configured: string
    bounds: { percentMin: 50; percentMax: 95; tokenFloor: 131072 }
    diagnostic?: string
  }
  toolParts: {
    mode: "native" | "narration"
    provider?: "tool-part" | "aisdk-v3" | "narration"
    displaySetting?: "auto" | "native" | "narration"
    narration: "summary" | "full" | "off"
  }
  expose: {
    enabled: boolean
    allowlist: string[]
    bridgeInjected: boolean
    capabilities: string[]
    hostToolExecuteSupported?: boolean
    executionMode?: "direct" | "round-trip" | "unavailable"
    presets?: string[]
    diagnostic?: string
  }
  mcp: {
    transport: "native" | "bridge"
    bridge: {
      active: boolean
      surfaces: string[]
      degraded: boolean
      missingHostApis: string[]
      failClosedReason?: string
    }
    ignoredHomeMirrorEntries: string[]
    customRootWarnings: string[]
    mirrorDiagnostics: string[]
    reloadFailures: string[]
  }
  staleSessionMappings: Array<{ sessionID: string; profileID: string }>
  renameWarnings: string[]
  incidents: DoctorIncident[]
}

export interface CollectDoctorReportInput {
  directory: string
  env?: NodeJS.ProcessEnv
  paths: PluginPaths
  realHome: string
  sessionBindings: SessionProfileStore
  healthStore: ProfileHealthStore
  host: unknown
  probeAgy: () => Promise<{
    path: string
    version?: string
    reachable: boolean
    acpAvailable: boolean
    capabilities: string[]
    error?: string
  }>
  legacyAccountsStatus?: LegacyAccountsResult
  mcpHost?: unknown
  mcpBridgeStatus?: McpBridgeRuntimeStatus
  now?: Date
  /** True when the stock upstream host exposes `ctx.aisdk.hook("language")`
   * (OpenCode 2.7.0+), i.e. the aisdk-v3 native tool-card path is available. */
  languageModelBridge?: boolean
}

/**
 * Legacy native artifacts reported (never deleted) by Doctor, per spec
 * Section 5.2. `antigravity-accounts.json` is included only when it still
 * exists, i.e. when cleanup left it in place or never ran.
 */
const LEGACY_ARTIFACT_NAMES = [
  "antigravity-accounts.json.bak",
  "antigravity-signature-cache.json",
  "antigravity-version-cache.json",
  "antigravity-logs",
  "antigravity-accounts.json",
] as const

/**
 * Return the existing paths among the legacy artifact names in the config
 * directory. Read-only: existence checks only, no reads of file contents and
 * no writes.
 */
export function listLegacyArtifacts(configDir: string): string[] {
  return LEGACY_ARTIFACT_NAMES
    .map((name) => join(configDir, name))
    .filter((artifactPath) => existsSync(artifactPath))
}

/**
 * Return the full paths of the migration backups stored under the plugin
 * state directory. Read-only: directory listing only, no writes.
 */
function migrationBackups(backupsDir: string): string[] {
  try {
    return readdirSync(backupsDir).map((name) => join(backupsDir, name))
  } catch {
    return []
  }
}

const BUILTIN_LEGACY_NAME = "system"

async function activeProfile(
  loaded: LoadedConfig,
  realHome: string,
): Promise<DoctorReport["activeProfile"]> {
  const { default_account, accounts } = loaded.config
  const escapeHatch = !usesBuiltinDerivedRoot(loaded.config)
  if (
    escapeHatch &&
    (default_account === "" ||
      default_account === BUILTIN_LEGACY_NAME ||
      default_account === "default" ||
      !Object.prototype.hasOwnProperty.call(accounts, default_account))
  ) {
    return { id: BUILTIN_LEGACY_NAME, home: realHome, ownership: "builtin" }
  }
  const accountIDs = Object.keys(accounts)
  if (accountIDs.length === 0) {
    return undefined
  }
  const targetID =
    default_account !== "" && Object.prototype.hasOwnProperty.call(accounts, default_account)
      ? default_account
      : accountIDs[0]!
  const home = accounts[targetID]?.home
  let ownership: "builtin" | "plugin" | "user" = "user"
  if (home !== undefined) {
    const inspected = await inspectProfileOwnership(home, targetID)
    if (inspected === "plugin") {
      ownership = "plugin"
    }
  }
  return { id: targetID, home: home ?? realHome, ownership }
}

async function collectBenches(
  loaded: LoadedConfig,
  sessionBindings: SessionProfileStore,
  healthStore: ProfileHealthStore,
): Promise<DoctorReport["benches"]> {
  const profileIDs = new Set<string>(Object.keys(loaded.config.accounts))
  if (loaded.config.default_account !== "") {
    profileIDs.add(loaded.config.default_account)
  }
  if (!usesBuiltinDerivedRoot(loaded.config)) {
    profileIDs.add("default")
    profileIDs.add(BUILTIN_LEGACY_NAME)
  }
  const bindings = await sessionBindings.bindings()
  for (const profileID of Object.values(bindings)) {
    profileIDs.add(profileID)
  }

  const benches: DoctorReport["benches"] = []
  for (const profileID of profileIDs) {
    const record = await healthStore.getBench(profileID)
    if (record !== undefined) {
      benches.push({ profileID, record })
    }
  }
  return benches
}

async function collectStaleMappings(
  loaded: LoadedConfig,
  sessionBindings: SessionProfileStore,
): Promise<DoctorReport["staleSessionMappings"]> {
  const bindings = await sessionBindings.bindings()
  const accounts = loaded.config.accounts
  const escapeHatch = !usesBuiltinDerivedRoot(loaded.config)
  const known = new Set<string>(escapeHatch ? ["default", BUILTIN_LEGACY_NAME] : [])
  if (!escapeHatch && Object.prototype.hasOwnProperty.call(accounts, BUILTIN_LEGACY_NAME)) {
    known.add("default")
  }
  const stale: DoctorReport["staleSessionMappings"] = []
  for (const [sessionID, profileID] of Object.entries(bindings)) {
    if (!known.has(profileID) && !Object.prototype.hasOwnProperty.call(accounts, profileID)) {
      stale.push({ sessionID, profileID })
    }
  }
  return stale
}

/**
 * Collect the deid section of the Doctor report. Every probe (vault stat,
 * gemini root resolution, heartbeat read, provision check) is wrapped so a
 * failure yields a diagnostics entry and never crashes collection. Read-only:
 * it detects and reads state only, never provisions or writes anything.
 */
async function collectDeid(loaded: LoadedConfig, paths: PluginPaths): Promise<DoctorReport["deid"]> {
  const integration = Boolean(loaded.config.acp_deid_integration)
  const mode: "partial" | "strict" = loaded.config.acp_deid_mode

  let vaultDetected = false
  let vaultReadable = false
  const diagnostics: string[] = []
  let vaultPath: string | null = null
  try {
    vaultPath = detectVault()
    vaultDetected = vaultPath !== null
    if (vaultPath !== null) {
      try {
        const stat = statSync(vaultPath)
        if (!stat.isFile()) {
          throw new Error(`vault at ${vaultPath} is not a regular file`)
        }
        accessSync(vaultPath, constants.R_OK)
        vaultReadable = true
      } catch (err) {
        vaultReadable = false
        diagnostics.push(
          `deid: vault at ${vaultPath} is not readable: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  } catch (err) {
    diagnostics.push(`deid: vault detection failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (mode === "strict" && !vaultDetected) {
    diagnostics.push("deid: acp_deid_mode=strict requires a detected vault")
  }

  const hooks: DoctorReport["deid"]["hooks"] = []
  const accounts = loaded.config.accounts
  const escapeHatch = !usesBuiltinDerivedRoot(loaded.config)
  const profileIDs = escapeHatch
    ? [BUILTIN_LEGACY_NAME, ...Object.keys(accounts).filter((id) => id !== BUILTIN_LEGACY_NAME)]
    : Object.keys(accounts)
  for (const profileID of profileIDs) {
    let geminiRoot: string | undefined
    let provisioned = false
    let heartbeat: ShimHeartbeat | null = null
    try {
      const isBuiltin = escapeHatch && profileID === BUILTIN_LEGACY_NAME
      let explicitGeminiDir = loaded.config.acp_gemini_dir
      let mcpScope =
        explicitGeminiDir === "" && !isBuiltin ? "inherit" : loaded.config.acp_mcp_scope
      const profileHome = isBuiltin ? undefined : accounts[profileID]?.home
      if (
        !escapeHatch &&
        profileID === BUILTIN_LEGACY_NAME &&
        profileHome === builtinProfileHome(paths)
      ) {
        const derivedGeminiRoot = join(profileHome, ".gemini")
        if (existsSync(derivedGeminiRoot) || !existsSync(managedGeminiDir())) {
          explicitGeminiDir = derivedGeminiRoot
          mcpScope = "custom"
        } else {
          mcpScope = "managed"
        }
      }
      const root = resolveGeminiRoot({
        explicitGeminiDir,
        mcpScope,
        profileHome,
        isBuiltin,
      })
      geminiRoot = root
      const { pluginDir, heartbeatPath } = deidAdapterPaths(root)
      try {
        provisioned = existsSync(pluginDir)
      } catch {
        provisioned = false
      }
      try {
        heartbeat = readHeartbeat(heartbeatPath)
      } catch {
        heartbeat = null
      }
    } catch (err) {
      diagnostics.push(
        `deid: profile "${profileID}" has no persistent gemini root: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const hookEntry: DoctorReport["deid"]["hooks"][number] = { provisioned, heartbeat }
    if (geminiRoot !== undefined) {
      hookEntry.geminiRoot = geminiRoot
    }
    hooks.push(hookEntry)
  }

  const active = integration && vaultDetected && mode === "partial"
  const strictArmed = integration && vaultDetected && mode === "strict"
  const strict = buildStrictPosture(
    loaded.config.acp_deid_strict_media_extensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS,
    strictArmed,
  )

  return {
    integration,
    mode,
    active,
    vaultDetected,
    vaultReadable,
    hooks,
    diagnostics,
    strict,
  }
}

/**
 * Collect the expose section of the Doctor report. Every value is derived
 * from the loaded configuration, the capability registry, and host feature
 * detection (`detectSessionToolAPI`): nothing is spawned or read from the real
 * environment, so the section is content-free and hermetic. `bridgeInjected`
 * mirrors the runtime's injection rule (local capabilities when present, or
 * non-denylisted allowlist entries when the host exposes `ctx.session.tool`).
 * When `languageModelBridge` is true (stock upstream 2.7.0+ with the aisdk-v3
 * path), host-tool execution is treated as supported through the round-trip
 * bridge, so the section never reports bridging as unavailable.
 */
function collectExpose(
  loaded: LoadedConfig,
  host: unknown,
  languageModelBridge: boolean,
): DoctorReport["expose"] {
  const enabled = Boolean(loaded.config.acp_tool_expose)
  const allowlist: string[] = loaded.config.acp_tool_expose_allowlist ?? []
  const sessionToolSupported = detectSessionToolAPI(host) !== undefined
  const hostToolExecuteSupported = sessionToolSupported || languageModelBridge === true
  const capabilities = enabled ? normalizeAllowlist(allowlist) : []
  const expanded = enabled ? expandAllowlistTokens(allowlist) : []
  const allowedTokens = expanded.filter((token) => !HARD_DENYLIST.has(token))
  const presets = allowlist
    .map((token) => token.trim())
    .filter((token) => Object.hasOwn(ALLOWLIST_PRESETS, token))
  const bridgeInjected =
    enabled && (capabilities.length > 0 || (hostToolExecuteSupported && allowedTokens.length > 0))
  const needsHostTools = allowedTokens.some((token) => !capabilities.includes(token))
  const diagnostic =
    enabled && !hostToolExecuteSupported && needsHostTools
      ? "acp_tool_expose is enabled, but this OpenCode host does not expose ctx.session.tool.{execute,definitions}; generic OpenCode tool bridging is disabled (local capabilities only)."
      : undefined
  const executionMode: "direct" | "round-trip" | "unavailable" =
    sessionToolSupported
      ? "direct"
      : languageModelBridge === true
        ? "round-trip"
        : "unavailable"
  return {
    enabled,
    allowlist,
    bridgeInjected,
    capabilities,
    hostToolExecuteSupported,
    executionMode,
    ...(presets.length > 0 ? { presets } : {}),
    ...(diagnostic !== undefined ? { diagnostic } : {}),
  }
}

/**
 * Collect the MCP section of the Doctor report. Read-only: config values are
 * reflected as-is and feature detection probes the host without spawning
 * anything. When `status` is provided (v2 runtime truth) it wins; otherwise a
 * deterministic fallback detects `ctx.session.tool` and `ctx.mcp` host APIs.
 * No bearer tokens, MCP credentials, or secret values are included.
 */
function collectMcp(
  loaded: LoadedConfig,
  status: McpBridgeRuntimeStatus | undefined,
  host: unknown,
  mcpHost: unknown,
): DoctorReport["mcp"] {
  // Resolve the configured transport: "auto" defaults to bridge when the host
  // exposes ctx.session.tool (OpenCode fork) and to native on stock upstream
  // OpenCode. Explicit "bridge"/"native" are used as-is.
  const configuredTransport = loaded.config.acp_mcp_transport
  const sessionTool = host === undefined ? undefined : detectSessionToolAPI(host)
  const transport =
    configuredTransport === "auto" ? (sessionTool !== undefined ? "bridge" : "native") : configuredTransport

  const ignoredHomeMirrorEntries: string[] = []
  if (transport === "bridge") {
    for (const entry of loaded.config.acp_home_mirror ?? DEFAULT_HOME_MIRROR_ENTRIES) {
      if (isMcpConfigMirrorEntry(entry)) {
        const validation = validateMirrorEntry(entry)
        if (validation.ok) ignoredHomeMirrorEntries.push(validation.normalized)
      }
    }
  }

  const customRootWarnings: string[] = []
  if (transport === "bridge" && !usesBuiltinDerivedRoot(loaded.config)) {
    customRootWarnings.push(
      "acp_mcp_transport is bridge but the effective config uses a user-owned or legacy Gemini root; native MCP configuration there may still load while bridge remains active, and user files are never modified",
    )
  }

  let bridge: DoctorReport["mcp"]["bridge"]
  if (status !== undefined) {
    bridge = {
      active: status.active,
      surfaces: [...status.surfaces],
      degraded: status.degraded,
      missingHostApis: [...status.missingHostApis],
      ...(status.failClosedReason !== undefined ? { failClosedReason: status.failClosedReason } : {}),
    }
  } else if (transport === "native") {
    bridge = { active: false, surfaces: [], degraded: false, missingHostApis: [] }
  } else {
    // Bridge fallback: feature-detect host APIs when the v2 runtime status is
    // not available. Missing ctx.session.tool fails closed; missing MCP APIs
    // degrade to tools-only without native fallback.
    const sessionTool = detectSessionToolAPI(host)
    const mcpApi = detectMcpHostAPI(mcpHost)
    if (!sessionTool) {
      bridge = {
        active: false,
        surfaces: [],
        degraded: false,
        missingHostApis: [...mcpApi.missing],
        failClosedReason: "missing_session_tool",
      }
    } else if (!mcpApi.available) {
      bridge = { active: true, surfaces: ["tools"], degraded: true, missingHostApis: [...mcpApi.missing] }
    } else {
      bridge = { active: true, surfaces: ["tools", "resources", "prompts"], degraded: false, missingHostApis: [] }
    }
  }

  return {
    transport,
    bridge,
    ignoredHomeMirrorEntries,
    customRootWarnings,
    mirrorDiagnostics: [...(status?.mirrorDiagnostics ?? [])],
    reloadFailures: [...(status?.reloadFailures ?? [])],
  }
}

/**
 * Collect the full Doctor report. All sources are read-only: config is loaded
 * through `loadConfigState`, `probeAgy` is called exactly once, the tool-part
 * API is feature-detected from the host, and legacy/backup state is listed
 * without reading contents or writing anything.
 */
export async function collectDoctorReport(input: CollectDoctorReportInput): Promise<DoctorReport> {
  const {
    directory,
    env,
    paths,
    realHome,
    sessionBindings,
    healthStore,
    host,
    probeAgy,
    legacyAccountsStatus,
    languageModelBridge,
  } = input
  // `now` is reserved for future timestamped diagnostics; collection itself
  // does not depend on the clock.
  void input.now

  const loaded = loadConfigState(directory, env)
  const probeResult = await probeAgy()
  const toolPartAPI = detectToolPartAPI(host)
  const displaySetting = loaded.config.acp_tool_display
  const narrationMode = loaded.config.acp_tool_narration

  // Tool display resolution: the explicit display setting wins, then the
  // native tool-part API, then the stock aisdk-v3 language-model bridge, then
  // text narration. displaySetting is always reflected even when narration.
  let toolParts: DoctorReport["toolParts"]
  if (displaySetting === "narration") {
    toolParts = { mode: "narration", provider: "narration", displaySetting, narration: narrationMode }
  } else if (toolPartAPI !== undefined) {
    toolParts = { mode: "native", provider: "tool-part", displaySetting, narration: narrationMode }
  } else if (languageModelBridge === true) {
    toolParts = { mode: "native", provider: "aisdk-v3", displaySetting, narration: narrationMode }
  } else {
    toolParts = { mode: "narration", provider: "narration", displaySetting, narration: narrationMode }
  }

  const [active, benches, stale] = await Promise.all([
    activeProfile(loaded, realHome),
    collectBenches(loaded, sessionBindings, healthStore),
    collectStaleMappings(loaded, sessionBindings),
  ])

  const legacyCompaction = loaded.diagnostics.find(
    (diagnostic) => diagnostic.key === "acp_auto_compact_override" && diagnostic.code === "legacy-key",
  )

  const incidents: DoctorIncident[] = []
  if (!loaded.usable) {
    incidents.push({
      scope: "config",
      message: "effective configuration is unusable; legacy account cleanup is skipped at startup",
    })
  }
  for (const bench of benches) {
    incidents.push({
      scope: "profile",
      message: bench.record.message,
      ...(bench.record.appealUrl !== undefined ? { appealUrl: bench.record.appealUrl } : {}),
    })
  }

  const latestSchemaVersion = DEFAULT_CONFIG.config_version
  const userSource = loaded.sources.user
  const schemaVersion = userSource.exists ? userSource.version : undefined
  const hasLegacyKeyInUser = loaded.diagnostics.some(
    (diagnostic) => diagnostic.source === "user" && diagnostic.code === "legacy-key",
  )
  const needsMigration =
    userSource.exists &&
    (schemaVersion === undefined || schemaVersion < latestSchemaVersion || hasLegacyKeyInUser)

  return {
    agy: {
      path: probeResult.path,
      version: probeResult.version,
      reachable: probeResult.reachable,
      ...(probeResult.error !== undefined ? { error: probeResult.error } : {}),
    },
    acp: {
      available: probeResult.acpAvailable,
      capabilities: probeResult.capabilities,
      ...(probeResult.error !== undefined ? { error: probeResult.error } : {}),
    },
    ...(active !== undefined ? { activeProfile: active } : {}),
    benches,
    config: {
      usable: loaded.usable,
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      latestSchemaVersion,
      userConfigExists: userSource.exists,
      needsMigration,
      diagnostics: loaded.diagnostics,
      ignoredKeys: loaded.ignoredKeys,
      provenance: loaded.provenance,
    },
    deid: await collectDeid(loaded, paths),
    migrationBackups: migrationBackups(paths.backupsDir),
    legacyArtifacts: listLegacyArtifacts(paths.configDir),
    ...(legacyAccountsStatus !== undefined ? { legacyAccountsStatus } : {}),
    compaction: {
      configured: "opencode-managed",
      bounds: {
        percentMin: COMPACTION_PERCENT_MIN,
        percentMax: COMPACTION_PERCENT_MAX,
        tokenFloor: COMPACTION_TOKEN_FLOOR,
      },
      ...(legacyCompaction !== undefined ? { diagnostic: legacyCompaction.message } : {}),
    },
    toolParts,
    expose: collectExpose(loaded, host, languageModelBridge === true),
    mcp: collectMcp(loaded, input.mcpBridgeStatus, host, input.mcpHost),
    staleSessionMappings: stale,
    renameWarnings: [],
    incidents,
  }
}
