/**
 * Page registry tests: the routed page contract for the /antigravity TUI.
 *
 * Covers the six dashboard areas with their exact labels and order, the menu
 * options derived from them, the env-to-context narrowing, and page
 * registration with a combined disposer. Pure module: no JSX, no host.
 */

import { describe, expect, it, vi } from "vitest"

import type { Page } from "@opencode/plugin/tui/context"
import {
  DASHBOARD_AREAS,
  DASHBOARD_MENU_PAGE,
  DASHBOARD_MENU_TITLE,
  dashboardContext,
  menuOptions,
  registerDashboardPages,
  type DashboardEnv,
} from "./registry"

describe("DASHBOARD_AREAS", () => {
  it("has six areas in the contracted order with exact labels", () => {
    expect(DASHBOARD_AREAS).toHaveLength(6)
    expect(DASHBOARD_AREAS.map((area) => area.id)).toEqual([
      "status",
      "profiles",
      "quota",
      "settings",
      "doctor",
      "migrate",
    ])
    expect(DASHBOARD_AREAS.map((area) => area.label)).toEqual([
      "Status",
      "Profiles",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
    ])
    for (const area of DASHBOARD_AREAS) {
      expect(typeof area.description).toBe("string")
      expect(area.description.length).toBeGreaterThan(0)
    }
  })
})

describe("menu options", () => {
  it("maps the areas to ui.dialog.select options in display order", () => {
    const options = menuOptions()
    expect(options.map((option) => option.value)).toEqual(DASHBOARD_AREAS.map((area) => area.id))
    expect(options.map((option) => option.title)).toEqual(DASHBOARD_AREAS.map((area) => area.label))
    expect(options.every((option) => option.description.length > 0)).toBe(true)
  })

  it("keeps the menu page constant separate from the area pages", () => {
    expect(DASHBOARD_MENU_PAGE).toBe("dashboard")
    expect(DASHBOARD_AREAS.map((area) => area.id)).not.toContain(DASHBOARD_MENU_PAGE)
    expect(typeof DASHBOARD_MENU_TITLE).toBe("string")
    expect(DASHBOARD_MENU_TITLE).toContain("Antigravity")
  })
})

describe("dashboardContext", () => {
  it("narrows the env to the dialog/toast surface the flows use", () => {
    const env: DashboardEnv = {
      rpc: {} as DashboardEnv["rpc"],
      ui: { dialog: {}, toast: {}, router: {} } as unknown as DashboardEnv["ui"],
      keymap: {} as unknown as DashboardEnv["keymap"],
      location: { directory: "/tmp/env-test" },
      currentSessionID: "sess-9",
      now: () => 7,
    }
    const ctx = dashboardContext(env)
    expect(ctx.rpc).toBe(env.rpc)
    expect(ctx.ui).toBe(env.ui)
    expect(ctx.location).toEqual({ directory: "/tmp/env-test" })
    expect(ctx.currentSessionID).toBe("sess-9")
    expect(ctx.now?.()).toBe(7)
  })
})

describe("registerDashboardPages", () => {
  it("registers every page and returns one disposer that unregisters them all", () => {
    const pages: Page[] = [
      { name: "dashboard", render: () => null as never },
      { name: "status", render: () => null as never },
    ]
    const disposers = [vi.fn(), vi.fn()]
    let call = 0
    const router = {
      register: vi.fn(() => {
        const dispose = disposers[call]
        call += 1
        return dispose ?? vi.fn()
      }),
    } as unknown as Parameters<typeof registerDashboardPages>[0]

    const dispose = registerDashboardPages(router, pages)

    expect(router.register).toHaveBeenCalledTimes(2)
    expect(router.register).toHaveBeenNthCalledWith(1, pages[0])
    expect(router.register).toHaveBeenNthCalledWith(2, pages[1])
    expect(disposers[0]).not.toHaveBeenCalled()
    expect(disposers[1]).not.toHaveBeenCalled()

    dispose()
    expect(disposers[0]).toHaveBeenCalledTimes(1)
    expect(disposers[1]).toHaveBeenCalledTimes(1)
  })
})
