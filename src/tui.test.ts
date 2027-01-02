// Purpose: TUI flow tests covering the v3 Accounts dashboard, email-first footer badge, zero-account empty state and immediate filterModel hiding, quota live refresh, settings/doctor/migrate flows, and providerUi hooks.
// Data & Logic Flow: vitest suites use mocked v3 AntigravityDashboardRpc methods and injected host dialogs/toasts to assert observable behavior across src/tui.ts, src/tui/panels.ts, and src/tui/view.tsx.
// Key Components: AntigravityTuiPlugin, formatAccountFooterLabel, formatProfileBadge, formatFooterQuota, formatAuthEntryStatus, shouldRenderBadgeSlot, showDashboard, showAccounts, showQuickAccountPicker, showReauth, showQuota, showSettings, showStatus, showDoctor, showMigrate

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

type MockQuotaKeyHandler = (key: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  shift?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}) => void

const mockQuotaKeyHandlers: MockQuotaKeyHandler[] = []

const desktopMocks = vi.hoisted(() => ({
  openUrlInBrowser: vi.fn((_url: string) => true),
  copyTextToClipboard: vi.fn((_text: string) => true),
}))

vi.mock("@opentui/solid", () => ({
  useKeyboard: (handler: MockQuotaKeyHandler) => {
    mockQuotaKeyHandlers.push(handler)
  },
}))

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

vi.mock("./tui/desktop-helpers", () => ({
  openUrlInBrowser: desktopMocks.openUrlInBrowser,
  copyTextToClipboard: desktopMocks.copyTextToClipboard,
}))

import type { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { DashboardContext } from "./tui/panels"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer, SlotClaim } from "@opencode/plugin/tui/context"
import { createRoot } from "solid-js"
import {
  AntigravityTuiPlugin,
  BADGE_EMAIL_MIN_WIDTH,
  BADGE_QUOTA_MIN_WIDTH,
  DEFAULT_FOOTER_DISPLAY_PREFS,
  FOOTER_QUOTA_TTL_MS,
  formatAccountFooterLabel,
  formatAuthEntryStatus,
  formatFooterQuota,
  formatProfileBadge,
  QUOTA_ERROR_PERCENT,
  QUOTA_WARN_PERCENT,
  resolveBadgeColor,
  selectFooterQuotaGroup,
  shouldRenderBadgeSlot,
  resolveInitialTerminalWidth,
} from "./tui"
import { renderProfileBadge } from "./tui/view"
import {
  showAccounts,
  showDashboard,
  showDoctor,
  showMigrate,
  showQuickAccountPicker,
  showQuota,
  showReauth,
  showSettings,
  showStatus,
} from "./tui/panels"

const now = 1_700_000_000_000
const UUID_A = "550e8400-e29b-41d4-a716-446655440000"
const UUID_B = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"

type RenderedNode = { type?: string; props?: { children?: unknown } }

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
    deid: {
      integration: false,
      mode: "partial",
      active: false,
      vaultDetected: false,
      vaultReadable: false,
      hooks: [],
      diagnostics: [],
      strict: {
        denyRulesArmed: false,
        mediaListSource: "off",
        mediaExtensionCount: 0,
        inboundScan: "off",
      },
    },
    migrationBackups: [],
    legacyArtifacts: [],
    compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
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
  }
}

function account(
  id: string,
  overrides: {
    home?: string
    builtin?: boolean
    ownership?: "builtin" | "plugin" | "user"
    currentDefault?: boolean
    accountEmail?: string
    bench?: { kind: "tos_disabled" | "verification_required" | "license_required"; message: string; appealUrl?: string }
  } = {},
) {
  return {
    id,
    home: overrides.home ?? `/tmp/${id}-home`,
    builtin: overrides.builtin ?? false,
    ownership: overrides.ownership ?? "plugin",
    currentDefault: overrides.currentDefault ?? id === "system",
    ...(overrides.accountEmail !== undefined ? { accountEmail: overrides.accountEmail } : {}),
    ...(overrides.bench !== undefined ? { bench: overrides.bench } : {}),
  }
}

function rpcClient(overrides: Partial<RpcClient<typeof AntigravityDashboardRpc>> = {}): RpcClient<typeof AntigravityDashboardRpc> {
  const base = {
    status: vi.fn(),
    accounts: vi.fn(),
    accountAddStart: vi.fn(),
    accountAddComplete: vi.fn(),
    accountReauthStart: vi.fn(),
    accountReauthComplete: vi.fn(),
    accountLoginStatus: vi.fn(),
    accountSelect: vi.fn(),
    accountSetDefault: vi.fn(),
    accountDelete: vi.fn(),
    accountRetryAfterReview: vi.fn(),
    accountModels: vi.fn(),
    quotaGet: vi.fn(),
    settingsList: vi.fn(),
    settingsSave: vi.fn(),
    migrate: vi.fn(),
    doctor: vi.fn(),
  }
  return { ...base, ...overrides } as unknown as RpcClient<typeof AntigravityDashboardRpc>
}

function makeTheme(): Plugin.Context["theme"] {
  return {
    text: {
      base: "theme-text-base",
      muted: "theme-text-muted",
      feedback: {
        success: { base: "theme-success" },
        warning: { base: "theme-warning" },
        error: { base: "theme-error" },
      },
    },
  } as unknown as Plugin.Context["theme"]
}

type DialogAction =
  | { kind: "close" }
  | { kind: "cancel" }
  | { kind: "confirm" }
  | { kind: "input"; value: string }
  | { kind: "click"; label: string }
  | { kind: "run"; fn: () => void }
  | { kind: "key"; key: string; ctrl?: boolean; meta?: boolean; option?: boolean; super?: boolean; shift?: boolean }

type DialogStep = DialogAction | { kind: "sequence"; actions: DialogAction[] }

interface MockDialogNode {
  type?: unknown
  props?: Record<string, unknown> & { children?: unknown }
}

function collectDialogNodes(
  value: unknown,
  predicate: (node: MockDialogNode) => boolean,
  out: MockDialogNode[] = [],
): MockDialogNode[] {
  if (typeof value === "function") {
    return collectDialogNodes((value as () => unknown)(), predicate, out)
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDialogNodes(item, predicate, out)
    return out
  }
  if (value !== null && typeof value === "object" && "props" in value) {
    const node = value as MockDialogNode
    if (predicate(node)) out.push(node)
    collectDialogNodes(node.props?.children, predicate, out)
  }
  return out
}

function dialogNodeText(node: MockDialogNode | undefined): string {
  if (node === undefined) return ""
  const children = node.props?.children
  if (typeof children === "string" || typeof children === "number") return String(children)
  if (Array.isArray(children)) {
    return children
      .map((child) =>
        child !== null && typeof child === "object"
          ? dialogNodeText(child as MockDialogNode)
          : String(child ?? ""),
      )
      .join("")
  }
  return ""
}

function pressMockKey(
  name: string,
  modifiers: { ctrl?: boolean; meta?: boolean; option?: boolean; super?: boolean; shift?: boolean } = {},
): void {
  const handler = mockQuotaKeyHandlers.at(-1)
  if (handler === undefined) throw new Error(`no keyboard handler registered for key ${name}`)
  handler({
    name,
    ctrl: modifiers.ctrl,
    meta: modifiers.meta,
    option: modifiers.option,
    super: modifiers.super,
    shift: modifiers.shift,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  })
}

function clickDialogLabel(root: unknown, label: string): void {
  const boxes = collectDialogNodes(root, (node) => node.type === "box" && typeof node.props?.onMouseUp === "function")
  const box = boxes.find((candidate) =>
    collectDialogNodes(candidate, (node) => node.type === "text").some((node) => dialogNodeText(node) === label),
  )
  if (box === undefined) throw new Error(`dialog action not found: ${label}`)
  ;(box.props?.onMouseUp as () => void)()
}

function submitDialogInput(root: unknown, value: string): void {
  const input = collectDialogNodes(root, (node) => node.type === "input")[0]
  if (input === undefined) throw new Error("dialog input not found")
  const onInput = input.props?.onInput as ((next: string) => void) | undefined
  if (typeof onInput === "function") onInput(value)
  const onSubmit = input.props?.onSubmit as ((next: string) => void) | undefined
  if (typeof onSubmit !== "function") throw new Error("dialog input has no onSubmit")
  onSubmit(value)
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
  dialogSteps: DialogStep[]
  dialogSnapshots: string[]
  toast: { show: Mock }
  router: { current: Mock<() => { type: "home" } | { type: "session"; sessionID: string }> }
  model: {
    current: Mock<() => { providerID: string; modelID: string; variant?: string } | undefined>
    set?: Mock<(model: { providerID: string; modelID: string; variant?: string }, options?: { recent?: boolean }) => boolean>
  }
  slot: Mock<(claim: SlotClaim) => () => void>
}

function uiHost(overrides: { withModelSet?: boolean } = {}): MockUi {
  const dialogSteps: DialogStep[] = []
  const dialogSnapshots: string[] = []
  return {
    dialog: {
      show: vi.fn((render: () => unknown, onClose?: () => void) => {
        queueMicrotask(() => {
          mockQuotaKeyHandlers.length = 0
          const node = render()
          dialogSnapshots.push(renderedText(node))
          const step = dialogSteps.shift() ?? { kind: "close" }
          const actions = step.kind === "sequence" ? step.actions : [step]
          for (const action of actions) {
            if (action.kind === "close" || action.kind === "cancel") {
              onClose?.()
              return
            }
            if (action.kind === "confirm") {
              pressMockKey("y")
              continue
            }
            if (action.kind === "key") {
              pressMockKey(action.key, action)
              continue
            }
            if (action.kind === "run") {
              action.fn()
              continue
            }
            if (action.kind === "input") {
              submitDialogInput(node, action.value)
              continue
            }
            clickDialogLabel(node, action.label)
          }
        })
      }),
      set: vi.fn(),
      clear: vi.fn(),
      select: vi.fn(),
      alert: vi.fn(),
      confirm: vi.fn(),
      prompt: vi.fn(),
    },
    dialogSteps,
    dialogSnapshots,
    toast: { show: vi.fn() },
    router: { current: vi.fn((): { type: "home" } | { type: "session"; sessionID: string } => ({ type: "home" })) },
    model: {
      current: vi.fn((): { providerID: string; modelID: string; variant?: string } | undefined => ({ providerID: "antigravity-provider", modelID: "gemini-helium" })),
      ...(overrides.withModelSet === true ? { set: vi.fn(() => true) } : {}),
    },
    slot: vi.fn((_claim: SlotClaim) => () => {}),
  }
}

function optionsOf<T = Record<string, unknown>>(mock: Mock, index = 0): T {
  const call = mock.mock.calls.at(index)
  return (call?.[0] ?? {}) as T
}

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
  model?: { providerID: string; modelID: string; variant?: string } | undefined
  withModelSet?: boolean
} = {}): { ctx: DashboardContext; ui: MockUi; rpc: RpcClient<typeof AntigravityDashboardRpc> } {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost({ withModelSet: overrides.withModelSet })
  if ("model" in overrides) ui.model.current.mockReturnValue(overrides.model)
  const context = {
    rpc,
    ui: ui as unknown as DashboardContext["ui"],
    location: { directory: "/tmp/antigravity-test" },
    currentSessionID: overrides.currentSessionID ?? "sess-1",
    now: overrides.now,
  } as unknown as DashboardContext
  return { ctx: context, ui, rpc }
}

interface MockProviderUiRegistration {
  providerID: string
  auth?: {
    id: string
    name: string
    category?: string
    searchText?: string
    status: () => { connected: boolean; summary?: string; attention?: "warning" | "error" }
    run: () => void | Promise<void>
  }
  modelPickerAction?: {
    title: string
    bind?: string
    run: (input: { providerID: string; modelID: string }) => void | Promise<void>
  }
  filterModel?: (input: {
    providerID: string
    modelID: string
    sessionID?: string
  }) => boolean
  onSessionCreated?: (input: {
    sessionID: string
    model: { providerID: string; modelID: string }
  }) => void | Promise<void>
  sessionCacheState?: (sessionID: string) =>
    | { state: "warm"; updatedAt?: number }
    | { state: "cold"; reason?: string; updatedAt?: number }
    | { state: "unknown" }
    | undefined
}

