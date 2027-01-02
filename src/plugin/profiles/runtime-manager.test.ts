// Purpose: Unit tests for src/plugin/profiles/runtime-manager.ts covering lazy stack creation, profile spawn env, child registry limits, session/profile clearing, and compaction override stack recreation.
// Data & Logic Flow: vitest suites use fake agy and assert one stack per profile, HOME/profile env, blocked variable removal, registry concurrency, stored record clearing on override change, and per-profile isolation.
// Key Components: ProfileRuntimeManager, ProfileStack, makeManager, stackInfo

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpModelInfo } from "../acp/types"
import type { AcpTransportConfig, TurnLiveConfig } from "../acp/transport"
import { AcpTransport } from "../acp/transport"
import type { AcpRuntime } from "../acp/runtime"
import { createFakeAgy } from "../acp/testing/fake-agy"
import { AcpConnection, type SpawnAcpProcess } from "../acp/connection"
import { ChildRegistry } from "../acp/child-registry"
import { createOpencodeSessionStore } from "../acp/host/opencode-session-store"
import { buildProfileEnvironment, buildProfileRuntimeEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { createSessionProfileStore } from "./store"
import type { ProfileInfo } from "./service"
import { AUX_PERMISSIONS_DENY } from "../acp/aux-guard"
import { ProfileRuntimeManager, type ProfileStack } from "./runtime-manager"
import { createDeidActivation } from "../deid/activation"

vi.mock("../deid/activation", () => ({
  createDeidActivation: vi.fn((opts: { integrationEnabled: boolean; mode: "partial" | "strict" }) => {
    if (!opts.integrationEnabled) {
      return null
    }
    return {
      transformInbound: vi.fn((u: unknown) => u),
      transformOutbound: vi.fn((sp: unknown, c: unknown) => ({ systemPrompt: sp, contents: c })),
      maskText: vi.fn((text: string) => text),
      postTurn: vi.fn(),
      capabilities: vi.fn(() => ({ outboundMask: true, inboundDisplay: true, toolArgRestore: true, toolResultMask: true })),
    }
  }),
}))

const roots: string[] = []
let savedXdgDataHome: string | undefined

function restoreXdgDataHome(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.XDG_DATA_HOME
  } else {
    process.env.XDG_DATA_HOME = previous
  }
}

beforeEach(() => {
  savedXdgDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = makeRoot()
})

afterEach(() => {
  restoreXdgDataHome(savedXdgDataHome)
  savedXdgDataHome = undefined
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-runtime-manager-test-"))
  roots.push(root)
  return root
}

const baseConfig: AcpTransportConfig = {
  agyPath: "agy",
  minVersion: "1.5.22",
  sandbox: false,
  idleMs: 5000,
  permissionFallback: "deny",
  autoApprove: false,
  mcpScope: "inherit",
  geminiDir: "",
  disableTelemetry: false,
  maxConcurrentChildren: 4,
  acpDeidIntegration: false,
}

function profile(id: string, home: string): ProfileInfo {
  return { id, home, builtin: id === "default", ownership: id === "default" ? "builtin" : "plugin", currentDefault: id === "default" }
}

function makeManager(overrides: {
  registry?: ChildRegistry
  spawnProcess?: SpawnAcpProcess
  baseEnv?: NodeJS.ProcessEnv
  blockedVariables?: readonly string[]
  transportConfig?: Partial<AcpTransportConfig>
  resolveTurnConfig?: () => TurnLiveConfig
  sharedConversationsDir?: string
  builtinProfileID?: string | (() => string)
  policyEnforcer?: {
    enabled?: boolean
    provisionHook?: boolean
    guardEnabled?: boolean
    shellGuardEnabled?: boolean
    allowlist?: readonly string[]
    shellAllowlist?: readonly string[]
    subagentBridged?: boolean
    shellBridged?: boolean
  }
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  onAvailableModels?: (profileID: string, models: readonly AcpModelInfo[]) => void
  onMcpMirrorEvent?: (event: {
    kind: "ignored-entry" | "cleanup" | "custom-root-warning"
    message: string
    entry?: string
    status?: string
  }) => void
  onSessionCleared?: (sessionID: string, scope: "all" | "primary" | "title" | "compaction" | "generate") => void
} = {}): {
  manager: ProfileRuntimeManager
  storage: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void>; remove: (key: string) => Promise<void> }
  rawStorage: Map<string, unknown>
  sharedConversationsDir: string
  sessionBindings: ReturnType<typeof createSessionProfileStore>
  registry: ChildRegistry
  getSpawnCount: () => number
  getSpawnedEnvs: () => NodeJS.ProcessEnv[]
  getSpawnedArgs: () => string[][]
  spawnedFakes: ReturnType<typeof createFakeAgy>[]
} {
  const storage = new Map<string, unknown>()
  const sharedConversationsDir = overrides.sharedConversationsDir ?? join(makeRoot(), "shared", "conversations")
  const opencodeStorage = {
    get: (key: string) => Promise.resolve(storage.get(key)),
    set: (key: string, value: unknown) => { storage.set(key, value); return Promise.resolve() },
    remove: (key: string) => { storage.delete(key); return Promise.resolve() },
  }
  const sessionBindings = createSessionProfileStore({
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => { storage.set(key, value); return Promise.resolve() },
    remove: async (key: string) => { storage.delete(key); return Promise.resolve() },
  })
  const registry = overrides.registry ?? new ChildRegistry(4)
  let spawnCount = 0
  const spawnedFakes: ReturnType<typeof createFakeAgy>[] = []
  const spawnedEnvs: NodeJS.ProcessEnv[] = []
  const spawnedArgs: string[][] = []
  const spawnProcess: SpawnAcpProcess = overrides.spawnProcess ?? ((opts) => {
    spawnCount += 1
    spawnedEnvs.push(opts.env ?? {})
    spawnedArgs.push(opts.args ?? [])
    const fake = createFakeAgy("catalog")
    spawnedFakes.push(fake)
    return fake
  })
  const manager = new ProfileRuntimeManager({
    sessionBindings,
    storage: opencodeStorage,
    transportConfig: { ...baseConfig, ...overrides.transportConfig },
    cwd: makeRoot(),
    spawnProcess,
    registry,
    baseEnv: overrides.baseEnv,
    blockedVariables: overrides.blockedVariables,
    sharedConversationsDir,
    builtinProfileID: overrides.builtinProfileID ?? "system",
    buildProfileRuntimeEnvironment,
    ...(overrides.policyEnforcer !== undefined ? { policyEnforcer: overrides.policyEnforcer } : {}),
    onDiagnostic: overrides.onDiagnostic,
    ...(overrides.onAvailableModels !== undefined ? { onAvailableModels: overrides.onAvailableModels } : {}),
    ...(overrides.onMcpMirrorEvent !== undefined ? { onMcpMirrorEvent: overrides.onMcpMirrorEvent } : {}),
    ...(overrides.onSessionCleared !== undefined ? { onSessionCleared: overrides.onSessionCleared } : {}),
    ...(overrides.resolveTurnConfig !== undefined ? { resolveTurnConfig: overrides.resolveTurnConfig } : {}),
  })
  return {
    manager,
    storage: opencodeStorage,
    rawStorage: storage,
    sharedConversationsDir,
    sessionBindings,
    registry,
    getSpawnCount: () => spawnCount,
    getSpawnedEnvs: () => spawnedEnvs,
    getSpawnedArgs: () => spawnedArgs,
    spawnedFakes,
  }
}

function stackInfo(id: string, home: string): ProfileInfo {
  return profile(id, home)
}

function tempProfileHome(): string {
  const home = join(makeRoot(), "home")
  mkdirSync(home, { recursive: true })
  return home
}

