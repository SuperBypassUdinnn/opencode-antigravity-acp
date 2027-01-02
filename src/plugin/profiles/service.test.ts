// Purpose: Unit tests for src/plugin/profiles/service.ts covering Config v3 ProfileService list, registerPromotedAccount, setDefault, resolveForSession, bindSession, and uniform deleteProfile down to zero accounts.
// Data & Logic Flow: vitest suites build a fixture with loadConfigState/writeUserConfig stubs and assert zero-account behavior, uniform derived-root accounts, default promotion, email-hash/bench cleanup, and stale staging pruning.
// Key Components: ProfileService, ProfileServiceDeps, ProfileInfo, isDefaultHomeProfile, createFixture

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, it, vi } from "vitest"

import { loadConfigState } from "../config/loader"
import { writeUserConfig } from "../config/writer"
import { DEFAULT_CONFIG, type AntigravityConfig } from "../config/schema"
import type { PluginPaths } from "../paths"
import { createSessionProfileStore } from "./store"
import { createProfileHealthStore, type BenchRecord } from "./health"
import { createAccountEmailHashStore, hashAccountEmail } from "./email-hashes"
import { builtinProfileHome, createStagingAccountHome, promoteStagingAccountHome } from "./home"
import { isDefaultHomeProfile, NO_ACCOUNT_ERROR_MESSAGE, ProfileService, type ProfileServiceDeps } from "./service"

const roots: string[] = []

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-service-test-"))
  roots.push(root)
  return root
}

interface Fixture {
  root: string
  paths: PluginPaths
  env: NodeJS.ProcessEnv
  realHome: string
  storage: Map<string, unknown>
  sessionBindings: ReturnType<typeof createSessionProfileStore>
  healthStore: ReturnType<typeof createProfileHealthStore>
  emailHashStore: ReturnType<typeof createAccountEmailHashStore>
  diagnostics: string[]
  disposedStacks: string[]
  activity: { hasLiveRuntime: ReturnType<typeof vi.fn>; hasLiveTurn: ReturnType<typeof vi.fn> }
  writeConfig: (config: AntigravityConfig) => void
  newService: (
    overrides?: Partial<
      Pick<
        ProfileServiceDeps,
        | "parentSessionID"
        | "healthStore"
        | "emailHashStore"
        | "disposeProfileStack"
        | "activity"
        | "writeUserConfig"
        | "managedGeminiRoot"
        | "migrationRename"
      >
    >,
  ) => ProfileService
}

function createFixture(): Fixture {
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
  const writeConfig = (config: AntigravityConfig): void => {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(configPath, JSON.stringify(config), "utf-8")
  }

  const storage = new Map<string, unknown>()
  const opencodeStorage = {
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => {
      storage.set(key, value)
    },
    remove: async (key: string) => {
      storage.delete(key)
    },
  }
  const sessionBindings = createSessionProfileStore(opencodeStorage)
  const healthStore = createProfileHealthStore(opencodeStorage)
  const emailHashStore = createAccountEmailHashStore(opencodeStorage)

  const diagnostics: string[] = []
  const disposedStacks: string[] = []
  const activity = {
    hasLiveRuntime: vi.fn(() => false),
    hasLiveTurn: vi.fn(() => false),
  }

  const newService = (
    overrides?: Partial<
      Pick<
        ProfileServiceDeps,
        | "parentSessionID"
        | "healthStore"
        | "emailHashStore"
        | "disposeProfileStack"
        | "activity"
        | "writeUserConfig"
        | "managedGeminiRoot"
        | "migrationRename"
      >
    >,
  ): ProfileService =>
    new ProfileService({
      paths,
      realHome,
      loadState: (directory: string) => loadConfigState(directory, env),
      writeUserConfig: (input) =>
        writeUserConfig({
          ...input,
          directory: configDir,
          env,
          updates: input.updates,
        }),
      sessionBindings,
      healthStore,
      emailHashStore,
      disposeProfileStack: async (accountID: string) => {
        disposedStacks.push(accountID)
      },
      managedGeminiRoot: () => join(stateDir, "legacy-managed-gemini"),
      activity,
      onDiagnostic: (message: string) => {
        diagnostics.push(message)
      },
      ...overrides,
    })

  return {
    root,
    paths,
    env,
    realHome,
    storage,
    sessionBindings,
    healthStore,
    emailHashStore,
    diagnostics,
    disposedStacks,
    activity,
    writeConfig,
    newService,
  }
}

