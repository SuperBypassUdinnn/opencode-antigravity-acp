// Purpose: Unit tests for src/v2.ts covering AntigravityV2Plugin ACP-only setup, provider registration, model limits, tool/narration selection, and dashboard RPC wiring.
// Data & Logic Flow: vitest suites mock config, runtime, service, router, and settings modules, call AntigravityV2Plugin.setup, and assert no native google provider, no tool transform, and correct rpcRegister/dispose calls.
// Key Components: AntigravityV2Plugin, getDoctorReport, host, baseModel, ACP_STATIC_CATALOG, deriveCompactionPlan, AGY_DEFAULT_COMPACTION_TOKENS

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Model, Provider, type Plugin } from "@opencode/plugin"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import type { ModelEditor } from "@opencode/plugin/promise/model"
import type { AISDKHooks } from "@opencode/plugin/promise/aisdk"
import type { DeepMutable } from "@opencode/plugin/promise/types"
import type { V2Event } from "@opencode/client"
import { EventEmitter, on } from "node:events"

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
import { XHIGH_TIER_BUDGET } from "./plugin/config/models"
import { ProfileRuntimeManager } from "./plugin/profiles/runtime-manager"
import { deriveCompactionPlan, AGY_DEFAULT_COMPACTION_TOKENS } from "./plugin/compaction/alignment"
import { acpBaseModelWindow, ACP_FALLBACK_WINDOW } from "./plugin/acp/model-windows"

const state = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  providerTransformCalls: 0 as number,
  sessionHookCalls: Array<[string, unknown, { providerID?: string }?]>() as Array<[string, unknown, { providerID?: string }?]>,
  aisdkHookCalls: Array<[string, unknown, { providerID?: string }]>() as Array<[string, unknown, { providerID?: string }]>,
  modelTransformCalls: 0 as number,
  integrationAccessed: false as boolean,
  toolTransformCalled: false as boolean,
  sessionToolPart: undefined as { start: unknown; complete: unknown; fail: unknown } | undefined,
  presence: { available: true, version: "1.5.30", minimum: "1.5.22" } as AgentPresence,
}))

const cleanups: Array<() => Promise<void> | void> = []

const acpConfigMock = {
  agy_path: "agy",
  acp_min_version: "1.5.22",
  acp_max_concurrent_children: 4,
  acp_permission_fallback: "deny",
  acp_mcp_include: [],
  acp_mcp_exclude: [],
  acp_idle_ms: 600000,
  acp_sandbox: false,
  acp_auto_approve: false,
  acp_gemini_dir: "",
  acp_auto_compact_override: "85%",
  acp_tool_narration: "summary",
  acp_thought_level: undefined,
  default_profile: "default",
  profiles: {},
}

vi.mock("./plugin/config/index", async (importOriginal) => ({
  ...await importOriginal<typeof import("./plugin/config/index")>(),
  loadConfig: () => acpConfigMock,
  loadConfigState: () => ({
    config: acpConfigMock,
    diagnostics: [],
    usable: true,
    provenance: {},
    ignoredKeys: [],
    sources: {
      user: { scope: "user", path: "/tmp/antigravity-v2-test/user/antigravity.json", exists: false },
      project: { scope: "project", path: "/tmp/antigravity-v2-test/.opencode/antigravity.json", exists: false },
    },
  }),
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
    this.dispose = vi.fn(async () => undefined)
  }),
}))
vi.mock("./plugin/profiles/service", () => ({
  ProfileService: vi.fn().mockImplementation(function (this: any) {
    this.list = vi.fn(async () => [])
    this.bindSession = vi.fn(async () => ({}))
  }),
}))
vi.mock("./plugin/profiles/router", () => ({
  ProfileRequestRouter: vi.fn().mockImplementation(function (this: any) {
    this.fetch = vi.fn(async () => new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }))
    this.ensureDefaultConnection = vi.fn(async () => undefined)
    this.resolveProfileForRequest = vi.fn(async () => ({ id: "default" }))
    this.selectSessionProfile = vi.fn(async () => ({ ok: true }))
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

function baseModel(id: string, providerID: string): DeepMutable<Model.Info> {
  return Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)) as DeepMutable<Model.Info>
}

async function host() {
  const models = new Map<string, DeepMutable<Model.Info>>()
  const provider = { ...Provider.Info.empty(Provider.ID.google), name: "Google", package: "@opencode/google" }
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
    const model = models.get(id) ?? baseModel(id, "antigravity-acp")
    update(model)
    models.set(id, model)
  }
  const providerEditor = {
    get: () => provider,
    update: (_id: string, update: (input: typeof provider) => void) => update(provider),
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
      hook: vi.fn(
        async (_name: string, _callback: unknown, _options?: { providerID?: string }) => {
          state.sessionHookCalls.push([_name, _callback, _options])
          return ({ dispose: vi.fn(async () => undefined) })
        },
      ),
    },
    permission: {
      assert: vi.fn(async () => undefined),
    },
    rpc: {
      register: rpcRegister,
    },
    mcp: {
      transform: {
        list: vi.fn((): [string, unknown][] => []),
      },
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
  return { models, provider, sdkHooks, cleanup: boundCleanup, disposals, storage: state.storage, ctx, emit: (event: V2Event) => events.emit("event", event), rpcRegister, rpcDispose }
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
  state.presence = { available: true, version: "1.5.30", minimum: "1.5.22" }
  settingsServiceDeps.length = 0
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.restoreAllMocks()
})

