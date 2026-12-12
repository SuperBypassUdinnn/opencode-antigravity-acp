import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer } from "@opencode/plugin/tui/context"
import { AntigravityTuiPlugin } from "./tui.ts"

const { startOAuthListenerMock, openBrowserMock, promptMock } = vi.hoisted(() => ({
  startOAuthListenerMock: vi.fn(),
  openBrowserMock: vi.fn(async () => true),
  promptMock: vi.fn(async (): Promise<string | undefined> => undefined),
}))

vi.mock("./plugin/server.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./plugin/server.ts")>(),
  startOAuthListener: startOAuthListenerMock,
}))

vi.mock("./plugin.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./plugin.ts")>(),
  openBrowser: openBrowserMock,
}))

async function host(actions: Array<string | undefined>, confirmed = false, accountOverrides: Record<string, unknown> = {}) {
  let layer: KeymapLayer | undefined
  const account = { id: "account-id", email: "saved@example.test", enabled: true, current: true, verificationRequired: false, lastUsed: 1, connectionIDs: ["native-credential"], ...accountOverrides }
  const rpc = {
    list: vi.fn(async () => [account]), connections: vi.fn(async () => ({ ids: ["native-credential"] })), quotas: vi.fn(async () => ({ report: "Antigravity claude: 84% remaining; resets tomorrow", accounts: [{ id: account.id, email: account.email, disabled: false, report: "Antigravity claude: 84% remaining; resets tomorrow" }] })),
    update: vi.fn(async () => ({ message: "Account updated" })), models: vi.fn(async () => ({ count: 12 })),
    verify: vi.fn(async () => ({ report: "probe", accounts: [{ id: "account-id", email: "saved@example.test", ok: true, message: "Probe passed; flag cleared and account re-enabled." }] })),
  }
  const select = vi.fn(async (_options: { title: string; options: Array<{ title: string; value: string }> }) => actions.shift())
  const alert = vi.fn(async () => undefined)
  const remove = vi.fn(async () => undefined)
  const cancel = vi.fn(async () => undefined)
  const ctx = {
    client: { rpc: () => rpc, credential: { remove }, integration: { oauth: {
      connect: vi.fn(async () => ({ data: { attemptID: "attempt", url: "https://accounts.google.com/o/oauth2/auth?state=test-state", instructions: "Sign in" } })),
      complete: vi.fn(async () => undefined), cancel,
    } } },
    location: { directory: "/tmp/menu-test" },
    ui: { dialog: { select, alert, confirm: async () => confirmed, prompt: promptMock }, toast: { show: vi.fn() } },
    keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
  } as unknown as Plugin.Context
  await AntigravityTuiPlugin.setup(ctx)
  const command = layer?.commands?.[0]
  if (!command) throw new Error("Account menu command was not registered")
  await command.run()
  return { command, rpc, select, alert, remove, cancel, complete: ctx.client.integration.oauth.complete }
}

