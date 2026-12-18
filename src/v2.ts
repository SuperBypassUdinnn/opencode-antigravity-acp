import { AsyncLocalStorage } from "node:async_hooks"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin"

import { authorizeAntigravity, exchangeAntigravity } from "./antigravity/oauth.ts"
import { AcpTransport } from "./plugin/acp/transport.ts"
import { AcpRuntime } from "./plugin/acp/runtime.ts"
import { createOpencodeFormGateway } from "./plugin/acp/host/opencode-form-gateway.ts"
import { createOpencodeToolPartGateway, detectToolPartAPI } from "./plugin/acp/host/opencode-tool-part-gateway"
import { createOpencodeMcpCatalog } from "./plugin/acp/host/opencode-mcp-catalog.ts"
import { createOpencodePermissionGateway } from "./plugin/acp/host/opencode-permission-gateway.ts"
import { applyPromptPolicy } from "./plugin/acp/host/opencode-prompt-policy.ts"
import { createOpencodeSessionIdentity } from "./plugin/acp/host/opencode-session-identity.ts"
import type { AcpFormField } from "./plugin/acp/elicitation.ts"
import { createOpencodeSessionStore } from "./plugin/acp/host/opencode-session-store.ts"
import { childRegistry } from "./plugin/acp/child-registry.ts"
import { ACP_STATIC_CATALOG, mergeCatalog } from "./plugin/acp/catalog.ts"
import { acpModelLimits } from "./plugin/acp/model-limits"
import { acpRepresentativeWireId, acpVariantSettings, groupAcpModelFamilies } from "./plugin/acp/model-families.ts"
import { probeAgentPresence } from "./plugin/acp/agent-presence.ts"
import type { CredentialSource } from "./plugin/acp/ports.ts"
import { AGY_OVERLAY_TEXT } from "./plugin/acp/agy-overlay.ts"
import { createPromptPolicy } from "./plugin/acp/prompt-policy.ts"
import { ANTIGRAVITY_REDIRECT_URI } from "./constants.ts"
import { createAntigravityPlugin } from "./plugin.ts"
import { accessTokenExpired, formatRefreshParts, parseRefreshParts } from "./plugin/auth.ts"
import { loadConfig } from "./plugin/config/index.ts"
import { OPENCODE_V2_MODEL_DEFINITIONS, buildAccountModelDefinitions, modelKeyMap, ModelCatalogCacheSchema, isPreDiscoveryGatedModel } from "./plugin/config/models-v2.ts"
import { accountID, accountPoolIdentity, accountCredentialsIdentity, loadManagedAccounts, registerAccountManagement } from "./plugin/account-management.ts"
import { checkAccountsQuota, type AvailableModel } from "./plugin/quota.ts"
import { createLogger } from "./plugin/logger.ts"
import { DISCOVERY_MIN_INTERVAL_MS, discoveryGate } from "./plugin/discovery-gate.ts"
import { ensureProjectContext } from "./plugin/project.ts"
import { stripDisallowedControlHeaders } from "./plugin/request.ts"
import { executeSearch, type SearchArgs } from "./plugin/search.ts"
import { startOAuthListener, type OAuthListener } from "./plugin/server.ts"
import { loadAccounts, matchesAccountToken, saveAccountCredentials, updateAccountCredentials, updateAccounts, type AccountMetadataV3 } from "./plugin/storage.ts"
import { AntigravityTokenRefreshError, refreshAccessToken } from "./plugin/token.ts"
import { resolveModelWithTier } from "./plugin/transform/model-resolver.ts"
import { refreshAntigravityVersion } from "./plugin/version.ts"
import type { AuthDetails, LoaderResult, OAuthAuthDetails, PluginClient } from "./plugin/types.ts"

const PROVIDER_ID = "google"
const METHOD_ID = "antigravity"
// Core rewrites the standard Google SDK package to its native transport after
// every provider/model update. Its local module URL avoids that conversion and
// lets Core's earlier generic SDK loader use our installed dependency directly.
const SDK_PACKAGE = typeof import.meta.resolve === "function"
  ? import.meta.resolve("@ai-sdk/google")
  : pathToFileURL(createRequire(import.meta.url).resolve("@ai-sdk/google")).href
const GOOGLE_PACKAGE = `aisdk:${SDK_PACKAGE}`
const API_KEY_SENTINEL = "antigravity-oauth"
const ownsModel = (id: string) => id.startsWith("antigravity-")
type Registration = { dispose(): Promise<void> }
type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
// The branded session id expected by ctx.permission.assert, derived from the
// host type so no transitive schema package is imported directly.
type AcpAssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]

// True once the ACP credential source has been describe()d this process, so
// repeated setup invocations (e.g. hot reloads) only surface the diagnostic once.
let acpCredentialDescribed = false

const ACP_PROVIDER_ID = "antigravity-acp"
const ACP_API_KEY = "antigravity-acp-oauth"
const ACP_DUMMY_BASE_URL = "https://antigravity-acp.invalid/v1beta"
const ACP_MODEL_CATALOG_KEY = "acp-model-catalog"
const ownsAcpModel = (id: string) => id.startsWith("gemini-4-") || id.startsWith("gemini-pro-orchestrator") || id.startsWith("claude-opus-5-5") || id.startsWith("claude-sonnet-5-5")
const AcpModelInfoSchema = z.object({ modelId: z.string(), name: z.string() })
const AcpCatalogCacheSchema = z.object({ version: z.number(), updatedAt: z.number(), models: z.array(AcpModelInfoSchema) })

function mergeBody(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const result = { ...base }
  for (const [key, value] of Object.entries(overlay)) {
    const previous = result[key]
    if (value === undefined) continue
    result[key] = value && typeof value === "object" && !Array.isArray(value)
      && previous && typeof previous === "object" && !Array.isArray(previous)
      ? mergeBody(previous as Record<string, unknown>, value as Record<string, unknown>)
      : value
  }
  return result
}

// V2 owns credentials, notifications and session repair. The legacy transport
// only needs these methods to be awaitable; it never writes V2 session files.
function transportClient(): PluginClient {
  const unusedSession = async () => {
    throw new Error("Legacy session recovery is unavailable in OpenCode V2")
  }
  return {
    app: { log: async () => undefined },
    auth: { set: async () => undefined },
    tui: { showToast: async () => undefined },
    session: { prompt: unusedSession, abort: unusedSession, messages: unusedSession },
  }
}

