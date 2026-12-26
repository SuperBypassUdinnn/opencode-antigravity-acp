// Purpose: Unit tests for the dashboard RPC surface verifying method routing to fake services, replay-required refusal pass-through, login start/complete child reuse, timeout/expiry behavior, child replacement, secret redaction, and missing-home handling.
// Data & Logic Flow: Vitest suites mock node:child_process, node:fs, command-runner, and home modules, register the RPC with fake services, and invoke handlers to assert calls, returned URLs, stdin writes, kill behavior, and that raw stderr/secrets never appear in outputs.
// Key Components: registerDashboardRpc, AntigravityDashboardRpc, makeServices, makeChild, handlersOf, call

/**
 * Dashboard RPC tests (Task 13).
 *
 * Fake host `rpc.register` and fake services. Every method is asserted to route
 * to its service with parsed input; router refusals pass through unchanged;
 * confirmation passes through; no secret fields appear in outputs.
 */

import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi, type Mock } from "vitest"
import { spawn, type SpawnOptions } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"

import { registerDashboardRpc, AntigravityDashboardRpc } from "./dashboard-rpc"
import type { ProfileInfo } from "./profiles/service"
import type { BenchRecord } from "./profiles/health"
import type { ProfileSelectResult } from "./profiles/router"
import type { DoctorReport } from "./doctor"
import type { SaveResult, MigrateResult, SettingView } from "./settings-service"
import type { ConfigDiagnostic } from "./config/loader"
import { DEFAULT_CONFIG } from "./config/registry"
import { runCommand, type CommandResult } from "./profiles/command-runner"
import { ensureAuxHome } from "./profiles/home"

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}))
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(),
  }
})
vi.mock("./profiles/command-runner", () => ({
  runCommand: vi.fn(),
}))
vi.mock("./profiles/home", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./profiles/home")>()
  return {
    ...actual,
    ensureAuxHome: vi.fn((...args: Parameters<typeof actual.ensureAuxHome>) => actual.ensureAuxHome(...args)),
  }
})

const mockedSpawn = vi.mocked(spawn) as unknown as Mock<(command: string, args?: string[], options?: SpawnOptions) => unknown>
const mockedRunCommand = vi.mocked(runCommand) as unknown as Mock<(input: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<CommandResult>>
const mockedExistsSync = vi.mocked(existsSync)
const mockedMkdirSync = vi.mocked(mkdirSync)
const mockedEnsureAuxHome = vi.mocked(ensureAuxHome)

afterEach(async () => {
  vi.clearAllMocks()
  mockedExistsSync.mockReset().mockReturnValue(true)
  mockedMkdirSync.mockReset()
  const actualHome = await vi.importActual<typeof import("./profiles/home")>("./profiles/home")
  mockedEnsureAuxHome.mockReset().mockImplementation(actualHome.ensureAuxHome)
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

// A child whose stdin is no longer writable: simulates an `agy login` child
// that already exited before the complete RPC ran.
function makeDeadChild(stdout = ""): LoginChild {
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: false, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: () => child,
  }
  return child
}

// A child that never exits on its own: used to drive the completion timeout.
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

// A child whose stdout, stderr, exit, and error events are driven explicitly.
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

type HealthGet = (profileID: string) => Promise<BenchRecord | undefined>

function makeServices() {
  const profiles = {
    list: vi.fn(async () => [] as ProfileInfo[]),
    create: vi.fn(async (input: { id: string; home?: string }): Promise<ProfileInfo> => ({
      id: input.id,
      home: input.home ?? "",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })),
    setDefault: vi.fn(async (profileID: string) => undefined),
    deleteProfile: vi.fn(async (_profileID: string, _options: { deleteHome: boolean }): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }> => ({
      deleted: true,
      clearedSessions: [] as string[],
      homeStatus: "retained",
    })),
    resolveForSession: vi.fn(async (_sessionID: string): Promise<ProfileInfo> => ({
      id: "default",
      home: "/real/home",
      builtin: true,
      ownership: "builtin",
      currentDefault: true,
    })),
  }
  const router = {
    selectSessionProfile: vi.fn(async (_sessionID: string, _profileID: string): Promise<ProfileSelectResult> => ({
      ok: false,
      code: "replay-required",
      message: "replay is required",
    })),
  }
  const health = {
    get: vi.fn(),
    retryAfterReview: vi.fn(),
  }
  const quota = {
    get: vi.fn(),
  }
  const auth = {
    status: vi.fn(async (_profileID: string) => ({ signedIn: false, message: "not signed in" })),
    login: vi.fn(),
  }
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
    deid: { integration: false, mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [] },
    migrationBackups: [],
    legacyArtifacts: [],
    legacyAccountsStatus: undefined,
    compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
    toolParts: { mode: "narration", narration: "summary" },
    staleSessionMappings: [],
    renameWarnings: [],
    incidents: [],
  }))
  return { profiles, router, health, quota, auth, settings, doctor }
}

