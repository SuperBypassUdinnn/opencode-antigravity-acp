// Purpose: Unit tests for src/plugin/profiles/router.ts covering ProfileRequestRouter session binding, profile dispatch, bench guard, replay-required refusal, and retryAfterReview isolation.
// Data & Logic Flow: vitest suites build a fixture with fake agy and mocked transports, call router.fetch/selectSessionProfile, and assert the bound profile's stack is dispatched and benched profiles are rejected.
// Key Components: ProfileRequestRouter, ProfileSelectResult, makeFixture, postInput

import { afterEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createFakeAgy } from "../acp/testing/fake-agy"
import type { SpawnAcpProcess } from "../acp/connection"
import { ChildRegistry } from "../acp/child-registry"
import { loadConfigState } from "../config/loader"
import { writeUserConfig } from "../config/writer"
import { DEFAULT_CONFIG } from "../config/schema"
import type { PluginPaths } from "../paths"
import { createOpencodeSessionStore } from "../acp/host/opencode-session-store"
import { buildProfileRuntimeEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { createSessionProfileStore } from "./store"
import { ProfileService } from "./service"
import { ProfileRuntimeManager } from "./runtime-manager"
import { ProfileRequestRouter, NO_ACCOUNT_ERROR_MESSAGE } from "./router"
import { createProfileHealthStore, type ProfileHealthStore } from "./health"
import { ProfileHealthService } from "./health"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-router-test-"))
  roots.push(root)
  return root
}

