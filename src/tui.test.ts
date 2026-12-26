// Purpose: TUI flow tests covering the six-area dashboard menu, profile and settings actions, quota/doctor/migrate flows, login stages, error boundaries, and contract C-14/C-17 behavior.
// Data & Logic Flow: vitest suites use a fake RPC client and injected host dialogs/toasts to assert panel actions dispatch the right RPC calls and surface alerts instead of throwing.
// Key Components: AntigravityTuiPlugin, showDashboard, showDoctor, showLogin, showMigrate, showProfiles, showQuota, showSettings, showStatus, rpcClient, uiHost, makeContext

/**
 * TUI flow tests (Task 14, Step 2).
 *
 * Fake RPC client and injected host dialogs/toasts. Covers the behaviour
 * contract: six-area menu, status with bench and appeal URL, profile
 * create/select/set-default/login/retry/delete including the replay-required
 * refusal (selection unchanged), the second delete confirmation for
 * plugin-owned homes, delete blocked on live runtime/turn, risky settings
 * save with confirmation, cancel writes nothing, restart-pending display,
 * quota force:false open / force:true refresh and the advisory switch that
 * never selects automatically, doctor diagnostics, migrate confirmation and
 * report, the login flow: URL, pasted code, status poll, manual command
 * fallback without printing raw identity, the session-id resolution from the
 * router route (contract C-17), and the login RPC error boundaries (C-14).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import type { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { DashboardContext } from "./tui/panels"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer } from "@opencode/plugin/tui/context"
import { AntigravityTuiPlugin } from "./tui"
import {
  showDashboard,
  showDoctor,
  showLogin,
  showMigrate,
  showProfiles,
  showQuota,
  showSettings,
  showStatus,
} from "./tui/panels"

const now = 1_700_000_000_000

type RenderedNode = { type?: string; props?: { children?: unknown } }

/** Flattens text children from the mocked OpenTUI JSX element tree. */
function renderedText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join("")
  if (node !== null && typeof node === "object") {
    const props = (node as RenderedNode).props
    return renderedText(props?.children)
  }
  return ""
}

function fullDoctorReport(): unknown {
  return {
    agy: { path: "agy", reachable: false, error: "agy binary not found" },
    acp: { available: false, capabilities: [], error: "no ACP capability detected" },
    activeProfile: undefined,
    benches: [],
    config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
    migrationBackups: [],
    legacyArtifacts: [],
    compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
    toolParts: { mode: "narration", narration: "summary" },
    staleSessionMappings: [],
    renameWarnings: [],
    incidents: [],
  }
}

function profile(id: string, overrides: { home?: string; builtin?: boolean; ownership?: "builtin" | "plugin" | "user"; currentDefault?: boolean } = {}): unknown {
  return {
    id,
    home: overrides.home ?? (id === "default" ? "/real/home" : `/tmp/${id}-home`),
    builtin: overrides.builtin ?? id === "default",
    ownership: overrides.ownership ?? (id === "default" ? "builtin" : "plugin"),
    currentDefault: overrides.currentDefault ?? id === "default",
  }
}

function rpcClient(overrides: Partial<RpcClient<typeof AntigravityDashboardRpc>> = {}): RpcClient<typeof AntigravityDashboardRpc> {
  const base = {
    status: vi.fn(),
    profiles: vi.fn(),
    profileCreate: vi.fn(),
    profileSelect: vi.fn(),
    profileSetDefault: vi.fn(),
    profileDelete: vi.fn(),
    profileRetryAfterReview: vi.fn(),
    profileLoginPrimaryStart: vi.fn(),
    profileLoginPrimaryComplete: vi.fn(),
    profileLoginAuxiliaryStart: vi.fn(),
    profileLoginAuxiliaryComplete: vi.fn(),
    profileLoginStatus: vi.fn(),
    quotaGet: vi.fn(),
    settingsList: vi.fn(),
    settingsSave: vi.fn(),
    migrate: vi.fn(),
    doctor: vi.fn(),
  }
  return { ...base, ...overrides } as unknown as RpcClient<typeof AntigravityDashboardRpc>
}

interface MockUi {
  dialog: {
    show: Mock
    set: Mock
    clear: Mock
    select: Mock
    alert: Mock
    confirm: Mock
    prompt: Mock
  }
  toast: { show: Mock }
  router: { current: Mock<() => { type: "home" } | { type: "session"; sessionID: string }> }
}

function uiHost(): MockUi {
  return {
    dialog: {
      show: vi.fn((_render: () => unknown, onClose?: () => void) => { onClose?.() }),
      set: vi.fn(),
      clear: vi.fn(),
      select: vi.fn(),
      alert: vi.fn(),
      confirm: vi.fn(),
      prompt: vi.fn(),
    },
    toast: { show: vi.fn() },
    router: { current: vi.fn((): { type: "home" } | { type: "session"; sessionID: string } => ({ type: "home" })) },
  }
}

/** Returns the options object of the n-th mock call (first call by default). */
function optionsOf<T = Record<string, unknown>>(mock: Mock, index = 0): T {
  const call = mock.mock.calls.at(index)
  return (call?.[0] ?? {}) as T
}

