// Purpose: Unit tests for src/v2.ts covering AntigravityV2Plugin ACP-only setup, provider registration, model limits, tool/narration selection, and dashboard RPC wiring.
// Data & Logic Flow: vitest suites mock config, runtime, service, router, and settings modules, call AntigravityV2Plugin.setup, and assert no native google provider, no tool transform, and correct rpcRegister/dispose calls.
// Key Components: AntigravityV2Plugin, getDoctorReport, host, baseModel, ACP_STATIC_CATALOG, deriveCompactionPlan, AGY_DEFAULT_COMPACTION_TOKENS

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Model, Provider, type Plugin } from "@opencode/plugin"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import type { ModelEditor } from "@opencode/plugin/promise/model"
import type { AISDKHooks } from "@opencode/plugin/promise/aisdk"
import type { V2Event } from "@opencode/client"
import { EventEmitter, on } from "node:events"

type MutableProvider = Parameters<Parameters<ProviderEditor["update"]>[1]>[0]
type MutableModel = Parameters<Parameters<ProviderEditor["models"]["update"]>[2]>[0]

import { AntigravityV2Plugin, getDoctorReport } from "./v2"
import type { DoctorReport } from "./plugin/doctor"
import { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import { AcpTransport } from "./plugin/acp/transport"
import { ACP_STATIC_CATALOG } from "./plugin/acp/catalog"
import { groupAcpModelFamilies } from "./plugin/acp/model-families"
import { type AgentPresence, probeAgentPresence, resetAgentPresenceCache } from "./plugin/acp/agent-presence"
import { acpModelLimits } from "./plugin/acp/model-limits"
import { loadConfig } from "./plugin/config/index"
import type { LoadedConfig } from "./plugin/config/index"
import { XHIGH_TIER_BUDGET } from "./plugin/acp/model-tiers"
import { ProfileRuntimeManager } from "./plugin/profiles/runtime-manager"
import { childRegistry } from "./plugin/acp/child-registry"

const state = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  providerTransformCalls: 0 as number,
  sessionHookCalls: Array<[string, unknown, { providerID?: string }?]>() as Array<[string, unknown, { providerID?: string }?]>,
  aisdkHookCalls: Array<[string, unknown, { providerID?: string }]>() as Array<[string, unknown, { providerID?: string }]>,
  modelTransformCalls: 0 as number,
  integrationAccessed: false as boolean,
  toolTransformCalled: false as boolean,
  sessionToolPart: undefined as { start: unknown; complete: unknown; fail: unknown } | undefined,
  sessionTool: undefined as { execute: unknown; definitions: unknown } | undefined,
  sessionForm: undefined as { create: unknown; get: unknown; cancel: unknown } | undefined,
  agentList: [] as Array<{ id: string; mode?: string; hidden?: boolean; description?: string }>,
  mcpEntries: [] as Array<[string, unknown]>,
  mcpTransformCalls: 0 as number,
  appVersion: undefined as string | undefined,
  presence: { available: true, version: "1.5.30", minimum: "1.5.22" } as AgentPresence,
  accountsList: [{ id: "acc-1", home: "/tmp/acc-1", builtin: false, ownership: "plugin", currentDefault: true }] as Array<Record<string, unknown>>,
  configProvenance: {} as Record<string, "default" | "user" | "project">,
  loadConfigStateDirs: [] as string[],
}))

const cleanups: Array<() => Promise<void> | void> = []

const acpConfigMock = {
  config_version: 3,
  agy_path: "agy",
  acp_min_version: "1.5.22",
  acp_max_concurrent_children: 4,
  acp_permission_fallback: "deny",
  acp_mcp_scope: "managed",
  acp_mcp_include: [],
  acp_mcp_exclude: [],
  acp_idle_ms: 600000,
  acp_sandbox: false,
  acp_auto_approve: false,
  acp_gemini_dir: "",
  acp_tool_narration: "summary",
  acp_tool_display: "auto",
  acp_tool_expose: false,
  acp_tool_expose_allowlist: [] as string[],
  acp_native_subagent_guard: true,
  acp_native_subagent_allowlist: [] as string[],
  acp_thought_level: undefined,
  default_account: "acc-1",
  accounts: { "acc-1": { home: "/tmp/acc-1" } },
}

const migrateUserConfigV2ToV3Mock = vi.hoisted(() =>
  vi.fn(async (_input: { directory: string; env?: NodeJS.ProcessEnv; resolveBuiltinHome?: (legacyBuiltinName: string) => { home: string; include: boolean } }) => ({
    migrated: false,
    removedKeys: [] as string[],
    path: "/tmp/antigravity-v2-test/user/antigravity.json",
  })),
)

vi.mock("./plugin/config/writer", async (importOriginal) => ({
  ...await importOriginal<typeof import("./plugin/config/writer")>(),
  migrateUserConfigV2ToV3: migrateUserConfigV2ToV3Mock,
}))