function readConfigFile(path: string): AntigravityConfig {
  return JSON.parse(readFileSync(path, "utf-8")) as AntigravityConfig
}

const benchRecord = (overrides: Partial<BenchRecord> = {}): BenchRecord => ({
  kind: "tos_disabled",
  message: "account disabled",
  appealUrl: "https://antigravity.google.com/appeal",
  recordedAt: new Date().toISOString(),
  ...overrides,
})

describe("ProfileService.list (Config v3)", () => {
  it("returns an empty list on fresh config without creating a system home", async () => {
    const f = createFixture()
    const service = f.newService()

    const infos = await service.list()

    expect(infos).toEqual([])
    expect(existsSync(builtinProfileHome(f.paths))).toBe(false)
  })

  it("lists accounts uniformly with ownership and currentDefault flags (including migrated system)", async () => {
    const f = createFixture()
    const systemHome = builtinProfileHome(f.paths)
    const alphaHome = join(f.paths.profilesDir, "alpha", "home")
    const betaHome = join(f.paths.profilesDir, "beta", "home")
    mkdirSync(systemHome, { recursive: true })
    mkdirSync(alphaHome, { recursive: true })
    mkdirSync(betaHome, { recursive: true })
    writeFileSync(
      join(systemHome, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 2, storageId: "builtin", profileId: "system" }),
      "utf8",
    )
    writeFileSync(
      join(alphaHome, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 1, profileId: "alpha" }),
      "utf8",
    )

    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "system",
      accounts: {
        system: { home: systemHome },
        alpha: { home: alphaHome },
        beta: { home: betaHome },
      },
    })

    const service = f.newService()
    const infos = await service.list()

    expect(infos).toEqual([
      { id: "system", home: systemHome, builtin: false, ownership: "plugin", currentDefault: true },
      { id: "alpha", home: alphaHome, builtin: false, ownership: "plugin", currentDefault: false },
      { id: "beta", home: betaHome, builtin: false, ownership: "user", currentDefault: false },
    ])
  })

  it.each([
    { label: "inherit", overrides: { acp_mcp_scope: "inherit" as const, acp_gemini_dir: "" } },
    { label: "isolated", overrides: { acp_mcp_scope: "isolated" as const, acp_gemini_dir: "" } },
    { label: "custom", overrides: { acp_mcp_scope: "custom" as const, acp_gemini_dir: "" } },
    { label: "explicit gemini dir", overrides: { acp_mcp_scope: "managed" as const, acp_gemini_dir: "/tmp/custom-gemini" } },
  ])("falls back to realHome with legacyMode for escape hatch: $label", async ({ overrides }) => {
    const f = createFixture()
    f.writeConfig({ ...DEFAULT_CONFIG, ...overrides })
    const service = f.newService()

    const infos = await service.list()
    expect(infos).toEqual([
      {
        id: "system",
        home: f.realHome,
        builtin: true,
        ownership: "builtin",
        legacyMode: true,
        currentDefault: true,
      },
    ])
  })

  it("prunes stale staging homes at construction", () => {
    const f = createFixture()
    const stale = createStagingAccountHome(f.paths)
    const fresh = createStagingAccountHome(f.paths)
    const old = new Date(Date.now() - 2 * 3_600_000)
    utimesSync(stale.stagingDir, old, old)

    f.newService()

    expect(existsSync(stale.stagingDir)).toBe(false)
    expect(existsSync(fresh.stagingDir)).toBe(true)
  })
})