/** Returns the options object of the first mock call matching the predicate. */
function findCall<T = Record<string, unknown>>(mock: Mock, predicate: (options: T) => boolean): T | undefined {
  return mock.mock.calls
    .map((call) => call?.[0])
    .filter((options): options is T => options !== undefined)
    .find(predicate)
}

function makeContext(overrides: {
  rpc?: Partial<RpcClient<typeof AntigravityDashboardRpc>>
  currentSessionID?: string
  now?: () => number
} = {}): { ctx: DashboardContext; ui: MockUi; rpc: RpcClient<typeof AntigravityDashboardRpc> } {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost()
  const context = {
    rpc,
    ui: ui as unknown as DashboardContext["ui"],
    location: { directory: "/tmp/antigravity-test" },
    currentSessionID: overrides.currentSessionID ?? "sess-1",
    now: overrides.now,
  } as unknown as DashboardContext
  return { ctx: context, ui, rpc }
}

function host(overrides: { rpc?: Partial<RpcClient<typeof AntigravityDashboardRpc>>; route?: { type: "home" } | { type: "session"; sessionID: string } } = {}) {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost()
  if (overrides.route !== undefined) ui.router.current.mockReturnValue(overrides.route)
  let layer: KeymapLayer | undefined
  const ctx = {
    client: { rpc: () => rpc } as unknown as Plugin.Context["client"],
    location: { directory: "/tmp/menu-test" },
    ui: ui as unknown as Plugin.Context["ui"],
    keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
  } as unknown as Plugin.Context
  void AntigravityTuiPlugin.setup(ctx)
  const command = layer?.commands?.[0]
  if (!command) throw new Error("Command was not registered")
  return { command, rpc, ui }
}

