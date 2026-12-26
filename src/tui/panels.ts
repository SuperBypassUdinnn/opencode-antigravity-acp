// Purpose: Dashboard panel helpers and action flows for the /antigravity TUI that run pure logic over an injected context and call dashboard RPC methods only.
// Data & Logic Flow: each panel action (status, profiles, quota, settings, doctor, migrate, login) reads rpc/ui/location from the context, invokes AntigravityDashboardRpc methods, and renders results through host dialogs and toasts.
// Key Components: DashboardContext, DashboardArea, DASHBOARD_AREAS, showDashboard, showStatus, showProfiles, showLogin, showQuota, showSettings, showDoctor, showMigrate, quotaRows, formatSettingProvenance

/**
 * Dashboard panel helpers and action flows for the `/antigravity` TUI.
 *
 * Everything here is pure over an injected context `{ rpc; ui; location;
 * currentSessionID?; now? }`: host dialogs and toasts plus the text view
 * adapter in `./view`, no web UI, no client-side credential or token storage.
 * Every panel action calls dashboard RPC methods only and never imports native
 * account modules.
 *
 * `rpc` is `ctx.client.rpc(AntigravityDashboardRpc)`, so each action talks to
 * the Task 13 dashboard RPC surface registered by `src/v2.ts`.
 */

import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { UI } from "@opencode/plugin/tui/context"
import type { ConfigDiagnostic, LoadedConfig } from "../plugin/config/loader"
import type { DoctorReport } from "../plugin/doctor"
import type { BackupInfo } from "../plugin/config/writer"
import type { SettingView } from "../plugin/settings-service"

export type DashboardArea = "status" | "profiles" | "quota" | "settings" | "doctor" | "migrate"

/** Six dashboard areas in display order. The labels and order below are the
 * contract asserted by the panel tests. */
export const DASHBOARD_AREAS: ReadonlyArray<{ id: DashboardArea; label: string; description: string }> = [
  { id: "status", label: "Status", description: "Session profile, default profile, runtime, login, and bench state" },
  { id: "profiles", label: "Profiles", description: "Create, select, set default, login, retry after review, and delete profiles" },
  { id: "quota", label: "Quota", description: "On-demand agy usage with a 60-second cache and manual refresh" },
  { id: "settings", label: "Settings", description: "Editable registry keys with provenance, validation, and risky-save confirmation" },
  { id: "doctor", label: "Doctor", description: "Plugin diagnostics with copy-only commands and links to Settings/Migrate" },
  { id: "migrate", label: "Migrate", description: "Rewrite user config as v2 with backup and removed-key report" },
]

/** The narrow injected context every dashboard action runs over. */
export interface DashboardContext {
  rpc: RpcClient<typeof AntigravityDashboardRpc>
  ui: Pick<UI, "dialog" | "toast">
  location: { directory: string }
  currentSessionID?: string
  now?: () => number
}

const QUOTA_CACHE_TTL_MS = 60_000

export function formatQuotaCacheState(fetchedAt: number, now: number): { fresh: boolean; ageSeconds: number; label: string } {
  const ageMs = now - fetchedAt
  const ageSeconds = Math.max(0, Math.floor(ageMs / 1_000))
  const fresh = ageMs < QUOTA_CACHE_TTL_MS
  const label = fresh
    ? `quota cache fresh (${ageSeconds} second(s) old, valid for ${QUOTA_CACHE_TTL_MS / 1_000} seconds)`
    : `quota cache stale (${ageSeconds} second(s) old, older than the ${QUOTA_CACHE_TTL_MS / 1_000}-second cache); refresh manually`
  return { fresh, ageSeconds, label }
}

/** Local short reset stamp, e.g. `resets 28 Dec 06:29`. Pass `timeZone` for a
 * deterministic stamp in tests; the default is the system local zone. */
export function formatResetStamp(iso: string | undefined, opts: { timeZone?: string } = {}): string {
  if (iso === undefined || iso === "") return "reset time unknown"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return `resets at ${iso}`
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: opts.timeZone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const parts: Record<string, string> = {}
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value
  return `resets ${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`
}

/** Quota popup rows mirroring the `agy usage` shape: one line per model group
 * (Gemini Models, Claude and GPT models) and its weekly/5h tiers. Pass
 * `opts.timeZone` for deterministic stamps in tests. */