describe("isDefaultHomeProfile", () => {
  it("returns true only for legacy built-in profiles", () => {
    expect(isDefaultHomeProfile({ builtin: true, legacyMode: true })).toBe(true)
    expect(isDefaultHomeProfile({ builtin: true, legacyMode: false })).toBe(false)
    expect(isDefaultHomeProfile({ builtin: true })).toBe(false)
    expect(isDefaultHomeProfile({ builtin: false, legacyMode: true })).toBe(false)
    expect(isDefaultHomeProfile({ builtin: false })).toBe(false)
  })
})

describe("ProfileService legacy managed root migration", () => {
  it("migrates legacy managed root once when system is registered at builtinProfileHome", async () => {
    const f = createFixture()
    const legacyRoot = join(f.root, "legacy-managed")
    mkdirSync(legacyRoot, { recursive: true })
    writeFileSync(join(legacyRoot, "data.txt"), "kept", "utf8")
    const systemHome = builtinProfileHome(f.paths)
    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: systemHome } },
    })
    const service = f.newService({ managedGeminiRoot: () => legacyRoot })

    const first = await service.list()
    const second = await service.list()

    expect(first[0]?.home).toBe(systemHome)
    expect(first[0]?.builtin).toBe(false)
    expect(first[0]?.legacyMode).toBeUndefined()
    expect(second[0]?.home).toBe(systemHome)
    expect(existsSync(legacyRoot)).toBe(false)
    expect(readFileSync(join(systemHome, ".gemini", "data.txt"), "utf8")).toBe("kept")
  })

  it("caches fallback-legacy and resolves system to realHome with legacyMode when rename fails", async () => {
    const f = createFixture()
    const legacyRoot = join(f.root, "legacy-managed")
    mkdirSync(legacyRoot, { recursive: true })
    const systemHome = builtinProfileHome(f.paths)
    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: systemHome } },
    })
    const rename = vi.fn(() => {
      const err = new Error("cross-device link") as NodeJS.ErrnoException
      err.code = "EXDEV"
      throw err
    })
    const service = f.newService({
      managedGeminiRoot: () => legacyRoot,
      migrationRename: rename,
    })

    const first = await service.list()
    const second = await service.resolveForSession("ses-1")

    expect(rename).toHaveBeenCalledTimes(1)
    expect(first[0]).toMatchObject({ home: f.realHome, builtin: true, legacyMode: true })
    expect(second).toMatchObject({ home: f.realHome, builtin: true, legacyMode: true })
    expect(f.diagnostics.some((m) => m.includes("legacy mode"))).toBe(true)
  })
})