describe("ProfileRuntimeManager", () => {
  it("creates one lazy stack per profile without spawning until ensureConnection", async () => {
    const { manager, getSpawnCount, spawnedFakes } = makeManager()
    const a = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    const b = manager.getStack(stackInfo("beta", "/state/profiles/beta/home"))
    const aAgain = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))

    expect(a).toBe(aAgain)
    expect(a).not.toBe(b)
    expect(getSpawnCount()).toBe(0)
    expect(spawnedFakes).toHaveLength(0)
    expect(manager.hasLiveRuntime("alpha")).toBe(false)
    expect(manager.hasLiveTurn("alpha")).toBe(false)
    await manager.dispose()
  })

  it("builds a runtime spawnEnv with real HOME/caches, blocked removed, and profile --gemini-dir", async () => {
    const home = tempProfileHome()
    const { manager, getSpawnedArgs, getSpawnedEnvs } = makeManager({
      baseEnv: {
        PATH: "/bin",
        FOO: "bar",
        HOME: "/real/home",
        XDG_CACHE_HOME: "/real/home/custom-cache",
        GEMINI_API_KEY: "secret",
      },
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    })
    const stack = manager.getStack(stackInfo("alpha", home))
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    const env = getSpawnedEnvs()[0]!
    expect(env.HOME).toBe("/real/home")
    expect(env.REAL_HOME).toBe("/real/home")
    expect(env.FOO).toBe("bar")
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(env.XDG_CACHE_HOME).toBe("/real/home/custom-cache")
    expect(env.UV_CACHE_DIR).toBe("/real/home/custom-cache/uv")
    expect(env.NPM_CONFIG_CACHE).toBe("/real/home/.npm")
    const args = getSpawnedArgs()[0]!
    expect(args).toContain("--gemini-dir")
    expect(args[args.indexOf("--gemini-dir") + 1]).toBe(join(home, ".gemini"))
    await manager.dispose()
  })

  it("hasStoredSession does not spawn a child", async () => {
    const { manager, getSpawnCount } = makeManager()
    const before = getSpawnCount()
    expect(await manager.hasStoredSession("alpha", "ses_1")).toBe(false)
    expect(await manager.hasStoredSession("beta", "ses_1")).toBe(false)
    expect(getSpawnCount()).toBe(before)
    await manager.dispose()
  })

  it("disposal clears children and releases registry slots", async () => {
    const { manager, registry, getSpawnCount } = makeManager()
    const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
    await stack.transport.ensureConnection()
    expect(getSpawnCount()).toBe(1)
    expect(registry.active).toBe(1)
    expect(manager.hasLiveRuntime("alpha")).toBe(true)

    await stack.dispose()
    expect(manager.hasLiveRuntime("alpha")).toBe(false)
    expect(registry.active).toBe(0)
    expect(getSpawnCount()).toBe(1)
  })

  it("applies the global child registry limit across profiles", async () => {
    const registry = new ChildRegistry(1)
    const { manager, getSpawnCount } = makeManager({ registry })
    const stackA = manager.getStack(stackInfo("a", tempProfileHome()))
    const stackB = manager.getStack(stackInfo("b", tempProfileHome()))

    const pA = stackA.transport.ensureConnection()
    await pA
    expect(registry.active).toBe(1)
    const pB = stackB.transport.ensureConnection()
    expect(registry.waiting).toBe(1)

    await stackA.dispose()
    await pB
    expect(registry.active).toBe(1)
    expect(registry.waiting).toBe(0)
    expect(getSpawnCount()).toBe(2)

    await stackB.dispose()
    expect(registry.active).toBe(0)
    await manager.dispose()
    expect(registry.active).toBe(0)
    await manager.dispose()
  })

  it("clears a session's in-memory and persisted mappings on clearSession", async () => {
    const { manager, storage, sessionBindings } = makeManager()
    const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
    await stack.transport.ensureConnection()

    await sessionBindings.set("ses_1", "alpha")
    const record = {
      v: 1 as const,
      keyID: "primary:ses_1",
      openCodeSessionID: "ses_1",
      agySessionID: "agy_1",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    }
    const store = createOpencodeSessionStore(storage, "alpha")
    await store.save(record)
    expect(await manager.hasStoredSession("alpha", "ses_1")).toBe(true)
    expect(await sessionBindings.get("ses_1")).toBe("alpha")

    await manager.clearSession("ses_1")
    expect(await sessionBindings.get("ses_1")).toBeUndefined()
    expect(await manager.hasStoredSession("alpha", "ses_1")).toBe(false)
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })

  it("clears all of a profile's stacks and bindings on clearProfile", async () => {
    const { manager, sessionBindings } = makeManager()
    const home = tempProfileHome()
    const stack = manager.getStack(stackInfo("alpha", home))
    await stack.transport.ensureConnection()
    await sessionBindings.set("ses_1", "alpha")
    await sessionBindings.set("ses_2", "alpha")

    await manager.clearProfile("alpha")
    expect(manager.hasLiveRuntime("alpha")).toBe(false)
    expect(await sessionBindings.get("ses_1")).toBeUndefined()
    expect(await sessionBindings.get("ses_2")).toBeUndefined()
    const fresh = manager.getStack(stackInfo("alpha", home))
    expect(fresh).not.toBe(stack)
    await manager.dispose()
  })

  it("disposes every stack on manager dispose", async () => {
    const { manager } = makeManager()
    const stackA = manager.getStack(stackInfo("a", tempProfileHome()))
    const stackB = manager.getStack(stackInfo("b", tempProfileHome()))
    await stackA.transport.ensureConnection()
    await stackB.transport.ensureConnection()
    expect(manager.hasLiveRuntime("a")).toBe(true)
    expect(manager.hasLiveRuntime("b")).toBe(true)

    await manager.dispose()
    expect(manager.hasLiveRuntime("a")).toBe(false)
    expect(manager.hasLiveRuntime("b")).toBe(false)
  })
})

describe("ProfileRuntimeManager spawn environment", () => {
  it("strips blocked credential variables while keeping real HOME and REAL_HOME", async () => {
    const { manager, getSpawnedEnvs } = makeManager({
      baseEnv: { HOME: "/real/home", PATH: "/bin", AGY_ADC_AUTH: "token" },
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    })
    const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
    await stack.transport.ensureConnection()
    const env = getSpawnedEnvs()[0]!
    expect(env.HOME).toBe("/real/home")
    expect(env.REAL_HOME).toBe("/real/home")
    expect(env.AGY_ADC_AUTH).toBeUndefined()
    expect(env.PATH).toBe("/bin")
    await manager.dispose()
  })

  it("buildProfileEnvironment (login/auth) still pins HOME to the profile home", () => {
    const env = buildProfileEnvironment({
      baseEnv: { HOME: "/real/home", PATH: "/bin", AGY_ADC_AUTH: "token" },
      profileHome: "/state/profiles/alpha/home",
    })
    expect(env.HOME).toBe("/state/profiles/alpha/home")
    expect(env.REAL_HOME).toBe("/real/home")
    expect(env.AGY_ADC_AUTH).toBeUndefined()
    expect(env.PATH).toBe("/bin")
  })

  it("buildProfileRuntimeEnvironment keeps real caches and exposes REAL_HOME", () => {
    const env = buildProfileRuntimeEnvironment({
      baseEnv: { HOME: "/real/home", PATH: "/bin" },
      isDefaultHome: false,
    })
    expect(env.HOME).toBe("/real/home")
    expect(env.REAL_HOME).toBe("/real/home")
    expect(env.XDG_CACHE_HOME).toBe("/real/home/.cache")
    expect(env.UV_CACHE_DIR).toBe("/real/home/.cache/uv")
    expect(env.NPM_CONFIG_CACHE).toBe("/real/home/.npm")
  })
})