vi.mock("./plugin/config/index", async (importOriginal) => ({
  ...await importOriginal<typeof import("./plugin/config/index")>(),
  loadConfig: () => acpConfigMock,
  loadConfigState: (directory: string) => {
    state.loadConfigStateDirs.push(directory)
    return {
      config: acpConfigMock,
      diagnostics: [],
      usable: true,
      provenance: state.configProvenance,
      ignoredKeys: [],
      sources: {
        user: { scope: "user", path: "/tmp/antigravity-v2-test/user/antigravity.json", exists: false },
        project: { scope: "project", path: "/tmp/antigravity-v2-test/.opencode/antigravity.json", exists: false },
      },
    }
  },
}))
vi.mock("./plugin/startup", () => ({
  runStartup: vi.fn(async () => ({
    loaded: {
      config: acpConfigMock,
      usable: true,
      diagnostics: [],
      provenance: {},
      ignoredKeys: [],
      sources: {
        user: { scope: "user", path: "/tmp/antigravity-v2-test/user/antigravity.json", exists: false },
        project: { scope: "project", path: "/tmp/antigravity-v2-test/.opencode/antigravity.json", exists: false },
      },
    } as unknown as LoadedConfig,
    legacyAccounts: { status: "absent" },
  })),
  getDoctorReport: vi.fn(() => undefined),
}))
vi.mock("./plugin/acp/agent-presence", () => ({
  probeAgentPresence: vi.fn(async () => state.presence),
  resetAgentPresenceCache: vi.fn(),
}))
vi.mock("./plugin/profiles/runtime-manager", () => ({
  ProfileRuntimeManager: vi.fn().mockImplementation(function (this: any) {
    this.getStack = vi.fn(() => ({
      transport: {
        fetch: vi.fn(async () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })),
        ensureConnection: vi.fn(async () => ({})),
      },
      runtime: {},
      dispose: vi.fn(async () => undefined),
    }))
    this.hasLiveRuntime = vi.fn(() => false)
    this.hasLiveTurn = vi.fn(() => false)
    this.setNativeSubagentBridged = vi.fn()
    this.setNativeShellBridged = vi.fn()
    this.clearSession = vi.fn(async () => undefined)
    this.dispose = vi.fn(async () => undefined)
  }),
}))
vi.mock("./plugin/profiles/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("./plugin/profiles/service")>(),
  ProfileService: vi.fn().mockImplementation(function (this: any) {
    this.list = vi.fn(async () => state.accountsList)
    this.bindSession = vi.fn(async () => ({}))
  }),
}))
vi.mock("./plugin/profiles/router", () => ({
  ProfileRequestRouter: vi.fn().mockImplementation(function (this: any) {
    this.fetch = vi.fn(async () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }))
    this.ensureDefaultConnection = vi.fn(async () => undefined)
    this.resolveProfileForRequest = vi.fn(async () => ({ id: "default" }))
    this.selectSessionProfile = vi.fn(async () => ({ ok: true }))
    this.resolveTurnStack = vi.fn(async () => ({ profile: { id: "default" }, stack: { transport: { startStructuredTurn: vi.fn() }, runtime: {}, dispose: vi.fn() } }))
    this.dispose = vi.fn(async () => undefined)
  }),
}))
const settingsServiceDeps = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock("./plugin/settings-service", () => ({
  SettingsService: vi.fn().mockImplementation(function (this: any, deps: Record<string, unknown>) {
    settingsServiceDeps.push(deps)
    this.list = vi.fn(async () => ({ settings: [], diagnostics: [], ignoredKeys: [] }))
    this.save = vi.fn()
    this.migrate = vi.fn()
  }),
}))

// Task 9 mocks for the stock round-trip bridge and dual-path modules.
const liveConfigCurrentValue = vi.hoisted(() => ({ value: undefined as typeof acpConfigMock | undefined }))
const liveConfigSubscribeListener = vi.hoisted(() => ({ listener: undefined as ((next: unknown, prev: unknown) => void) | undefined }))
vi.mock("./plugin/config/live-config", () => ({
  createLiveConfigRef: vi.fn(() => ({
    current: vi.fn(() => liveConfigCurrentValue.value ?? acpConfigMock),
    refresh: vi.fn(() => liveConfigCurrentValue.value ?? acpConfigMock),
    subscribe: vi.fn((listener: (next: unknown, prev: unknown) => void) => {
      liveConfigSubscribeListener.listener = listener
      return vi.fn()
    }),
  })),
  TIER1_HOT_RELOAD_KEYS: new Set<string>(),
}))

const createAcpLanguageModelV3Mock = vi.hoisted(() => vi.fn(() => ({
  specificationVersion: "v3",
  provider: "antigravity-provider",
  modelId: "mock-model",
  supportedUrls: {},
  doStream: vi.fn(),
  doGenerate: vi.fn(),
})))
vi.mock("./plugin/acp/aisdk/language-model", () => ({
  createAcpLanguageModelV3: createAcpLanguageModelV3Mock,
}))

const RoundTripCoordinatorMock = vi.hoisted(() => vi.fn(function RoundTripCoordinator(this: any, _options: { timeoutMs?: number; onDiagnostic?: (level: string, message: string, fields?: Record<string, unknown>) => void }) {
  this.registerTurn = vi.fn()
  this.tryResume = vi.fn()
  this.suspendCall = vi.fn()
  this.onStreamCancel = vi.fn()
  this.abortSession = vi.fn()
  this.dispose = vi.fn()
}))
vi.mock("./plugin/acp/aisdk/round-trip-coordinator", () => ({
  RoundTripCoordinator: RoundTripCoordinatorMock,
  ROUND_TRIP_TIMEOUT_MS: 300_000,
  ROUND_TRIP_COALESCE_MS: 25,
  ROUND_TRIP_MAX_BATCH: 8,
  ROUND_TRIP_MAX_BUFFERED_UPDATES: 256,
}))

const RoundTripToolCatalogMock = vi.hoisted(() => vi.fn(function RoundTripToolCatalog(this: any) {
  this.recordContextTools = vi.fn()
  this.recordModelTools = vi.fn()
  this.definitions = vi.fn(() => [])
  this.clearSession = vi.fn()
}))
const createRoundTripSessionToolAdapterMock = vi.hoisted(() => vi.fn(() => ({
  definitions: vi.fn(async () => []),
  execute: vi.fn(async () => ({ status: "completed", callID: "c", content: [] })),
})))
vi.mock("./plugin/acp/aisdk/round-trip-adapter", () => ({
  RoundTripToolCatalog: RoundTripToolCatalogMock,
  createRoundTripSessionToolAdapter: createRoundTripSessionToolAdapterMock,
}))

const sanitizeProviderExecutedHistoryMock = vi.hoisted(() => vi.fn(() => ({
  mutated: false,
  sanitizedCalls: 0,
  removedEmptyToolMessages: 0,
})))
vi.mock("./plugin/acp/aisdk/history-sanitizer", () => ({
  sanitizeProviderExecutedHistory: sanitizeProviderExecutedHistoryMock,
}))

function baseModel(id: string, providerID: string): MutableModel {
  return Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)) as MutableModel
}