describe("ProfileService.registerPromotedAccount", () => {
  it("registers the first promoted account and sets default_account automatically", async () => {
    const f = createFixture()
    const service = f.newService()
    const staging = createStagingAccountHome(f.paths)
    const promoted = promoteStagingAccountHome({ paths: f.paths, stagingID: staging.stagingID })

    const registered = await service.registerPromotedAccount(promoted.accountID, promoted.home)

    expect(registered.becameDefault).toBe(true)
    expect(registered.profile).toEqual({
      id: promoted.accountID,
      home: promoted.home,
      builtin: false,
      ownership: "plugin",
      currentDefault: true,
    })

    const config = readConfigFile(f.paths.userConfigPath)
    expect(config.config_version).toBe(3)
    expect(config.default_account).toBe(promoted.accountID)
    expect(config.accounts).toEqual({ [promoted.accountID]: { home: promoted.home } })
  })

  it("keeps existing default_account when registering subsequent accounts", async () => {
    const f = createFixture()
    const service = f.newService()
    const first = promoteStagingAccountHome({
      paths: f.paths,
      stagingID: createStagingAccountHome(f.paths).stagingID,
    })
    const second = promoteStagingAccountHome({
      paths: f.paths,
      stagingID: createStagingAccountHome(f.paths).stagingID,
    })

    const r1 = await service.registerPromotedAccount(first.accountID, first.home)
    const r2 = await service.registerPromotedAccount(second.accountID, second.home)

    expect(r1.becameDefault).toBe(true)
    expect(r2.becameDefault).toBe(false)
    expect(r2.profile.currentDefault).toBe(false)
    expect(readConfigFile(f.paths.userConfigPath).default_account).toBe(first.accountID)
  })

  it("promotes the first registered account when accounts is empty despite a stale default_account", async () => {
    const f = createFixture()
    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "stale-account",
      accounts: {},
    })
    const service = f.newService()
    const promoted = promoteStagingAccountHome({
      paths: f.paths,
      stagingID: createStagingAccountHome(f.paths).stagingID,
    })

    const registered = await service.registerPromotedAccount(promoted.accountID, promoted.home)

    expect(registered.becameDefault).toBe(true)
    expect(registered.profile.currentDefault).toBe(true)
    expect(readConfigFile(f.paths.userConfigPath).default_account).toBe(promoted.accountID)
  })

  it("allows registering more than 10 accounts with no cap", async () => {
    const f = createFixture()
    const service = f.newService()

    for (let i = 0; i < 12; i += 1) {
      const promoted = promoteStagingAccountHome({
        paths: f.paths,
        stagingID: createStagingAccountHome(f.paths).stagingID,
      })
      await service.registerPromotedAccount(promoted.accountID, promoted.home)
    }

    const list = await service.list()
    expect(list).toHaveLength(12)
  })

  it("rejects reserved or invalid account IDs", async () => {
    const f = createFixture()
    const service = f.newService()

    await expect(service.registerPromotedAccount("default", "/tmp/x")).rejects.toThrow(/invalid/i)
    await expect(service.registerPromotedAccount("alice@gmail.com", "/tmp/x")).rejects.toThrow(/invalid/i)
    await expect(service.registerPromotedAccount("bad/id", "/tmp/x")).rejects.toThrow(/invalid/i)
  })
})

describe("ProfileService.setDefault and bindSession", () => {
  it("setDefault persists default_account and rejects missing IDs", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const b = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount(b.accountID, b.home)

    await expect(service.setDefault("nope")).rejects.toThrow(/not found/)
    await service.setDefault(b.accountID)

    const infos = await service.list()
    expect(infos.find((p) => p.id === b.accountID)?.currentDefault).toBe(true)
    expect(infos.find((p) => p.id === a.accountID)?.currentDefault).toBe(false)
    expect(readConfigFile(f.paths.userConfigPath).default_account).toBe(b.accountID)
  })

  it("bindSession binds a valid account and returns the previous binding", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const b = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount(b.accountID, b.home)

    expect(await service.bindSession("ses-1", a.accountID)).toEqual({})
    expect(await service.bindSession("ses-1", b.accountID)).toEqual({ previous: a.accountID })
    expect(await f.sessionBindings.get("ses-1")).toBe(b.accountID)
    await expect(service.bindSession("ses-1", "nope")).rejects.toThrow(/not found/)
  })
})

