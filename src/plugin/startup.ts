// Purpose: Runs startup wiring: loads effective config, conditionally runs legacy account cleanup only when usable, and fires a fire-and-forget agy capability probe whose result is reported through onDiagnostic without blocking startup.
// Data & Logic Flow: runStartup calls loadConfigState, runs cleanupLegacyAccounts only if loaded.usable, then voids probe() with success/failure handlers that build and deliver a DoctorReport via onDiagnostic; probe errors never block or fail startup, and the returned result carries loaded config and legacy accounts status.
// Key Components: runStartup, RunStartupInput, RunStartupResult

/**
 * Startup wiring for opencode-antigravity-provider.
 *
 * `runStartup` loads the effective configuration, runs legacy account cleanup
 * only when the configuration is usable, and starts the agy capability probe
 * without awaiting it so startup can never block or fail on agy. Probe errors
 * are caught and reported through `onDiagnostic`. Doctor stays read-only.
 */

import { loadConfigState, type LoadedConfig } from "./config/index"
import { cleanupLegacyAccounts, type LegacyAccountsResult } from "./migration/legacy-accounts"
import { listLegacyArtifacts, type DoctorReport } from "./doctor"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS, buildStrictPosture } from "./deid/strict-settings"
import type { PluginPaths } from "./paths"

export interface RunStartupInput {
  directory: string
  env?: NodeJS.ProcessEnv
  paths: PluginPaths
  probe: () => Promise<{ agyVersion?: string; acpOk: boolean }>
  onDiagnostic: (report: DoctorReport) => void
}

export interface RunStartupResult {
  loaded: LoadedConfig
  legacyAccounts: LegacyAccountsResult
}

export async function runStartup(input: RunStartupInput): Promise<RunStartupResult> {
  const { directory, env, paths, probe, onDiagnostic } = input

  const loaded = loadConfigState(directory, env)

  // Cleanup runs only when the effective config passes v2 load. Invalid user
  // JSON skips cleanup entirely and leaves the legacy file untouched.
  let legacyAccounts: LegacyAccountsResult = { status: "absent" }
  if (loaded.usable) {
    legacyAccounts = await cleanupLegacyAccounts({ configDir: paths.configDir, paths })
  }

  // Fire-and-forget capability probe: never awaited, so a slow or hanging
  // probe can never delay or fail startup. The success path populates the
  // startup doctor snapshot through the same onDiagnostic channel; the failure
  // path reports an unreachable agy. Both paths are wrapped so the probe never
  // blocks or fails startup.
  void probe().then(
    (presence) => {
      try {
        const report: DoctorReport = {
          agy: {
            path: loaded.config.agy_path,
            version: presence.agyVersion,
            reachable: true,
          },
          acp: {
            available: presence.acpOk,
            capabilities: [],
          },
          activeProfile: undefined,
          benches: [],
          config: {
            usable: loaded.usable,
            diagnostics: loaded.diagnostics,
            ignoredKeys: loaded.ignoredKeys,
            provenance: loaded.provenance,
          },
          deid: {
            integration: Boolean(loaded.config.acp_deid_integration),
            mode: loaded.config.acp_deid_mode,
            active: false,
            vaultDetected: false,
            vaultReadable: false,
            hooks: [],
            diagnostics: [],
            strict: buildStrictPosture(
              loaded.config.acp_deid_strict_media_extensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS,
              false,
            ),
          },
          migrationBackups: [],
          legacyArtifacts: listLegacyArtifacts(paths.configDir),
          legacyAccountsStatus: legacyAccounts,
          compaction: {
            configured: "opencode-managed",
            bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131_072 },
          },
          toolParts: {
            mode: "narration",
            narration: loaded.config.acp_tool_narration,
          },
          expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
          mcp: {
            // Startup has no host session context to resolve "auto" against, so
            // the configured value falls through to the native escape hatch;
            // the live report in v2.ts resolves against the real host.
            transport: loaded.config.acp_mcp_transport === "auto" ? "native" : loaded.config.acp_mcp_transport,
            bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
            ignoredHomeMirrorEntries: [],
            customRootWarnings: [],
            mirrorDiagnostics: [],
            reloadFailures: [],
          },
          staleSessionMappings: [],
          renameWarnings: [],
          incidents: [],
        }
        onDiagnostic(report)
      } catch {
        // Degrade to no report: startup must never fail on the probe.
      }
    },
    (error) => {
      const report: DoctorReport = {
        agy: { path: loaded.config.agy_path, reachable: false, error: String(error) },
        acp: { available: false, capabilities: [], error: String(error) },
        activeProfile: undefined,
        benches: [],
        config: {
          usable: loaded.usable,
          diagnostics: loaded.diagnostics,
          ignoredKeys: loaded.ignoredKeys,
          provenance: loaded.provenance,
        },
        deid: {
          integration: Boolean(loaded.config.acp_deid_integration),
          mode: loaded.config.acp_deid_mode,
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: buildStrictPosture(
            loaded.config.acp_deid_strict_media_extensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS,
            false,
          ),
        },
        migrationBackups: [],
        legacyArtifacts: listLegacyArtifacts(paths.configDir),
        legacyAccountsStatus: legacyAccounts,
        compaction: {
          configured: "opencode-managed",
          bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131_072 },
        },
        toolParts: {
          mode: "narration",
          narration: loaded.config.acp_tool_narration,
        },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          // Startup has no host session context to resolve "auto" against, so
          // the configured value falls through to the native escape hatch;
          // the live report in v2.ts resolves against the real host.
          transport: loaded.config.acp_mcp_transport === "auto" ? "native" : loaded.config.acp_mcp_transport,
          bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [{ scope: "runtime", message: `ACP capability probe failed: ${String(error)}` }],
      }
      onDiagnostic(report)
    },
  )

  return { loaded, legacyAccounts }
}