function host(overrides: {
  rpc?: Partial<RpcClient<typeof AntigravityDashboardRpc>>
  route?: { type: "home" } | { type: "session"; sessionID: string }
  model?: { providerID: string; modelID: string; variant?: string } | undefined
  width?: number
  withProviderUi?: boolean
  withModelSet?: boolean
  initialPendingProfileID?: string
  sessionFamily?: (sessionID: string) => string[]
  sessionRoot?: (sessionID: string) => string
} = {}) {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost({ withModelSet: overrides.withModelSet })
  if (overrides.route !== undefined) ui.router.current.mockReturnValue(overrides.route)
  if ("model" in overrides) ui.model.current.mockReturnValue(overrides.model)
  const pendingState: { pendingProfileID?: string } = overrides.initialPendingProfileID !== undefined
    ? { pendingProfileID: overrides.initialPendingProfileID }
    : {}
  const eventHandlers = new Map<string, Array<(event: unknown) => void>>()
  let resizeHandler: ((width: number, height: number) => void) | undefined
  const renderer = {
    width: overrides.width ?? 120,
    height: 40,
    on: vi.fn((event: string, handler: (width: number, height: number) => void) => {
      if (event === "resize") resizeHandler = handler
    }),
  }
  let registration: MockProviderUiRegistration | undefined
  const providerUi = {
    register: vi.fn((entry: MockProviderUiRegistration) => {
      registration = entry
      return () => { registration = undefined }
    }),
  }
  let layer: KeymapLayer | undefined
  const ctxBase = {
    client: { rpc: () => rpc } as unknown as Plugin.Context["client"],
    location: { directory: "/tmp/menu-test" },
    theme: makeTheme(),
    renderer: renderer as unknown as Plugin.Context["renderer"],
    storage: {
      memory: vi.fn(() => [
        pendingState,
        (mutate: (draft: { pendingProfileID?: string }) => void) => { mutate(pendingState) },
      ]),
      store: vi.fn(),
    } as unknown as Plugin.Context["storage"],
    data: {
      on: vi.fn((type: string, handler: (event: unknown) => void) => {
        const list = eventHandlers.get(type) ?? []
        list.push(handler)
        eventHandlers.set(type, list)
        return () => {
          eventHandlers.set(type, (eventHandlers.get(type) ?? []).filter((h) => h !== handler))
        }
      }),
      ...(overrides.sessionFamily !== undefined || overrides.sessionRoot !== undefined
        ? {
            session: {
              ...(overrides.sessionFamily !== undefined ? { family: overrides.sessionFamily } : {}),
              ...(overrides.sessionRoot !== undefined ? { root: overrides.sessionRoot } : {}),
            },
          }
        : {}),
    } as unknown as Plugin.Context["data"],
    ui: ui as unknown as Plugin.Context["ui"],
    keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
  }
  const ctx = (
    overrides.withProviderUi
      ? { ...ctxBase, experimental: { providerUi } }
      : ctxBase
  ) as unknown as Plugin.Context
  void AntigravityTuiPlugin.setup(ctx)
  const commands = layer?.commands ?? []
  const command = commands[0]
  if (!command) throw new Error("Command was not registered")
  return {
    command,
    commands,
    rpc,
    ui,
    pendingState,
    providerUi,
    getRegistration: () => registration,
    emit: (type: string, event: unknown) => {
      for (const handler of eventHandlers.get(type) ?? []) handler(event)
    },
    resize: (width: number, height = 40) => {
      renderer.width = width
      renderer.height = height
      resizeHandler?.(width, height)
    },
    resizeHandler: () => resizeHandler,
  }
}

describe("formatAccountFooterLabel", () => {
  it("returns full email at width >= 96 and local-part at width < 96", () => {
    expect(BADGE_EMAIL_MIN_WIDTH).toBe(96)
    expect(formatAccountFooterLabel({
      accountID: UUID_A,
      accountEmail: "alice.smith@gmail.com",
      width: 96,
    })).toBe("alice.smith@gmail.com")
    expect(formatAccountFooterLabel({
      accountID: UUID_A,
      accountEmail: "alice.smith@gmail.com",
      width: 120,
    })).toBe("alice.smith@gmail.com")
    expect(formatAccountFooterLabel({
      accountID: UUID_A,
      accountEmail: "alice.smith@gmail.com",
      width: 95,
    })).toBe("alice.smith")
  })

  it("keeps full email when local-part before @ is empty", () => {
    expect(formatAccountFooterLabel({
      accountID: UUID_A,
      accountEmail: "@example.com",
      width: 80,
    })).toBe("@example.com")
  })

  it("falls back to first 8 chars for lowercase UUIDv4 or full legacy slug when email is absent", () => {
    expect(formatAccountFooterLabel({ accountID: UUID_A, width: 120 })).toBe("550e8400")
    expect(formatAccountFooterLabel({ accountID: UUID_A, accountEmail: "", width: 80 })).toBe("550e8400")
    expect(formatAccountFooterLabel({ accountID: "free-tier", width: 120 })).toBe("free-tier")
    expect(formatAccountFooterLabel({ accountID: "free-tier", accountEmail: "invalid", width: 120 })).toBe("free-tier")
  })
})

describe("Antigravity TUI dashboard", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("registers the AntigravityTuiPlugin with id opencode-antigravity-provider", () => {
    expect(AntigravityTuiPlugin.id).toBe("opencode-antigravity-provider")
  })

  it("registers /ag (alias /antigravity) and opens the five-area menu card without Migrate", async () => {
    const { command, commands, rpc, ui } = host({
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          hostKind: "fork",
          defaultAccount: account("system"),
          login: { signedIn: true, message: "ok" },
        }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    const dashboard = commands.find((c) => c.id === "antigravity.dashboard")
    expect(dashboard?.slash).toEqual({ name: "ag", aliases: ["antigravity"] })
    expect(dashboard?.title).toBe("Antigravity dashboard")

    ui.dialogSteps.push({ kind: "click", label: "Doctor" }, { kind: "close" }, { kind: "close" })
    await command.run!()

    expect(ui.dialogSnapshots[0]).toContain("Antigravity dashboard")
    for (const label of ["Status", "Accounts", "Quota", "Settings", "Doctor"]) {
      expect(ui.dialogSnapshots[0]).toContain(label)
    }
    expect(ui.dialogSnapshots[0]).not.toContain("Rewrite user config as v3")
    expect(ui.dialogSnapshots[0]).toContain("opencode-antigravity-provider")
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: true })
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("alerts Fetch dashboard state failed and renders state unavailable when status rejects", async () => {
    const { ctx, ui } = makeContext({
      rpc: { status: vi.fn().mockRejectedValueOnce(new Error("rpc down")) },
    })
    ui.dialogSteps.push({ kind: "close" }, { kind: "close" })

    await showDashboard(ctx)

    expect(findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Fetch dashboard state failed")).toBeUndefined()
    expect(ui.dialogSnapshots.some((text) => text.includes("Fetch dashboard state failed") && text.includes("rpc down"))).toBe(true)
    expect(ui.dialogSnapshots.some((text) => text.includes("state unavailable"))).toBe(true)
  })
})

describe("panel top-level RPC failures surface alertFailure instead of throwing", () => {
  it("status, accounts, quotaGet, settingsList, doctor, migrate", async () => {
    const s = makeContext({ rpc: { status: vi.fn().mockRejectedValueOnce(new Error("status down")) } })
    await showStatus(s.ctx)
    expect(s.ui.dialogSnapshots.some((text) => text.includes("Status failed"))).toBe(true)

    const a = makeContext({ rpc: { accounts: vi.fn().mockRejectedValueOnce(new Error("accounts down")) } })
    await showAccounts(a.ctx)
    expect(a.ui.dialogSnapshots.some((text) => text.includes("Accounts failed"))).toBe(true)

    const q = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ accountCount: 1, defaultAccount: account("system") }),
        quotaGet: vi.fn().mockRejectedValueOnce(new Error("quota down")),
      },
    })
    await showQuota(q.ctx)
    expect(q.ui.dialogSnapshots.some((text) => text.includes("Quota failed"))).toBe(true)

    const st = makeContext({ rpc: { settingsList: vi.fn().mockRejectedValueOnce(new Error("settings down")) } })
    await showSettings(st.ctx)
    expect(st.ui.dialogSnapshots.some((text) => text.includes("Settings failed"))).toBe(true)

    const d = makeContext({ rpc: { doctor: vi.fn().mockRejectedValueOnce(new Error("doctor down")) } })
    await showDoctor(d.ctx)
    expect(d.ui.dialogSnapshots.some((text) => text.includes("Doctor failed"))).toBe(true)

    const m = makeContext({ rpc: { migrate: vi.fn().mockRejectedValueOnce(new Error("migrate down")) } })
    m.ui.dialogSteps.push({ kind: "confirm" })
    await showMigrate(m.ctx)
    expect(m.ui.dialogSnapshots.some((text) => text.includes("Migrate failed"))).toBe(true)
  })
})

describe("showAccounts", () => {
  it("selects an account for the current session via accountSelect", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system" }),
      },
    })
    ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accounts).toHaveBeenCalledWith({})
    expect(rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-1", accountID: "work" })
  })

  it("displays replay-required refusal alert", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({
          ok: false,
          code: "replay-required",
          message: "requires replay",
        }),
      },
    })
    ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountSelect).toHaveBeenCalledTimes(1)
    expect(ui.dialogSnapshots.some((text) => text.includes("replay-required") && text.includes("requires replay"))).toBe(true)
  })

  it("sets default via accountSetDefault and retries via accountRetryAfterReview", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            account("work", { bench: { kind: "tos_disabled", message: "blocked" } }),
            account("system"),
          ],
        }),
        accountSetDefault: vi.fn().mockResolvedValueOnce({ ok: true }),
        accountRetryAfterReview: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    ui.dialogSteps.push(
      { kind: "click", label: "work [benched]" },
      { kind: "click", label: "Set default" },
      { kind: "click", label: "work [benched]" },
      { kind: "click", label: "Retry after review" },
      { kind: "close" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountSetDefault).toHaveBeenCalledWith({ accountID: "work" })
    expect(rpc.accountRetryAfterReview).toHaveBeenCalledWith({ accountID: "work" })
  })
})

describe("showReauth", () => {
  it("runs re-auth flow and handles manual fallback on failure", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "sign-in required",
          url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({
          ok: false,
          message: "code rejected",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        accountLoginStatus: vi.fn().mockResolvedValueOnce({ signedIn: false, message: "not signed in" }),
      },
    })
    ui.dialogSteps.push(
      { kind: "input", value: "bad-code" },
      { kind: "close" },
      { kind: "confirm" },
      { kind: "close" },
    )

    await showReauth(ctx, "work")

    expect(rpc.accountReauthStart).toHaveBeenCalledWith({ accountID: "work" })
    expect(desktopMocks.openUrlInBrowser).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?challenge=abc")
    expect(rpc.accountReauthComplete).toHaveBeenCalledWith({ accountID: "work", code: "bad-code" })
    expect(rpc.accountLoginStatus).toHaveBeenCalledWith({ accountID: "work" })
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(ui.dialogSnapshots[1]).toContain("Re-auth failed for work")
    expect(ui.dialogSnapshots[1]).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(ui.dialogSnapshots[3]).toContain("Login status")
    expect(ui.dialogSnapshots[3]).toContain("not signed in")
  })
})

describe("showMigrate", () => {
  it("prompts to migrate user config to v3 and reports backup/removed/preserved keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        migrate: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: {
            path: "/tmp/cfg/antigravity.json",
            backup: { path: "/tmp/backups/antigravity.json.bak", sha256: "abc", size: 123 },
            removedKeys: ["max_profiles"],
            preservedUnknownKeys: ["custom_key"],
          },
        }),
      },
    })
    ui.dialogSteps.push({ kind: "confirm" })

    await showMigrate(ctx)

    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(ui.dialogSnapshots[0]).toContain("Migrate user config to v3")
    expect(rpc.migrate).toHaveBeenCalledTimes(1)
    expect(ui.dialogSnapshots[1]).toContain("Migration complete")
    expect(ui.dialogSnapshots[1]).toContain("/tmp/backups/antigravity.json.bak")
    expect(ui.dialogSnapshots[1]).toContain("max_profiles")
    expect(ui.dialogSnapshots[1]).toContain("custom_key")
  })
})

