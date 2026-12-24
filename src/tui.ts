import type { Plugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client"
import { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import { DASHBOARD_MENU_PAGE, registerDashboardPages, type DashboardEnv } from "./tui/registry"

/**
 * `/antigravity` (alias `/ag`) TUI plugin: the agy-only profile dashboard.
 *
 * Plugin id is `opencode-antigravity-acp`. The command navigates to the routed
 * dashboard menu page via `ui.router`; the pages in src/tui/pages.tsx render
 * each area and drive the dialog flows in src/tui/panels.ts, which call
 * dashboard RPC methods only. A compact status line is appended to the
 * `prompt.footer.status` slot by src/tui/footer.tsx.
 */

export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-acp",
  setup(ctx) {
    const rpc: RpcClient<typeof AntigravityDashboardRpc> = ctx.client.rpc(AntigravityDashboardRpc)
    const location = ctx.location === undefined ? { directory: "" } : { directory: ctx.location.directory }
    const env: DashboardEnv = { rpc, ui: ctx.ui, keymap: ctx.keymap, location, currentSessionID: undefined }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "antigravity.dashboard",
        title: "Antigravity profile dashboard",
        group: "Antigravity",
        palette: true,
        slash: { name: "antigravity", aliases: ["ag"] },
        run: () => {
          ctx.ui.router.navigate({ type: "plugin", name: DASHBOARD_MENU_PAGE })
        },
      }],
    }))

    // The page modules are JSX-only (the OpenCode TUI host compiles them with
    // the Solid transform). Importing them dynamically keeps the entry
    // importable by plain Node runtimes, which must never parse JSX.
    const registerSurfaces = async (): Promise<() => void> => {
      const [pages, footer] = await Promise.all([import("./tui/pages"), import("./tui/footer")])
      const disposePages = registerDashboardPages(ctx.ui.router, Object.values(pages.createDashboardPages(env)))
      const disposeFooter = ctx.ui.slot(footer.createFooterClaim(env))
      return () => {
        disposeFooter()
        disposePages()
      }
    }
    return registerSurfaces()
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