describe("Antigravity TUI dashboard", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("registers the AntigravityTuiPlugin with id opencode-antigravity-acp", () => {
    expect(AntigravityTuiPlugin.id).toBe("opencode-antigravity-acp")
  })

  it("registers /antigravity with alias /ag", async () => {
    let layer: KeymapLayer | undefined
    const ctx = {
      client: { rpc: () => ({}) } as unknown as Plugin.Context["client"],
      location: { directory: "/tmp/menu-test" },
      ui: {} as unknown as Plugin.Context["ui"],
      keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
    } as unknown as Plugin.Context
    await AntigravityTuiPlugin.setup(ctx)
    const command = layer?.commands?.[0]
    if (!command) throw new Error("Command was not registered")
    expect(command.id).toBe("antigravity.dashboard")
    expect(command.slash).toEqual({ name: "antigravity", aliases: ["ag"] })
  })

  it("opens the six-area menu in exact order plus a trailing Close item and dispatches to Doctor", async () => {
    const { command, rpc, ui } = host({
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("doctor").mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    await command.run!()

    expect(ui.dialog.select).toHaveBeenCalledTimes(3)
    const selectCall = optionsOf<{ title: string; options: { title: string; value: string }[] }>(ui.dialog.select)
    expect(selectCall.title).toContain("Antigravity")
    expect(selectCall.options.map((option) => option.title)).toEqual([
      "Status", "Profiles", "Quota", "Settings", "Doctor", "Migrate", "Close",
    ])
    expect(selectCall.options.map((option) => option.value)).toEqual([
      "status", "profiles", "quota", "settings", "doctor", "migrate", "__close__",
    ])
    expect(rpc.status).toHaveBeenCalledTimes(2)
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("exits when the main menu is cancelled (Esc) without dispatching an area", async () => {
    const { command, rpc, ui } = host({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)
    await command.run!()
    expect(rpc.status).toHaveBeenCalledTimes(1)
    expect(rpc.doctor).not.toHaveBeenCalled()
  })

  it("showDashboard lists the six areas plus Close and dispatches to the chosen area", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("doctor")

    await showDashboard(ctx)

    const selectCall = optionsOf<{ title: string; options: { title: string; value: string }[] }>(ui.dialog.select)
    expect(selectCall.options.map((option) => option.title)).toEqual([
      "Status", "Profiles", "Quota", "Settings", "Doctor", "Migrate", "Close",
    ])
    expect(selectCall.options.map((option) => option.value)).toEqual([
      "status", "profiles", "quota", "settings", "doctor", "migrate", "__close__",
    ])
    expect(ctx.rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("loops back to the menu after an area completes and exits on Close", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } })
          .mockResolvedValueOnce({
            activeProfile: profile("work", { ownership: "plugin" }),
            defaultProfile: profile("default"),
            login: { signedIn: false, message: "not signed in" },
          }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("doctor").mockResolvedValueOnce(undefined).mockResolvedValueOnce("__close__")

    await showDashboard(ctx)

    expect(rpc.status).toHaveBeenCalledTimes(2)
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
    expect(ui.dialog.select).toHaveBeenCalledTimes(3)
    const firstMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 0)
    const secondMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 2)
    const firstStatus = firstMenu.options.find((option) => option.value === "status")?.description
    const secondStatus = secondMenu.options.find((option) => option.value === "status")?.description
    expect(firstStatus).toContain("session: default")
    expect(firstStatus).toContain("login: signed in")
    expect(secondStatus).toContain("session: work")
    expect(secondStatus).toContain("login: not signed in")
  })

  it("shows live state in the Status option description", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          activeProfile: profile("work", { ownership: "plugin" }),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "signed in" },
          bench: { kind: "verification_required", message: "waiting for identity verification" },
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("__close__")

    await showDashboard(ctx)

    const selectCall = optionsOf<{ title: string; options: { title: string; value: string; description: string }[] }>(ui.dialog.select)
    const statusOption = selectCall.options.find((option) => option.value === "status")
    expect(statusOption).toBeDefined()
    expect(statusOption!.description).toContain("work")
    expect(statusOption!.description).toContain("default")
    expect(statusOption!.description).toContain("signed in")
    expect(statusOption!.description).toContain("verification_required")
  })

  it("falls back to the default profile in the description when no session profile is bound", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("__close__")

    await showDashboard(ctx)

    const selectCall = optionsOf<{ title: string; options: { title: string; value: string; description: string }[] }>(ui.dialog.select)
    const statusOption = selectCall.options.find((option) => option.value === "status")
    expect(statusOption).toBeDefined()
    expect(statusOption!.description).toContain("default")
    expect(statusOption!.description).toContain("not signed in")
    expect(statusOption!.description).not.toContain("bench")
  })

  it("alerts Fetch dashboard state failed and keeps the menu alive when status fails", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { status: vi.fn().mockRejectedValueOnce(new Error("rpc down")) },
    })
    ui.dialog.select.mockResolvedValueOnce("__close__")

    await showDashboard(ctx)

    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Fetch dashboard state failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("rpc down")
    // The rendered Status description is explicitly unavailable, not a misleading
    // "not signed in" value.
    const selectCall = optionsOf<{ title: string; options: { title: string; value: string; description: string }[] }>(ui.dialog.select)
    const statusOption = selectCall.options.find((option) => option.value === "status")
    expect(statusOption).toBeDefined()
    expect(statusOption!.description).toBe("state unavailable")
    // The menu stayed open: a select was still offered after the alert.
    expect(ui.dialog.select).toHaveBeenCalledTimes(1)
    // No area was dispatched.
    expect(rpc.doctor).not.toHaveBeenCalled()
  })

  it("returns to the menu and re-renders after an area is cancelled (Esc inside an area)", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } })
          .mockResolvedValueOnce({
            activeProfile: profile("work", { ownership: "plugin" }),
            defaultProfile: profile("default"),
            login: { signedIn: false, message: "not signed in" },
          }),
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
      },
    })
    // Enter Settings, cancel (Esc) inside the area, then Close to exit the menu.
    ui.dialog.select
      .mockResolvedValueOnce("settings")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("__close__")

    await showDashboard(ctx)

    // Live state is refetched before each render: once initially, once after the area returns.
    expect(rpc.status).toHaveBeenCalledTimes(2)
    // The menu re-rendered after the area was cancelled: three selects total.
    expect(ui.dialog.select).toHaveBeenCalledTimes(3)
    const firstMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 0)
    const secondMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 2)
    const firstStatus = firstMenu.options.find((option) => option.value === "status")?.description
    const secondStatus = secondMenu.options.find((option) => option.value === "status")?.description
    expect(firstStatus).toContain("session: default")
    expect(firstStatus).toContain("login: signed in")
    expect(secondStatus).toContain("session: work")
    expect(secondStatus).toContain("login: not signed in")
    // No settings were saved and no area completed.
    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("exits on Close without dispatching an area", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce("__close__")

    await showDashboard(ctx)

    expect(ui.dialog.select).toHaveBeenCalledTimes(1)
    expect(rpc.doctor).not.toHaveBeenCalled()
  })
})

describe("session resolution from the router route (contract C-17)", () => {
  it("passes the router session id into panel RPCs on a session route", async () => {
    const { command, rpc, ui } = host({
      route: { type: "session", sessionID: "sess-9" },
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce("status")
    await command.run!()
    const call = (rpc.status as Mock).mock.calls[0]?.[0] as { sessionID?: string } | undefined
    expect(call?.sessionID).toBe("sess-9")
  })

  it("passes an undefined session id outside a session route", async () => {
    const { command, rpc, ui } = host({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce("status")
    await command.run!()
    const call = (rpc.status as Mock).mock.calls[0]?.[0] as { sessionID?: string } | undefined
    expect(call?.sessionID).toBeUndefined()
  })
})

describe("panel top-level RPC failures surface alertFailure instead of throwing", () => {
  it("status", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { status: vi.fn().mockRejectedValueOnce(new Error("status down")) },
    })
    await showStatus(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Status failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("status down")
  })

  it("profiles", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profiles: vi.fn().mockRejectedValueOnce(new Error("profiles down")) },
    })
    await showProfiles(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Profiles failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("profiles down")
  })

  it("quotaGet", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ activeProfile: undefined, defaultProfile: profile("default") }),
        quotaGet: vi.fn().mockRejectedValueOnce(new Error("quota down")),
      },
    })
    await showQuota(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Quota failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("quota down")
  })

  it("settingsList", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { settingsList: vi.fn().mockRejectedValueOnce(new Error("settings down")) },
    })
    await showSettings(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Settings failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("settings down")
  })

  it("doctor", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { doctor: vi.fn().mockRejectedValueOnce(new Error("doctor down")) },
    })
    await showDoctor(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Doctor failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("doctor down")
  })

  it("migrate", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { migrate: vi.fn().mockRejectedValueOnce(new Error("migrate down")) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)
    await showMigrate(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Migrate failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("migrate down")
  })
})