function registerRpc(services: ReturnType<typeof makeServices>) {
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
  const promise = registerDashboardRpc(ctx as never, services as never)
  return { ctx, promise, captured: () => ({ definition: capturedDefinition, handlers: capturedHandlers }) }
}

// Each RPC handler receives (input, context); the handlers never read context,
// so call them with a minimal context object.
const context = { signal: new AbortController().signal } as { signal: AbortSignal }

async function handlersOf(ctx: ReturnType<typeof registerRpc>) {
  await ctx.promise
  return ctx.captured().handlers as Record<string, (input: unknown, context?: unknown) => Promise<unknown>>
}

async function call<T>(handlers: Record<string, (input: unknown, context?: unknown) => Promise<unknown>>, name: string, input: unknown): Promise<T> {
  return (await handlers[name]!(input, context)) as T
}

function expectNoUndefined(value: unknown, path: string): void {
  if (value === undefined) throw new Error(`explicit undefined at ${path}`)
  if (Array.isArray(value)) for (const [i, item] of value.entries()) expectNoUndefined(item, `${path}[${i}]`)
  else if (value !== null && typeof value === "object")
    for (const [k, v] of Object.entries(value)) expectNoUndefined(v, `${path}.${k}`)
}

describe("AntigravityDashboardRpc surface", () => {
  it("is a definition with the dashboard id and all seventeen methods", () => {
    expect(AntigravityDashboardRpc.id).toBe("antigravity.dashboard")
    const expected = [
      "status",
      "profiles",
      "profileCreate",
      "profileSelect",
      "profileSetDefault",
      "profileDelete",
      "profileRetryAfterReview",
      "profileLoginPrimaryStart",
      "profileLoginPrimaryComplete",
      "profileLoginAuxiliaryStart",
      "profileLoginAuxiliaryComplete",
      "profileLoginStatus",
      "quotaGet",
      "settingsList",
      "settingsSave",
      "migrate",
      "doctor",
    ]
    const methods = (AntigravityDashboardRpc as { methods: Record<string, unknown> }).methods
    for (const method of expected) {
      expect(methods[method]).toBeDefined()
    }
  })
})

