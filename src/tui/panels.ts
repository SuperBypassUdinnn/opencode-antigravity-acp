/**
 * Dashboard panel helpers and action flows for the `/antigravity` TUI.
 *
 * Everything here is pure over an injected context `{ rpc; ui; location;
 * currentSessionID?; now? }`: host dialogs and toasts only, no JSX, no client
 *-side credential or token storage. The routed pages in src/tui/pages.tsx
 * render content from the pure formatters below and trigger the dialog flows;
 * every flow calls dashboard RPC methods only and never imports native
 * account modules.
 *
 * `rpc` is `ctx.client.rpc(AntigravityDashboardRpc)`, so each action talks to
 * the dashboard RPC surface registered by `src/v2.ts`.
 */

import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { UI } from "@opencode/plugin/tui/context"
import type { ConfigDiagnostic, LoadedConfig } from "../plugin/config/loader"
import type { DoctorReport } from "../plugin/doctor"
import type { BackupInfo } from "../plugin/config/writer"
import type { SettingView } from "../plugin/settings-service"

/** The narrow injected context every dashboard flow runs over. */
export interface DashboardContext {
  rpc: RpcClient<typeof AntigravityDashboardRpc>
  ui: Pick<UI, "dialog" | "toast">
  location: { directory: string }
  currentSessionID?: string
  now?: () => number
}

const QUOTA_CACHE_TTL_MS = 60_000

/** Structural views of the dashboard RPC outputs (zod-inferred at runtime). */
export interface ProfileView {
  id: string
  home: string
  builtin: boolean
  ownership: "builtin" | "plugin" | "user"
  currentDefault: boolean
}

export interface StatusView {
  activeProfile?: ProfileView
  defaultProfile: ProfileView
  login: { signedIn: boolean; message: string }
  bench?: { kind: string; message: string; appealUrl?: string }
}

export interface QuotaBucketView {
  label: string
  group?: string
  window?: string
  remainingPercent?: number
  resetsAt?: string
}

export interface QuotaView {
  ok: boolean
  profileID: string
  buckets: QuotaBucketView[]
  fetchedAt: number
  error?: string
}

export interface SettingsData {
  settings: SettingView[]
  diagnostics: ConfigDiagnostic[]
  ignoredKeys: LoadedConfig["ignoredKeys"]
}

/** Outcome of the migrate flow; the Migrate page renders it as its result
 * state instead of an alert. */
export type MigrateOutcome =
  | { kind: "cancelled" }
  | { kind: "failed"; message: string }
  | {
      kind: "done"
      path: string
      backup?: Pick<BackupInfo, "path">
      removedKeys: string[]
      preservedUnknownKeys: string[]
    }

