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
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { createSessionProfileStore } from "./store"
import { ProfileService } from "./service"
import { ProfileRuntimeManager } from "./runtime-manager"
import { ProfileRequestRouter } from "./router"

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
}

function profile(id: string, home: string) {
  return { id, home, builtin: id === "default", ownership: id === "default" ? "builtin" : "plugin", currentDefault: id === "default" } as { id: string; home: string; builtin: boolean; ownership: "builtin" | "plugin" | "user"; currentDefault: boolean }
}

function makeFixture(overrides: { replaySupported?: boolean } = {}) {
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
    transportConfig: baseConfig as never,
    cwd: root,
    spawnProcess,
    registry,
    baseEnv: env,
    blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    buildProfileEnvironment,
  })
  const profileService = new ProfileService({
    paths,
    realHome,
    loadState: (directory: string) => loadConfigState(directory, env),
    writeUserConfig: (input) => writeUserConfig({ ...input, directory: configDir, env }),
    sessionBindings,
    activity: {
      hasLiveRuntime: (profileID: string) => manager.hasLiveRuntime(profileID),
      hasLiveTurn: (profileID: string) => manager.hasLiveTurn(profileID),
    },
  })
  const router = new ProfileRequestRouter({
    manager,
    profileService,
    sessionBindings,
    replaySupported: overrides.replaySupported ?? true,
  })
  const defaultInfo = profile("default", realHome)
  const alphaHome = join(stateDir, "profiles", "alpha", "home")
  mkdirSync(alphaHome, { recursive: true })
  writeFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8")
  const alphaInfo = profile("alpha", alphaHome)
  writeConfig({ ...DEFAULT_CONFIG, profiles: { alpha: { home: alphaHome } } })
  return { root, paths, env, realHome, profileService, manager, sessionBindings, router, defaultInfo, alphaInfo, writeConfig, getSpawnCount: () => spawnCount, registry, storage, opencodeStorage, alphaHome }
}

function postInput(sessionID?: string): { input: string; init: RequestInit } {
  const headers: Record<string, string> = {}
  if (sessionID !== undefined) headers["x-opencode-session-id"] = sessionID
  return { input: "https://antigravity-acp.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent", init: { method: "POST", headers, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) } }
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
    expect(await sessionBindings.get("ses_1")).toBe("default")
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
    expect(await router.resolveProfileForRequest(postInput(undefined).input, postInput(undefined).init)).toMatchObject({ id: "default" })
    expect(await router.resolveProfileForRequest(postInput("ses_2").input, postInput("ses_2").init)).toMatchObject({ id: "default" })
    expect(await sessionBindings.get("ses_2")).toBe("default")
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
    expect(result).toEqual({ ok: true, previous: undefined })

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

    await profileService.bindSession("ses_1", "default")
    await createOpencodeSessionStore(opencodeStorage, "default").save({
      v: 1,
      openCodeSessionID: "ses_1",
      agySessionID: "agy-default-1",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    expect(await manager.hasStoredSession("default", "ses_1")).toBe(true)

    const result = await router.selectSessionProfile("ses_1", "alpha")
    expect(result).toEqual({ ok: true, previous: "default" })
    expect(await manager.hasStoredSession("default", "ses_1")).toBe(false)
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

    await profileService.bindSession("ses_1", "default")
    await createOpencodeSessionStore(opencodeStorage, "default").save({
      v: 1,
      openCodeSessionID: "ses_1",
      agySessionID: "agy-default-1",
      modelID: "gemini-4-neon-high",
      fingerprints: [],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    expect(await manager.hasStoredSession("default", "ses_1")).toBe(true)

    const result = await router.selectSessionProfile("ses_1", "alpha")
    expect(result).toEqual({ ok: false, code: "replay-required", message: expect.any(String) })
    expect(await sessionBindings.get("ses_1")).toBe("default")
    expect(await manager.hasStoredSession("default", "ses_1")).toBe(true)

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