describe("formatProfileBadge, footer toggles, and semantic theme colors", () => {
  it("uses email at >= 96 cols, local-part at < 96 cols, and ID fallback when email is missing", () => {
    expect(DEFAULT_FOOTER_DISPLAY_PREFS).toEqual({
      showEmail: true,
      showQuota: true,
    })

    expect(formatProfileBadge({
      accountCount: 1,
      accountID: UUID_A,
      accountEmail: "alice.smith@gmail.com",
      pending: false,
      signedIn: true,
      benched: false,
    }, 96)).toEqual({ text: "ag: alice.smith@gmail.com", tone: "muted" })

    expect(formatProfileBadge({
      accountCount: 1,
      accountID: UUID_A,
      accountEmail: "alice.smith@gmail.com",
      pending: false,
      signedIn: true,
      benched: false,
    }, 95)).toEqual({ text: "ag: alice.smith", tone: "muted" })

    expect(formatProfileBadge({
      accountCount: 1,
      accountID: UUID_A,
      accountEmail: "alice.smith@gmail.com",
      pending: true,
      signedIn: true,
      benched: false,
    }, 80)).toEqual({ text: "ag: alice.smith (next)", tone: "base" })

    expect(formatProfileBadge({
      accountCount: 1,
      accountID: UUID_A,
      pending: false,
      signedIn: true,
      benched: false,
    }, 120)).toEqual({ text: "ag: 550e8400", tone: "muted" })

    expect(formatProfileBadge({
      accountCount: 1,
      accountID: "free-tier",
      pending: false,
      signedIn: true,
      benched: true,
    }, 120)).toEqual({ text: "ag: free-tier (benched)", tone: "error" })

    expect(formatProfileBadge({
      accountCount: 1,
      accountID: "free-tier",
      pending: false,
      signedIn: false,
      benched: false,
    }, 120)).toEqual({ text: "ag: free-tier (signed out)", tone: "warning" })
  })

  it("renders ag: no account when accountCount is 0 and showEmail is true, and undefined when showEmail is false", () => {
    expect(formatProfileBadge({
      accountCount: 0,
      pending: false,
      signedIn: false,
      benched: false,
    }, 120, { showEmail: true, showQuota: true })).toEqual({ text: "ag: no account", tone: "muted" })

    expect(formatProfileBadge({
      accountCount: 0,
      pending: false,
      signedIn: false,
      benched: false,
    }, 120, { showEmail: false, showQuota: true })).toBeUndefined()
  })

  it("hides identity when acp_footer_show_email is false even if quota stays enabled", () => {
    const healthy = {
      accountCount: 1,
      accountID: UUID_A,
      accountEmail: "dev@example.com",
      pending: false,
      signedIn: true,
      benched: false,
    }
    expect(formatProfileBadge(healthy, 120, { showEmail: false, showQuota: true })).toBeUndefined()
  })

  it("maps badge tones strictly to semantic theme tokens", () => {
    const theme = makeTheme()
    expect(resolveBadgeColor(theme, "muted")).toBe("theme-text-muted")
    expect(resolveBadgeColor(theme, "base")).toBe("theme-text-base")
    expect(resolveBadgeColor(theme, "warning")).toBe("theme-warning")
    expect(resolveBadgeColor(theme, "error")).toBe("theme-error")
  })

  it("formats /auth entry status summaries", () => {
    expect(formatAuthEntryStatus(undefined)).toEqual({ connected: false, summary: "loading..." })
    expect(formatAuthEntryStatus({ accountCount: 0, pending: false, signedIn: false, benched: false }))
      .toEqual({ connected: false, summary: "no account" })
    expect(formatAuthEntryStatus({ accountCount: 1, accountID: UUID_A, accountEmail: "dev@example.com", pending: false, signedIn: true, benched: false }))
      .toEqual({ connected: true, summary: "dev@example.com" })
    expect(formatAuthEntryStatus({ accountCount: 1, accountID: UUID_A, pending: false, signedIn: true, benched: false }))
      .toEqual({ connected: true, summary: "550e8400" })
    expect(formatAuthEntryStatus({ accountCount: 1, accountID: "free-tier", pending: false, signedIn: true, benched: true }))
      .toEqual({ connected: false, summary: "free-tier · benched", attention: "error" })
    expect(formatAuthEntryStatus({ accountCount: 1, accountID: "free-tier", pending: false, signedIn: false, benched: false }))
      .toEqual({ connected: false, summary: "free-tier · signed out", attention: "warning" })
  })

  it("selects active model group quota buckets and formats thresholds and tones", () => {
    expect(BADGE_QUOTA_MIN_WIDTH).toBe(72)
    expect(QUOTA_WARN_PERCENT).toBe(25)
    expect(QUOTA_ERROR_PERCENT).toBe(10)

    const structured = [
      { group: "Gemini Models", window: "5h", remainingPercent: 82.4 },
      { group: "Gemini Models", window: "weekly", remainingPercent: 93.6 },
      { group: "Claude and GPT models", window: "5h", remainingPercent: 25 },
      { group: "Claude and GPT models", window: "weekly", remainingPercent: 9.8 },
    ]
    expect(selectFooterQuotaGroup(structured, "gemini-helium").map((b) => b.group)).toEqual([
      "Gemini Models",
      "Gemini Models",
    ])
    expect(formatFooterQuota(structured, "gemini-4-neon", 120)).toEqual({
      text: "5h 82% · 1w 94%",
      tone: "muted",
    })
    expect(formatFooterQuota(structured, "claude-opus-5-5", 72)).toEqual({
      text: "5h 25% · 1w 10%",
      tone: "error",
    })
    expect(formatFooterQuota([{ group: "Claude and GPT models", window: "5h", remainingPercent: 25 }], "claude-sonnet-5-5", 80))
      .toEqual({ text: "5h 25%", tone: "warning" })
    expect(formatFooterQuota(structured, "gemini-helium", 71)).toBeUndefined()
    expect(formatFooterQuota(structured, "gemini-helium", 120, { showEmail: true, showQuota: false })).toBeUndefined()
  })

  it("renders account-only, account+quota with distinct handlers, and quota-only footer views", () => {
    const onAccount = vi.fn()
    const onQuota = vi.fn()

    const combined = renderProfileBadge({
      text: "ag: alice.smith@gmail.com",
      color: "theme-text-muted",
      onClick: onAccount,
      quotaText: "5h 82% · 1w 94%",
      quotaColor: "theme-warning",
      separatorColor: "theme-text-muted",
      onQuotaClick: onQuota,
    }) as unknown as { props: { children: Array<{ props?: { onMouseUp?: () => void } }> } }
    expect(renderedText(combined)).toBe("ag: alice.smith@gmail.com · 5h 82% · 1w 94%")
    const [accountChild, , quotaChild] = combined.props.children
    accountChild?.props?.onMouseUp?.()
    quotaChild?.props?.onMouseUp?.()
    expect(onAccount).toHaveBeenCalledTimes(1)
    expect(onQuota).toHaveBeenCalledTimes(1)

    expect(renderProfileBadge({})).toBeNull()
  })
})

describe("footer badge slots, acp_footer_show_profile retirement, and zero-account behavior", () => {
  it("guards home vs session slots", () => {
    expect(shouldRenderBadgeSlot("home", "home", "antigravity-provider")).toBe(true)
    expect(shouldRenderBadgeSlot("session", "home", "antigravity-provider")).toBe(false)
    expect(shouldRenderBadgeSlot("session", "session", "antigravity-provider")).toBe(true)
    expect(shouldRenderBadgeSlot("home", "home", "openai")).toBe(false)
  })

  it("ignores retired acp_footer_show_profile and hides identity only when acp_footer_show_email is false", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-p" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice.smith@gmail.com" },
        }),
        settingsList: vi.fn().mockResolvedValue({
          settings: [
            { key: "acp_footer_show_profile", effective: false },
            { key: "acp_footer_show_email", effective: true },
            { key: "acp_footer_show_quota", effective: true },
          ],
          diagnostics: [],
          ignoredKeys: [],
        }),
        quotaGet: vi.fn().mockResolvedValue({
          ok: true,
          accountID: UUID_A,
          fetchedAt: now,
          buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 80 }],
        }),
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        const node = promptClaim!.render({ sessionID: "sess-p", mode: "normal", showDetails: false })
        expect(renderedText(node)).toBe("ag: alice.smith@gmail.com · 5h 80%")
      })
      h.resize(80)
      const narrow = promptClaim!.render({ sessionID: "sess-p", mode: "normal", showDetails: false })
      expect(renderedText(narrow)).toBe("ag: alice.smith · 5h 80%")
      dispose()
    })
  })

  it("renders ag: no account on zero accounts, opens Accounts on click, and hides ACP models via filterModel", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 0 }),
        accounts: vi.fn().mockResolvedValue({ accounts: [] }),
      },
    })
    const homeClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] =>
        call[0].append === "home.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      let node: { props?: { onMouseUp?: () => void } } | undefined
      await vi.waitFor(() => {
        node = homeClaim!.render({}) as unknown as { props?: { onMouseUp?: () => void } }
        expect(renderedText(node)).toBe("ag: no account")
      })

      // filterModel immediately hides all antigravity-provider models while leaving other providers visible.
      const reg = h.getRegistration()!
      expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-helium" })).toBe(false)
      expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "claude-sonnet-5-5" })).toBe(false)
      expect(reg.filterModel!({ providerID: "openai", modelID: "gpt-5" })).toBe(true)

      // Clicking ag: no account opens the Accounts dialog.
      h.ui.dialogSteps.push({ kind: "close" })
      node?.props?.onMouseUp?.()
      await vi.waitFor(() => {
        expect(h.rpc.accounts).toHaveBeenCalledTimes(1)
        expect(h.ui.dialogSnapshots.some((text) => text.includes("Accounts"))).toBe(true)
      })
      dispose()
    })
  })

  it("hides antigravity-provider models immediately after deleting the last account", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "session", sessionID: "sess-del" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 1,
            activeAccount: account(UUID_A, { currentDefault: true }),
            defaultAccount: account(UUID_A, { currentDefault: true }),
            login: { signedIn: true, message: "ok", accountEmail: "only@example.com" },
          })
          .mockResolvedValue({ accountCount: 0 }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [account(UUID_A, { currentDefault: true, accountEmail: "only@example.com" })],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: ["sess-del"],
          homeStatus: "retained",
        }),
        accountModels: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          available: true,
          models: [{ modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "medium", "high"] }],
          wireModelIds: ["gemini-helium-low", "gemini-helium-medium", "gemini-helium-high"],
          fetchedAt: now,
        }),
      },
    })

    const reg = h.getRegistration()!
    await vi.waitFor(() => {
      expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-helium", sessionID: "sess-del" })).toBe(true)
    })

    h.ui.dialogSteps.push(
      { kind: "click", label: "only@example.com - default" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "cancel" },
      { kind: "close" },
    )
    await reg.auth!.run()

    expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-helium", sessionID: "sess-del" })).toBe(false)
    expect(reg.filterModel!({ providerID: "openai", modelID: "gpt-5", sessionID: "sess-del" })).toBe(true)
  })

  it("refreshes footer quota with 10s TTL on session.execution.* against accountID without setInterval", async () => {
    expect(FOOTER_QUOTA_TTL_MS).toBe(10_000)
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    const baseNow = 1_800_000_000_000
    let fakeNow = baseNow
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      let currentPercent = 80
      const quotaGet = vi.fn().mockImplementation(async () => ({
        ok: true,
        accountID: UUID_A,
        fetchedAt: fakeNow,
        buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: currentPercent }],
      }))
      const h = host({
        route: { type: "session", sessionID: "sess-ttl" },
        width: 120,
        model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
        rpc: {
          status: vi.fn().mockResolvedValue({
            accountCount: 1,
            activeAccount: account(UUID_A, { currentDefault: true }),
            defaultAccount: account(UUID_A, { currentDefault: true }),
            login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
          }),
          quotaGet,
        },
      })
      expect(intervalSpy).not.toHaveBeenCalled()

      const promptClaim = h.ui.slot.mock.calls.find(
        (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
          call[0].append === "prompt.footer.status",
      )?.[0]

      await createRoot(async (dispose) => {
        await vi.waitFor(() => {
          expect(quotaGet).toHaveBeenCalledTimes(1)
          expect(renderedText(promptClaim!.render({ sessionID: "sess-ttl", mode: "normal", showDetails: false }))).toBe(
            "ag: alice@example.com · 1w 80%",
          )
        })
        expect(quotaGet).toHaveBeenNthCalledWith(1, { accountID: UUID_A, force: false })

        // Within 10s TTL: cache hit skips RPC.
        fakeNow = baseNow + 9_999
        currentPercent = 70
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-ttl" },
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(1)

        // At 10s TTL: force refresh.
        fakeNow = baseNow + 10_000
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-ttl" },
        })
        await vi.waitFor(() => {
          expect(quotaGet).toHaveBeenCalledTimes(2)
          expect(renderedText(promptClaim!.render({ sessionID: "sess-ttl", mode: "normal", showDetails: false }))).toBe(
            "ag: alice@example.com · 1w 70%",
          )
        })
        expect(quotaGet).toHaveBeenNthCalledWith(2, { accountID: UUID_A, force: true })

        // Clock-skew backward treats snapshot as stale and forces refresh.
        fakeNow = baseNow + 5_000
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-ttl" },
        })
        await vi.waitFor(() => {
          expect(quotaGet).toHaveBeenCalledTimes(3)
        })
        expect(quotaGet).toHaveBeenNthCalledWith(3, { accountID: UUID_A, force: true })
        dispose()
      })
    } finally {
      nowSpy.mockRestore()
      intervalSpy.mockRestore()
    }
  })
})