describe("ProfileRuntimeManager mcp scope for named profiles (P-20261230-02)", () => {
  // Spike-verified on agy 1.6.4: ACP --gemini-dir redirects state AND credential
  // lookup when file-token storage is pinned, so named profiles keep the real
  // HOME for shells and point --gemini-dir at <profile.home>/.gemini unless
  // acp_gemini_dir is explicitly configured.
  function makeScopeManager(
    transportConfig: Partial<AcpTransportConfig>,
    baseEnv?: NodeJS.ProcessEnv,
  ) {
    return makeManager({ transportConfig, baseEnv })
  }

  it("points --gemini-dir at <profile.home>/.gemini with real HOME for a named profile", async () => {
    const home = tempProfileHome()
    const { manager, getSpawnedArgs, getSpawnedEnvs } = makeScopeManager(
      {
        mcpScope: "managed",
        geminiDir: "",
      } as Partial<AcpTransportConfig>,
      { HOME: "/real/home", PATH: "/bin" },
    )
    const stack = manager.getStack(stackInfo("alpha", home))
    await stack.transport.ensureConnection()
    const args = getSpawnedArgs()[0]!
    expect(args).toContain("--gemini-dir")
    expect(args[args.indexOf("--gemini-dir") + 1]).toBe(join(home, ".gemini"))
    expect(getSpawnedEnvs()[0]!.HOME).toBe("/real/home")
    expect(getSpawnedEnvs()[0]!.REAL_HOME).toBe("/real/home")
    expect(getSpawnedEnvs()[0]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(existsSync(join(home, ".gemini"))).toBe(true)
    await manager.dispose()
  })

  it("derives --gemini-dir <builtinHome>/.gemini and pins file-token storage for the built-in profile under managed scope", async () => {
    const root = mkdtempSync(join(tmpdir(), "ag-scope-managed-"))
    roots.push(root)
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    const builtinHome = tempProfileHome()
    let manager: ProfileRuntimeManager | undefined
    try {
      const { manager: mgr, getSpawnedArgs, getSpawnedEnvs } = makeScopeManager(
        {
          mcpScope: "managed",
          geminiDir: "",
        } as Partial<AcpTransportConfig>,
        { HOME: "/real/home", PATH: "/bin" },
      )
      manager = mgr
      const stack = manager.getStack(stackInfo("default", builtinHome))
      await stack.transport.ensureConnection()
      const args = getSpawnedArgs()[0]!
      expect(args.some((a: string) => a === "--gemini-dir")).toBe(true)
      expect(args[args.indexOf("--gemini-dir") + 1]).toBe(join(builtinHome, ".gemini"))
      expect(getSpawnedEnvs()[0]!.HOME).toBe("/real/home")
      expect(getSpawnedEnvs()[0]!.REAL_HOME).toBe("/real/home")
      expect(getSpawnedEnvs()[0]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    } finally {
      restoreXdgDataHome(previous)
      await manager?.dispose()
    }
  })

  it("keeps legacy unpinned behavior without derived root for a built-in profile with legacyMode: true", async () => {
    const { manager, getSpawnedEnvs, getSpawnedArgs } = makeScopeManager(
      { mcpScope: "managed", geminiDir: "" },
      { HOME: "/real/home", PATH: "/bin" },
    )
    const builtin = manager.getStack({
      ...stackInfo("default", "/real/home"),
      legacyMode: true,
    })
    await builtin.transport.ensureConnection()
    expect(getSpawnedEnvs()[0]!.HOME).toBe("/real/home")
    expect(getSpawnedEnvs()[0]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    const args = getSpawnedArgs()[0]!
    expect(args).toContain("--gemini-dir")
    expect(args[args.indexOf("--gemini-dir") + 1]).toBe(
      join(process.env.XDG_DATA_HOME!, "opencode", "antigravity-provider", "gemini"),
    )
    expect(manager.usesSharedConversations("default")).toBe(false)
    await manager.dispose()
  })

  it("pins file token storage for named and derived built-in spawns, but not legacy built-in", async () => {
    const { manager, getSpawnedEnvs } = makeManager({
      baseEnv: { HOME: "/real/home", PATH: "/bin" },
    })
    const named = manager.getStack(stackInfo("alpha", tempProfileHome()))
    const legacyBuiltin = manager.getStack({
      ...stackInfo("default", "/real/home"),
      legacyMode: true,
    })
    await named.transport.ensureConnection()
    await legacyBuiltin.transport.ensureConnection()
    const envs = getSpawnedEnvs()
    expect(envs[0]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(envs[1]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    await manager.dispose()
  })

  it("respects an explicitly set acp_gemini_dir for a named profile (explicit config beats inherit)", async () => {
    const explicitDir = mkdtempSync(join(tmpdir(), "ag-explicit-gemini-"))
    roots.push(explicitDir)
    const { manager, getSpawnedArgs } = makeScopeManager({
      mcpScope: "custom",
      geminiDir: explicitDir,
    } as Partial<AcpTransportConfig>)
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    await stack.transport.ensureConnection()
    const args = getSpawnedArgs()[0]!
    expect(args).toContain("--gemini-dir")
    expect(args).toContain(explicitDir)
    await manager.dispose()
  })

  it("respects an explicitly set acp_gemini_dir for the builtin default", async () => {
    const explicitDir = mkdtempSync(join(tmpdir(), "ag-explicit-gemini-"))
    roots.push(explicitDir)
    const { manager, getSpawnedArgs } = makeScopeManager({
      mcpScope: "custom",
      geminiDir: explicitDir,
    } as Partial<AcpTransportConfig>)
    const stack = manager.getStack(stackInfo("default", "/real/home"))
    await stack.transport.ensureConnection()
    const args = getSpawnedArgs()[0]!
    expect(args).toContain("--gemini-dir")
    expect(args).toContain(explicitDir)
    await manager.dispose()
  })
})

describe("ProfileRuntimeManager getStackForModel", () => {
  function alphaInfo(home: string): ProfileInfo {
    return {
      id: "alpha",
      home,
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
  }

  it("pins AGY_CLI_AUTO_COMPACT_OVERRIDE to 99% and overrides any inherited host value", async () => {
    const { manager, getSpawnCount, getSpawnedEnvs } = makeManager({
      baseEnv: { PATH: "/bin", AGY_CLI_AUTO_COMPACT_OVERRIDE: "50%" },
    })
    const home = tempProfileHome()
    const stack1 = await manager.getStackForModel(alphaInfo(home), "gemini-4-neon-high")
    const stack2 = await manager.getStackForModel(alphaInfo(home), "gemini-4-neon-high")
    expect(stack1).toBe(stack2)
    await stack1.transport.ensureConnection()
    expect(getSpawnCount()).toBe(1)
    expect(getSpawnedEnvs()[0]!.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("99%")
    await manager.dispose()
  })
})

describe("Deid activation wiring", () => {
  it("injects the activation into the stack when a vault is detected and integration is on", async () => {
    const home = tempProfileHome()
    const { manager } = makeManager({
      transportConfig: { ...baseConfig, acpDeidIntegration: true, acpDeidMode: "partial", mcpScope: "managed", geminiDir: "" },
    })
    const stack = manager.getStack(stackInfo("alpha", home))
    expect(vi.mocked(createDeidActivation)).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationEnabled: true,
        mode: "partial",
        profileHome: home,
        isBuiltin: false,
        mcpScope: "custom",
        explicitGeminiDir: join(home, ".gemini"),
      }),
    )
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })

  it("creates no middleware and writes no bundle when integration is off", async () => {
    const { manager } = makeManager({
      transportConfig: { ...baseConfig, acpDeidIntegration: false },
    })
    const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
    expect(vi.mocked(createDeidActivation)).toHaveBeenCalledWith(
      expect.objectContaining({ integrationEnabled: false }),
    )
    expect(vi.mocked(createDeidActivation)).toHaveReturnedWith(null)
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })

  it("forwards resolved strict media extensions, deny tools, and onDiagnostic into createDeidActivation", async () => {
    const onDiagnostic = vi.fn()
    const { manager } = makeManager({
      onDiagnostic,
      transportConfig: {
        ...baseConfig,
        acpDeidIntegration: true,
        acpDeidMode: "strict",
        acpDeidStrictMediaExtensions: ["png", "svg"],
        acpDeidStrictDenyTools: ["custom_tool"],
        mcpScope: "managed",
        geminiDir: "",
      },
    })
    const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
    expect(vi.mocked(createDeidActivation)).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationEnabled: true,
        mode: "strict",
        onDiagnostic,
        strict: {
          mediaExtensions: ["png", "svg"],
          denyTools: ["custom_tool"],
        },
      }),
    )
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })
})

describe("ProfileRuntimeManager resolveSessionContext", () => {
  it("returns the first matching session context across live stacks in insertion order without spawning", async () => {
    const { manager, getSpawnCount } = makeManager()
    expect(manager.resolveSessionContext("agy_missing")).toBeUndefined()

    const alpha = manager.getStack(stackInfo("alpha", tempProfileHome()))
    const beta = manager.getStack(stackInfo("beta", tempProfileHome()))

    const alphaSpy = vi.spyOn(alpha.runtime, "resolveSessionContext").mockImplementation((id) => {
      if (id === "agy_primary") return { openCodeSessionID: "ses_alpha", isAux: false }
      return undefined
    })
    const betaSpy = vi.spyOn(beta.runtime, "resolveSessionContext").mockImplementation((id) => {
      if (id === "agy_aux") return { openCodeSessionID: "ses_beta", isAux: true }
      if (id === "agy_primary") return { openCodeSessionID: "ses_beta_shadow", isAux: true }
      return undefined
    })

    expect(manager.resolveSessionContext("agy_primary")).toEqual({ openCodeSessionID: "ses_alpha", isAux: false })
    expect(alphaSpy).toHaveBeenCalledWith("agy_primary")
    expect(betaSpy).not.toHaveBeenCalled()

    expect(manager.resolveSessionContext("agy_aux")).toEqual({ openCodeSessionID: "ses_beta", isAux: true })
    expect(manager.resolveSessionContext("agy_unknown")).toBeUndefined()
    expect(getSpawnCount()).toBe(0)

    await manager.dispose()
    expect(manager.resolveSessionContext("agy_primary")).toBeUndefined()
  })

  it("forwards toolExposure credentials into the stack AcpRuntime so opencode-tools is injected on session/new", async () => {
    const bridgeUrl = "http://127.0.0.1:43210"
    const bridgeToken = "secret-manager-token"
    const isToolPermitted = vi.fn(() => true)
    const { manager, spawnedFakes } = makeManager({
      transportConfig: {
        toolExposure: {
          enabled: true,
          allowlist: ["preset:v1"],
          bridgeUrl,
          bridgeToken,
          isToolPermitted,
        },
      },
    })
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    try {
      const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
      const handle = await stack.runtime.startTurn(
        {
          key: { kind: "primary", openCodeSessionID: "ses_mgr_expose" },
          modelId: "gemini-4-neon-high",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        },
        { onUpdate: () => undefined },
      )
      await handle.done
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      const mcpServers = (newSessionSpy.mock.calls[0]?.[2] ?? []) as Array<{
        name: string
        env?: Array<{ name: string; value: string }>
      }>
      const bridge = mcpServers.find((server) => server.name === "opencode-tools")
      expect(bridge).toBeDefined()
      const env = new Map((bridge?.env ?? []).map((entry) => [entry.name, entry.value]))
      expect(env.get("ACP_TOOL_BRIDGE_URL")).toBe(bridgeUrl)
      expect(env.get("ACP_TOOL_BRIDGE_TOKEN")).toBe(bridgeToken)
      expect(spawnedFakes.length).toBeGreaterThan(0)
    } finally {
      newSessionSpy.mockRestore()
      await manager.dispose()
    }
  })
})

describe("ProfileRuntimeManager policy-enforcer wiring (P-20261230-01)", () => {
  function policyStatePath(profileHome: string): string {
    return join(
      profileHome,
      ".gemini",
      "antigravity-cli",
      "plugin_data",
      "policy-enforcer",
      "state.json",
    )
  }

  it("writes per-conversation policy state with allowlist mapping before prompts and updates on Mode A change", async () => {
    const home = tempProfileHome()
    const { manager } = makeManager({
      policyEnforcer: {
        enabled: true,
        provisionHook: false,
        guardEnabled: true,
        allowlist: ["ses_allowed"],
        subagentBridged: true,
      },
    })
    const stack = manager.getStack(stackInfo("alpha", home))
    const handle = await stack.runtime.startTurn(
      {
        key: { kind: "primary", openCodeSessionID: "ses_allowed" },
        modelId: "gemini-4-neon-high",
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
      { onUpdate: () => undefined },
    )
    await handle.done
    const statePath = policyStatePath(home)
    expect(existsSync(statePath)).toBe(true)
    expect(statSync(statePath).mode & 0o777).toBe(0o600)
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      subagentBridged: boolean
      guardEnabled: boolean
      conversations: Record<string, { openCodeSessionID: string; allowNativeInvokeSubagent: boolean }>
    }
    expect(state.subagentBridged).toBe(true)
    expect(state.guardEnabled).toBe(true)
    expect(Object.values(state.conversations)).toEqual([
      { openCodeSessionID: "ses_allowed", allowNativeInvokeSubagent: true, allowNativeRunCommand: false },
    ])
    manager.setNativeSubagentBridged(false)
    const updated = JSON.parse(readFileSync(statePath, "utf8")) as { subagentBridged: boolean }
    expect(updated.subagentBridged).toBe(false)
    await manager.dispose()
  })

  it("records a non-allowlisted session mapping with allowNativeInvokeSubagent false", async () => {
    const home = tempProfileHome()
    const { manager } = makeManager({
      policyEnforcer: {
        enabled: true,
        provisionHook: false,
        guardEnabled: true,
        allowlist: [],
        subagentBridged: true,
      },
    })
    const stack = manager.getStack(stackInfo("alpha", home))
    const handle = await stack.runtime.startTurn(
      {
        key: { kind: "primary", openCodeSessionID: "ses_plain" },
        modelId: "gemini-4-neon-high",
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
      { onUpdate: () => undefined },
    )
    await handle.done
    const state = JSON.parse(readFileSync(policyStatePath(home), "utf8")) as {
      conversations: Record<string, { openCodeSessionID: string; allowNativeInvokeSubagent: boolean }>
    }
    expect(Object.values(state.conversations)).toEqual([
      { openCodeSessionID: "ses_plain", allowNativeInvokeSubagent: false, allowNativeRunCommand: false },
    ])
    await manager.dispose()
  })

  it("leaves an explicit acp_gemini_dir untouched when it is missing while policy is enabled", async () => {
    const missing = join(makeRoot(), "missing-gemini")
    const { manager } = makeManager({
      transportConfig: { mcpScope: "custom", geminiDir: missing },
      policyEnforcer: { enabled: true, provisionHook: false, guardEnabled: true, subagentBridged: true },
    })
    const stack = manager.getStack(stackInfo("alpha", tempProfileHome()))
    await expect(stack.transport.ensureConnection()).rejects.toThrow(/acp_gemini_dir does not exist/)
    expect(existsSync(join(missing, "antigravity-cli", "plugin_data", "policy-enforcer", "state.json"))).toBe(false)
    await manager.dispose()
  })

  it("writes shellGuardEnabled, shellBridged, and per-session allowNativeRunCommand into policy state", async () => {
    const home = tempProfileHome()
    const { manager } = makeManager({
      policyEnforcer: {
        enabled: true,
        provisionHook: false,
        guardEnabled: true,
        shellGuardEnabled: true,
        allowlist: ["ses_subagent"],
        shellAllowlist: ["ses_shell"],
        subagentBridged: true,
        shellBridged: true,
      },
    })
    const stack = manager.getStack(stackInfo("alpha", home))
    const handle = await stack.runtime.startTurn(
      {
        key: { kind: "primary", openCodeSessionID: "ses_shell" },
        modelId: "gemini-4-neon-high",
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
      { onUpdate: () => undefined },
    )
    await handle.done
    const statePath = policyStatePath(home)
    expect(existsSync(statePath)).toBe(true)
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      shellGuardEnabled: boolean
      shellBridged: boolean
      conversations: Record<string, { openCodeSessionID: string; allowNativeRunCommand: boolean }>
    }
    expect(state.shellGuardEnabled).toBe(true)
    expect(state.shellBridged).toBe(true)
    expect(Object.values(state.conversations)).toEqual([
      { openCodeSessionID: "ses_shell", allowNativeInvokeSubagent: false, allowNativeRunCommand: true },
    ])
    await manager.dispose()
  })

  it("rewrites every registered root when the shell bridge status changes via setNativeShellBridged", async () => {
    const home = tempProfileHome()
    const { manager } = makeManager({
      policyEnforcer: {
        enabled: true,
        provisionHook: false,
        guardEnabled: true,
        shellGuardEnabled: true,
        shellAllowlist: ["ses_shell"],
        subagentBridged: true,
        shellBridged: false,
      },
    })
    const stack = manager.getStack(stackInfo("alpha", home))
    const handle = await stack.runtime.startTurn(
      {
        key: { kind: "primary", openCodeSessionID: "ses_shell" },
        modelId: "gemini-4-neon-high",
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
      },
      { onUpdate: () => undefined },
    )
    await handle.done
    const statePath = policyStatePath(home)
    expect(JSON.parse(readFileSync(statePath, "utf8")).shellBridged).toBe(false)

    manager.setNativeShellBridged(true)
    expect(JSON.parse(readFileSync(statePath, "utf8")).shellBridged).toBe(true)
    manager.setNativeShellBridged(true)
    expect(JSON.parse(readFileSync(statePath, "utf8")).shellBridged).toBe(true)
    manager.setNativeShellBridged(false)
    expect(JSON.parse(readFileSync(statePath, "utf8")).shellBridged).toBe(false)
    await manager.dispose()
  })
})

describe("ProfileRuntimeManager single-login auxiliary transport (R9)", () => {
  it("spawns aux with --gemini-dir <profile.home>/.gemini and --cli_dir_name aux, writing deny-all settings under aux/", async () => {
    const profileHome = makeRoot()
    const primaryCliDir = join(profileHome, ".gemini", "antigravity-cli")
    mkdirSync(primaryCliDir, { recursive: true })
    const primarySettings = join(primaryCliDir, "settings.json")
    writeFileSync(primarySettings, "{\"primary\":true}\n")

    const { manager, getSpawnedArgs } = makeManager()
    const alpha = stackInfo("alpha", profileHome)
    const stack = manager.getStack(alpha)
    try {
      const handle = await stack.runtime.startTurn(
        {
          key: { kind: "aux", openCodeSessionID: "ses_aux_r9", requestKind: "title" },
          modelId: "gemini-4-neon-high",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
          profile: alpha,
        },
        { onUpdate: () => undefined },
      )
      await handle.done

      const args = getSpawnedArgs()[0]!
      expect(args).toContain("--gemini-dir")
      expect(args[args.indexOf("--gemini-dir") + 1]).toBe(join(profileHome, ".gemini"))
      expect(args).toContain("--cli_dir_name")
      expect(args[args.indexOf("--cli_dir_name") + 1]).toBe("aux")

      const auxSettings = join(profileHome, ".gemini", "antigravity-cli", "aux", "settings.json")
      expect(existsSync(auxSettings)).toBe(true)
      expect(statSync(auxSettings).mode & 0o777).toBe(0o600)
      expect(JSON.parse(readFileSync(auxSettings, "utf8"))).toEqual({
        permissions: { deny: [...AUX_PERMISSIONS_DENY] },
      })
      expect(AUX_PERMISSIONS_DENY).toContain("mcp(*)")
      expect(readFileSync(primarySettings, "utf8")).toBe("{\"primary\":true}\n")
      expect(existsSync(join(profileHome, "aux-home"))).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it("wires the same --gemini-dir <home>/.gemini and --cli_dir_name aux for the builtin default profile", async () => {
    const defaultHome = makeRoot()
    const { manager, getSpawnedArgs } = makeManager()
    const builtin = stackInfo("default", defaultHome)
    const stack = manager.getStack(builtin)
    try {
      const handle = await stack.runtime.startTurn(
        {
          key: { kind: "aux", openCodeSessionID: "ses_aux_builtin", requestKind: "title" },
          modelId: "gemini-4-neon-high",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
          profile: builtin,
        },
        { onUpdate: () => undefined },
      )
      await handle.done

      const args = getSpawnedArgs()[0]!
      expect(args).toContain("--gemini-dir")
      expect(args[args.indexOf("--gemini-dir") + 1]).toBe(join(defaultHome, ".gemini"))
      expect(args).toContain("--cli_dir_name")
      expect(args[args.indexOf("--cli_dir_name") + 1]).toBe("aux")
      expect(existsSync(join(defaultHome, ".gemini", "antigravity-cli", "aux", "settings.json"))).toBe(true)
      expect(existsSync(join(defaultHome, "aux-home"))).toBe(false)
    } finally {
      await manager.dispose()
    }
  })
})

describe("ProfileRuntimeManager shared conversations (Batch A Task 2)", () => {
  it("links shared conversations for managed built-in and derived named profiles", async () => {
    const xdgData = makeRoot()
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = xdgData
    const realHome = makeRoot()
    const builtinHome = tempProfileHome()
    const alphaHome = tempProfileHome()
    const events: string[] = []
    const { manager, sharedConversationsDir } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "" },
      onDiagnostic: (_level, message) => events.push(message),
    })
    try {
      manager.getStack(profile("default", builtinHome))
      manager.getStack(profile("alpha", alphaHome))

      const builtinTarget = join(builtinHome, ".gemini", "antigravity-cli", "conversations")
      const alphaTarget = join(alphaHome, ".gemini", "antigravity-cli", "conversations")

      expect(lstatSync(builtinTarget).isSymbolicLink()).toBe(true)
      expect(realpathSync(builtinTarget)).toBe(realpathSync(sharedConversationsDir))
      expect(lstatSync(alphaTarget).isSymbolicLink()).toBe(true)
      expect(realpathSync(alphaTarget)).toBe(realpathSync(sharedConversationsDir))
      expect(lstatSync(join(builtinHome, ".gemini", "config", "skills.json")).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(alphaHome, ".gemini", "config", "mcp_config.json")).isSymbolicLink()).toBe(true)
      const firstMirrorIdx = events.indexOf("Mirrored user gemini asset via symlink")
      const firstShareIdx = events.indexOf("Linked conversations directory to shared store")
      expect(firstMirrorIdx).toBeGreaterThanOrEqual(0)
      expect(firstShareIdx).toBeGreaterThan(firstMirrorIdx)
      expect(manager.usesSharedConversations("default", "alpha")).toBe(true)
    } finally {
      restoreXdgDataHome(previous)
      await manager.dispose()
    }
  })

  it("skips home mirror when homeMirror is empty, geminiDir is explicit, or legacyMode is true", async () => {
    const realHome = makeRoot()
    const explicitDir = makeRoot()
    const disabledHome = tempProfileHome()
    const explicitHome = tempProfileHome()
    const legacyHome = tempProfileHome()
    const disabled = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "", homeMirror: [] },
    })
    const explicit = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "custom", geminiDir: explicitDir },
    })
    const legacy = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "" },
    })
    try {
      disabled.manager.getStack(profile("alpha", disabledHome))
      explicit.manager.getStack(profile("alpha", explicitHome))
      legacy.manager.getStack({ ...profile("default", legacyHome), legacyMode: true })

      expect(existsSync(join(disabledHome, ".gemini", "config", "skills.json"))).toBe(false)
      expect(existsSync(join(explicitDir, "config", "skills.json"))).toBe(false)
      expect(existsSync(join(legacyHome, ".gemini", "config", "skills.json"))).toBe(false)
    } finally {
      await disabled.manager.dispose()
      await explicit.manager.dispose()
      await legacy.manager.dispose()
    }
  })

  it("skips shared conversations linking for isolated, inherit, and explicit acp_gemini_dir", async () => {
    const xdgData = makeRoot()
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = xdgData
    const explicitDir = makeRoot()
    const isolatedMgr = makeManager({ transportConfig: { mcpScope: "isolated", geminiDir: "" } })
    const inheritMgr = makeManager({ transportConfig: { mcpScope: "inherit", geminiDir: "" } })
    const explicitMgr = makeManager({ transportConfig: { mcpScope: "custom", geminiDir: explicitDir } })
    try {
      isolatedMgr.manager.getStack(profile("default", makeRoot()))
      inheritMgr.manager.getStack(profile("default", makeRoot()))
      explicitMgr.manager.getStack(profile("default", makeRoot()))
      explicitMgr.manager.getStack(profile("alpha", tempProfileHome()))

      const managedTarget = join(xdgData, "opencode", "antigravity-provider", "gemini", "antigravity-cli", "conversations")
      const explicitTarget = join(explicitDir, "antigravity-cli", "conversations")
      expect(existsSync(managedTarget)).toBe(false)
      expect(existsSync(explicitTarget)).toBe(false)
      expect(isolatedMgr.manager.usesSharedConversations("default")).toBe(false)
      expect(inheritMgr.manager.usesSharedConversations("default")).toBe(false)
      expect(explicitMgr.manager.usesSharedConversations("alpha")).toBe(false)
      expect(explicitMgr.manager.usesSharedConversations("default", "alpha")).toBe(false)
    } finally {
      restoreXdgDataHome(previous)
      await isolatedMgr.manager.dispose()
      await inheritMgr.manager.dispose()
      await explicitMgr.manager.dispose()
    }
  })

  it("degrades fail-open to profile-scoped store when conversations is a foreign symlink", async () => {
    const alphaHome = tempProfileHome()
    const cliDir = join(alphaHome, ".gemini", "antigravity-cli")
    const foreignDir = makeRoot()
    mkdirSync(cliDir, { recursive: true })
    const target = join(cliDir, "conversations")
    symlinkSync(foreignDir, target, "dir")

    const diagnostics: Array<{ level: string; message: string }> = []
    const { manager, rawStorage } = makeManager({
      transportConfig: { mcpScope: "managed", geminiDir: "" },
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    try {
      const stack = manager.getStack(profile("alpha", alphaHome))
      expect(realpathSync(target)).toBe(realpathSync(foreignDir))
      expect(manager.usesSharedConversations("alpha")).toBe(false)
      expect(manager.usesSharedConversations("alpha", "beta")).toBe(false)
      expect(diagnostics.some((d) => d.level === "warn")).toBe(true)

      const handle = await stack.runtime.startTurn(
        {
          key: { kind: "primary", openCodeSessionID: "ses_foreign" },
          modelId: "gemini-4-neon-high",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        },
        { onUpdate: () => undefined },
      )
      await handle.done
      expect(rawStorage.has("acp/session/alpha/primary:ses_foreign")).toBe(true)
      expect(rawStorage.has("acp/session/shared/primary:ses_foreign")).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it("prepareProfileSwitch migrates legacy primary record to shared, clears only aux keys, and drops in-memory primary state", async () => {
    const alphaHome = tempProfileHome()
    const betaHome = tempProfileHome()
    const { manager, rawStorage, storage } = makeManager({
      transportConfig: { mcpScope: "managed", geminiDir: "" },
    })
    try {
      const alphaStack = manager.getStack(profile("alpha", alphaHome))
      manager.getStack(profile("beta", betaHome))

      const forgetSpy = vi.spyOn(alphaStack.runtime, "forgetSession")
      const oldStore = createOpencodeSessionStore(storage, "alpha")
      const primaryRecord = {
        v: 1 as const,
        keyID: "primary:ses_switch",
        openCodeSessionID: "ses_switch",
        agySessionID: "agy-shared-1",
        modelID: "gemini-4-neon-high",
        fingerprints: ["fp-1"],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      }
      await oldStore.save(primaryRecord)
      for (const kind of ["title", "compaction", "generate"] as const) {
        await oldStore.save({
          ...primaryRecord,
          keyID: `aux:ses_switch:${kind}`,
          agySessionID: `agy-aux-${kind}`,
        })
      }

      const result = await manager.prepareProfileSwitch("alpha", "beta", "ses_switch")
      expect(result).toEqual({ clearedKeysCount: 3, preservedPrimary: true })
      expect(rawStorage.get("acp/session/shared/primary:ses_switch")).toEqual(primaryRecord)
      expect(rawStorage.has("acp/session/alpha/primary:ses_switch")).toBe(false)
      expect(rawStorage.has("acp/session/alpha/aux:ses_switch:title")).toBe(false)
      expect(rawStorage.has("acp/session/alpha/aux:ses_switch:compaction")).toBe(false)
      expect(rawStorage.has("acp/session/alpha/aux:ses_switch:generate")).toBe(false)
      expect(forgetSpy).toHaveBeenCalledWith("ses_switch", "primary", { skipStoreRemove: true })
    } finally {
      await manager.dispose()
    }
  })

  it("prepareProfileSwitch clears all four keys when switching non-shared profiles", async () => {
    const explicitDir = makeRoot()
    const { manager, rawStorage, storage } = makeManager({
      transportConfig: { mcpScope: "custom", geminiDir: explicitDir },
    })
    try {
      const oldStore = createOpencodeSessionStore(storage, "alpha")
      for (const keyID of ["primary:ses_ns", "aux:ses_ns:title", "aux:ses_ns:compaction", "aux:ses_ns:generate"]) {
        await oldStore.save({
          v: 1,
          keyID,
          openCodeSessionID: "ses_ns",
          agySessionID: `agy-${keyID}`,
          modelID: "gemini-4-neon-high",
          fingerprints: [],
          mcpServers: [],
          mcpSignature: "",
          updatedAt: new Date().toISOString(),
        })
      }

      const result = await manager.prepareProfileSwitch("alpha", "beta", "ses_ns")
      expect(result).toEqual({ clearedKeysCount: 4, preservedPrimary: false })
      for (const keyID of ["primary:ses_ns", "aux:ses_ns:title", "aux:ses_ns:compaction", "aux:ses_ns:generate"]) {
        expect(rawStorage.has(`acp/session/alpha/${keyID}`)).toBe(false)
      }
    } finally {
      await manager.dispose()
    }
  })

  it("clearSession removes both shared primary key and profile aux keys even on cold start", async () => {
    const { manager, rawStorage, sessionBindings } = makeManager({
      transportConfig: { mcpScope: "managed", geminiDir: "" },
    })
    try {
      await sessionBindings.set("ses_del", "alpha")
      rawStorage.set("acp/session/shared/primary:ses_del", {
        v: 1,
        keyID: "primary:ses_del",
        openCodeSessionID: "ses_del",
        agySessionID: "agy-del",
        modelID: "gemini-4-neon-high",
        fingerprints: [],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      })
      rawStorage.set("acp/session/alpha/aux:ses_del:title", {
        v: 1,
        keyID: "aux:ses_del:title",
        openCodeSessionID: "ses_del",
        agySessionID: "agy-del-title",
        modelID: "gemini-4-neon-high",
        fingerprints: [],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      })

      await manager.clearSession("ses_del")
      expect(await sessionBindings.get("ses_del")).toBeUndefined()
      expect(rawStorage.has("acp/session/shared/primary:ses_del")).toBe(false)
      expect(rawStorage.has("acp/session/alpha/aux:ses_del:title")).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  describe("ProfileRuntimeManager disposeProfileStack", () => {
    it("disposes an idle stack without clearing session bindings or persisted records", async () => {
      const home = tempProfileHome()
      const { manager, storage, sessionBindings, rawStorage } = makeManager({
        transportConfig: { mcpScope: "managed", geminiDir: "" },
      })
      try {
        const stack = manager.getStack(profile("alpha", home))
        await stack.transport.ensureConnection()
        expect(manager.hasLiveRuntime("alpha")).toBe(true)

        await sessionBindings.set("ses_1", "alpha")
        rawStorage.set("acp/session/shared/primary:ses_1", {
          v: 1,
          keyID: "primary:ses_1",
          openCodeSessionID: "ses_1",
          agySessionID: "agy-shared-1",
          modelID: "gemini-4-neon-high",
          fingerprints: [],
          mcpServers: [],
          mcpSignature: "",
          updatedAt: new Date().toISOString(),
        })

        await manager.disposeProfileStack("alpha")

        // Stack is gone.
        expect(manager.hasLiveRuntime("alpha")).toBe(false)
        expect(manager.getStack(profile("alpha", home))).not.toBe(stack)
        // Session bindings are NOT cleared.
        expect(await sessionBindings.get("ses_1")).toBe("alpha")
        // Persisted primary record is NOT cleared.
        expect(rawStorage.has("acp/session/shared/primary:ses_1")).toBe(true)
        await manager.dispose()
      } finally {
        await manager.dispose()
      }
    })

    it("renamed built-in profile keeps shared-conversations eligibility via builtinProfileID", async () => {
      const home = tempProfileHome()
      const { manager } = makeManager({
        transportConfig: { mcpScope: "managed", geminiDir: "" },
      })
      try {
        // Create a stack for "system" (builtin) to register it in profileBuiltins.
        manager.getStack(profile("system", home))
        expect(manager.usesSharedConversations("system")).toBe(true)
        expect(manager.usesSharedConversations("system", "alpha")).toBe(true)

        // "default" (legacy alias) is resolved to "system" by callers, not here.
        await manager.dispose()
      } finally {
        await manager.dispose()
      }
    })

    it("tracks live built-in rename via dynamic builtinProfileID resolver after disposeProfileStack", async () => {
      const home = tempProfileHome()
      let currentBuiltin = "system"
      const isolated = makeManager({
        transportConfig: { mcpScope: "isolated", geminiDir: "" },
        builtinProfileID: () => currentBuiltin,
      })
      const managed = makeManager({
        transportConfig: { mcpScope: "managed", geminiDir: "" },
        builtinProfileID: () => currentBuiltin,
      })
      try {
        // Seed profileBuiltins cache with the original built-in stack.
        isolated.manager.getStack({ id: "system", home, builtin: true, ownership: "builtin", currentDefault: true })
        managed.manager.getStack({ id: "system", home, builtin: true, ownership: "builtin", currentDefault: true })
        expect(isolated.manager.usesSharedConversations("system")).toBe(false)
        expect(managed.manager.usesSharedConversations("system")).toBe(true)

        // Simulate renaming the built-in profile from "system" to "work-local".
        await isolated.manager.disposeProfileStack("system")
        await managed.manager.disposeProfileStack("system")
        currentBuiltin = "work-local"

        // New built-in follows built-in eligibility rules per mcpScope.
        expect(isolated.manager.usesSharedConversations("work-local")).toBe(false)
        expect(managed.manager.usesSharedConversations("work-local")).toBe(true)
        // Old id is now treated as a non-built-in named profile.
        expect(isolated.manager.usesSharedConversations("system")).toBe(true)
      } finally {
        await isolated.manager.dispose()
        await managed.manager.dispose()
      }
    })

    it("disposeProfileStack on a non-existent profile is a no-op", async () => {
      const { manager } = makeManager()
      try {
        await expect(manager.disposeProfileStack("nope")).resolves.toBeUndefined()
        await manager.dispose()
      } finally {
        await manager.dispose()
      }
    })
  })

  it("forwards onAvailableModels(profileID, models) from each profile stack runtime", async () => {
    const observed: Array<{ profileID: string; models: readonly AcpModelInfo[] }> = []
    const { manager } = makeManager({
      onAvailableModels: (profileID, models) => {
        observed.push({ profileID, models })
      },
    })
    const stack = manager.getStack(profile("free-tier", tempProfileHome()))
    try {
      const handle = await stack.runtime.startTurn(
        {
          key: { kind: "primary", openCodeSessionID: "ses_models_obs" },
          modelId: "gemini-4-neon-high",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        },
        { onUpdate: () => undefined },
      )
      await handle.done
      expect(observed.length).toBeGreaterThanOrEqual(1)
      expect(observed[0]).toEqual({
        profileID: "free-tier",
        models: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
      })
    } finally {
      await manager.dispose()
    }
  })
})

describe("ProfileRuntimeManager bridge mirror handling", () => {
  function mirrorRoot(home: string): string {
    return join(home, ".gemini")
  }

  it("native mode still mirrors config/mcp_config.json into derived profile roots", async () => {
    const realHome = makeRoot()
    const home = tempProfileHome()
    mkdirSync(join(realHome, ".gemini", "config"), { recursive: true })
    writeFileSync(join(realHome, ".gemini", "config", "mcp_config.json"), "{\"mcp\":true}", "utf8")
    const { manager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "" },
    })
    try {
      manager.getStack(stackInfo("alpha", home))
      const target = join(mirrorRoot(home), "config", "mcp_config.json")
      expect(lstatSync(target).isSymbolicLink()).toBe(true)
      expect(readlinkSync(target)).toBe(join(realHome, ".gemini", "config", "mcp_config.json"))
    } finally {
      await manager.dispose()
    }
  })

  it("bridge mode removes a plugin-owned mcp_config mirror symlink, keeps mirroring skills.json, and emits cleanup events", async () => {
    const realHome = makeRoot()
    const home = tempProfileHome()
    mkdirSync(join(realHome, ".gemini", "config"), { recursive: true })
    writeFileSync(join(realHome, ".gemini", "config", "mcp_config.json"), "{\"mcp\":true}", "utf8")
    writeFileSync(join(realHome, ".gemini", "config", "skills.json"), "{\"skills\":[]}", "utf8")

    const profileGemini = mirrorRoot(home)
    const targetDir = join(profileGemini, "config")
    mkdirSync(targetDir, { recursive: true })
    const mcpTarget = join(targetDir, "mcp_config.json")
    symlinkSync(join(realHome, ".gemini", "config", "mcp_config.json"), mcpTarget, "file")

    const events: Array<{ kind: string; message: string; entry?: string; status?: string }> = []
    const diagnostics: Array<{ level: string; message: string }> = []
    const { manager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "", mcpTransport: "bridge" },
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
      onMcpMirrorEvent: (event) => events.push(event),
    })
    try {
      manager.getStack(stackInfo("alpha", home))

      // The ignored entry's plugin-owned link is removed and never re-mirrored.
      expect(() => lstatSync(mcpTarget)).toThrow()
      // Non-ignored entries still mirror.
      const skillsTarget = join(targetDir, "skills.json")
      expect(lstatSync(skillsTarget).isSymbolicLink()).toBe(true)
      expect(readlinkSync(skillsTarget)).toBe(join(realHome, ".gemini", "config", "skills.json"))

      expect(events.some((e) => e.kind === "ignored-entry")).toBe(true)
      expect(events.some((e) => e.kind === "cleanup" && e.status === "removed")).toBe(true)
      expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
      // No raw home/target paths leak into mirror event messages.
      for (const event of events) {
        expect(event.message).not.toContain(mcpTarget)
        expect(event.message).not.toContain(realHome)
        expect(event.message).not.toContain(home)
      }
    } finally {
      await manager.dispose()
    }
  })

  it("bridge mode preserves foreign symlinks and regular files at the ignored mirror entry", async () => {
    const realHome = makeRoot()
    const userGemini = join(makeRoot(), ".gemini")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    writeFileSync(join(userGemini, "config", "mcp_config.json"), "{\"mcp\":true}", "utf8")
    writeFileSync(join(userGemini, "config", "skills.json"), "{\"skills\":[]}", "utf8")

    const foreignHome = tempProfileHome()
    const foreignDir = join(mirrorRoot(foreignHome), "config")
    mkdirSync(foreignDir, { recursive: true })
    const foreignFile = join(makeRoot(), "foreign-mcp.json")
    writeFileSync(foreignFile, "{}", "utf8")
    const foreignTarget = join(foreignDir, "mcp_config.json")
    symlinkSync(foreignFile, foreignTarget, "file")
    const foreignEvents: Array<{ kind: string; status?: string; message?: string }> = []
    const { manager: foreignManager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "", mcpTransport: "bridge" },
      onMcpMirrorEvent: (event) => foreignEvents.push({ kind: event.kind, status: event.status, message: event.message }),
    })
    try {
      foreignManager.getStack(stackInfo("alpha", foreignHome))
      expect(readlinkSync(foreignTarget)).toBe(foreignFile)
      expect(foreignEvents.some((e) => e.kind === "cleanup" && e.status === "foreign-symlink")).toBe(true)
      // No raw home/target paths leak into mirror event messages.
      for (const event of foreignEvents) {
        expect(event.message ?? "").not.toContain(foreignFile)
        expect(event.message ?? "").not.toContain(foreignTarget)
      }
    } finally {
      await foreignManager.dispose()
    }

    const regularHome = tempProfileHome()
    const regularDir = join(mirrorRoot(regularHome), "config")
    mkdirSync(regularDir, { recursive: true })
    writeFileSync(join(regularDir, "mcp_config.json"), "{\"native\":true}", "utf8")
    const regularEvents: Array<{ kind: string; status?: string; message?: string }> = []
    const { manager: regularManager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "", mcpTransport: "bridge" },
      onMcpMirrorEvent: (event) => regularEvents.push({ kind: event.kind, status: event.status, message: event.message }),
    })
    try {
      regularManager.getStack(stackInfo("alpha", regularHome))
      expect(readFileSync(join(regularDir, "mcp_config.json"), "utf8")).toBe("{\"native\":true}")
      expect(regularEvents.some((e) => e.kind === "cleanup" && e.status === "regular-file")).toBe(true)
      for (const event of regularEvents) {
        expect(event.message ?? "").not.toContain(regularDir)
      }
    } finally {
      await regularManager.dispose()
    }
  })

  it("bridge mode emits a custom-root warning for explicit geminiDir without touching user files", async () => {
    const realHome = makeRoot()
    const home = tempProfileHome()
    const explicitDir = makeRoot()
    mkdirSync(join(explicitDir, "config"), { recursive: true })
    const userMcp = join(explicitDir, "config", "mcp_config.json")
    writeFileSync(userMcp, "{}", "utf8")

    const events: Array<{ kind: string; message: string }> = []
    const diagnostics: Array<{ level: string; message: string }> = []
    const { manager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "custom", geminiDir: explicitDir, mcpTransport: "bridge" },
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
      onMcpMirrorEvent: (event) => events.push({ kind: event.kind, message: event.message }),
    })
    try {
      manager.getStack(stackInfo("alpha", home))
      expect(events.some((e) => e.kind === "custom-root-warning")).toBe(true)
      expect(diagnostics.some((d) => d.level === "warn" && d.message.includes("user-owned or legacy"))).toBe(true)
      // No raw geminiDir leaks into mirror event messages.
      for (const event of events) {
        expect(event.message).not.toContain(explicitDir)
      }
      // The user file is never modified.
      expect(readFileSync(userMcp, "utf8")).toBe("{}")
    } finally {
      await manager.dispose()
    }
  })

  it("bridge mode emits a custom-root warning for a legacy-mode built-in profile", async () => {
    const realHome = makeRoot()
    const home = tempProfileHome()
    const events: Array<{ kind: string }> = []
    const { manager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "", mcpTransport: "bridge" },
      onMcpMirrorEvent: (event) => events.push({ kind: event.kind }),
    })
    try {
      manager.getStack({ ...profile("default", home), legacyMode: true })
      expect(events.some((e) => e.kind === "custom-root-warning")).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it("native mode emits no mirror events", async () => {
    const realHome = makeRoot()
    const home = tempProfileHome()
    const events: Array<{ kind: string }> = []
    const { manager } = makeManager({
      baseEnv: { HOME: realHome, PATH: "/bin" },
      transportConfig: { mcpScope: "managed", geminiDir: "", mcpTransport: "native" },
      onMcpMirrorEvent: (event) => events.push({ kind: event.kind }),
    })
    try {
      manager.getStack(stackInfo("alpha", home))
      expect(events).toEqual([])
    } finally {
      await manager.dispose()
    }
  })

  describe("refreshMcpCatalog", () => {
    it("calls requestMcpRefresh on every stack and counts successes", async () => {
      const { manager } = makeManager()
      const stackA = manager.getStack(stackInfo("alpha", tempProfileHome()))
      const stackB = manager.getStack(stackInfo("beta", tempProfileHome()))
      const aRefresh = vi.spyOn(stackA.runtime, "requestMcpRefresh")
      const bRefresh = vi.spyOn(stackB.runtime, "requestMcpRefresh")
      try {
        const result = manager.refreshMcpCatalog()
        expect(result).toEqual({ refreshed: 2, failed: 0 })
        expect(aRefresh).toHaveBeenCalledTimes(1)
        expect(bRefresh).toHaveBeenCalledTimes(1)
      } finally {
        await manager.dispose()
        aRefresh.mockRestore()
        bRefresh.mockRestore()
      }
    })

    it("counts a throwing stack as failed and does not abort the remaining stacks", async () => {
      const onDiagnostic = vi.fn()
      const { manager } = makeManager({ onDiagnostic })
      const stackA = manager.getStack(stackInfo("alpha", tempProfileHome()))
      const stackB = manager.getStack(stackInfo("beta", tempProfileHome()))
      vi.spyOn(stackA.runtime, "requestMcpRefresh").mockImplementation(() => {
        throw new Error("down")
      })
      const bRefresh = vi.spyOn(stackB.runtime, "requestMcpRefresh")
      try {
        const result = manager.refreshMcpCatalog()
        expect(result).toEqual({ refreshed: 1, failed: 1 })
        expect(bRefresh).toHaveBeenCalledTimes(1)
        expect(onDiagnostic).toHaveBeenCalledWith(
          "warn",
          "ACP: failed to request MCP catalog refresh on a profile stack",
          expect.objectContaining({ error: "Error" }),
        )
      } finally {
        await manager.dispose()
      }
    })
  })

  describe("onSessionCleared and isCompactionActive", () => {
    it("notifies onSessionCleared when primary or all records are cleared, not for aux-only scopes", async () => {
      const cleared: Array<{ sessionID: string; scope: string }> = []
      const { manager } = makeManager({
        onSessionCleared: (sessionID, scope) => cleared.push({ sessionID, scope }),
      })
      try {
        await manager.clearSessionRecords("alpha", "ses_1", "title")
        expect(cleared).toEqual([])

        await manager.clearSessionRecords("alpha", "ses_1", "primary")
        expect(cleared).toEqual([{ sessionID: "ses_1", scope: "primary" }])

        await manager.clearSessionRecords("alpha", "ses_2", "all")
        expect(cleared).toEqual([
          { sessionID: "ses_1", scope: "primary" },
          { sessionID: "ses_2", scope: "all" },
        ])
      } finally {
        await manager.dispose()
      }
    })

    it("delegates isCompactionActive across live stacks", async () => {
      const { manager } = makeManager()
      const stackA = manager.getStack(stackInfo("alpha", tempProfileHome()))
      vi.spyOn(stackA.runtime, "isCompactionActive").mockImplementation((id) => id === "ses_compacting")
      try {
        expect(manager.isCompactionActive("ses_compacting")).toBe(true)
        expect(manager.isCompactionActive("ses_other")).toBe(false)
      } finally {
        await manager.dispose()
      }
    })
  })
})

