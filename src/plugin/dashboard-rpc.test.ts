// Purpose: Unit tests for the v3 antigravity.dashboard RPC surface verifying accounts/* routing, staging add-account lifecycle, offline email-hash deduplication, token swap EXDEV/no-token errors, unreadable email fallback, re-auth child reuse, delete default-promotion email enrichment, zero-account status, and secret redaction.
// Data & Logic Flow: Vitest suites mock node:child_process.spawn, use real temp PluginPaths for staging/promote/swap/remove assertions, inject fake backing services and command runner, and assert RPC schemas, behaviors, invariants, and JSON-strictness.
// Key Components: AntigravityDashboardRpc, registerDashboardRpc, makeServices, makeChild, handlersOf, call

import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi, type Mock } from "vitest"
import { spawn, type SpawnOptions } from "node:child_process"

import { registerDashboardRpc, AntigravityDashboardRpc, extractLoginVerification } from "./dashboard-rpc"
import type { ProfileInfo } from "./profiles/service"
import type { ProfileSelectResult } from "./profiles/router"
import { createAccountEmailHashStore, hashAccountEmail, type AccountEmailHashStore } from "./profiles/email-hashes"
import { STAGING_PREFIX } from "./profiles/home"
import type { PluginPaths } from "./paths"
import type { DoctorReport } from "./doctor"
import type { SaveResult, MigrateResult, SettingView } from "./settings-service"
import type { ConfigDiagnostic } from "./config/loader"
import { DEFAULT_CONFIG } from "./config/registry"

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}))

const mockedSpawn = vi.mocked(spawn) as unknown as Mock<
  (command: string, args?: string[], options?: SpawnOptions) => unknown
>

const tempRoots: string[] = []

function makeTempPaths(): { root: string; paths: PluginPaths } {
  const root = mkdtempSync(join(tmpdir(), "ag-rpc-v3-"))
  tempRoots.push(root)
  const configDir = join(root, "config")
  const stateDir = join(root, "state")
  const profilesDir = join(stateDir, "profiles")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(profilesDir, { recursive: true })
  return {
    root,
    paths: {
      configDir,
      stateDir,
      backupsDir: join(stateDir, "legacy-backups"),
      profilesDir,
      sharedConversationsDir: join(stateDir, "shared", "conversations"),
      userConfigPath: join(configDir, "antigravity.json"),
    },
  }
}

function makeMemoryEmailHashStore(): {
  store: AccountEmailHashStore
  raw: Map<string, unknown>
} {
  const raw = new Map<string, unknown>()
  const storage = {
    get: vi.fn(async (key: string) => raw.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      raw.set(key, value)
    }),
    remove: vi.fn(async (key: string) => {
      raw.delete(key)
    }),
  }
  return { store: createAccountEmailHashStore(storage), raw }
}

afterEach(() => {
  vi.clearAllMocks()
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

interface LoginChild {
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: { writable: boolean; write: (...args: unknown[]) => boolean; end: () => void }
  kill: () => void
  on: (event: string | symbol, listener: (...args: unknown[]) => void) => LoginChild
}

function makeChild(stdout = "", stderr = "", exitCode = 0): LoginChild {
  const ee = new EventEmitter()
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: true, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(() => void ee.emit("exit", exitCode)),
    on: (event, listener) => {
      ee.on(event as string, listener)
      return child
    },
  }
  setTimeout(() => {
    if (stdout !== "") child.stdout.emit("data", Buffer.from(stdout))
    if (stderr !== "") child.stderr.emit("data", Buffer.from(stderr))
    ee.emit("exit", exitCode)
  }, 5)
  return child
}

function makeDeadChild(): LoginChild {
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: false, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: () => child,
  }
  return child
}

function makeSilentChild(): LoginChild {
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: true, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: () => child,
  }
  return child
}

function makeControlledChild() {
  const ee = new EventEmitter()
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: true, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: (event, listener) => {
      ee.on(event as string, listener)
      return child
    },
  }
  return {
    child,
    emitStdout: (text: string) => void child.stdout.emit("data", Buffer.from(text)),
    emitStderr: (text: string) => void child.stderr.emit("data", Buffer.from(text)),
    emitExit: (code: number) => void ee.emit("exit", code),
    emitError: (error: Error) => void ee.emit("error", error),
  }
}

function stagingDirsIn(paths: PluginPaths): string[] {
  try {
    return readdirSync(paths.profilesDir).filter((name) => name.startsWith(STAGING_PREFIX))
  } catch {
    return []
  }
}

function writeTokenFile(home: string, name: string, content: string): string {
  const dir = join(home, ".gemini", "antigravity-cli")
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, name)
  writeFileSync(filePath, content, "utf-8")
  return filePath
}

function makeServices(overrides?: { paths?: PluginPaths }) {
  const { root, paths } = overrides?.paths
    ? { root: overrides.paths.stateDir, paths: overrides.paths }
    : makeTempPaths()
  const emailHashData = makeMemoryEmailHashStore()

  const profiles = {
    list: vi.fn(async () => [] as ProfileInfo[]),
    registerPromotedAccount: vi.fn(
      async (accountID: string, home: string): Promise<{ profile: ProfileInfo; becameDefault: boolean }> => ({
        profile: {
          id: accountID,
          home,
          builtin: false,
          ownership: "plugin",
          currentDefault: true,
        },
        becameDefault: true,
      }),
    ),
    setDefault: vi.fn(async (_accountID: string) => undefined),
    deleteProfile: vi.fn(
      async (
        _accountID: string,
        _options: { deleteHome: boolean },
      ): Promise<{
        deleted: true
        clearedSessions: string[]
        homeStatus: "removed" | "retained" | "not-owned"
        newDefaultAccountID?: string
      }> => ({
        deleted: true,
        clearedSessions: [],
        homeStatus: "retained",
      }),
    ),
    resolveForSession: vi.fn(async (_sessionID: string): Promise<ProfileInfo> => ({
      id: "system",
      home: join(root, "system-home"),
      builtin: false,
      ownership: "plugin",
      currentDefault: true,
    })),
  }
  const router = {
    selectSessionProfile: vi.fn(async (_sessionID: string, _accountID: string): Promise<ProfileSelectResult> => ({
      ok: false,
      code: "replay-required",
      message: "replay is required",
    })),
  }
  const health = {
    get: vi.fn(async (_accountID: string) => undefined as unknown),
    retryAfterReview: vi.fn(async (_accountID: string) => undefined),
  }
  const quota = {
    get: vi.fn(),
    invalidate: vi.fn((_accountID?: string) => undefined),
  }
  const auth = {
    status: vi.fn(
      async (
        _accountID: string,
        _opts?: { force?: boolean },
      ): Promise<{ signedIn: boolean; message: string; accountEmail?: string }> => ({
        signedIn: false,
        message: "not signed in",
      }),
    ),
    invalidate: vi.fn((_accountID?: string) => undefined),
    login: vi.fn(),
  }
  const modelCatalog = {
    get: vi.fn(),
    observe: vi.fn(),
    invalidate: vi.fn((_accountID?: string) => undefined),
  }
  const disposeProfileStack = vi.fn(async (_accountID: string) => undefined)
  const run = vi.fn(async () => ({ code: 0, stdout: "Signed in as alice@example.com\n", stderr: "" }))
  const settings = {
    list: vi.fn(async () => ({ settings: [] as SettingView[], diagnostics: [] as ConfigDiagnostic[], ignoredKeys: [] })),
    save: vi.fn(async (_input: { updates: Record<string, unknown>; confirmRisky: boolean }): Promise<SaveResult> => ({
      ok: true,
      value: { path: "/x/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
      config: DEFAULT_CONFIG,
    })),
    migrate: vi.fn(async (): Promise<MigrateResult> => ({
      ok: true,
      value: { path: "/x/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
    })),
  }
  const doctor = vi.fn(async (): Promise<DoctorReport> => ({
    agy: { path: "agy", reachable: false },
    acp: { available: false, capabilities: [] },
    activeProfile: undefined,
    benches: [],
    config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
    deid: {
      integration: false,
      mode: "partial",
      active: false,
      vaultDetected: false,
      vaultReadable: false,
      hooks: [],
      diagnostics: [],
      strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" },
    },
    migrationBackups: [],
    legacyArtifacts: [],
    legacyAccountsStatus: undefined,
    compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
    toolParts: { mode: "narration", narration: "summary" },
    expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
    mcp: {
      transport: "native",
      bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
      ignoredHomeMirrorEntries: [],
      customRootWarnings: [],
      mirrorDiagnostics: [],
      reloadFailures: [],
    },
    staleSessionMappings: [],
    renameWarnings: [],
    incidents: [],
  }))
  return {
    root,
    paths,
    profiles,
    router,
    health,
    quota,
    auth,
    modelCatalog,
    disposeProfileStack,
    emailHashes: emailHashData.store,
    emailHashesRaw: emailHashData.raw,
    run,
    settings,
    doctor,
  }
}

function registerRpc(services: ReturnType<typeof makeServices>, extra?: { tokenRename?: typeof import("node:fs").renameSync }) {
  let capturedDefinition: unknown = null
  let capturedHandlers: unknown = null
  const ctx = {
    rpc: {
      register: vi.fn(async (_definition: unknown, handlers: unknown) => {
        capturedDefinition = _definition
        capturedHandlers = handlers
        return { dispose: async () => undefined } as unknown
      }),
    },
  }
  const servicePayload = {
    profiles: services.profiles,
    router: services.router,
    health: services.health,
    quota: services.quota,
    auth: services.auth,
    modelCatalog: services.modelCatalog,
    disposeProfileStack: services.disposeProfileStack,
    paths: services.paths,
    emailHashes: services.emailHashes,
    run: services.run,
    settings: services.settings,
    doctor: services.doctor,
    ...(extra?.tokenRename ? { tokenRename: extra.tokenRename } : {}),
  }
  const promise = registerDashboardRpc(ctx as never, servicePayload as never)
  return { ctx, promise, captured: () => ({ definition: capturedDefinition, handlers: capturedHandlers }) }
}

const context = { signal: new AbortController().signal } as { signal: AbortSignal }

async function handlersOf(ctx: ReturnType<typeof registerRpc>) {
  await ctx.promise
  return ctx.captured().handlers as Record<string, (input: unknown, context?: unknown) => Promise<unknown>>
}

async function call<T>(
  handlers: Record<string, (input: unknown, context?: unknown) => Promise<unknown>>,
  name: string,
  input: unknown,
): Promise<T> {
  return (await handlers[name]!(input, context)) as T
}

function expectNoUndefined(value: unknown, path: string): void {
  if (value === undefined) throw new Error(`explicit undefined at ${path}`)
  if (Array.isArray(value)) for (const [i, item] of value.entries()) expectNoUndefined(item, `${path}[${i}]`)
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) expectNoUndefined(v, `${path}.${k}`)
  }
}

