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
 */

export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-acp",
  setup(ctx) {
    const rpc: RpcClient<typeof AntigravityDashboardRpc> = ctx.client.rpc(AntigravityDashboardRpc)
    const location = ctx.location === undefined ? { directory: "" } : { directory: ctx.location.directory }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "antigravity.dashboard",
        title: "Antigravity profile dashboard",
        group: "Antigravity",
        palette: true,
        slash: { name: "antigravity", aliases: ["ag"] },
        run: async () => {
          const context: DashboardContext = { rpc, ui: ctx.ui, location, currentSessionID: undefined }
          await showDashboard(context)
        },
      }],
    }))
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