describe("ProfileRuntimeManager resolveTurnConfig plumbing", () => {
  it("passes resolveTurnConfig into every created AcpTransport so live Tier 1 values apply per turn without respawn", async () => {
    const home = tempProfileHome()
    let current: (() => TurnLiveConfig) | undefined = () => ({ toolNarration: "summary" })
    const { manager } = makeManager({
      transportConfig: { ...baseConfig },
      resolveTurnConfig: () => current!(),
      spawnProcess: () => createFakeAgy("catalog", { sessionCount: 100 }),
    })
    try {
      const alpha = manager.getStack(stackInfo("alpha", home))
      const headers = new Headers({ "x-opencode-session-id": "ses_alpha_1" })

      // Turn 1: live config reports summary.
      const session1 = await alpha.transport.startStructuredTurn(
        {
          modelId: "gemini-4-neon",
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          headers,
          body: {},
        },
        { onUpdate: () => undefined },
      )
      expect(session1.toolNarration).toBe("summary")
      expect(session1.toolDisplay).toBe("auto")

      // Turn 2: live config changes on the same transport/runtime (no respawn).
      current = () => ({ toolNarration: "full", toolDisplay: "narration" })
      const session2 = await alpha.transport.startStructuredTurn(
        {
          modelId: "gemini-4-neon",
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          headers,
          body: {},
        },
        { onUpdate: () => undefined },
      )
      expect(session2.toolNarration).toBe("full")
      expect(session2.toolDisplay).toBe("narration")

      await manager.dispose()
    } catch (error) {
      await manager.dispose()
      throw error
    }
  })

  it("applies the static config defaults when resolveTurnConfig is not provided", async () => {
    const home = tempProfileHome()
    const { manager } = makeManager({
      transportConfig: { ...baseConfig, toolNarration: "full" },
    })
    try {
      const alpha = manager.getStack(stackInfo("alpha", home))
      const session = await alpha.transport.startStructuredTurn(
        {
          modelId: "gemini-4-neon",
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
          headers: new Headers({ "x-opencode-session-id": "ses_static" }),
          body: {},
        },
        { onUpdate: () => undefined },
      )
      expect(session.toolNarration).toBe("full")
      await manager.dispose()
    } catch (error) {
      await manager.dispose()
      throw error
    }
  })
})