function oauthCredential(auth: OAuthAuthDetails, metadata?: Credential.OAuth["metadata"]): Credential.OAuth {
  return {
    type: "oauth",
    methodID: Integration.MethodID.make(METHOD_ID),
    refresh: auth.refresh,
    access: auth.access ?? "",
    expires: auth.expires ?? 0,
    ...(metadata ? { metadata } : {}),
  }
}

/** Recognizes Antigravity grants and V1 OAuth imports bound to this account pool. */
function isAntigravityCredential(value: Credential.Value | undefined, accounts: readonly AccountMetadataV3[] = [], boundID?: unknown): value is Credential.OAuth {
  if (value?.type !== "oauth" || !value.refresh) return false
  if (value.methodID === METHOD_ID) return true
  // V1 migration imports generic OAuth credentials; the pool establishes ownership.
  return value.methodID === "oauth" && (typeof boundID === "string"
    || accounts.some(account => matchesAccountToken(account, parseRefreshParts(value.refresh).refreshToken)))
}

/** Identifies a catalog by the models it publishes; only a changed set needs a reload. */
function catalogSignature(definitions: Record<string, unknown>): string {
  return Object.keys(definitions).sort().join("\n")
}

const DISPOSED_MESSAGE = "Antigravity plugin has been disposed"
/**
 * A host reload disposes this setup and installs a new one, but a session keeps
 * the SDK object the previous setup built, so its `fetch` closure outlives the
 * disposal. Each setup publishes its request path here so a disposed setup can
 * hand a late request to the newest one instead of failing the turn.
 *
 * The registry lives on `globalThis` because a reload re-imports the module:
 * module scope would give the old closure a different map than the new setup.
 */
type ActiveDispatch = (input: RequestInfo | URL, init: RequestInit | undefined, fallback: unknown, hops: number) => Promise<Response>
const ACTIVE_DISPATCH = Symbol.for("opencode-antigravity-auth.v2.dispatch")
const RELOAD_HANDOVER_MS = 750
const RELOAD_HANDOVER_POLL_MS = 25
function activeDispatches(): Map<string, ActiveDispatch> {
  const holder = globalThis as typeof globalThis & { [ACTIVE_DISPATCH]?: Map<string, ActiveDispatch> }
  return holder[ACTIVE_DISPATCH] ??= new Map<string, ActiveDispatch>()
}
/**
 * Waits briefly for the replacement setup: the host disposes every plugin and
 * then loads them again, so a request can arrive inside that window.
 */
async function dispatchThroughActive(directory: string, input: RequestInfo | URL, init: RequestInit | undefined, fallback: unknown, hops = 0): Promise<Response> {
  if (hops > 4) throw new Error(DISPOSED_MESSAGE)
  const deadline = hops === 0 ? Date.now() + RELOAD_HANDOVER_MS : 0
  while (true) {
    const active = activeDispatches().get(directory)
    if (active) return active(input, init, fallback, hops + 1)
    if (Date.now() >= deadline) throw new Error(DISPOSED_MESSAGE)
    await new Promise(resolve => setTimeout(resolve, RELOAD_HANDOVER_POLL_MS))
  }
}