describe("showStatus", () => {
  it("shows session profile, global default, login, and bench state with appeal URL", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          activeProfile: profile("work", { ownership: "plugin" }),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "signed in" },
          bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
        }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showStatus(ctx)

    expect(rpc.status).toHaveBeenCalledWith({ sessionID: "sess-1" })
    const message = optionsOf<{ message: string }>(ui.dialog.alert).message
    expect(message).toContain("work")
    expect(message).toContain("/tmp/work-home")
    expect(message).toContain("plugin")
    expect(message).toContain("default")
    expect(message).toContain("/real/home")
    expect(message).toContain("builtin")
    expect(message).toContain("signed in")
    expect(message).toContain("verification_required")
    expect(message).toContain("waiting for identity verification")
    expect(message).toContain("https://example.com/appeal")
    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("clears the bench only via the explicit retry action", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          activeProfile: profile("work"),
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
          bench: { kind: "tos_disabled", message: "TOS disabled", appealUrl: "https://example.com/tos" },
        }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showStatus(ctx)

    expect(rpc.profileRetryAfterReview).not.toHaveBeenCalled()
  })

  it("shows runtime state and no bench action for the default profile", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
      },
    })

    await showStatus(ctx)

    const message = optionsOf<{ message: string }>(ui.dialog.alert).message
    expect(message).toContain("Runtime")
    expect(message).toContain("ACP")
    expect(message).not.toContain("Bench")
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
  })
})

describe("showProfiles", () => {
  it("lists profiles and selects one for the current session", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "default" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select")

    await showProfiles(ctx)

    expect(rpc.profiles).toHaveBeenCalledWith({})
    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("work") ?? false) && opts?.variant === "success"
    })
    expect(toast).toBe(true)
  })

  it("displays a replay-required refusal and leaves the selection unchanged", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: false,
          code: "replay-required",
          message: 'session "sess-1" has stored history on profile "default"; switching profiles requires context replay, which is not supported',
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select")

    await showProfiles(ctx)

    expect(rpc.profileSelect).toHaveBeenCalledTimes(1)
    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    const alert = findCall(ui.dialog.alert, (options) => (options as { message?: string }).message?.includes("replay-required") ?? false)
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("context replay")
  })

  it("creates a new profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default")] }),
        profileCreate: vi.fn().mockResolvedValueOnce({ profile: profile("new-profile") }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("__create__")
    ui.dialog.prompt.mockResolvedValueOnce("new-profile")

    await showProfiles(ctx)

    expect(rpc.profileCreate).toHaveBeenCalledWith({ id: "new-profile" })
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("new-profile") ?? false) && opts?.variant === "success"
    })
    expect(toast).toBe(true)
  })

  it("refuses session selection when no session is bound instead of sending an empty id", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn(),
      },
    })
    ctx.currentSessionID = undefined
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select")

    await showProfiles(ctx)

    expect(rpc.profileSelect).not.toHaveBeenCalled()
    const refused = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Profile selection refused")
    expect(refused).toBeDefined()
    expect((refused as { message: string }).message).toContain("No active session")
  })

  it("sets the global default profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSetDefault: vi.fn().mockResolvedValue(undefined),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("set-default")

    await showProfiles(ctx)

    expect(rpc.profileSetDefault).toHaveBeenCalledWith({ profileID: "work" })
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("retries a benched profile after review", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("retry")

    await showProfiles(ctx)

    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("deleting a plugin-owned home asks a second confirmation before profileDelete({ deleteHome: true })", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work", { ownership: "plugin" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: ["sess-1"], homeStatus: "removed" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledTimes(1)
    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: true })
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(2)
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("deleting a plugin-owned home without the second confirmation keeps the home", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work", { ownership: "plugin" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "retained" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
  })

  it("deleting a user-owned profile does not ask about the home", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work", { ownership: "user" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
  })

  it("delete blocked on live runtime/turn shows the refusal verbatim and does not delete", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileDelete: vi.fn().mockRejectedValueOnce(new Error(`profile "work" has a live runtime or turn; deletion is blocked`)),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: true })
    const failed = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Delete failed")
    expect(failed).toBeDefined()
    expect((failed as { message: string }).message).toContain("has a live runtime or turn; deletion is blocked")
  })
})