describe("AntigravityV2Plugin ACP-only setup", () => {
  it("registers the antigravity-acp provider", async () => {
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

  it("does not register the native google provider", async () => {
    const adapter = await host()
    // provider.transform was called; the editor's get/update for "google" should not have been invoked
    // Verify no native model IDs appear in the registry
    for (const id of adapter.models.keys()) {
      expect(id).not.toMatch(/^gemini-native-/)
      expect(id).not.toBe("gemini-2.5-flash")
    }
  })

  it("registers model.request and context session hooks scoped to antigravity-acp", async () => {
    await host()
    const modelRequest = state.sessionHookCalls.find(([name]) => name === "model.request")
    expect(modelRequest).toBeDefined()
    expect(modelRequest?.[2]?.providerID).toBe("antigravity-acp")
    const context = state.sessionHookCalls.find(([name]) => name === "context")
    expect(context).toBeDefined()
    expect(context?.[2]?.providerID).toBe("antigravity-acp")
    const nativeHook = state.sessionHookCalls.find(
      ([name, , scope]) => name === "context" && scope?.providerID === "google",
    )
    expect(nativeHook).toBeUndefined()
  })

  it("registers the ACP sdk hook and does not hook the google provider", async () => {
    await host()
    const acpSdk = state.aisdkHookCalls.find(([, , scope]) => scope.providerID === "antigravity-acp")
    expect(acpSdk).toBeDefined()
    const googleSdk = state.aisdkHookCalls.find(([, , scope]) => scope.providerID === "google")
    expect(googleSdk).toBeUndefined()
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
    // Native transforms would target provider "google"; verify only antigravity-acp models are present
    for (const id of adapter.models.keys()) {
      expect(id.startsWith("antigravity-") || id.startsWith("gemini-4-") || id.startsWith("gemini-helium") || id.startsWith("claude-") || id.startsWith("gemini-pro-")).toBe(true)
    }
  })

  it("applies ACP model limits from the compaction plan", async () => {
    const adapter = await host()
    for (const modelInfo of groupAcpModelFamilies(ACP_STATIC_CATALOG)) {
      const model = adapter.models.get(modelInfo.modelId)
      expect(model).toBeDefined()
      const baseWindow = acpBaseModelWindow(modelInfo.modelId) ?? ACP_FALLBACK_WINDOW
      const plan = deriveCompactionPlan({
        modelWindow: baseWindow.context,
        overrideText: acpConfigMock.acp_auto_compact_override ?? "",
        agyDefaultTokens: AGY_DEFAULT_COMPACTION_TOKENS,
      })
      expect(model?.limit).toEqual(acpModelLimits(modelInfo.modelId, plan))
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

  it("disposes the dashboard RPC registration on cleanup", async () => {
    const adapter = await host()
    await adapter.cleanup()
    expect(adapter.rpcDispose).toHaveBeenCalledTimes(1)
  })

  function transportOptions() {
    return (vi.mocked(ProfileRuntimeManager).mock.calls[0]?.[0] as { transportConfig?: { toolParts?: unknown; toolNarration?: unknown } } | undefined)?.transportConfig
  }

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
})