const baseConfig = {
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

function profile(id: string, home: string, builtin = false, currentDefault = false) {
  return {
    id,
    home,
    builtin,
    ownership: builtin ? "builtin" : "plugin",
    currentDefault,
  } as {
    id: string
    home: string
    builtin: boolean
    ownership: "builtin" | "plugin" | "user"
    currentDefault: boolean
  }
}

function makeFixture(overrides: {
  replaySupported?: boolean
  mcpScope?: "managed" | "isolated" | "inherit" | "custom"
  geminiDir?: string
} = {}) {
  const root = makeRoot()
  const realHome = join(root, "home")
  const configDir = join(root, "config")
  const stateDir = join(root, "state")
  mkdirSync(realHome, { recursive: true })
  const env = { HOME: realHome, OPENCODE_CONFIG_DIR: configDir } as NodeJS.ProcessEnv
  const paths: PluginPaths = {
    configDir,
    stateDir,
    backupsDir: join(stateDir, "legacy-backups"),
    profilesDir: join(stateDir, "profiles"),
    sharedConversationsDir: join(stateDir, "shared", "conversations"),
    userConfigPath: join(configDir, "antigravity.json"),
  }
  const configPath = join(configDir, "antigravity.json")
  const writeConfig = (config: unknown): void => {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(configPath, JSON.stringify(config), "utf-8")
  }
  const storage = new Map<string, unknown>()
  const opencodeStorage = {
    get: (key: string) => Promise.resolve(storage.get(key)),
    set: (key: string, value: unknown) => { storage.set(key, value); return Promise.resolve() },
    remove: (key: string) => { storage.delete(key); return Promise.resolve() },
  }
  const sessionBindings = createSessionProfileStore({
    get: async (key) => storage.get(key),
    set: async (key, value) => { storage.set(key, value); return Promise.resolve() },
    remove: async (key) => { storage.delete(key); return Promise.resolve() },
  })
  const registry = new ChildRegistry(4)
  let spawnCount = 0
  const spawnProcess: SpawnAcpProcess = () => {
    spawnCount += 1
    return createFakeAgy("catalog")
  }
  const manager = new ProfileRuntimeManager({
    sessionBindings,
    storage: opencodeStorage,
    transportConfig: {
      ...baseConfig,
      ...(overrides.mcpScope !== undefined ? { mcpScope: overrides.mcpScope } : {}),
      ...(overrides.geminiDir !== undefined ? { geminiDir: overrides.geminiDir } : {}),
    } as never,
    cwd: root,
    spawnProcess,
    registry,
    baseEnv: env,
    blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    sharedConversationsDir: paths.sharedConversationsDir,
    builtinProfileID: "system",
    buildProfileRuntimeEnvironment,
  })
  const healthStore: ProfileHealthStore = createProfileHealthStore(opencodeStorage)
  const healthService = new ProfileHealthService({
    store: healthStore,
    manager,
    sessionBindings,
    storage: opencodeStorage,
    builtinName: "system",
  })
  const profileService = new ProfileService({
    paths,
    realHome,
    loadState: (directory: string) => loadConfigState(directory, env),
    writeUserConfig: (input) => writeUserConfig({ ...input, directory: configDir, env }),
    sessionBindings,
    managedGeminiRoot: () => join(stateDir, "legacy-managed-gemini"),
    activity: {
      hasLiveRuntime: (profileID: string) => manager.hasLiveRuntime(profileID),
      hasLiveTurn: (profileID: string) => manager.hasLiveTurn(profileID),
    },
  })
  const diagnostics: Array<{ level: "warn" | "debug"; message: string; fields?: Record<string, unknown> }> = []
  const router = new ProfileRequestRouter({
    manager,
    profileService,
    sessionBindings,
    healthService,
    replaySupported: overrides.replaySupported ?? true,
    onDiagnostic: (level, message, fields) => {
      diagnostics.push({ level, message, ...(fields !== undefined ? { fields } : {}) })
    },
  })
  const systemHome = join(stateDir, "profiles", "builtin", "home")
  mkdirSync(systemHome, { recursive: true })
  writeFileSync(
    join(systemHome, ".opencode-antigravity-provider-owner.json"),
    JSON.stringify({ version: 2, storageId: "builtin", profileId: "system" }),
    "utf8",
  )
  const isSharedFixture = (overrides.mcpScope ?? "inherit") === "managed" && (overrides.geminiDir ?? "") === ""
  const defaultInfo = profile("system", systemHome, !isSharedFixture, true)
  const alphaHome = join(stateDir, "profiles", "alpha", "home")
  mkdirSync(alphaHome, { recursive: true })
  writeFileSync(join(alphaHome, ".opencode-antigravity-provider-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8")
  const alphaInfo = profile("alpha", alphaHome, false, false)
  writeConfig({
    ...DEFAULT_CONFIG,
    config_version: 3,
    default_account: "system",
    accounts: {
      system: { home: systemHome },
      alpha: { home: alphaHome },
    },
  })
  return {
    root,
    env,
    paths,
    realHome,
    profileService,
    manager,
    sessionBindings,
    router,
    healthStore,
    healthService,
    defaultInfo,
    alphaInfo,
    writeConfig,
    getSpawnCount: () => spawnCount,
    registry,
    storage,
    opencodeStorage,
    alphaHome,
    diagnostics,
  }
}

function postInput(sessionID?: string): { input: string; init: RequestInit } {
  const headers: Record<string, string> = {}
  if (sessionID !== undefined) headers["x-opencode-session-id"] = sessionID
  return { input: "https://antigravity-provider.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent", init: { method: "POST", headers, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) } }
}

describe("ProfileRequestRouter", () => {
  it("binds an unmapped session to the current default and dispatches to the default stack only", async () => {
    const { router, manager, sessionBindings, defaultInfo, alphaInfo, profileService } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const resolveSpy = vi.spyOn(profileService, "resolveForSession")
    const res = await router.fetch(postInput("ses_1").input, postInput("ses_1").init)

    expect(res.status).toBe(200)
    expect(defaultStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(alphaStack.transport.fetch).not.toHaveBeenCalled()
    expect(resolveSpy).toHaveBeenCalledWith("ses_1")
    expect(await sessionBindings.get("ses_1")).toBe("system")
    await manager.dispose()
  })

  it("dispatches a mapped session to its bound profile stack only", async () => {
    const { router, manager, sessionBindings, defaultInfo, alphaInfo, profileService } = makeFixture()
    await profileService.bindSession("ses_1", "alpha")
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await router.fetch(postInput("ses_1").input, postInput("ses_1").init)

    expect(alphaStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    expect(await sessionBindings.get("ses_1")).toBe("alpha")
    await manager.dispose()
  })

  it("leaves a headerless request on the builtin default without persisting", async () => {
    const { router, manager, sessionBindings, defaultInfo } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await router.fetch(postInput(undefined).input, postInput(undefined).init)

    expect(defaultStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(await sessionBindings.bindings()).toEqual({})
    await manager.dispose()
  })

  it("resolveProfileForRequest resolves the bound profile or the default", async () => {
    const { router, manager, sessionBindings, defaultInfo } = makeFixture()
    await sessionBindings.set("ses_1", "alpha")

    expect(await router.resolveProfileForRequest(postInput("ses_1").input, postInput("ses_1").init)).toMatchObject({ id: "alpha" })
    expect(await router.resolveProfileForRequest(postInput(undefined).input, postInput(undefined).init)).toMatchObject({ id: "system" })
    expect(await router.resolveProfileForRequest(postInput("ses_2").input, postInput("ses_2").init)).toMatchObject({ id: "system" })
    expect(await sessionBindings.get("ses_2")).toBe("system")
    await manager.dispose()
  })

  it("ensureDefaultConnection ensures the default stack connection", async () => {
    const { router, manager, defaultInfo } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    const ensureSpy = vi.spyOn(defaultStack.transport, "ensureConnection")
    await router.ensureDefaultConnection()
    expect(ensureSpy).toHaveBeenCalledTimes(1)
    await manager.dispose()
  })

  it("selectSessionProfile before any stored history succeeds and moves subsequent requests", async () => {
    const { router, manager, sessionBindings, defaultInfo, alphaInfo } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const result = await router.selectSessionProfile("ses_1", "alpha")
    expect(result).toEqual({ ok: true, previous: undefined, unchanged: false, hadStoredSession: false })

    const res = await router.fetch(postInput("ses_1").input, postInput("ses_1").init)
    expect(res.status).toBe(200)
    expect(alphaStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    expect(await sessionBindings.get("ses_1")).toBe("alpha")
    await manager.dispose()
  })

  it("selectSessionProfile after stored history succeeds with S6 supported, clears mappings, and dispatches to the new stack", async () => {
    const { router, manager, sessionBindings, defaultInfo, alphaInfo, storage, opencodeStorage, profileService } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await profileService.bindSession("ses_1", "system")
    await createOpencodeSessionStore(opencodeStorage, "system").save({
      v: 1,
      keyID: "primary:ses_1",
      openCodeSessionID: "ses_1",
      agySessionID: "agy-default-1",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    expect(await manager.hasStoredSession("system", "ses_1")).toBe(true)

    const result = await router.selectSessionProfile("ses_1", "alpha")
    expect(result).toEqual({
      ok: true,
      previous: "system",
      unchanged: false,
      hadStoredSession: true,
      continuedConversation: false,
    })
    expect(await manager.hasStoredSession("system", "ses_1")).toBe(false)
    expect(await sessionBindings.get("ses_1")).toBe("alpha")

    await router.fetch(postInput("ses_1").input, postInput("ses_1").init)
    expect(alphaStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it("selectSessionProfile after stored history returns replay-required when S6 is unsupported", async () => {
    const { router, manager, sessionBindings, defaultInfo, alphaInfo, storage, opencodeStorage, profileService } = makeFixture({ replaySupported: false })
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await profileService.bindSession("ses_1", "system")
    await createOpencodeSessionStore(opencodeStorage, "system").save({
      v: 1,
      keyID: "primary:ses_1",
      openCodeSessionID: "ses_1",
      agySessionID: "agy-default-1",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    expect(await manager.hasStoredSession("system", "ses_1")).toBe(true)

    const result = await router.selectSessionProfile("ses_1", "alpha")
    expect(result).toEqual({ ok: false, code: "replay-required", message: expect.any(String) })
    expect(await sessionBindings.get("ses_1")).toBe("system")
    expect(await manager.hasStoredSession("system", "ses_1")).toBe(true)

    await router.fetch(postInput("ses_1").input, postInput("ses_1").init)
    expect(defaultStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(alphaStack.transport.fetch).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it("selectSessionProfile rejects an unknown profile without dispatching", async () => {
    const { router, manager, sessionBindings, defaultInfo } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const result = await router.selectSessionProfile("ses_1", "nope")
    expect(result).toEqual({ ok: false, code: "profile-not-found", message: expect.any(String) })
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    expect(await sessionBindings.get("ses_1")).toBeUndefined()
    await manager.dispose()
  })
})

describe("ProfileRequestRouter bench guard", () => {
  it("throws before dispatching when the resolved profile is benched, with message and appeal URL", async () => {
    const { router, manager, healthStore, defaultInfo } = makeFixture()
    await healthStore.bench("system", {
      kind: "tos_disabled",
      message: "tos disabled this account",
      appealUrl: "https://antigravity.google.com/appeal",
    })
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await expect(router.fetch(postInput("ses_1").input, postInput("ses_1").init)).rejects.toThrow(
      /tos disabled this account/,
    )
    await expect(router.fetch(postInput("ses_1").input, postInput("ses_1").init)).rejects.toThrow(/https:\/\/antigravity\.google\.com\/appeal/)
    // The benched profile is never spawned or dispatched to.
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it("never calls another profile when the bound profile is benched", async () => {
    const { router, manager, healthStore, sessionBindings, defaultInfo, alphaInfo } = makeFixture()
    await sessionBindings.set("ses_1", "alpha")
    await healthStore.bench("alpha", { kind: "license_required", message: "license required" })
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await expect(router.fetch(postInput("ses_1").input, postInput("ses_1").init)).rejects.toThrow(/license required/)
    expect(alphaStack.transport.fetch).not.toHaveBeenCalled()
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it("a second turn fails immediately even after runtime disposal, without spawning", async () => {
    const { router, manager, healthStore, getSpawnCount, defaultInfo, env, root, opencodeStorage, sessionBindings, profileService } = makeFixture()
    await healthStore.bench("system", { kind: "verification_required", message: "verify your account" })
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await expect(router.fetch(postInput("ses_1").input, postInput("ses_1").init)).rejects.toThrow(/verify your account/)
    expect(manager.hasLiveRuntime("default")).toBe(false)
    expect(getSpawnCount()).toBe(0)

    await manager.dispose()
    // A fresh manager over the same storage still sees the persistent bench and
    // fails without spawning a child.
    const freshManager = new ProfileRuntimeManager({
      sessionBindings,
      storage: opencodeStorage,
      transportConfig: baseConfig as never,
      cwd: root,
      spawnProcess: () => createFakeAgy("catalog"),
      registry: new ChildRegistry(4),
      baseEnv: env,
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
      buildProfileRuntimeEnvironment,
    })
    const freshHealthStore = createProfileHealthStore(opencodeStorage)
    const freshHealthService = new ProfileHealthService({
      store: freshHealthStore,
      manager: freshManager,
      sessionBindings,
      storage: opencodeStorage,
      builtinName: "system",
    })
    const freshRouter = new ProfileRequestRouter({
      manager: freshManager,
      profileService,
      sessionBindings,
      healthService: freshHealthService,
    })
    const freshStack = freshManager.getStack(defaultInfo)
    vi.spyOn(freshStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    await expect(freshRouter.fetch(postInput("ses_2").input, postInput("ses_2").init)).rejects.toThrow(/verify your account/)
    expect(freshManager.hasLiveRuntime("default")).toBe(false)
    expect(getSpawnCount()).toBe(0)
    await freshManager.dispose()
  })

  it("retryAfterReview clears only after the explicit call, disposes only that stack, and permits a new child", async () => {
    const { router, manager, healthStore, healthService, defaultInfo, alphaInfo, sessionBindings } = makeFixture()
    await healthStore.bench("system", { kind: "tos_disabled", message: "tos disabled" })
    await healthStore.bench("alpha", { kind: "license_required", message: "license required" })

    // Bring both stacks live.
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    await defaultStack.transport.ensureConnection()
    await alphaStack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("system")).toBe(true)
    expect(manager.hasLiveRuntime("alpha")).toBe(true)

    // Before retry, both benches persist and both profiles fail.
    await expect(router.fetch(postInput("ses_1").input, postInput("ses_1").init)).rejects.toThrow(/tos disabled/)
    await sessionBindings.set("ses_2", "alpha")
    await expect(router.fetch(postInput("ses_2").input, postInput("ses_2").init)).rejects.toThrow(/license required/)

    // retryAfterReview clears only the alpha bench.
    await healthService.retryAfterReview("alpha")
    expect(await healthStore.getBench("alpha")).toBeUndefined()
    // Legacy "default" alias resolves to the built-in "system" bench via the health service.
    expect(await healthService.get("default")).toMatchObject({ kind: "tos_disabled" })

    // Only alpha's stack was disposed; built-in remains live.
    expect(manager.hasLiveRuntime("alpha")).toBe(false)
    expect(manager.hasLiveRuntime("system")).toBe(true)

    // Alpha now permits a new child.
    const newAlphaStack = manager.getStack(alphaInfo)
    expect(newAlphaStack).not.toBe(alphaStack)
    await newAlphaStack.transport.ensureConnection()
    expect(manager.hasLiveRuntime("alpha")).toBe(true)
    await manager.dispose()
  })

  it("a notice on profile A leaves profile B usable", async () => {
    const { router, manager, healthStore, sessionBindings, defaultInfo, alphaInfo } = makeFixture()
    await healthStore.bench("alpha", { kind: "tos_disabled", message: "alpha tos", appealUrl: "https://antigravity.google.com/appeal" })

    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    // A session bound to alpha fails.
    await sessionBindings.set("ses-a", "alpha")
    await expect(router.fetch(postInput("ses-a").input, postInput("ses-a").init)).rejects.toThrow(/alpha tos/)

    // A session bound to system (profile B) still dispatches to its own stack.
    await sessionBindings.set("ses-b", "system")
    const res = await router.fetch(postInput("ses-b").input, postInput("ses-b").init)
    expect(res.status).toBe(200)
    expect(defaultStack.transport.fetch).toHaveBeenCalledTimes(1)
    expect(alphaStack.transport.fetch).not.toHaveBeenCalled()
    await manager.dispose()
  })

  it("re-selecting the already-bound healthy profile is a no-op and preserves stored records", async () => {
    const { router, manager, opencodeStorage, profileService, diagnostics } = makeFixture()
    await profileService.bindSession("ses_1", "system")
    await createOpencodeSessionStore(opencodeStorage, "system").save({
      v: 1,
      keyID: "primary:ses_1",
      openCodeSessionID: "ses_1",
      agySessionID: "agy-default-1",
      modelID: "gemini-4-neon-high",
      fingerprints: ["fp1"],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })

    const result = await router.selectSessionProfile("ses_1", "system")
    expect(result).toEqual({ ok: true, previous: "system", unchanged: true, hadStoredSession: false })
    expect(await manager.hasStoredSession("system", "ses_1")).toBe(true)
    expect(diagnostics.some((d) => d.message === "ACP: session profile switched")).toBe(false)
    await manager.dispose()
  })

  it("refuses selecting a benched profile (including same profile) without modifying bindings or records", async () => {
    const { router, manager, healthStore, sessionBindings, opencodeStorage, profileService } = makeFixture()
    await profileService.bindSession("ses_1", "alpha")
    await createOpencodeSessionStore(opencodeStorage, "alpha").save({
      v: 1,
      keyID: "primary:ses_1",
      openCodeSessionID: "ses_1",
      agySessionID: "agy-alpha-1",
      modelID: "gemini-4-neon-high",
      fingerprints: ["fp1"],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    await healthStore.bench("alpha", {
      kind: "license_required",
      message: "alpha license required",
      appealUrl: "https://antigravity.google.com/appeal",
    })

    // Re-selecting the currently bound benched profile is refused.
    const sameResult = await router.selectSessionProfile("ses_1", "alpha")
    expect(sameResult).toEqual({
      ok: false,
      code: "profile-benched",
      message: "alpha license required https://antigravity.google.com/appeal",
    })

    // Switching another session to the benched profile is also refused.
    await profileService.bindSession("ses_2", "system")
    const crossResult = await router.selectSessionProfile("ses_2", "alpha")
    expect(crossResult).toEqual({
      ok: false,
      code: "profile-benched",
      message: "alpha license required https://antigravity.google.com/appeal",
    })
    expect(await sessionBindings.get("ses_2")).toBe("system")
    expect(await sessionBindings.get("ses_1")).toBe("alpha")
    expect(await manager.hasStoredSession("alpha", "ses_1")).toBe(true)
    await manager.dispose()
  })

  it("detects and awaits deletion of all four old profile keys after a cold start without calling sessionBindings.remove", async () => {
    const { router, manager, sessionBindings, opencodeStorage, profileService, storage, diagnostics } = makeFixture()
    await profileService.bindSession("ses_1", "system")
    const oldStore = createOpencodeSessionStore(opencodeStorage, "system")
    for (const keyID of ["primary:ses_1", "aux:ses_1:title", "aux:ses_1:compaction", "aux:ses_1:generate"]) {
      await oldStore.save({
        v: 1,
        keyID,
        openCodeSessionID: "ses_1",
        agySessionID: `agy-${keyID}`,
        modelID: "gemini-4-neon-high",
        fingerprints: [],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      })
    }
    const removeBindingSpy = vi.spyOn(sessionBindings, "remove")

    // Do NOT call manager.getStack(defaultInfo): simulate a cold start.
    expect(await manager.hasStoredSession("system", "ses_1")).toBe(true)

    const result = await router.selectSessionProfile("ses_1", "alpha")
    expect(result).toEqual({
      ok: true,
      previous: "system",
      unchanged: false,
      hadStoredSession: true,
      continuedConversation: false,
    })
    expect(removeBindingSpy).not.toHaveBeenCalled()
    expect(await sessionBindings.get("ses_1")).toBe("alpha")
    for (const keyID of ["primary:ses_1", "aux:ses_1:title", "aux:ses_1:compaction", "aux:ses_1:generate"]) {
      expect(storage.get(`acp/session/system/${keyID}`)).toBeUndefined()
    }
    expect(diagnostics).toContainEqual({
      level: "warn",
      message: "ACP: session profile switched",
      fields: {
        openCodeSessionID: "ses_1",
        previousProfileID: "system",
        targetProfileID: "alpha",
        hadStoredSession: true,
        clearedKeysCount: 4,
      },
    })
    await manager.dispose()
  })

  it("logs a debug diagnostic when switching a session without stored history", async () => {
    const { router, manager, diagnostics } = makeFixture()
    const result = await router.selectSessionProfile("ses_new", "alpha")
    expect(result).toEqual({ ok: true, previous: undefined, unchanged: false, hadStoredSession: false })
    expect(diagnostics).toContainEqual({
      level: "debug",
      message: "ACP: session profile switched",
      fields: {
        openCodeSessionID: "ses_new",
        previousProfileID: null,
        targetProfileID: "alpha",
        hadStoredSession: false,
        clearedKeysCount: 0,
      },
    })
    await manager.dispose()
  })

  it("preserves shared primary session across profile switches even when replaySupported is false", async () => {
    const xdgData = makeRoot()
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = xdgData
    const { router, manager, sessionBindings, storage, profileService, diagnostics } = makeFixture({
      replaySupported: false,
      mcpScope: "managed",
      geminiDir: "",
    })
    try {
      await profileService.bindSession("ses_shared", "system")
      const sharedRecord = {
        v: 1 as const,
        keyID: "primary:ses_shared",
        openCodeSessionID: "ses_shared",
        agySessionID: "agy-shared-1",
        modelID: "gemini-4-neon-high",
        fingerprints: ["fp-1"],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      }
      storage.set("acp/session/shared/primary:ses_shared", sharedRecord)
      storage.set("acp/session/system/aux:ses_shared:title", {
        ...sharedRecord,
        keyID: "aux:ses_shared:title",
        agySessionID: "agy-default-title",
      })

      const result = await router.selectSessionProfile("ses_shared", "alpha")
      expect(result).toEqual({
        ok: true,
        previous: "system",
        unchanged: false,
        hadStoredSession: true,
        continuedConversation: true,
      })
      expect(await sessionBindings.get("ses_shared")).toBe("alpha")
      expect(storage.get("acp/session/shared/primary:ses_shared")).toEqual(sharedRecord)
      expect(storage.has("acp/session/system/aux:ses_shared:title")).toBe(false)
      expect(diagnostics).toContainEqual({
        level: "debug",
        message: "ACP: session profile switched",
        fields: {
          openCodeSessionID: "ses_shared",
          previousProfileID: "system",
          targetProfileID: "alpha",
          hadStoredSession: true,
          clearedKeysCount: 3,
          continuedConversation: true,
        },
      })
    } finally {
      if (previous === undefined) {
        delete process.env.XDG_DATA_HOME
      } else {
        process.env.XDG_DATA_HOME = previous
      }
      await manager.dispose()
    }
  })

  it("migrates legacy profile-scoped primary record into shared during selectSessionProfile", async () => {
    const xdgData = makeRoot()
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = xdgData
    const { router, manager, sessionBindings, storage, profileService } = makeFixture({
      replaySupported: false,
      mcpScope: "managed",
      geminiDir: "",
    })
    try {
      await profileService.bindSession("ses_mig", "system")
      const legacyRecord = {
        v: 1 as const,
        keyID: "primary:ses_mig",
        openCodeSessionID: "ses_mig",
        agySessionID: "agy-mig-1",
        modelID: "gemini-4-neon-high",
        fingerprints: ["fp-mig"],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      }
      storage.set("acp/session/system/primary:ses_mig", legacyRecord)

      const result = await router.selectSessionProfile("ses_mig", "alpha")
      expect(result).toEqual({
        ok: true,
        previous: "system",
        unchanged: false,
        hadStoredSession: true,
        continuedConversation: true,
      })
      expect(await sessionBindings.get("ses_mig")).toBe("alpha")
      expect(storage.get("acp/session/shared/primary:ses_mig")).toEqual(legacyRecord)
      expect(storage.has("acp/session/system/primary:ses_mig")).toBe(false)
    } finally {
      if (previous === undefined) {
        delete process.env.XDG_DATA_HOME
      } else {
        process.env.XDG_DATA_HOME = previous
      }
      await manager.dispose()
    }
  })

  it("refuses explicit acp_gemini_dir switches with replay-required when replaySupported is false", async () => {
    const explicitDir = makeRoot()
    const { router, manager, sessionBindings, storage, profileService } = makeFixture({
      replaySupported: false,
      mcpScope: "custom",
      geminiDir: explicitDir,
    })
    try {
      await profileService.bindSession("ses_exp", "system")
      storage.set("acp/session/system/primary:ses_exp", {
        v: 1,
        keyID: "primary:ses_exp",
        openCodeSessionID: "ses_exp",
        agySessionID: "agy-exp-1",
        modelID: "gemini-4-neon-high",
        fingerprints: [],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      })

      const result = await router.selectSessionProfile("ses_exp", "alpha")
      expect(result).toEqual({ ok: false, code: "replay-required", message: expect.any(String) })
      expect(await sessionBindings.get("ses_exp")).toBe("system")
      expect(storage.has("acp/session/system/primary:ses_exp")).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it("resolveProfile(undefined) resolves the current default account uniformly without builtin flag", async () => {
    const { router, manager, profileService } = makeFixture()
    try {
      await profileService.setDefault("alpha")
      const resolved = await router.resolveProfileForRequest(postInput(undefined).input, postInput(undefined).init)
      expect(resolved).toMatchObject({ id: "alpha", builtin: false, currentDefault: true })
    } finally {
      await manager.dispose()
    }
  })

  it("refuses fetch, ensureDefaultConnection, and resolveProfileForRequest immediately when zero accounts exist", async () => {
    const { router, manager, writeConfig, getSpawnCount, paths } = makeFixture()
    writeConfig({ ...DEFAULT_CONFIG, config_version: 3, default_account: "", accounts: {} })
    const getStackSpy = vi.spyOn(manager, "getStack")
    const getStackForModelSpy = vi.spyOn(manager, "getStackForModel")
    const freshSystemHome = join(paths.profilesDir, "nonexistent-new")
    try {
      await expect(router.fetch(postInput("ses_empty").input, postInput("ses_empty").init)).rejects.toThrow(
        NO_ACCOUNT_ERROR_MESSAGE,
      )
      await expect(router.fetch(postInput(undefined).input, postInput(undefined).init)).rejects.toThrow(
        NO_ACCOUNT_ERROR_MESSAGE,
      )
      await expect(router.ensureDefaultConnection()).rejects.toThrow(NO_ACCOUNT_ERROR_MESSAGE)
      await expect(
        router.resolveProfileForRequest(postInput("ses_empty").input, postInput("ses_empty").init),
      ).rejects.toThrow(NO_ACCOUNT_ERROR_MESSAGE)
      expect(getStackSpy).not.toHaveBeenCalled()
      expect(getStackForModelSpy).not.toHaveBeenCalled()
      expect(getSpawnCount()).toBe(0)
      expect(existsSync(freshSystemHome)).toBe(false)
      expect(await router.selectSessionProfile("ses_empty", "system")).toEqual({
        ok: false,
        code: "profile-not-found",
        message: expect.any(String),
      })
    } finally {
      await manager.dispose()
    }
  })

  it("reports unknown, cold/restart, and persists cold/account snapshot after profile switch", async () => {
    const { router, manager, storage, profileService } = makeFixture()
    const emitSpy = vi.spyOn(manager, "emitSessionCacheStateChange")
    try {
      expect(await router.getSessionCacheState("ses_unbound")).toEqual({
        sessionID: "ses_unbound",
        state: "unknown",
      })

      await profileService.bindSession("ses_restart", "system")
      expect(await router.getSessionCacheState("ses_restart")).toEqual({
        sessionID: "ses_restart",
        state: "unknown",
      })

      storage.set("acp/session/system/primary:ses_restart", {
        v: 1,
        keyID: "primary:ses_restart",
        openCodeSessionID: "ses_restart",
        agySessionID: "agy-restart-1",
        modelID: "gemini-4-neon-high",
        fingerprints: [],
        mcpServers: [],
        mcpSignature: "",
        updatedAt: new Date().toISOString(),
      })
      expect(await router.getSessionCacheState("ses_restart")).toEqual({
        sessionID: "ses_restart",
        state: "cold",
        reason: "restart",
      })

      const switched = await router.selectSessionProfile("ses_restart", "alpha")
      expect(switched.ok).toBe(true)
      expect(emitSpy).toHaveBeenCalledWith([
        expect.objectContaining({ sessionID: "ses_restart", state: "cold", reason: "account" }),
      ])
      expect(await router.getSessionCacheState("ses_restart")).toMatchObject({
        sessionID: "ses_restart",
        state: "cold",
        reason: "account",
      })
    } finally {
      emitSpy.mockRestore()
      await manager.dispose()
    }
  })
})

describe("ProfileRequestRouter.resolveTurnStack", () => {
  it("resolves the bound profile and its stack identically to fetch", async () => {
    const { router, manager, sessionBindings, defaultInfo, alphaInfo, profileService } = makeFixture()
    await profileService.bindSession("ses_1", "alpha")
    const defaultStack = manager.getStack(defaultInfo)
    const alphaStack = manager.getStack(alphaInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))
    vi.spyOn(alphaStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const result = await router.resolveTurnStack("ses_1", "gemini-4-neon-high")
    expect(result.profile).toMatchObject({ id: "alpha" })
    expect(result.stack).toBe(alphaStack)
    expect(result.stack).not.toBe(defaultStack)
    expect(await sessionBindings.get("ses_1")).toBe("alpha")
    await manager.dispose()
  })

  it("binds an unmapped session to the default profile and resolves its stack", async () => {
    const { router, manager, sessionBindings, defaultInfo } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const result = await router.resolveTurnStack("ses_1", "gemini-4-neon-high")
    expect(result.profile).toMatchObject({ id: "system" })
    expect(result.stack).toBe(defaultStack)
    expect(await sessionBindings.get("ses_1")).toBe("system")
    await manager.dispose()
  })

  it("resolves the current default profile for a headerless session without persisting", async () => {
    const { router, manager, sessionBindings, defaultInfo } = makeFixture()
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const result = await router.resolveTurnStack(undefined, "gemini-4-neon-high")
    expect(result.profile).toMatchObject({ id: "system" })
    expect(result.stack).toBe(defaultStack)
    expect(await sessionBindings.bindings()).toEqual({})
    await manager.dispose()
  })

  it("fetch delegates to resolveTurnStack for model requests with zero duplication", async () => {
    const { router, manager, defaultInfo } = makeFixture()
    const resolveTurnStackSpy = vi.spyOn(router, "resolveTurnStack")
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    const res = await router.fetch(postInput("ses_1").input, postInput("ses_1").init)
    expect(res.status).toBe(200)
    expect(resolveTurnStackSpy).toHaveBeenCalledWith("ses_1", "gemini-4-neon-high")
    expect(defaultStack.transport.fetch).toHaveBeenCalledTimes(1)
    await manager.dispose()
  })

  it("refuses immediately with NO_ACCOUNT_ERROR_MESSAGE when zero accounts exist", async () => {
    const { router, manager, writeConfig, paths, getSpawnCount } = makeFixture()
    writeConfig({ ...DEFAULT_CONFIG, config_version: 3, default_account: "", accounts: {} })
    const freshSystemHome = join(paths.profilesDir, "nonexistent-new")
    try {
      await expect(router.resolveTurnStack("ses_empty", "gemini-4-neon-high")).rejects.toThrow(
        NO_ACCOUNT_ERROR_MESSAGE,
      )
      await expect(router.resolveTurnStack(undefined, "gemini-4-neon-high")).rejects.toThrow(
        NO_ACCOUNT_ERROR_MESSAGE,
      )
      expect(getSpawnCount()).toBe(0)
      expect(existsSync(freshSystemHome)).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it("rejects benched accounts before resolving the stack", async () => {
    const { router, manager, healthStore, defaultInfo } = makeFixture()
    await healthStore.bench("system", {
      kind: "tos_disabled",
      message: "tos disabled this account",
      appealUrl: "https://antigravity.google.com/appeal",
    })
    const defaultStack = manager.getStack(defaultInfo)
    vi.spyOn(defaultStack.transport, "fetch").mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }))

    await expect(router.resolveTurnStack("ses_1", "gemini-4-neon-high")).rejects.toThrow(
      /tos disabled this account/,
    )
    await expect(router.resolveTurnStack("ses_1", "gemini-4-neon-high")).rejects.toThrow(
      /https:\/\/antigravity\.google\.com\/appeal/,
    )
    expect(defaultStack.transport.fetch).not.toHaveBeenCalled()
    await manager.dispose()
  })
})