describe("showSettings", () => {
  it("saves a normal setting without confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms")
    ui.dialog.prompt.mockResolvedValueOnce("120000")

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_idle_ms: 120000 }, confirmRisky: false })
    const toast = optionsOf<{ message: string; variant?: string }>(ui.toast.show)
    expect(toast.message).toContain("Saved")
    expect(toast.variant).toBe("success")
  })

  it("cancel writes nothing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms")
    ui.dialog.prompt.mockResolvedValueOnce(undefined)

    await showSettings(ctx)

    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("risky save shows the security consequence and writes only after confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_auto_approve", effective: false, defaultValue: false, provenance: "user", validation: "valid", channel: "managed-settings", applies: "spawn", editable: true, risk: "risky", restartPending: false, description: "Auto approve", reason: "Automatic tool approval removes per-turn consent" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_auto_approve")
    ui.dialog.prompt.mockResolvedValueOnce("true")
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showSettings(ctx)

    const confirmCall = optionsOf<{ message: string }>(ui.dialog.confirm)
    expect(confirmCall.message).toContain("automatically approves every tool call")
    expect(confirmCall.message).toContain("per-turn consent")
    expect(rpc.settingsSave).not.toHaveBeenCalled()
    expect(optionsOf<{ title: string; variant?: string }>(ui.toast.show).variant).toBe("info")
  })

  it("risky save writes after confirmation and marks restart pending for spawn-time keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_auto_approve", effective: false, defaultValue: false, provenance: "user", validation: "valid", channel: "managed-settings", applies: "spawn", editable: true, risk: "risky", restartPending: false, description: "Auto approve", reason: "Automatic tool approval removes per-turn consent" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_auto_approve")
    ui.dialog.prompt.mockResolvedValueOnce("true")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_auto_approve: true }, confirmRisky: true })
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Spawn-time setting pending")
    expect(alert).toBeDefined()
    expect((alert as { title: string; message: string }).title).toBe("Spawn-time setting pending")
    expect((alert as { message: string }).message).toContain("stays pending")
    expect((alert as { message: string }).message).not.toContain("Restart the profile runtime to apply")
  })
})

describe("showQuota", () => {
  it("opens with force: false and refreshes with force: true", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
        quotaGet: vi.fn().mockResolvedValue({ ok: true, profileID: "default", buckets: [{ label: "6-hour", remainingPercent: 60, window: "6-hour" }], fetchedAt: now }),
      },
      now: () => now,
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showQuota(ctx)

    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { profileID: "default", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { profileID: "default", force: true })
    const firstMessage = optionsOf<{ message: string }>(ui.dialog.alert).message
    expect(firstMessage).toContain("fresh")
    expect(firstMessage).toContain("6-hour")
    expect(optionsOf<{ variant?: string }>(ui.toast.show, 0).variant).toBe("info")
    expect(optionsOf<{ variant?: string }>(ui.toast.show, 1).variant).toBe("info")
  })

  it("quota failure offers a profile select and re-queries the chosen profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: false, profileID: "default", buckets: [], fetchedAt: now, error: "not signed in" })
          .mockResolvedValueOnce({ ok: true, profileID: "work", buckets: [{ label: "6-hour", remainingPercent: 60, window: "6-hour" }], fetchedAt: now }),
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default"), profile("work")] }),
      },
      now: () => now,
    })
    ui.dialog.select.mockResolvedValueOnce("work")

    await showQuota(ctx)

    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { profileID: "default", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { profileID: "work", force: false })
    expect(rpc.profileSelect).not.toHaveBeenCalled()
    const switchSelect = findCall(ui.dialog.select, (o) => (o as { title?: string }).title === "Switch profile")
    expect(switchSelect).toBeDefined()
    expect((switchSelect as { options: { title: string }[] }).options.map((o) => o.title)).toEqual(["work"])
    const quotaAlert = findCall(ui.dialog.alert, (o) => (o as { message?: string }).message?.includes("work") ?? false)
    expect(quotaAlert).toBeDefined()
    expect((quotaAlert as { message: string }).message).toContain("work")
  })

  it("quota failure cancelled returns to the menu without selecting or re-querying", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
        quotaGet: vi.fn().mockResolvedValueOnce({ ok: false, profileID: "default", buckets: [], fetchedAt: now, error: "not signed in" }),
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default"), profile("work")] }),
        profileSelect: vi.fn(),
      },
      now: () => now,
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showQuota(ctx)

    expect(rpc.quotaGet).toHaveBeenCalledTimes(1)
    expect(rpc.profileSelect).not.toHaveBeenCalled()
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
  })
})