describe("ProfileService.resolveForSession", () => {
  it("throws NO_ACCOUNT_ERROR_MESSAGE when zero accounts exist", async () => {
    const f = createFixture()
    const service = f.newService()

    await expect(service.resolveForSession("ses-1")).rejects.toThrow(NO_ACCOUNT_ERROR_MESSAGE)
    expect(await f.sessionBindings.bindings()).toEqual({})
  })

  it("binds default_account to a new session and keeps existing binding after default changes", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const b = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount(b.accountID, b.home)

    expect((await service.resolveForSession("ses-1")).id).toBe(a.accountID)
    await service.setDefault(b.accountID)
    expect((await service.resolveForSession("ses-1")).id).toBe(a.accountID)
    expect((await service.resolveForSession("ses-2")).id).toBe(b.accountID)
  })

  it("removes a stale binding, rebinds to default_account, and emits diagnostic", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const b = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount(b.accountID, b.home)
    await service.bindSession("ses-1", a.accountID)
    await service.deleteProfile(a.accountID, { deleteHome: true })

    // Re-seed stale binding directly.
    await f.sessionBindings.set("ses-1", a.accountID)

    const resolved = await service.resolveForSession("ses-1")
    expect(resolved.id).toBe(b.accountID)
    expect(await f.sessionBindings.get("ses-1")).toBe(b.accountID)
    expect(f.diagnostics.some((m) => m.includes("ses-1") && m.includes(a.accountID))).toBe(true)
  })

  it("inherits parent session account and fails open on cycle or throw", async () => {
    const f = createFixture()
    const parents = new Map<string, string>([
      ["child", "parent"],
      ["cyc-a", "cyc-b"],
      ["cyc-b", "cyc-a"],
    ])
    const service = f.newService({
      parentSessionID: async (id) => {
        if (id === "boom") throw new Error("lookup failed")
        return parents.get(id)
      },
    })
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const b = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount(b.accountID, b.home)
    await service.bindSession("parent", b.accountID)

    expect((await service.resolveForSession("child")).id).toBe(b.accountID)
    expect((await service.resolveForSession("cyc-a")).id).toBe(a.accountID)
    expect((await service.resolveForSession("boom")).id).toBe(a.accountID)
  })
})

