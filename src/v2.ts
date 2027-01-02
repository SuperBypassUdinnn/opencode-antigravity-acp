import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { Model, Plugin, Provider } from "@opencode/plugin"

import { createOpencodeFormGateway, supportsInteractiveAcpForms } from "./plugin/acp/host/opencode-form-gateway"
import { activeFetch, activeTurnResolver, clearActiveRouter, clearActiveTurnResolver, DISPOSED_MESSAGE, setActiveRouter, setActiveTurnResolver } from "./plugin/acp/active-router"
import { createOpencodeToolPartGateway, detectToolPartAPI } from "./plugin/acp/host/opencode-tool-part-gateway"
import { createOpencodeEditAttributionWriter } from "./plugin/acp/host/opencode-edit-attribution"
import {
  createOpencodeShadowSubagentBridge,
  detectShadowSessionAPI,
} from "./plugin/acp/host/opencode-shadow-subagent"
import { selectToolDisplay } from "./plugin/acp/tool-display"
import { createOpencodeMcpCatalog, createMcpServerSelection } from "./plugin/acp/host/opencode-mcp-catalog"
import { createOpencodePermissionGateway } from "./plugin/acp/host/opencode-permission-gateway"
import { applyPromptPolicy } from "./plugin/acp/host/opencode-prompt-policy"
import type { AcpToolNarrationMode } from "./plugin/acp/dialect"
import { createAcpLanguageModelV3 } from "./plugin/acp/aisdk/language-model"
import { sanitizeProviderExecutedHistory } from "./plugin/acp/aisdk/history-sanitizer"
import { RoundTripCoordinator } from "./plugin/acp/aisdk/round-trip-coordinator"
import {
  RoundTripToolCatalog,
  createRoundTripSessionToolAdapter,
} from "./plugin/acp/aisdk/round-trip-adapter"
import type { TurnLiveConfig } from "./plugin/acp/transport"
import { createOpencodeSessionIdentity } from "./plugin/acp/host/opencode-session-identity"
import type { AcpFormField } from "./plugin/acp/elicitation"
import { createOpencodeSessionStore } from "./plugin/acp/host/opencode-session-store"
import { childRegistry } from "./plugin/acp/child-registry"
import { ACP_STATIC_CATALOG, mergeCatalog } from "./plugin/acp/catalog"
import { acpModelLimits } from "./plugin/acp/model-limits"
import { acpRepresentativeWireId, acpVariantSettings, groupAcpModelFamilies } from "./plugin/acp/model-families"
import { probeAgentPresence } from "./plugin/acp/agent-presence"
import type { CredentialSource, McpCatalog, SessionCacheStateUpdate, ToolPartGateway } from "./plugin/acp/ports"
import { AGY_OVERLAY_TEXT, buildAgyOverlay } from "./plugin/acp/agy-overlay"
import { createPromptPolicy } from "./plugin/acp/prompt-policy"
import { filterExposedTools, isHardDenylisted, isToolAllowlisted } from "./plugin/expose/allowlist"
import { isRecord } from "./plugin/expose/guards"
import { computeBridgeCatalogSignature } from "./plugin/expose/catalog-signature"
import {
  createMcpCatalogRefreshController,
  type McpCatalogRefreshController,
} from "./plugin/expose/catalog-refresh"
import {
  createBridgedCallTracker,
  detectSessionToolAPI,
  selectMcpToolDefinitions,
  startLocalToolBridgeServer,
  type LocalToolBridgeServerHandle,
  type SessionToolAPI,
} from "./plugin/expose/host-server"
import { detectMcpHostAPI } from "./plugin/expose/mcp-host"
import type { McpHostPrompt, McpHostResource, McpHostResourceTemplate } from "./plugin/expose/mcp-host"
import { planBridge, type McpBridgeRuntimeStatus } from "./plugin/expose/bridge-plan"
import { configureFileSink, createLogger } from "./plugin/logger"
import { loadConfigState } from "./plugin/config/index"
import { createLiveConfigRef } from "./plugin/config/live-config"
import { managedGeminiDir } from "./plugin/config/schema"
import { migrateUserConfigV2ToV3, writeUserConfig } from "./plugin/config/writer"
import { resolvePluginPaths } from "./plugin/paths"
import { runStartup } from "./plugin/startup"
import { collectDoctorReport, type DoctorReport } from "./plugin/doctor"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS, buildStrictPosture } from "./plugin/deid/strict-settings"
import { ProfileRequestRouter } from "./plugin/profiles/router"
import { ProfileRuntimeManager } from "./plugin/profiles/runtime-manager"
import { ProfileService, type ProfileInfo } from "./plugin/profiles/service"
import { createSessionProfileStore } from "./plugin/profiles/store"
import { buildProfileRuntimeEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./plugin/profiles/dotfiles"
import { createProfileHealthStore, ProfileHealthService } from "./plugin/profiles/health"
import { createAccountEmailHashStore, hashAccountEmail } from "./plugin/profiles/email-hashes"
import { builtinProfileHome } from "./plugin/profiles/home"
import { runCommand } from "./plugin/profiles/command-runner"
import { QuotaService } from "./plugin/profiles/quota"
import { createAgyAuthService } from "./plugin/profiles/auth"
import { ProfileModelCatalogService } from "./plugin/profiles/model-catalog"
import { SettingsService } from "./plugin/settings-service"
import { registerDashboardRpc } from "./plugin/dashboard-rpc"

const ACP_PROVIDER_ID = "antigravity-provider"
const ACP_API_KEY = "antigravity-provider-token"
const ACP_DUMMY_BASE_URL = "https://antigravity-provider.invalid/v1beta"
const ACP_MODEL_CATALOG_KEY = "acp-model-catalog"
const GOOGLE_PACKAGE = "@opencode/ai/providers/google"
const ACP_AISDK_PACKAGE_ID = "opencode-antigravity-provider"
const ACP_AISDK_PACKAGE = `aisdk:${ACP_AISDK_PACKAGE_ID}`

const AcpModelInfoSchema = z.object({ modelId: z.string(), name: z.string() })
const AcpCatalogCacheSchema = z.object({ version: z.number(), updatedAt: z.number(), models: z.array(AcpModelInfoSchema) })

type Registration = { dispose(): Promise<void> }
type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
// The branded session id expected by ctx.permission.assert, derived from the
// host type so no transitive schema package is imported directly.
type AcpAssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]

let acpCredentialDescribed = false

// The last doctor report captured from startup diagnostics (probe errors).
// Shared with the Task 13 dashboard service through `getDoctorReport`.
let doctorReport: DoctorReport | undefined

export function getDoctorReport(): DoctorReport | undefined {
  return doctorReport
}

function transportClientFetch(): Fetch {
  return async (_input, _init) => {
    throw new Error(DISPOSED_MESSAGE)
  }
}

/** OpenCode V2 plugin: ACP-only entrypoint. Registers only the antigravity-provider
 * provider with ACP model hooks, context hook, SDK hook, tool-part detection,
 * and disposal. No native Google inference path, no ctx.integration, no
 * ctx.tool.transform, no google model transforms, and no google SDK hook. */
async function listBridgeAgents(agentSurface: unknown) {
  const listFn = (agentSurface as { list?: () => Promise<unknown> } | undefined)?.list
  if (typeof listFn !== "function") return []
  const raw = await listFn.call(agentSurface)
  const data = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.data)
      ? raw.data
      : []
  return data
    .filter(isRecord)
    .filter((item) => typeof item.id === "string" && item.id.length > 0)
    .map((item) => ({
      id: item.id as string,
      ...(typeof item.mode === "string" ? { mode: item.mode } : {}),
      ...(typeof item.hidden === "boolean" ? { hidden: item.hidden } : {}),
      ...(typeof item.description === "string" ? { description: item.description } : {}),
    }))
}