describe("AntigravityDashboardRpc v3 surface", () => {
  it("exposes v3 accounts/* methods and removes profileCreate and profileRename", () => {
    expect(AntigravityDashboardRpc.id).toBe("antigravity.dashboard")
    const expected = [
      "status",
      "accounts",
      "accountAddStart",
      "accountAddComplete",
      "accountAddCancel",
      "accountReauthStart",
      "accountReauthComplete",
      "accountLoginStatus",
      "accountSelect",
      "accountSetDefault",
      "accountDelete",
      "accountRetryAfterReview",
      "accountModels",
      "quotaGet",
      "settingsList",
      "settingsSave",
      "migrate",
      "doctor",
      "sessionCacheState",
    ]
    const methods = (AntigravityDashboardRpc as { methods: Record<string, unknown> }).methods
    expect(Object.keys(methods).sort()).toEqual([...expected].sort())
    expect(methods.profileCreate).toBeUndefined()
    expect(methods.profileRename).toBeUndefined()
    expect(methods.profiles).toBeUndefined()
    expect(methods.profileLoginStart).toBeUndefined()
    expect(methods.profileLoginComplete).toBeUndefined()
  })
})

describe("registerDashboardRpc status and accounts", () => {
  it("returns accountCount 0 and omits optional fields when zero accounts exist", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([])
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      accountCount: number
      activeAccount?: unknown
      defaultAccount?: unknown
      login?: unknown
      bench?: unknown
    }>(handlers, "status", {})
    expect(result).toEqual({ accountCount: 0 })
    expectNoUndefined(result, "status-empty")
    expect(services.auth.status).not.toHaveBeenCalled()
  })

  it("routes status to profiles.list, resolveForSession, auth.status and health.get", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "system", home: "/h/system", builtin: false, ownership: "plugin", currentDefault: true },
      { id: "work", home: "/h/work", builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "work@example.com" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "system@example.com" })
    services.health.get.mockResolvedValueOnce({
      kind: "tos_disabled",
      message: "tos",
      appealUrl: "https://appeal.example",
      recordedAt: "2026-12-20T00:00:00Z",
    })
    services.profiles.resolveForSession.mockResolvedValueOnce({
      id: "work",
      home: "/h/work",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      accountCount: number
      defaultAccount: ProfileInfo & { accountEmail?: string }
      activeAccount?: ProfileInfo & { accountEmail?: string }
      login: { signedIn: boolean; message: string; accountEmail?: string }
      bench?: { kind: string; message: string; appealUrl?: string }
    }>(handlers, "status", { sessionID: "s1" })
    expect(result.accountCount).toBe(2)
    expect(result.defaultAccount.id).toBe("system")
    expect(result.activeAccount?.id).toBe("work")
    expect(result.activeAccount?.accountEmail).toBe("work@example.com")
    expect(result.defaultAccount.accountEmail).toBe("system@example.com")
    expect(result.login).toEqual({ signedIn: true, message: "signed in", accountEmail: "work@example.com" })
    expect(result.bench).toEqual({ kind: "tos_disabled", message: "tos", appealUrl: "https://appeal.example" })
    expect(services.auth.status).toHaveBeenCalledWith("work")
    expect(services.auth.status).toHaveBeenCalledWith("system")
    expectNoUndefined(result, "status")
  })

  it("status populates defaultAccount.accountEmail when activeAccount equals defaultAccount", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "system", home: "/h/system", builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "solo@example.com" })
    services.health.get.mockResolvedValueOnce({
      kind: "verification_required",
      message: "verify",
      recordedAt: "2026-12-30T00:00:00Z",
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      accountCount: number
      defaultAccount: ProfileInfo & { accountEmail?: string; bench?: { kind: string; message: string } }
      activeAccount?: ProfileInfo
    }>(handlers, "status", {})
    expect(result.activeAccount).toBeUndefined()
    expect(result.defaultAccount.accountEmail).toBe("solo@example.com")
    expect(result.defaultAccount.bench).toEqual({ kind: "verification_required", message: "verify" })
    expect(services.auth.status).toHaveBeenCalledTimes(1)
    expect(services.auth.status).toHaveBeenCalledWith("system")
    expectNoUndefined(result, "status-same")
  })

  it("status degrades gracefully when reading defaultAccount cached auth status throws", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "system", home: "/h/system", builtin: false, ownership: "plugin", currentDefault: true },
      { id: "work", home: "/h/work", builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.profiles.resolveForSession.mockResolvedValueOnce({
      id: "work",
      home: "/h/work",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })
    services.auth.status
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "work@example.com" })
      .mockRejectedValueOnce(new Error("cache error"))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      defaultAccount: ProfileInfo & { accountEmail?: string }
      activeAccount?: ProfileInfo & { accountEmail?: string }
    }>(handlers, "status", { sessionID: "s1" })
    expect(result.activeAccount?.accountEmail).toBe("work@example.com")
    expect(result.defaultAccount.accountEmail).toBeUndefined()
    expectNoUndefined(result, "status-default-auth-error")
  })

  it("status({ force: true }) bypasses auth cache and checks bench on default account", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "system", home: "/h/system", builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "fresh@example.com" })
    services.health.get.mockResolvedValueOnce({
      kind: "verification_required",
      message: "verify",
      recordedAt: "2026-12-30T00:00:00Z",
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      accountCount: number
      login?: { signedIn: boolean; message: string; accountEmail?: string }
      bench?: { kind: string; message: string }
    }>(handlers, "status", { force: true })
    expect(services.auth.status).toHaveBeenCalledWith("system", { force: true })
    expect(result.accountCount).toBe(1)
    expect(result.login?.accountEmail).toBe("fresh@example.com")
    expect(result.bench).toEqual({ kind: "verification_required", message: "verify" })
  })

  it("accounts returns enriched accounts with bench and cached accountEmail", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "system", home: "/h/sys", builtin: false, ownership: "plugin", currentDefault: true },
      { id: "work", home: "/h/work", builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.health.get
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        kind: "verification_required",
        message: "verify",
        appealUrl: "https://verify.example",
        recordedAt: "2026-12-30T00:00:00Z",
      })
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "work@example.com" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ accounts: Array<Record<string, unknown>> }>(handlers, "accounts", {})
    expect(result.accounts).toEqual([
      { id: "system", home: "/h/sys", builtin: false, ownership: "plugin", currentDefault: true },
      {
        id: "work",
        home: "/h/work",
        builtin: false,
        ownership: "plugin",
        currentDefault: false,
        bench: { kind: "verification_required", message: "verify", appealUrl: "https://verify.example" },
        accountEmail: "work@example.com",
      },
    ])
  })
})