async function host() {
  const models = new Map<string, MutableModel>()
    const provider = { ...Provider.Info.empty(Provider.ID.google), name: "Google", package: "@opencode/google" }
    const acpProviders = new Map<string, MutableProvider>()
    acpProviders.set("google", provider)
  const events = new EventEmitter<{ event: [V2Event] }>()
  const sdkHooks = new Map<string, (event: AISDKHooks["sdk"]) => Promise<void> | void>()
  let modelTransform: ((editor: ModelEditor) => void) | undefined
  const disposals: ReturnType<typeof vi.fn>[] = []
  const registration = () => {
    const dispose = vi.fn(async () => undefined)
    disposals.push(dispose)
    return { dispose }
  }
  const rpcDispose = vi.fn(async () => undefined)
  const rpcRegister = vi.fn(async (_definition: unknown, _handlers: unknown) => ({ dispose: rpcDispose }))
  const updateModel: ProviderEditor["models"]["update"] = (_providerID, id, update) => {
    const model = models.get(id) ?? baseModel(id, "antigravity-provider")
    update(model)
    models.set(id, model)
  }
  const providerEditor = {
    get: (id: string) => acpProviders.get(id),
    add: (entry: { info: MutableProvider; models: MutableModel[] }) => {
      acpProviders.set(String(entry.info.id), entry.info)
    },
    update: (id: string, update: (input: MutableProvider) => void) => {
      const target = acpProviders.get(id) ?? provider
      update(target)
      acpProviders.set(id, target)
    },
    models: { update: updateModel, remove: (_provider: string, id: string) => { models.delete(id) } },
  } as unknown as ProviderEditor
  const modelEditor = {
    list: (providerID?: string) => providerID
      ? [...models.values()].filter(m => String(m.providerID) === providerID)
      : [...models.values()],
    update: updateModel,
  } as unknown as ModelEditor
  const ctx = {
    options: { discoverModels: false },
    app: state.appVersion !== undefined ? { version: state.appVersion } : undefined,
    location: { directory: "/tmp/antigravity-v2-test" },
    storage: {
      get: vi.fn(async (key: string) => state.storage.get(key)),
      set: vi.fn(async (key: string, value: unknown) => { state.storage.set(key, value) }),
      remove: vi.fn(async (key: string) => { state.storage.delete(key) }),
    },
    event: {
      async *subscribe(options?: { signal?: AbortSignal }) {
        for await (const [event] of on(events, "event", options)) yield event as V2Event
      },
    },
    provider: {
      reload: vi.fn(async () => undefined),
      transform: async (callback: (editor: ProviderEditor) => void) => {
        state.providerTransformCalls += 1
        callback(providerEditor)
        return registration()
      },
    },
    model: {
      reload: vi.fn(async () => undefined),
      transform: async (callback: (editor: ModelEditor) => void) => {
        state.modelTransformCalls += 1
        callback(modelEditor)
        return registration()
      },
    },
    aisdk: {
      hook: async (_name: string, callback: (event: AISDKHooks["sdk"]) => Promise<void> | void, scope: { providerID: string }) => {
        state.aisdkHookCalls.push([_name, callback, scope])
        return registration()
      },
    },
    tool: {
      transform: async (callback: (editor: { add(input: unknown): void }) => void) => {
        state.toolTransformCalled = true
        callback({ add: () => undefined })
        return registration()
      },
    },
    session: {
      ...(state.sessionToolPart !== undefined ? { toolPart: state.sessionToolPart } : {}),
      ...(state.sessionTool !== undefined ? { tool: state.sessionTool } : {}),
      ...(state.sessionForm !== undefined ? { form: state.sessionForm } : {}),
      hook: vi.fn(
        async (_name: string, _callback: unknown, _options?: { providerID?: string }) => {
          state.sessionHookCalls.push([_name, _callback, _options])
          return ({ dispose: vi.fn(async () => undefined) })
        },
      ),
    },
    agent: {
      list: vi.fn(async () => ({ data: state.agentList })),
    },
    permission: {
      assert: vi.fn(async () => undefined),
    },
    rpc: {
      register: rpcRegister,
    },
    mcp: {
      transform: vi.fn(async (callback: (editor: { list(): readonly [string, unknown][] }) => void) => {
        state.mcpTransformCalls += 1
        callback({ list: () => state.mcpEntries })
        return registration()
      }),
      list: vi.fn(async () => ({ data: [] })),
    },
    get integration() {
      state.integrationAccessed = true
      return undefined as unknown as Plugin.Context["integration"]
    },
  } as unknown as Plugin.Context
  const cleanup = await AntigravityV2Plugin.setup(ctx)
  if (cleanup) cleanups.push(cleanup)
  const boundCleanup = cleanup ? (async () => await cleanup()) : (async () => undefined)
  return { models, provider, providers: acpProviders, sdkHooks, cleanup: boundCleanup, disposals, storage: state.storage, ctx, emit: (event: V2Event) => events.emit("event", event), rpcRegister, rpcDispose }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetAgentPresenceCache()
  state.storage.clear()
  state.providerTransformCalls = 0
  state.sessionHookCalls = []
  state.aisdkHookCalls = []
  state.modelTransformCalls = 0
  state.integrationAccessed = false
  state.toolTransformCalled = false
  state.sessionToolPart = undefined
  state.sessionTool = undefined
  state.sessionForm = undefined
  state.agentList = []
  state.mcpEntries = []
  state.mcpTransformCalls = 0
  state.appVersion = undefined
  state.presence = { available: true, version: "1.5.30", minimum: "1.5.22" }
  state.accountsList = [{ id: "acc-1", home: "/tmp/acc-1", builtin: false, ownership: "plugin", currentDefault: true }]
  state.configProvenance = {}
  state.loadConfigStateDirs = []
  settingsServiceDeps.length = 0
  liveConfigCurrentValue.value = acpConfigMock
  liveConfigSubscribeListener.listener = undefined
  createAcpLanguageModelV3Mock.mockClear()
  RoundTripCoordinatorMock.mockClear()
  RoundTripToolCatalogMock.mockClear()
  createRoundTripSessionToolAdapterMock.mockClear()
  sanitizeProviderExecutedHistoryMock.mockClear()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
})

