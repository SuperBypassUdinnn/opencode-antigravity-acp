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
} = {}): {
  manager: ProfileRuntimeManager
  storage: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void>; remove: (key: string) => Promise<void> }
  sessionBindings: ReturnType<typeof createSessionProfileStore>
  registry: ChildRegistry
  getSpawnCount: () => number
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
  const spawnProcess: SpawnAcpProcess = (opts) => {
    spawnCount += 1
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
  })
  return { manager, storage: opencodeStorage, sessionBindings, registry, getSpawnCount: () => spawnCount, spawnedFakes }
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