describe("Antigravity native menu", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("opens from /antigravity, lists saved accounts, and displays quotas", async () => {
    const result = await host(["quotas", undefined])
    expect(result.command.slash).toEqual({ name: "antigravity", aliases: ["ag"] })
    expect(result.select.mock.calls[0]?.[0].options).toContainEqual(expect.objectContaining({ title: "saved@example.test [current]" }))
    expect(result.rpc.list).toHaveBeenCalledTimes(2)
    expect(result.rpc.quotas).toHaveBeenCalledOnce()
    expect(result.alert).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("84% remaining") }))
  })

  it("requires confirmation before deleting an account or its native connection", async () => {
    const cancelled = await host(["account-id", "delete", undefined])
    expect(cancelled.remove).not.toHaveBeenCalled()
    expect(cancelled.rpc.update).not.toHaveBeenCalled()
    const confirmed = await host(["account-id", "delete", undefined], true)
    expect(confirmed.remove).toHaveBeenCalledWith({ credentialID: "native-credential" })
    expect(confirmed.rpc.update).toHaveBeenCalledWith({ id: "account-id", action: "delete" }, expect.any(Object))
    expect(confirmed.remove.mock.invocationCallOrder[0]).toBeLessThan(confirmed.rpc.update.mock.invocationCallOrder[0]!)
  })

  it("cancels the OAuth attempt when the account dialog is dismissed", async () => {
    const result = await host(["add", undefined])
    expect(result.cancel).toHaveBeenCalledWith(expect.objectContaining({ attemptID: "attempt" }))
  })

  it("parks an account from the menu, defaulting the reason server-side", async () => {
    const { rpc, select } = await host(["account-id", "park", undefined, undefined])
    expect(rpc.update).toHaveBeenCalledWith({ id: "account-id", action: "park" }, expect.any(Object))
    const menu = select.mock.calls[0]![0] as { options: Array<{ title: string }> }
    // The menu entry for a parked account would carry the [parked] marker.
    expect(menu.options.some(option => option.title.includes("saved@example.test"))).toBe(true)
  })

  it("unparks a parked account from the menu", async () => {
    const { rpc, select } = await host(["account-id", "unpark", undefined, undefined], false, { parked: true, parkedReason: "prune-candidate" })
    expect(rpc.update).toHaveBeenCalledWith({ id: "account-id", action: "unpark" }, expect.any(Object))
    const accountMenu = select.mock.calls[1]![0] as { options: Array<{ title: string; value: string }> }
    // A parked account is offered unpark, not park.
    expect(accountMenu.options.some(option => option.value === "unpark")).toBe(true)
    expect(accountMenu.options.some(option => option.value === "park")).toBe(false)
  })

  it("verify-all-flagged probes all flagged accounts and shows the report", async () => {
    const { rpc, alert } = await host(["verify-all-flagged", undefined])
    expect(rpc.verify).toHaveBeenCalledWith({}, expect.any(Object))
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ title: "Verification probe" }))
  })

  it("labels parked accounts in the pool list", async () => {
    const { select } = await host([undefined], false, { parked: true, parkedReason: "prune-candidate" })
    const menu = select.mock.calls[0]![0] as { options: Array<{ title: string }> }
    expect(menu.options.some(option => option.title.includes("[parked]"))).toBe(true)
  })

  it("auto-captures the OAuth callback through the local listener", async () => {
    startOAuthListenerMock.mockResolvedValue({
      waitForCallback: async () => new URL("http://localhost:51121/oauth-callback?state=test-state&code=AUTO_CODE"),
      close: async () => {},
    })
    const { complete } = await host(["account-id", "login", undefined, undefined])

    expect(startOAuthListenerMock).toHaveBeenCalledWith({ expectedState: "test-state" })
    expect(openBrowserMock).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?state=test-state")
    // The auto-captured code completes the flow; the manual prompt is untouched.
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ attemptID: "attempt", code: "AUTO_CODE" }))
    expect(promptMock).not.toHaveBeenCalled()
  })

  it("falls back to the manual code prompt when the listener cannot start", async () => {
    startOAuthListenerMock.mockRejectedValue(new Error("EADDRINUSE"))
    promptMock.mockResolvedValue("PASTED_CODE")
    const { complete } = await host(["account-id", "login", undefined, undefined])

    expect(startOAuthListenerMock).toHaveBeenCalled()
    expect(openBrowserMock).not.toHaveBeenCalled()
    expect(promptMock).toHaveBeenCalledWith(expect.objectContaining({
      // The port is held by another surface: the prompt must tell the user the
      // browser may land on an error page whose full address can be pasted.
      description: expect.stringContaining("full address"),
    }))
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ attemptID: "attempt", code: "PASTED_CODE" }))
  })

  it("runs the verify probe only from the verify-flag item, not the quotas item", async () => {
    // The two menu items used to share the value "verify": selecting the
    // probe item ran the quotas flow instead (double-highlight + wrong dialog).
    const { rpc, select } = await host(["account-id", "verify-flag", undefined, undefined])
    const accountMenu = select.mock.calls[1]![0] as { options: Array<{ title: string; value: string }> }
    const values = accountMenu.options.map(option => option.value)
    expect(values.filter(value => value === "verify-flag")).toHaveLength(1)
    expect(values).toContain("verify") // the quotas item keeps its own value
    expect(rpc.verify).toHaveBeenCalledWith({ id: "account-id" }, expect.any(Object))
    expect(rpc.quotas).not.toHaveBeenCalled()
  })

  it("keeps the quotas item wired to the quotas flow", async () => {
    const { rpc } = await host(["account-id", "verify", undefined, undefined])
    expect(rpc.quotas).toHaveBeenCalledWith({ id: "account-id" }, expect.any(Object))
    expect(rpc.verify).not.toHaveBeenCalled()
  })
})
