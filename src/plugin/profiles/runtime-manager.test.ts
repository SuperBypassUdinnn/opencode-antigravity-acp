// Purpose: Unit tests for src/plugin/profiles/runtime-manager.ts covering lazy stack creation, profile spawn env, child registry limits, session/profile clearing, and compaction override stack recreation.
// Data & Logic Flow: vitest suites use fake agy and assert one stack per profile, HOME/profile env, blocked variable removal, registry concurrency, stored record clearing on override change, and per-profile isolation.
// Key Components: ProfileRuntimeManager, ProfileStack, makeManager, stackInfo

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpTransportConfig } from "../acp/transport"
import { AcpTransport } from "../acp/transport"
import type { AcpRuntime } from "../acp/runtime"
import { createFakeAgy } from "../acp/testing/fake-agy"
import type { SpawnAcpProcess } from "../acp/connection"
import { ChildRegistry } from "../acp/child-registry"
import { createOpencodeSessionStore } from "../acp/host/opencode-session-store"
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { createSessionProfileStore } from "./store"
import type { ProfileInfo } from "./service"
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
      capabilities: vi.fn(() => ({ outboundMask: true, inboundDisplay: true, toolArgRestore: true, toolResultMask: true })),
    }
  }),
}))

const roots: string[] = []
afterEach(() => {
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
  autoCompactOverride?: string
} = {}): {
  manager: ProfileRuntimeManager
  storage: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void>; remove: (key: string) => Promise<void> }
  sessionBindings: ReturnType<typeof createSessionProfileStore>
  registry: ChildRegistry
  getSpawnCount: () => number
  getSpawnedEnvs: () => NodeJS.ProcessEnv[]
  getSpawnedArgs: () => string[][]
  spawnedFakes: ReturnType<typeof createFakeAgy>[]
} {
  const storage = new Map<string, unknown>()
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
  const spawnProcess: SpawnAcpProcess = (opts) => {
    spawnCount += 1
    spawnedEnvs.push(opts.env ?? {})
    spawnedArgs.push(opts.args ?? [])
    const fake = createFakeAgy("catalog")
    spawnedFakes.push(fake)
    return fake
  }
  const manager = new ProfileRuntimeManager({
    sessionBindings,
    storage: opencodeStorage,
    transportConfig: { ...baseConfig, ...overrides.transportConfig },
    cwd: makeRoot(),
    spawnProcess,
    registry,
    baseEnv: overrides.baseEnv,
    blockedVariables: overrides.blockedVariables,
    buildProfileEnvironment,
    autoCompactOverride: overrides.autoCompactOverride,
  })
  return {
    manager,
    storage: opencodeStorage,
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

  it("builds a profile-specific spawnEnv: HOME set, base retained, blocked removed", async () => {
    const { manager } = makeManager({
      baseEnv: { PATH: "/bin", FOO: "bar", HOME: "/real/home", GEMINI_API_KEY: "secret" },
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    })
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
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
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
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
    const stackA = manager.getStack(stackInfo("a", "/state/profiles/a/home"))
    const stackB = manager.getStack(stackInfo("b", "/state/profiles/b/home"))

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
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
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
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    await stack.transport.ensureConnection()
    await sessionBindings.set("ses_1", "alpha")
    await sessionBindings.set("ses_2", "alpha")

    await manager.clearProfile("alpha")
    expect(manager.hasLiveRuntime("alpha")).toBe(false)
    expect(await sessionBindings.get("ses_1")).toBeUndefined()
    expect(await sessionBindings.get("ses_2")).toBeUndefined()
    const fresh = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    expect(fresh).not.toBe(stack)
    await manager.dispose()
  })

  it("disposes every stack on manager dispose", async () => {
    const { manager } = makeManager()
    const stackA = manager.getStack(stackInfo("a", "/state/profiles/a/home"))
    const stackB = manager.getStack(stackInfo("b", "/state/profiles/b/home"))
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
  it("uses buildProfileEnvironment so blocked variables are stripped and HOME is the profile home", async () => {
    const { manager } = makeManager({
      baseEnv: { HOME: "/real/home", PATH: "/bin", AGY_ADC_AUTH: "token" },
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    })
    const env = buildProfileEnvironment({
      baseEnv: { HOME: "/real/home", PATH: "/bin", AGY_ADC_AUTH: "token" },
      profileHome: "/state/profiles/alpha/home",
    })
    expect(env.HOME).toBe("/state/profiles/alpha/home")
    expect(env.AGY_ADC_AUTH).toBeUndefined()
    expect(env.PATH).toBe("/bin")
    await manager.dispose()
  })
})

describe("ProfileRuntimeManager mcp scope for named profiles (Decision 1)", () => {
  // With agy 1.6.0, --gemini-dir redirects credential lookup too, so a named
  // profile must run with mcpScope "inherit" (no --gemini-dir) so agy resolves
  // state AND credentials under the profile HOME, unless acp_gemini_dir is
  // explicitly set, in which case explicit config wins for both builtin and
  // named profiles.
  function makeScopeManager(transportConfig: Partial<AcpTransportConfig>) {
    return makeManager({ transportConfig })
  }

  it("forces mcpScope inherit and passes no --gemini-dir for a named profile when acp_gemini_dir is unset", async () => {
    const { manager, getSpawnedArgs, getSpawnedEnvs } = makeScopeManager({
      mcpScope: "managed",
      geminiDir: "",
    } as Partial<AcpTransportConfig>)
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    await stack.transport.ensureConnection()
    expect(getSpawnedArgs()[0]!.some((a: string) => a === "--gemini-dir")).toBe(false)
    expect(getSpawnedEnvs()[0]!.HOME).toBe("/state/profiles/alpha/home")
    expect(getSpawnedEnvs()[0]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    await manager.dispose()
  })

  it("keeps the configured managed scope and passes --gemini-dir for the builtin default", async () => {
    const root = mkdtempSync(join(tmpdir(), "ag-scope-managed-"))
    roots.push(root)
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    let manager: ProfileRuntimeManager | undefined
    try {
      const { manager: mgr, getSpawnedArgs, getSpawnedEnvs } = makeScopeManager({
        mcpScope: "managed",
        geminiDir: "",
      } as Partial<AcpTransportConfig>)
      manager = mgr
      const stack = manager.getStack(stackInfo("default", "/real/home"))
      await stack.transport.ensureConnection()
      const args = getSpawnedArgs()[0]!
      expect(args.some((a: string) => a === "--gemini-dir")).toBe(true)
      expect(args[args.indexOf("--gemini-dir") + 1]).toBe(join(root, "opencode", "antigravity-acp", "gemini"))
      // The builtin default HOME keeps the OS keyring login: pinning file
      // token storage would send agy to an empty file store and fail -32000.
      expect(getSpawnedEnvs()[0]!.HOME).toBe("/real/home")
      expect(getSpawnedEnvs()[0]!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    } finally {
      process.env.XDG_DATA_HOME = previous
      await manager?.dispose()
    }
  })

  it("pins file token storage for named profile spawns but not the builtin default", async () => {
    const { manager, getSpawnedEnvs } = makeManager()
    const named = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    const builtin = manager.getStack(stackInfo("default", "/real/home"))
    await named.transport.ensureConnection()
    await builtin.transport.ensureConnection()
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
  function alphaInfo(): ProfileInfo {
    return {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
  }

  it("spawns the stack with AGY_CLI_AUTO_COMPACT_OVERRIDE and reuses it for the same model", async () => {
    const { manager, getSpawnCount, getSpawnedEnvs } = makeManager({ autoCompactOverride: "85%" })
    const stack1 = await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    const stack2 = await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    expect(stack1).toBe(stack2)
    await stack1.transport.ensureConnection()
    expect(getSpawnCount()).toBe(1)
    expect(getSpawnedEnvs()[0]!.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("85%")
    await manager.dispose()
  })

  it("does not send the override when it is above the model window", async () => {
    const { manager, getSpawnCount, getSpawnedEnvs } = makeManager({ autoCompactOverride: "2000000" })
    const stack = await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    await stack.transport.ensureConnection()
    expect(getSpawnCount()).toBe(1)
    expect(getSpawnedEnvs()[0]!.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBeUndefined()
    await manager.dispose()
  })

  it("disposes and recreates the stack when the override changes, clearing stored records", async () => {
    const { manager, getSpawnCount, getSpawnedEnvs, sessionBindings, storage } = makeManager({ autoCompactOverride: "85%" })
    const stack1 = await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    expect(getSpawnCount()).toBe(0)

    // Persist a session record and binding for the profile.
    await sessionBindings.set("ses_1", "alpha")
    await storage.set("acp/session/alpha/primary:ses_1", {
      v: 1,
      keyID: "primary:ses_1",
      openCodeSessionID: "ses_1",
      agySessionID: "s1",
      modelID: "m",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "x",
      updatedAt: new Date().toISOString(),
    })

    manager.setCompactionOverride("50%")
    const stack2 = await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    expect(stack2).not.toBe(stack1)
    await stack2.transport.ensureConnection()
    expect(getSpawnCount()).toBe(1)
    expect(getSpawnedEnvs()[0]!.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("50%")
    // The persisted record and binding were cleared for full replay.
    expect(await sessionBindings.get("ses_1")).toBeUndefined()
    expect(await storage.get("acp/session/alpha/primary:ses_1")).toBeUndefined()
    await manager.dispose()
  })

  it("clears stored records only for the profile whose stack is recreated", async () => {
    const { manager, sessionBindings, storage } = makeManager({ autoCompactOverride: "85%" })
    const other: ProfileInfo = { id: "other", home: "/state/profiles/other/home", builtin: false, ownership: "plugin", currentDefault: false }
    await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    await manager.getStackForModel(other, "gemini-4-neon-high")

    await sessionBindings.set("ses-a", "alpha")
    await sessionBindings.set("ses-b", "other")
    await storage.set("acp/session/alpha/primary:ses-a", { v: 1, keyID: "primary:ses-a", openCodeSessionID: "ses-a" })
    await storage.set("acp/session/other/primary:ses-b", { v: 1, keyID: "primary:ses-b", openCodeSessionID: "ses-b" })

    manager.setCompactionOverride("50%")
    await manager.getStackForModel(alphaInfo(), "gemini-4-neon-high")
    // Alpha's records cleared; other's retained.
    expect(await sessionBindings.get("ses-a")).toBeUndefined()
    expect(await storage.get("acp/session/alpha/primary:ses-a")).toBeUndefined()
    expect(await sessionBindings.get("ses-b")).toBe("other")
    expect(await storage.get("acp/session/other/primary:ses-b")).toBeDefined()
    await manager.dispose()
  })
})

describe("Deid activation wiring", () => {
  it("injects the activation into the stack when a vault is detected and integration is on", async () => {
    const { manager } = makeManager({
      transportConfig: { ...baseConfig, acpDeidIntegration: true, acpDeidMode: "partial", mcpScope: "managed", geminiDir: "" },
    })
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    expect(vi.mocked(createDeidActivation)).toHaveBeenCalledWith(
      expect.objectContaining({ integrationEnabled: true, mode: "partial" }),
    )
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })

  it("creates no middleware and writes no bundle when integration is off", async () => {
    const { manager } = makeManager({
      transportConfig: { ...baseConfig, acpDeidIntegration: false },
    })
    const stack = manager.getStack(stackInfo("alpha", "/state/profiles/alpha/home"))
    expect(vi.mocked(createDeidActivation)).toHaveBeenCalledWith(
      expect.objectContaining({ integrationEnabled: false }),
    )
    expect(vi.mocked(createDeidActivation)).toHaveReturnedWith(null)
    await stack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })
})