export const AntigravityV2Plugin = Plugin.define({
  id: "opencode-antigravity-provider",
  async setup(ctx) {
    const log = createLogger("v2")
    const paths = resolvePluginPaths(process.env)
    // Always-on diagnostics sink: warn and error entries survive even when
    // console and TUI logging are disabled (incident diagnosability).
    configureFileSink(join(paths.stateDir, "logs"))
    const preloaded = loadConfigState(paths.configDir)
    const userGeminiDir =
      preloaded.provenance.acp_gemini_dir === "user" ? preloaded.config.acp_gemini_dir : ""
    const userMcpScope =
      preloaded.provenance.acp_mcp_scope === "user" ? preloaded.config.acp_mcp_scope : "managed"
    const preloadedLegacyMode = userGeminiDir !== "" || userMcpScope !== "managed"
    const resolveBuiltinHome = () => {
      const derivedHome = builtinProfileHome(paths)
      return {
        home: derivedHome,
        include: existsSync(derivedHome) || existsSync(managedGeminiDir()) || preloadedLegacyMode,
      }
    }
    try {
      const migration = await migrateUserConfigV2ToV3({
        directory: paths.configDir,
        env: process.env,
        resolveBuiltinHome,
      })
      if (migration.migrated) {
        log.info("migrated user config from v2 to v3", {
          path: migration.path,
          removedKeys: migration.removedKeys,
          ...(migration.backup !== undefined ? { backupPath: migration.backup.path } : {}),
        })
      }
    } catch (error) {
      log.warn("failed to migrate user config from v2 to v3; continuing with fail-open in-memory view", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    const loaded = loadConfigState(ctx.location.directory)
    const acpConfig = loaded.config
    // Tier 1 live config reference: detects antigravity.json mtime changes on
    // every turn so `liveConfig.current()` always reflects the latest settings
    // without a restart. `onSaved`/refresh wiring is added in Task 10.
    const liveConfig = createLiveConfigRef({ directory: ctx.location.directory, env: process.env, initial: acpConfig })
    // Cap live agy acp children process-global across all host locations.
    childRegistry.setLimit(acpConfig.acp_max_concurrent_children)
    for (const diagnostic of loaded.diagnostics) {
      const fields = { openCodeLocation: ctx.location.directory, ...(diagnostic.key ? { key: diagnostic.key } : {}), source: diagnostic.source, path: diagnostic.path }
      if (diagnostic.severity === "error") {
        log.warn(`config diagnostic: ${diagnostic.code}: ${diagnostic.message}`, fields)
      } else {
        log.debug(`config diagnostic: ${diagnostic.code}: ${diagnostic.message}`, fields)
      }
    }
    // Config provenance is surfaced to the caller through the loader result;
    // the effective config drives ACP transport configuration below.
    const acpPresence = await probeAgentPresence({
      command: acpConfig.agy_path,
      minVersion: acpConfig.acp_min_version,
    })
    const onDiagnostic = (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) =>
      level === "warn" ? log.warn(message, fields) : log.debug(message, fields)

    // Startup wiring: load config, run legacy account cleanup once when the
    // config is usable, and start the agy capability probe without awaiting it
    // so startup can never block or fail on agy. Probe errors are reported
    // through the shared doctor report.
    const { legacyAccounts } = await runStartup({
      directory: ctx.location.directory,
      env: process.env,
      paths,
      probe: async () => {
        const presence = await probeAgentPresence({
          command: acpConfig.agy_path,
          minVersion: acpConfig.acp_min_version,
        })
        return { agyVersion: presence.version, acpOk: presence.available }
      },
      onDiagnostic: (report) => {
        doctorReport = report
      },
    })

    const acpCachedResult = AcpCatalogCacheSchema.safeParse(await ctx.storage.get(ACP_MODEL_CATALOG_KEY))
    const acpCached = acpCachedResult.success ? acpCachedResult.data?.models : undefined
    const acpModels = mergeCatalog(acpCached, undefined)
    // Model availability is presence-probe based: models are enabled when agy is
    // reachable; per-profile benches are enforced at request time (Task 8).
    const acpDisabled = !acpPresence.available

    const acpIdentity = createOpencodeSessionIdentity()
    const sessionBindings = createSessionProfileStore(ctx.storage)
    // Persistent per-account health: notice benches are stored here and are
    // checked by the router before an account stack is spawned or dispatched to.
    const healthStore = createProfileHealthStore(ctx.storage)
    const emailHashStore = createAccountEmailHashStore(ctx.storage)
    const toolPartAPI = detectToolPartAPI(ctx.session)
    type AcpFormCreateInput = {
      sessionID: string
      title: string
      metadata?: Record<string, unknown>
      fields: AcpFormField[]
    }
    type AcpFormAPI = {
      create: (input: AcpFormCreateInput) => Promise<{ id: string }>
      get: (input: {
        sessionID: string
        formID: string
      }) => Promise<{ state: { status: string; answer?: Record<string, unknown> } }>
      cancel: (input: {
        sessionID: string
        formID: string
        message?: string
      }) => Promise<void>
    }
    const lifetime = new AbortController()
    // Task 8: sessions observed through model.request hooks in bridge mode,
    // used to anchor the catalog signature to a live OpenCode session.
    let lastObservedSessionID: string | undefined
    const observedSessionIDs = new Set<string>()
    const observeSession = (sessionID: string): void => {
      observedSessionIDs.add(sessionID)
      if (lastObservedSessionID === undefined) lastObservedSessionID = sessionID
    }
    const sessionForm = (ctx.session as unknown as { form?: unknown } | undefined)?.form
    const formAPI: AcpFormAPI | undefined =
      sessionForm !== null && typeof sessionForm === "object"
        ? (sessionForm as AcpFormAPI)
        : undefined
    // The host exposes `ctx.session.form`, but only fork builds that emit
    // locationless form events (PR #2 in 2.6.7-fork.2+, or any host exposing
    // `ctx.session.toolPart`) render plugin-created forms reliably. Stock
    // OpenCode hosts fall back immediately to agy's numbered text question.
    const appVersion = (ctx.app as { version?: string } | undefined)?.version
    const formsAvailable =
      formAPI !== undefined &&
      supportsInteractiveAcpForms({ appVersion, hasToolPartAPI: toolPartAPI !== undefined })
    const acpFormGateway = createOpencodeFormGateway({
      form:
        formAPI ?? {
          create: async () => {
            throw new Error("ACP form bridge is not available in this OpenCode version")
          },
          get: async () => {
            throw new Error("ACP form bridge is not available in this OpenCode version")
          },
          cancel: async () => undefined,
        },
      events: ctx.event.subscribe({ signal: lifetime.signal }) as unknown as AsyncIterable<{
        type: string
        data?: { id?: string; sessionID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
      }>,
      assert: async (input) => {
        await ctx.permission.assert({
          sessionID: input.sessionID,
          action: input.action,
          resources: input.resources,
        })
      },
      onDiagnostic,
    })
    const registrations: Registration[] = []
    let disposed = false

    const sessionToolAPI = detectSessionToolAPI(ctx.session)
    const bridgedCalls = createBridgedCallTracker()
    const exposeEnabled = acpConfig.acp_tool_expose === true
    const exposeAllowlist = acpConfig.acp_tool_expose_allowlist ?? []
    const sessionToolAvailable = sessionToolAPI !== undefined
    // Dual-path host classification: fork hosts expose ctx.session.toolPart or
    // ctx.session.tool; stock upstream OpenCode exposes neither.
    const isForkHost = toolPartAPI !== undefined || sessionToolAPI !== undefined
    const aisdkHook = (ctx as { aisdk?: { hook?: Plugin.Context["aisdk"]["hook"] } }).aisdk?.hook
    const languageModelHookAvailable = !isForkHost && typeof aisdkHook === "function"
    // "auto" resolves to bridge on hosts that expose ctx.session.tool (OpenCode
    // fork) or native on stock upstream OpenCode; explicit values are used as-is.
    const configuredTransport: "auto" | "bridge" | "native" = acpConfig.acp_mcp_transport ?? "auto"
    const mcpTransport =
      configuredTransport === "auto" ? (sessionToolAvailable ? "bridge" : "native") : configuredTransport
    const isBridgeMode = mcpTransport === "bridge"
    const mcpHostDetection = detectMcpHostAPI(ctx.mcp)
    const plan = planBridge({
      transport: configuredTransport,
      toolExposeEnabled: exposeEnabled,
      allowlist: exposeAllowlist,
      sessionToolAvailable,
      roundTripBridgeAvailable: languageModelHookAvailable,
      mcpHost: { available: mcpHostDetection.available, missing: mcpHostDetection.missing },
    })
    for (const diagnostic of plan.diagnostics) {
      onDiagnostic(diagnostic.level, diagnostic.message, diagnostic.fields)
    }
    // Stock upstream round-trip bridge: a suspended-HTTP SessionToolAPI backed by
    // RoundTripCoordinator + RoundTripToolCatalog when the AISDK language hook is
    // available (stock upstream). Fork hosts keep using ctx.session.tool directly.
    let roundTripCatalog: RoundTripToolCatalog | undefined
    let roundTripCoordinator: RoundTripCoordinator | undefined
    let roundTripSessionTool: SessionToolAPI | undefined
    if (languageModelHookAvailable) {
      roundTripCatalog = new RoundTripToolCatalog()
      roundTripCoordinator = new RoundTripCoordinator({ onDiagnostic })
      roundTripSessionTool = createRoundTripSessionToolAdapter({
        catalog: roundTripCatalog,
        coordinator: roundTripCoordinator,
      })
    }
    // The effective session tool: fork ctx.session.tool on fork hosts, otherwise
    // the stock round-trip adapter so LocalToolBridgeServer can start on stock.
    const effectiveSessionTool: SessionToolAPI | undefined = sessionToolAPI ?? roundTripSessionTool
    let manager: ProfileRuntimeManager | undefined
    let bridgeServer: LocalToolBridgeServerHandle | undefined
    // Bridge runtime status captured for Task 7 Doctor wiring. Populated in
    // bridge mode only; native mode leaves it undefined. Task 8 populates
    // reloadFailures.
    let bridgeRuntimeStatus: McpBridgeRuntimeStatus | undefined
    if (mcpTransport === "native") {
      // Native mode: start the loopback server when the plan says so
      // (exposure on, non-empty allowlist, and a bridge execution path exists),
      // wiring the effective session tool (fork ctx.session.tool or the stock
      // round-trip adapter). No MCP surfaces are passed in native mode.
      if (plan.startServer && effectiveSessionTool !== undefined) {
        try {
          bridgeServer = await startLocalToolBridgeServer({
            sessionTool: effectiveSessionTool,
            allowlist: plan.toolAllowlist,
            resolveSessionContext: (conversationId) => manager?.resolveSessionContext(conversationId),
            isSessionCompacting: (sessionID) => manager?.isCompactionActive(sessionID) ?? false,
            listAgents: () => listBridgeAgents(ctx.agent),
            bridgedCalls,
            onDiagnostic,
          })
        } catch (error) {
          onDiagnostic("warn", "ACP: failed to start LocalToolBridgeServer; continuing without OpenCode tool bridge", {
            error: error instanceof Error ? error.name : String(error),
          })
        }
      }
    } else {
      // Bridge mode: start the loopback server when the plan says so (even
      // without acp_tool_expose), wiring the MCP host API and selected
      // surfaces into the server. Never fall back to native MCP.
      if (plan.startServer && effectiveSessionTool !== undefined) {
        try {
          bridgeServer = await startLocalToolBridgeServer({
            sessionTool: effectiveSessionTool,
            allowlist: plan.toolAllowlist,
            resolveSessionContext: (conversationId) => manager?.resolveSessionContext(conversationId),
            isSessionCompacting: (sessionID) => manager?.isCompactionActive(sessionID) ?? false,
            listAgents: () => listBridgeAgents(ctx.agent),
            bridgedCalls,
            onDiagnostic,
            mcp: {
              listServers: () => mcpSelection.names(),
              ...(mcpHostDetection.api !== undefined ? { host: mcpHostDetection.api } : {}),
              surfaces: plan.mcpSurfaces ?? ["tools"],
            },
          })
          bridgeRuntimeStatus = {
            transport: "bridge",
            active: true,
            surfaces: plan.mcpSurfaces ?? ["tools"],
            degraded: plan.degraded,
            missingHostApis: [...plan.missingHostApis],
            failClosedReason: plan.failClosedReason,
            mirrorDiagnostics: [],
            reloadFailures: [],
          }
        } catch (error) {
          onDiagnostic("warn", "ACP: failed to start LocalToolBridgeServer in bridge mode; failing closed", {
            error: error instanceof Error ? error.name : String(error),
          })
          bridgeServer = undefined
          bridgeRuntimeStatus = {
            transport: "bridge",
            active: false,
            surfaces: [],
            degraded: plan.degraded,
            missingHostApis: [...plan.missingHostApis],
            failClosedReason: "bridge_start_failed",
            mirrorDiagnostics: [],
            reloadFailures: [],
          }
        }
      } else if (!plan.startServer) {
        bridgeRuntimeStatus = {
          transport: "bridge",
          active: false,
          surfaces: [],
          degraded: plan.degraded,
          missingHostApis: [...plan.missingHostApis],
          failClosedReason: plan.failClosedReason,
          mirrorDiagnostics: [],
          reloadFailures: [],
        }
      }
    }
    let exposedToolIds = new Set<string>()
    let nativeSubagentBridged = false
    let nativeShellBridged = false
    const refreshExposedTools = async (): Promise<string[] | undefined> => {
      if (bridgeServer === undefined || effectiveSessionTool === undefined) return undefined
      try {
        const defs = await effectiveSessionTool.definitions()
        const exposed = filterExposedTools(defs, plan.toolAllowlist)
        const ids = exposed.map((tool) => tool.id)
        const seen = new Set(ids)
        if (mcpTransport === "bridge") {
          const selectedServers = await mcpSelection.names()
          const mcpTools = selectMcpToolDefinitions(defs, selectedServers)
          for (const tool of mcpTools) {
            if (seen.has(tool.id)) continue
            ids.push(tool.id)
            seen.add(tool.id)
          }
        }
        exposedToolIds = seen
        nativeSubagentBridged = seen.has("subagent")
        nativeShellBridged = seen.has("shell")
        manager?.setNativeSubagentBridged(nativeSubagentBridged)
        manager?.setNativeShellBridged(nativeShellBridged)
        return ids
      } catch (error) {
        nativeSubagentBridged = false
        nativeShellBridged = false
        manager?.setNativeSubagentBridged(false)
        manager?.setNativeShellBridged(false)
        onDiagnostic("warn", "ACP: failed to refresh exposed tool definitions; keeping Mode B overlay", {
          error: error instanceof Error ? error.name : String(error),
        })
        return undefined
      }
    }
    const isToolPermitted = (toolName: string): boolean => {
      if (isHardDenylisted({ id: toolName, name: toolName })) return false
      return exposedToolIds.has(toolName)
    }

    const toolPartGateway = toolPartAPI
      ? createOpencodeToolPartGateway({
          toolPart: toolPartAPI,
          onDiagnostic,
          workspaceRoot: ctx.location.directory,
          questionState: acpFormGateway,
          bridgedTools: {
            enabled: bridgeServer !== undefined,
            tracker: bridgedCalls,
          },
        })
      : undefined
    // Content-free ACP edit attribution (P-20261227-01): agy executes file
    // tools itself, so those edits never reach OpenCode's tool.execute.before
    // hooks and the attribution plugins see nothing. The plugin observes the
    // tool_call notifications instead and records path-only, per-session
    // observations under the plugin state dir for the attribution layer.
    const editAttribution =
      toolPartAPI === undefined
        ? createOpencodeEditAttributionWriter({ stateDir: paths.stateDir, onDiagnostic })
        : undefined
    // Shadow external child sessions for agy subagents (option 3b): agy runs
    // subagents inside its own conversations, invisible to OpenCode's session
    // tree. The bridge mirrors invoke_subagent tool calls into read-only
    // shadow child sessions with standard subagent metadata; correlation with
    // the child conversation id and its final report comes from the
    // subagent-reporter hook bundle the stacks provision.
    const shadowSessionApi = detectShadowSessionAPI(ctx.session)
    const subagentShadowEnabled = acpConfig.acp_subagent_shadow_sessions !== false
    // The events resolver depends on the runtime manager (session -> profile
    // -> gemini root), which is constructed below; the slot is filled right
    // after so the bridge resolves lazily per observation.
    let resolveSubagentEvents:
      | ((sessionID: string) => Promise<string | undefined>)
      | undefined
    const subagentSessions = createOpencodeShadowSubagentBridge({
      sessionApi: shadowSessionApi,
      enabled: subagentShadowEnabled,
      eventsPathFor: (sessionID) =>
        resolveSubagentEvents !== undefined
          ? resolveSubagentEvents(sessionID)
          : Promise.resolve(undefined),
      onDiagnostic,
    })
    // Native tool parts are preferred automatically whenever the host
    // exposes the capability; text narration is the fallback. The display
    // mode is pure and never mutates requests or forwards tool definitions.
    let toolParts: ToolPartGateway | undefined = toolPartGateway
    let narrationMode: AcpToolNarrationMode = acpConfig.acp_tool_narration
    if (toolPartAPI && toolPartGateway) {
      const mode = selectToolDisplay({
        capability: toolPartAPI,
        gateway: toolPartGateway,
        narration: acpConfig.acp_tool_narration,
      })
      if (mode.kind === "native") {
        toolParts = mode.gateway
      } else {
        narrationMode = mode.narration
      }
    }
    const acpPermission = createOpencodePermissionGateway({
      assert: (input) =>
        ctx.permission.assert({
          sessionID: input.sessionID as AcpAssertInput["sessionID"],
          action: input.action,
          resources: input.resources,
          metadata: input.metadata,
        }),
      fallback: acpConfig.acp_permission_fallback,
      onDiagnostic,
    })
    let latestMcpEntries: readonly [string, unknown][] = []
    const mcpTransformSurface = ctx.mcp.transform as unknown
    if (typeof mcpTransformSurface === "function") {
      const reg = await (
        mcpTransformSurface as (
          cb: (editor: { list(): readonly [string, unknown][] }) => void,
        ) => Promise<Registration | undefined>
      ).call(ctx.mcp, (editor) => {
        latestMcpEntries = editor.list()
      })
      if (reg && typeof reg.dispose === "function") {
        registrations.push(reg)
      }
    }
    const acpMcpTransform = {
      list(): readonly [string, unknown][] {
        if (typeof mcpTransformSurface === "function") {
          return latestMcpEntries
        }
        if (
          mcpTransformSurface !== null &&
          typeof mcpTransformSurface === "object" &&
          typeof (mcpTransformSurface as { list?: unknown }).list === "function"
        ) {
          return (mcpTransformSurface as { list(): readonly [string, unknown][] }).list()
        }
        return []
      },
    }
    const acpMcp: McpCatalog =
      mcpTransport === "bridge"
        ? { list: async () => [], signature: () => "" }
        : createOpencodeMcpCatalog({
            transform: acpMcpTransform,
            list: () => ctx.mcp.list(),
            include: acpConfig.acp_mcp_include,
            exclude: acpConfig.acp_mcp_exclude,
            onDiagnostic,
          })
    const mcpSelection = createMcpServerSelection({
      transform: acpMcpTransform,
      list: () => ctx.mcp.list(),
      include: acpConfig.acp_mcp_include,
      exclude: acpConfig.acp_mcp_exclude,
      onDiagnostic,
    })
    if (bridgeServer !== undefined) {
      await refreshExposedTools()
    }

    const acpTransportConfig = {
      agyPath: acpConfig.agy_path,
      minVersion: acpConfig.acp_min_version,
      sandbox: acpConfig.acp_sandbox,
      autoApprove: acpConfig.acp_auto_approve,
      idleMs: acpConfig.acp_idle_ms,
      permissionFallback: acpConfig.acp_permission_fallback,
      mcpScope: acpConfig.acp_mcp_scope,
      geminiDir: acpConfig.acp_gemini_dir,
      // Resolved effective transport ("bridge" | "native"); "auto" is already
      // resolved above based on the host session tool API.
      mcpTransport,
      homeMirror: acpConfig.acp_home_mirror,
      disableTelemetry: true,
      maxConcurrentChildren: acpConfig.acp_max_concurrent_children,
      acp_thought_level: acpConfig.acp_thought_level,
      toolNarration: narrationMode,
      auxRequests: acpConfig.acp_aux_requests,
      compactionStrategy: acpConfig.acp_compaction_strategy,
      acpDeidIntegration: acpConfig.acp_deid_integration,
      acpDeidMode: acpConfig.acp_deid_mode,
      acpDeidStrictMediaExtensions: acpConfig.acp_deid_strict_media_extensions,
      acpDeidStrictDenyTools: acpConfig.acp_deid_strict_deny_tools,
      revertCheckpoints: acpConfig.acp_revert_checkpoints,
      revertMaxForksPerProcess: acpConfig.acp_revert_max_forks_per_process,
      revertPruneOnRecycle: acpConfig.acp_revert_prune_on_recycle,
      toolExposure: {
        enabled: exposeEnabled,
        allowlist: plan.toolAllowlist,
        ...(bridgeServer !== undefined
          ? {
              bridgeUrl: bridgeServer.url,
              bridgeToken: bridgeServer.token,
              ...(mcpTransport === "bridge"
                ? {
                    resolveBridgeToken: (sessionID: string) => bridgeServer?.mintSessionToken(sessionID),
                    mcpSurfaces: plan.mcpSurfaces,
                  }
                : {}),
              isToolPermitted,
            }
          : {}),
      },
      ...(toolParts ? { toolParts } : {}),
      editAttribution,
      subagentSessions,
      // Per-session agy workdir (Phase 2c, spec 8.2): resolve the OpenCode
      // session's project directory from the host session surface. Fail-open:
      // an unresolvable directory (older host, no location) falls back to the
      // runtime cwd inside the runtime.
      cwdForSession: async (sessionID: string) => {
        const getSession = (ctx.session as
          | { get?: (input: { sessionID: string }) => Promise<{ location?: { directory?: string } }> }
          | undefined)?.get
        if (typeof getSession !== "function") return undefined
        const session = await getSession.call(ctx.session, { sessionID })
        const directory = session?.location?.directory
        return typeof directory === "string" && directory.length > 0 ? directory : undefined
      },
      formsAvailable,
      onDiagnostic,
    }
    let resolveProfileForCatalog: ((profileID: string) => Promise<ProfileInfo>) | undefined
    const modelCatalogService = new ProfileModelCatalogService({
      getProfile: (profileID) => {
        if (resolveProfileForCatalog === undefined) {
          return Promise.reject(new Error(`profile "${profileID}" not found`))
        }
        return resolveProfileForCatalog(profileID)
      },
      run: runCommand,
      agyPath: acpConfig.agy_path,
    })
    let emitSessionCacheStateChanged: ((updates: SessionCacheStateUpdate[]) => void) | undefined
    // Tier 1 live turn config: read live on every turn through startStructuredTurn
    // so acp_tool_display, acp_tool_narration, and all other Tier 1 keys take
    // effect on the very next turn with zero restartPending and zero agy respawn.
    const resolveTurnConfig = (): TurnLiveConfig => {
      const cfg = liveConfig.current()
      return {
        toolDisplay: cfg.acp_tool_display,
        toolNarration: cfg.acp_tool_narration,
        auxRequests: cfg.acp_aux_requests,
        compactionStrategy: cfg.acp_compaction_strategy,
        thoughtLevel: cfg.acp_thought_level,
        permissionFallback: cfg.acp_permission_fallback,
        revertCheckpoints: cfg.acp_revert_checkpoints,
        revertMaxForksPerProcess: cfg.acp_revert_max_forks_per_process,
        revertPruneOnRecycle: cfg.acp_revert_prune_on_recycle,
        subagentShadowSessions: cfg.acp_subagent_shadow_sessions,
      }
    }
    manager = new ProfileRuntimeManager({
      sessionBindings,
      storage: ctx.storage,
      transportConfig: acpTransportConfig,
      cwd: ctx.location.directory,
      registry: childRegistry,
      identity: acpIdentity,
      permission: acpPermission,
      mcp: acpMcp,
      forms: acpFormGateway,
      onDiagnostic,
      resolveTurnConfig,
      onAvailableModels: (profileID, models) => {
        modelCatalogService.observe(profileID, models)
      },
      onSessionCacheStateChange: (updates) => {
        emitSessionCacheStateChanged?.(updates)
      },
      buildProfileRuntimeEnvironment,
      baseEnv: process.env,
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
      sharedConversationsDir: paths.sharedConversationsDir,
      provisionSubagentReporter: subagentShadowEnabled && shadowSessionApi !== undefined,
      policyEnforcer: {
        enabled: bridgeServer !== undefined,
        provisionHook: true,
        guardEnabled: acpConfig.acp_native_subagent_guard !== false,
        shellGuardEnabled: acpConfig.acp_native_shell_guard !== false,
        allowlist: acpConfig.acp_native_subagent_allowlist ?? [],
        shellAllowlist: acpConfig.acp_native_shell_allowlist ?? [],
        subagentBridged: nativeSubagentBridged,
        shellBridged: nativeShellBridged,
      },
      healthStore,
      // Bridge-mode mirror events flow into the runtime bridge status so
      // Doctor reports ignored entries, cleanup outcomes, and custom-root
      // warnings. Message strings only; no secrets or raw home paths.
      onMcpMirrorEvent: (event) => {
        if (bridgeRuntimeStatus === undefined) return
        // Avoid unbounded duplicate strings across repeated stack creation.
        if (bridgeRuntimeStatus.mirrorDiagnostics.includes(event.message)) return
        try {
          bridgeRuntimeStatus.mirrorDiagnostics.push(event.message)
        } catch (error) {
          onDiagnostic("debug", "ACP: failed to record MCP mirror event", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      },
      onSessionCleared: (sessionID) => {
        bridgeServer?.revokeSessionToken(sessionID)
      },
    })
    manager.setNativeSubagentBridged(nativeSubagentBridged)
    // The manager resolves session -> profile -> persistent gemini root, so it
    // backs the shadow bridge's events lookups from here on.
    const activeManager = manager
    // Live config subscription: childRegistry limit is updated eagerly on any
    // Tier 1 change; the remaining Tier 1 turn settings are read live on every
    // turn through resolveTurnConfig above (zero restartPending, zero respawn).
    // A policy-enforcer state sync method is invoked if present (defensive:
    // not provisioned on this manager; kept for forward compatibility).
    const liveConfigUnsubscribe = liveConfig.subscribe((next) => {
      childRegistry.setLimit(next.acp_max_concurrent_children)
      // Defensive: a policy-enforcer state sync method may be provisioned on a
      // future manager; absent here, so this is a no-op on current builds.
      const enforcer = activeManager as { syncPolicyEnforcerState?: () => void } | undefined
      if (typeof enforcer?.syncPolicyEnforcerState === "function") {
        enforcer.syncPolicyEnforcerState()
      }
    })
    // Task 8: debounced bridge MCP catalog refresh (bridge mode only). Created
    // after the manager and bridge status are available; disposed in cleanup.
    let refresher: McpCatalogRefreshController | undefined
    if (isBridgeMode && bridgeRuntimeStatus !== undefined) {
      const computeSignature = async (): Promise<string | undefined> => {
        if (lastObservedSessionID === undefined) return undefined
        const ids = await refreshExposedTools()
        if (ids === undefined) {
          throw new Error("ACP: bridge exposed tool refresh unavailable; deferring catalog signature")
        }
        const selectedServers = await mcpSelection.names()
        const selectedSet = new Set(selectedServers)
        let resources: McpHostResource[] = []
        let templates: McpHostResourceTemplate[] = []
        let prompts: McpHostPrompt[] = []
        if (mcpHostDetection.api !== undefined) {
          try {
            const resourceData = await mcpHostDetection.api.resources({ sessionID: lastObservedSessionID })
            resources = resourceData.resources ?? []
            templates = resourceData.templates ?? []
          } catch (error) {
            onDiagnostic("debug", "ACP: bridge catalog signature: host resources metadata unavailable", {
              error: error instanceof Error ? error.name : String(error),
            })
          }
          try {
            const promptData = await mcpHostDetection.api.prompts({ sessionID: lastObservedSessionID })
            prompts = promptData ?? []
          } catch (error) {
            onDiagnostic("debug", "ACP: bridge catalog signature: host prompts metadata unavailable", {
              error: error instanceof Error ? error.name : String(error),
            })
          }
        }
        return computeBridgeCatalogSignature({
          servers: selectedServers,
          toolIds: ids,
          resources: resources.filter((r) => selectedSet.has(r.server)),
          templates: templates.filter((t) => selectedSet.has(t.server)),
          prompts: prompts.filter((p) => selectedSet.has(p.server)),
        })
      }

      const recordReloadFailure = (message: string): void => {
        if (bridgeRuntimeStatus.reloadFailures?.includes(message)) return
        bridgeRuntimeStatus.reloadFailures?.push(message)
      }

      const onChanged = async (signature: string): Promise<void> => {
        const selectedServers = await mcpSelection.names()
        onDiagnostic("debug", "ACP: bridge catalog signature changed; refreshing agy MCP descriptors", {
          serverCount: selectedServers.length,
        })
        const result = activeManager.refreshMcpCatalog()
        if (result.failed > 0) {
          recordReloadFailure(`bridge MCP catalog refresh failed on ${result.failed} stack(s)`)
          onDiagnostic("warn", "ACP: bridge MCP catalog refresh partially failed", {
            refreshed: result.refreshed,
            failed: result.failed,
          })
        }
      }

      refresher = createMcpCatalogRefreshController({
        computeSignature,
        onChanged,
        onDiagnostic,
        onReloadFailure: (message: string): void => {
          recordReloadFailure(message)
        },
      })
    }
    // Task 8: observe tool transforms in bridge mode and trigger a catalog
    // refresh check. The callback never mutates tools; it only asks the
    // refresher to recompute the catalog signature on the next debounce tick.
    if (
      isBridgeMode &&
      refresher !== undefined &&
      ctx.tool !== undefined &&
      typeof ctx.tool.transform === "function"
    ) {
      try {
        const reg = await ctx.tool.transform(() => {
          try {
            refresher.trigger("tool-transform")
          } catch (error) {
            onDiagnostic("warn", "ACP: bridge catalog refresh trigger failed", {
              error: error instanceof Error ? error.name : String(error),
            })
          }
        })
        if (typeof reg.dispose === "function") {
          registrations.push(reg)
        }
      } catch (error) {
        onDiagnostic("warn", "ACP: failed to register bridge tool transform observer", {
          error: error instanceof Error ? error.name : String(error),
        })
      }
    }
    resolveSubagentEvents = (sessionID) => activeManager.subagentEventsPath(sessionID)
    const profileService = new ProfileService({
      paths,
      realHome: process.env.HOME ?? homedir(),
      loadState: loadConfigState,
      writeUserConfig,
      sessionBindings,
      healthStore,
      emailHashStore,
      disposeProfileStack: (profileID: string) => activeManager.disposeProfileStack(profileID),
      activity: {
        hasLiveRuntime: (profileID: string) => activeManager.hasLiveRuntime(profileID),
        hasLiveTurn: (profileID: string) => activeManager.hasLiveTurn(profileID),
      },
      parentSessionID: async (sessionID: string) => {
        const getSession = (ctx.session as
          | { get?: (input: { sessionID: string }) => Promise<{ parentID?: string }> }
          | undefined)?.get
        if (typeof getSession !== "function") return undefined
        try {
          const session = await getSession.call(ctx.session, { sessionID })
          const parentID = session?.parentID
          return typeof parentID === "string" && parentID.length > 0 ? parentID : undefined
        } catch (error) {
          onDiagnostic("debug", "ACP: failed to resolve parent session id", {
            openCodeSessionID: sessionID,
            error: error instanceof Error ? error.message : String(error),
          })
          return undefined
        }
      },
      onDiagnostic: (message: string) => {
        const lower = message.toLowerCase()
        if ((lower.includes("migration") || lower.includes("migrate")) && lower.includes("failed")) {
          log.warn(message)
        } else if (lower.includes("root migrated")) {
          log.info(message)
        } else {
          log.debug(message)
        }
      },
    })
    const healthService = new ProfileHealthService({
      store: healthStore,
      manager: activeManager,
      sessionBindings,
      storage: ctx.storage,
    })
    const router = new ProfileRequestRouter({
      manager: activeManager,
      profileService,
      sessionBindings,
      healthService,
      replaySupported: true,
      onDiagnostic,
    })
    // Register this generation's router fetch keyed by OpenCode location so
    // reloads delegate to the newest generation for this location without
    // letting sibling locations hijack each other's router, permission, or
    // form closures.
    const locationKey = ctx.location.directory
    const routerGeneration = setActiveRouter((input, init) => router.fetch(input, init), locationKey)
    // Stock upstream: turn resolver generation for the AISDK language hook
    // (cleared in cleanup; fork hosts never register it).
    let turnResolverGeneration: number | undefined

    // Dashboard RPC services. `getProfile` resolves a profile id to its
    // ProfileInfo for the quota and auth subprocesses. The settings service is
    // stateless and re-reads config on every call. The doctor function builds a
    // fresh report on demand (spec 5.3: reads current config, calls probeAgy
    // once, reflects current agy/ACP/tool-part state), falling back to the last
    // startup-collected report, then to a minimal empty report.
    const getProfile = async (profileID: string): Promise<ProfileInfo> => {
      const list = await profileService.list()
      const found = list.find((p) => p.id === profileID)
      if (found === undefined) throw new Error(`profile "${profileID}" not found`)
      return found
    }
    resolveProfileForCatalog = getProfile
    const quotaService = new QuotaService({ getProfile, run: runCommand, agyPath: acpConfig.agy_path })
    const authService = createAgyAuthService({
      getProfile,
      run: runCommand,
      agyPath: acpConfig.agy_path,
      onEmailObserved: async (accountID, email) => {
        const existing = await emailHashStore.get(accountID)
        if (existing !== undefined) return
        await emailHashStore.set(accountID, hashAccountEmail(email))
      },
    })
    const settingsService = new SettingsService({
      directory: ctx.location.directory,
      configDirectory: paths.configDir,
      env: process.env,
      resolveBuiltinHome,
      // Saving any Tier 1 setting via /ag -> Settings immediately refreshes the
      // live config so childRegistry.setLimit and policy-enforcer state sync
      // take effect synchronously on the next turn.
      onSaved: () => {
        liveConfig.refresh()
      },
      hostCapabilities: {
        sessionTool: sessionToolAPI !== undefined,
        mcpHost: mcpHostDetection.available,
        toolPart: toolPartAPI !== undefined,
        shadowSession: shadowSessionApi !== undefined,
        languageModelBridge: languageModelHookAvailable,
      },
    })
    const emptyDoctorReport = (): DoctorReport => {
      return {
        agy: { path: acpConfig.agy_path, reachable: false },
        acp: { available: false, capabilities: [] },
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: Boolean(acpConfig.acp_deid_integration),
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: buildStrictPosture(
            acpConfig.acp_deid_strict_media_extensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS,
            false,
          ),
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: {
          mode: "narration",
          provider: "narration",
          displaySetting: acpConfig.acp_tool_display,
          narration: acpConfig.acp_tool_narration,
        },
        expose: {
          enabled: false,
          allowlist: [],
          bridgeInjected: false,
          capabilities: [],
          hostToolExecuteSupported: sessionToolAPI !== undefined,
          executionMode: sessionToolAPI !== undefined ? "direct" : "unavailable",
        },
        mcp: {
          transport: mcpTransport,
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
    }

    // Build a fresh doctor report on demand (spec 5.3): reads current config,
    // calls probeAgy once, and reflects current agy/ACP/tool-part state rather
    // than a startup snapshot. `legacyAccountsStatus` is the startup cleanup
    // result captured above.
    const collectFreshDoctorReport = async (): Promise<DoctorReport> => {
      const probeAgy = async (): Promise<{
        path: string
        version?: string
        reachable: boolean
        acpAvailable: boolean
        capabilities: string[]
        error?: string
      }> => {
        const presence = await probeAgentPresence({
          command: acpConfig.agy_path,
          minVersion: acpConfig.acp_min_version,
        })
        return {
          path: acpConfig.agy_path,
          version: presence.version || undefined,
          reachable: presence.available,
          acpAvailable: presence.available,
          capabilities: presence.available ? ["tools", "mcp"] : [],
          error: presence.reason ?? undefined,
        }
      }
      return collectDoctorReport({
        directory: ctx.location.directory,
        env: process.env,
        paths,
        realHome: process.env.HOME ?? homedir(),
        sessionBindings,
        healthStore,
        host: ctx.session,
        mcpHost: ctx.mcp,
        probeAgy,
        legacyAccountsStatus: legacyAccounts,
        languageModelBridge: languageModelHookAvailable,
        // Snapshot of the runtime bridge status: copy arrays so Doctor
        // collection stays read-only even if the status is later mutated.
        mcpBridgeStatus:
          bridgeRuntimeStatus !== undefined
            ? {
                transport: bridgeRuntimeStatus.transport,
                active: bridgeRuntimeStatus.active,
                surfaces: [...bridgeRuntimeStatus.surfaces],
                degraded: bridgeRuntimeStatus.degraded,
                missingHostApis: [...bridgeRuntimeStatus.missingHostApis],
                ...(bridgeRuntimeStatus.failClosedReason !== undefined
                  ? { failClosedReason: bridgeRuntimeStatus.failClosedReason }
                  : {}),
                mirrorDiagnostics: [...bridgeRuntimeStatus.mirrorDiagnostics],
                ...(bridgeRuntimeStatus.reloadFailures !== undefined
                  ? { reloadFailures: [...bridgeRuntimeStatus.reloadFailures] }
                  : {}),
              }
            : undefined,
      })
    }
    const dashboardRpc = await registerDashboardRpc(ctx, {
      paths,
      profiles: profileService,
      router,
      health: healthService,
      quota: quotaService,
      auth: authService,
      emailHashes: emailHashStore,
      modelCatalog: modelCatalogService,
      disposeProfileStack: (profileID: string) => activeManager.disposeProfileStack(profileID),
      agyPath: acpConfig.agy_path,
      run: runCommand,
      settings: settingsService,
      hostKind: toolPartAPI !== undefined || sessionToolAPI !== undefined ? "fork" : "upstream",
      onDiagnostic,
      doctor: async () => {
        try {
          return await collectFreshDoctorReport()
        } catch {
          return getDoctorReport() ?? emptyDoctorReport()
        }
      },
    })
    emitSessionCacheStateChanged = dashboardRpc.emitSessionCacheStateChanged

    const startupAccounts = await profileService.list()
    const legacyMode = acpConfig.acp_gemini_dir !== "" || acpConfig.acp_mcp_scope !== "managed"
    const noAccountsConfigured = startupAccounts.length === 0 && !legacyMode
    // Bridge mode with a user-owned or legacy Gemini root: warn once at
    // startup without modifying any user files. Runtime-manager re-emits this
    // per stack and Doctor reflects it in the mcp section.
    if (mcpTransport === "bridge" && legacyMode) {
      onDiagnostic("warn", "acp_mcp_transport is bridge with a user-owned or legacy Gemini root; native MCP configuration there may still load while bridge remains active, and no user files are modified")
    }

    // On stock upstream OpenCode 2.7.0+, OpenCode's AISDK pipeline invokes
    // `ctx.aisdk.hook("sdk" / "language")` only for `aisdk:`-prefixed packages.
    // Fork hosts and the startup narration escape hatch keep GOOGLE_PACKAGE so
    // turns continue through `http.request` + `SseSynthesizer`.
    const useAisdkPackage =
      languageModelHookAvailable &&
      (acpConfig.acp_tool_display !== "narration" || bridgeServer !== undefined)
    const providerPackage = useAisdkPackage ? ACP_AISDK_PACKAGE : GOOGLE_PACKAGE

    // Register the antigravity-provider provider with static ACP catalog models.
    registrations.push(await ctx.provider.transform((editor) => {
      const providerSettings = {
        apiKey: ACP_API_KEY,
        baseURL: ACP_DUMMY_BASE_URL,
      }
      if (!editor.get(ACP_PROVIDER_ID)) {
        editor.add({
          info: {
            ...Provider.Info.empty(Provider.ID.make(ACP_PROVIDER_ID)),
            name: "Antigravity",
            package: providerPackage,
            settings: providerSettings,
          },
          models: [],
        })
      } else {
        editor.update(ACP_PROVIDER_ID, (target) => {
          if (!target.name || target.name === ACP_PROVIDER_ID) {
            target.name = "Antigravity"
          }
          target.package = providerPackage
          target.settings = providerSettings
        })
      }
      const acpProviderID = Provider.ID.make(ACP_PROVIDER_ID)
      if (!acpPresence.available) {
        if (acpPresence.reason === "not-found") {
          log.info(`ACP models hidden: agy CLI not found at "${acpConfig.agy_path}"`)
        } else if (acpPresence.reason === "outdated") {
          log.info(`ACP models hidden: agy version ${acpPresence.version} is below required minimum ${acpPresence.minimum}; upgrade agy`)
        } else if (acpPresence.reason === "unreadable") {
          log.info(`ACP models hidden: agy version unreadable; cannot serve ACP models`)
        }
        return
      }
      if (noAccountsConfigured) {
        log.info(
          "ACP models hidden: no Antigravity account configured. Open /antigravity -> Accounts -> Add account to sign in.",
        )
        return
      }
      for (const modelInfo of groupAcpModelFamilies(acpModels)) {
        const id = String(Model.ID.make(modelInfo.modelId))
        const representative = acpRepresentativeWireId(modelInfo)
        editor.models.update(ACP_PROVIDER_ID, id, (model) => {
          const defaultModel = structuredClone(Model.Info.default(acpProviderID, Model.ID.make(modelInfo.modelId)))
          const input = defaultModel.capabilities.input.includes("pdf")
            ? defaultModel.capabilities.input
            : [...defaultModel.capabilities.input, "pdf"]
          Object.assign(model, defaultModel, {
            name: modelInfo.name,
            enabled: !acpDisabled,
            package: providerPackage,
            capabilities: {
              ...defaultModel.capabilities,
              input,
            },
            limit: acpModelLimits(representative),
            ...(modelInfo.tiers.length > 0
              ? {
                  variants: modelInfo.tiers.map((tier) => ({
                    id: Model.VariantID.make(tier),
                    settings: acpVariantSettings(tier),
                  })),
                }
              : {}),
          })
        })
      }
    }))

    // ACP model.request hook: forward session id, ACP kind, variant, and agent headers.
    registrations.push(
      await ctx.session.hook(
        "model.request",
        async (event) => {
          event.headers["x-opencode-session-id"] = event.sessionID
          event.headers["x-opencode-acp-kind"] = event.kind
          if (isBridgeMode) {
            const sessionID = event.sessionID
            if (typeof sessionID === "string") {
              observeSession(sessionID)
              if (refresher !== undefined && refresher.baselineSignature() === undefined) {
                refresher.trigger("session-observed")
              }
            }
          }
          const modelRef = (event as { model?: { variant?: string } }).model
          const variant = modelRef?.variant
          if (variant) {
            event.headers["x-opencode-model-variant"] = variant
          }
          const agentHeader = (event as { agent?: string }).agent
          if (agentHeader !== undefined) {
            event.headers["x-opencode-agent"] = agentHeader
          }
        },
        { providerID: ACP_PROVIDER_ID },
      ),
    )

    // ACP context hook: apply the prompt policy and dynamic hybrid overlay.
    registrations.push(
      await ctx.session.hook(
        "context",
        async (event) => {
          try {
            // Stock upstream: capture the live session tool catalog from the
            // context hook (runs before doStream / agy session/new) so the
            // round-trip adapter can expose host tools in Mode A.
            if (roundTripCatalog !== undefined && event.tools !== undefined) {
              roundTripCatalog.recordContextTools(event.sessionID, event.tools)
            }
            let overlay = AGY_OVERLAY_TEXT
            if (bridgeServer !== undefined && effectiveSessionTool !== undefined) {
              const exposed = await refreshExposedTools()
              if (exposed !== undefined) {
                overlay = buildAgyOverlay({
                  bridgeActive: true,
                  subagentBridged: exposed.includes("subagent"),
                  shellBridged: exposed.includes("shell"),
                  exposedToolSummary: exposed,
                })
              }
            }
            applyPromptPolicy(event.system, createPromptPolicy({ overlay }))
          } catch (error) {
            onDiagnostic("warn", "ACP prompt policy failed; using the untrimmed prompt", {
              error: String(error),
            })
          }
        },
        { providerID: ACP_PROVIDER_ID },
      ),
    )

    // ACP http.request hook: short-circuit native Gemini HTTP requests through
    // the active ACP transport router so progressive usageMetadata frames reach
    // OpenCode's native Gemini parser without hitting the network. The local
    // parameter type widens the older @opencode/plugin@^2.1.2 SessionHttpRequest
    // type with `response?: Response` (supported at runtime in OpenCode 2.6.7+).
    registrations.push(
      await ctx.session.hook(
        "http.request",
        async (event: { request: Request; response?: Response }) => {
          event.response = await activeFetch(locationKey)(event.request)
        },
        { providerID: ACP_PROVIDER_ID },
      ),
    )

    // Stock upstream dual-path: AcpLanguageModelV3 via ctx.aisdk.hook("sdk" &
    // "language"), scoped to antigravity-provider. Fork hosts (isForkHost === true)
    // never register this: zero fork regression, http.request + SseSynthesizer stays.
    if (languageModelHookAvailable && aisdkHook !== undefined) {
      turnResolverGeneration = setActiveTurnResolver(
        (sessionID, modelId) => router.resolveTurnStack(sessionID, modelId),
        locationKey,
      )
      const buildAcpLanguageModel = (modelId: string) =>
        createAcpLanguageModelV3({
          modelId,
          resolveTurnStack: (sid, mid) => activeTurnResolver(locationKey)(sid, mid),
          bridgedCalls,
          onToolsObserved: (sid, tools) => roundTripCatalog?.recordModelTools(sid, tools),
          roundTrip: roundTripCoordinator,
          onDiagnostic,
        })
      registrations.push(
        await aisdkHook("sdk", (event) => {
          if (event.package !== ACP_AISDK_PACKAGE_ID) return
          event.sdk = {
            languageModel: (modelId: string) => buildAcpLanguageModel(modelId),
          }
        }, { providerID: ACP_PROVIDER_ID }),
      )
      registrations.push(
        await aisdkHook("language", (event) => {
          const cfg = liveConfig.current()
          // Escape hatch: narration with no active bridge server leaves
          // event.language unset when GOOGLE_PACKAGE is active so the turn
          // falls back to http.request SSE.
          if (!useAisdkPackage && cfg.acp_tool_display === "narration" && bridgeServer === undefined) {
            return
          }
          event.language = buildAcpLanguageModel(String(event.model.modelID ?? event.model.id))
        }, { providerID: ACP_PROVIDER_ID }),
      )
    }

    // ACP model.transform: apply enabled/disabled from presence probe and account state.
    registrations.push(
      await ctx.model.transform((editor) => {
        for (const model of editor.list(ACP_PROVIDER_ID)) {
          const id = String(model.id)
          editor.update(ACP_PROVIDER_ID, id, (target) => {
            target.enabled = !acpDisabled && !noAccountsConfigured
          })
        }
      }),
    )

    // Global #57044 history sanitizer: unscoped (no providerID filter) so it
    // runs on provider switches and auxiliary requests for every provider.
    // Fail-open: a sanitizer error never breaks a session.
    const registerSanitizer = async (
      hookName: "context" | "compaction" | "title" | "generate",
      kind: "primary" | "compaction" | "title" | "generate",
    ): Promise<void> => {
      registrations.push(
        await ctx.session.hook(hookName, async (event: unknown) => {
          try {
            const message = event as { messages?: unknown; model?: { providerID?: unknown } }
            sanitizeProviderExecutedHistory(
              Array.isArray(message.messages) ? (message.messages as unknown as Array<Record<string, unknown>>) : [],
              {
                targetProviderID: String(message.model?.providerID ?? ""),
                acpProviderID: ACP_PROVIDER_ID,
                kind,
              },
            )
          } catch (error) {
            onDiagnostic("warn", `ACP: #57044 history sanitizer failed (${kind}); continuing unsanitized`, {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }),
      )
    }
    await registerSanitizer("context", "primary")
    await registerSanitizer("compaction", "compaction")
    await registerSanitizer("title", "title")
    await registerSanitizer("generate", "generate")

    const cleanup = async () => {
      if (disposed) return
      disposed = true
      // Unregister only when this generation is still the newest one; after a
      // reload the newer setup owns the registration and this cleanup must not
      // drop it.
      clearActiveRouter(routerGeneration, locationKey)
      if (turnResolverGeneration !== undefined) {
        clearActiveTurnResolver(turnResolverGeneration, locationKey)
      }
      liveConfigUnsubscribe()
      // Dispose the round-trip coordinator (aborts all active bridges and
      // rejects pending calls) before closing the loopback bridge server.
      roundTripCoordinator?.dispose()
      lifetime.abort(new Error("Antigravity plugin disposed"))
      subagentSessions.dispose?.()
      refresher?.dispose()
      await bridgeServer?.close()
      for (const reg of registrations) {
        await reg.dispose?.().catch((error: unknown) => {
          onDiagnostic("debug", "ACP: failed to dispose plugin registration", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
      await router.dispose?.()
      await dashboardRpc.dispose()
    }

    // Session disposal: forget agy-side state, finalize shadow subagents, and
    // cancel pending forms when an OpenCode session is deleted or archived.
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: lifetime.signal })) {
        // Task 8: host-emitted MCP surface changes trigger a debounced catalog
        // refresh check (bridge mode only). Older hosts may never emit these;
        // read the shape structurally.
        const eventType = (event as { type?: unknown }).type
        if (eventType === "mcp.resources.changed" || eventType === "mcp.prompts.changed") {
          if (isBridgeMode) {
            refresher?.trigger(eventType)
          }
          continue
        }
        if (event.type !== "session.deleted" && event.type !== "session.archived") continue
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string") continue
        if (observedSessionIDs.has(sessionID)) {
          observedSessionIDs.delete(sessionID)
          if (lastObservedSessionID === sessionID) {
            lastObservedSessionID =
              observedSessionIDs.size > 0 ? [...observedSessionIDs][0]! : undefined
          }
        }
        subagentSessions.onParentTurnEnd?.({ openCodeSessionID: sessionID, outcome: "cancelled" })
        bridgeServer?.revokeSessionToken(sessionID)
        roundTripCoordinator?.abortSession(sessionID, "Session closed")
        roundTripCatalog?.clearSession(sessionID)
        await activeManager.clearSession(sessionID)
        await acpFormGateway.cancelAll(sessionID).catch((error) => {
          onDiagnostic("warn", "ACP: failed to cancel pending forms", {
            openCodeSessionID: sessionID,
            error: String(error),
          })
        })
      }
    })().catch(() => undefined)

    // Credential seam: describe the active account once per process, surfacing
    // only its label in a debug diagnostic; no credential value is logged.
    const acpCredentialSource: CredentialSource = {
      describe: async () => {
        return {
          accountId: undefined,
          label: undefined,
        }
      },
    }
    if (!acpCredentialDescribed) {
      acpCredentialDescribed = true
      void acpCredentialSource
        .describe()
        .then((described) => {
          onDiagnostic("debug", "ACP credential source: active account", {
            label: described.label,
          })
        })
        .catch(() => undefined)
    }

    return cleanup
  },
})