describe("ProfileService.deleteProfile (uniform v3 deletion)", () => {
  it("allows deleting migrated system on derived root and allows deleting down to 0 accounts", async () => {
    const f = createFixture()
    const systemHome = builtinProfileHome(f.paths)
    mkdirSync(systemHome, { recursive: true })
    writeFileSync(
      join(systemHome, ".opencode-antigravity-provider-owner.json"),
      JSON.stringify({ version: 2, storageId: "builtin", profileId: "system" }),
      "utf8",
    )
    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: systemHome } },
    })

    const service = f.newService()
    const result = await service.deleteProfile("system", { deleteHome: true })

    expect(result).toEqual({
      deleted: true,
      clearedSessions: [],
      homeStatus: "removed",
    })
    expect(existsSync(systemHome)).toBe(false)
    const config = readConfigFile(f.paths.userConfigPath)
    expect(config.accounts).toEqual({})
    expect(config.default_account).toBe("")
    expect(await service.list()).toEqual([])
  })

  it("blocks deleting system when legacyMode escape hatch is active", async () => {
    const f = createFixture()
    f.writeConfig({ ...DEFAULT_CONFIG, acp_mcp_scope: "inherit" })
    const service = f.newService()

    await expect(service.deleteProfile("system", { deleteHome: true })).rejects.toThrow(
      /cannot be deleted/i,
    )
  })

  it("blocks deleting system when legacy managed root migration fell back to legacy mode", async () => {
    const f = createFixture()
    const legacyRoot = join(f.root, "legacy-managed")
    mkdirSync(legacyRoot, { recursive: true })
    const systemHome = builtinProfileHome(f.paths)
    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: systemHome } },
    })
    const service = f.newService({
      managedGeminiRoot: () => legacyRoot,
      migrationRename: () => {
        const err = new Error("cross-device link") as NodeJS.ErrnoException
        err.code = "EXDEV"
        throw err
      },
    })

    const list = await service.list()
    expect(list[0]).toMatchObject({ id: "system", builtin: true, legacyMode: true })

    await expect(service.deleteProfile("system", { deleteHome: true })).rejects.toThrow(
      /cannot be deleted/i,
    )
    expect(readConfigFile(f.paths.userConfigPath).accounts).toEqual({
      system: { home: systemHome },
    })
  })

  it("blocks deleting system on a fresh ProfileService before list() when migration falls back to legacy mode", async () => {
    const f = createFixture()
    const legacyRoot = join(f.root, "legacy-managed-fresh")
    mkdirSync(legacyRoot, { recursive: true })
    const systemHome = builtinProfileHome(f.paths)
    f.writeConfig({
      ...DEFAULT_CONFIG,
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: systemHome } },
    })
    const service = f.newService({
      managedGeminiRoot: () => legacyRoot,
      migrationRename: () => {
        const err = new Error("cross-device link") as NodeJS.ErrnoException
        err.code = "EXDEV"
        throw err
      },
    })

    await expect(service.deleteProfile("system", { deleteHome: true })).rejects.toThrow(
      /cannot be deleted/i,
    )
    expect(readConfigFile(f.paths.userConfigPath).accounts).toEqual({
      system: { home: systemHome },
    })
  })

  it("auto-promotes first remaining account when deleting default_account and returns newDefaultAccountID", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const b = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount(b.accountID, b.home)

    const result = await service.deleteProfile(a.accountID, { deleteHome: true })

    expect(result).toEqual({
      deleted: true,
      clearedSessions: [],
      homeStatus: "removed",
      newDefaultAccountID: b.accountID,
    })
    const config = readConfigFile(f.paths.userConfigPath)
    expect(config.default_account).toBe(b.accountID)
    expect(Object.keys(config.accounts)).toEqual([b.accountID])
  })

  it("disposes live stack best-effort, clears bindings/email-hash/bench, leaves acp/session/* untouched", async () => {
    const f = createFixture()
    const disposeProfileStack = vi.fn(async () => {
      throw new Error("dispose hiccup")
    })
    const service = f.newService({ disposeProfileStack })
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)

    await service.bindSession("ses-1", a.accountID)
    await f.emailHashStore.set(a.accountID, hashAccountEmail("alice@example.com"))
    await f.healthStore.bench(a.accountID, benchRecord())
    f.storage.set("acp/session/shared/primary:ses-1", { agySessionID: "keep-me" })

    const result = await service.deleteProfile(a.accountID, { deleteHome: true })

    expect(disposeProfileStack).toHaveBeenCalledWith(a.accountID)
    expect(result.deleted).toBe(true)
    expect(result.clearedSessions).toEqual(["ses-1"])
    expect(result.homeStatus).toBe("removed")
    expect(await f.sessionBindings.get("ses-1")).toBeUndefined()
    expect(await f.emailHashStore.get(a.accountID)).toBeUndefined()
    expect(await f.healthStore.getBench(a.accountID)).toBeUndefined()
    expect(f.storage.get("acp/session/shared/primary:ses-1")).toEqual({ agySessionID: "keep-me" })
    expect(f.diagnostics.some((m) => m.includes("dispose hiccup"))).toBe(true)
  })

  it("retains home when deleteHome is false and reports user-owned home as not-owned", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    const customHome = join(f.root, "custom-home")
    mkdirSync(customHome, { recursive: true })
    await service.registerPromotedAccount(a.accountID, a.home)
    await service.registerPromotedAccount("custom-acct", customHome)

    expect((await service.deleteProfile(a.accountID, { deleteHome: false })).homeStatus).toBe("retained")
    expect(existsSync(a.home)).toBe(true)
    expect(statSync(a.home).mode & 0o777).toBe(0o700)

    expect((await service.deleteProfile("custom-acct", { deleteHome: true })).homeStatus).toBe("not-owned")
    expect(existsSync(customHome)).toBe(true)
  })

  it("blocks deletion when account has a live turn", async () => {
    const f = createFixture()
    const service = f.newService()
    const a = promoteStagingAccountHome({ paths: f.paths, stagingID: createStagingAccountHome(f.paths).stagingID })
    await service.registerPromotedAccount(a.accountID, a.home)

    f.activity.hasLiveTurn.mockReturnValueOnce(true)
    await expect(service.deleteProfile(a.accountID, { deleteHome: true })).rejects.toThrow(/live turn/i)
  })
})
