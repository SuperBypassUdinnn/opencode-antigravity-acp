import type { Plugin } from "@opencode/plugin/tui"

// Thin ACP-only TUI command shell. Later tasks rebuild the config/profiles/
// dashboard body. This registration keeps the slash command surface stable.
export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-auth",
  setup(ctx: Plugin.Context) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "antigravity.accounts", title: "Antigravity accounts", group: "Antigravity",
        palette: true,
        slash: { name: "antigravity", aliases: ["ag"] },
        run: async () => undefined,
      }],
    }))
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
