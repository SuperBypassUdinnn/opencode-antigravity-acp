import type { Plugin } from "@opencode/plugin/tui"
import type { LocationRef, OpenCodeClient } from "@opencode/client"
import { AntigravityAccountsRpc, type AccountSummary } from "./plugin/account-rpc.ts"
import { startOAuthListener, type OAuthListener } from "./plugin/server.ts"
import { openBrowser } from "./plugin.ts"

// This plugin uses host dialogs and renders no JSX. Keep its public declarations
// independent of the SDK's optional Solid/OpenTUI rendering dependencies.
interface AccountMenuContext {
  readonly client: OpenCodeClient
  readonly location: LocationRef | undefined
  readonly data: { readonly location: { default(): LocationRef } }
  readonly ui: {
    readonly dialog: {
      prompt(options: { title: string; description?: string }): Promise<string | undefined>
      alert(options: { title: string; message: string }): Promise<void>
      confirm(options: { title: string; message: string }): Promise<boolean | undefined>
      select<Value>(options: { title: string; options: ReadonlyArray<{ title: string; value: Value; description?: string; category?: string; disabled?: boolean }> }): Promise<Value | undefined>
    }
    readonly toast: { show(options: { message: string; variant: "info" | "success" }): void }
  }
  readonly keymap: {
    layer(factory: () => { mode: "global"; commands: ReadonlyArray<{
      id: string; title: string; group: string; palette: true
      slash: { name: string; aliases: string[] }; run: () => Promise<void>
    }> }): void
  }
}