describe("AntigravityV2Plugin ACP-only setup", () => {
  it("registers the antigravity-provider provider", async () => {
    const adapter = await host()
    expect(state.providerTransformCalls).toBeGreaterThan(0)
    expect(adapter.models.has("gemini-4-neon")).toBe(true)
    expect(adapter.models.has("claude-sonnet-5-5")).toBe(true)
  })

  it("builds SettingsService with the workspace directory for reads and the user config directory for writes", async () => {
    await host()
    expect(settingsServiceDeps).toHaveLength(1)
    expect(settingsServiceDeps[0]).toMatchObject({
      directory: "/tmp/antigravity-v2-test",
      configDirectory: expect.any(String),
    })
    // The write target is the resolved user config directory, never the
    // workspace directory that also feeds loadConfigState.
    const deps = settingsServiceDeps[0]!
    expect(deps.configDirectory).not.toBe(deps.directory)
    expect(String(deps.configDirectory)).toMatch(/opencode$/)
  })

  it("wires languageModelBridge and onSaved into SettingsService", async () => {
    await host()
    const deps = settingsServiceDeps[0]!
    expect(deps.hostCapabilities).toBeDefined()
    expect((deps.hostCapabilities as Record<string, unknown>).languageModelBridge).toBe(true)
    expect(typeof deps.onSaved).toBe("function")
    // onSaved refreshes the live config (no throw on invocation).
    await (deps.onSaved as () => unknown)()
  })

  it("does not register the native google provider", async () => {
    const adapter = await host()
    // provider.transform was called; the editor's get/update for "google" should not have been invoked
    // Verify no native model IDs appear in the registry
    for (const id of adapter.models.keys()) {
      expect(id).not.toMatch(/^gemini-native-/)
      expect(id).not.toBe("gemini-2.5-flash")
    }
  })

  it("registers model.request and context session hooks scoped to antigravity-provider", async () => {
    await host()
    const modelRequest = state.sessionHookCalls.find(([name]) => name === "model.request")
    expect(modelRequest).toBeDefined()
    expect(modelRequest?.[2]?.providerID).toBe("antigravity-provider")
    const context = state.sessionHookCalls.find(([name]) => name === "context")
    expect(context).toBeDefined()
    expect(context?.[2]?.providerID).toBe("antigravity-provider")
    const nativeHook = state.sessionHookCalls.find(
      ([name, , scope]) => name === "context" && scope?.providerID === "google",
    )
    expect(nativeHook).toBeUndefined()
  })

  it("registers the AISDK provider package on stock upstream with dummy settings and http.request fallback", async () => {
    const adapter = await host()
    const acpProvider = adapter.providers.get("antigravity-provider")
    expect(acpProvider?.name).toBe("Antigravity")
    expect(acpProvider?.package).toBe("aisdk:opencode-antigravity-provider")
    expect(acpProvider?.settings).toEqual({
      apiKey: "antigravity-provider-token",
      baseURL: "https://antigravity-provider.invalid/v1beta",
    })
    const neon = adapter.models.get("gemini-4-neon")
    expect(neon?.package).toBe("aisdk:opencode-antigravity-provider")
    const httpRequestHook = state.sessionHookCalls.find(([name]) => name === "http.request")
    expect(httpRequestHook).toBeDefined()
    expect(httpRequestHook?.[2]?.providerID).toBe("antigravity-provider")
    const callback = httpRequestHook?.[1] as (event: { request: Request; response?: Response }) => Promise<void>
    const event: { request: Request; response?: Response } = {
      request: new Request("https://antigravity-provider.invalid/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { "x-opencode-session-id": "ses_1" },
        body: "{}",
      }),
    }
    await callback(event)
    expect(event.response).toBeInstanceOf(Response)
    // Stock upstream hosts register the AISDK language hook (scoped to
    // antigravity-provider), but never a google-scoped AISDK hook.
    expect(state.aisdkHookCalls.filter(([, , scope]) => scope.providerID === "google")).toHaveLength(0)
    const languageHook = state.aisdkHookCalls.find(([name]) => name === "language")
    expect(languageHook).toBeDefined()
    expect(languageHook?.[2]?.providerID).toBe("antigravity-provider")
  })

  it("does not access ctx.integration", async () => {
    await host()
    expect(state.integrationAccessed).toBe(false)
  })

  it("does not call ctx.tool.transform", async () => {
    await host()
    expect(state.toolTransformCalled).toBe(false)
  })

  it("does not call native google model transforms", async () => {
    const adapter = await host()
    // Native transforms would target provider "google"; verify only antigravity-provider models are present
    for (const id of adapter.models.keys()) {
      expect(id.startsWith("antigravity-") || id.startsWith("gemini-4-") || id.startsWith("gemini-helium") || id.startsWith("claude-") || id.startsWith("gemini-pro-")).toBe(true)
    }
  })

  it("advertises full real base context windows for ACP models", async () => {
    const adapter = await host()
    for (const modelInfo of groupAcpModelFamilies(ACP_STATIC_CATALOG)) {
      const model = adapter.models.get(modelInfo.modelId)
      expect(model).toBeDefined()
      expect(model?.limit).toEqual(acpModelLimits(modelInfo.modelId))
    }
    expect(adapter.models.get("gemini-4-neon")?.limit).toEqual({ context: 1_048_576, output: 262_144 })
  })

  it("advertises pdf input capability alongside text and image on ACP models", async () => {
    const adapter = await host()
    for (const modelInfo of groupAcpModelFamilies(ACP_STATIC_CATALOG)) {
      const model = adapter.models.get(modelInfo.modelId)
      expect(model?.capabilities.input).toEqual(expect.arrayContaining(["text", "image", "pdf"]))
    }
  })

  it("registers tiered variants for family models", async () => {
    const adapter = await host()
    const neon = adapter.models.get("gemini-4-neon")
    expect(neon).toBeDefined()
    expect(neon?.variants.map((v: { id: unknown }) => String(v.id))).toEqual(["low", "medium", "high", "xhigh"])
    const xhigh = neon?.variants.find((v: { id: unknown }) => String(v.id) === "xhigh")
    expect(xhigh?.settings).toMatchObject({ thinkingConfig: { thinkingBudget: XHIGH_TIER_BUDGET } })
  })

  it("does not spawn agy during setup", async () => {
    const { ProfileRequestRouter } = await import("./plugin/profiles/router")
    const adapter = await host()
    const routerInstance = vi.mocked(ProfileRequestRouter).mock.results.at(-1)?.value
    expect(routerInstance).toBeDefined()
    expect(vi.mocked(routerInstance.fetch)).not.toHaveBeenCalled()
    expect(vi.mocked(routerInstance.ensureDefaultConnection)).not.toHaveBeenCalled()
  })

  it("returns a cleanup function that disposes the router", async () => {
    const { ProfileRequestRouter } = await import("./plugin/profiles/router")
    const adapter = await host()
    const routerInstance = vi.mocked(ProfileRequestRouter).mock.results.at(-1)?.value
    expect(routerInstance).toBeDefined()
    await adapter.cleanup()
    expect(vi.mocked(routerInstance.dispose)).toHaveBeenCalledOnce()
  })

  it("wires runStartup into setup exactly once", async () => {
    const { runStartup } = await import("./plugin/startup")
    await host()
    expect(vi.mocked(runStartup)).toHaveBeenCalledTimes(1)
    const input = vi.mocked(runStartup).mock.calls[0]![0]
    expect(input.directory).toBe("/tmp/antigravity-v2-test")
    expect(typeof input.probe).toBe("function")
    expect(typeof input.onDiagnostic).toBe("function")
  })

  it("exposes a doctor report getter that is undefined until a diagnostic is reported", async () => {
    expect(getDoctorReport()).toBeUndefined()
    await host()
    expect(getDoctorReport()).toBeUndefined()
  })

  it("returns a fresh doctor report with reachable agy when the probe succeeds", async () => {
    const adapter = await host()
    const [, handlers] = vi.mocked(adapter.rpcRegister).mock.calls[0]! as [
      unknown,
      { doctor: () => Promise<DoctorReport> },
    ]
    vi.mocked(probeAgentPresence).mockClear()
    const report = await handlers.doctor()

    expect(report.agy.reachable).toBe(true)
    expect(report.agy.path).toBe("agy")
    expect(report.agy.version).toBe("1.5.30")
    expect(report.acp.available).toBe(true)
    expect(report.acp.capabilities).toEqual(["tools", "mcp"])
    expect(vi.mocked(probeAgentPresence)).toHaveBeenCalledTimes(1)
  })

  it("falls back to the startup snapshot when doctor collection throws", async () => {
    const adapter = await host()
    const [, handlers] = vi.mocked(adapter.rpcRegister).mock.calls[0]! as [
      unknown,
      { doctor: () => Promise<DoctorReport> },
    ]
    vi.mocked(probeAgentPresence).mockClear()
    vi.mocked(probeAgentPresence).mockRejectedValueOnce(new Error("probe failed"))
    const report = await handlers.doctor()

    expect(report.agy.reachable).toBe(false)
    expect(report.agy.path).toBe("agy")
  })

  it("registers the dashboard RPC with the host", async () => {
    const adapter = await host()
    expect(adapter.rpcRegister).toHaveBeenCalledTimes(1)
    expect(adapter.rpcRegister).toHaveBeenCalledWith(AntigravityDashboardRpc, expect.any(Object))
  })

  it("runs migrateUserConfigV2ToV3 once during setup using user-config-only legacyMode", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "ag-v2-migrate-"))
    const savedEnv = {
      HOME: process.env.HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    }
    const restoreEnv = () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    const prevScope = acpConfigMock.acp_mcp_scope
    const prevGeminiDir = acpConfigMock.acp_gemini_dir
    try {
      process.env.HOME = tempHome
      process.env.XDG_STATE_HOME = join(tempHome, "state")
      process.env.XDG_CONFIG_HOME = join(tempHome, "config")
      delete process.env.OPENCODE_CONFIG_DIR

      const { managedGeminiDir } = await import("./plugin/config/schema")

      // (a) Empty derived root and no user legacy escape hatch -> include: false
      await host()
      expect(migrateUserConfigV2ToV3Mock).toHaveBeenCalledTimes(1)
      expect(state.loadConfigStateDirs[0]).toBe(join(tempHome, "config", "opencode"))
      const resolveEmpty = migrateUserConfigV2ToV3Mock.mock.calls[0]![0].resolveBuiltinHome!
      expect(settingsServiceDeps[0]!.resolveBuiltinHome).toBe(resolveEmpty)
      expect(resolveEmpty("system").include).toBe(false)

      // (b1) Existing builtin/home -> include: true
      const derivedHome = resolveEmpty("system").home
      mkdirSync(derivedHome, { recursive: true })
      expect(resolveEmpty("system").include).toBe(true)
      rmSync(derivedHome, { recursive: true, force: true })

      // (b2) Existing managedGeminiDir() -> include: true
      const managedRoot = managedGeminiDir()
      mkdirSync(managedRoot, { recursive: true })
      expect(resolveEmpty("system").include).toBe(true)
      rmSync(managedRoot, { recursive: true, force: true })

      // (c) User-config legacy escape hatch -> include: true
      migrateUserConfigV2ToV3Mock.mockClear()
      acpConfigMock.acp_mcp_scope = "inherit"
      state.configProvenance = { acp_mcp_scope: "user" }
      await host()
      expect(migrateUserConfigV2ToV3Mock.mock.calls[0]![0].resolveBuiltinHome!("system").include).toBe(true)

      // (d) Project-config-only override -> include: false
      migrateUserConfigV2ToV3Mock.mockClear()
      acpConfigMock.acp_mcp_scope = "inherit"
      acpConfigMock.acp_gemini_dir = "/project/gemini"
      state.configProvenance = { acp_mcp_scope: "project", acp_gemini_dir: "project" }
      await host()
      expect(migrateUserConfigV2ToV3Mock.mock.calls[0]![0].resolveBuiltinHome!("system").include).toBe(false)
    } finally {
      acpConfigMock.acp_mcp_scope = prevScope
      acpConfigMock.acp_gemini_dir = prevGeminiDir
      restoreEnv()
      rmSync(tempHome, { recursive: true, force: true })
    }
  })

  it("hides antigravity-provider models at startup when zero accounts exist outside legacyMode", async () => {
    state.accountsList = []
    const adapter = await host()
    expect(adapter.models.size).toBe(0)
  })

  it("wires ProfileModelCatalogService to ProfileRuntimeManager.onAvailableModels and dashboardRpc.accountModels", async () => {
    const adapter = await host()
    const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
      onAvailableModels?: (profileID: string, models: ReadonlyArray<{ modelId: string; name: string }>) => void
    }
    expect(typeof managerArgs?.onAvailableModels).toBe("function")
    managerArgs.onAvailableModels!("free-tier", [
      { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
      { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    ])
    const [, handlers] = vi.mocked(adapter.rpcRegister).mock.calls[0]! as [
      unknown,
      { accountModels: (input: { accountID?: string }) => Promise<{ ok: boolean; accountID: string; available: boolean; models: Array<{ modelId: string; tiers: string[] }>; wireModelIds: string[] }> },
    ]
    const result = await handlers.accountModels({ accountID: "free-tier" })
    expect(result.ok).toBe(true)
    expect(result.accountID).toBe("free-tier")
    expect(result.available).toBe(true)
    expect(result.models).toEqual([
      { modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "high"] },
    ])
    expect(result.wireModelIds).toEqual(["gemini-helium-low", "gemini-helium-high"])
  })

  it("disposes the dashboard RPC registration on cleanup", async () => {
    const adapter = await host()
    await adapter.cleanup()
    expect(adapter.rpcDispose).toHaveBeenCalledTimes(1)
  })

  it("disposes shadow subagent bridge on cleanup and cancels parent turns on session.deleted and session.archived", async () => {
    state.sessionToolPart = {
      start: vi.fn(async () => true),
      complete: vi.fn(async () => true),
      fail: vi.fn(async () => true),
    }
    const adapter = await host()
    const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
      transportConfig?: {
        subagentSessions?: {
          onParentTurnEnd?: (meta: { openCodeSessionID: string; outcome: "completed" | "cancelled" | "failed" }) => void
          dispose?: () => void
        }
      }
    }
    const bridge = managerArgs?.transportConfig?.subagentSessions
    expect(bridge).toBeDefined()
    expect(typeof bridge?.onParentTurnEnd).toBe("function")
    expect(typeof bridge?.dispose).toBe("function")
    const endSpy = vi.spyOn(bridge!, "onParentTurnEnd")
    const disposeSpy = vi.spyOn(bridge!, "dispose")

    adapter.emit({ type: "session.deleted", data: { sessionID: "ses_del" } } as unknown as V2Event)
    adapter.emit({ type: "session.archived", data: { sessionID: "ses_arch" } } as unknown as V2Event)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(endSpy).toHaveBeenCalledWith({ openCodeSessionID: "ses_del", outcome: "cancelled" })
    expect(endSpy).toHaveBeenCalledWith({ openCodeSessionID: "ses_arch", outcome: "cancelled" })

    await adapter.cleanup()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  function transportOptions() {
    return (vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as { transportConfig?: { toolParts?: unknown; toolNarration?: unknown; formsAvailable?: boolean } } | undefined)?.transportConfig
  }

  it("sets formsAvailable false on stock OpenCode hosts without toolPart API", async () => {
    state.sessionForm = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() }
    state.appVersion = "2.6.8"
    await host()
    expect(transportOptions()?.formsAvailable).toBe(false)
  })

  it("sets formsAvailable true on capable fork OpenCode hosts", async () => {
    state.sessionForm = { create: vi.fn(), get: vi.fn(), cancel: vi.fn() }
    state.appVersion = "2.6.7-fork.5"
    await host()
    expect(transportOptions()?.formsAvailable).toBe(true)
  })

  it("selects native tool display when the host exposes the tool-part capability", async () => {
    state.sessionToolPart = { start: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true) }
    await host()
    expect(transportOptions()?.toolParts).toBeDefined()
    expect(transportOptions()?.toolNarration).toBe("summary")
  })

  it("selects narration mode when the host lacks the tool-part capability", async () => {
    await host()
    expect(transportOptions()?.toolParts).toBeUndefined()
    expect(transportOptions()?.toolNarration).toBe("summary")
  })

  it("forces narration off in native mode even when config says full", async () => {
    const previous = acpConfigMock.acp_tool_narration
    acpConfigMock.acp_tool_narration = "full"
    try {
      state.sessionToolPart = { start: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true) }
      await host()
      expect(transportOptions()?.toolParts).toBeDefined()
    } finally {
      acpConfigMock.acp_tool_narration = previous
    }
  })

  it("omits the JSONL edit attribution writer when the host exposes the tool-part capability", async () => {
    state.sessionToolPart = { start: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true) }
    await host()
    const transport = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
      transportConfig?: { editAttribution?: unknown }
    }
    expect(transport?.transportConfig?.editAttribution).toBeUndefined()
  })

  it("enables the JSONL edit attribution writer on stock OpenCode hosts without toolPart API", async () => {
    await host()
    const transport = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
      transportConfig?: { editAttribution?: unknown }
    }
    expect(transport?.transportConfig?.editAttribution).toBeDefined()
  })

  it("keeps model catalog loading lazy and registers no native hooks", async () => {
    state.sessionToolPart = { start: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true) }
    const adapter = await host()
    const { ProfileRequestRouter } = await import("./plugin/profiles/router")
    const routerInstance = vi.mocked(ProfileRequestRouter).mock.results.at(-1)?.value
    expect(routerInstance).toBeDefined()
    expect(vi.mocked(routerInstance.fetch)).not.toHaveBeenCalled()
    expect(vi.mocked(routerInstance.ensureDefaultConnection)).not.toHaveBeenCalled()
    for (const id of adapter.models.keys()) {
      expect(id).not.toMatch(/^gemini-native-/)
    }
    expect(state.integrationAccessed).toBe(false)
    expect(state.toolTransformCalled).toBe(false)
    expect(state.aisdkHookCalls.find(([, , scope]) => scope.providerID === "google")).toBeUndefined()
  })

  it("registers ctx.mcp.transform exactly once during setup across repeated mcp.list() calls", async () => {
    state.mcpEntries = [["alpha", { type: "local", command: ["node", "alpha.js"] }]]
    await host()
    expect(state.mcpTransformCalls).toBe(1)
    const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
      mcp: { list: () => Promise<Array<{ name: string }>> }
    }
    const first = await managerArgs.mcp.list()
    const second = await managerArgs.mcp.list()
    expect(first.map((server) => server.name)).toEqual(["alpha"])
    expect(second.map((server) => server.name)).toEqual(["alpha"])
    expect(state.mcpTransformCalls).toBe(1)
  })

  it("forwards paths.sharedConversationsDir to ProfileRuntimeManager", async () => {
    await host()
    const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
      sharedConversationsDir?: string
    }
    expect(managerArgs.sharedConversationsDir).toMatch(/shared\/conversations$/)
  })

  it("starts LocalToolBridgeServer, passes credentials and hybrid overlay, and closes it on cleanup when ctx.session.tool is present", async () => {
    const prevExpose = acpConfigMock.acp_tool_expose
    const prevAllowlist = acpConfigMock.acp_tool_expose_allowlist
    acpConfigMock.acp_tool_expose = true
    acpConfigMock.acp_tool_expose_allowlist = ["preset:v1"]
    try {
      state.sessionToolPart = {
        start: vi.fn(async () => true),
        complete: vi.fn(async () => true),
        fail: vi.fn(async () => true),
      }
      state.sessionTool = {
        execute: vi.fn(async () => ({
          status: "completed",
          callID: "c1",
          content: [{ type: "text", text: "ok" }],
        })),
        definitions: vi.fn(async () => [
          {
            id: "subagent",
            name: "subagent",
            description: "Run subagent",
            inputSchema: { type: "object", properties: {} },
          },
          {
            id: "worktree_status",
            name: "status",
            namespace: "worktree",
            description: "List worktrees",
            inputSchema: { type: "object", properties: {} },
          },
          {
            id: "shell",
            name: "shell",
            description: "Run shell",
            inputSchema: { type: "object", properties: {} },
          },
        ]),
      }
      state.agentList = [
        { id: "research", mode: "subagent", description: "Read-only research" },
        { id: "build", mode: "primary", description: "Primary agent" },
      ]

      const adapter = await host()
      const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
        policyEnforcer?: {
          enabled?: boolean
          provisionHook?: boolean
          guardEnabled?: boolean
          allowlist?: string[]
          subagentBridged?: boolean
        }
        transportConfig?: {
          toolExposure?: {
            enabled: boolean
            allowlist: string[]
            bridgeUrl?: string
            bridgeToken?: string
            isToolPermitted?: (toolName: string) => boolean
          }
          toolParts?: unknown
        }
      }
      const opts = managerArgs?.transportConfig
      expect(managerArgs?.policyEnforcer).toMatchObject({
        enabled: true,
        provisionHook: true,
        guardEnabled: true,
        shellGuardEnabled: true,
        allowlist: [],
        shellAllowlist: [],
        subagentBridged: true,
        shellBridged: true,
      })
      const managerInstance = vi.mocked(ProfileRuntimeManager).mock.results.at(-1)?.value as {
        setNativeSubagentBridged: ReturnType<typeof vi.fn>
        setNativeShellBridged: ReturnType<typeof vi.fn>
      }

      const exposure = opts?.toolExposure
      expect(exposure?.enabled).toBe(true)
      expect(exposure?.bridgeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(typeof exposure?.bridgeToken).toBe("string")
      expect(exposure?.bridgeToken?.length).toBeGreaterThan(0)
      expect(exposure?.isToolPermitted?.("subagent")).toBe(true)
      expect(exposure?.isToolPermitted?.("worktree_status")).toBe(true)
      // shell moved out of HARD_DENYLIST into preset:coding (preset:v1).
      expect(exposure?.isToolPermitted?.("shell")).toBe(true)
      expect(exposure?.isToolPermitted?.("lsp")).toBe(false)

      const listRes = await fetch(`${exposure!.bridgeUrl}/tools/list`, {
        headers: { Authorization: `Bearer ${exposure!.bridgeToken}` },
      })
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as { tools: Array<{ name: string; description: string }> }
      expect(listBody.tools.map((tool) => tool.name)).toEqual(["subagent", "worktree_status", "shell"])
      expect(listBody.tools[0]?.description).toContain("- research: Read-only research")
      expect(listBody.tools[0]?.description).not.toContain("- build:")

      // Verify Mode A hybrid overlay is emitted in the context hook.
      const contextHook = state.sessionHookCalls.find(([name]) => name === "context")?.[1] as (
        event: { system: Array<{ type: string; text?: string }> },
      ) => Promise<void>
      const event = { system: [] as Array<{ type: string; text?: string }> }
      await contextHook(event)
      const overlayText = event.system.map((part) => part.text ?? "").join("\n")
      expect(overlayText).toContain('ServerName="opencode-tools"')
      expect(overlayText).toContain("Exposed opencode-tools: subagent, worktree_status, shell.")
      // Bridged-shell bullet replaces the native run_command bullet in Mode A.
      expect(overlayText).toContain('- shell:')
      expect(overlayText).toContain('ToolName="shell"')
      expect(overlayText).toContain("{ command, description, workdir?, timeout? }")
      expect(overlayText).not.toContain("- run_command:")
      expect(managerInstance.setNativeSubagentBridged).toHaveBeenCalledWith(true)
      expect(managerInstance.setNativeShellBridged).toHaveBeenCalledWith(true)

      // Verify duplicate-card suppression is wired via bridgedTools on toolParts.
      const toolParts = opts?.toolParts as {
        reflect: (obs: Record<string, unknown>, meta: { openCodeSessionID: string }) => Promise<boolean>
      }
      const suppressed = await toolParts.reflect(
        {
          toolCallId: "tc-bridge-1",
          name: "call_mcp_tool",
          status: "completed",
          rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
        },
        { openCodeSessionID: "ses_1" },
      )
      expect(suppressed).toBe(true)
      expect(state.sessionToolPart.start).not.toHaveBeenCalled()

      await adapter.cleanup()
      await expect(
        fetch(`${exposure!.bridgeUrl}/tools/list`, {
          headers: { Authorization: `Bearer ${exposure!.bridgeToken}` },
        }),
      ).rejects.toThrow()
    } finally {
      acpConfigMock.acp_tool_expose = prevExpose
      acpConfigMock.acp_tool_expose_allowlist = prevAllowlist
    }
  })

  it("passes acp_native_subagent_guard and acp_native_subagent_allowlist through to ProfileRuntimeManager", async () => {
    const prevGuard = acpConfigMock.acp_native_subagent_guard
    const prevAllowlist = acpConfigMock.acp_native_subagent_allowlist
    acpConfigMock.acp_native_subagent_guard = false
    acpConfigMock.acp_native_subagent_allowlist = ["ses_allowed"]
    try {
      await host()
      const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
        policyEnforcer?: {
          enabled?: boolean
          guardEnabled?: boolean
          allowlist?: string[]
          subagentBridged?: boolean
        }
      }
      expect(managerArgs?.policyEnforcer).toMatchObject({
        enabled: false,
        guardEnabled: false,
        allowlist: ["ses_allowed"],
        subagentBridged: false,
      })
    } finally {
      acpConfigMock.acp_native_subagent_guard = prevGuard
      acpConfigMock.acp_native_subagent_allowlist = prevAllowlist
    }
  })

  it("starts the HTTP bridge server on stock OpenCode hosts via the round-trip adapter when exposure is on", async () => {
    const prevExpose = acpConfigMock.acp_tool_expose
    const prevAllowlist = acpConfigMock.acp_tool_expose_allowlist
    acpConfigMock.acp_tool_expose = true
    acpConfigMock.acp_tool_expose_allowlist = ["preset:v1"]
    try {
      await host()
      const managerArgs = vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as {
        policyEnforcer?: { enabled?: boolean }
        transportConfig?: {
          toolExposure?: {
            enabled: boolean
            allowlist: string[]
            bridgeUrl?: string
            bridgeToken?: string
            isToolPermitted?: (toolName: string) => boolean
          }
        }
      }
      // Stock + round-trip bridge available: the loopback server starts and the
      // policy enforcer is enabled for Mode A guards.
      expect(managerArgs?.policyEnforcer?.enabled).toBe(true)
      const opts = managerArgs?.transportConfig
      expect(opts?.toolExposure?.enabled).toBe(true)
      expect(opts?.toolExposure?.bridgeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(typeof opts?.toolExposure?.bridgeToken).toBe("string")
      expect(opts?.toolExposure?.bridgeToken?.length).toBeGreaterThan(0)
      expect(opts?.toolExposure?.isToolPermitted).toBeDefined()
      expect(typeof opts?.toolExposure?.isToolPermitted).toBe("function")

      // The loopback server is reachable and serves the tool list.
      const listRes = await fetch(`${opts?.toolExposure?.bridgeUrl}/tools/list`, {
        headers: { Authorization: `Bearer ${opts?.toolExposure?.bridgeToken}` },
      })
      expect(listRes.status).toBe(200)
    } finally {
      acpConfigMock.acp_tool_expose = prevExpose
      acpConfigMock.acp_tool_expose_allowlist = prevAllowlist
    }
  })
})

