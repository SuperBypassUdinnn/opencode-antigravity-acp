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

import { registerDashboardRpc, AntigravityDashboardRpc } from "./dashboard-rpc.ts"
import type { ProfileInfo } from "./profiles/service.ts"
import type { BenchRecord } from "./profiles/health.ts"
import type { ProfileSelectResult } from "./profiles/router.ts"
import type { DoctorReport } from "./doctor.ts"
import type { SaveResult, MigrateResult, SettingView } from "./settings-service.ts"
import type { ConfigDiagnostic } from "./config/loader.ts"
import { DEFAULT_CONFIG } from "./config/registry.ts"

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}))

const mockedSpawn = vi.mocked(spawn) as unknown as Mock<(command: string, args?: string[], options?: SpawnOptions) => unknown>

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
    kill: () => void ee.emit("exit", exitCode),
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

describe("AntigravityDashboardRpc surface", () => {
  it("is a definition with the dashboard id and all fourteen methods", () => {
    expect(AntigravityDashboardRpc.id).toBe("antigravity.dashboard")
    const expected = [
      "status",
      "profiles",
      "profileCreate",
      "profileSelect",
      "profileSetDefault",
      "profileDelete",
      "profileRetryAfterReview",
      "profileLogin",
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

  it("profileLogin is already signed in without spawning agy", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; signedIn: boolean }>(handlers, "profileLogin", { profileID: "work" })
    expect(services.profiles.list).toHaveBeenCalled()
    expect(services.auth.status).toHaveBeenCalledWith("work")
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(result).toEqual({ ok: true, message: "profile work is already signed in", signedIn: true })
  })

  it("profileLogin spawns agy login --no-browser under the profile env, pastes the code and verifies status", async () => {
    const workHome = "/tmp/ag-rpc-work-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in" })
    const child = makeChild("https://accounts.example.com/device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; signedIn: boolean; message: string; url?: string }>(handlers, "profileLogin", { profileID: "work", code: "ABC123" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = mockedSpawn.mock.calls[0]!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(opts!.env!.HOME).toBe(workHome)
    expect(child.stdin.write as unknown as Mock).toHaveBeenCalledWith("ABC123\n")
    expect(child.stdin.end as unknown as Mock).toHaveBeenCalledTimes(1)
    expect(child.stdin.write as unknown as Mock).toHaveBeenCalledBefore(child.stdin.end as unknown as Mock)
    expect(services.auth.status).toHaveBeenLastCalledWith("work")
    expect(result).toEqual({ ok: true, signedIn: true, message: "signed in to profile work", url: "https://accounts.example.com/device" })
  })

  it("profileLogin without a code closes stdin (EOF) and exits via the child's exit", async () => {
    const workHome = "/tmp/ag-rpc-no-code-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in" })
    const child = makeChild("", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; signedIn: boolean; message: string }>(handlers, "profileLogin", { profileID: "work" })
    const [cmd, args, opts] = mockedSpawn.mock.calls.at(-1)!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(child.stdin.write).not.toHaveBeenCalled()
    expect(child.stdin.end).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ ok: true, signedIn: true, message: "signed in to profile work" })
  })

  it("profileLogin failure returns the manual command without raw identity", async () => {
    const workHome = "/tmp/ag-rpc-work-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "user", currentDefault: false }])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const child = makeChild("", "authorization failed", 1)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; manualCommand: string }>(handlers, "profileLogin", { profileID: "work" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected not ok")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect((result as Record<string, unknown>).token).toBeUndefined()
    expect((result as Record<string, unknown>).email).toBeUndefined()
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

  it("doctor returns the report without secret fields", async () => {
    const services = makeServices()
    const report: DoctorReport = {
      agy: { path: "agy", reachable: false },
      acp: { available: false, capabilities: [] },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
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
    expect(result).toBe(report)
    expect("token" in result).toBe(false)
  })
})
