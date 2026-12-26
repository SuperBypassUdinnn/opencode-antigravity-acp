import { homedir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { Model, Plugin, Provider } from "@opencode/plugin"

import { createOpencodeFormGateway } from "./plugin/acp/host/opencode-form-gateway"
import { createOpencodeToolPartGateway, detectToolPartAPI } from "./plugin/acp/host/opencode-tool-part-gateway"
import { selectToolDisplay } from "./plugin/acp/tool-display"
import { createOpencodeMcpCatalog } from "./plugin/acp/host/opencode-mcp-catalog"
import { createOpencodePermissionGateway } from "./plugin/acp/host/opencode-permission-gateway"
import { applyPromptPolicy } from "./plugin/acp/host/opencode-prompt-policy"
import type { AcpToolNarrationMode } from "./plugin/acp/dialect"
import { createOpencodeSessionIdentity } from "./plugin/acp/host/opencode-session-identity"
import type { AcpFormField } from "./plugin/acp/elicitation"
import { createOpencodeSessionStore } from "./plugin/acp/host/opencode-session-store"
import { childRegistry } from "./plugin/acp/child-registry"
import { ACP_STATIC_CATALOG, mergeCatalog } from "./plugin/acp/catalog"
import { acpModelLimits } from "./plugin/acp/model-limits"
import { acpRepresentativeWireId, acpVariantSettings, groupAcpModelFamilies } from "./plugin/acp/model-families"
import { probeAgentPresence } from "./plugin/acp/agent-presence"
import type { CredentialSource, ToolPartGateway } from "./plugin/acp/ports"
import { AGY_OVERLAY_TEXT } from "./plugin/acp/agy-overlay"
import { createPromptPolicy } from "./plugin/acp/prompt-policy"
import { configureFileSink, createLogger } from "./plugin/logger"
import { loadConfigState } from "./plugin/config/index"
import { writeUserConfig } from "./plugin/config/writer"
import { resolvePluginPaths } from "./plugin/paths"
import { runStartup } from "./plugin/startup"
import { collectDoctorReport, type DoctorReport } from "./plugin/doctor"
import { ProfileRequestRouter } from "./plugin/profiles/router"
import { ProfileRuntimeManager } from "./plugin/profiles/runtime-manager"
import { ProfileService, type ProfileInfo } from "./plugin/profiles/service"
import { createSessionProfileStore } from "./plugin/profiles/store"
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./plugin/profiles/dotfiles"
import { createProfileHealthStore, ProfileHealthService } from "./plugin/profiles/health"
import { runCommand } from "./plugin/profiles/command-runner"
import { QuotaService } from "./plugin/profiles/quota"
import { createAgyAuthService } from "./plugin/profiles/auth"
import { SettingsService } from "./plugin/settings-service"
import { registerDashboardRpc } from "./plugin/dashboard-rpc"

import { deriveCompactionPlan, AGY_DEFAULT_COMPACTION_TOKENS } from "./plugin/compaction/alignment"
import { acpBaseModelWindow, ACP_FALLBACK_WINDOW } from "./plugin/acp/model-windows"

const ACP_PROVIDER_ID = "antigravity-acp"
const ACP_API_KEY = "antigravity-acp-oauth"
const ACP_DUMMY_BASE_URL = "https://antigravity-acp.invalid/v1beta"
const ACP_MODEL_CATALOG_KEY = "acp-model-catalog"

const SDK_PACKAGE = typeof import.meta.resolve === "function"
  ? import.meta.resolve("@ai-sdk/google")
  : pathToFileURL(createRequire(import.meta.url).resolve("@ai-sdk/google")).href
const GOOGLE_PACKAGE = `aisdk:${SDK_PACKAGE}`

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

const DISPOSED_MESSAGE = "Antigravity plugin has been disposed"

function transportClientFetch(): Fetch {
  return async (_input, _init) => {
    throw new Error(DISPOSED_MESSAGE)
  }
}

/** OpenCode V2 plugin: ACP-only entrypoint. Registers only the antigravity-acp
 * provider with ACP model hooks, context hook, SDK hook, tool-part detection,
 * and disposal. No native Google inference path, no ctx.integration, no
 * ctx.tool.transform, no google model transforms, and no google SDK hook. */
export const AntigravityV2Plugin = Plugin.define({
  id: "opencode-antigravity-acp",
  async setup(ctx) {
    const log = createLogger("v2")
    const loaded = loadConfigState(ctx.location.directory)
    const acpConfig = loaded.config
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
    const paths = resolvePluginPaths(process.env)
    // Always-on diagnostics sink: warn and error entries survive even when
    // console and TUI logging are disabled (incident diagnosability).
    configureFileSink(join(paths.stateDir, "logs"))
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
    // Persistent per-profile health: notice benches are stored here and are
    // checked by the router before a profile stack is spawned or dispatched to.
    const healthStore = createProfileHealthStore(ctx.storage)
    const toolPartAPI = detectToolPartAPI(ctx.session)
    const toolPartGateway = toolPartAPI
      ? createOpencodeToolPartGateway({ toolPart: toolPartAPI, onDiagnostic })
      : undefined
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
    const acpMcpTransform = {
      list(): readonly [string, unknown][] {
        let entries: readonly [string, unknown][] = []
        ctx.mcp.transform((editor) => {
          entries = editor.list()
        })
        return entries
      },
    }
    const acpMcp = createOpencodeMcpCatalog({
      transform: acpMcpTransform,
      list: () => ctx.mcp.list(),
      include: acpConfig.acp_mcp_include,
      exclude: acpConfig.acp_mcp_exclude,
      onDiagnostic,
    })
    const acpPromptPolicy = createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })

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
    const sessionForm = (ctx.session as unknown as { form?: unknown } | undefined)?.form
    const formAPI: AcpFormAPI | undefined =
      sessionForm !== null && typeof sessionForm === "object"
        ? (sessionForm as AcpFormAPI)
        : undefined
    // The host exposes the server-side form bridge (`ctx.session.form`). This
    // capability flag only says the form API exists; it does not identify the
    // client. A headless `opencode run` client receives `form.created` and
    // auto-cancels the form with a non-interactive cancellation message, which
    // the form gateway translates into an elicitation error so agy falls back
    // to its numbered text question.
    const formsAvailable = formAPI !== undefined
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

    const acpTransportConfig = {
      agyPath: acpConfig.agy_path,
      minVersion: acpConfig.acp_min_version,
      sandbox: acpConfig.acp_sandbox,
      autoApprove: acpConfig.acp_auto_approve,
      idleMs: acpConfig.acp_idle_ms,
      permissionFallback: acpConfig.acp_permission_fallback,
      mcpScope: acpConfig.acp_mcp_scope,
      geminiDir: acpConfig.acp_gemini_dir,
      disableTelemetry: true,
      maxConcurrentChildren: acpConfig.acp_max_concurrent_children,
      acp_thought_level: acpConfig.acp_thought_level,
      toolNarration: narrationMode,
      auxRequests: acpConfig.acp_aux_requests,
      acpDeidIntegration: acpConfig.acp_deid_integration,
      acpDeidMode: acpConfig.acp_deid_mode,
      ...(toolParts ? { toolParts } : {}),
      formsAvailable,
      onDiagnostic,
    }
    const manager = new ProfileRuntimeManager({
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
      buildProfileEnvironment,
      baseEnv: process.env,
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
      autoCompactOverride: acpConfig.acp_auto_compact_override,
      healthStore,
    })
    const profileService = new ProfileService({
      paths,
      realHome: process.env.HOME ?? homedir(),
      loadState: loadConfigState,
      writeUserConfig,
      sessionBindings,
      activity: {
        hasLiveRuntime: (profileID: string) => manager.hasLiveRuntime(profileID),
        hasLiveTurn: (profileID: string) => manager.hasLiveTurn(profileID),
      },
      onDiagnostic: (message: string) => log.debug(message),
    })
    const healthService = new ProfileHealthService({
      store: healthStore,
      manager,
      sessionBindings,
      storage: ctx.storage,
    })
    const router = new ProfileRequestRouter({
      manager,
      profileService,
      sessionBindings,
      healthService,
      replaySupported: true,
    })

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
    const quotaService = new QuotaService({ getProfile, run: runCommand, agyPath: acpConfig.agy_path })
    const authService = createAgyAuthService({ getProfile, run: runCommand, agyPath: acpConfig.agy_path })
    const settingsService = new SettingsService({
      directory: ctx.location.directory,
      configDirectory: paths.configDir,
      env: process.env,
    })
    const emptyDoctorReport = (): DoctorReport => ({
      agy: { path: acpConfig.agy_path, reachable: false },
      acp: { available: false, capabilities: [] },
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: { integration: Boolean(acpConfig.acp_deid_integration), mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [] },
      migrationBackups: [],
      legacyArtifacts: [],
      compaction: { configured: acpConfig.acp_auto_compact_override, bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: acpConfig.acp_tool_narration },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    })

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
        probeAgy,
        legacyAccountsStatus: legacyAccounts,
      })
    }
    const dashboardRpc = await registerDashboardRpc(ctx, {
      profiles: profileService,
      router,
      health: healthService,
      quota: quotaService,
      auth: authService,
      settings: settingsService,
      doctor: async () => {
        try {
          return await collectFreshDoctorReport()
        } catch {
          return getDoctorReport() ?? emptyDoctorReport()
        }
      },
    })

    const registrations: Registration[] = []
    let disposed = false

    // Register the antigravity-acp provider with static ACP catalog models.
    registrations.push(await ctx.provider.transform((editor) => {
      if (!editor.get(ACP_PROVIDER_ID)) {
        editor.add({
          info: { ...Provider.Info.empty(Provider.ID.make(ACP_PROVIDER_ID)), name: "Antigravity ACP", package: GOOGLE_PACKAGE },
          models: [],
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
      for (const modelInfo of groupAcpModelFamilies(acpModels)) {
        const id = String(Model.ID.make(modelInfo.modelId))
        const representative = acpRepresentativeWireId(modelInfo)
        // Derive the compaction plan for this model from the base window and
        // the validated override; the advertised context is the plan window.
        const baseWindow = acpBaseModelWindow(representative) ?? ACP_FALLBACK_WINDOW
        const plan = deriveCompactionPlan({
          modelWindow: baseWindow.context,
          overrideText: acpConfig.acp_auto_compact_override,
          agyDefaultTokens: AGY_DEFAULT_COMPACTION_TOKENS,
        })
        editor.models.update(ACP_PROVIDER_ID, id, (model) => {
          Object.assign(model, structuredClone(Model.Info.default(acpProviderID, Model.ID.make(modelInfo.modelId))), {
            name: modelInfo.name,
            enabled: !acpDisabled,
            package: GOOGLE_PACKAGE,
            limit: acpModelLimits(representative, plan),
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

    // ACP context hook: apply the prompt policy to the system prompt.
    registrations.push(
      await ctx.session.hook(
        "context",
        async (event) => {
          try {
            applyPromptPolicy(event.system, acpPromptPolicy)
          } catch (error) {
            onDiagnostic("warn", "ACP prompt policy failed; using the untrimmed prompt", {
              error: String(error),
            })
          }
        },
        { providerID: ACP_PROVIDER_ID },
      ),
    )

    // ACP SDK hook: route SDK requests through the ACP transport fetch.
    registrations.push(
      await ctx.aisdk.hook("sdk", async (event) => {
        event.sdk = createGoogleGenerativeAI({
          ...event.options,
          fetch: (input, init) => router.fetch(input, init),
          apiKey: ACP_API_KEY,
          baseURL: event.options.baseURL ?? ACP_DUMMY_BASE_URL,
        })
      }, { providerID: ACP_PROVIDER_ID }),
    )

    // ACP model.transform: apply enabled/disabled from presence probe only.
    registrations.push(
      await ctx.model.transform((editor) => {
        for (const model of editor.list(ACP_PROVIDER_ID)) {
          const id = String(model.id)
          editor.update(ACP_PROVIDER_ID, id, (target) => {
            target.enabled = !acpDisabled
          })
        }
      }),
    )

    const cleanup = async () => {
      if (disposed) return
      disposed = true
      lifetime.abort(new Error("Antigravity plugin disposed"))
      await router.dispose?.()
      await dashboardRpc.dispose()
    }

    // Session disposal: forget agy-side state and cancel pending forms when an
    // OpenCode session is deleted or archived.
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: lifetime.signal })) {
        if (event.type !== "session.deleted" && event.type !== "session.archived") continue
        const sessionID = event.data?.sessionID
        if (typeof sessionID !== "string") continue
        await manager.clearSession(sessionID)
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