describe("footer terminal width reactivity and initial width resolution", () => {
  it("renders the local-part when the terminal starts below 96 cols", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-narrow" },
      width: 80,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice.smith@gmail.com" },
        }),
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(
          renderedText(promptClaim!.render({ sessionID: "sess-narrow", mode: "normal", showDetails: false })),
        ).toBe("ag: alice.smith")
      })
      dispose()
    })
  })

  it("shortens the footer email on live resize 120 -> 80 with a numeric payload", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-resize" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice.smith@gmail.com" },
        }),
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(
          renderedText(promptClaim!.render({ sessionID: "sess-resize", mode: "normal", showDetails: false })),
        ).toBe("ag: alice.smith@gmail.com")
      })
      h.resize(80)
      expect(
        renderedText(promptClaim!.render({ sessionID: "sess-resize", mode: "normal", showDetails: false })),
      ).toBe("ag: alice.smith")
      dispose()
    })
  })

  it("shortens the footer email on live resize 120 -> 80 with a { width } object payload", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-resize-obj" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice.smith@gmail.com" },
        }),
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(
          renderedText(
            promptClaim!.render({ sessionID: "sess-resize-obj", mode: "normal", showDetails: false }),
          ),
        ).toBe("ag: alice.smith@gmail.com")
      })
      ;(h.resizeHandler() as (arg: unknown) => void)({ width: 80 })
      expect(
        renderedText(
          promptClaim!.render({ sessionID: "sess-resize-obj", mode: "normal", showDetails: false }),
        ),
      ).toBe("ag: alice.smith")
      dispose()
    })
  })

  it("resolveInitialTerminalWidth prefers renderer width, then process.stdout.columns, then the default", () => {
    const originalColumns = process.stdout.columns
    try {
      Object.defineProperty(process.stdout, "columns", {
        value: 72,
        configurable: true,
        writable: true,
      })
      expect(resolveInitialTerminalWidth({ renderer: { width: 120 } })).toBe(120)
      expect(resolveInitialTerminalWidth({ renderer: { width: 0 } })).toBe(72)
      expect(resolveInitialTerminalWidth({ renderer: undefined })).toBe(72)
      expect(resolveInitialTerminalWidth({})).toBe(72)
    } finally {
      Object.defineProperty(process.stdout, "columns", {
        value: originalColumns,
        configurable: true,
        writable: true,
      })
    }
  })

  it("resolveInitialTerminalWidth uses the default when neither renderer nor stdout columns are available", () => {
    const originalColumns = process.stdout.columns
    try {
      Object.defineProperty(process.stdout, "columns", {
        value: 0,
        configurable: true,
        writable: true,
      })
      expect(resolveInitialTerminalWidth({ renderer: undefined })).toBe(120)
      expect(resolveInitialTerminalWidth({})).toBe(120)
    } finally {
      Object.defineProperty(process.stdout, "columns", {
        value: originalColumns,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe("experimental.providerUi fork hooks and model fallback", () => {
  it("registers /auth and /models actions and binds pending account via accountSelect", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 2,
          defaultAccount: account("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValue({
          accounts: [account("system", { currentDefault: true }), account("work")],
        }),
        accountLoginStatus: vi.fn().mockResolvedValue({
          signedIn: true,
          message: "ok",
          accountEmail: "work@example.com",
        }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system" }),
      },
    })

    const reg = h.getRegistration()!
    expect(reg.auth?.name).toBe("Antigravity")
    expect(reg.modelPickerAction).toBeUndefined()

    await vi.waitFor(() => {
      expect(reg.auth?.status()).toEqual({ connected: true, summary: "work@example.com" })
    })

    await reg.onSessionCreated!({ sessionID: "sess-acp", model: { providerID: "antigravity-provider", modelID: "gemini-helium" } })
    expect(h.rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-acp", accountID: "work" })
    expect(h.pendingState.pendingProfileID).toBeUndefined()

    h.ui.dialogSteps.push({ kind: "close" }, { kind: "close" })
    await reg.auth!.run()
    expect(h.ui.dialogSnapshots[0]).toContain("Accounts")
    const switcher = h.commands.find((c) => c.id === "antigravity.profile.switch")
    await switcher!.run!()
    expect(h.ui.dialogSnapshots[1]).toContain("Switch Antigravity account")
  })

  it("auto-switches model using accountModels when switching to an incompatible account", async () => {
    const h = host({
      withProviderUi: true,
      withModelSet: true,
      route: { type: "session", sessionID: "sess-1" },
      model: { providerID: "antigravity-provider", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 2,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValue({
          accounts: [account(UUID_A, { currentDefault: true }), account(UUID_B)],
        }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: UUID_A }),
        accountModels: vi.fn().mockResolvedValue({
          ok: true,
          accountID: UUID_B,
          available: true,
          models: [{ modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "medium", "high"] }],
          wireModelIds: ["gemini-helium-low", "gemini-helium-medium", "gemini-helium-high"],
          fetchedAt: now,
        }),
      },
    })
    h.ui.dialogSteps.push({ kind: "click", label: UUID_B.slice(0, 8) })
    const switcher = h.commands.find((c) => c.id === "antigravity.profile.switch")
    await switcher!.run!()

    expect(h.rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-1", accountID: UUID_B })
    expect(h.rpc.accountModels).toHaveBeenCalledWith({ accountID: UUID_B })
    expect(h.ui.model.set).toHaveBeenCalledWith(
      { providerID: "antigravity-provider", modelID: "gemini-helium", variant: "high" },
      { recent: true },
    )
  })
})

describe("dashboard loop, session resolution (C-17), and slash commands", () => {
  it("registers /ag-account with alias /antigravity-account", () => {
    const { commands } = host({
      rpc: { status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }) },
    })
    const switcher = commands.find((c) => c.id === "antigravity.profile.switch")
    expect(switcher?.slash).toEqual({ name: "ag-account", aliases: ["antigravity-account"] })
    expect(switcher?.title).toBe("Switch Antigravity account")
    expect(switcher?.group).toBe("Antigravity")
    expect(switcher?.palette).toBe(true)
  })

  it("registers /ag-quota with alias /antigravity-quota and opens quota dialog", async () => {
    const quotaGet = vi.fn().mockResolvedValue({
      ok: true,
      accountID: "system",
      buckets: [],
      fetchedAt: Date.now(),
    })
    const h = host({
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }),
        quotaGet,
      },
    })
    const quotaCmd = h.commands.find((c) => c.id === "antigravity.quota")
    expect(quotaCmd?.slash).toEqual({ name: "ag-quota", aliases: ["antigravity-quota"] })
    expect(quotaCmd?.title).toBe("Check Antigravity quota")
    expect(quotaCmd?.group).toBe("Antigravity")
    expect(quotaCmd?.palette).toBe(true)
    await quotaCmd!.run!()
    expect(quotaGet).toHaveBeenCalledWith({ accountID: "system", force: false })
  })

  it("orders Dashboard first alphabetically, by registration order, and by prefix match on 'anti'", () => {
    const { commands } = host({
      rpc: { status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }) },
    })
    const agCommands = commands.filter((c) => c.group === "Antigravity")
    expect(agCommands.map((c) => c.id)).toEqual([
      "antigravity.dashboard",
      "antigravity.profile.switch",
      "antigravity.quota",
    ])
    const sortedDisplays = agCommands.map((c) => `/${c.slash!.name}`).sort((a, b) => a.localeCompare(b))
    expect(sortedDisplays).toEqual(["/ag", "/ag-account", "/ag-quota"])
    // Only Dashboard's title begins with "Antigravity", so prefix searches for
    // "anti" / "antigravity" rank Dashboard first in both Command Palette and
    // Slash autocomplete.
    expect(agCommands[0]?.title?.startsWith("Antigravity")).toBe(true)
    expect(agCommands[1]?.title?.startsWith("Antigravity")).toBe(false)
    expect(agCommands[2]?.title?.startsWith("Antigravity")).toBe(false)
  })

  it("loops back to the menu after an area completes, exits on cancel, and refetches status", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } })
          .mockResolvedValueOnce({
            accountCount: 2,
            activeAccount: account("work", { ownership: "plugin" }),
            defaultAccount: account("system"),
            login: { signedIn: false, message: "not signed in" },
          }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialogSteps.push(
      { kind: "click", label: "Doctor" },
      { kind: "close" },
      { kind: "close" },
    )

    await showDashboard(ctx)

    expect(rpc.status).toHaveBeenCalledTimes(2)
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
    expect(ui.dialogSnapshots[0]).toContain("session: system")
    expect(ui.dialogSnapshots[2]).toContain("session: work")
    expect(ui.dialogSnapshots[2]).not.toContain("login")
  })

  it("exits when the main menu is cancelled without dispatching an area", async () => {
    const { command, rpc, ui } = host({
      rpc: { status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialogSteps.push({ kind: "close" })
    await command.run!()
    expect(rpc.doctor).not.toHaveBeenCalled()
  })

  it("returns to the menu and re-renders after an area is cancelled", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } })
          .mockResolvedValueOnce({ accountCount: 2, activeAccount: account("work"), defaultAccount: account("system"), login: { signedIn: false, message: "not signed in" } }),
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
      },
    })
    ui.dialogSteps.push({ kind: "click", label: "Settings" }, { kind: "close" }, { kind: "close" })

    await showDashboard(ctx)

    expect(rpc.status).toHaveBeenCalledTimes(2)
    expect(ui.dialogSnapshots[1]).toContain("Settings")
    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("passes router sessionID on session routes and undefined outside session routes (C-17)", async () => {
    const sessionHost = host({
      route: { type: "session", sessionID: "sess-9" },
      rpc: { status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }) },
    })
    sessionHost.ui.dialogSteps.push({ kind: "click", label: "Status" }, { kind: "close" }, { kind: "close" })
    await sessionHost.command.run!()
    expect((sessionHost.rpc.status as Mock).mock.calls[0]?.[0]).toEqual({ sessionID: "sess-9" })

    const homeHost = host({
      route: { type: "home" },
      rpc: { status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }) },
    })
    homeHost.ui.dialogSteps.push({ kind: "click", label: "Status" }, { kind: "close" }, { kind: "close" })
    await homeHost.command.run!()
    expect((homeHost.rpc.status as Mock).mock.calls[0]?.[0]).toEqual({ sessionID: undefined })
  })

  it("routes /ag account, /ag profile, and /ag-account directly to showQuickAccountPicker", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-1" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 2,
          activeAccount: account("system"),
          defaultAccount: account("system"),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account("system"), account("work")] }),
      },
    })
    h.ui.dialog.select.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)

    await h.command.run!("account")
    await h.command.run!("profile")
    const switcher = h.commands.find((c) => c.id === "antigravity.profile.switch")
    await switcher!.run!()
    expect(h.rpc.accounts).toHaveBeenCalledTimes(3)
  })
})