export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-auth",
  setup(ctx: AccountMenuContext) {
    const rpc = ctx.client.rpc(AntigravityAccountsRpc)
    const location = () => ({ location: ctx.location ?? ctx.data.location.default() })

    async function login() {
      const { data: attempt } = await ctx.client.integration.oauth.connect({
        integrationID: "google", methodID: "antigravity", answer: { manual: true }, ...location(),
      })

      // Auto-capture the callback: without a local listener the browser lands
      // on a dead localhost:51121 page ("Unable to connect"), which reads as a
      // failure even though the code is in the address bar (2026-12-09 report).
      let listener: OAuthListener | undefined
      try {
        const state = new URL(attempt.url).searchParams.get("state") ?? undefined
        listener = await startOAuthListener({ expectedState: state })
      } catch {
        listener = undefined // port busy - fall back to the manual code prompt
      }
      if (listener) await openBrowser(attempt.url)

      let completed = false
      try {
        let code: string | undefined
        if (listener) {
          try {
            const callbackUrl = await listener.waitForCallback()
            code = callbackUrl.searchParams.get("code") ?? undefined
          } catch {
            // Listener timed out (5 min) - fall back to the manual code prompt.
          }
        }
        if (!code) {
          const manual = await ctx.ui.dialog.prompt({
            title: "Connect Google (Antigravity)",
            description: `${attempt.instructions}\n\n${attempt.url}\n\nIf the browser lands on an error page after sign-in (port busy or state mismatch), copy its full address and paste it here.`,
          })
          code = manual?.trim() || undefined
        }
        if (!code) return
        await ctx.client.integration.oauth.complete({ integrationID: "google", attemptID: attempt.attemptID, code, ...location() })
        completed = true
        await rpc.models({}, location())
        ctx.ui.toast.show({ message: "Google account connected", variant: "success" })
      } finally {
        await listener?.close().catch(() => undefined)
        if (!completed) await ctx.client.integration.oauth.cancel({ integrationID: "google", attemptID: attempt.attemptID, ...location() })
      }
    }

    async function quotas(id?: string) {
      ctx.ui.toast.show({ message: "Checking account access and quotas…", variant: "info" })
      const result = await rpc.quotas(id ? { id } : {}, location())
      const reports = result.accounts.filter(account => id || !account.disabled)
      if (reports.length <= 1) {
        await ctx.ui.dialog.alert({ title: "Antigravity quotas", message: reports[0]?.report ?? result.report })
        return
      }
      while (true) {
        const selected = await ctx.ui.dialog.select({
          title: "Antigravity quotas",
          options: reports.map(account => ({ title: account.email, value: account.id, description: account.report.split("\n").slice(1, 4).join("; ") })),
        })
        const report = reports.find(account => account.id === selected)
        if (!report) return
        await ctx.ui.dialog.alert({ title: report.email, message: report.report })
      }
    }

    async function accountMenu(account: AccountSummary) {
      const action = await ctx.ui.dialog.select({
        title: account.email,
        options: [
          { title: "Check quotas / verify access", value: "verify" },
          { title: "Use this account", value: "select", disabled: !account.enabled || account.parked === true },
          { title: account.enabled ? "Disable account" : "Enable account", value: account.enabled ? "disable" : "enable" },
          { title: account.parked ? "Unpark (return to rotation)" : "Park (prune candidate)", value: account.parked ? "unpark" : "park" },
          { title: "Clear rate-limit markers (unlock account)", value: "clear-limits" },
          { title: "Verify (probe only)", value: "verify-flag" },
          { title: "Confirm verified (lift flag)", value: "confirm-verified" },
          { title: "Re-authenticate / refresh token", value: "login" },
          { title: "Delete this account", value: "delete" },
          { title: "Back", value: "back" },
        ],
      })
      if (!action || action === "back") return
      if (action === "verify") return quotas(account.id)
      if (action === "clear-limits") {
        const result = await rpc.clearLimits({ id: account.id }, location())
        ctx.ui.toast.show({ message: result.message, variant: "success" })
        return
      }
      if (action === "verify-flag") {
        ctx.ui.toast.show({ message: "Probing account…", variant: "info" })
        const result = await rpc.verify({ id: account.id }, location())
        const outcome = result.accounts[0]
        ctx.ui.toast.show({ message: outcome ? `${account.email}: ${outcome.ok ? "OK - probe passed" : `still blocked - ${outcome.message}`}` : result.report, variant: outcome?.ok ? "success" : "info" })
        return
      }
      if (action === "confirm-verified") {
        ctx.ui.toast.show({ message: "Lifting verification flag…", variant: "info" })
        const result = await rpc.verify({ id: account.id, confirm: true }, location())
        const outcome = result.accounts[0]
        ctx.ui.toast.show({ message: outcome ? `${account.email}: ${outcome.ok ? "flag lifted, account re-enabled" : outcome.message}` : result.report, variant: outcome?.ok ? "success" : "info" })
        return
      }
      if (action === "login") return login()
      if (action === "delete") {
        if (!await ctx.ui.dialog.confirm({ title: "Delete account?", message: `Remove ${account.email} from OpenCode and the Antigravity account pool?` })) return
        const { ids } = await rpc.connections({ id: account.id }, location())
        for (const credentialID of ids) await ctx.client.credential.remove({ credentialID })
      }
      if (action === "park") {
        // Empty reason = the server derives one from the account state.
        const reason = await ctx.ui.dialog.prompt({ title: "Park reason", description: `Why is ${account.email} a prune candidate? Leave empty to derive it from the account state.` })
        const trimmed = reason?.trim()
        const result = await rpc.update({ id: account.id, action: "park", ...(trimmed ? { reason: trimmed } : {}) }, location())
        ctx.ui.toast.show({ message: result.message, variant: "success" })
        return
      }
      if (action !== "enable" && action !== "disable" && action !== "select" && action !== "delete" && action !== "unpark") return
      const result = await rpc.update({ id: account.id, action }, location())
      ctx.ui.toast.show({ message: result.message, variant: "success" })
    }

    async function menu() {
      try {
        while (true) {
          const accounts = await rpc.list({}, location())
          const action = await ctx.ui.dialog.select({
            title: "Google accounts (Antigravity)",
            options: [
              { title: "Add account", value: "add", category: "Actions" },
              { title: "Check quotas / verify enabled accounts", value: "quotas", category: "Actions" },
              { title: "Clear rate-limit markers on all accounts (unlock pool)", value: "clear-limits-all", category: "Actions" },
              { title: "Probe all flagged accounts", value: "verify-all-flagged", category: "Actions" },
              { title: "Refresh available models", value: "models", category: "Actions" },
              ...accounts.map(account => ({
                title: `${account.email}${account.current ? " [current]" : ""}${account.enabled ? "" : " [disabled]"}${account.verificationRequired ? " [needs verification]" : ""}${account.parked ? " [parked]" : ""}`,
                value: account.id,
                category: "Accounts",
              })),
              { title: "Close", value: "close", category: "Actions" },
            ],
          })
          if (!action || action === "close") return
          if (action === "add") await login()
          else if (action === "quotas") await quotas()
          else if (action === "clear-limits-all") {
            const result = await rpc.clearLimits({}, location())
            ctx.ui.toast.show({ message: result.message, variant: "success" })
          }
          else if (action === "verify-all-flagged") {
            ctx.ui.toast.show({ message: "Probing flagged accounts…", variant: "info" })
            const result = await rpc.verify({}, location())
            await ctx.ui.dialog.alert({ title: "Verification probe", message: result.report })
          }
          else if (action === "models") {
            const { count } = await rpc.models({}, location())
            ctx.ui.toast.show({ message: `${count} available models loaded`, variant: "success" })
          } else {
            const account = accounts.find(item => item.id === action)
            if (account) await accountMenu(account)
          }
        }
      } catch (error) {
        await ctx.ui.dialog.alert({ title: "Antigravity", message: error instanceof Error ? error.message : String(error) })
      }
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "antigravity.accounts", title: "Antigravity accounts and quotas", group: "Antigravity",
        palette: true, slash: { name: "antigravity", aliases: ["ag"] }, run: menu,
      }],
    }))
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