export function quotaRows(buckets: Array<{ label: string; group?: string; window?: string; remainingPercent?: number; resetsAt?: string }> | undefined, opts: { timeZone?: string } = {}): string[] {
  if (buckets === undefined) return ["Quota has not been loaded yet."]
  if (buckets.length === 0) return ["No quota buckets reported by agy usage."]
  const rows: string[] = []
  let lastGroup: string | undefined
  for (const bucket of buckets) {
    if (bucket.group !== lastGroup) {
      if (bucket.group !== undefined && bucket.group !== "") rows.push(bucket.group)
      lastGroup = bucket.group
    }
    const tier = bucket.window === "weekly" || bucket.window === "5h" ? bucket.window : bucket.label
    const remaining = bucket.remainingPercent === undefined ? "unknown" : `${bucket.remainingPercent}%`
    const reset = bucket.resetsAt === undefined ? "reset time unknown" : formatResetStamp(bucket.resetsAt, opts)
    rows.push(`  ${tier}: ${remaining} remaining, ${reset}`)
  }
  return rows
}

export function formatSettingProvenance(view: SettingView): string {
  const parts: string[] = []
  if (view.provenance === "default") {
    parts.push("provenance: default (schema default)")
  } else if (view.provenance === "user") {
    parts.push(`provenance: user (${view.sourcePath ?? "user config"})`)
  } else {
    parts.push(`provenance: project (${view.sourcePath ?? "project config"}) - read-only`)
  }
  if (view.validation === "invalid-fallback") {
    parts.push(`validation: invalid-fallback (${view.validationMessage ?? "invalid value"})`)
  }
  if (view.restartPending) {
    parts.push("restart pending: applies on the next agy spawn")
  }
  if (!view.editable) {
    parts.push("not editable through the dashboard")
  }
  if (view.risk === "risky") {
    parts.push(`risk: ${view.reason ?? view.key}`)
  }
  return parts.join("; ")
}

export function buildManualLoginInstructions(profileID: string, home: string): string {
  return [
    `Profile ${profileID} is not signed in.`,
    `  HOME="${shellDoubleQuote(home)}" agy login --no-browser`,
    "After signing in, open Status and choose Retry after review, or poll profile login status, to recheck whether the profile is signed in.",
  ].join("\n")
}

/** Escape a value for safe interpolation inside a double-quoted shell word.
 * Double quote, backslash, dollar, and backtick are backslash-escaped so a
 * hostile profile home cannot break out of the `HOME="..."` command. */