describe("showStatus and showAccounts edge cases", () => {
  it("shows session account, default, bench with appeal URL, and clears bench only on confirm", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 2,
          activeAccount: account("work", { ownership: "plugin" }),
          defaultAccount: account("system"),
          login: { signedIn: true, message: "signed in" },
          bench: { kind: "verification_required", message: "verify identity", appealUrl: "https://example.com/appeal" },
        }),
        accountRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialogSteps.push({ kind: "key", key: "x" }, { kind: "cancel" })

    await showStatus(ctx)

    const message = ui.dialogSnapshots[0] ?? ""
    expect(message).toContain("work")
    expect(message).toContain("system")
    expect(message).not.toContain("/tmp/work-home")
    expect(message).toContain("verification_required")
    expect(message).toContain("https://example.com/appeal")
    expect(message).not.toContain("Login:")
    expect(message).not.toContain("login:")
    expect(ui.dialogSnapshots[1]).toContain("Retry after review")
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(rpc.accountRetryAfterReview).not.toHaveBeenCalled()
  })

  it("shows runtime state and no bench action when not benched", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: account("system"),
          login: { signedIn: false, message: "not signed in" },
        }),
      },
    })

    await showStatus(ctx)

    const message = ui.dialogSnapshots[0] ?? ""
    expect(message).toContain("Runtime")
    expect(message).toContain("ACP")
    expect(message).not.toContain("Bench")
    expect(message).not.toContain("retry after review")
    expect(message).not.toContain("esc close")
  })

  it("emits unchanged, replay, and shared-session continuity toasts on accountSelect", async () => {
    const unchanged = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "work", unchanged: true, hadStoredSession: false }),
      },
    })
    unchanged.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(unchanged.ctx)
    expect(findCall(unchanged.ui.toast.show, (o) => ((o as { message?: string }).message?.includes("already uses account work") ?? false) && (o as { variant?: string }).variant === "info")).toBeDefined()

    const replay = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system", unchanged: false, hadStoredSession: true }),
      },
    })
    replay.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(replay.ctx)
    expect(findCall(replay.ui.toast.show, (o) => ((o as { message?: string }).message?.includes("replays the OpenCode transcript") ?? false))).toBeDefined()

    const shared = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system", unchanged: false, hadStoredSession: true, continuedConversation: true }),
      },
    })
    shared.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(shared.ctx)
    expect(findCall(shared.ui.toast.show, (o) => ((o as { message?: string }).message?.includes("Conversation continues on the shared agy session") ?? false))).toBeDefined()
  })

  it("alerts on profile-benched and refuses session selection when no session is bound", async () => {
    const benched = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: false, code: "profile-benched", message: "license required" }),
      },
    })
    benched.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
      { kind: "close" },
    )
    await showAccounts(benched.ctx)
    expect(benched.ui.dialogSnapshots.some((text) => text.includes("profile-benched") && text.includes("license required"))).toBe(true)

    const unbound = makeContext({
      rpc: { accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }), accountSelect: vi.fn() },
    })
    unbound.ctx.currentSessionID = undefined
    unbound.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
      { kind: "close" },
    )
    await showAccounts(unbound.ctx)
    expect(unbound.rpc.accountSelect).not.toHaveBeenCalled()
    expect(unbound.ui.dialogSnapshots.some((text) => text.includes("No active session"))).toBe(true)
  })

  it("handles plugin-owned delete confirm/decline, user-owned delete, and blocked deletion verbatim", async () => {
    const pluginDel = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work", { ownership: "plugin" }), account("system")] }),
        accountDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: ["sess-1"], homeStatus: "removed" }),
      },
    })
    pluginDel.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "confirm" },
      { kind: "close" },
    )
    await showAccounts(pluginDel.ctx)
    expect(pluginDel.rpc.accountDelete).toHaveBeenCalledWith({ accountID: "work", deleteHome: true })
    expect(pluginDel.ui.dialog.confirm).not.toHaveBeenCalled()
    expect(pluginDel.ui.dialogSnapshots[2]).toContain("Delete account")
    expect(pluginDel.ui.dialogSnapshots[3]).toContain("Delete account home")
    expect(pluginDel.ui.dialogSnapshots[3]).toContain("/tmp/work-home")

    const pluginKeep = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work", { ownership: "plugin" }), account("system")] }),
        accountDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "retained" }),
      },
    })
    pluginKeep.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "cancel" },
      { kind: "close" },
    )
    await showAccounts(pluginKeep.ctx)
    expect(pluginKeep.rpc.accountDelete).toHaveBeenCalledWith({ accountID: "work", deleteHome: false })

    const userDel = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work", { ownership: "user" }), account("system")] }),
        accountDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    userDel.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "close" },
    )
    await showAccounts(userDel.ctx)
    expect(userDel.rpc.accountDelete).toHaveBeenCalledWith({ accountID: "work", deleteHome: false })
    expect(userDel.ui.dialog.confirm).not.toHaveBeenCalled()
    expect(userDel.ui.dialogSnapshots[2]).toContain("Delete account")
    expect(userDel.ui.dialogSnapshots[2]).not.toContain("Delete account home")

    const blocked = makeContext({
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("work"), account("system")] }),
        accountDelete: vi.fn().mockRejectedValueOnce(new Error('account "work" has a live runtime or turn; deletion is blocked')),
      },
    })
    blocked.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "confirm" },
      { kind: "close" },
      { kind: "click", label: "Back" },
      { kind: "close" },
    )
    await showAccounts(blocked.ctx)
    expect(blocked.ui.dialogSnapshots.some((text) => text.includes("deletion is blocked"))).toBe(true)
  })
})

describe("showSettings, showQuota, showDoctor, showMigrate, and showReauth error paths", () => {
  it("showSettings saves normal setting, writes nothing on cancel, and handles risky save confirmation", async () => {
    const normal = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, valueType: "number", provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })
    normal.ui.dialogSteps.push(
      { kind: "click", label: "Idle Timeout (ms)" },
      { kind: "cancel" },
      { kind: "click", label: "Idle Timeout (ms)" },
      { kind: "input", value: "120000" },
      { kind: "close" },
    )
    await showSettings(normal.ctx)
    expect(normal.ui.dialog.prompt).not.toHaveBeenCalled()
    expect(normal.rpc.settingsSave).toHaveBeenCalledTimes(1)
    expect(normal.rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_idle_ms: 120000 }, confirmRisky: false })

    const risky = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [{ key: "acp_auto_approve", effective: false, defaultValue: false, valueType: "boolean", provenance: "user", validation: "valid", channel: "managed-settings", applies: "spawn", editable: true, risk: "risky", restartPending: false, description: "Auto approve" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })
    risky.ui.dialogSteps.push(
      { kind: "click", label: "Auto-Approve Tools" },
      { kind: "click", label: "true" },
      { kind: "cancel" },
      { kind: "click", label: "Auto-Approve Tools" },
      { kind: "click", label: "true" },
      { kind: "confirm" },
      { kind: "close" },
      { kind: "close" },
    )
    await showSettings(risky.ctx)
    expect(risky.ui.dialog.confirm).not.toHaveBeenCalled()
    expect(risky.ui.dialogSnapshots[2]).toContain("Confirm risky change to acp_auto_approve")
    expect(risky.ui.dialogSnapshots[6]).toContain("Spawn-time setting pending")
    expect(risky.rpc.settingsSave).toHaveBeenCalledTimes(1)
    expect(risky.rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_auto_approve: true }, confirmRisky: true })
  })

  it("showQuota handles failure + account switch via s without calling accountSelect, and cancel", async () => {
    const switched = makeContext({
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ accountCount: 2, defaultAccount: account("system"), login: { signedIn: false, message: "not signed in" } }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: false, accountID: "system", buckets: [], fetchedAt: now, error: "not signed in" })
          .mockResolvedValueOnce({ ok: true, accountID: "work", buckets: [{ label: "6-hour", remainingPercent: 60, window: "6-hour" }], fetchedAt: now }),
        accounts: vi.fn().mockResolvedValueOnce({ accounts: [account("system"), account("work")] }),
      },
    })
    switched.ui.dialogSteps.push({ kind: "key", key: "s" })
    switched.ui.dialog.select.mockResolvedValueOnce("work")
    await showQuota(switched.ctx)
    expect(switched.rpc.accountSelect).not.toHaveBeenCalled()
    expect(switched.rpc.quotaGet).toHaveBeenNthCalledWith(2, { accountID: "work", force: false })
    expect(switched.ui.dialogSnapshots[0]).toContain("not signed in")
    expect(switched.ui.dialogSnapshots[1]).toContain("Quota - work")
    expect(switched.ui.dialogSnapshots[1]).toContain("60.00%")

    const cancelled = makeContext({
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ accountCount: 1, defaultAccount: account("system") }),
        quotaGet: vi.fn().mockResolvedValueOnce({ ok: false, accountID: "system", buckets: [], fetchedAt: now, error: "not signed in" }),
      },
    })
    await showQuota(cancelled.ctx)
    expect(cancelled.rpc.quotaGet).toHaveBeenCalledTimes(1)
    expect(cancelled.rpc.accountSelect).not.toHaveBeenCalled()
  })

  it("showDoctor renders box JSX, restyles async dialog, skips restyle on sync close, emits progress toast, and refreshes on r", async () => {
    const events: string[] = []
    const syncDoc = makeContext({
      now: () => now,
      rpc: {
        doctor: vi.fn().mockImplementationOnce(async () => {
          events.push("rpc.doctor")
          return fullDoctorReport()
        }),
      },
    })
    syncDoc.ui.toast.show.mockImplementationOnce((opts: { variant?: string }) => {
      events.push(`toast:${opts.variant}`)
    })
    syncDoc.ui.dialog.show.mockImplementationOnce((_render: () => unknown, onClose?: () => void) => {
      onClose?.()
    })
    await showDoctor(syncDoc.ctx)
    expect(events).toEqual(["toast:info", "rpc.doctor"])
    expect(syncDoc.ui.dialog.set).not.toHaveBeenCalled()
    const node = (syncDoc.ui.dialog.show.mock.calls[0]?.[0] as () => unknown)()
    expect((node as RenderedNode).type).toBe("box")
    expect(renderedText(node)).toContain("copy-only")

    let closeAsync: (() => void) | undefined
    const asyncDoc = makeContext({ now: () => now, rpc: { doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()) } })
    asyncDoc.ui.dialog.show.mockImplementationOnce((_render: () => unknown, onClose?: () => void) => {
      closeAsync = onClose
    })
    const pending = showDoctor(asyncDoc.ctx)
    await vi.waitFor(() => {
      expect(asyncDoc.ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: true })
    })
    closeAsync!()
    await pending

    let tick = now
    const refreshDoc = makeContext({
      now: () => tick,
      rpc: {
        doctor: vi.fn()
          .mockResolvedValueOnce(fullDoctorReport())
          .mockResolvedValueOnce({ ...(fullDoctorReport() as Record<string, unknown>), agy: { path: "agy", reachable: true } }),
      },
    })
    refreshDoc.ui.dialogSteps.push({
      kind: "sequence",
      actions: [
        { kind: "run", fn: () => { tick = now + 5_000 } },
        { kind: "key", key: "r" },
      ],
    })
    await showDoctor(refreshDoc.ctx)
    expect(refreshDoc.rpc.doctor).toHaveBeenCalledTimes(2)
    expect(refreshDoc.ui.dialogSnapshots[0]).toContain("not reachable")
    expect(refreshDoc.ui.dialogSnapshots[0]).not.toContain("esc close")
    expect(refreshDoc.ui.dialogSnapshots[1]).toContain("reachable")
  })

  it("showMigrate writes nothing on cancel", async () => {
    const { ctx, ui, rpc } = makeContext({ rpc: { migrate: vi.fn() } })
    ui.dialogSteps.push({ kind: "cancel" })
    await showMigrate(ctx)
    expect(rpc.migrate).not.toHaveBeenCalled()
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(ui.dialogSnapshots[0]).toContain("Migrate user config to v3")
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("info")
  })

  it("showReauth handles rejected start, rejected complete, rejected status poll, no-URL manual fallback, progress toasts (C-11/C-13/C-14), and overwrite decline", async () => {
    const startFail = makeContext({ rpc: { accountReauthStart: vi.fn().mockRejectedValueOnce(new Error("agy spawn failed")) } })
    await expect(showReauth(startFail.ctx, "work")).resolves.toBeUndefined()
    expect(startFail.ui.dialogSnapshots.some((text) => text.includes("Re-auth failed for work"))).toBe(true)

    const completeFail = makeContext({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "ready", url: "https://accounts.google.com/x" }),
        accountReauthComplete: vi.fn().mockRejectedValueOnce(new Error("rpc closed")),
        accountLoginStatus: vi.fn(),
      },
    })
    completeFail.ui.dialogSteps.push({ kind: "input", value: "code" }, { kind: "close" }, { kind: "cancel" })
    await expect(showReauth(completeFail.ctx, "work")).resolves.toBeUndefined()
    expect(completeFail.rpc.accountLoginStatus).not.toHaveBeenCalled()
    expect(completeFail.ui.dialogSnapshots[1]).toContain("Re-auth failed for work")

    const pollFail = makeContext({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "ready", url: "https://accounts.google.com/x" }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({ ok: false, message: "bad code" }),
        accountLoginStatus: vi.fn().mockRejectedValueOnce(new Error("status probe down")),
      },
    })
    pollFail.ui.dialogSteps.push(
      { kind: "input", value: "bad" },
      { kind: "close" },
      { kind: "confirm" },
    )
    await expect(showReauth(pollFail.ctx, "work")).resolves.toBeUndefined()
    expect(pollFail.ui.dialogSnapshots.some((text) => text.includes("Login status failed"))).toBe(true)

    const noUrl = makeContext({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({ ok: false, message: "no url", manualCommand: 'HOME="/tmp/work-home" agy login --no-browser' }),
        accountLoginStatus: vi.fn(),
      },
    })
    await showReauth(noUrl.ctx, "work")
    expect(noUrl.ui.dialog.prompt).not.toHaveBeenCalled()
    expect(noUrl.rpc.accountLoginStatus).not.toHaveBeenCalled()
    expect(noUrl.ui.dialogSnapshots[0]).toContain("Re-auth failed for work")
    expect(noUrl.ui.dialogSnapshots[0]).toContain("agy login --no-browser")

    const events: string[] = []
    const okFlow = makeContext({
      rpc: {
        accountReauthStart: vi.fn().mockImplementationOnce(async () => {
          events.push("start")
          return { ok: true, message: "ready", url: "https://accounts.google.com/x" }
        }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "signed in" }),
      },
    })
    okFlow.ui.toast.show.mockImplementation((opts: { variant?: string }) => {
      events.push(`toast:${opts.variant}`)
    })
    okFlow.ui.dialogSteps.push({ kind: "input", value: "code-123" })
    await showReauth(okFlow.ctx, "work")
    expect(events).toEqual(["toast:info", "start", "toast:success"])
    expect(desktopMocks.openUrlInBrowser).toHaveBeenCalledWith("https://accounts.google.com/x")

    const declined = makeContext({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true, accountEmail: "me@example.com" }),
        accountReauthComplete: vi.fn(),
      },
    })
    declined.ui.dialogSteps.push({ kind: "cancel" })
    await showReauth(declined.ctx, "work")
    expect(declined.ui.dialog.confirm).not.toHaveBeenCalled()
    expect(declined.rpc.accountReauthComplete).not.toHaveBeenCalled()
  })
})