describe("showDoctor", () => {
  it("renders diagnostics through dialog.show with staleness, appeal URLs, and copy-only commands, without secrets", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce({
          agy: { path: "agy", reachable: false, error: "agy binary not found" },
          acp: { available: false, capabilities: [], error: "no ACP capability detected" },
          activeProfile: undefined,
          benches: [{ profileID: "work", record: { kind: "license_required", message: "license rejected", appealUrl: "https://example.com/appeal" } }],
          config: {
            usable: true,
            diagnostics: [{ code: "legacy-key", key: "google_search", source: "user", path: "/tmp/cfg/antigravity.json", message: "obsolete native key" }],
            ignoredKeys: [],
            provenance: {},
          },
          migrationBackups: [],
          legacyArtifacts: [],
          compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
          toolParts: { mode: "narration", narration: "summary" },
          staleSessionMappings: [],
          renameWarnings: [],
          incidents: [],
        }),
      },
      now: () => now,
    })

    await showDoctor(ctx)

    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(ui.dialog.show).toHaveBeenCalledTimes(1)
    const render = ui.dialog.show.mock.calls[0]?.[0] as () => unknown
    const node = render()
    // Regression: dialog.show must receive a host JSX element, not a bare string.
    expect(typeof node).toBe("object")
    expect((node as RenderedNode).type).toBe("box")
    const message = renderedText(node)
    expect(message).toContain("Antigravity doctor")
    expect(message).toContain(new Date(now).toISOString())
    expect(message).toContain("static until refreshed")
    expect(message).toContain("not reachable")
    expect(message).toContain("license rejected")
    expect(message).toContain("https://example.com/appeal")
    expect(message).toContain("obsolete native key")
    expect(message).toContain("copy-only")
    expect(message).not.toContain("sk-antigravity-secret-12345")
    expect(message).not.toContain("not signed in")
    expect(message).not.toContain("Use Settings or Migrate from the dashboard menu")
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("restyles dialog.show wide and centered when closed asynchronously", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
      now: () => now,
    })
    let closeDialog: (() => void) | undefined
    ui.dialog.show.mockImplementationOnce((_render: () => unknown, onClose?: () => void) => {
      closeDialog = onClose
    })
    ui.dialog.select.mockResolvedValueOnce("close")

    const pending = showDoctor(ctx)
    await Promise.resolve()
    await Promise.resolve()
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "xlarge", centered: true })
    expect(closeDialog).toBeDefined()
    closeDialog!()
    await pending
  })

  it("does not restyle dialog.show when closed synchronously", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
      now: () => now,
    })
    ui.dialog.select.mockResolvedValueOnce("close")

    await showDoctor(ctx)

    expect(ui.dialog.show).toHaveBeenCalledTimes(1)
    expect(ui.dialog.set).not.toHaveBeenCalled()
  })

  it("shows an info progress toast before calling rpc.doctor", async () => {
    const events: string[] = []
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockImplementationOnce(async () => {
          events.push("rpc.doctor")
          return fullDoctorReport()
        }),
      },
      now: () => now,
    })
    ui.toast.show.mockImplementationOnce((opts: { variant?: string }) => {
      events.push(`toast:${opts.variant}`)
    })
    ui.dialog.select.mockResolvedValueOnce("close")

    await showDoctor(ctx)

    expect(events[0]).toBe("toast:info")
    expect(events[1]).toBe("rpc.doctor")
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("refreshes diagnostics via the footer Refresh action and loops until closed", async () => {
    let tick = now
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn()
          .mockResolvedValueOnce(fullDoctorReport())
          .mockResolvedValueOnce({
            ...(fullDoctorReport() as Record<string, unknown>),
            agy: { path: "agy", reachable: true, version: "1.6.0" },
          }),
      },
      now: () => tick,
    })
    ui.dialog.select
      .mockImplementationOnce(async (opts: { actions?: Array<{ title: string; bind: string; selection?: string; onTrigger: () => void }> }) => {
        const refreshAction = opts.actions?.find((action) => action.title === "Refresh")
        expect(refreshAction).toBeDefined()
        expect(refreshAction?.selection).toBe("none")
        expect(refreshAction?.bind).toBe("ctrl+r")
        tick = now + 5_000
        refreshAction!.onTrigger()
        return undefined
      })
      .mockResolvedValueOnce("close")

    await showDoctor(ctx)

    expect(rpc.doctor).toHaveBeenCalledTimes(2)
    expect(ui.dialog.show).toHaveBeenCalledTimes(2)
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    const firstRender = renderedText((ui.dialog.show.mock.calls[0]?.[0] as () => unknown)())
    const secondRender = renderedText((ui.dialog.show.mock.calls[1]?.[0] as () => unknown)())
    expect(firstRender).toContain("not reachable")
    expect(firstRender).toContain(new Date(now).toISOString())
    expect(secondRender).toContain("reachable")
    expect(secondRender).toContain(new Date(now + 5_000).toISOString())
    expect(ui.toast.show).toHaveBeenCalledTimes(2)
    expect(ui.toast.show.mock.calls[1]?.[0]).toMatchObject({ variant: "info" })
  })

  it("doctor offers a direct follow-up select and dispatches Settings", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
        settingsList: vi.fn().mockResolvedValueOnce({ settings: [], diagnostics: [], ignoredKeys: [] }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("settings")

    await showDoctor(ctx)

    expect(ui.dialog.select).toHaveBeenCalledTimes(1)
    const selectCall = optionsOf<{ title: string; options: { title: string; value: string }[] }>(ui.dialog.select)
    expect(selectCall.title).toBe("Doctor")
    expect(selectCall.options.map((o) => o.title)).toEqual(["Open Settings", "Open Migrate", "Close"])
    expect(rpc.settingsList).toHaveBeenCalledTimes(1)
  })

  it("doctor dispatches Migrate when chosen", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
        migrate: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] } }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)
    ui.dialog.select.mockResolvedValueOnce("migrate")

    await showDoctor(ctx)

    expect(rpc.migrate).toHaveBeenCalledTimes(1)
  })

  it("doctor cancel (Esc) returns without dispatching Settings or Migrate", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
        settingsList: vi.fn(),
        migrate: vi.fn(),
      },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showDoctor(ctx)

    expect(rpc.settingsList).not.toHaveBeenCalled()
    expect(rpc.migrate).not.toHaveBeenCalled()
  })

  it("doctor Close returns without dispatching Settings or Migrate", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
        settingsList: vi.fn(),
        migrate: vi.fn(),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("close")

    await showDoctor(ctx)

    expect(rpc.settingsList).not.toHaveBeenCalled()
    expect(rpc.migrate).not.toHaveBeenCalled()
    expect(optionsOf<{ title: string; variant?: string }>(ui.toast.show).variant).toBe("info")
  })
})