export function formatQuotaCacheState(fetchedAt: number, now: number): { fresh: boolean; ageSeconds: number; label: string } {
  const ageMs = now - fetchedAt
  const ageSeconds = Math.max(0, Math.floor(ageMs / 1_000))
  const fresh = ageMs < QUOTA_CACHE_TTL_MS
  const label = fresh
    ? `quota cache fresh (${ageSeconds} second(s) old, valid for ${QUOTA_CACHE_TTL_MS / 1_000} seconds)`
    : `quota cache stale (${ageSeconds} second(s) old, older than the ${QUOTA_CACHE_TTL_MS / 1_000}-second cache); refresh manually`
  return { fresh, ageSeconds, label }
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

/** Status page lines: session profile, global default, login, bench, runtime. */
export function statusLines(result: StatusView | undefined): string[] {
  if (result === undefined) return ["Status has not been loaded yet."]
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
  return lines
}

/** Compact prompt.footer.status line for the plugin slot claim. */
export function footerSummaryLine(result: StatusView | undefined): string {
  if (result === undefined) return "ag: status unavailable"
  const profile = result.activeProfile ?? result.defaultProfile
  const bench = result.bench === undefined ? "" : ` · bench ${result.bench.kind}`
  return `ag ${profile.id} · ${result.login.signedIn ? "signed in" : "not signed in"}${bench}`
}

/** Profile page rows: id with builtin/default markers, home, ownership. */
export function profileRows(profiles: ProfileView[] | undefined): string[] {
  if (profiles === undefined) return ["Profiles have not been loaded yet."]
  if (profiles.length === 0) return ["No profiles are configured."]
  return profiles.map(
    (profile) =>
      `${profile.id}${profile.builtin ? " (builtin)" : ""}${profile.currentDefault ? " - default" : ""} — ${profile.home} [${profile.ownership}]`,
  )
}

/** Quota page rows mirroring the `agy usage` shape: one line per model group
 * (Gemini Models, Claude and GPT models) and its weekly/5h tiers. Pass
 * `opts.timeZone` for deterministic stamps in tests. */
export function quotaRows(buckets: QuotaBucketView[] | undefined, opts: { timeZone?: string } = {}): string[] {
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

/** Settings page rows: every registry key with value and provenance, plus
 * config diagnostics and ignored keys. */
export function settingsRows(data: SettingsData | undefined): string[] {
  if (data === undefined) return ["Settings have not been loaded yet."]
  const lines: string[] = []
  if (data.settings.length === 0) {
    lines.push("No settings are registered.")
  }
  for (const view of data.settings) {
    lines.push(`${view.key} = ${formatSettingValue(view.effective)}`)
    lines.push(`  ${formatSettingProvenance(view)}`)
  }
  for (const diagnostic of data.diagnostics) {
    lines.push(`Diagnostic: ${diagnostic.code} — ${diagnostic.message}`)
  }
  for (const ignored of data.ignoredKeys) {
    lines.push(`Ignored: ${ignored.key} (${ignored.source}) — ${ignored.reason}`)
  }
  return lines
}

/** Doctor page lines: diagnostics with copy-only commands and no secrets. */
export function doctorLines(report: DoctorReport | undefined): string[] {
  if (report === undefined) return ["Doctor has not been run yet."]
  const lines: string[] = []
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
  lines.push("All commands above are copy-only: run them manually. Doctor never repairs state silently. Use Settings or Migrate from the dashboard menu to fix configuration.")
  return lines
}

/** The profile a quota or footer view is anchored to: the session profile
 * when one is bound, otherwise the global default. */
export function resolveQuotaProfileID(result: StatusView): string {
  return (result.activeProfile ?? result.defaultProfile).id
}

/** Migrate page result lines. */
function migrateOutcomeLines(outcome: Extract<MigrateOutcome, { kind: "done" }>): string[] {
  const lines: string[] = [`Migration complete: ${outcome.path}`]
  if (outcome.backup !== undefined) {
    lines.push(`Backup: ${outcome.backup.path}`)
  }
  if (outcome.removedKeys.length > 0) {
    lines.push(`Removed: ${outcome.removedKeys.join(", ")}`)
  }
  if (outcome.preservedUnknownKeys.length > 0) {
    lines.push(`Preserved unknown keys: ${outcome.preservedUnknownKeys.join(", ")}`)
  }
  return lines
}

/** Quota page lines: header with cache state, then the agy usage rows; an
 * unavailable quota renders as the quota-error state. */
export function quotaViewLines(result: QuotaView | undefined, nowMs: number): string[] {
  if (result === undefined) return ["Quota has not been loaded yet."]
  if (!result.ok) return [`Quota unavailable: ${result.error ?? "unknown error"}`, "Open Profiles to switch profiles manually; no profile is ever selected automatically."]
  return [`Quota for profile ${result.profileID}: ${formatQuotaCacheState(result.fetchedAt, nowMs).label}`, ...quotaRows(result.buckets)]
}

/** Migrate page outcome lines for any outcome kind. */
export function migrateOutcomeViewLines(outcome: MigrateOutcome | undefined): string[] {
  if (outcome === undefined) return ["Press m to start the migration."]
  switch (outcome.kind) {
    case "cancelled":
      return ["Migration cancelled. No changes were written."]
    case "failed":
      return [`Migration failed: ${outcome.message}`]
    case "done":
      return migrateOutcomeLines(outcome)
  }
}

async function alertFailure(ui: DashboardContext["ui"], title: string, error: unknown): Promise<void> {
  await ui.dialog.alert({ title, message: String(error ?? "an unexpected error occurred") })
}

/** Shared confirmation helper: returns true only when the user confirms. */
async function confirmAction(ui: DashboardContext["ui"], title: string, message: string, labels: { confirm: string; cancel: string }): Promise<boolean> {
  const confirmed = await ui.dialog.confirm({ title, message, label: labels })
  return confirmed === true
}

function toErrorMessage(error: unknown): string {
  return String(error ?? "an unexpected error occurred")
}

/** Runs one RPC operation and surfaces a failure as a dialog alert titled
 * `title`, returning `fallback(error)` instead of throwing. */
async function withRpcFailure<T>(
  ui: DashboardContext["ui"],
  title: string,
  op: () => Promise<T>,
  fallback: (error: unknown) => T,
): Promise<T> {
  try {
    return await op()
  } catch (error) {
    await alertFailure(ui, title, error)
    return fallback(error)
  }
}

/** Page-flow result: "refresh" tells the calling page to reload its state. */
export type ProfileFlowResult = "refresh" | undefined

// ---------------------------------------------------------------------------
// Data fetch: thin RPC wrappers that throw; the routed pages catch errors and
// render an error state instead of alerting.
// ---------------------------------------------------------------------------

export async function fetchStatus(ctx: DashboardContext, sessionID?: string): Promise<StatusView> {
  return (await ctx.rpc.status({ sessionID: sessionID ?? ctx.currentSessionID })) as StatusView
}

export async function fetchProfiles(ctx: DashboardContext): Promise<ProfileView[]> {
  return ((await ctx.rpc.profiles({})).profiles) as ProfileView[]
}

export async function fetchQuota(ctx: DashboardContext, profileID: string, force: boolean): Promise<QuotaView> {
  return (await ctx.rpc.quotaGet({ profileID, force })) as QuotaView
}

export async function fetchSettings(ctx: DashboardContext): Promise<SettingsData> {
  return (await ctx.rpc.settingsList({})) as unknown as SettingsData
}

export async function fetchDoctor(ctx: DashboardContext): Promise<DoctorReport> {
  return (await ctx.rpc.doctor({})) as DoctorReport
}

// ---------------------------------------------------------------------------
// Dialog flows: await host dialogs and toasts only. Each flow returns
// "refresh" when page state may have changed, so the routed pages reload.
// ---------------------------------------------------------------------------

/** Status: clears a bench only via the explicit retry action. Returns true
 * when the retry completed. */
export async function retryAfterReviewFlow(ctx: DashboardContext, profileID: string): Promise<boolean> {
  const { rpc, ui } = ctx
  const confirmed = await ui.dialog.confirm({
    title: "Retry after review",
    message: `Clearing the bench on profile ${profileID} requires an explicit retry after review. Retry now?`,
    label: { confirm: "Retry", cancel: "Later" },
  })
  if (confirmed !== true) return false
  const result = await withRpcFailure(ui, "Retry after review failed", () => rpc.profileRetryAfterReview({ profileID }), () => undefined)
  if (result === undefined) return false
  await ui.toast.show({
    title: "Bench cleared",
    message: `Retry after review completed for profile ${profileID}; the next turn starts fresh.`,
  })
  return true
}

/** Creates a profile from a prompted id. Returns true when one was created. */
export async function profileCreateFlow(ctx: DashboardContext): Promise<boolean> {
  const { rpc, ui } = ctx
  const id = await ui.dialog.prompt({
    title: "Create profile",
    description: "New profile id (lowercase, digits, dashes, underscores only).",
    placeholder: "my-profile",
  })
  if (id === undefined || id === "") return false
  try {
    const result = await rpc.profileCreate({ id })
    await ui.toast.show({ title: "Profile created", message: `Profile ${result.profile.id} created at ${result.profile.home}.` })
    return true
  } catch (error) {
    await alertFailure(ui, "Create profile failed", error)
    return false
  }
}

/** Deletes a profile: confirmation, optional home deletion, then the RPC call. */
async function deleteProfileAction(ctx: DashboardContext, profile: ProfileView): Promise<ProfileFlowResult> {
  const { rpc, ui } = ctx
  const confirmed = await confirmAction(
    ui,
    `Delete profile ${profile.id}`,
    `Remove profile ${profile.id} from the configuration?`,
    { confirm: "Delete", cancel: "Cancel" },
  )
  if (!confirmed) return undefined

  let deleteHome = false
  if (profile.ownership === "plugin") {
    deleteHome = await confirmAction(
      ui,
      `Delete profile home`,
      `Profile ${profile.id} is plugin-owned at ${profile.home}. Delete the home directory too? This cannot be undone.`,
      { confirm: "Delete home", cancel: "Keep home" },
    )
  }

  const result = await withRpcFailure(ui, "Delete failed", () => rpc.profileDelete({ profileID: profile.id, deleteHome }), () => undefined)
  if (result === undefined) return undefined
  await ui.toast.show({
    title: "Profile deleted",
    message: `Profile ${profile.id} deleted (home: ${result.homeStatus}, cleared sessions: ${result.clearedSessions.length}).`,
  })
  return "refresh"
}

/** Per-profile action menu: select, set default, login, retry, delete. */
async function profileActionFlow(ctx: DashboardContext, profile: ProfileView): Promise<ProfileFlowResult> {
  const { rpc, ui, currentSessionID } = ctx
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
  if (action === undefined || action === "cancel") return undefined

  switch (action) {
    case "select": {
      const result = await withRpcFailure(
        ui,
        "Profile selection failed",
        () => rpc.profileSelect({ sessionID: currentSessionID ?? "", profileID: profile.id }),
        () => undefined,
      )
      if (result === undefined) return undefined
      if ("ok" in result && result.ok === true) {
        await ui.toast.show({ title: "Profile selected", message: `Session now uses profile ${profile.id}.` })
        return "refresh"
      }
      await ui.dialog.alert({
        title: "Profile selection refused",
        message: `${result.code}: ${result.message}`,
      })
      return undefined
    }
    case "set-default": {
      const result = await withRpcFailure(ui, "Set default failed", () => rpc.profileSetDefault({ profileID: profile.id }), () => undefined)
      if (result === undefined) return undefined
      await ui.toast.show({ title: "Default profile", message: `Profile ${profile.id} is now the global default.` })
      return "refresh"
    }
    case "login":
      await loginFlow(ctx, profile.id)
      return "refresh"
    case "retry": {
      const result = await withRpcFailure(ui, "Retry after review failed", () => rpc.profileRetryAfterReview({ profileID: profile.id }), () => undefined)
      if (result === undefined) return undefined
      await ui.toast.show({ title: "Retry after review", message: `Retry after review completed for profile ${profile.id}.` })
      return "refresh"
    }
    case "delete":
      return deleteProfileAction(ctx, profile)
  }
}

/** Profiles: pick a profile (or create), then dispatch its action menu. */
export async function profilesMenuFlow(ctx: DashboardContext): Promise<ProfileFlowResult> {
  const { ui } = ctx
  let profiles
  try {
    profiles = await fetchProfiles(ctx)
  } catch (error) {
    await alertFailure(ui, "Profiles failed", error)
    return undefined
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
  if (choice === undefined) return undefined

  if (choice === "__create__") {
    return (await profileCreateFlow(ctx)) ? "refresh" : undefined
  }

  const profile = profiles.find((p) => p.id === choice)
  if (profile === undefined) return undefined
  return profileActionFlow(ctx, profile)
}

/** Login: progress, extracted URL, pasted code, status poll, manual fallback. */
export async function loginFlow(ctx: DashboardContext, profileID: string): Promise<void> {
  const { rpc, ui } = ctx

  await ui.toast.show({ title: "Signing in", message: `Starting sign-in for profile ${profileID}...` })

  const started = await rpc.profileLogin({ profileID })
  if (started.url !== undefined && started.url !== "") {
    await ui.dialog.alert({
      title: `Sign in to profile ${profileID}`,
      message: `Open this sign-in URL in a browser:\n\n${started.url}\n\nThen paste the authorization code below.`,
    })
  }

  const code = await ui.dialog.prompt({
    title: `Paste authorization code for ${profileID}`,
    description: "Paste the code from the sign-in page.",
  })
  if (code === undefined || code === "") return

  const result = await rpc.profileLogin({ profileID, code })
  if (result.ok === true || result.signedIn === true) {
    await ui.toast.show({ title: "Signed in", message: `Signed in to profile ${profileID}.` })
    return
  }

  const manual = result.manualCommand ?? buildManualLoginInstructions(profileID, "")
  await ui.dialog.alert({
    title: `Sign-in failed for ${profileID}`,
    message: `${result.message ?? "login did not complete"}\n\nManual fallback:\n  ${manual}`,
  })

  const recheck = await ui.dialog.confirm({
    title: "Recheck login status",
    message: `Recheck whether profile ${profileID} is now signed in?`,
    label: { confirm: "Recheck", cancel: "Cancel" },
  })
  if (recheck === true) {
    const status = await rpc.profileLoginStatus({ profileID })
    await ui.dialog.alert({ title: "Login status", message: `${status.signedIn ? "signed in" : "not signed in"} — ${status.message}` })
  }
}

/** Settings: pick an editable key, prompt a value, confirm risky saves, and
 * write through the RPC. Returns "refresh" when a value was saved. */
export async function settingsEditFlow(ctx: DashboardContext, settings: SettingView[]): Promise<ProfileFlowResult> {
  const { rpc, ui } = ctx
  const editable = settings.filter((view) => view.editable)
  if (editable.length === 0) {
    await ui.dialog.alert({ title: "Settings", message: "No settings are editable through the dashboard." })
    return undefined
  }

  const choice = await ui.dialog.select({
    title: "Edit setting",
    options: editable.map((view) => ({ title: view.key, value: view.key, description: formatSettingProvenance(view) })),
  })
  if (choice === undefined) return undefined

  const view = settings.find((v) => v.key === choice)
  if (view === undefined) return undefined

  const input = await ui.dialog.prompt({
    title: `Set ${view.key}`,
    description: `Current: ${formatSettingValue(view.effective)}. Default: ${formatSettingValue(view.defaultValue)}. ${formatSettingProvenance(view)}`,
    value: String(view.effective ?? ""),
  })
  if (input === undefined) return undefined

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
      await ui.toast.show({ title: "Save cancelled", message: `No changes were written for ${view.key}.` })
      return undefined
    }
  }

  const result = await withRpcFailure(
    ui,
    "Save failed",
    () => rpc.settingsSave({ updates: { [view.key]: parsed }, confirmRisky: riskyUpdate }),
    () => undefined,
  )
  if (result === undefined) return undefined
  if (!result.ok) {
    await ui.dialog.alert({ title: "Save failed", message: `${result.code ?? "error"}: ${result.message ?? "save failed"}` })
    return undefined
  }
  const value = result.value
  if (value === undefined) {
    await ui.dialog.alert({ title: "Save failed", message: "save returned no result" })
    return undefined
  }
  await ui.toast.show({ title: "Settings saved", message: `Saved ${view.key} to ${value.path}.` })
  if (view.applies === "spawn") {
    await ui.dialog.alert({
      title: "Restart pending",
      message: `${view.key} is a spawn-time setting; it takes effect on the next agy spawn. Restart the profile runtime to apply.`,
    })
  }
  return "refresh"
}

/** Quota: confirm, then force a fresh `agy usage --json` fetch past the
 * 60-second cache. The advisory profile switch never selects automatically. */
export async function refreshQuotaFlow(ctx: DashboardContext, profileID: string): Promise<QuotaView> {
  const { ui, now } = ctx
  await ui.toast.show({ title: "Quota", message: "Fetching fresh quota..." })
  const result = await withRpcFailure(ui, "Quota failed", () => fetchQuota(ctx, profileID, true), (error) => ({
    ok: false,
    profileID,
    buckets: [],
    fetchedAt: now ? now() : Date.now(),
    error: toErrorMessage(error),
  }))
  if (!result.ok) {
    const switchProfile = await ui.dialog.confirm({
      title: "Switch profile?",
      message: "Quota is unavailable for this profile. Switch to another profile to check its quota? This requires explicit confirmation and never selects a profile automatically.",
      label: { confirm: "Switch", cancel: "Cancel" },
    })
    if (switchProfile === true) {
      await ui.toast.show({ title: "Profile switch", message: "Open Profiles from the dashboard to select a profile manually. No automatic selection was made." })
    }
  }
  return result
}

/** Migrate: explicit confirmation, then the v2 rewrite with backup and
 * removed-key report. The outcome is returned for the page to render. */
export async function migrateFlow(ctx: DashboardContext): Promise<MigrateOutcome> {
  const { rpc, ui } = ctx
  const confirmed = await ui.dialog.confirm({
    title: "Migrate user config to v2",
    message: "This will rewrite the user config as v2: create a backup, remove obsolete native keys, and preserve unknown keys. Project config is never edited. Continue?",
    label: { confirm: "Migrate", cancel: "Cancel" },
  })
  if (confirmed !== true) {
    await ui.toast.show({ title: "Migration cancelled", message: "No changes were written." })
    return { kind: "cancelled" }
  }

  const result = await withRpcFailure<Awaited<ReturnType<typeof rpc.migrate>> | Extract<MigrateOutcome, { kind: "failed" }>>(
    ui,
    "Migrate failed",
    () => rpc.migrate({}),
    (error) => ({ kind: "failed", message: toErrorMessage(error) }),
  )
  if ("kind" in result) return result
  if (!result.ok) {
    const message = `${result.code ?? "error"}: ${result.message ?? "migration failed"}`
    await ui.dialog.alert({ title: "Migration failed", message })
    return { kind: "failed", message }
  }
  const value = result.value as { path: string; removedKeys: string[]; preservedUnknownKeys: string[]; backup?: BackupInfo } | undefined
  if (value === undefined) {
    await ui.dialog.alert({ title: "Migration failed", message: "migration returned no result" })
    return { kind: "failed", message: "migration returned no result" }
  }
  return {
    kind: "done",
    path: value.path,
    backup: value.backup === undefined ? undefined : { path: value.backup.path },
    removedKeys: value.removedKeys,
    preservedUnknownKeys: value.preservedUnknownKeys,
  }
}