describe("renderProfileBadge click targets, quota dedupe, live settings, and non-ACP /auth", () => {
  it("supports account-only, account+quota distinct handlers, quota-only, and empty null views", () => {
    const onAccount = vi.fn()
    const onQuota = vi.fn()

    const accountOnly = renderProfileBadge({ text: "ag: work", color: "theme-text-muted", onClick: onAccount }) as unknown as { props: { onMouseUp?: () => void } }
    expect(renderedText(accountOnly)).toBe("ag: work")
    accountOnly.props.onMouseUp?.()
    expect(onAccount).toHaveBeenCalledTimes(1)

    const quotaOnly = renderProfileBadge({ quotaText: "5h 82% · 1w 94%", quotaColor: "theme-text-muted", onQuotaClick: onQuota }) as unknown as { props: { onMouseUp?: () => void } }
    expect(renderedText(quotaOnly)).toBe("ag: 5h 82% · 1w 94%")
    quotaOnly.props.onMouseUp?.()
    expect(onQuota).toHaveBeenCalledTimes(1)

    expect(renderProfileBadge({})).toBeNull()
  })

  it("claims both footer slots, shortens email on narrow resize, hides for non-ACP, and opens quick picker on click", async () => {
    const h = host({
      route: { type: "home" },
      width: 120,
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice.smith@gmail.com" },
        }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account(UUID_A, { currentDefault: true })] }),
      },
    })
    const homeClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] => call[0].append === "home.footer.status")?.[0]
    const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]
    h.ui.dialog.select.mockResolvedValueOnce(undefined)

    await createRoot(async (dispose) => {
      let homeNode: { props?: { onMouseUp?: () => void } } | undefined
      await vi.waitFor(() => {
        homeNode = homeClaim!.render({}) as unknown as { props?: { onMouseUp?: () => void } }
        expect(renderedText(homeNode)).toBe("ag: alice.smith@gmail.com")
      })
      expect(promptClaim!.render({ mode: "normal", showDetails: false })).toBeFalsy()
      homeNode?.props?.onMouseUp?.()
      await vi.waitFor(() => {
        expect(h.rpc.accounts).toHaveBeenCalledTimes(1)
      })
      h.resize(80)
      expect(renderedText(homeClaim!.render({}))).toBe("ag: alice.smith")
      h.ui.model.current.mockReturnValue({ providerID: "openai", modelID: "gpt-5" })
      expect(homeClaim!.render({})).toBeFalsy()
      dispose()
    })
  })

  it("hides stale home/default badge on a bound session route until session status resolves", async () => {
    let resolveSessionStatus!: (value: unknown) => void
    const status = vi.fn().mockImplementation((input: { sessionID?: string }) => {
      if (input.sessionID === undefined) {
        return Promise.resolve({
          accountCount: 2,
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "default@example.com" },
        })
      }
      return new Promise((resolve) => {
        resolveSessionStatus = resolve
      })
    })
    const h = host({
      route: { type: "home" },
      width: 120,
      rpc: { status },
    })
    const homeClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] => call[0].append === "home.footer.status")?.[0]
    const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(renderedText(homeClaim!.render({}))).toBe("ag: default@example.com")
      })

      h.ui.router.current.mockReturnValue({ type: "session", sessionID: "sess-bound" })
      expect(promptClaim!.render({ sessionID: "sess-bound", mode: "normal", showDetails: false })).toBeFalsy()
      await vi.waitFor(() => {
        expect(status).toHaveBeenCalledWith({ sessionID: "sess-bound" })
      })
      // Still pending: calling render again must not leak the stale default account or fire a duplicate RPC.
      expect(promptClaim!.render({ sessionID: "sess-bound", mode: "normal", showDetails: false })).toBeFalsy()
      expect(status).toHaveBeenCalledTimes(2)

      resolveSessionStatus({
        accountCount: 2,
        activeAccount: account(UUID_B),
        defaultAccount: account(UUID_A, { currentDefault: true }),
        login: { signedIn: true, message: "ok", accountEmail: "bound@example.com" },
      })
      await vi.waitFor(() => {
        expect(renderedText(promptClaim!.render({ sessionID: "sess-bound", mode: "normal", showDetails: false }))).toBe("ag: bound@example.com")
      })
      dispose()
    })
  })

  it("retries session badge refresh on the next render after a transient rpc.status failure", async () => {
    let sessionAttempts = 0
    const status = vi.fn().mockImplementation((input: { sessionID?: string }) => {
      if (input.sessionID === undefined) {
        return Promise.resolve({
          accountCount: 2,
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "default@example.com" },
        })
      }
      sessionAttempts += 1
      if (sessionAttempts === 1) {
        return Promise.reject(new Error("transient rpc failure"))
      }
      return Promise.resolve({
        accountCount: 2,
        activeAccount: account(UUID_B),
        defaultAccount: account(UUID_A, { currentDefault: true }),
        login: { signedIn: true, message: "ok", accountEmail: "bound@example.com" },
      })
    })
    const h = host({
      route: { type: "home" },
      width: 120,
      rpc: { status },
    })
    const homeClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] => call[0].append === "home.footer.status")?.[0]
    const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(renderedText(homeClaim!.render({}))).toBe("ag: default@example.com")
      })

      h.ui.router.current.mockReturnValue({ type: "session", sessionID: "sess-retry" })
      expect(promptClaim!.render({ sessionID: "sess-retry", mode: "normal", showDetails: false })).toBeFalsy()
      await vi.waitFor(() => {
        expect(sessionAttempts).toBe(1)
      })
      // After failure settles, next render still hides stale default and schedules a retry.
      expect(promptClaim!.render({ sessionID: "sess-retry", mode: "normal", showDetails: false })).toBeFalsy()
      await vi.waitFor(() => {
        expect(sessionAttempts).toBe(2)
        expect(renderedText(promptClaim!.render({ sessionID: "sess-retry", mode: "normal", showDetails: false }))).toBe("ag: bound@example.com")
      })
      // Once committed, subsequent renders do not keep polling rpc.status.
      expect(renderedText(promptClaim!.render({ sessionID: "sess-retry", mode: "normal", showDetails: false }))).toBe("ag: bound@example.com")
      expect(sessionAttempts).toBe(2)
      dispose()
    })
  })

  it("deduplicates concurrent quotaGet calls and discards stale responses after onStateChanged", async () => {
    let resolveFirst!: (value: unknown) => void
    const firstPromise = new Promise((resolve) => { resolveFirst = resolve })
    let callCount = 0
    const quotaGet = vi.fn().mockImplementation(() => {
      callCount += 1
      if (callCount === 1) return firstPromise
      return Promise.resolve({
        ok: true,
        accountID: UUID_A,
        fetchedAt: now + 1_000,
        buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 99 }],
      })
    })
    const h = host({
      withProviderUi: true,
      route: { type: "session", sessionID: "sess-race" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
        }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account(UUID_A, { currentDefault: true })] }),
        accountSetDefault: vi.fn().mockResolvedValue({ ok: true }),
        quotaGet,
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => { expect(quotaGet).toHaveBeenCalledTimes(1) })
      h.emit("session.idle", { type: "session.idle", data: { sessionID: "sess-race" } })
      expect(quotaGet).toHaveBeenCalledTimes(1)

      h.ui.dialogSteps.push(
        { kind: "click", label: `${UUID_A.slice(0, 8)} - default` },
        { kind: "click", label: "Set default" },
        { kind: "close" },
        { kind: "close" },
      )
      await h.getRegistration()!.auth!.run()

      await vi.waitFor(() => {
        expect(renderedText(promptClaim!.render({ sessionID: "sess-race", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 5h 99%")
      })
      resolveFirst({ ok: true, accountID: UUID_A, fetchedAt: now, buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 11 }] })
      await Promise.resolve()
      await Promise.resolve()
      expect(renderedText(promptClaim!.render({ sessionID: "sess-race", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 5h 99%")
      dispose()
    })
  })

  it("hides footer when acp_footer_show_email and acp_footer_show_quota are both false after Settings save, and fails open on errors", async () => {
    let settingsPayload = {
      settings: [
        { key: "acp_footer_show_email", effective: true, defaultValue: true, valueType: "boolean", provenance: "default", validation: "valid", channel: "dashboard", applies: "dashboard", editable: true, risk: "normal", restartPending: false, description: "show email" },
        { key: "acp_footer_show_quota", effective: true, defaultValue: true, valueType: "boolean", provenance: "default", validation: "valid", channel: "dashboard", applies: "dashboard", editable: true, risk: "normal", restartPending: false, description: "show quota" },
      ],
      diagnostics: [],
      ignoredKeys: [],
    }
    const h = host({
      route: { type: "session", sessionID: "sess-live" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
        }),
        settingsList: vi.fn().mockImplementation(async () => settingsPayload),
        settingsSave: vi.fn().mockImplementation(async (input: { updates: Record<string, boolean> }) => {
          settingsPayload = {
            ...settingsPayload,
            settings: settingsPayload.settings.map((s) => (s.key in input.updates ? { ...s, effective: input.updates[s.key]! } : s)),
          }
          return { ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }
        }),
        quotaGet: vi.fn().mockResolvedValue({ ok: true, accountID: UUID_A, fetchedAt: now, buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 80 }] }),
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(renderedText(promptClaim!.render({ sessionID: "sess-live", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 5h 80%")
      })
      h.ui.dialogSteps.push(
        { kind: "click", label: "Settings" },
        { kind: "click", label: "Footer Account Email" },
        { kind: "click", label: "false" },
        { kind: "click", label: "Footer Quota Badge" },
        { kind: "click", label: "false" },
        { kind: "close" },
        { kind: "close" },
      )
      await h.command.run!("")
      await vi.waitFor(() => {
        expect(promptClaim!.render({ sessionID: "sess-live", mode: "normal", showDetails: false })).toBeFalsy()
      })
      dispose()
    })

    const failOpen = host({
      route: { type: "session", sessionID: "sess-err" },
      width: 120,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          activeAccount: account(UUID_A, { currentDefault: true }),
          defaultAccount: account(UUID_A, { currentDefault: true }),
          login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
        }),
        settingsList: vi.fn().mockRejectedValue(new Error("settings boom")),
        quotaGet: vi.fn().mockResolvedValue({ ok: false, accountID: UUID_A, fetchedAt: now, error: "quota boom" }),
      },
    })
    const errClaim = failOpen.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]
    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(failOpen.rpc.quotaGet).toHaveBeenCalledTimes(1)
        expect(renderedText(errClaim!.render({ sessionID: "sess-err", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com")
      })
      dispose()
    })
  })

  it("refreshes footer quota on succeeded/interrupted/failed, syncs onQuotaUpdated, and rejects older fetchedAt snapshots", async () => {
    let fakeNow = now
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      let currentQuota = { fetchedAt: now, percent: 12 }
      const quotaGet = vi.fn().mockImplementation(async () => ({
        ok: true,
        accountID: UUID_A,
        fetchedAt: currentQuota.fetchedAt,
        buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: currentQuota.percent }],
      }))
      const h = host({
        route: { type: "session", sessionID: "sess-exec" },
        width: 120,
        model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
        rpc: {
          status: vi.fn().mockResolvedValue({
            accountCount: 1,
            activeAccount: account(UUID_A, { currentDefault: true }),
            defaultAccount: account(UUID_A, { currentDefault: true }),
            login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
          }),
          quotaGet,
        },
      })
      const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]

      await createRoot(async (dispose) => {
        let node: { props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> } } | undefined
        await vi.waitFor(() => {
          node = promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }) as unknown as {
            props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> }
          }
          expect(renderedText(node)).toBe("ag: alice@example.com · 1w 12%")
        })

        fakeNow = now + 61_000
        currentQuota = { fetchedAt: fakeNow, percent: 25 }
        h.emit("session.execution.interrupted", { type: "session.execution.interrupted", data: { sessionID: "sess-exec", reason: "user" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 25%")
        })

        fakeNow = now + 72_000
        currentQuota = { fetchedAt: fakeNow, percent: 35 }
        h.emit("session.execution.failed", { type: "session.execution.failed", data: { sessionID: "sess-exec", error: "boom" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 35%")
        })

        // Manual Quota dialog syncs fresher 50% snapshot via onQuotaUpdated.
        fakeNow = now + 85_000
        currentQuota = { fetchedAt: fakeNow, percent: 50 }
        h.ui.dialog.show.mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
          render()
          onClose?.()
        })
        node!.props!.children![2]?.props?.onMouseUp?.()
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 50%")
        })

        // Older fetchedAt response must be rejected and must not overwrite 50%.
        fakeNow = now + 96_000
        currentQuota = { fetchedAt: now + 10_000, percent: 9 }
        const callsBefore = quotaGet.mock.calls.length
        h.emit("session.execution.succeeded", { type: "session.execution.succeeded", data: { sessionID: "sess-exec" } })
        await vi.waitFor(() => { expect(quotaGet.mock.calls.length).toBeGreaterThan(callsBefore) })
        await Promise.resolve()
        expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 50%")
        dispose()
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("refreshes footer quota when background subagent steps or completes without polling status, and ignores unrelated sessions", async () => {
    let fakeNow = now
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      let currentQuota = { fetchedAt: now, percent: 80 }
      const quotaGet = vi.fn().mockImplementation(async () => ({
        ok: true,
        accountID: UUID_A,
        fetchedAt: currentQuota.fetchedAt,
        buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: currentQuota.percent }],
      }))
      const status = vi.fn().mockResolvedValue({
        accountCount: 1,
        activeAccount: account(UUID_A, { currentDefault: true }),
        defaultAccount: account(UUID_A, { currentDefault: true }),
        login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
      })
      const h = host({
        route: { type: "session", sessionID: "sess-parent" },
        width: 120,
        model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
        sessionFamily: (id) => (id === "sess-parent" ? ["sess-parent", "sess-child-family"] : [id]),
        rpc: { status, quotaGet },
      })
      const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]

      await createRoot(async (dispose) => {
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-parent", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 80%")
        })
        const statusCallsAfterMount = status.mock.calls.length

        // Unrelated session events must not trigger quota or status refresh.
        fakeNow = now + 11_000
        currentQuota = { fetchedAt: fakeNow, percent: 65 }
        const quotaCallsBeforeUnrelated = quotaGet.mock.calls.length
        h.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-other" } })
        h.emit("session.execution.succeeded", { type: "session.execution.succeeded", data: { sessionID: "sess-other" } })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(quotaCallsBeforeUnrelated)
        expect(status).toHaveBeenCalledTimes(statusCallsAfterMount)

        // Child discovered via ctx.data.session.family refreshes footer quota on step end.
        h.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-child-family" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-parent", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 65%")
        })
        expect(status).toHaveBeenCalledTimes(statusCallsAfterMount)

        // Nested child discovered via session.created parentID chain refreshes footer quota on completion.
        h.emit("session.created", { type: "session.created", data: { sessionID: "sess-child-created", parentID: "sess-parent" } })
        h.emit("session.created", { type: "session.created", data: { sessionID: "sess-grandchild", parentID: "sess-child-created" } })
        fakeNow = now + 22_000
        currentQuota = { fetchedAt: fakeNow, percent: 50 }
        h.emit("session.execution.succeeded", { type: "session.execution.succeeded", data: { sessionID: "sess-grandchild" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-parent", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 50%")
        })
        expect(status).toHaveBeenCalledTimes(statusCallsAfterMount)

        // Mid-turn events inside a single long agy turn refresh quota every >= 10s without polling status.
        fakeNow = now + 33_000
        currentQuota = { fetchedAt: fakeNow, percent: 44 }
        h.emit("session.usage.updated", { type: "session.usage.updated", data: { sessionID: "sess-parent" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-parent", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 44%")
        })
        fakeNow = now + 44_000
        currentQuota = { fetchedAt: fakeNow, percent: 39 }
        h.emit("session.tool.success", { type: "session.tool.success", data: { sessionID: "sess-parent" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-parent", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 39%")
        })
        fakeNow = now + 55_000
        currentQuota = { fetchedAt: fakeNow, percent: 31 }
        h.emit("session.tool.failed", { type: "session.tool.failed", data: { sessionID: "sess-child-family" } })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-parent", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 31%")
        })
        expect(status).toHaveBeenCalledTimes(statusCallsAfterMount)

        // Sub-10s mid-turn/child events are throttled by FOOTER_QUOTA_TTL_MS.
        fakeNow = now + 60_000
        currentQuota = { fetchedAt: fakeNow, percent: 25 }
        const callsBeforeThrottle = quotaGet.mock.calls.length
        h.emit("session.usage.updated", { type: "session.usage.updated", data: { sessionID: "sess-parent" } })
        h.emit("session.tool.success", { type: "session.tool.success", data: { sessionID: "sess-child-family" } })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(callsBeforeThrottle)

        // Parent chain deeper than MAX_PARENT_DEPTH (8) and cycles must not match or loop.
        let prev = "sess-parent"
        for (let i = 1; i <= 9; i++) {
          const next = `sess-depth-${i}`
          h.emit("session.created", { type: "session.created", data: { sessionID: next, parentID: prev } })
          prev = next
        }
        h.emit("session.created", { type: "session.created", data: { sessionID: "sess-cycle-a", parentID: "sess-cycle-b" } })
        h.emit("session.created", { type: "session.created", data: { sessionID: "sess-cycle-b", parentID: "sess-cycle-a" } })
        fakeNow = now + 70_000
        currentQuota = { fetchedAt: fakeNow, percent: 15 }
        h.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-depth-9" } })
        h.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-cycle-a" } })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(callsBeforeThrottle)
        dispose()
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("ignores empty or undefined session root() matches and honors non-empty shared root()", async () => {
    let fakeNow = now
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      let currentQuota = { fetchedAt: now, percent: 80 }
      const quotaGet = vi.fn().mockImplementation(async () => ({
        ok: true,
        accountID: UUID_A,
        fetchedAt: currentQuota.fetchedAt,
        buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: currentQuota.percent }],
      }))
      const h = host({
        route: { type: "session", sessionID: "sess-active" },
        width: 120,
        model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
        sessionRoot: (id) => {
          if (id === "sess-shared-child") return "sess-active"
          if (id === "sess-empty-root") return ""
          return id === "sess-active" ? "" : ""
        },
        rpc: {
          status: vi.fn().mockResolvedValue({
            accountCount: 1,
            activeAccount: account(UUID_A, { currentDefault: true }),
            defaultAccount: account(UUID_A, { currentDefault: true }),
            login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
          }),
          quotaGet,
        },
      })
      const promptClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]
      await createRoot(async (dispose) => {
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-active", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 80%")
        })
        const before = quotaGet.mock.calls.length
        fakeNow = now + 15_000
        currentQuota = { fetchedAt: fakeNow, percent: 40 }
        // Both return "" -> must NOT be treated as same family.
        h.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-empty-root" } })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(before)
        dispose()
      })

      // Non-empty matching root refreshes footer quota.
      fakeNow = now
      currentQuota = { fetchedAt: now, percent: 80 }
      const hMatch = host({
        route: { type: "session", sessionID: "sess-active" },
        width: 120,
        model: { providerID: "antigravity-provider", modelID: "gemini-helium" },
        sessionRoot: (id) => (id === "sess-active" || id === "sess-shared-child" ? "root-1" : "root-other"),
        rpc: {
          status: vi.fn().mockResolvedValue({
            accountCount: 1,
            activeAccount: account(UUID_A, { currentDefault: true }),
            defaultAccount: account(UUID_A, { currentDefault: true }),
            login: { signedIn: true, message: "ok", accountEmail: "alice@example.com" },
          }),
          quotaGet,
        },
      })
      const matchClaim = hMatch.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] => call[0].append === "prompt.footer.status")?.[0]
      await createRoot(async (dispose) => {
        await vi.waitFor(() => {
          expect(renderedText(matchClaim!.render({ sessionID: "sess-active", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 80%")
        })
        const before = quotaGet.mock.calls.length
        fakeNow = now + 15_000
        currentQuota = { fetchedAt: fakeNow, percent: 42 }
        hMatch.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-other" } })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(before)
        hMatch.emit("session.step.ended", { type: "session.step.ended", data: { sessionID: "sess-shared-child" } })
        await vi.waitFor(() => {
          expect(renderedText(matchClaim!.render({ sessionID: "sess-active", mode: "normal", showDetails: false }))).toBe("ag: alice@example.com · 1w 42%")
        })
        dispose()
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("refreshes /auth status on non-ACP models including after onStateChanged and keeps footer hidden", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      model: { providerID: "openai", modelID: "gpt-5" },
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ accountCount: 1, defaultAccount: account("system"), login: { signedIn: false, message: "not signed in" } })
          .mockResolvedValueOnce({ accountCount: 2, defaultAccount: account("work"), login: { signedIn: true, message: "ok", accountEmail: "work@example.com" } }),
        accounts: vi.fn().mockResolvedValueOnce({ accounts: [account("system"), account("work")] }),
        accountSetDefault: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    const reg = h.getRegistration()!
    await vi.waitFor(() => {
      expect(reg.auth?.status()).toEqual({ connected: false, summary: "system · signed out", attention: "warning" })
    })
    const homeClaim = h.ui.slot.mock.calls.find((call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] => call[0].append === "home.footer.status")?.[0]
    await createRoot(async (dispose) => {
      expect(homeClaim!.render({})).toBeFalsy()
      dispose()
    })
    h.ui.dialogSteps.push(
      { kind: "click", label: "work" },
      { kind: "click", label: "Set default" },
      { kind: "close" },
      { kind: "close" },
    )
    await reg.auth!.run()
    await vi.waitFor(() => {
      expect(reg.auth?.status()).toEqual({ connected: true, summary: "work@example.com" })
    })
  })
})

describe("experimental.providerUi error handling and stock session.created fallback", () => {
  it("throws on profile-benched (keeping pending) and clears+throws on profile-not-found", async () => {
    const h = host({
      withProviderUi: true,
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 2, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account("system"), account("work")] }),
        accountLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        accountSelect: vi.fn()
          .mockResolvedValueOnce({ ok: false, code: "profile-benched", message: "account work is benched" })
          .mockResolvedValueOnce({ ok: false, code: "profile-not-found", message: "account work not found" }),
      },
    })
    const reg = h.getRegistration()!
    await expect(reg.onSessionCreated!({ sessionID: "sess-1", model: { providerID: "antigravity-provider", modelID: "gemini-helium" } })).rejects.toThrow("account work is benched")
    expect(h.pendingState.pendingProfileID).toBe("work")
    await expect(reg.onSessionCreated!({ sessionID: "sess-2", model: { providerID: "antigravity-provider", modelID: "gemini-helium" } })).rejects.toThrow("account work not found")
    expect(h.pendingState.pendingProfileID).toBeUndefined()
  })

  it("ignores child sessions (parentID set) on stock session.created fallback", async () => {
    const h = host({
      withProviderUi: false,
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 2, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account("system"), account("work")] }),
        accountLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        accountSelect: vi.fn(),
      },
    })
    h.emit("session.created", {
      type: "session.created",
      data: { sessionID: "sess-child", parentID: "sess-parent", model: { providerID: "antigravity-provider", modelID: "gemini-helium" } },
    })
    await Promise.resolve()
    expect(h.rpc.accountSelect).not.toHaveBeenCalled()
    expect(h.pendingState.pendingProfileID).toBe("work")
  })

  it("binds pending account on ACP session.created, emits race toast when hadStoredSession is true, and ignores non-ACP", async () => {
    const h = host({
      withProviderUi: false,
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 2, defaultAccount: account("system"), login: { signedIn: true, message: "ok" } }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account("system"), account("work")] }),
        accountLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system", hadStoredSession: true }),
      },
    })
    h.emit("session.created", { type: "session.created", data: { sessionID: "sess-other", model: { providerID: "openai", modelID: "gpt-5" } } })
    expect(h.rpc.accountSelect).not.toHaveBeenCalled()
    expect(h.pendingState.pendingProfileID).toBe("work")

    h.emit("session.created", { type: "session.created", data: { sessionID: "sess-acp", model: { providerID: "antigravity-provider", modelID: "gemini-helium" } } })
    await vi.waitFor(() => {
      expect(h.rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-acp", accountID: "work" })
      expect(h.pendingState.pendingProfileID).toBeUndefined()
    })
    expect(findCall(h.ui.toast.show, (o) => ((o as { message?: string }).message?.includes("Turn 1 started") ?? false) && (o as { variant?: string }).variant === "info")).toBeDefined()
  })
})