describe("showMigrate", () => {
  it("migrates after confirmation and reports backup, removed keys, and preserved unknown keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        migrate: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: {
            path: "/tmp/cfg/antigravity.json",
            backup: { path: "/tmp/legacy-backups/antigravity.json.bak", sha256: "abc123", size: 456 },
            removedKeys: ["google_search", "auto_update"],
            preservedUnknownKeys: ["my_custom_key"],
          },
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showMigrate(ctx)

    expect(rpc.migrate).toHaveBeenCalledTimes(1)
    const message = optionsOf<{ message: string }>(ui.dialog.alert).message
    expect(message).toContain("/tmp/cfg/antigravity.json")
    expect(message).toContain("/tmp/legacy-backups/antigravity.json.bak")
    expect(message).toContain("google_search")
    expect(message).toContain("my_custom_key")
  })

  it("cancel writes nothing", async () => {
    const { ctx, ui, rpc } = makeContext({ rpc: { migrate: vi.fn() } })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showMigrate(ctx)

    expect(rpc.migrate).not.toHaveBeenCalled()
    expect(optionsOf<{ title: string; variant?: string }>(ui.toast.show).variant).toBe("info")
  })
})

describe("showLogin", () => {
  it("shows progress, renders the extracted URL, accepts the pasted code, and polls status", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "sign-in required",
          url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginPrimaryComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "signed in to profile work" }),
        profileLoginAuxiliaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("the-pasted-code")

    await showLogin(ctx, "work")

    expect(ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("sign-in") ?? false)).toBe(true)
    const urlAlert = optionsOf<{ message: string }>(ui.dialog.alert)
    expect(urlAlert.message).toContain("https://accounts.google.com/o/oauth2/auth?challenge=abc")
    expect(ui.dialog.prompt).toHaveBeenCalled()
    expect(rpc.profileLoginPrimaryComplete).toHaveBeenCalledWith({ profileID: "work", code: "the-pasted-code" })
    const signedIn = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("Signed in") ?? false) && opts?.variant === "success"
    })
    expect(signedIn).toBe(true)
  })

  it("failure renders the manual command fallback and rechecks status without printing raw identity", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "sign-in required",
          url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginPrimaryComplete: vi.fn().mockResolvedValueOnce({ ok: false, message: "code rejected", manualCommand: 'HOME="/tmp/work-home" agy login --no-browser' }),
        profileLoginStatus: vi.fn().mockResolvedValueOnce({ signedIn: false, message: "not signed in" }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("bad-code")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showLogin(ctx, "work")

    const manualAlert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title?.includes("failed") ?? false)
    expect(manualAlert).toBeDefined()
    expect((manualAlert as { message: string }).message).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(rpc.profileLoginStatus).toHaveBeenCalledWith({ profileID: "work" })
    const rendered = JSON.stringify({ alert: ui.dialog.alert.mock.calls, toast: ui.toast.show.mock.calls })
    expect(rendered).not.toContain("raw identity")
    expect(rendered).not.toMatch(/@/)
  })

  it("a rejected sign-in start surfaces an operation-named alert instead of throwing (contract C-14)", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profileLoginPrimaryStart: vi.fn().mockRejectedValueOnce(new Error("agy spawn failed")) },
    })

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Primary sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("agy spawn failed")
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
  })

  it("a rejected code exchange alerts and offers the status recheck instead of throwing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "sign-in required", url: "https://accounts.google.com/o/oauth2/auth?challenge=abc" }),
        profileLoginPrimaryComplete: vi.fn().mockRejectedValueOnce(new Error("rpc channel closed")),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("the-pasted-code")
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Primary sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("rpc channel closed")
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginStatus).not.toHaveBeenCalled()
  })

  it("a rejected status poll surfaces a login-status alert instead of throwing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "sign-in required", url: "https://accounts.google.com/o/oauth2/auth?challenge=abc" }),
        profileLoginPrimaryComplete: vi.fn().mockResolvedValueOnce({ ok: false, message: "code rejected" }),
        profileLoginStatus: vi.fn().mockRejectedValueOnce(new Error("status probe down")),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("bad-code")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Login status failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("status probe down")
  })

  it("uses a separate auxiliary authorization code", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "sign-in required", url: "https://accounts.google.com/primary?code=abc" }),
        profileLoginPrimaryComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "primary signed in" }),
        profileLoginAuxiliaryStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "aux sign-in required", url: "https://accounts.google.com/aux?code=xyz" }),
        profileLoginAuxiliaryComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "aux signed in" }),
      },
    })
    ui.dialog.prompt
      .mockResolvedValueOnce("primary-code-123")
      .mockResolvedValueOnce("aux-code-456")

    await showLogin(ctx, "work")

    expect(ui.dialog.prompt).toHaveBeenCalledTimes(2)
    expect(rpc.profileLoginPrimaryComplete).toHaveBeenCalledWith({ profileID: "work", code: "primary-code-123" })
    expect(rpc.profileLoginAuxiliaryComplete).toHaveBeenCalledWith({ profileID: "work", code: "aux-code-456" })
    const primaryCode = (rpc.profileLoginPrimaryComplete as Mock).mock.calls[0]![0]!.code as string
    const auxCode = (rpc.profileLoginAuxiliaryComplete as Mock).mock.calls[0]![0]!.code as string
    expect(auxCode).not.toBe(primaryCode)
  })

  it("emits info progress toasts before primary and auxiliary login starts and success on completion (C-11/C-13)", async () => {
    const events: string[] = []
    const { ctx, ui } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockImplementationOnce(async () => {
          events.push("primary-start")
          return { ok: true, message: "sign-in required", url: "https://accounts.google.com/primary?code=abc" }
        }),
        profileLoginPrimaryComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "primary signed in" }),
        profileLoginAuxiliaryStart: vi.fn().mockImplementationOnce(async () => {
          events.push("aux-start")
          return { ok: true, message: "aux sign-in required", url: "https://accounts.google.com/aux?code=xyz" }
        }),
        profileLoginAuxiliaryComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "aux signed in" }),
      },
    })
    ui.toast.show.mockImplementation((opts: { variant?: string; message?: string }) => {
      events.push(`toast:${opts.variant}:${opts.message}`)
    })
    ui.dialog.prompt
      .mockResolvedValueOnce("primary-code-123")
      .mockResolvedValueOnce("aux-code-456")

    await showLogin(ctx, "work")

    const primaryStartIdx = events.indexOf("primary-start")
    const auxStartIdx = events.indexOf("aux-start")
    expect(primaryStartIdx).toBeGreaterThan(0)
    expect(events[primaryStartIdx - 1]).toContain("toast:info:")
    expect(auxStartIdx).toBeGreaterThan(primaryStartIdx)
    expect(events[auxStartIdx - 1]).toContain("toast:info:")
    expect(events.at(-1)).toContain("toast:success:")
  })

  it("renders a manual-command alert when a stage returns no URL", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({
          ok: false,
          message: "primary login did not produce a sign-in URL",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginStatus: vi.fn(),
      },
    })

    await showLogin(ctx, "work")

    const manualAlert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title?.includes("failed") ?? false)
    expect(manualAlert).toBeDefined()
    expect((manualAlert as { message: string }).message).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
  })

  it("skips primary completion when primary start reports already signed in", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
        profileLoginAuxiliaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
      },
    })

    await showLogin(ctx, "work")

    expect(rpc.profileLoginPrimaryComplete).not.toHaveBeenCalled()
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
    const signedIn = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("Signed in") ?? false) && opts?.variant === "success"
    })
    expect(signedIn).toBe(true)
  })

  it("skips auxiliary completion when auxiliary start reports already signed in", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "sign-in required", url: "https://accounts.google.com/primary?code=abc" }),
        profileLoginPrimaryComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "primary signed in" }),
        profileLoginAuxiliaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("the-pasted-code")

    await showLogin(ctx, "work")

    expect(rpc.profileLoginAuxiliaryComplete).not.toHaveBeenCalled()
    expect(ui.dialog.prompt).toHaveBeenCalledTimes(1)
    const signedIn = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("Signed in") ?? false) && opts?.variant === "success"
    })
    expect(signedIn).toBe(true)
  })

  it("a rejected auxiliary start alerts and offers the status recheck", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
        profileLoginAuxiliaryStart: vi.fn().mockRejectedValueOnce(new Error("aux start failed")),
        profileLoginStatus: vi.fn().mockResolvedValueOnce({ signedIn: false, message: "not signed in" }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Auxiliary sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("aux start failed")
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginStatus).toHaveBeenCalledWith({ profileID: "work" })
  })

  it("an auxiliary start without a URL alerts with manual fallback and offers the status recheck", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
        profileLoginAuxiliaryStart: vi.fn().mockResolvedValueOnce({
          ok: false,
          message: "profile home missing or unreadable for profile work",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showLogin(ctx, "work")

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Auxiliary sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("profile home missing or unreadable for profile work")
    expect((alert as { message: string }).message).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginStatus).not.toHaveBeenCalled()
  })

  it("a rejected auxiliary code exchange alerts and offers the status recheck", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginPrimaryStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true }),
        profileLoginAuxiliaryStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "aux sign-in required", url: "https://accounts.google.com/aux?code=xyz" }),
        profileLoginAuxiliaryComplete: vi.fn().mockRejectedValueOnce(new Error("aux rpc closed")),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("aux-code-456")
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Auxiliary sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("aux rpc closed")
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginStatus).not.toHaveBeenCalled()
  })
})
