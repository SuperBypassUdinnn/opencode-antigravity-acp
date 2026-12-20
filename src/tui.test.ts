import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer } from "@opencode/plugin/tui/context"
import { AntigravityTuiPlugin } from "./tui.ts"

async function host() {
  let layer: KeymapLayer | undefined
  const ctx = {
    client: { rpc: () => ({}) },
    location: { directory: "/tmp/menu-test" },
    ui: { dialog: { select: vi.fn(), alert: vi.fn(), confirm: vi.fn(), prompt: vi.fn() }, toast: { show: vi.fn() } },
    keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
  } as unknown as Plugin.Context
  await AntigravityTuiPlugin.setup(ctx)
  const command = layer?.commands?.[0]
  if (!command) throw new Error("Command was not registered")
  return { command }
}

describe("Antigravity TUI ACP-only shell", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("registers /antigravity with alias /ag", async () => {
    const result = await host()
    expect(result.command.slash).toEqual({ name: "antigravity", aliases: ["ag"] })
  })
})