describe("per-account filterModel narrowing and auto-fallback warning paths", () => {
  const freeTierCatalog = {
    ok: true,
    accountID: "free-tier",
    available: true,
    models: [
      { modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "medium", "high"] },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", tiers: ["low", "medium", "high"] },
    ],
    wireModelIds: [
      "gemini-helium-low",
      "gemini-helium-medium",
      "gemini-helium-high",
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
    ],
    fetchedAt: now,
  }

  it("hides unsupported models for active session account, deduplicates lookups, and fails open on mismatched sessionID or non-ACP", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "session", sessionID: "sess-free" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 2,
          activeAccount: account("free-tier"),
          defaultAccount: account("pro"),
          login: { signedIn: true, message: "ok" },
        }),
        accountModels: vi.fn().mockResolvedValue(freeTierCatalog),
      },
    })
    const reg = h.getRegistration()!
    expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-4-neon", sessionID: "sess-free" })).toBe(true)

    await vi.waitFor(() => {
      expect(h.rpc.accountModels).toHaveBeenCalledWith({ accountID: "free-tier" })
      expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-4-neon", sessionID: "sess-free" })).toBe(false)
    })
    expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-helium", sessionID: "sess-free" })).toBe(true)
    expect(reg.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-4-neon", sessionID: "sess-other" })).toBe(true)
    expect(reg.filterModel!({ providerID: "openai", modelID: "gpt-5", sessionID: "sess-free" })).toBe(true)
    expect(h.rpc.accountModels).toHaveBeenCalledTimes(1)
  })

  it("filters by pending account on Home and fails open when accountModels reports available: false", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      initialPendingProfileID: "free-tier",
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro"), account("free-tier")] }),
        accountLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        accountModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    await vi.waitFor(() => {
      expect(h.getRegistration()!.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-4-neon" })).toBe(false)
    })
    expect(h.getRegistration()!.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-helium" })).toBe(true)

    const unavailable = host({
      withProviderUi: true,
      route: { type: "home" },
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("signed-out"), login: { signedIn: false, message: "not signed in" } }),
        accountModels: vi.fn().mockResolvedValueOnce({ ok: false, accountID: "signed-out", available: false, models: [], wireModelIds: [], fetchedAt: now, error: "signed out" }),
      },
    })
    await vi.waitFor(() => {
      expect(unavailable.rpc.accountModels).toHaveBeenCalledWith({ accountID: "signed-out" })
    })
    expect(unavailable.getRegistration()!.filterModel!({ providerID: "antigravity-provider", modelID: "gemini-4-neon" })).toBe(true)
  })

  it("leaves compatible model untouched, warns without ui.model.set or when set returns false, and fails open on reject", async () => {
    const compat = makeContext({
      withModelSet: true,
      model: { providerID: "antigravity-provider", modelID: "gemini-helium", variant: "high" },
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro"), account("free-tier")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        accountModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    compat.ui.dialogSteps.push(
      { kind: "click", label: "free-tier" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(compat.ctx)
    expect(compat.ui.model.set).not.toHaveBeenCalled()

    const noSet = makeContext({
      withModelSet: false,
      model: { providerID: "antigravity-provider", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro"), account("free-tier")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        accountModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    noSet.ui.dialogSteps.push(
      { kind: "click", label: "free-tier" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(noSet.ctx)
    expect(findCall(noSet.ui.toast.show, (o) => (o as { variant?: string }).variant === "warning" && ((o as { message?: string }).message?.includes("gemini-helium#high") ?? false))).toBeDefined()

    const setFalse = makeContext({
      withModelSet: true,
      model: { providerID: "antigravity-provider", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro"), account("free-tier")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        accountModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    setFalse.ui.model.set!.mockReturnValueOnce(false)
    setFalse.ui.dialogSteps.push(
      { kind: "click", label: "free-tier" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(setFalse.ctx)
    expect(findCall(setFalse.ui.toast.show, (o) => (o as { variant?: string }).variant === "warning")).toBeDefined()

    const rejected = makeContext({
      withModelSet: true,
      model: { providerID: "antigravity-provider", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro"), account("free-tier")] }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        accountModels: vi.fn().mockRejectedValueOnce(new Error("probe timeout")),
      },
    })
    rejected.ui.dialogSteps.push(
      { kind: "click", label: "free-tier" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
    )
    await showAccounts(rejected.ctx)
    expect(rejected.ui.model.set).not.toHaveBeenCalled()
    expect(rejected.ui.dialog.alert).not.toHaveBeenCalled()
  })

  it("auto-switches model when queueing an incompatible pending account on Home", async () => {
    const h = host({
      withProviderUi: true,
      withModelSet: true,
      route: { type: "home" },
      model: { providerID: "antigravity-provider", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 2, defaultAccount: account("pro"), login: { signedIn: true, message: "ok" } }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro"), account("free-tier")] }),
        accountLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        accountModels: vi.fn().mockResolvedValue(freeTierCatalog),
      },
    })
    h.ui.dialogSteps.push({ kind: "click", label: "free-tier" })
    const switcher = h.commands.find((c) => c.id === "antigravity.profile.switch")
    await switcher!.run!()
    expect(h.pendingState.pendingProfileID).toBe("free-tier")
    expect(h.ui.model.set).toHaveBeenCalledWith(
      { providerID: "antigravity-provider", modelID: "gemini-helium", variant: "high" },
      { recent: true },
    )
  })

  it("registers reactive sessionCacheState with snapshot hydration, push events, sequence guard, and reconnect resync", async () => {
    let emitCacheEvent:
      | ((event: { data: { updates: Array<{ sessionID: string; state: "warm" | "cold" | "unknown"; reason?: string }> } }) => void)
      | undefined
    let resolveLateSnapshot!: (value: { sessionID: string; state: "warm" }) => void
    const snapshotCalls: string[] = []
    const sessionCacheStateMock = vi.fn().mockImplementation((input: { sessionID: string }) => {
      snapshotCalls.push(input.sessionID)
      if (snapshotCalls.length === 1) {
        return new Promise<{ sessionID: string; state: "warm" }>((resolve) => {
          resolveLateSnapshot = resolve
        })
      }
      return Promise.resolve({ sessionID: input.sessionID, state: "cold", reason: "restart" })
    })
    const h = host({
      withProviderUi: true,
      route: { type: "session", sessionID: "ses_live" },
      rpc: {
        status: vi.fn().mockResolvedValue({ accountCount: 1, defaultAccount: account("pro"), login: { signedIn: true, message: "ok" } }),
        accounts: vi.fn().mockResolvedValue({ accounts: [account("pro")] }),
        sessionCacheState: sessionCacheStateMock,
        events: {
          on: vi.fn().mockImplementation((name: string, handler: typeof emitCacheEvent) => {
            if (name === "sessionCacheStateChanged") emitCacheEvent = handler
            return () => {}
          }),
          subscribe: vi.fn(),
        },
      } as Partial<RpcClient<typeof AntigravityDashboardRpc>>,
    })
    const reg = h.getRegistration()!
    expect(reg.sessionCacheState).toBeDefined()

    // First read kicks off snapshot fetch and returns undefined until resolved.
    expect(reg.sessionCacheState!("ses_live")).toBeUndefined()
    expect(snapshotCalls).toEqual(["ses_live"])

    // Push event arrives before the first snapshot resolves; stale reply must lose.
    emitCacheEvent?.({ data: { updates: [{ sessionID: "ses_live", state: "cold", reason: "ttl" }] } })
    expect(reg.sessionCacheState!("ses_live")).toEqual({ state: "cold", reason: "ttl" })

    resolveLateSnapshot({ sessionID: "ses_live", state: "warm" })
    await Promise.resolve()
    await Promise.resolve()
    expect(reg.sessionCacheState!("ses_live")).toEqual({ state: "cold", reason: "ttl" })

    // Reconnect re-fetches active session snapshot.
    h.emit("server.connected", {})
    await Promise.resolve()
    await Promise.resolve()
    expect(snapshotCalls).toEqual(["ses_live", "ses_live"])
    expect(reg.sessionCacheState!("ses_live")).toEqual({ state: "cold", reason: "restart" })
  })

  it("keeps per-session footer email and quota intact across tab switches with slow non-default status responses", async () => {
    let resolveNonDefault!: (value: unknown) => void
    const statusMock = vi.fn().mockImplementation((input?: { sessionID?: string }) => {
      if (input?.sessionID === "ses_non_default") {
        return new Promise((resolve) => {
          resolveNonDefault = resolve
        })
      }
      return Promise.resolve({
        accountCount: 2,
        defaultAccount: { ...account("default-acc"), accountEmail: "default@example.com" },
        login: { signedIn: true, message: "ok", accountEmail: "default@example.com" },
      })
    })
    const quotaMock = vi.fn().mockImplementation((input: { accountID: string }) =>
      Promise.resolve({
        ok: true,
        accountID: input.accountID,
        fetchedAt: Date.now(),
        buckets: [
          {
            label: "5h",
            group: "Gemini Models",
            window: "5h",
            remainingPercent: input.accountID === "non-default" ? 42 : 88,
          },
        ],
      }),
    )

    const h = host({
      route: { type: "session", sessionID: "ses_default" },
      model: { providerID: "antigravity-provider", modelID: "gemini-4-neon" },
      rpc: {
        status: statusMock,
        quotaGet: quotaMock,
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      const renderSlot = (sessionID: string) =>
        renderedText(promptClaim!.render({ sessionID, mode: "normal", showDetails: false }))

      await vi.waitFor(() => {
        expect(renderSlot("ses_default")).toContain("default@example.com")
      })

      // Switch to non-default session tab while its rpc.status is slow.
      h.ui.router.current.mockReturnValue({ type: "session", sessionID: "ses_non_default" })
      expect(renderSlot("ses_non_default")).toBe("")
      await vi.waitFor(() => {
        expect(statusMock).toHaveBeenCalledWith({ sessionID: "ses_non_default" })
      })

      // Switch back to ses_default before ses_non_default resolves: cached email stays visible immediately.
      h.ui.router.current.mockReturnValue({ type: "session", sessionID: "ses_default" })
      expect(renderSlot("ses_default")).toContain("default@example.com")

      // Slow ses_non_default response lands while user is viewing ses_default: must NOT clobber ses_default!
      resolveNonDefault({
        accountCount: 2,
        activeAccount: { ...account("non-default"), currentDefault: false, accountEmail: "alt@example.com" },
        defaultAccount: { ...account("default-acc"), accountEmail: "default@example.com" },
        login: { signedIn: true, message: "ok", accountEmail: "alt@example.com" },
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(renderSlot("ses_default")).toContain("default@example.com")

      // Switching back to ses_non_default immediately shows alt@example.com + 42% quota without blanking out.
      h.ui.router.current.mockReturnValue({ type: "session", sessionID: "ses_non_default" })
      await vi.waitFor(() => {
        const text = renderSlot("ses_non_default")
        expect(text).toContain("alt@example.com")
        expect(text).toContain("42%")
      })
      dispose()
    })
  })

  it("retries non-default account footer quota after a transient quotaGet failure", async () => {
    vi.useFakeTimers()
    try {
      const quotaMock = vi.fn()
        .mockResolvedValueOnce({ ok: false, message: "transient failure" })
        .mockResolvedValueOnce({
          ok: true,
          accountID: "alt-acc",
          fetchedAt: Date.now() + 20_000,
          buckets: [
            {
              label: "5h",
              group: "Gemini Models",
              window: "5h",
              remainingPercent: 73,
            },
          ],
        })

      const h = host({
        route: { type: "session", sessionID: "ses_retry" },
        model: { providerID: "antigravity-provider", modelID: "gemini-4-neon" },
        rpc: {
          status: vi.fn().mockResolvedValue({
            accountCount: 2,
            activeAccount: { ...account("alt-acc"), currentDefault: false, accountEmail: "alt@example.com" },
            defaultAccount: { ...account("default-acc"), accountEmail: "default@example.com" },
            login: { signedIn: true, message: "ok", accountEmail: "alt@example.com" },
          }),
          quotaGet: quotaMock,
        },
      })
      const promptClaim = h.ui.slot.mock.calls.find(
        (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
          call[0].append === "prompt.footer.status",
      )?.[0]

      await createRoot(async (dispose) => {
        const renderSlot = () =>
          renderedText(promptClaim!.render({ sessionID: "ses_retry", mode: "normal", showDetails: false }))

        await vi.advanceTimersByTimeAsync(10)
        expect(quotaMock).toHaveBeenCalledTimes(1)
        expect(renderSlot()).toContain("alt@example.com")
        expect(renderSlot()).not.toContain("73%")

        // Before retry cooldown (15s), quotaGet is not spammed.
        h.emit("session.usage.updated", { data: { sessionID: "ses_retry" } })
        await vi.advanceTimersByTimeAsync(5_000)
        expect(quotaMock).toHaveBeenCalledTimes(1)

        // After cooldown expires, quotaGet retries and restores the quota display.
        await vi.advanceTimersByTimeAsync(11_000)
        h.emit("session.usage.updated", { data: { sessionID: "ses_retry" } })
        await vi.advanceTimersByTimeAsync(10)
        expect(quotaMock).toHaveBeenCalledTimes(2)
        expect(renderSlot()).toContain("73%")
        dispose()
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
