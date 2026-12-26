// Purpose: /antigravity (alias /ag) TUI plugin that builds the dashboard context from the host and dispatches to panel actions in src/tui/panels.ts.
// Data & Logic Flow: AntigravityTuiPlugin.setup registers a global keymap command whose handler resolves the session id from ctx.ui.router.current and runs showDashboard over the injected DashboardContext.
// Key Components: AntigravityTuiPlugin, DashboardContext, AntigravityDashboardRpc, showDashboard

import type { Plugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client"
import { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import { showDashboard, type DashboardContext } from "./tui/panels"

/**
 * `/antigravity` (alias `/ag`) TUI plugin: the agy-only profile dashboard.
 *
 * Plugin id is `opencode-antigravity-acp`. The command handler builds the
 * injected dashboard context from the host (`ctx.client.rpc`, `ctx.ui`,
 * `ctx.location`) and hands it to the panel actions in src/tui/panels.ts,
 * which call dashboard RPC methods only.
 *
 * The active session id is resolved from `ctx.ui.router.current()` when the
 * command runs (TUI dashboard contract C-17): on a session route the panels
 * operate on that session's profile, elsewhere on the default profile.
 */

export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-acp",
  setup(ctx) {
    const rpc: RpcClient<typeof AntigravityDashboardRpc> = ctx.client.rpc(AntigravityDashboardRpc)
    const location = ctx.location === undefined ? { directory: "" } : { directory: ctx.location.directory }

    const currentSessionID = () => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "antigravity.dashboard",
        title: "Antigravity profile dashboard",
        group: "Antigravity",
        palette: true,
        slash: { name: "antigravity", aliases: ["ag"] },
        run: async () => {
          const context: DashboardContext = { rpc, ui: ctx.ui, location, currentSessionID: currentSessionID() }
          await showDashboard(context)
        },
      }],
    }))
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