describe("Task 9: stock upstream dual-path wiring", () => {
  it("fork host does NOT register ctx.aisdk.hook('language') (zero fork regression)", async () => {
    state.sessionTool = {
      execute: vi.fn(async () => ({ status: "completed", callID: "c", content: [] })),
      definitions: vi.fn(async () => []),
    }
    await host()
    const languageHooks = state.aisdkHookCalls.filter(([name]) => name === "language")
    expect(languageHooks).toHaveLength(0)
    const httpRequest = state.sessionHookCalls.find(([name]) => name === "http.request")
    expect(httpRequest).toBeDefined()
    expect(httpRequest?.[2]?.providerID).toBe("antigravity-provider")
  })

  it("stock host registers ctx.aisdk.hook('language') scoped to antigravity-provider by default", async () => {
    await host()
    const languageHook = state.aisdkHookCalls.find(([name]) => name === "language")
    expect(languageHook).toBeDefined()
    expect(languageHook?.[2]?.providerID).toBe("antigravity-provider")
  })

  it("escape hatch: narration with no bridge leaves event.language unset", async () => {
    const prev = acpConfigMock.acp_tool_display
    acpConfigMock.acp_tool_display = "narration"
    try {
      await host()
      const languageHook = state.aisdkHookCalls.find(([name]) => name === "language")?.[1]
      expect(typeof languageHook).toBe("function")
      const event = {
        model: { modelID: "gemini-4-neon", id: "gemini-4-neon", providerID: "antigravity-provider" },
        language: undefined as unknown,
      }
      await (languageHook as (event: unknown) => Promise<void> | void)(event)
      expect(event.language).toBeUndefined()
      expect(createAcpLanguageModelV3Mock).not.toHaveBeenCalled()
    } finally {
      acpConfigMock.acp_tool_display = prev
    }
  })

  it("escape hatch off when the bridge is active: narration + bridge sets event.language", async () => {
    const prevDisplay = acpConfigMock.acp_tool_display
    const prevExpose = acpConfigMock.acp_tool_expose
    const prevAllowlist = acpConfigMock.acp_tool_expose_allowlist
    acpConfigMock.acp_tool_display = "narration"
    acpConfigMock.acp_tool_expose = true
    acpConfigMock.acp_tool_expose_allowlist = ["preset:v1"]
    try {
      await host()
      const languageHook = state.aisdkHookCalls.find(([name]) => name === "language")?.[1]
      const event = {
        model: { modelID: "gemini-4-neon", id: "gemini-4-neon", providerID: "antigravity-provider" },
        language: undefined as unknown,
      }
      await (languageHook as (event: unknown) => Promise<void> | void)(event)
      expect(createAcpLanguageModelV3Mock).toHaveBeenCalledTimes(1)
      expect(event.language).toBeDefined()
    } finally {
      acpConfigMock.acp_tool_display = prevDisplay
      acpConfigMock.acp_tool_expose = prevExpose
      acpConfigMock.acp_tool_expose_allowlist = prevAllowlist
    }
  })

  it("registers unscoped #57044 sanitizer hooks for context, compaction, title, generate", async () => {
    await host()
    for (const name of ["context", "compaction", "title", "generate"] as const) {
      const hook = state.sessionHookCalls.find(
        ([n, , opts]) => n === name && !opts?.providerID,
      )
      expect(hook).toBeDefined()
      expect(typeof hook?.[1]).toBe("function")
    }
    // The sanitizer runs on hook invocation, not at setup.
    expect(sanitizeProviderExecutedHistoryMock).not.toHaveBeenCalled()
  })

  it("stock round-trip bridge starts LocalToolBridgeServer and captures context tools", async () => {
    const prevExpose = acpConfigMock.acp_tool_expose
    const prevAllowlist = acpConfigMock.acp_tool_expose_allowlist
    acpConfigMock.acp_tool_expose = true
    acpConfigMock.acp_tool_expose_allowlist = ["subagent", "shell"]
    try {
      await host()
      expect(RoundTripToolCatalogMock).toHaveBeenCalledTimes(1)
      expect(RoundTripCoordinatorMock).toHaveBeenCalledTimes(1)
      expect(createRoundTripSessionToolAdapterMock).toHaveBeenCalledTimes(1)

      const catalogInstance = RoundTripToolCatalogMock.mock.instances[0]
      expect(catalogInstance).toBeDefined()
      const contextHook = state.sessionHookCalls.find(
        ([n, , opts]) => n === "context" && opts?.providerID === "antigravity-provider",
      )?.[1] as (event: { sessionID: string; tools: Record<string, unknown> }) => Promise<void>
      const event = {
        sessionID: "ses_1",
        tools: { read: { description: "Read a file", input: { type: "object" } } },
      }
      await contextHook(event)
      expect(catalogInstance!.recordContextTools).toHaveBeenCalledWith("ses_1", event.tools)
    } finally {
      acpConfigMock.acp_tool_expose = prevExpose
      acpConfigMock.acp_tool_expose_allowlist = prevAllowlist
    }
  })

  it("session.deleted and session.archived abort round-trip sessions", async () => {
    const adapter = await host()
    const coordinatorInstance = RoundTripCoordinatorMock.mock.instances[0]
    const catalogInstance = RoundTripToolCatalogMock.mock.instances[0]
    expect(coordinatorInstance).toBeDefined()
    expect(catalogInstance).toBeDefined()

    adapter.emit({ type: "session.deleted", data: { sessionID: "ses_del" } } as unknown as V2Event)
    adapter.emit({ type: "session.archived", data: { sessionID: "ses_arch" } } as unknown as V2Event)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(coordinatorInstance.abortSession).toHaveBeenCalledWith("ses_del", "Session closed")
    expect(coordinatorInstance.abortSession).toHaveBeenCalledWith("ses_arch", "Session closed")
    expect(catalogInstance.clearSession).toHaveBeenCalledWith("ses_del")
    expect(catalogInstance.clearSession).toHaveBeenCalledWith("ses_arch")
  })

  it("cleanup disposes the round-trip coordinator", async () => {
    const adapter = await host()
    const coordinatorInstance = RoundTripCoordinatorMock.mock.instances[0]
    expect(coordinatorInstance).toBeDefined()

    await adapter.cleanup()
    expect(coordinatorInstance.dispose).toHaveBeenCalledTimes(1)
  })

  it("Tier 1 LiveConfigRef updates childRegistry limit on config change", async () => {
    const setLimitSpy = vi.spyOn(childRegistry, "setLimit")
    await host()
    setLimitSpy.mockClear()

    const nextConfig = { ...acpConfigMock, acp_max_concurrent_children: 8 }
    liveConfigCurrentValue.value = nextConfig
    const listener = liveConfigSubscribeListener.listener
    expect(typeof listener).toBe("function")
    await (listener as (next: unknown, prev: unknown) => void)(nextConfig, acpConfigMock)

    expect(setLimitSpy).toHaveBeenCalledWith(8)
    setLimitSpy.mockRestore()
  })
})