describe("accountAddStart and accountAddComplete", () => {
  it("accountAddStart creates a staging home, pins file-token storage, and returns pendingID and url", async () => {
    const services = makeServices()
    const child = makeChild("https://accounts.example.com/add\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const result = await call<{ ok: boolean; pendingID?: string; url?: string; message: string }>(
      handlers,
      "accountAddStart",
      {},
    )
    expect(result.ok).toBe(true)
    expect(result.pendingID).toBeTruthy()
    expect(result.url).toBe("https://accounts.example.com/add")
    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${result.pendingID}`])
    const [, args, opts] = mockedSpawn.mock.calls[0]!
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.env!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(opts!.env!.HOME).toBe(join(services.paths.profilesDir, `${STAGING_PREFIX}${result.pendingID}`, "home"))
  })

  it("accountAddStart removes staging directory when spawn throws or no URL is produced", async () => {
    const services = makeServices()
    mockedSpawn.mockImplementationOnce(() => {
      throw new Error("spawn ENOENT")
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const spawnFail = await call<{ ok: boolean; message: string; manualCommand?: string }>(handlers, "accountAddStart", {})
    expect(spawnFail.ok).toBe(false)
    expect(spawnFail.manualCommand).toBeUndefined()
    expect(stagingDirsIn(services.paths)).toEqual([])

    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const noUrlPromise = call<{ ok: boolean; message: string; manualCommand?: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitExit(1)
    const noUrl = await noUrlPromise
    expect(noUrl.ok).toBe(false)
    expect(noUrl.manualCommand).toBeUndefined()
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountAddComplete promotes a new account, registers it, and stores SHA-256 email hash only", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as Alice.Smith@Example.COM\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/new\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    expect(start.ok).toBe(true)

    const complete = await call<{
      ok: boolean
      accountID?: string
      action?: string
      accountEmail?: string
      message: string
    }>(handlers, "accountAddComplete", { pendingID: start.pendingID, code: "AUTH-NEW" })

    expect(complete.ok).toBe(true)
    expect(complete.accountID).toBe(start.pendingID)
    expect(complete.action).toBe("added")
    expect(complete.accountEmail).toBe("Alice.Smith@Example.COM")
    expect(stagingDirsIn(services.paths)).toEqual([])
    const promotedHome = join(services.paths.profilesDir, start.pendingID, "home")
    expect(existsSync(promotedHome)).toBe(true)
    expect(services.profiles.registerPromotedAccount).toHaveBeenCalledWith(start.pendingID, promotedHome)
    const storedHash = await services.emailHashes.get(start.pendingID)
    expect(storedHash).toBe(hashAccountEmail("Alice.Smith@Example.COM"))
    expect(JSON.stringify([...services.emailHashesRaw.values()])).not.toContain("Alice.Smith@Example.COM")
    expect(JSON.stringify([...services.emailHashesRaw.values()])).not.toContain("alice.smith@example.com")
  })

  it("accountAddComplete registers account and skips email hash write when email is unreadable", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/noemail\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const complete = await call<{
      ok: boolean
      accountID?: string
      action?: string
      accountEmail?: string
    }>(handlers, "accountAddComplete", { pendingID: start.pendingID, code: "CODE-OK" })

    expect(complete.ok).toBe(true)
    expect(complete.accountID).toBe(start.pendingID)
    expect(complete.action).toBe("added")
    expect(complete.accountEmail).toBeUndefined()
    expect(services.profiles.registerPromotedAccount).toHaveBeenCalledTimes(1)
    expect(await services.emailHashes.all()).toEqual({})
  })

  it("accountAddComplete refreshes duplicate account offline via emailHash without clearing health bench", async () => {
    const services = makeServices()
    const existingHome = join(services.paths.profilesDir, "existing-id", "home")
    writeTokenFile(existingHome, "antigravity-oauth-token.json", "old-token")
    const existingEmail = "dup@example.com"
    await services.emailHashes.set("existing-id", hashAccountEmail(existingEmail))
    services.profiles.list.mockResolvedValue([
      { id: "existing-id", home: existingHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.run.mockResolvedValueOnce({ code: 0, stdout: `Signed in as ${existingEmail}\n`, stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/dup\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const stagingHome = join(services.paths.profilesDir, `${STAGING_PREFIX}${start.pendingID}`, "home")
    writeTokenFile(stagingHome, "antigravity-oauth-token.json", "new-token")

    const complete = await call<{
      ok: boolean
      accountID?: string
      action?: string
      accountEmail?: string
    }>(handlers, "accountAddComplete", { pendingID: start.pendingID, code: "CODE-DUP" })

    expect(complete).toMatchObject({
      ok: true,
      accountID: "existing-id",
      action: "refreshed",
      accountEmail: existingEmail,
    })
    // Offline hash hit: never called auth.status for existing account.
    expect(services.auth.status).not.toHaveBeenCalled()
    expect(services.profiles.registerPromotedAccount).not.toHaveBeenCalled()
    expect(services.health.retryAfterReview).not.toHaveBeenCalled()
    expect(services.disposeProfileStack).toHaveBeenCalledWith("existing-id")
    expect(services.auth.invalidate).toHaveBeenCalledWith("existing-id")
    expect(services.quota.invalidate).toHaveBeenCalledWith("existing-id")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("existing-id")
    expect(readFileSync(join(existingHome, ".gemini", "antigravity-cli", "antigravity-oauth-token.json"), "utf-8")).toBe(
      "new-token",
    )
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountAddCancel kills child, removes staging directory, and is idempotent", async () => {
    const services = makeServices()
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/cancel\n")
    const start = await startPromise
    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${start.pendingID}`])

    const firstCancel = await call<{ ok: boolean }>(handlers, "accountAddCancel", { pendingID: start.pendingID })
    expect(firstCancel).toEqual({ ok: true })
    expect(controlled.child.kill).toHaveBeenCalledTimes(1)
    expect(stagingDirsIn(services.paths)).toEqual([])

    const secondCancel = await call<{ ok: boolean }>(handlers, "accountAddCancel", { pendingID: start.pendingID })
    expect(secondCancel).toEqual({ ok: false })
  })

  it("second accountAddStart cancels the first pending login and cleans its staging directory", async () => {
    const services = makeServices()
    const first = makeControlledChild()
    const second = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const s1Promise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    first.emitStdout("https://accounts.example.com/first\n")
    const s1 = await s1Promise

    const s2Promise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    second.emitStdout("https://accounts.example.com/second\n")
    const s2 = await s2Promise

    expect(first.child.kill).toHaveBeenCalledTimes(1)
    expect(second.child.kill).not.toHaveBeenCalled()
    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${s2.pendingID}`])

    const staleComplete = await call<{ ok: boolean; message: string }>(handlers, "accountAddComplete", {
      pendingID: s1.pendingID,
      code: "OLD-CODE",
    })
    expect(staleComplete.ok).toBe(false)
    expect(staleComplete.message).toBe("login session expired; start again")

    // Clean up second pending login.
    await call(handlers, "accountAddCancel", { pendingID: s2.pendingID })
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("concurrent accountAddComplete rejects the second call without double stdin write", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as race@example.com\n", stderr: "" })
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/race\n")
    const start = await startPromise

    const firstCompletePromise = call<{ ok: boolean; accountID?: string; action?: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "FIRST" },
    )
    const secondComplete = await call<{ ok: boolean; message: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "SECOND" },
    )
    expect(secondComplete).toEqual({ ok: false, message: "login session expired; start again" })
    expect(controlled.child.stdin.write).toHaveBeenCalledTimes(1)
    expect(controlled.child.stdin.write).toHaveBeenCalledWith("FIRST\n")

    controlled.emitExit(0)
    const firstComplete = await firstCompletePromise
    expect(firstComplete.ok).toBe(true)
    expect(firstComplete.action).toBe("added")
    expect(services.profiles.registerPromotedAccount).toHaveBeenCalledTimes(1)
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("RPC dispose() cleans up live pending add logins, pending reauth logins, and staging dirs", async () => {
    const services = makeServices()
    const workHome = join(services.paths.profilesDir, "work", "home")
    mkdirSync(workHome, { recursive: true })
    services.profiles.list.mockResolvedValue([
      { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })

    const addChild = makeControlledChild()
    const reauthChild = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(addChild.child).mockReturnValueOnce(reauthChild.child)
    const ctx = registerRpc(services)
    const registration = await ctx.promise
    const handlers = await handlersOf(ctx)

    const addPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    addChild.emitStdout("https://accounts.example.com/add-live\n")
    const addStart = await addPromise

    const reauthPromise = call<{ ok: boolean; url?: string }>(handlers, "accountReauthStart", { accountID: "work" })
    await Promise.resolve()
    await Promise.resolve()
    reauthChild.emitStdout("https://accounts.example.com/reauth-live\n")
    await reauthPromise

    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${addStart.pendingID}`])
    await registration.dispose()

    expect(addChild.child.kill).toHaveBeenCalledTimes(1)
    expect(reauthChild.child.kill).toHaveBeenCalledTimes(1)
    expect(stagingDirsIn(services.paths)).toEqual([])
    const afterDispose = await call<{ ok: boolean }>(handlers, "accountAddCancel", { pendingID: addStart.pendingID })
    expect(afterDispose).toEqual({ ok: false })
  })

  it("accountAddStart TTL timer kills expired pending login and removes staging directory", async () => {
    vi.useFakeTimers()
    try {
      const services = makeServices()
      const controlled = makeControlledChild()
      mockedSpawn.mockReturnValueOnce(controlled.child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
      await Promise.resolve()
      await Promise.resolve()
      controlled.emitStdout("https://accounts.example.com/ttl\n")
      const start = await startPromise
      expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${start.pendingID}`])

      vi.advanceTimersByTime(5 * 60 * 1000)

      expect(controlled.child.kill).toHaveBeenCalledTimes(1)
      expect(stagingDirsIn(services.paths)).toEqual([])
      const cancelAfterExpiry = await call<{ ok: boolean }>(handlers, "accountAddCancel", {
        pendingID: start.pendingID,
      })
      expect(cancelAfterExpiry).toEqual({ ok: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it("accountAddComplete falls back to live auth.status for legacy account without hash and backfills it", async () => {
    const services = makeServices()
    const legacyHome = join(services.paths.profilesDir, "legacy-slot", "home")
    writeTokenFile(legacyHome, "antigravity-oauth-token.json", "old-legacy")
    services.profiles.list.mockResolvedValue([
      { id: "legacy-slot", home: legacyHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({
      signedIn: true,
      message: "signed in",
      accountEmail: "legacy@example.com",
    })
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as LEGACY@example.com\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/legacy\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const stagingHome = join(services.paths.profilesDir, `${STAGING_PREFIX}${start.pendingID}`, "home")
    writeTokenFile(stagingHome, "antigravity-oauth-token.json", "new-legacy")

    const complete = await call<{ ok: boolean; accountID?: string; action?: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "CODE-LEG" },
    )

    expect(complete.ok).toBe(true)
    expect(complete.accountID).toBe("legacy-slot")
    expect(complete.action).toBe("refreshed")
    expect(services.auth.status).toHaveBeenCalledWith("legacy-slot")
    expect(await services.emailHashes.get("legacy-slot")).toBe(hashAccountEmail("legacy@example.com"))
    expect(readFileSync(join(legacyHome, ".gemini", "antigravity-cli", "antigravity-oauth-token.json"), "utf-8")).toBe(
      "new-legacy",
    )
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountAddComplete removes staging and directs to Re-auth when duplicate has no token file", async () => {
    const services = makeServices()
    const existingHome = join(services.paths.profilesDir, "dup-notoken", "home")
    writeTokenFile(existingHome, "antigravity-oauth-token.json", "keep-old")
    await services.emailHashes.set("dup-notoken", hashAccountEmail("dup@example.com"))
    services.profiles.list.mockResolvedValue([
      { id: "dup-notoken", home: existingHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as dup@example.com\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/dup\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const complete = await call<{ ok: boolean; message: string }>(handlers, "accountAddComplete", {
      pendingID: start.pendingID,
      code: "CODE",
    })

    expect(complete.ok).toBe(false)
    expect(complete.message).toMatch(/re-auth/i)
    expect(stagingDirsIn(services.paths)).toEqual([])
    expect(readFileSync(join(existingHome, ".gemini", "antigravity-cli", "antigravity-oauth-token.json"), "utf-8")).toBe(
      "keep-old",
    )
    expect(services.disposeProfileStack).not.toHaveBeenCalled()
    expect(services.auth.invalidate).not.toHaveBeenCalled()
  })

  it("accountAddComplete removes staging and directs to Re-auth when renameSync throws EXDEV", async () => {
    const services = makeServices()
    const existingHome = join(services.paths.profilesDir, "dup-exdev", "home")
    writeTokenFile(existingHome, "antigravity-oauth-token.json", "keep-old")
    await services.emailHashes.set("dup-exdev", hashAccountEmail("exdev@example.com"))
    services.profiles.list.mockResolvedValue([
      { id: "dup-exdev", home: existingHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as exdev@example.com\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/exdev\n", "", 0))
    const exdevRename = vi.fn(() => {
      const err = Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" })
      throw err
    })
    const ctx = registerRpc(services, { tokenRename: exdevRename as unknown as typeof import("node:fs").renameSync })
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const stagingHome = join(services.paths.profilesDir, `${STAGING_PREFIX}${start.pendingID}`, "home")
    writeTokenFile(stagingHome, "antigravity-oauth-token.json", "new-exdev")

    const complete = await call<{ ok: boolean; message: string }>(handlers, "accountAddComplete", {
      pendingID: start.pendingID,
      code: "CODE",
    })

    expect(complete.ok).toBe(false)
    expect(complete.message).toMatch(/EXDEV/)
    expect(complete.message).toMatch(/re-auth/i)
    expect(stagingDirsIn(services.paths)).toEqual([])
    expect(readFileSync(join(existingHome, ".gemini", "antigravity-cli", "antigravity-oauth-token.json"), "utf-8")).toBe(
      "keep-old",
    )
    expect(services.disposeProfileStack).not.toHaveBeenCalled()
  })

  it("accountAddComplete removes staging on non-zero exit, timeout, or unverified status without registering", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    // Non-zero exit
    const failChild = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(failChild.child)
    const s1Promise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    failChild.emitStdout("https://accounts.example.com/fail\n")
    const s1 = await s1Promise
    const c1Promise = call<{ ok: boolean; message: string; manualCommand?: string }>(handlers, "accountAddComplete", {
      pendingID: s1.pendingID,
      code: "BAD",
    })
    await Promise.resolve()
    await Promise.resolve()
    failChild.emitStderr("secret-error-token\n")
    failChild.emitExit(1)
    const c1 = await c1Promise
    expect(c1.ok).toBe(false)
    expect(c1.manualCommand).toBeUndefined()
    expect(JSON.stringify(c1)).not.toContain("secret-error-token")
    expect(stagingDirsIn(services.paths)).toEqual([])

    // Exit 0 but staging status reports not signed in
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/unverified\n", "", 0))
    services.run.mockResolvedValueOnce({ code: 1, stdout: "Not signed in\n", stderr: "" })
    const s2 = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const c2 = await call<{ ok: boolean; manualCommand?: string }>(handlers, "accountAddComplete", {
      pendingID: s2.pendingID,
      code: "CODE",
    })
    expect(c2.ok).toBe(false)
    expect(c2.manualCommand).toBeUndefined()
    expect(stagingDirsIn(services.paths)).toEqual([])

    // Timeout
    vi.useFakeTimers()
    try {
      const silent = makeSilentChild()
      mockedSpawn.mockReturnValueOnce(silent)
      const s3Promise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
      await Promise.resolve()
      await Promise.resolve()
      silent.stdout.emit("data", Buffer.from("https://accounts.example.com/slow\n"))
      const s3 = await s3Promise
      const c3Promise = call<{ ok: boolean; message: string; manualCommand?: string }>(handlers, "accountAddComplete", {
        pendingID: s3.pendingID,
        code: "CODE",
      })
      await Promise.resolve()
      vi.advanceTimersByTime(120_000)
      const c3 = await c3Promise
      expect(c3.ok).toBe(false)
      expect(c3.manualCommand).toBeUndefined()
      expect(c3.message).toBe("login session expired; start again")
      expect(stagingDirsIn(services.paths)).toEqual([])
    } finally {
      vi.useRealTimers()
    }

    expect(services.profiles.registerPromotedAccount).not.toHaveBeenCalled()
    expect(await services.emailHashes.all()).toEqual({})
  })

  it("accountAddComplete removes promoted directory when registerPromotedAccount fails", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([])
    services.profiles.registerPromotedAccount.mockRejectedValueOnce(new Error("config write failed"))
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as rollback@example.com\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/rollback\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const complete = await call<{ ok: boolean; message: string; manualCommand?: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "CODE" },
    )

    expect(complete.ok).toBe(false)
    expect(complete.manualCommand).toBeUndefined()
    expect(complete.message).toMatch(/config write failed/)
    expect(stagingDirsIn(services.paths)).toEqual([])
    expect(existsSync(join(services.paths.profilesDir, start.pendingID))).toBe(false)
    expect(await services.emailHashes.all()).toEqual({})
  })

  it("accountAddComplete keeps added result when emailHashes.set throws after registration", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([])
    vi.spyOn(services.emailHashes, "set").mockRejectedValueOnce(new Error("storage unavailable"))
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as hashfail@example.com\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/hashfail\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const complete = await call<{ ok: boolean; accountID?: string; action?: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "CODE" },
    )

    expect(complete.ok).toBe(true)
    expect(complete.accountID).toBe(start.pendingID)
    expect(complete.action).toBe("added")
    expect(existsSync(join(services.paths.profilesDir, start.pendingID, "home"))).toBe(true)
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountAddComplete still cleans staging and returns refreshed when emailHashes.set throws on duplicate", async () => {
    const services = makeServices()
    const existingHome = join(services.paths.profilesDir, "dup-hashfail", "home")
    writeTokenFile(existingHome, "antigravity-oauth-token.json", "old-token")
    await services.emailHashes.set("dup-hashfail", hashAccountEmail("dup-hashfail@example.com"))
    vi.spyOn(services.emailHashes, "set").mockRejectedValueOnce(new Error("storage unavailable"))
    services.profiles.list.mockResolvedValue([
      { id: "dup-hashfail", home: existingHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as dup-hashfail@example.com\n", stderr: "" })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/duphf\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const stagingHome = join(services.paths.profilesDir, `${STAGING_PREFIX}${start.pendingID}`, "home")
    writeTokenFile(stagingHome, "antigravity-oauth-token.json", "new-token")

    const complete = await call<{ ok: boolean; accountID?: string; action?: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "CODE" },
    )

    expect(complete.ok).toBe(true)
    expect(complete.accountID).toBe("dup-hashfail")
    expect(complete.action).toBe("refreshed")
    expect(readFileSync(join(existingHome, ".gemini", "antigravity-cli", "antigravity-oauth-token.json"), "utf-8")).toBe(
      "new-token",
    )
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountAddCancel kills child, removes staging directory, and is idempotent", async () => {
    const services = makeServices()
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/cancel\n")
    const start = await startPromise
    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${start.pendingID}`])

    const firstCancel = await call<{ ok: boolean }>(handlers, "accountAddCancel", { pendingID: start.pendingID })
    expect(firstCancel).toEqual({ ok: true })
    expect(controlled.child.kill).toHaveBeenCalledTimes(1)
    expect(stagingDirsIn(services.paths)).toEqual([])

    const secondCancel = await call<{ ok: boolean }>(handlers, "accountAddCancel", { pendingID: start.pendingID })
    expect(secondCancel).toEqual({ ok: false })
  })

  it("second accountAddStart cancels the first pending login and cleans its staging directory", async () => {
    const services = makeServices()
    const first = makeControlledChild()
    const second = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const s1Promise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    first.emitStdout("https://accounts.example.com/first\n")
    const s1 = await s1Promise

    const s2Promise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    second.emitStdout("https://accounts.example.com/second\n")
    const s2 = await s2Promise

    expect(first.child.kill).toHaveBeenCalledTimes(1)
    expect(second.child.kill).not.toHaveBeenCalled()
    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${s2.pendingID}`])

    const staleComplete = await call<{ ok: boolean; message: string }>(handlers, "accountAddComplete", {
      pendingID: s1.pendingID,
      code: "OLD-CODE",
    })
    expect(staleComplete.ok).toBe(false)
    expect(staleComplete.message).toBe("login session expired; start again")

    // Clean up second pending login.
    await call(handlers, "accountAddCancel", { pendingID: s2.pendingID })
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("concurrent accountAddComplete rejects the second call without double stdin write", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([])
    services.run.mockResolvedValueOnce({ code: 0, stdout: "Signed in as race@example.com\n", stderr: "" })
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/race\n")
    const start = await startPromise

    const firstCompletePromise = call<{ ok: boolean; accountID?: string; action?: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "FIRST" },
    )
    const secondComplete = await call<{ ok: boolean; message: string }>(
      handlers,
      "accountAddComplete",
      { pendingID: start.pendingID, code: "SECOND" },
    )
    expect(secondComplete).toEqual({ ok: false, message: "login session expired; start again" })
    expect(controlled.child.stdin.write).toHaveBeenCalledTimes(1)
    expect(controlled.child.stdin.write).toHaveBeenCalledWith("FIRST\n")

    controlled.emitExit(0)
    const firstComplete = await firstCompletePromise
    expect(firstComplete.ok).toBe(true)
    expect(firstComplete.action).toBe("added")
    expect(services.profiles.registerPromotedAccount).toHaveBeenCalledTimes(1)
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("RPC dispose() cleans up live pending add logins, pending reauth logins, and staging dirs", async () => {
    const services = makeServices()
    const workHome = join(services.paths.profilesDir, "work", "home")
    mkdirSync(workHome, { recursive: true })
    services.profiles.list.mockResolvedValue([
      { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })

    const addChild = makeControlledChild()
    const reauthChild = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(addChild.child).mockReturnValueOnce(reauthChild.child)
    const ctx = registerRpc(services)
    const registration = await ctx.promise
    const handlers = await handlersOf(ctx)

    const addPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    addChild.emitStdout("https://accounts.example.com/add-live\n")
    const addStart = await addPromise

    const reauthPromise = call<{ ok: boolean; url?: string }>(handlers, "accountReauthStart", { accountID: "work" })
    await Promise.resolve()
    await Promise.resolve()
    reauthChild.emitStdout("https://accounts.example.com/reauth-live\n")
    await reauthPromise

    expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${addStart.pendingID}`])
    await registration.dispose()

    expect(addChild.child.kill).toHaveBeenCalledTimes(1)
    expect(reauthChild.child.kill).toHaveBeenCalledTimes(1)
    expect(stagingDirsIn(services.paths)).toEqual([])
    const afterDispose = await call<{ ok: boolean }>(handlers, "accountAddCancel", { pendingID: addStart.pendingID })
    expect(afterDispose).toEqual({ ok: false })
  })

  it("accountAddStart TTL timer kills expired pending login and removes staging directory", async () => {
    vi.useFakeTimers()
    try {
      const services = makeServices()
      const controlled = makeControlledChild()
      mockedSpawn.mockReturnValueOnce(controlled.child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
      await Promise.resolve()
      await Promise.resolve()
      controlled.emitStdout("https://accounts.example.com/ttl\n")
      const start = await startPromise
      expect(stagingDirsIn(services.paths)).toEqual([`${STAGING_PREFIX}${start.pendingID}`])

      vi.advanceTimersByTime(5 * 60 * 1000)

      expect(controlled.child.kill).toHaveBeenCalledTimes(1)
      expect(stagingDirsIn(services.paths)).toEqual([])
      const cancelAfterExpiry = await call<{ ok: boolean }>(handlers, "accountAddCancel", {
        pendingID: start.pendingID,
      })
      expect(cancelAfterExpiry).toEqual({ ok: false })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("accountReauth, accountDelete, accountSelect, and remaining methods", () => {
  it("accountReauthStart and Complete reuse child, dispose stack, and store emailHash", async () => {
    const services = makeServices()
    const workHome = join(services.paths.profilesDir, "work", "home")
    mkdirSync(workHome, { recursive: true })
    const account: ProfileInfo = { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list.mockResolvedValue([account])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "reauth@example.com" })
    const child = makeChild("https://accounts.example.com/reauth\n", "", 0)
    mockedSpawn.mockReturnValueOnce(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; url?: string }>(handlers, "accountReauthStart", { accountID: "work" })
    expect(start.ok).toBe(true)
    expect(start.url).toBe("https://accounts.example.com/reauth")

    const complete = await call<{ ok: boolean; accountEmail?: string; message: string }>(
      handlers,
      "accountReauthComplete",
      { accountID: "work", code: "REAUTH-CODE" },
    )
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    expect(child.stdin.write).toHaveBeenCalledWith("REAUTH-CODE\n")
    expect(services.disposeProfileStack).toHaveBeenCalledWith("work")
    expect(services.auth.invalidate).toHaveBeenCalledWith("work")
    expect(services.quota.invalidate).toHaveBeenCalledWith("work")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("work")
    expect(await services.emailHashes.get("work")).toBe(hashAccountEmail("reauth@example.com"))
    expect(complete.ok).toBe(true)
    expect(complete.accountEmail).toBe("reauth@example.com")
  })

  it("accountReauthComplete does not overwrite another active account's emailHash on collision", async () => {
    const services = makeServices()
    const workHome = join(services.paths.profilesDir, "work", "home")
    const otherHome = join(services.paths.profilesDir, "other", "home")
    mkdirSync(workHome, { recursive: true })
    mkdirSync(otherHome, { recursive: true })
    await services.emailHashes.set("other", hashAccountEmail("shared@example.com"))
    services.profiles.list.mockResolvedValue([
      { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false },
      { id: "other", home: otherHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({
      signedIn: true,
      message: "signed in",
      accountEmail: "shared@example.com",
    })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/r\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    await call(handlers, "accountReauthStart", { accountID: "work", force: true })
    const result = await call<{ ok: boolean; message: string }>(handlers, "accountReauthComplete", {
      accountID: "work",
      code: "CODE",
    })
    expect(result.ok).toBe(true)
    expect(await services.emailHashes.get("other")).toBe(hashAccountEmail("shared@example.com"))
    expect(await services.emailHashes.get("work")).toBeUndefined()
  })

  it("accountReauthComplete re-reads profiles.list after exit before checking ownerStillExists", async () => {
    const services = makeServices()
    const workHome = join(services.paths.profilesDir, "work", "home")
    const otherHome = join(services.paths.profilesDir, "other", "home")
    mkdirSync(workHome, { recursive: true })
    mkdirSync(otherHome, { recursive: true })
    await services.emailHashes.set("other", hashAccountEmail("moved@example.com"))
    const bothAccounts = [
      { id: "work", home: workHome, builtin: false, ownership: "plugin" as const, currentDefault: false },
      { id: "other", home: otherHome, builtin: false, ownership: "plugin" as const, currentDefault: true },
    ]
    const onlyWork = [
      { id: "work", home: workHome, builtin: false, ownership: "plugin" as const, currentDefault: true },
    ]
    services.profiles.list
      .mockResolvedValueOnce(bothAccounts) // accountReauthStart
      .mockResolvedValueOnce(bothAccounts) // accountReauthComplete initial check
      .mockResolvedValueOnce(onlyWork) // post-exit re-read: "other" was deleted mid-login
    services.auth.status.mockResolvedValueOnce({
      signedIn: true,
      message: "signed in",
      accountEmail: "moved@example.com",
    })
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.example.com/moved\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    await call(handlers, "accountReauthStart", { accountID: "work", force: true })
    const result = await call<{ ok: boolean }>(handlers, "accountReauthComplete", {
      accountID: "work",
      code: "CODE",
    })
    expect(result.ok).toBe(true)
    expect(await services.emailHashes.get("work")).toBe(hashAccountEmail("moved@example.com"))
  })

  it("accountReauthStart refuses missing home without spawning", async () => {
    const services = makeServices()
    const missingHome = join(services.root, "does-not-exist")
    services.profiles.list.mockResolvedValue([
      { id: "work", home: missingHome, builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; manualCommand?: string }>(handlers, "accountReauthStart", {
      accountID: "work",
    })
    expect(result.ok).toBe(false)
    expect(result.manualCommand).toBe(`HOME="${missingHome}" agy login --no-browser`)
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it("accountDelete invalidates caches and enriches newDefaultEmail on default promotion", async () => {
    const services = makeServices()
    services.profiles.deleteProfile.mockResolvedValueOnce({
      deleted: true,
      clearedSessions: ["s1"],
      homeStatus: "removed",
      newDefaultAccountID: "backup",
    })
    services.auth.status.mockResolvedValueOnce({
      signedIn: true,
      message: "signed in",
      accountEmail: "backup@example.com",
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      deleted: boolean
      clearedSessions: string[]
      homeStatus: string
      newDefaultAccountID?: string
      newDefaultEmail?: string
    }>(handlers, "accountDelete", { accountID: "work", deleteHome: true })
    expect(services.profiles.deleteProfile).toHaveBeenCalledWith("work", { deleteHome: true })
    expect(services.auth.invalidate).toHaveBeenCalledWith("work")
    expect(services.quota.invalidate).toHaveBeenCalledWith("work")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("work")
    expect(result).toEqual({
      deleted: true,
      clearedSessions: ["s1"],
      homeStatus: "removed",
      newDefaultAccountID: "backup",
      newDefaultEmail: "backup@example.com",
    })
  })

  it("accountSelect, accountSetDefault, accountRetryAfterReview, accountLoginStatus, accountModels, quotaGet route cleanly", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([
      { id: "work", home: "/h/work", builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "me@example.com" })
    services.modelCatalog.get.mockResolvedValueOnce({
      ok: true,
      profileID: "work",
      models: [{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" }],
      families: [{ modelId: "gemini-helium", name: "Gemini Helium", tiers: ["high"] }],
      fetchedAt: 123,
    })
    services.quota.get.mockResolvedValueOnce({
      ok: true,
      profileID: "work",
      quota: { buckets: [{ label: "5-hour", remainingPercent: 80 }] },
      fetchedAt: 456,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    expect(await call(handlers, "accountSelect", { sessionID: "s1", accountID: "work" })).toEqual({
      ok: false,
      code: "replay-required",
      message: "replay is required",
    })
    expect(await call(handlers, "accountSetDefault", { accountID: "work" })).toEqual({ ok: true })
    expect(await call(handlers, "accountRetryAfterReview", { accountID: "work" })).toEqual({ ok: true })
    expect(services.health.retryAfterReview).toHaveBeenCalledWith("work")
    expect(await call(handlers, "accountLoginStatus", { accountID: "work", force: true })).toEqual({
      signedIn: true,
      message: "signed in",
      accountEmail: "me@example.com",
    })
    expect(await call(handlers, "accountModels", {})).toEqual({
      ok: true,
      accountID: "work",
      available: true,
      models: [{ modelId: "gemini-helium", name: "Gemini Helium", tiers: ["high"] }],
      wireModelIds: ["gemini-helium-high"],
      fetchedAt: 123,
    })
    expect(await call(handlers, "quotaGet", { accountID: "work", force: true })).toEqual({
      ok: true,
      accountID: "work",
      buckets: [{ label: "5-hour", remainingPercent: 80 }],
      fetchedAt: 456,
    })
  })

  it("quotaGet with cacheOnly returns the cached quota without spawning a fresh usage fetch", async () => {
    const services = makeServices()
    services.quota.get.mockResolvedValueOnce({
      ok: true,
      profileID: "work",
      quota: { buckets: [{ label: "5-hour", remainingPercent: 80 }] },
      fetchedAt: 456,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const result = await call(handlers, "quotaGet", { accountID: "work", cacheOnly: true })
    expect(result).toEqual({
      ok: true,
      accountID: "work",
      buckets: [{ label: "5-hour", remainingPercent: 80 }],
      fetchedAt: 456,
    })
    expect(services.quota.get).toHaveBeenCalledWith("work", { force: false, cacheOnly: true })
  })

  it("quotaGet with cacheOnly returns a not-cached error without spawning when nothing is cached", async () => {
    const services = makeServices()
    services.quota.get.mockResolvedValueOnce({
      ok: false,
      profileID: "work",
      error: "not cached",
      fetchedAt: 0,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const result = await call(handlers, "quotaGet", { accountID: "work", cacheOnly: true })
    expect(result).toEqual({
      ok: false,
      accountID: "work",
      buckets: [],
      fetchedAt: 0,
      error: "not cached",
    })
    expect(services.quota.get).toHaveBeenCalledWith("work", { force: false, cacheOnly: true })
  })

  it("settingsList, settingsSave, migrate, and doctor remain unchanged", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    expect((await call<{ settings: unknown[] }>(handlers, "settingsList", {})).settings).toEqual([])
    expect((await call<{ ok: boolean }>(handlers, "settingsSave", { updates: { acp_idle_ms: 1 }, confirmRisky: true })).ok).toBe(true)
    expect((await call<{ ok: boolean }>(handlers, "migrate", {})).ok).toBe(true)
    expect(await call<DoctorReport>(handlers, "doctor", {})).toBeDefined()
  })
})

describe("registerDashboardRpc doctor enrichment", () => {
  it("attaches the cached active-account email to activeProfile and falls back when the status probe fails", async () => {
    const services = makeServices()
    const baseReport = await services.doctor()
    services.doctor.mockResolvedValueOnce({
      ...baseReport,
      activeProfile: { id: "work", home: "/tmp/work-home", ownership: "plugin" },
    })
    services.auth.status.mockResolvedValueOnce({
      signedIn: true,
      message: "signed in",
      accountEmail: "alice@example.com",
    })

    const enriched = await call<DoctorReport>(await handlersOf(registerRpc(services)), "doctor", {})

    expect(services.auth.status).toHaveBeenCalledWith("work")
    expect(enriched.activeProfile).toEqual({
      id: "work",
      home: "/tmp/work-home",
      ownership: "plugin",
      accountEmail: "alice@example.com",
    })

    const fallbackServices = makeServices()
    const fallbackReport = await fallbackServices.doctor()
    fallbackServices.doctor.mockResolvedValueOnce({
      ...fallbackReport,
      activeProfile: { id: "work", home: "/tmp/work-home", ownership: "plugin" },
    })
    fallbackServices.auth.status.mockRejectedValueOnce(new Error("status probe failed"))

    const fallback = await call<DoctorReport>(
      await handlersOf(registerRpc(fallbackServices)),
      "doctor",
      {},
    )

    expect(fallback.activeProfile).toEqual({ id: "work", home: "/tmp/work-home", ownership: "plugin" })
  })
})

describe("extractLoginVerification and login verification URL surfacing", () => {
  it("extracts Google verification URL from signin/continue output", () => {
    const verifyUrl = "https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https%3A%2F%2Fexample.com"
    const res = extractLoginVerification(`Open ${verifyUrl}. to continue`, "https://accounts.google.com/o/oauth2/auth?client_id=1")
    expect(res).toEqual({
      errorKind: "verification_required",
      verificationUrl: verifyUrl,
      message: "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    })
  })

  it("extracts verify your account notice with and without URL", () => {
    const verifyUrl = "https://accounts.google.com/verify/account?flow=1"
    expect(extractLoginVerification(`Please verify your account at ${verifyUrl};`)).toEqual({
      errorKind: "verification_required",
      verificationUrl: verifyUrl,
      message: "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    })

    const noUrl = extractLoginVerification("Please verify your account before continuing.")
    expect(noUrl).toEqual({
      errorKind: "verification_required",
      message: "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    })
    expect("verificationUrl" in noUrl).toBe(false)
  })

  it("extracts TOS appeal URL and license notice", () => {
    const appealUrl = "https://antigravity.google.com/appeal?id=42"
    expect(extractLoginVerification(`Account disabled for violation of Terms of Service. Submit appeal: ${appealUrl}`)).toEqual({
      errorKind: "tos_disabled",
      verificationUrl: appealUrl,
      message: "Account disabled due to a Terms of Service notice. Submit an appeal using the URL below.",
    })

    const licenseUrl = "https://myaccount.google.com/license-accept"
    expect(extractLoginVerification(`Your account requires a license acceptance at ${licenseUrl}`)).toEqual({
      errorKind: "license_required",
      verificationUrl: licenseUrl,
      message: "Account license acceptance or review is required before signing in.",
    })
  })

  it("never echoes the initial OAuth sign-in URL or same OAuth authorize origin+pathname", () => {
    const oauthUrl = "https://accounts.google.com/o/oauth2/auth?client_id=1&state=abc"
    const oauthVariant = "https://accounts.google.com/o/oauth2/auth?client_id=1&state=xyz"
    expect(extractLoginVerification(`Visit ${oauthUrl} to verify your account`, oauthUrl)).toEqual({
      errorKind: "verification_required",
      message: "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    })
    expect(extractLoginVerification(`Open ${oauthVariant} for verification`, oauthUrl)).toEqual({})
    expect(extractLoginVerification(`Open https://accounts.google.com/o/oauth2/v2/auth?client_id=1 for verification`)).toEqual({})
  })

  it("rejects URLs containing sensitive token query parameters or bearer tokens", () => {
    const secretCases = [
      "https://accounts.google.com/signin/continue?access_token=dummy-token",
      "https://accounts.google.com/signin/continue?refresh_token=dummy-refresh",
      "https://accounts.google.com/signin/continue?id_token=dummy-id",
      "https://accounts.google.com/signin/continue?client_secret=dummy-secret",
      "https://accounts.google.com/signin/continue?code_verifier=dummy-verifier",
      "https://accounts.google.com/signin/continue?bearer=ya29.dummy-bearer",
    ]
    for (const badUrl of secretCases) {
      const res = extractLoginVerification(`verification required: ${badUrl}`)
      expect(res.verificationUrl).toBeUndefined()
      expect(JSON.stringify(res)).not.toContain("dummy-")
    }
  })

  it("returns {} on unrelated generic errors without leaking raw text", () => {
    const res = extractLoginVerification("raw-stderr-secret invalid_grant https://example.com/unrelated")
    expect(res).toEqual({})
    expect(JSON.stringify(res)).not.toContain("raw-stderr-secret")
  })

  it("accountAddComplete surfaces verificationUrl on exitCode=1 and cleans up staging without leaking raw stderr", async () => {
    const services = makeServices()
    const verifyUrl = "https://accounts.google.com/signin/continue?sarp=1&scc=1"
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.google.com/o/oauth2/auth?client_id=1\n")
    const start = await startPromise

    const completePromise = call<{
      ok: boolean
      message: string
      errorKind?: string
      verificationUrl?: string
    }>(handlers, "accountAddComplete", { pendingID: start.pendingID, code: "AUTH-CODE-SECRET" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStderr(`raw-secret-token Please verify your account at ${verifyUrl}\n`)
    controlled.emitExit(1)
    const complete = await completePromise

    expect(complete).toEqual({
      ok: false,
      errorKind: "verification_required",
      verificationUrl: verifyUrl,
      message: "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    })
    expect(JSON.stringify(complete)).not.toContain("raw-secret-token")
    expect(JSON.stringify(complete)).not.toContain("AUTH-CODE-SECRET")
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountAddComplete surfaces verificationUrl from checkStagingAuthStatus failure", async () => {
    const services = makeServices()
    const verifyUrl = "https://accounts.google.com/signin/continue?check=1"
    mockedSpawn.mockReturnValueOnce(makeChild("https://accounts.google.com/o/oauth2/auth?client_id=1\n", "", 0))
    services.run.mockResolvedValueOnce({
      code: 1,
      stdout: "",
      stderr: `raw-status-secret verification required: ${verifyUrl}`,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; pendingID: string }>(handlers, "accountAddStart", {})
    const complete = await call<{
      ok: boolean
      message: string
      errorKind?: string
      verificationUrl?: string
    }>(handlers, "accountAddComplete", { pendingID: start.pendingID, code: "CODE" })

    expect(complete).toEqual({
      ok: false,
      errorKind: "verification_required",
      verificationUrl: verifyUrl,
      message: "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    })
    expect(JSON.stringify(complete)).not.toContain("raw-status-secret")
    expect(stagingDirsIn(services.paths)).toEqual([])
  })

  it("accountReauthComplete surfaces verificationUrl on exitCode=1 without leaking raw stderr", async () => {
    const services = makeServices()
    const workHome = join(services.paths.profilesDir, "work", "home")
    mkdirSync(workHome, { recursive: true })
    services.profiles.list.mockResolvedValue([
      { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const verifyUrl = "https://accounts.google.com/signin/continue?reauth=1"
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; url?: string }>(handlers, "accountReauthStart", { accountID: "work" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.google.com/o/oauth2/auth?client_id=2\n")
    await startPromise

    const completePromise = call<{
      ok: boolean
      message: string
      errorKind?: string
      verificationUrl?: string
      manualCommand?: string
    }>(handlers, "accountReauthComplete", { accountID: "work", code: "REAUTH-SECRET" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStderr(`reauth-raw-leak Please verify your account at ${verifyUrl}\n`)
    controlled.emitExit(1)
    const complete = await completePromise

    expect(complete.ok).toBe(false)
    expect(complete.errorKind).toBe("verification_required")
    expect(complete.verificationUrl).toBe(verifyUrl)
    expect(complete.message).toBe(
      "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again.",
    )
    expect(complete.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(JSON.stringify(complete)).not.toContain("reauth-raw-leak")
    expect(JSON.stringify(complete)).not.toContain("REAUTH-SECRET")
  })

  it("exposes sessionCacheState snapshot handler and emits sessionCacheStateChanged batches", async () => {
    const services = makeServices()
    const routerWithCache = Object.assign(services.router, {
      getSessionCacheState: vi.fn().mockResolvedValue({ sessionID: "ses_rpc", state: "cold", reason: "restart" }),
    })
    services.router = routerWithCache
    const emit = vi.fn().mockResolvedValue(undefined)
    let capturedHandlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> | undefined
    const ctx = {
      rpc: {
        register: vi.fn().mockImplementation(async (_def: unknown, handlers: typeof capturedHandlers) => {
          capturedHandlers = handlers
          return {
            dispose: vi.fn().mockResolvedValue(undefined),
            events: { emit },
          }
        }),
      },
    }
    const { registerDashboardRpc } = await import("./dashboard-rpc")
    const registered = await registerDashboardRpc(
      ctx as Parameters<typeof registerDashboardRpc>[0],
      services as unknown as Parameters<typeof registerDashboardRpc>[1],
    )
    const snapshot = await call<{ sessionID: string; state: string; reason?: string }>(
      capturedHandlers!,
      "sessionCacheState",
      { sessionID: "ses_rpc" },
    )
    expect(snapshot).toEqual({ sessionID: "ses_rpc", state: "cold", reason: "restart" })
    expect(routerWithCache.getSessionCacheState).toHaveBeenCalledWith("ses_rpc")

    registered.emitSessionCacheStateChanged([
      { sessionID: "ses_rpc", state: "cold", reason: "ttl", updatedAt: 12345 },
    ])
    expect(emit).toHaveBeenCalledWith("sessionCacheStateChanged", {
      updates: [{ sessionID: "ses_rpc", state: "cold", reason: "ttl", updatedAt: 12345 }],
    })
    await registered.dispose()
  })

  it("reports hostKind on status for both empty and populated account lists", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([])
    const ctxUpstream = {
      rpc: {
        register: vi.fn(async (_def: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => ({
          handlers,
          dispose: async () => undefined,
        })),
      },
    }
    await registerDashboardRpc(
      ctxUpstream as unknown as Parameters<typeof registerDashboardRpc>[0],
      { ...(services as unknown as Parameters<typeof registerDashboardRpc>[1]), hostKind: "upstream" },
    )
    const upstreamHandlers = ctxUpstream.rpc.register.mock.calls[0]?.[1] as Record<
      string,
      (input: unknown) => Promise<unknown>
    >
    expect(await upstreamHandlers.status!({})).toEqual({ accountCount: 0, hostKind: "upstream" })

    const forkServices = makeServices()
    const ctxFork = {
      rpc: {
        register: vi.fn(async (_def: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => ({
          handlers,
          dispose: async () => undefined,
        })),
      },
    }
    await registerDashboardRpc(
      ctxFork as unknown as Parameters<typeof registerDashboardRpc>[0],
      { ...(forkServices as unknown as Parameters<typeof registerDashboardRpc>[1]), hostKind: "fork" },
    )
    const forkHandlers = ctxFork.rpc.register.mock.calls[0]?.[1] as Record<
      string,
      (input: unknown) => Promise<unknown>
    >
    expect(await forkHandlers.status!({})).toMatchObject({ hostKind: "fork" })
  })
})