/** OpenCode 2.1's source transforms and AI SDK 3 transport adapter. */
export const AntigravityV2Plugin = Plugin.define({
  id: "opencode-antigravity-auth",
  async setup(ctx) {
    const client = transportClient()
    const outbound = new AsyncLocalStorage<Fetch>()
    let modelAccounts: Record<string, string[]> = {}
    let accountCatalogLoaded = false
    const transport = await createAntigravityPlugin(PROVIDER_ID)({
      client,
      directory: ctx.location.directory,
      runtimeVersion: 2,
      canUseAccount: (account, model) => {
        const key = `antigravity-${resolveModelWithTier(model).actualModel}`
        const eligible = modelAccounts[key]
        // Before discovery the account pool is unknown, so common fallback
        // models may use any account while pro-tier models wait for the
        // catalog, so a free account never receives them.
        return accountCatalogLoaded
          ? !!eligible?.includes(accountID(account))
          : !isPreDiscoveryGatedModel(key)
      },
      fetch: (input, init) => {
        const send = outbound.getStore() ?? globalThis.fetch
        // Core's wrapper applies model.body to string init.body. It has already
        // been applied to the Google request before interception, so a Request
        // prevents applying that overlay again to the Antigravity envelope.
        const request = new Request(input, init)
        request.headers.delete("x-goog-api-key")
        if (request.url.includes("generativelanguage.googleapis.com")) {
          stripDisallowedControlHeaders(request.headers)
        }
        return send(request, { signal: init?.signal })
      },
    })
    const registrations: Registration[] = []
    const saved = await loadManagedAccounts()
    let hasSavedAccounts = saved?.accounts.some((account) => account.enabled !== false && !!account.refreshToken)
    const log = createLogger("v2")
    const onDiagnostic = (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) =>
      level === "warn" ? log.warn(message, fields) : log.debug(message, fields)
    const acpConfig = loadConfig(ctx.location.directory)
    // Cap live agy acp children process-global across all host locations.
    childRegistry.setLimit(acpConfig.acp_max_concurrent_children)
    const acpPresence = await probeAgentPresence({
      command: acpConfig.agy_path,
      minVersion: acpConfig.acp_min_version,
    })
    const acpCachedResult = AcpCatalogCacheSchema.safeParse(await ctx.storage.get(ACP_MODEL_CATALOG_KEY))
    // The ACP catalog refresh spawns an agy child process (which in turn loads
    // every MCP server in the user's Antigravity configuration), so it must not
    // run at plugin boot: every booted location would spawn one. It is
    // deferred to the first ACP model request, at most once per process, and
    // never blocks or fails the model request itself.
    let acpCatalogRefreshRequested = false
    const acpCached = acpCachedResult.success ? acpCachedResult.data?.models : undefined
    const acpModels = mergeCatalog(acpCached, undefined)
    const cachedResult = ModelCatalogCacheSchema.safeParse(await ctx.storage.get("model-catalog"))
    const cached = cachedResult.success ? cachedResult.data : undefined
    const validCache = cached?.identity === accountPoolIdentity(saved?.accounts ?? []) && cached.models
    let modelDefinitions = validCache ? buildAccountModelDefinitions(validCache) : OPENCODE_V2_MODEL_DEFINITIONS
    accountCatalogLoaded = !!validCache
    if (validCache) modelAccounts = cached.accounts
    let discoveryGeneration = 0
    let catalogSnapshot: Parameters<typeof ctx.storage.set>[1] | undefined
    const catalogWrites = new Set<Promise<void>>()
    const discoveries = new Set<Promise<number>>()
    const writeCatalog = async () => {
      let pending = catalogSnapshot
      while (pending !== undefined) {
        await ctx.storage.set("model-catalog", pending)
        if (pending === catalogSnapshot) return
        pending = catalogSnapshot
      }
    }
    const discoverModels = async () => {
      const discovery = ++discoveryGeneration
      await resolveAuth()
      const stored = await loadManagedAccounts()
      const accounts = stored?.accounts.filter(account =>
        account.enabled !== false &&
        account.verificationRequired !== true &&
        account.tosBlockedAt === undefined &&
        account.parkedAt === undefined &&
        account.licenseBlockedUntil === undefined,
      ) ?? []
      hasSavedAccounts = accounts.length > 0
      if (!accounts.length) throw new Error("No enabled Google accounts. Add or enable an account first.")
      // Sweep pacing: the shared cache (TTL = quota_refresh_interval_minutes)
      // collapses the N-locations-x-pool-size burst into one network pass, and
      // the inter-account jitter de-correlates the remaining calls.
      const config = loadConfig(ctx.location.directory)
      const results = await checkAccountsQuota(accounts, client, PROVIDER_ID, {
        onAccountUpdated: saveAccountCredentials,
        signal: lifetime.signal,
        maxAgeMs: config.quota_refresh_interval_minutes * 60_000,
        jitterMs: config.quota_sweep_jitter_ms,
      })
      const successful = results.filter(result => result.quota?.models && Object.keys(result.quota.models).length)
      const models: Record<string, AvailableModel> = {}
      const accountCatalogs: Array<{ account: string; models: Record<string, AvailableModel> }> = []
      const eligibleAccounts: Record<string, string[]> = {}
      if (discovery === discoveryGeneration) {
        // Discovery only refreshes the catalog: swap the loader WITHOUT
        // aborting. In-flight requests keep their signal and finish naturally,
        // and getLoader retires the old manager right before it builds the
        // next one, so the retirement happens after those requests complete.
        invalidateLoader(false)
      }
      const latest = await updateAccounts(latest => {
        for (const result of results) {
          const original = accounts[result.index]
          if (!original) continue
          const account = latest.accounts.find(item => accountID(item) === accountID(original))
          if (!account) continue
          if (result.updatedAccount && account.refreshToken === original.refreshToken) {
            updateAccountCredentials(account, result.updatedAccount)
          }
          if (account.enabled === false) continue
          if (!result.quota?.models) continue
          accountCatalogs.push({ account: accountID(account), models: result.quota.models })
          for (const [id, model] of Object.entries(result.quota?.models ?? {})) {
            const usable = (value: AvailableModel) => !value.disabled && value.selectable !== false
            if (!models[id] || !usable(models[id]) || usable(model)) models[id] = model
          }
        }
      })
      // Credentials remain valuable after a concurrent pool change, but only
      // the newest complete discovery for this pool may replace the catalog.
      if (disposed || discovery !== discoveryGeneration || accountPoolIdentity(latest?.accounts ?? []) !== accountPoolIdentity(accounts)) return Object.keys(modelDefinitions).length
      if (!successful.length) throw new Error(results.find(result => result.error)?.error ?? "Google did not return a model catalog. Check account access and try again.")
      // Several per-tier catalog IDs can publish as one model, so eligibility is
      // recorded per published ID against the merged catalog.
      const keyMap = modelKeyMap(models)
      for (const catalog of accountCatalogs) {
        for (const id of Object.keys(catalog.models)) {
          const key = keyMap.get(id)
          if (key) {
            const list = (eligibleAccounts[key] ??= [])
            if (!list.includes(catalog.account)) {
              list.push(catalog.account)
            }
          }
        }
      }
      const previousSignature = catalogSignature(modelDefinitions)
      modelDefinitions = buildAccountModelDefinitions(models)
      modelAccounts = eligibleAccounts
      accountCatalogLoaded = true
      catalogSnapshot = JSON.parse(JSON.stringify({ version: 4, identity: accountPoolIdentity(latest?.accounts ?? []), updatedAt: Date.now(), models, accounts: eligibleAccounts }))
      const writing = writeCatalog()
      catalogWrites.add(writing)
      try { await writing } finally { catalogWrites.delete(writing) }
      // A reload re-enters setup. Skip it when the published model set is
      // unchanged, so a quota-only refresh cannot trigger that cycle.
      if (catalogSignature(modelDefinitions) !== previousSignature) await ctx.provider.reload()
      return Object.keys(modelDefinitions).length
    }
    let discoveryTail: Promise<unknown> = Promise.resolve()
    /** The last sweep started recently enough to make another one redundant. */
    const discoveryRecentlyStarted = async (): Promise<boolean> => {
      const startedAt = await ctx.storage.get("discovery-started-at")
      return typeof startedAt === "number" && Date.now() - startedAt < DISCOVERY_MIN_INTERVAL_MS
    }
    /**
     * Runs discovery sweeps one at a time, in request order.
     *
     * A sweep refreshes every saved account's credential, and each write reloads
     * providers, which runs this setup again. Overlapping sweeps kept re-entering
     * setup and never settled, so every caller queues here instead of starting a
     * rival sweep. An automatic call is skipped when the last sweep started
     * recently, which keeps a burst of reloads from chaining into more sweeps.
     *
     * A caller in a newer setup shares the running sweep instead of queueing a
     * second one behind it: the running sweep refreshes the same accounts and its
     * own reload publishes the catalog, so another sweep would only add work.
     */
    const refreshModels = (options: { force?: boolean } = {}): Promise<number> => {
      const run = async (): Promise<number> => {
        if (disposed) throw new Error(DISPOSED_MESSAGE)
        if (!options.force && await discoveryRecentlyStarted()) return Object.keys(modelDefinitions).length
        const lease = discoveryGate.tryStart()
        if (!lease) {
          log.debug("Model discovery is already running in another setup")
          return Object.keys(modelDefinitions).length
        }
        try {
          await ctx.storage.set("discovery-started-at", Date.now())
          return await discoverModels()
        } finally {
          discoveryGate.finish(lease)
        }
      }
      const discovering = discoveryTail.then(run, run)
      discoveryTail = discovering.then(() => undefined, () => undefined)
      discoveries.add(discovering)
      const release = () => discoveries.delete(discovering)
      void discovering.then(release, release)
      return discovering
    }
    const listeners = new Set<OAuthListener>()
    const lifetime = new AbortController()
    let requestLifetime = new AbortController()
    let disposed = false
    const credentialOperations = new Set<Promise<unknown>>()
    const runCredentialOperation = <T>(operation: () => Promise<T>): Promise<T> => {
      if (disposed) return Promise.reject(new Error(DISPOSED_MESSAGE))
      const running = operation()
      credentialOperations.add(running)
      void running.then(() => credentialOperations.delete(running), () => credentialOperations.delete(running))
      return running
    }
    let loader: LoaderResult | undefined
    let loaderIdentity: string | undefined
    let generation = 0
    let observedIdentity: string | undefined
    let loading: Promise<LoaderResult | undefined> | undefined
    let usesAntigravityOAuth = false
    let modelReloadPending = false
    let connectionEvents: Promise<void> | undefined
    let modelAccessRefresh = Promise.resolve()
    // The form bridge is host-side: `ctx.session.form` (create/get/cancel)
    // and the form event stream from `ctx.event.subscribe`. The
    // @opencode/plugin types pinned here do not declare `ctx.session.form`
    // yet, so it is feature-detected at runtime: when the host lacks it,
    // elicitation answers an error and agy falls back to the numbered text
    // question. Credentials, tokens, and prompt bodies are never logged.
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
    const sessionForm = (ctx.session as unknown as { form?: unknown } | undefined)?.form
    const formAPI: AcpFormAPI | undefined =
      sessionForm !== null && typeof sessionForm === "object"
        ? (sessionForm as AcpFormAPI)
        : undefined
    const formGateway = createOpencodeFormGateway({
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
        data?: { formID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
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
    // The tool-part bridge is host-side like the form bridge: agy tool calls
    // become display-only tool parts through `ctx.session.toolPart` on
    // OpenCode cores that expose it. Older cores have no such API; the
    // feature detection returns undefined and tool calls keep narrating as
    // text (F-004 contract). Parts are display-only: they never reach the
    // model's context, so no prompt-content rule is involved.
    const toolPartAPI = detectToolPartAPI(ctx.session)
    const toolPartGateway = toolPartAPI
      ? createOpencodeToolPartGateway({ toolPart: toolPartAPI, onDiagnostic })
      : undefined
    const acpIdentity = createOpencodeSessionIdentity()
    const acpStore = createOpencodeSessionStore(ctx.storage)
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
        // `ctx.mcp.transform` invokes the callback synchronously with the MCP
        // editor, whose `list()` returns the enabled server entries.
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
      toolNarration: acpConfig.acp_tool_narration,
      ...(toolPartGateway ? { toolParts: toolPartGateway } : {}),
      onDiagnostic,
    }
    const acpRuntime = new AcpRuntime({
      config: acpTransportConfig,
      cwd: ctx.location.directory,
      identity: acpIdentity,
      store: acpStore,
      permission: acpPermission,
      mcp: acpMcp,
      forms: formGateway,
      onDiagnostic,
    })
    const acpTransport = new AcpTransport({
      runtime: acpRuntime,
      config: acpTransportConfig,
      cwd: ctx.location.directory,
    })

    type ResolvedAuth = { auth: OAuthAuthDetails; identity: string; select: boolean; accountID?: string }
    const observeAuth = (resolved: ResolvedAuth | undefined) => {
      if (observedIdentity !== resolved?.identity) {
        observedIdentity = resolved?.identity
        generation += 1
        loader = undefined
        loaderIdentity = undefined
      }
      return resolved
    }
    const resolveAuth = async (): Promise<ResolvedAuth | undefined> => {
      const connection = await ctx.integration.connection.active(PROVIDER_ID)
      let poolSelection = await ctx.storage.get("pool-selection")
      const connectionID = connection?.type === "credential" ? connection.id : "pool"
      if (poolSelection && poolSelection !== connectionID) {
        await ctx.storage.remove("pool-selection")
        poolSelection = undefined
      }
      if (connection) {
        const value = await ctx.integration.connection.resolve(connection)
        const stored = await loadAccounts()
        const bindingKey = connection.type === "credential" ? `connection-account:${connection.id}` : undefined
        const boundID = bindingKey ? await ctx.storage.get(bindingKey) : undefined
        if (!isAntigravityCredential(value, stored?.accounts, boundID)) return observeAuth(undefined)
        // V1 credentials are imported with a generic method ID. Only matching
        // this plugin's existing pool establishes their Antigravity ownership.
        const metadataID = value.metadata?.antigravityAccountId
        const account = stored?.accounts.find(item => matchesAccountToken(item, parseRefreshParts(value.refresh).refreshToken))
          ?? stored?.accounts.find(item => (typeof metadataID === "string" && item.id === metadataID) || (typeof boundID === "string" && item.id === boundID) || (typeof value.metadata?.email === "string" && item.email === value.metadata.email))
        if (account && bindingKey) await ctx.storage.set(bindingKey, accountID(account))
        const knownAccountRemoved = (typeof metadataID === "string" || typeof boundID === "string") && !account
        if (account?.enabled !== false && poolSelection !== "pool" && (connection.type !== "credential" || poolSelection !== connection.id)) {
          if (!knownAccountRemoved) {
            const auth = account ? { ...value, refresh: formatRefreshParts(account) } : value
            return observeAuth({ auth, identity: `credential:${parseRefreshParts(auth.refresh).refreshToken}:${accountCredentialsIdentity(stored?.accounts ?? [])}`, select: true, accountID: account && accountID(account) })
          }
        }
      }
      // The independent pool also supports V1 migration without a connection.
      const stored = await loadAccounts()
      const active = stored?.accounts[stored.activeIndex]
      const account = active?.enabled !== false && active?.refreshToken
        ? active
        : stored?.accounts.find((item) => item.enabled !== false && item.refreshToken)
      return observeAuth(account ? {
        auth: { type: "oauth", refresh: formatRefreshParts(account) },
        // Cursor changes preserve rotation state; credential rotation rebuilds
        // a manager before it can attempt to refresh an obsolete token.
        identity: `account-pool:${accountCredentialsIdentity(stored?.accounts ?? [])}`,
        select: false,
        accountID: accountID(account),
      } : undefined)
    }
    const currentAuth = async () => (await resolveAuth())?.auth
    /** Reconciles credential ownership and retries catalog reloads until one succeeds. */
    const refreshModelAccess = (reload: boolean) => {
      // Read changes in order, including switches during the initial resolution.
      modelAccessRefresh = modelAccessRefresh.then(async () => {
        try {
          const connection = await ctx.integration.connection.active(PROVIDER_ID)
          const value = connection ? await ctx.integration.connection.resolve(connection) : undefined
          const stored = value?.type === "oauth" && value.methodID === "oauth" ? await loadAccounts() : undefined
          const boundID = connection?.type === "credential" ? await ctx.storage.get(`connection-account:${connection.id}`) : undefined
          const next = isAntigravityCredential(value, stored?.accounts, boundID)
          if (disposed || (next === usesAntigravityOAuth && !modelReloadPending)) return
          usesAntigravityOAuth = next
          if (reload) {
            modelReloadPending = true
            await ctx.model.reload()
            modelReloadPending = false
          }
        } catch (error) {
          if (!disposed) log.warn("Could not update Google model authentication", { error: String(error) })
        }
      })
      return modelAccessRefresh
    }
    const invalidateLoader = (abortRequests = true) => {
      generation += 1
      if (abortRequests) {
        requestLifetime.abort(new Error("Antigravity accounts changed"))
        requestLifetime = new AbortController()
      }
      loader = undefined
      loaderIdentity = undefined
    }

    const rememberAuth = async (auth: OAuthAuthDetails, email?: string, previous?: Credential.OAuth) => {
      const parts = parseRefreshParts(auth.refresh)
      if (previous) {
        let remembered = false
        const originalToken = parseRefreshParts(previous.refresh).refreshToken
        const saved = await updateAccounts(storage => {
          const account = storage.accounts.find(item => matchesAccountToken(item, originalToken) || (typeof previous.metadata?.antigravityAccountId === "string" && item.id === previous.metadata.antigravityAccountId))
          if (!account) return
          remembered = true
          if (account.refreshToken === originalToken) {
            updateAccountCredentials(account, parts)
          }
        })
        if (remembered) return saved?.accounts.find(item => item.refreshToken === parts.refreshToken || item.id === previous.metadata?.antigravityAccountId)
        // A saved native credential may outlive an explicitly deleted pool entry.
        if (previous.metadata?.antigravityAccountId) return undefined
      }
      const saved = await updateAccounts(storage => {
        const account = storage.accounts.find(item => matchesAccountToken(item, parts.refreshToken) || (!!email && item.email === email))
        if (account) {
          updateAccountCredentials(account, parts)
          account.email = email ?? account.email
        } else {
          storage.accounts.push({ id: accountID({ refreshToken: parts.refreshToken }), refreshToken: parts.refreshToken, projectId: parts.projectId, managedProjectId: parts.managedProjectId, email, enabled: true, addedAt: Date.now(), lastUsed: 0 })
        }
      })
      return saved?.accounts.find(item => item.refreshToken === parts.refreshToken)
    }

    const getLoader = async (): Promise<LoaderResult> => {
      if (disposed) throw new Error(DISPOSED_MESSAGE)
      const resolved = await resolveAuth()
      if (!resolved) throw new Error("Connect Google with Antigravity OAuth to use this model")
      const { auth, identity } = resolved
      if (loader && loaderIdentity === identity) return loader
      if (loading) { await loading; return getLoader() }
      const expectedGeneration = generation
      loading = (async () => {
        // Finish an older manager's pending save before selecting a new
        // connection, so it cannot overwrite the newly selected cursors.
        await transport.flush?.()
        if (generation !== expectedGeneration) return undefined
        const token = parseRefreshParts(auth.refresh).refreshToken
        let stored = await loadAccounts()
        if (generation !== expectedGeneration) return undefined
        if (!stored?.accounts.some((account) => account.refreshToken === token)) {
          // A resolved pool member can disappear or rotate during I/O. Only a
          // previously unknown native credential may add a new pool member.
          if (resolved.accountID) return undefined
          const latest = await resolveAuth()
          if (generation !== expectedGeneration || latest?.identity !== identity) return undefined
          await rememberAuth(auth)
          return undefined
        }
        if (resolved.select && stored) {
          const index = stored.accounts.findIndex((account) => account.refreshToken === token && account.enabled !== false)
          if (index >= 0) {
            stored.activeIndex = index
            stored.activeIndexByFamily = { claude: index, gemini: index }
            await updateAccounts(latest => {
              const selected = latest.accounts.findIndex(account => account.refreshToken === token && account.enabled !== false)
              if (selected >= 0) {
                latest.activeIndex = selected
                latest.activeIndexByFamily = { claude: selected, gemini: selected }
              }
            })
          }
        }
        let result: Awaited<ReturnType<typeof transport.auth.loader>>
        try {
          result = await transport.auth.loader(async (): Promise<AuthDetails> =>
            await currentAuth() ?? { type: "none" }, {})
        } catch (error) {
          if (!disposed && generation !== expectedGeneration) return undefined
          throw error
        }
        if (typeof result.fetch !== "function") throw new Error("Antigravity OAuth is unavailable")
        if (disposed) throw new Error(DISPOSED_MESSAGE)
        if (generation !== expectedGeneration) return undefined
        loader = result as LoaderResult
        loaderIdentity = identity
        return loader
      })()
      let result: LoaderResult | undefined
      try { result = await loading } finally { loading = undefined }
      return result ?? getLoader()
    }

    /** One intercepted request against this setup's loader; reusable by a replacement setup. */
    const dispatch: ActiveDispatch = async (input, init, fallback, hops) => {
      if (disposed) return dispatchThroughActive(ctx.location.directory, input, init, fallback, hops)
      return runCredentialOperation(async () => {
        const original: Fetch = typeof fallback === "function" ? fallback as Fetch : globalThis.fetch
        if (!await currentAuth()) throw new Error("Connect Google with Antigravity OAuth and enable an account to use this model")
        const interceptor = await getLoader()
        const signal = AbortSignal.any([
          lifetime.signal,
          requestLifetime.signal,
          ...(init?.signal ? [init.signal] : input instanceof Request ? [input.signal] : []),
        ])
        return outbound.run(original, () => interceptor.fetch(input instanceof URL ? input.toString() : input, { ...init, signal }))
      })
    }
    activeDispatches().set(ctx.location.directory, dispatch)

    const scopedFetch = (fallback: unknown, body?: Model.Info["body"]): Fetch => (input, init) => {
      // The overlay only reads the caller's body, so a disposed setup can apply
      // it and hand the finished request to its replacement.
      if (body && typeof init?.body === "string") {
        init = { ...init, body: JSON.stringify(mergeBody(JSON.parse(init.body) as Record<string, unknown>, body)) }
      }
      if (disposed) return dispatchThroughActive(ctx.location.directory, input, init, fallback)
      return dispatch(input, init, fallback, 0)
    }

    let cleaning: Promise<void> | undefined
    const cleanup = () => {
      if (cleaning) return cleaning
      disposed = true
      // Synchronous so the handover target disappears with this setup rather
      // than forwarding back into it.
      if (activeDispatches().get(ctx.location.directory) === dispatch) activeDispatches().delete(ctx.location.directory)
      cleaning = Promise.resolve().then(async () => {
        lifetime.abort(new Error("Antigravity plugin disposed"))
        await Promise.allSettled([...listeners].map((listener) => listener.close()))
        await Promise.allSettled([...credentialOperations])
        await connectionEvents
        await Promise.allSettled([...discoveries])
        await Promise.allSettled([...catalogWrites])
        await Promise.allSettled(registrations.reverse().map((registration) => registration.dispose()))
        await transport.dispose?.()
        await acpTransport.dispose?.()
        loader = undefined
      })
      return cleaning
    }

    try {
      registrations.push(await ctx.integration.transform((editor) => {
        editor.method.update({
          integrationID: PROVIDER_ID,
          method: {
            id: METHOD_ID,
            type: "oauth",
            label: "Google OAuth (Antigravity)",
            form: [
              { key: "projectId", type: "string", title: "Google Cloud project ID (optional)" },
              { key: "manual", type: "boolean", title: "Paste an authorization code or callback URL", default: true },
            ],
          },
          async authorize(answer) {
            return runCredentialOperation(async () => {
              const auth = await authorizeAntigravity(typeof answer.projectId === "string" ? answer.projectId : "")
              if (disposed) throw new Error(DISPOSED_MESSAGE)
              const state = new URL(auth.url).searchParams.get("state")
              if (!state) throw new Error("Antigravity authorization did not provide OAuth state")
              const complete = (input: string) => runCredentialOperation(async () => {
                let code = input.trim()
                if (/^https?:\/\//i.test(code)) {
                  const callback = new URL(code)
                  const redirect = new URL(ANTIGRAVITY_REDIRECT_URI)
                  if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname || callback.searchParams.get("state") !== state) {
                    throw new Error("Invalid Antigravity OAuth callback URL or state")
                  }
                  code = callback.searchParams.get("code") ?? ""
                }
                if (!code) throw new Error("Missing Antigravity authorization code")
                const result = await exchangeAntigravity(code, state)
                if (result.type !== "success") throw new Error("Antigravity authorization failed; please try signing in again")
                const account = await rememberAuth({ ...result, type: "oauth" }, result.email)
                await updateAccounts(accounts => {
                  const current = accounts.accounts.find(item => item.id === account?.id)
                  if (!current) return
                  current.enabled = true
                  current.verificationRequired = false
                  delete current.verificationRequiredAt
                  delete current.verificationRequiredReason
                  delete current.verificationUrl
                })
                await ctx.storage.remove("pool-selection")
                invalidateLoader()
                return oauthCredential({ ...result, type: "oauth" }, { ...(result.email ? { email: result.email } : {}), ...(account?.id ? { antigravityAccountId: account.id } : {}) })
              })
              if (answer.manual !== false) {
                return { url: auth.url, instructions: "Open this URL, then paste the authorization code or full callback URL.", mode: "code", callback: complete }
              }
              // Auto mode: capture the callback on the redirect port. When the
              // port is already taken (a listener in another OpenCode window,
              // or one left waiting), degrade to the manual code prompt instead
              // of failing the whole account addition (2026-12-12 report).
              let listener: OAuthListener
              try {
                listener = await startOAuthListener({ expectedState: state })
              } catch {
                return {
                  url: auth.url,
                  instructions: "Open this URL, then paste the authorization code or full callback URL. If the browser lands on an error page after sign-in, copy its full address and paste that.",
                  mode: "code",
                  callback: complete,
                }
              }
              listeners.add(listener)
              const callback = listener.waitForCallback()
                .then((url) => complete(url.toString()))
                .finally(async () => {
                  listeners.delete(listener)
                  await listener.close()
                })
              // The host consumes this promise after returning the authorization.
              void callback.catch(() => undefined)
              if (disposed) {
                await listener.close()
                throw new Error(DISPOSED_MESSAGE)
              }
              return { url: auth.url, instructions: "Open this URL in your browser to connect Antigravity.", mode: "auto", callback }
            })
          },
          async refresh(credential) {
            return runCredentialOperation(async () => {
              const sourceConnection = await ctx.integration.connection.active(PROVIDER_ID)
              const stored = await loadManagedAccounts()
              const original = stored?.accounts.find(account => matchesAccountToken(account, parseRefreshParts(credential.refresh).refreshToken) || (typeof credential.metadata?.antigravityAccountId === "string" && account.id === credential.metadata.antigravityAccountId))
              const previous = original?.id ? { ...credential, refresh: formatRefreshParts(original), metadata: { ...credential.metadata, antigravityAccountId: original.id } } : credential
              try {
                const refreshed = await refreshAccessToken(previous, client, PROVIDER_ID)
                if (!refreshed?.access) throw new Error("Antigravity token refresh temporarily unavailable")
                const account = await rememberAuth(refreshed, original?.email, previous)
                invalidateLoader(false)
                return oauthCredential(account ? { ...refreshed, refresh: formatRefreshParts(account) } : refreshed, { ...credential.metadata, ...(account?.id ? { antigravityAccountId: account.id } : {}) })
              } catch (error) {
                if (error instanceof AntigravityTokenRefreshError && error.code === "invalid_grant") {
                  let revoked = false
                  await updateAccounts(stored => {
                    const account = stored.accounts.find(item => item.refreshToken === parseRefreshParts(previous.refresh).refreshToken)
                    if (account) { account.enabled = false; revoked = true }
                  })
                  const boundID = sourceConnection?.type === "credential" ? await ctx.storage.get(`connection-account:${sourceConnection.id}`) : undefined
                  if (revoked && sourceConnection && typeof boundID === "string" && boundID === original?.id) await ctx.integration.connection.status({ integrationID: PROVIDER_ID, connection: sourceConnection, status: { status: "needs_auth", message: "Google revoked this account; sign in again." } })
                  invalidateLoader()
                }
                // Core resolves credentials before model construction. Keep that
                // step available so the transport can rotate to another account.
                // Six minutes clears Core's five-minute refresh buffer briefly.
                return { ...credential, access: "", expires: Date.now() + 6 * 60_000 }
              }
            })
          },
          label: (credential) => typeof credential.metadata?.email === "string" ? credential.metadata.email : undefined,
        })
      }))

      connectionEvents = (async () => {
        for await (const event of ctx.event.subscribe({ signal: lifetime.signal })) {
          const relevant = event.type === "credential.updated" || event.type === "integration.updated"
            || (event.type === "credential.switched" && event.data.integrationID === PROVIDER_ID)
          if (!relevant) continue
          // A sweep rewrites one credential per account. Reloading on each write
          // re-enters setup while the sweep is still running, so wait for the
          // reload the sweep performs once its catalog is stored.
          if (discoveryGate.running) {
            log.debug("Deferring model reload while accounts are discovered", { event: event.type })
            continue
          }
          await refreshModelAccess(true)
        }
      })().catch(error => {
        if (!disposed) log.warn("Google connection event stream stopped", { error: String(error) })
      })
      await refreshModelAccess(false)

      registrations.push(await ctx.provider.transform((editor) => {
        // Keep the native Google provider and every unrelated model intact.
        // Only a missing provider (e.g. a minimal host) needs a source template.
        if (!editor.get(PROVIDER_ID)) {
          editor.add({
            info: { ...Provider.Info.empty(Provider.ID.google), name: "Google", package: GOOGLE_PACKAGE },
            models: [],
          })
        }
        if (hasSavedAccounts) {
          editor.update(PROVIDER_ID, (provider) => {
            if (provider.activation === "auto") provider.activation = "enabled"
          })
        }
        if (accountCatalogLoaded) {
          for (const id of editor.get(PROVIDER_ID)?.models.keys() ?? []) {
            if (ownsModel(id) && !modelDefinitions[id]) editor.models.remove(PROVIDER_ID, id)
          }
        }
        for (const [id, definition] of Object.entries(modelDefinitions)) {
          editor.models.update(PROVIDER_ID, id, (model) => {
            Object.assign(model, structuredClone(definition), { package: GOOGLE_PACKAGE })
            model.variants = structuredClone(definition.variants).map((variant) => ({ ...variant, id: Model.VariantID.make(variant.id) }))
          })
        }
      }))

      registrations.push(await ctx.provider.transform((editor) => {
        if (!editor.get(ACP_PROVIDER_ID)) {
          editor.add({
            // Core refuses to resolve a model whose package is empty
            // (UnsupportedPackageError). The ACP transport never uses the
            // loaded SDK: the aisdk hook below replaces it with an instance
            // pointing at the transport, so it can reuse the Google package.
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
        const acpFlags = acpTransport.getFlags()
        const acpDisabled = acpFlags.tosDisabled || acpFlags.verificationRequired
        for (const modelInfo of groupAcpModelFamilies(acpModels)) {
          const id = String(Model.ID.make(modelInfo.modelId))
          const representative = acpRepresentativeWireId(modelInfo)
          editor.models.update(ACP_PROVIDER_ID, id, (model) => {
            Object.assign(model, structuredClone(Model.Info.default(acpProviderID, Model.ID.make(modelInfo.modelId))), {
              name: modelInfo.name,
              enabled: !acpDisabled,
              package: GOOGLE_PACKAGE,
              limit: acpModelLimits(representative, modelDefinitions),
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
      registrations.push(
        await ctx.session.hook(
          "model.request",
          async (event) => {
            event.headers["x-opencode-session-id"] = event.sessionID
            event.headers["x-opencode-acp-kind"] = event.kind
            // Read the selected variant from the event's model ref. The pinned
            // @opencode/plugin types may not declare `variant` on the model.request
            // hook event model, so read it through a targeted feature-detect cast
            // instead of accessing `event.model.variant` directly (never `as any`).
            // Forward it as the `x-opencode-model-variant` header when defined;
            // the transport treats the header as authoritative over the request
            // body's thinking config. A missing variant means no header is
            // forwarded and the body fallback (if any) applies.
            const modelRef = (event as { model?: { variant?: string } }).model
            const variant = modelRef?.variant
            if (variant) {
              event.headers["x-opencode-model-variant"] = variant
            }
            // The pinned @opencode/plugin types may not declare `agent` on the
            // model.request hook event, so read it through a targeted
            // feature-detect cast instead of `event.agent` (never `as any`).
            // A missing agent id means no header is forwarded: agy's default
            // session mode applies.
            const agentHeader = (event as { agent?: string }).agent
            if (agentHeader !== undefined) {
              event.headers["x-opencode-agent"] = agentHeader
            }
          },
          { providerID: ACP_PROVIDER_ID },
        ),
      )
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

      registrations.push(await ctx.model.transform((editor) => {
        for (const model of editor.list(ACP_PROVIDER_ID)) {
          const id = String(model.id)
          const acpFlags = acpTransport.getFlags()
          const acpDisabled = acpFlags.tosDisabled || acpFlags.verificationRequired
          editor.update(ACP_PROVIDER_ID, id, (target) => {
            target.enabled = !acpDisabled
          })
        }
      }))

      registrations.push(await ctx.model.transform((editor) => {
        for (const model of editor.list(PROVIDER_ID)) {
          const id = String(model.id)
          if (!ownsModel(id)) {
            // Core uses OAuth access tokens as API keys on the native Google
            // route. Only the Antigravity catalog can use this connection.
            if (usesAntigravityOAuth) editor.update(PROVIDER_ID, id, target => { target.enabled = false })
            continue
          }
          if (accountCatalogLoaded && !modelDefinitions[id]) {
            // Configured models are raw overrides. Removing an override can
            // reveal its native Google route; disable it explicitly instead.
            editor.update(PROVIDER_ID, id, target => {
              target.enabled = false
              target.package = GOOGLE_PACKAGE
            })
            continue
          }
          editor.update(PROVIDER_ID, id, (target) => {
            // A native provider override can otherwise bypass the SDK hook.
            target.package = GOOGLE_PACKAGE
          })
        }
      }))

      registrations.push(await ctx.aisdk.hook("sdk", async (event) => {
        if (!ownsModel(event.model.id)) return
        if (accountCatalogLoaded && !modelDefinitions[event.model.id]) {
          throw new Error("This model is unavailable to the enabled Antigravity accounts. Refresh available models from /antigravity.")
        }
        if (event.package !== SDK_PACKAGE) return
        event.sdk = createGoogleGenerativeAI({
          ...event.options,
          fetch: scopedFetch(event.options.fetch, event.model.body),
          // SDK 3 checks for a nonempty key before invoking custom fetch. The
          // interceptor replaces this sentinel with account-specific OAuth.
          apiKey: event.options.apiKey ?? API_KEY_SENTINEL,
          baseURL: event.options.baseURL ?? "https://generativelanguage.googleapis.com/v1beta",
        })
      }, { providerID: PROVIDER_ID }))

      registrations.push(await ctx.aisdk.hook("sdk", async (event) => {
        // First ACP model request: kick off a one-shot catalog refresh in the
        // background so the next registration can use the discovered models.
        // At most one attempt per process; failures keep the static catalog.
        if (!acpCatalogRefreshRequested) {
          acpCatalogRefreshRequested = true
          void (async () => {
            try {
              const conn = await acpTransport.ensureConnection()
              const info = await conn.newSession(ctx.location.directory)
              await ctx.storage.set(ACP_MODEL_CATALOG_KEY, JSON.parse(JSON.stringify({ version: 1, updatedAt: Date.now(), models: info.models.availableModels })))
            } catch (error) {
              log.debug("ACP catalog refresh unavailable; keeping the static catalog", { error: String(error) })
            }
          })()
        }
        event.sdk = createGoogleGenerativeAI({
          ...event.options,
          fetch: (input, init) => acpTransport.fetch(input, init),
          apiKey: ACP_API_KEY,
          baseURL: ACP_DUMMY_BASE_URL,
        })
      }, { providerID: ACP_PROVIDER_ID }))

      registrations.push(await ctx.tool.transform((editor) => {
        editor.add({
          name: "google_search",
          description: "Search Google for current information and analyze URLs. Include URLs from the question in the urls argument.",
          input: {
            type: "object",
            properties: {
              query: { type: "string", minLength: 1 },
              urls: { type: "array", items: { type: "string" } },
              thinking: { type: "boolean", default: true },
            },
            required: ["query"],
            additionalProperties: false,
          },
          async execute(input, context) {
            return runCredentialOperation(async () => {
              const signal = AbortSignal.any([context.signal, lifetime.signal, requestLifetime.signal])
              signal.throwIfAborted()
              const args = input as SearchArgs
              if (!args || typeof args.query !== "string" || !args.query.trim()) throw new Error("A search query is required")
              const resolved = await resolveAuth()
              let auth = resolved?.auth
              if (!auth) return { content: "Connect Google with Antigravity OAuth to use Google Search." }
              const metadata = resolved?.accountID ? { antigravityAccountId: resolved.accountID } : undefined
              if (!auth.access || accessTokenExpired(auth)) {
                const previous = oauthCredential(auth, metadata)
                auth = await refreshAccessToken(auth, client, PROVIDER_ID)
                if (auth) await rememberAuth(auth, undefined, previous)
              }
              if (!auth?.access) throw new Error("Antigravity token refresh failed; please sign in again")
              signal.throwIfAborted()
              const project = await ensureProjectContext(auth)
              if (project.auth.refresh !== auth.refresh) await rememberAuth(project.auth, undefined, oauthCredential(auth, metadata))
              signal.throwIfAborted()
              return { content: await executeSearch(args, auth.access, project.effectiveProjectId, signal) }
            })
          },
        })
      }))
      registrations.push(await registerAccountManagement(ctx, client, async () => {
        invalidateLoader()
        await transport.flush?.()
      }, () => refreshModels({ force: true }), async () => {
        hasSavedAccounts = (await loadAccounts())?.accounts.some(account => account.enabled !== false)
        if (hasSavedAccounts && ctx.options.discoverModels !== false) {
          try { await refreshModels({ force: true }) } catch (error) { log.warn("Model refresh unavailable", { error: String(error) }) }
        }
        await ctx.provider.reload()
      }, runCredentialOperation))
      if (hasSavedAccounts && ctx.options.discoverModels !== false && (!validCache || Date.now() - (cached?.updatedAt ?? 0) > 3600_000)) {
        // Setup must not wait for a sweep over every saved account: each account
        // refresh triggers a provider reload that runs setup again.
        void refreshModels({ force: !validCache }).catch(error => log.warn("Model discovery unavailable; using cached or fallback models", { error: String(error) }))
      }
      void refreshAntigravityVersion().catch(error => log.warn("Version refresh unavailable; using fallback version", { error: String(error) }))
      // Session disposal: forget agy-side state and cancel pending forms when an
      // OpenCode session is deleted or archived.
      void (async () => {
        for await (const event of ctx.event.subscribe({ signal: lifetime.signal })) {
          if (event.type !== "session.deleted" && event.type !== "session.archived") continue
          const sessionID = event.data?.sessionID
          if (typeof sessionID !== "string") continue
          acpRuntime.forgetSession(sessionID)
          await formGateway.cancelAll(sessionID).catch((error) => {
            onDiagnostic("warn", "ACP: failed to cancel pending forms", {
              openCodeSessionID: sessionID,
              error: String(error),
            })
          })
        }
      })().catch(() => undefined)

      // Credential seam: one account is delegated to agy login. Describe the
      // active account once per process and surface only its label in a debug
      // diagnostic; no credential value is logged or persisted.
      const acpCredentialSource: CredentialSource = {
        describe: async () => {
          const account = saved?.accounts.find(
            (account) => account.enabled !== false && !!account.refreshToken,
          )
          return {
            accountId: account ? accountID(account) : undefined,
            label: account?.email,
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
    } catch (error) {
      await cleanup()
      throw error
    }
  },
})
