/**
 * Page registry for the `/antigravity` TUI plugin.
 *
 * The dashboard is routed, not modal: `/antigravity` opens the plugin route
 * page named `dashboard`, whose vertical `ui.dialog.select` menu navigates to
 * one area page each. This module is pure host-contract data and helpers: no
 * JSX, no RPC, no dialogs. It is the contract asserted by the registry tests.
 */

import type { RpcClient } from "@opencode/client"
import type { Keymap, Page, UI } from "@opencode/plugin/tui/context"
import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { DashboardContext } from "./panels"

/** Page names registered by this plugin. `dashboard` is the menu page; the
 * rest are the six area pages navigated to from the menu. */
export type DashboardPageName = "dashboard" | "status" | "profiles" | "quota" | "settings" | "doctor" | "migrate"

export type DashboardArea = Exclude<DashboardPageName, "dashboard">

/** The six dashboard areas in menu display order. The labels and order below
 * are the contract asserted by the registry tests. */
export const DASHBOARD_AREAS: ReadonlyArray<{ id: DashboardArea; label: string; description: string }> = [
  { id: "status", label: "Status", description: "Session profile, default profile, runtime, login, and bench state" },
  { id: "profiles", label: "Profiles", description: "Create, select, set default, login, retry after review, and delete profiles" },
  { id: "quota", label: "Quota", description: "On-demand agy usage with a 60-second cache and manual refresh" },
  { id: "settings", label: "Settings", description: "Editable registry keys with provenance, validation, and risky-save confirmation" },
  { id: "doctor", label: "Doctor", description: "Plugin diagnostics with copy-only commands and links to Settings/Migrate" },
  { id: "migrate", label: "Migrate", description: "Rewrite user config as v2 with backup and removed-key report" },
]

/** Name of the routed menu page opened by `/antigravity` and `/ag`. */
export const DASHBOARD_MENU_PAGE: DashboardPageName = "dashboard"

export const DASHBOARD_MENU_TITLE = "Antigravity profile dashboard"

/** Menu options for the vertical `ui.dialog.select` on the dashboard page. */
export function menuOptions(): Array<{ title: string; value: DashboardArea; description: string }> {
  return DASHBOARD_AREAS.map((area) => ({ title: area.label, value: area.id, description: area.description }))
}

/** The narrow host surface every dashboard page and flow runs over. `keymap`
 * is a top-level host capability (Context.keymap), not part of UI. */
export interface DashboardEnv {
  readonly rpc: RpcClient<typeof AntigravityDashboardRpc>
  readonly ui: Pick<UI, "dialog" | "toast" | "router">
  readonly keymap: Keymap
  readonly location: { readonly directory: string }
  readonly currentSessionID?: string
  readonly now?: () => number
}

/** Narrows the env to the dialog/toast surface the panel flows use. */
export function dashboardContext(env: DashboardEnv): DashboardContext {
  return {
    rpc: env.rpc,
    ui: env.ui,
    location: env.location,
    currentSessionID: env.currentSessionID,
    now: env.now,
  }
}

/** Registers every page and returns one disposer that unregisters them all. */
export function registerDashboardPages(router: UI["router"], pages: ReadonlyArray<Page>): () => void {
  const disposers = pages.map((page) => router.register(page))
  return () => {
    for (const dispose of disposers) dispose()
  }
}
