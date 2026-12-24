/**
 * TUI plugin entry tests.
 *
 * The entry wires the routed dashboard: the /antigravity command navigates to
 * the menu page, setup registers every routed page plus the prompt.footer
 * .status slot claim, and the returned cleanup unregisters both. The JSX page
 * and footer modules are mocked: the host renderer they target is not
 * available under vitest (see pages.tsx).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer, Page } from "@opencode/plugin/tui/context"

vi.mock("./tui/pages", () => ({
  createDashboardPages: () => {
    const page = (name: string) => ({ name, render: () => null })
    return {
      dashboard: page("dashboard"),
      status: page("status"),
      profiles: page("profiles"),
      quota: page("quota"),
      settings: page("settings"),
      doctor: page("doctor"),
      migrate: page("migrate"),
    }
  },
}))

vi.mock("./tui/footer", () => ({
  notifyStatusChanged: () => undefined,
  createFooterClaim: () => ({
    append: "prompt.footer.status",
    render: () => null,
  }),
}))

import { AntigravityTuiPlugin } from "./tui"

const DASHBOARD_PAGE_NAMES = ["dashboard", "status", "profiles", "quota", "settings", "doctor", "migrate"]

interface RouterMock {
  register: Mock
  navigate: Mock
}

async function host(): Promise<{
  ui: {
    dialog: Record<string, Mock>
    toast: { show: Mock }
    router: RouterMock
    slot: Mock
  }
  command: NonNullable<KeymapLayer["commands"]>[number] | undefined
  cleanup: (() => void) | undefined
}> {
  const rpc = {} as Record<string, Mock>

  const ui = {
    dialog: {},
    toast: { show: vi.fn() },
    router: { register: vi.fn(), navigate: vi.fn() },
    slot: vi.fn(),
  }
  ui.router.register.mockImplementation(() => vi.fn())
  ui.slot.mockImplementation(() => vi.fn())

  let layer: KeymapLayer | undefined
  const ctx = {
    client: { rpc: () => rpc } as unknown as Plugin.Context["client"],
    location: { directory: "/tmp/entry-test" },
    ui: ui as unknown as Plugin.Context["ui"],
    keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
  } as unknown as Plugin.Context

  const cleanup = ((await AntigravityTuiPlugin.setup(ctx)) as (() => void) | undefined) ?? undefined
  const command = layer?.commands?.[0]
  return { ui, command, cleanup }
}

describe("AntigravityTuiPlugin entry", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("registers the plugin with id opencode-antigravity-acp", () => {
    expect(AntigravityTuiPlugin.id).toBe("opencode-antigravity-acp")
    expect(typeof AntigravityTuiPlugin.setup).toBe("function")
  })

  it("registers /antigravity with alias /ag", async () => {
    const { command } = await host()
    expect(command).toBeDefined()
    expect(command?.id).toBe("antigravity.dashboard")
    expect(command?.slash).toEqual({ name: "antigravity", aliases: ["ag"] })
  })

  it("navigates to the routed dashboard menu page when the command runs", async () => {
    const { ui, command } = await host()
    expect(command).toBeDefined()
    command?.run()

    expect(ui.router.navigate).toHaveBeenCalledTimes(1)
    expect(ui.router.navigate).toHaveBeenCalledWith({ type: "plugin", name: "dashboard" })
  })

  it("registers every routed page and claims the prompt.footer.status slot", async () => {
    const { ui } = await host()

    const registeredNames = ui.router.register.mock.calls.map((call) => (call[0] as Page).name)
    expect(registeredNames).toEqual(DASHBOARD_PAGE_NAMES)
    for (const call of ui.router.register.mock.calls) {
      const page = call[0] as Page
      expect(typeof page.render).toBe("function")
    }

    expect(ui.slot).toHaveBeenCalledTimes(1)
    const claim = ui.slot.mock.calls[0]?.[0] as { append?: string; render?: unknown }
    expect(claim.append).toBe("prompt.footer.status")
    expect(typeof claim.render).toBe("function")
  })

  it("cleanup unregisters every page and releases the slot claim", async () => {
    const { ui, cleanup } = await host()
    const pageDisposers: Mock[] = ui.router.register.mock.results.map((result) => result.value as Mock)
    const slotDisposer: Mock = ui.slot.mock.results[0]?.value as Mock
    expect(pageDisposers).toHaveLength(DASHBOARD_PAGE_NAMES.length)
    expect(slotDisposer).toBeDefined()
    for (const dispose of pageDisposers) expect(dispose).not.toHaveBeenCalled()
    expect(slotDisposer).not.toHaveBeenCalled()

    cleanup?.()

    for (const dispose of pageDisposers) expect(dispose).toHaveBeenCalledTimes(1)
    expect(slotDisposer).toHaveBeenCalledTimes(1)
  })
})