describe("registerDashboardRpc routing", () => {
  it("registers the definition and handlers with the host", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    await handlersOf(ctx)
    expect(vi.mocked(ctx.ctx.rpc.register)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.ctx.rpc.register).mock.calls[0]![0]).toBe(AntigravityDashboardRpc)
  })

  it("status routes to profiles.list, resolveForSession, auth.status and health.get", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      { id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in" })
    services.health.get.mockResolvedValueOnce({ kind: "tos_disabled", message: "tos", appealUrl: "https://appeal.example", recordedAt: "2026-12-20T00:00:00Z" })
    services.profiles.resolveForSession.mockResolvedValueOnce({
      id: "work",
      home: "/tmp/work",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ login: { signedIn: boolean; message: string }; defaultProfile: { id: string; home: string; ownership: string }; activeProfile?: { id: string; home: string; ownership: string }; bench?: { kind: string; message: string; appealUrl?: string } }>(handlers, "status", { sessionID: "s1" })
    expect(services.profiles.list).toHaveBeenCalled()
    expect(services.profiles.resolveForSession).toHaveBeenCalledWith("s1")
    expect(services.auth.status).toHaveBeenCalledWith("default")
    expect(result.login).toEqual({ signedIn: true, message: "signed in" })
    expect(result.defaultProfile).toEqual({ id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true })
    expect(result.activeProfile).toEqual({ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false })
    expect(result.bench).toEqual({ kind: "tos_disabled", message: "tos", appealUrl: "https://appeal.example" })
    expect((result as Record<string, unknown>).token).toBeUndefined()
  })

  it("profiles routes to profiles.list", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "default", home: "/h", builtin: true, ownership: "builtin", currentDefault: true }])
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ profiles: Array<{ id: string; home: string; builtin: boolean; ownership: string; currentDefault: boolean }> }>(handlers, "profiles", {})
    expect(services.profiles.list).toHaveBeenCalled()
    expect(result.profiles).toEqual([{ id: "default", home: "/h", builtin: true, ownership: "builtin", currentDefault: true }])
  })

  it("profileCreate routes to profiles.create with parsed input", async () => {
    const services = makeServices()
    services.profiles.create.mockResolvedValueOnce({ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ profile: { id: string; home: string; builtin: boolean; ownership: string; currentDefault: boolean } }>(handlers, "profileCreate", { id: "work", home: "/tmp/work" })
    expect(services.profiles.create).toHaveBeenCalledWith({ id: "work", home: "/tmp/work" })
    expect(result.profile).toEqual({ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false })
  })

  it("profileSelect passes the router replay-required refusal through unchanged", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; code: "replay-required" | "profile-not-found"; message: string }>(handlers, "profileSelect", { sessionID: "s1", profileID: "work" })
    expect(services.router.selectSessionProfile).toHaveBeenCalledWith("s1", "work")
    expect(result).toEqual({ ok: false, code: "replay-required", message: "replay is required" })
  })

  it("profileSetDefault routes to profiles.setDefault", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean }>(handlers, "profileSetDefault", { profileID: "work" })
    expect(services.profiles.setDefault).toHaveBeenCalledWith("work")
    expect(result).toEqual({ ok: true })
  })

  it("profileDelete routes to profiles.deleteProfile", async () => {
    const services = makeServices()
    services.profiles.deleteProfile.mockResolvedValueOnce({ deleted: true, clearedSessions: ["s1"], homeStatus: "removed" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ deleted: boolean; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }>(handlers, "profileDelete", { profileID: "work", deleteHome: true })
    expect(services.profiles.deleteProfile).toHaveBeenCalledWith("work", { deleteHome: true })
    expect(result).toEqual({ deleted: true, clearedSessions: ["s1"], homeStatus: "removed" })
  })

  it("profileRetryAfterReview routes to health.retryAfterReview", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean }>(handlers, "profileRetryAfterReview", { profileID: "work" })
    expect(services.health.retryAfterReview).toHaveBeenCalledWith("work")
    expect(result).toEqual({ ok: true })
  })

  it("profileLoginPrimaryStart returns the captured URL without removing a plugin-owned home", async () => {
    const workHome = "/tmp/ag-rpc-primary-start-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const child = makeChild("https://accounts.example.com/device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "work" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = mockedSpawn.mock.calls[0]!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(opts!.env!.HOME).toBe(workHome)
    expect(child.stdin.write).not.toHaveBeenCalled()
    expect(child.stdin.end).not.toHaveBeenCalled() // child stays alive for the matching complete
    expect(result.ok).toBe(true)
    expect(result.url).toBe("https://accounts.example.com/device")
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("profileLoginPrimaryStart and complete reuse the same spawned child", async () => {
    const workHome = "/tmp/ag-rpc-pair-primary-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "pair-primary", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start
      .mockResolvedValueOnce([profile]) // complete
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start pre-check
      .mockResolvedValueOnce({ signedIn: true, message: "signed in" })       // complete verify
    const child = makeChild("https://accounts.example.com/device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "pair-primary" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = mockedSpawn.mock.calls[0]!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(opts!.env!.HOME).toBe(workHome)
    expect(child.stdin.write).not.toHaveBeenCalled()
    expect(child.stdin.end).not.toHaveBeenCalled()
    expect(start.ok).toBe(true)
    expect(start.url).toBe("https://accounts.example.com/device")

    const result = await call<{ ok: boolean; message: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "pair-primary", code: "PRIMARY-CODE" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1) // no second spawn for complete
    expect(child.stdin.write).toHaveBeenCalledWith("PRIMARY-CODE\n")
    expect(child.stdin.write).toHaveBeenCalledBefore(child.stdin.end as unknown as Mock)
    expect(services.auth.status).toHaveBeenCalledTimes(2)
    expect(result.ok).toBe(true)
  })

  it("profileLoginPrimaryComplete without a pending start returns 'login session expired; start again'", async () => {
    const workHome = "/tmp/ag-rpc-cold-primary-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "cold-primary", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "cold-primary", code: "any-code" })
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.message).toBe("login session expired; start again")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
  })

  it("profileLoginAuxiliaryComplete without a pending start returns 'login session expired; start again'", async () => {
    const workHome = "/tmp/ag-rpc-cold-aux-home"
    const auxHome = `${workHome}/aux-home`
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "cold-aux", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedExistsSync.mockReturnValueOnce(false)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginAuxiliaryComplete", { profileID: "cold-aux", code: "any-code" })
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.message).toBe("login session expired; start again")
    expect(result.manualCommand).toBe(`HOME="${auxHome}" agy login --no-browser`)
  })

  it("profileLoginAuxiliaryStart creates aux-home before the auxiliary status check", async () => {
    const workHome = "/tmp/ag-rpc-aux-start-home"
    const auxHome = `${workHome}/aux-home`
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedExistsSync.mockReturnValueOnce(false)
    mockedRunCommand.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // aux not signed in
    const child = makeChild("https://accounts.example.com/aux-device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "work" })
    expect(mockedMkdirSync).toHaveBeenCalledWith(auxHome, { mode: 0o700 })
    expect(mockedRunCommand).toHaveBeenCalledTimes(1)
    const [statusInput] = mockedRunCommand.mock.calls[0]!
    expect(statusInput.cwd).toBe(auxHome)
    expect(statusInput.env.HOME).toBe(auxHome)
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [spawnCmd, spawnArgs, spawnOpts] = mockedSpawn.mock.calls[0]!
    expect(spawnCmd).toBe("agy")
    expect(spawnArgs).toEqual(["login", "--no-browser"])
    expect(spawnOpts!.cwd).toBe(auxHome)
    expect(spawnOpts!.env!.HOME).toBe(auxHome)
    expect(result.ok).toBe(true)
    expect(result.url).toBe("https://accounts.example.com/aux-device")
  })

  it("profileLoginAuxiliaryStart and complete reuse the same spawned child", async () => {
    const workHome = "/tmp/ag-rpc-pair-aux-home"
    const auxHome = `${workHome}/aux-home`
    const services = makeServices()
    const profile: ProfileInfo = { id: "pair-aux", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start
      .mockResolvedValueOnce([profile]) // complete
    mockedExistsSync.mockReturnValueOnce(false)
    mockedRunCommand
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // start: aux not signed in
      .mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" }) // complete: aux signed in
    const child = makeChild("https://accounts.example.com/aux-device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "pair-aux" })
    expect(mockedMkdirSync).toHaveBeenCalledWith(auxHome, { mode: 0o700 })
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [spawnCmd, spawnArgs, spawnOpts] = mockedSpawn.mock.calls[0]!
    expect(spawnCmd).toBe("agy")
    expect(spawnArgs).toEqual(["login", "--no-browser"])
    expect(spawnOpts!.cwd).toBe(auxHome)
    expect(spawnOpts!.env!.HOME).toBe(auxHome)
    expect(child.stdin.write).not.toHaveBeenCalled()
    expect(child.stdin.end).not.toHaveBeenCalled()
    expect(start.ok).toBe(true)
    expect(start.url).toBe("https://accounts.example.com/aux-device")

    const result = await call<{ ok: boolean; message: string }>(handlers, "profileLoginAuxiliaryComplete", { profileID: "pair-aux", code: "AUX-CODE" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1) // no second spawn for complete
    expect(child.stdin.write).toHaveBeenCalledWith("AUX-CODE\n")
    const auxCode = (child.stdin.write as Mock).mock.calls[0]![0] as string
    expect(auxCode).not.toBe("PRIMARY-CODE")
    expect(mockedRunCommand).toHaveBeenCalledTimes(2)
    expect(mockedRunCommand.mock.calls[1]![0]!.cwd).toBe(auxHome)
    expect(mockedRunCommand.mock.calls[1]![0]!.env.HOME).toBe(auxHome)
    expect(result.ok).toBe(true)
  })

  it("an already-exited pending child returns the expired failure without spawning again", async () => {
    const workHome = "/tmp/ag-rpc-dead-primary-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "dead-primary", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start
      .mockResolvedValueOnce([profile]) // complete
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const child = makeDeadChild("https://accounts.example.com/device\n")
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "dead-primary" })
    await Promise.resolve() // handler: resolve profile, check signed-in, spawn, attach listeners
    await Promise.resolve() // handler: await the URL promise, suspended
    child.stdout.emit("data", Buffer.from("https://accounts.example.com/device\n"))
    const start = await startPromise
    expect(start.ok).toBe(true)
    expect(start.url).toBe("https://accounts.example.com/device")
    expect(mockedSpawn).toHaveBeenCalledTimes(1)

    const result = await call<{ ok: boolean; message: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "dead-primary", code: "any-code" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1) // no respawn for an expired child
    expect(result.ok).toBe(false)
    expect(result.message).toBe("login session expired; start again")
  })

  it("a timed-out pending child returns the expired failure without spawning again", async () => {
    vi.useFakeTimers()
    try {
      const workHome = "/tmp/ag-rpc-timeout-primary-home"
      const services = makeServices()
      const profile: ProfileInfo = { id: "timeout-primary", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
      services.profiles.list
        .mockResolvedValueOnce([profile]) // start
        .mockResolvedValueOnce([profile]) // complete
      services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      const child = makeSilentChild()
      mockedSpawn.mockReturnValue(child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "timeout-primary" })
      await Promise.resolve() // handler: resolve profile, check signed-in, spawn, attach listeners
      await Promise.resolve() // handler: await the URL promise, suspended
      child.stdout.emit("data", Buffer.from("https://accounts.example.com/device\n"))
      const start = await startPromise
      expect(start.ok).toBe(true)
      expect(start.url).toBe("https://accounts.example.com/device")
      expect(mockedSpawn).toHaveBeenCalledTimes(1)

      const completePromise = call<{ ok: boolean; message: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "timeout-primary", code: "any-code" })
      await Promise.resolve() // handler: resolve profile, write the code, schedule the completion timeout, suspend on the race
      // The child never exits: only the completion timeout can settle the race.
      vi.advanceTimersByTime(120_000)
      const result = await completePromise

      expect(mockedSpawn).toHaveBeenCalledTimes(1) // no respawn after the timeout
      expect(child.kill).toHaveBeenCalled()
      expect(result.ok).toBe(false)
      expect(result.message).toBe("login session expired; start again")
    } finally {
      vi.useRealTimers()
    }
  })

  it("profileLoginPrimaryStart kills a child that hangs without emitting a URL and returns login failure", async () => {
    vi.useFakeTimers()
    try {
      const workHome = "/tmp/ag-rpc-start-timeout-home"
      const services = makeServices()
      const profile: ProfileInfo = { id: "start-timeout", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
      services.profiles.list.mockResolvedValueOnce([profile])
      services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      const child = makeSilentChild()
      mockedSpawn.mockReturnValue(child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; message: string; manualCommand: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "start-timeout" })
      await Promise.resolve() // handler: resolve profile, check signed-in, spawn, arm start timeout
      await Promise.resolve() // handler: await the URL promise, suspended
      // The child never emits a URL and never exits: only the start timeout can kill and settle it.
      vi.advanceTimersByTime(30_000)
      const result = await startPromise

      expect(mockedSpawn).toHaveBeenCalledTimes(1)
      expect(child.kill).toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      expect(result.ok).toBe(false)
      expect(result.message).toBe("primary login did not produce a sign-in URL for profile start-timeout")
      expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
      expect(result.url).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("starting the same stage twice kills and replaces the prior child", async () => {
    const workHome = "/tmp/ag-rpc-replace-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "replace-stage", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // first start
      .mockResolvedValueOnce([profile]) // second start
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // first start
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // second start
    const child1 = makeChild("https://first.example.com\n", "", 0)
    const child2 = makeChild("https://second.example.com\n", "", 0)
    mockedSpawn.mockReturnValueOnce(child1).mockReturnValueOnce(child2)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const first = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "replace-stage" })
    expect(first.ok).toBe(true)
    expect(first.url).toBe("https://first.example.com")

    const second = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "replace-stage" })
    expect(second.ok).toBe(true)
    expect(second.url).toBe("https://second.example.com")
    expect(mockedSpawn).toHaveBeenCalledTimes(2)
    expect(child1.kill).toHaveBeenCalled()
  })

  it("profileLoginPrimaryStart failure leaves the profile home intact", async () => {
    const workHome = "/tmp/ag-rpc-primary-fail-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    mockedSpawn.mockImplementation(() => { throw new Error("spawn failed") })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginPrimaryStart", { profileID: "work" })
    expect(result.ok).toBe(false)
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("profileLoginPrimaryStart resolves immediately on async spawn error without stalling", async () => {
    vi.useFakeTimers()
    try {
      const workHome = "/tmp/ag-rpc-primary-spawn-error-home"
      const services = makeServices()
      const profile: ProfileInfo = { id: "spawn-error", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
      services.profiles.list.mockResolvedValueOnce([profile])
      services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      const controlled = makeControlledChild()
      mockedSpawn.mockReturnValue(controlled.child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; message: string; manualCommand: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "spawn-error" })
      await Promise.resolve()
      await Promise.resolve()
      controlled.emitError(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))
      const result = await startPromise

      expect(mockedSpawn).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
      expect(result.ok).toBe(false)
      expect(result.message).toBe("primary login did not produce a sign-in URL for profile spawn-error")
      expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
      expect(result.url).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("profileLoginPrimaryComplete failure leaves the profile home intact and omits raw stderr", async () => {
    const workHome = "/tmp/ag-rpc-primary-complete-fail-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile])
      .mockResolvedValueOnce([profile])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start pre-check
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // complete verify fails
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValue(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "work" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/device\n")
    const start = await startPromise
    expect(start.ok).toBe(true)

    const completePromise = call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "work", code: "bad" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStderr("code rejected secret-token\n")
    controlled.emitExit(1)
    const result = await completePromise

    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    expect(result.message).toBe("primary login did not complete for profile work")
    expect(JSON.stringify(result)).not.toContain("secret-token")
    expect(JSON.stringify(result)).not.toContain("code rejected")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("complete from a superseded primary start does not kill the replacement child", async () => {
    const workHome = "/tmp/ag-rpc-primary-race-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "race-primary", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start 1
      .mockResolvedValueOnce([profile]) // complete 1
      .mockResolvedValueOnce([profile]) // start 2
      .mockResolvedValueOnce([profile]) // complete 2
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start 1
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start 2
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // complete 1 verify
      .mockResolvedValueOnce({ signedIn: true, message: "signed in" })      // complete 2 verify
    const first = makeControlledChild()
    const second = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start1Promise = call<{ ok: boolean; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "race-primary" })
    await Promise.resolve()
    await Promise.resolve()
    first.emitStdout("https://first.example.com\n")
    expect((await start1Promise).ok).toBe(true)

    const complete1Promise = call<{ ok: boolean; message: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "race-primary", code: "OLD-CODE" })
    await Promise.resolve()
    await Promise.resolve()
    expect(first.child.stdin.write).toHaveBeenCalledWith("OLD-CODE\n")

    const start2Promise = call<{ ok: boolean; url?: string }>(handlers, "profileLoginPrimaryStart", { profileID: "race-primary" })
    await Promise.resolve()
    await Promise.resolve()
    first.emitExit(1)
    second.emitStdout("https://second.example.com\n")
    expect((await start2Promise).ok).toBe(true)
    expect(first.child.kill).toHaveBeenCalledTimes(1)

    const complete1 = await complete1Promise
    expect(complete1.ok).toBe(false)
    expect(second.child.kill).not.toHaveBeenCalled()

    const complete2Promise = call<{ ok: boolean; message: string }>(handlers, "profileLoginPrimaryComplete", { profileID: "race-primary", code: "NEW-CODE" })
    await Promise.resolve()
    await Promise.resolve()
    expect(second.child.stdin.write).toHaveBeenCalledWith("NEW-CODE\n")
    second.emitExit(0)
    const complete2 = await complete2Promise
    expect(complete2.ok).toBe(true)
  })

  it("profileLoginAuxiliaryStart failure leaves both homes intact", async () => {
    const workHome = "/tmp/ag-rpc-aux-start-fail-home"
    const auxHome = `${workHome}/aux-home`
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedExistsSync.mockReturnValueOnce(false)
    mockedRunCommand.mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // aux not signed in
    mockedSpawn.mockImplementation(() => { throw new Error("aux spawn failed") })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "work" })
    expect(result.ok).toBe(false)
    expect(result.manualCommand).toBe(`HOME="${auxHome}" agy login --no-browser`)
    expect(mockedMkdirSync).toHaveBeenCalledWith(auxHome, { mode: 0o700 })
    expect(mockedMkdirSync).not.toHaveBeenCalledWith(workHome)
  })

  it("profileLoginAuxiliaryComplete failure leaves both homes intact and omits raw stderr", async () => {
    const workHome = "/tmp/ag-rpc-aux-complete-fail-home"
    const auxHome = `${workHome}/aux-home`
    const services = makeServices()
    const profile: ProfileInfo = { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile])
      .mockResolvedValueOnce([profile])
    mockedExistsSync.mockReturnValueOnce(false)
    mockedRunCommand
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // start: aux not signed in
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // complete: aux verify fails
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValue(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

    const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "work" })
    await flush()
    controlled.emitStdout("https://accounts.example.com/aux-device\n")
    const start = await startPromise
    expect(start.ok).toBe(true)

    const completePromise = call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginAuxiliaryComplete", { profileID: "work", code: "bad-aux" })
    await flush()
    controlled.emitStderr("code rejected secret-aux-token\n")
    controlled.emitExit(1)
    const result = await completePromise

    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    expect(result.message).toBe("auxiliary login did not complete for profile work")
    expect(JSON.stringify(result)).not.toContain("secret-aux-token")
    expect(JSON.stringify(result)).not.toContain("code rejected")
    expect(result.manualCommand).toBe(`HOME="${auxHome}" agy login --no-browser`)
    expect(mockedMkdirSync).toHaveBeenCalledWith(auxHome, { mode: 0o700 })
    expect(mockedMkdirSync).not.toHaveBeenCalledWith(workHome)
  })

  it("complete from a superseded auxiliary start does not kill the replacement child", async () => {
    const workHome = "/tmp/ag-rpc-aux-race-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "race-aux", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start 1
      .mockResolvedValueOnce([profile]) // complete 1
      .mockResolvedValueOnce([profile]) // start 2
      .mockResolvedValueOnce([profile]) // complete 2
    mockedRunCommand
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // start 1 status
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // start 2 status
      .mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" }) // complete 1 verify
      .mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" }) // complete 2 verify
    const first = makeControlledChild()
    const second = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

    const start1Promise = call<{ ok: boolean; url?: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "race-aux" })
    await flush()
    first.emitStdout("https://first-aux.example.com\n")
    expect((await start1Promise).ok).toBe(true)

    const complete1Promise = call<{ ok: boolean; message: string }>(handlers, "profileLoginAuxiliaryComplete", { profileID: "race-aux", code: "OLD-AUX" })
    await flush()
    expect(first.child.stdin.write).toHaveBeenCalledWith("OLD-AUX\n")

    const start2Promise = call<{ ok: boolean; url?: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "race-aux" })
    await flush()
    first.emitExit(1)
    second.emitStdout("https://second-aux.example.com\n")
    expect((await start2Promise).ok).toBe(true)
    expect(first.child.kill).toHaveBeenCalledTimes(1)

    const complete1 = await complete1Promise
    expect(complete1.ok).toBe(false)
    expect(second.child.kill).not.toHaveBeenCalled()

    const complete2Promise = call<{ ok: boolean; message: string }>(handlers, "profileLoginAuxiliaryComplete", { profileID: "race-aux", code: "NEW-AUX" })
    await flush()
    expect(second.child.stdin.write).toHaveBeenCalledWith("NEW-AUX\n")
    second.emitExit(0)
    const complete2 = await complete2Promise
    expect(complete2.ok).toBe(true)
  })

  it("profileLoginPrimaryStart does not recreate a missing profile home", async () => {
    const workHome = "/tmp/ag-rpc-missing-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedExistsSync.mockReturnValueOnce(false) // profile home does not exist
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginPrimaryStart", { profileID: "work" })
    expect(result.ok).toBe(false)
    expect(result.message).toBe("profile home missing or unreadable for profile work")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("profileLoginAuxiliaryStart reports a missing profile home without creating it", async () => {
    const workHome = "/tmp/ag-rpc-aux-missing-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedEnsureAuxHome.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginAuxiliaryStart", { profileID: "work" })
    expect(result.ok).toBe(false)
    expect(result.message).toBe("profile home missing or unreadable for profile work")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedMkdirSync).not.toHaveBeenCalled()
    expect(mockedRunCommand).not.toHaveBeenCalled()
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it("profileLoginAuxiliaryComplete reports a missing profile home without creating it", async () => {
    const workHome = "/tmp/ag-rpc-aux-complete-missing-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedEnsureAuxHome.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginAuxiliaryComplete", { profileID: "work", code: "aux-code" })
    expect(result.ok).toBe(false)
    expect(result.message).toBe("profile home missing or unreadable for profile work")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedMkdirSync).not.toHaveBeenCalled()
    expect(mockedRunCommand).not.toHaveBeenCalled()
    expect(mockedSpawn).not.toHaveBeenCalled()
  })

  it("profileLoginStatus routes to auth.status", async () => {
    const services = makeServices()
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ signedIn: boolean; message: string }>(handlers, "profileLoginStatus", { profileID: "work" })
    expect(services.auth.status).toHaveBeenCalledWith("work")
    expect(result).toEqual({ signedIn: false, message: "not signed in" })
  })

  it("quotaGet passes force through and returns only bucket summaries", async () => {
    const services = makeServices()
    services.quota.get.mockResolvedValueOnce({ ok: true, profileID: "work", quota: { buckets: [{ label: "5-hour", remainingPercent: 60 }] }, fetchedAt: 1000 })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; profileID: string; buckets: Array<{ label: string; remainingPercent?: number }>; fetchedAt: number }>(handlers, "quotaGet", { profileID: "work", force: true })
    expect(services.quota.get).toHaveBeenCalledWith("work", { force: true })
    expect(result).toEqual({ ok: true, profileID: "work", buckets: [{ label: "5-hour", remainingPercent: 60 }], fetchedAt: 1000 })
  })

  it("settingsList routes to settings.list", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ settings: SettingView[]; diagnostics: ConfigDiagnostic[]; ignoredKeys: unknown[] }>(handlers, "settingsList", {})
    expect(services.settings.list).toHaveBeenCalled()
    expect(result.settings).toEqual([])
  })

  it("settingsSave confirmation-required passes through and writes nothing", async () => {
    const services = makeServices()
    services.settings.save.mockResolvedValueOnce({ ok: false, code: "confirmation-required", message: "confirm acp_auto_approve", keys: ["acp_auto_approve"] })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; code: string; message: string; keys?: string[] }>(handlers, "settingsSave", { updates: { acp_auto_approve: true }, confirmRisky: false })
    expect(services.settings.save).toHaveBeenCalledWith({ updates: { acp_auto_approve: true }, confirmRisky: false })
    expect(result).toEqual({ ok: false, code: "confirmation-required", message: "confirm acp_auto_approve", keys: ["acp_auto_approve"] })
  })

  it("settingsSave confirmed save routes through with no secret fields", async () => {
    const services = makeServices()
    services.settings.save.mockResolvedValueOnce({ ok: true, value: { path: "/x/antigravity.json", removedKeys: [], preservedUnknownKeys: ["foo"] }, config: DEFAULT_CONFIG })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; value?: { path: string; removedKeys: string[]; preservedUnknownKeys: string[] } }>(handlers, "settingsSave", { updates: { acp_idle_ms: 1 }, confirmRisky: true })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.value!.preservedUnknownKeys).toEqual(["foo"])
    expect((result as Record<string, unknown>).token).toBeUndefined()
  })

  it("migrate routes to settings.migrate", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean }>(handlers, "migrate", {})
    expect(services.settings.migrate).toHaveBeenCalled()
    expect(result.ok).toBe(true)
  })

  it("rpc outputs are json-strict with no explicitly-undefined keys", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "default", home: "/home/default", builtin: true, ownership: "builtin", currentDefault: true },
    ])
    services.doctor.mockResolvedValueOnce({
      agy: { path: "agy", version: "1.6.1", reachable: true },
      acp: { available: true, capabilities: ["tools", "mcp"] },
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: { integration: false, mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [] },
      migrationBackups: [],
      legacyArtifacts: [],
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    // The live RPC encoder rejects explicitly-undefined keys (Expected JSON
    // value): the status output carries activeProfile: undefined when the
    // session runs on the default profile, and login.message is undefined
    // while signed in.
    for (const [method, input] of [
      ["status", { sessionID: "ses_json_strict" }],
      ["profiles", {}],
      ["doctor", {}],
    ] as const) {
      const result = await call<unknown>(handlers, method, input)
      expectNoUndefined(result, method)
    }
  })

  it("doctor returns the report without secret fields", async () => {
    const services = makeServices()
    const report: DoctorReport = {
      agy: { path: "agy", reachable: false },
      acp: { available: false, capabilities: [] },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: { integration: false, mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [] },
      migrationBackups: [],
      legacyArtifacts: [],
      legacyAccountsStatus: undefined,
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    }
    services.doctor.mockResolvedValueOnce(report)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<DoctorReport>(handlers, "doctor", {})
    expect(services.doctor).toHaveBeenCalled()
    // The JSON-ready wrapper round-trips the report, dropping undefined-valued
    // keys; deep equality still holds against the source report.
    expect(result).toEqual(report)
    expect("token" in result).toBe(false)
  })
})

describe("session id schema guard (contract C-17)", () => {
  it("profileSelect rejects an empty session id and accepts a real one", () => {
    const schema = AntigravityDashboardRpc.methods.profileSelect.input
    expect(schema.safeParse({ sessionID: "", profileID: "work" }).success).toBe(false)
    expect(schema.safeParse({ sessionID: "sess-1", profileID: "work" }).success).toBe(true)
  })

  it("status rejects an empty session id, accepts a real one and absence", () => {
    const schema = AntigravityDashboardRpc.methods.status.input
    expect(schema.safeParse({ sessionID: "" }).success).toBe(false)
    expect(schema.safeParse({ sessionID: "sess-1" }).success).toBe(true)
    expect(schema.safeParse({}).success).toBe(true)
  })
})