function shellDoubleQuote(value: string): string {
  return value.replace(/[\\"$`]/g, (ch) => `\\${ch}`)
}

function formatSettingValue(value: unknown): string {
  if (value === undefined || value === null) return String(value)
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

function coerceSettingInput(view: SettingView, input: string): unknown {
  if (typeof view.effective === "boolean") return input === "true"
  if (typeof view.effective === "number") return Number(input)
  return input
}

/** Structural dialog surface for custom content: the render callback's
 * element type is inferred from the caller's adapter instead of the host
 * dialog's fixed JSX.Element signature. */
interface WideContentDialog<Content> {
  show(render: () => Content, onClose?: () => void): void
  set(options: Parameters<UI["dialog"]["set"]>[0]): void
}

/** Repository-local equivalent of the shared `showWideContent` helper
 * (`~/.config/opencode/plugins/lib/tui-dashboard.ts` is outside this package
 * and cannot be imported portably). Opens a wide, centered custom dialog
 * through `dialog.show`, restyles it with `dialog.set` unless closed
 * synchronously inside `dialog.show`, and resolves when `onClose` fires.
 * `render` must return a host-native JSX element; a bare string crashes the
 * OpenTUI renderer. */
async function showWideContent<Content = unknown>(
  dialog: WideContentDialog<Content>,
  options: { render: () => Content; size?: "medium" | "large" | "xlarge"; centered?: boolean },
): Promise<void> {
  const { size = "xlarge", centered = true } = options
  let closed = false
  const waitForClose = new Promise<void>((resolve) => {
    dialog.show(options.render, () => {
      closed = true
      resolve()
    })
  })
  if (!closed) {
    dialog.set({ size, centered })
  }
  await waitForClose
}

async function alertFailure(ui: DashboardContext["ui"], title: string, error: unknown): Promise<void> {
  await ui.dialog.alert({ title, message: String(error ?? "an unexpected error occurred") })
}

/** Shared confirmation helper: returns true only when the user confirms. */
async function confirmAction(ui: DashboardContext["ui"], title: string, message: string, labels: { confirm: string; cancel: string }): Promise<boolean> {
  const confirmed = await ui.dialog.confirm({ title, message, label: labels })
  return confirmed === true
}

type DashboardStatusPayload = Awaited<ReturnType<DashboardContext["rpc"]["status"]>>

/** Live dashboard status fed to the Status option description. Derived from
 * the `rpc.status` output shape as a discriminated union so a failed fetch
 * carries no fabricated profile or login values. */
export type DashboardStatus =
  | { available: false }
  | ({ available: true } & DashboardStatusPayload)

/** Formats live dashboard state for the Status option description: the session
 * profile (or the default when no session profile is bound), the global
 * default, the sign-in state, and the bench when present. When the status
 * fetch failed (`available: false`) it returns an explicit "state unavailable"
 * marker instead of a misleading session/login value. Pure over `DashboardStatus`. */
export function statusDescription(status: DashboardStatus): string {
  if (!status.available) return "state unavailable"
  const session = status.activeProfile ?? status.defaultProfile
  const parts: string[] = [
    `session: ${session.id} (${session.home}, ${session.ownership})`,
    `default: ${status.defaultProfile.id} (${status.defaultProfile.home}, ${status.defaultProfile.ownership})`,
    `login: ${status.login.signedIn ? "signed in" : "not signed in"}`,
  ]
  if (status.bench !== undefined && status.activeProfile !== undefined) {
    parts.push(`bench: ${status.bench.kind} — ${status.bench.message}`)
  }
  return parts.join("; ")
}

/** The label of the trailing exit item appended after the six dashboard areas. */
export const CLOSE_ITEM = { id: "__close__", label: "Close", description: "Close the dashboard menu and return to the host" }

/** Builds the menu options: the six areas in contracted order plus Close. The
 * Status option shows live state; the others keep their stable descriptions. */
export function dashboardMenuOptions(status: DashboardStatus): { title: string; value: string; description: string }[] {
  return [
    ...DASHBOARD_AREAS.map((area) => ({
      title: area.label,
      value: area.id,
      description: area.id === "status" ? statusDescription(status) : area.description,
    })),
    { title: CLOSE_ITEM.label, value: CLOSE_ITEM.id, description: CLOSE_ITEM.description },
  ]
}

/** Opens the looping dashboard menu (six areas plus a trailing Close exit item)
 * and dispatches to the chosen area. */
export async function showDashboard(ctx: DashboardContext): Promise<void> {
  const { ui, rpc, currentSessionID } = ctx
  while (true) {
    let status: DashboardStatus
    try {
      status = { available: true, ...(await rpc.status({ sessionID: currentSessionID })) }
    } catch (error) {
      await alertFailure(ui, "Fetch dashboard state failed", error)
      status = { available: false }
    }
    const choice = await ui.dialog.select({
      title: "Antigravity profile dashboard",
      options: dashboardMenuOptions(status),
    })
    if (choice === undefined || choice === CLOSE_ITEM.id) return
    switch (choice) {
      case "status":
        await showStatus(ctx)
        break
      case "profiles":
        await showProfiles(ctx)
        break
      case "quota":
        await showQuota(ctx)
        break
      case "settings":
        await showSettings(ctx)
        break
      case "doctor":
        await showDoctor(ctx)
        break
      case "migrate":
        await showMigrate(ctx)
        break
    }
  }
}

/** Status: session profile, global default, runtime, login, bench state.
 * The bench shows its message and appeal URL; clearing is only via the
 * explicit retry action. */
export async function showStatus(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let result
  try {
    result = await rpc.status({ sessionID: currentSessionID })
  } catch (error) {
    await alertFailure(ui, "Status failed", error)
    return
  }
  const lines: string[] = []
  lines.push(`Global default: ${result.defaultProfile.id} (${result.defaultProfile.home}, ${result.defaultProfile.ownership})`)
  if (result.activeProfile !== undefined) {
    lines.push(`Session profile: ${result.activeProfile.id} (${result.activeProfile.home}, ${result.activeProfile.ownership})${result.activeProfile.currentDefault ? " (default)" : ""}`)
  }
  lines.push(`Login: ${result.login.signedIn ? "signed in" : "not signed in"} — ${result.login.message}`)
  if (result.bench !== undefined) {
    lines.push(`Bench: ${result.bench.kind} — ${result.bench.message}${result.bench.appealUrl ? ` appeal: ${result.bench.appealUrl}` : ""}`)
  }
  lines.push("Runtime: ACP via agy (opencode-antigravity-acp)")
  await ui.dialog.alert({ title: "Antigravity status", message: lines.join("\n") })

  if (result.bench !== undefined && result.activeProfile !== undefined) {
    const confirmed = await ui.dialog.confirm({
      title: "Retry after review",
      message: `The session profile ${result.activeProfile.id} is benched (${result.bench.kind}). Clearing the bench requires an explicit retry after review. Retry now?`,
      label: { confirm: "Retry", cancel: "Later" },
    })
    if (confirmed === true) {
      try {
        await rpc.profileRetryAfterReview({ profileID: result.activeProfile.id })
        await ui.toast.show({
          title: "Bench cleared",
          message: `Retry after review completed for profile ${result.activeProfile.id}; the next turn starts fresh.`,
          variant: "success",
        })
      } catch (error) {
        await alertFailure(ui, "Retry after review failed", error)
      }
    }
  }
}

/** Deletes a profile: confirmation, optional home deletion, then the RPC call. */
async function deleteProfileAction(ctx: DashboardContext, profile: { id: string; home: string; ownership: string }): Promise<void> {
  const { rpc, ui } = ctx
  const confirmed = await confirmAction(
    ui,
    `Delete profile ${profile.id}`,
    `Remove profile ${profile.id} from the configuration?`,
    { confirm: "Delete", cancel: "Cancel" },
  )
  if (!confirmed) return

  let deleteHome = false
  if (profile.ownership === "plugin") {
    deleteHome = await confirmAction(
      ui,
      `Delete profile home`,
      `Profile ${profile.id} is plugin-owned at ${profile.home}. Delete the home directory too? This cannot be undone.`,
      { confirm: "Delete home", cancel: "Keep home" },
    )
  }

  try {
    const result = await rpc.profileDelete({ profileID: profile.id, deleteHome })
    await ui.toast.show({
      title: "Profile deleted",
      message: `Profile ${profile.id} deleted (home: ${result.homeStatus}, cleared sessions: ${result.clearedSessions.length}).`,
      variant: "success",
    })
  } catch (error) {
    await alertFailure(ui, "Delete failed", error)
  }
}

/** Profiles: list, select, set default, login, retry after review, delete. */
export async function showProfiles(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let profiles
  try {
    profiles = (await rpc.profiles({})).profiles
  } catch (error) {
    await alertFailure(ui, "Profiles failed", error)
    return
  }

  const choice = await ui.dialog.select({
    title: "Profiles",
    options: [
      ...profiles.map((profile) => ({
        title: `${profile.id}${profile.builtin ? " (builtin)" : ""}${profile.currentDefault ? " - default" : ""}`,
        value: profile.id,
        description: `${profile.home} [${profile.ownership}]`,
      })),
      { title: "Create profile", value: "__create__", description: "Create a new agy-isolated profile" },
    ],
  })
  if (choice === undefined) return

  if (choice === "__create__") {
    const id = await ui.dialog.prompt({
      title: "Create profile",
      description: "New profile id (lowercase, digits, dashes, underscores only).",
      placeholder: "my-profile",
    })
    if (id === undefined || id === "") return
    try {
      const result = await rpc.profileCreate({ id })
      await ui.toast.show({
        title: "Profile created",
        message: `Profile ${result.profile.id} created at ${result.profile.home}.`,
        variant: "success",
      })
    } catch (error) {
      await alertFailure(ui, "Create profile failed", error)
    }
    return
  }

  const profile = profiles.find((p) => p.id === choice)
  if (profile === undefined) return

  const action = await ui.dialog.select({
    title: `Profile ${profile.id}`,
    options: [
      { title: "Select for this session", value: "select" },
      { title: "Set as global default", value: "set-default" },
      { title: "Login", value: "login" },
      { title: "Retry after review", value: "retry" },
      { title: "Delete", value: "delete" },
      { title: "Cancel", value: "cancel" },
    ],
  })
  if (action === undefined || action === "cancel") return

  switch (action) {
    case "select": {
      if (currentSessionID === undefined) {
        await ui.dialog.alert({
          title: "Profile selection refused",
          message: "No active session is bound to this dashboard view, so no session profile can be selected. Open the dashboard from a session, or set a global default instead.",
        })
        break
      }
      const result = await rpc.profileSelect({ sessionID: currentSessionID, profileID: profile.id })
      if ("ok" in result && result.ok === true) {
        await ui.toast.show({
          title: "Profile selected",
          message: `Session now uses profile ${profile.id}.`,
          variant: "success",
        })
      } else {
        await ui.dialog.alert({
          title: "Profile selection refused",
          message: `${result.code}: ${result.message}`,
        })
      }
      break
    }
    case "set-default": {
      try {
        await rpc.profileSetDefault({ profileID: profile.id })
        await ui.toast.show({
          title: "Default profile",
          message: `Profile ${profile.id} is now the global default.`,
          variant: "success",
        })
      } catch (error) {
        await alertFailure(ui, "Set default failed", error)
      }
      break
    }
    case "login":
      await showLogin(ctx, profile.id)
      break
    case "retry": {
      try {
        await rpc.profileRetryAfterReview({ profileID: profile.id })
        await ui.toast.show({
          title: "Retry after review",
          message: `Retry after review completed for profile ${profile.id}.`,
          variant: "success",
        })
      } catch (error) {
        await alertFailure(ui, "Retry after review failed", error)
      }
      break
    }
    case "delete": {
      await deleteProfileAction(ctx, profile)
      break
    }
  }
}

/** Login: primary then auxiliary stage, each with its own URL and code.
 * Every awaited stage RPC sits in a targeted error boundary (contract C-14):
 * a rejection surfaces an operation-named alert instead of escaping to the host.
 * A start stage that returns no URL surfaces a manual-command alert instead of
 * falling back to a code prompt. The primary code is never sent to the
 * auxiliary stage. */
export async function showLogin(ctx: DashboardContext, profileID: string): Promise<void> {
  const { rpc, ui } = ctx

  await ui.toast.show({
    title: "Signing in",
    message: `Starting primary sign-in for profile ${profileID}...`,
    variant: "info",
  })

  // Stage 1: primary sign-in under the profile's own HOME.
  let started
  try {
    started = await rpc.profileLoginPrimaryStart({ profileID })
  } catch (error) {
    await alertFailure(ui, `Primary sign-in failed for ${profileID}`, error)
    return
  }
  if (started.alreadySignedIn === true) {
    // Skip primary completion; proceed to the auxiliary stage.
  } else if (started.url === undefined || started.url === "") {
    const manual = started.manualCommand ?? buildManualLoginInstructions(profileID, "")
    await ui.dialog.alert({
      title: `Primary sign-in failed for ${profileID}`,
      message: `${started.message ?? "primary login did not produce a sign-in URL"}\n\nManual fallback:\n  ${manual}`,
    })
    await recheckLoginStatus(ctx, profileID)
    return
  } else {
    await ui.dialog.alert({
      title: `Sign in to profile ${profileID}`,
      message: `Open this sign-in URL in a browser:\n\n${started.url}\n\nThen paste the authorization code below.`,
    })
    const primaryCode = await ui.dialog.prompt({
      title: `Paste authorization code for ${profileID}`,
      description: "Paste the code from the sign-in page.",
    })
    if (primaryCode === undefined || primaryCode === "") return

    let primaryResult
    try {
      primaryResult = await rpc.profileLoginPrimaryComplete({ profileID, code: primaryCode })
    } catch (error) {
      await alertFailure(ui, `Primary sign-in failed for ${profileID}`, error)
      await recheckLoginStatus(ctx, profileID)
      return
    }
    if (primaryResult.ok !== true && primaryResult.alreadySignedIn !== true) {
      const manual = primaryResult.manualCommand ?? buildManualLoginInstructions(profileID, "")
      await ui.dialog.alert({
        title: `Primary sign-in failed for ${profileID}`,
        message: `${primaryResult.message ?? "primary login did not complete"}\n\nManual fallback:\n  ${manual}`,
      })
      await recheckLoginStatus(ctx, profileID)
      return
    }
  }

  // Stage 2: auxiliary sign-in under the profile's aux home.
  await ui.toast.show({
    title: "Signing in",
    message: `Starting auxiliary sign-in for profile ${profileID}...`,
    variant: "info",
  })
  let auxStarted
  try {
    auxStarted = await rpc.profileLoginAuxiliaryStart({ profileID })
  } catch (error) {
    await alertFailure(ui, `Auxiliary sign-in failed for ${profileID}`, error)
    await recheckLoginStatus(ctx, profileID)
    return
  }
  if (auxStarted.alreadySignedIn === true) {
    await ui.toast.show({ title: "Signed in", message: `Signed in to profile ${profileID}.`, variant: "success" })
    return
  }
  if (auxStarted.url === undefined || auxStarted.url === "") {
    const manual = auxStarted.manualCommand ?? buildManualLoginInstructions(profileID, "")
    await ui.dialog.alert({
      title: `Auxiliary sign-in failed for ${profileID}`,
      message: `${auxStarted.message ?? "auxiliary login did not produce a sign-in URL"}\n\nManual fallback:\n  ${manual}`,
    })
    await recheckLoginStatus(ctx, profileID)
    return
  }
  await ui.dialog.alert({
    title: `Sign in to profile ${profileID} (auxiliary)`,
    message: `Open this auxiliary sign-in URL in a browser:\n\n${auxStarted.url}\n\nThen paste the authorization code below.`,
  })
  const auxCode = await ui.dialog.prompt({
    title: `Paste auxiliary authorization code for ${profileID}`,
    description: "Paste the code from the auxiliary sign-in page.",
  })
  if (auxCode === undefined || auxCode === "") return

  let auxResult
  try {
    auxResult = await rpc.profileLoginAuxiliaryComplete({ profileID, code: auxCode })
  } catch (error) {
    await alertFailure(ui, `Auxiliary sign-in failed for ${profileID}`, error)
    await recheckLoginStatus(ctx, profileID)
    return
  }
  if (auxResult.ok === true || auxResult.alreadySignedIn === true) {
    await ui.toast.show({ title: "Signed in", message: `Signed in to profile ${profileID}.`, variant: "success" })
    return
  }
  const manual = auxResult.manualCommand ?? buildManualLoginInstructions(profileID, "")
  await ui.dialog.alert({
    title: `Auxiliary sign-in failed for ${profileID}`,
    message: `${auxResult.message ?? "auxiliary login did not complete"}\n\nManual fallback:\n  ${manual}`,
  })
  await recheckLoginStatus(ctx, profileID)
}

/** Optional post-failure poll: confirm, then surface the status verbatim. */
async function recheckLoginStatus(ctx: DashboardContext, profileID: string): Promise<void> {
  const { rpc, ui } = ctx
  const recheck = await ui.dialog.confirm({
    title: "Recheck login status",
    message: `Recheck whether profile ${profileID} is now signed in?`,
    label: { confirm: "Recheck", cancel: "Cancel" },
  })
  if (recheck !== true) return
  try {
    const status = await rpc.profileLoginStatus({ profileID })
    await ui.dialog.alert({ title: "Login status", message: `${status.signedIn ? "signed in" : "not signed in"} — ${status.message}` })
  } catch (error) {
    await alertFailure(ui, "Login status failed", error)
  }
}

/** Quota: opens with force:false, refresh with force:true. On failure offers a
 * direct profile switch-and-recheck: choosing another profile re-runs quotaGet
 * for it; cancelling returns to the menu without offering the refresh confirm.
 * Never calls profileSelect and never selects automatically. */
export async function showQuota(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID, now } = ctx
  const status = await rpc.status({ sessionID: currentSessionID })
  let profileID = (status.activeProfile ?? status.defaultProfile).id

  const render = async (force: boolean): Promise<boolean> => {
    while (true) {
      await ui.toast.show({
        title: "Quota",
        message: force ? "Fetching fresh quota..." : "Reading cached quota...",
        variant: "info",
      })
      let result
      try {
        result = await rpc.quotaGet({ profileID, force })
      } catch (error) {
        await alertFailure(ui, "Quota failed", error)
        return true
      }
      const state = formatQuotaCacheState(result.fetchedAt, now ? now() : Date.now())
      const lines: string[] = [`Quota for profile ${profileID}: ${state.label}`]
      if (!result.ok) {
        lines.push(`Error: ${result.error}`)
      } else {
        lines.push(...quotaRows(result.buckets))
      }
      await ui.dialog.alert({ title: "Quota", message: lines.join("\n") })

      if (!result.ok) {
        const outcome = await switchProfileAfterQuotaFailure(ctx, profileID)
        if (outcome.kind === "switched") {
          profileID = outcome.profileID
          continue
        }
        if (outcome.kind === "cancelled") {
          return false
        }
        // no-other-profiles: proceed to the refresh confirm
      }
      return true
    }
  }

  const proceedToRefresh = await render(false)
  if (!proceedToRefresh) return

  const refresh = await ui.dialog.confirm({
    title: "Refresh quota",
    message: "Force a fresh `agy usage --json` fetch, bypassing the 60-second cache?",
    label: { confirm: "Refresh", cancel: "Cancel" },
  })
  if (refresh === true) {
    await render(true)
  }
}

/** Outcome of offering a profile switch after a quota failure. */
type QuotaSwitchOutcome =
  | { kind: "switched"; profileID: string }
  | { kind: "cancelled" }
  | { kind: "no-other-profiles" }

/** After a quota failure, offer a direct select of the other profiles to
 * switch-and-recheck. Never calls profileSelect and never selects automatically. */
async function switchProfileAfterQuotaFailure(
  ctx: DashboardContext,
  currentProfileID: string,
): Promise<QuotaSwitchOutcome> {
  const { rpc, ui } = ctx
  let profiles
  try {
    profiles = (await rpc.profiles({})).profiles
  } catch (error) {
    await alertFailure(ui, "Profiles failed", error)
    return { kind: "no-other-profiles" }
  }
  const otherProfiles = profiles.filter((profile) => profile.id !== currentProfileID)
  if (otherProfiles.length === 0) return { kind: "no-other-profiles" }
  const choice = await ui.dialog.select({
    title: "Switch profile",
    options: otherProfiles.map((profile) => ({
      title: profile.id,
      value: profile.id,
      description: `${profile.home} [${profile.ownership}]`,
    })),
  })
  if (choice === undefined) return { kind: "cancelled" }
  return { kind: "switched", profileID: choice }
}

/** Settings editor: list, edit one key, risky-save confirmation, spawn-time
 * setting pending display, cancel writes nothing. */
export async function showSettings(ctx: DashboardContext): Promise<void> {
  const { rpc, ui } = ctx
  let settings: SettingView[] = []
  let diagnostics: ConfigDiagnostic[] = []
  let ignoredKeys: LoadedConfig["ignoredKeys"] = []
  try {
    const result = await rpc.settingsList({}) as {
      settings: SettingView[]
      diagnostics: ConfigDiagnostic[]
      ignoredKeys: LoadedConfig["ignoredKeys"]
    }
    settings = result.settings
    diagnostics = result.diagnostics
    ignoredKeys = result.ignoredKeys
  } catch (error) {
    await alertFailure(ui, "Settings failed", error)
    return
  }

  const editable = settings.filter((view) => view.editable)
  if (editable.length === 0) {
    const lines: string[] = ["No settings are editable through the dashboard."]
    for (const diagnostic of diagnostics) {
      lines.push(`Diagnostic: ${diagnostic.code} — ${diagnostic.message}`)
    }
    for (const ignored of ignoredKeys) {
      lines.push(`Ignored: ${ignored.key} (${ignored.source}) — ${ignored.reason}`)
    }
    await ui.dialog.alert({ title: "Settings", message: lines.join("\n") })
    return
  }

  const choice = await ui.dialog.select({
    title: "Settings",
    options: editable.map((view) => ({ title: view.key, value: view.key, description: formatSettingProvenance(view) })),
  })
  if (choice === undefined) return

  const view = settings.find((v) => v.key === choice)
  if (view === undefined) return

  const input = await ui.dialog.prompt({
    title: `Set ${view.key}`,
    description: `Current: ${formatSettingValue(view.effective)}. Default: ${formatSettingValue(view.defaultValue)}. ${formatSettingProvenance(view)}`,
    value: String(view.effective ?? ""),
  })
  if (input === undefined) return

  const parsed = coerceSettingInput(view, input)
  const riskyUpdate =
    view.risk === "risky" &&
    ((view.key === "acp_auto_approve" && parsed === true) || (view.key === "acp_permission_fallback" && parsed === "allow"))

  if (riskyUpdate) {
    const consequence =
      view.key === "acp_auto_approve"
        ? "Enabling acp_auto_approve automatically approves every tool call without per-turn consent; tools can read files, run commands, and access the network without asking you first."
        : "Setting acp_permission_fallback to allow silently permits actions that would otherwise require approval."
    const confirmed = await ui.dialog.confirm({
      title: `Confirm risky change to ${view.key}`,
      message: `Security consequence: ${consequence}\n\nSave ${view.key} = ${formatSettingValue(parsed)} anyway?`,
      label: { confirm: "Save", cancel: "Cancel" },
    })
    if (confirmed !== true) {
      await ui.toast.show({ title: "Save cancelled", message: `No changes were written for ${view.key}.`, variant: "info" })
      return
    }
  }

  const result = await rpc.settingsSave({ updates: { [view.key]: parsed }, confirmRisky: riskyUpdate })
  if (!result.ok) {
    await ui.dialog.alert({ title: "Save failed", message: `${result.code ?? "error"}: ${result.message ?? "save failed"}` })
    return
  }
  const value = result.value
  if (value === undefined) {
    await ui.dialog.alert({ title: "Save failed", message: "save returned no result" })
    return
  }
  await ui.toast.show({ title: "Settings saved", message: `Saved ${view.key} to ${value.path}.`, variant: "success" })
  if (view.applies === "spawn") {
    await ui.dialog.alert({
      title: "Spawn-time setting pending",
      message: `${view.key} is a spawn-time setting; the saved value stays pending until the profile runtime is recreated.`,
    })
  }
}

/** Formats a doctor report for the custom dialog surface, including a
 * snapshot/staleness line and copy-only footer. Pure over `DoctorReport`. */
export function formatDoctorReport(report: DoctorReport, collectedAt?: number): string {
  const lines: string[] = [
    "Antigravity doctor",
    collectedAt === undefined
      ? "Snapshot is static until refreshed."
      : `Snapshot collected at ${new Date(collectedAt).toISOString()}; static until refreshed.`,
    "",
  ]
  lines.push(`agy: ${report.agy.path} — ${report.agy.reachable ? "reachable" : "not reachable"}${report.agy.error ? ` (${report.agy.error})` : ""}`)
  lines.push(`ACP: ${report.acp.available ? "available" : "not available"}${report.acp.capabilities.length > 0 ? ` (${report.acp.capabilities.join(", ")})` : ""}${report.acp.error ? ` (${report.acp.error})` : ""}`)
  if (report.activeProfile !== undefined) {
    lines.push(`Active profile: ${report.activeProfile.id} (${report.activeProfile.home}, ${report.activeProfile.ownership})`)
  }
  for (const { profileID, record } of report.benches) {
    lines.push(`Bench on ${profileID}: ${record.kind} — ${record.message}${record.appealUrl ? ` appeal: ${record.appealUrl}` : ""}`)
  }
  for (const diagnostic of report.config.diagnostics) {
    lines.push(`Config diagnostic: ${diagnostic.code} — ${diagnostic.message}${diagnostic.key ? ` (key: ${diagnostic.key})` : ""}`)
  }
  for (const ignored of report.config.ignoredKeys) {
    lines.push(`Ignored key: ${ignored.key} (${ignored.source}) — ${ignored.reason}`)
  }
  if (report.compaction.diagnostic !== undefined) {
    lines.push(`Compaction: ${report.compaction.diagnostic}`)
  }
  for (const artifact of report.legacyArtifacts) {
    lines.push(`Legacy artifact: ${artifact}`)
  }
  for (const incident of report.incidents) {
    lines.push(`Incident (${incident.scope}): ${incident.message}${incident.appealUrl ? ` appeal: ${incident.appealUrl}` : ""}`)
  }
  lines.push("")
  lines.push("All commands above are copy-only: run them manually. Doctor never repairs state silently.")
  return lines.join("\n")
}

/** Doctor: diagnostics shown through a custom `dialog.show` surface with a
 * snapshot/staleness line, followed by a direct follow-up select offering
 * Open Settings, Open Migrate, Close, and a footer Refresh action that loops
 * to re-collect diagnostics. */
export async function showDoctor(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, now } = ctx
  while (true) {
    await ui.toast.show({
      title: "Doctor",
      message: "Collecting diagnostics...",
      variant: "info",
    })
    let report: DoctorReport
    try {
      report = (await rpc.doctor({})) as DoctorReport
    } catch (error) {
      await alertFailure(ui, "Doctor failed", error)
      return
    }
    const content = formatDoctorReport(report, now ? now() : Date.now())
    // Load the OpenTUI JSX adapter only when the dialog opens; the host
    // runtime supplies @opentui/solid as an optional peer, so keeping this
    // dynamic leaves runtime consumers that never open the doctor free of it.
    const { renderWideContent } = await import("./view")
    await showWideContent(ui.dialog, { render: () => renderWideContent(content) })

    let refreshRequested = false
    const choice = await ui.dialog.select({
      title: "Doctor",
      options: [
        { title: "Open Settings", value: "settings" },
        { title: "Open Migrate", value: "migrate" },
        { title: "Close", value: "close" },
      ],
      actions: [
        {
          bind: "ctrl+r",
          title: "Refresh",
          selection: "none",
          onTrigger: () => {
            refreshRequested = true
            ui.dialog.clear()
          },
        },
      ],
    })
    if (refreshRequested) continue
    if (choice === "settings") {
      await showSettings(ctx)
      return
    }
    if (choice === "migrate") {
      await showMigrate(ctx)
      return
    }
    return
  }
}

/** Migrate: explicit confirmation, then reports backup path, removed keys,
 * and preserved unknown keys. */
export async function showMigrate(ctx: DashboardContext): Promise<void> {
  const { rpc, ui } = ctx
  const confirmed = await ui.dialog.confirm({
    title: "Migrate user config to v2",
    message: "This will rewrite the user config as v2: create a backup, remove obsolete native keys, and preserve unknown keys. Project config is never edited. Continue?",
    label: { confirm: "Migrate", cancel: "Cancel" },
  })
  if (confirmed !== true) {
    await ui.toast.show({ title: "Migration cancelled", message: "No changes were written.", variant: "info" })
    return
  }

  let result
  try {
    result = await rpc.migrate({})
  } catch (error) {
    await alertFailure(ui, "Migrate failed", error)
    return
  }
  if (!result.ok) {
    await ui.dialog.alert({ title: "Migration failed", message: `${result.code ?? "error"}: ${result.message ?? "migration failed"}` })
    return
  }
  const value = result.value as { path: string; removedKeys: string[]; preservedUnknownKeys: string[]; backup?: BackupInfo } | undefined
  if (value === undefined) {
    await ui.dialog.alert({ title: "Migration failed", message: "migration returned no result" })
    return
  }
  const lines: string[] = [`Migration complete: ${value.path}`]
  if (value.backup !== undefined) {
    lines.push(`Backup: ${value.backup.path}`)
  }
  if (value.removedKeys.length > 0) {
    lines.push(`Removed: ${value.removedKeys.join(", ")}`)
  }
  if (value.preservedUnknownKeys.length > 0) {
    lines.push(`Preserved unknown keys: ${value.preservedUnknownKeys.join(", ")}`)
  }
  await ui.dialog.alert({ title: "Migration complete", message: lines.join("\n") })
}
