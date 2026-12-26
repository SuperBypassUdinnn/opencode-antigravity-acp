// Purpose: Collects a read-only Doctor report of agy/ACP/profile/config/legacy/backup/session state for the dashboard, never writing or repairing anything and excluding all secrets from the report.
// Data & Logic Flow: collectDoctorReport loads config via loadConfigState, calls probeAgy once, feature-detects the tool-part API, then collects active profile, benches, stale session mappings, legacy artifacts, migration backups, and compaction diagnostics into a DoctorReport.
// Key Components: collectDoctorReport, DoctorReport, CollectDoctorReportInput, listLegacyArtifacts, LEGACY_ARTIFACT_NAMES

/**
 * Doctor diagnostics for opencode-antigravity-acp.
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
 * No secret value, token, email, account identifier, or backup content ever
 * enters the report: config values, backup contents, and account data are
 * excluded, and diagnostics carry only validation reasons, paths, and URLs.
 */

import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

import { loadConfigState, type ConfigDiagnostic, type LoadedConfig } from "./config/index"
import type { PluginPaths } from "./paths"
import { readHeartbeat, type ShimHeartbeat } from "./deid/shim-core"
import { detectVault } from "./deid/engine-host"
import { deidAdapterPaths, resolveGeminiRoot } from "./deid/provision"
import { parseCompactionOverride, type ParsedOverride } from "./compaction/override"
import { detectToolPartAPI } from "./acp/host/opencode-tool-part-gateway"
import type { SessionProfileStore } from "./profiles/store"
import type { ProfileHealthStore, BenchRecord } from "./profiles/health"
import type { LegacyAccountsResult } from "./migration/legacy-accounts"
import { inspectProfileOwnership } from "./profiles/home"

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
  }
  benches: Array<{ profileID: string; record: BenchRecord }>
  config: {
    usable: boolean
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
  }
  migrationBackups: string[]
  legacyArtifacts: string[]
  legacyAccountsStatus?: LegacyAccountsResult
  compaction: {
    configured: string
    effective?: ParsedOverride
    bounds: { percentMin: 50; percentMax: 95; tokenFloor: 131072 }
    diagnostic?: string
  }
  toolParts: {
    mode: "native" | "narration"
    narration: "summary" | "full" | "off"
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
  now?: Date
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

async function activeProfile(
  loaded: LoadedConfig,
  realHome: string,
): Promise<DoctorReport["activeProfile"]> {
  const { default_profile } = loaded.config
  if (default_profile === "default") {
    return { id: "default", home: realHome, ownership: "builtin" }
  }
  const profiles = loaded.config.profiles as Record<string, { home: string }>
  const home = profiles[default_profile]?.home
  let ownership: "builtin" | "plugin" | "user" = "user"
  if (home !== undefined) {
    const inspected = await inspectProfileOwnership(home, default_profile)
    if (inspected === "plugin") {
      ownership = "plugin"
    }
  }
  return { id: default_profile, home: home ?? realHome, ownership }
}

async function collectBenches(
  loaded: LoadedConfig,
  sessionBindings: SessionProfileStore,
  healthStore: ProfileHealthStore,
): Promise<DoctorReport["benches"]> {
  const profileIDs = new Set<string>(["default", loaded.config.default_profile])
  for (const profileID of Object.keys(loaded.config.profiles as Record<string, unknown>)) {
    profileIDs.add(profileID)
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
  const profiles = loaded.config.profiles as Record<string, unknown>
  const stale: DoctorReport["staleSessionMappings"] = []
  for (const [sessionID, profileID] of Object.entries(bindings)) {
    if (profileID !== "default" && !Object.prototype.hasOwnProperty.call(profiles, profileID)) {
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
async function collectDeid(loaded: LoadedConfig): Promise<DoctorReport["deid"]> {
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

  if (mode === "strict") {
    diagnostics.push("deid: acp_deid_mode=strict requires phase-2 delivery; deid inactive")
  }

  const hooks: DoctorReport["deid"]["hooks"] = []
  const profileIDs = ["default", ...Object.keys(loaded.config.profiles)]
  for (const profileID of profileIDs) {
    let geminiRoot: string | undefined
    let provisioned = false
    let heartbeat: ShimHeartbeat | null = null
    try {
      const root = resolveGeminiRoot({
        explicitGeminiDir: loaded.config.acp_gemini_dir,
        mcpScope: loaded.config.acp_mcp_scope,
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

  return { integration, mode, active, vaultDetected, vaultReadable, hooks, diagnostics }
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
  } = input
  // `now` is reserved for future timestamped diagnostics; collection itself
  // does not depend on the clock.
  void input.now

  const loaded = loadConfigState(directory, env)
  const probeResult = await probeAgy()
  const toolPartAPI = detectToolPartAPI(host)
  const narrationMode = loaded.config.acp_tool_narration

  const [active, benches, stale] = await Promise.all([
    activeProfile(loaded, realHome),
    collectBenches(loaded, sessionBindings, healthStore),
    collectStaleMappings(loaded, sessionBindings),
  ])

  const compactionParsed = parseCompactionOverride(loaded.config.acp_auto_compact_override)
  const compactionInvalid = loaded.diagnostics.find(
    (diagnostic) => diagnostic.key === "acp_auto_compact_override" && diagnostic.code === "invalid-value",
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
      diagnostics: loaded.diagnostics,
      ignoredKeys: loaded.ignoredKeys,
      provenance: loaded.provenance,
    },
    deid: await collectDeid(loaded),
    migrationBackups: migrationBackups(paths.backupsDir),
    legacyArtifacts: listLegacyArtifacts(paths.configDir),
    ...(legacyAccountsStatus !== undefined ? { legacyAccountsStatus } : {}),
    compaction: {
      configured: loaded.config.acp_auto_compact_override,
      ...(compactionParsed.ok ? { effective: compactionParsed.value } : {}),
      bounds: {
        percentMin: COMPACTION_PERCENT_MIN,
        percentMax: COMPACTION_PERCENT_MAX,
        tokenFloor: COMPACTION_TOKEN_FLOOR,
      },
      diagnostic: compactionInvalid?.message,
    },
    toolParts: {
      mode: toolPartAPI ? "native" : "narration",
      narration: narrationMode,
    },
    staleSessionMappings: stale,
    renameWarnings: [],
    incidents,
  }
}
