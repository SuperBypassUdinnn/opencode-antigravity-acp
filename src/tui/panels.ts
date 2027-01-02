// Purpose: Dashboard panel helpers and action flows for the /antigravity TUI that run pure logic over an injected context and call v3 dashboard RPC methods only.
// Data & Logic Flow: each panel action (status, accounts, add account, re-auth, quick picker, quota, settings, advanced settings, doctor, migrate) reads rpc/ui/location/dialogTheme/desktop helpers from the context, invokes AntigravityDashboardRpc v3 methods, and renders results through centered custom dialog cards (with native fallbacks) and toasts.
// Key Components: DashboardContext, FooterQuotaBucket, FooterQuotaSnapshot, DashboardArea, DASHBOARD_AREAS, ADVANCED_SETTING_KEYS, formatAccountShortID, showDashboard, showStatus, showAccounts, showAddAccount, showQuickAccountPicker, showReauth, showQuota, showSettings, showDoctor, showMigrate, quotaRows, formatSettingProvenance, formatSettingPromptDescription, paginateDoctorReport

/**
 * Dashboard panel helpers and action flows for the `/antigravity` TUI (Config v3).
 *
 * Everything here is pure over an injected context `{ rpc; ui; location;
 * currentSessionID?; now?; pendingProfile?; onStateChanged?; onQuotaUpdated?;
 * dialogTheme?; openUrl?; copyText? }`: host dialogs and toasts plus the custom
 * card views in `./view` and desktop helpers in `./desktop-helpers`, no web UI,
 * no client-side credential or token storage.
 * Every panel action calls dashboard RPC methods only and never imports native
 * account modules.
 */

import { createComponent } from "solid-js"

import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { DialogOptions, DialogSelectOptions, UI } from "@opencode/plugin/tui/context"
import type { ConfigDiagnostic, LoadedConfig } from "../plugin/config/loader"
import type { DoctorReport } from "../plugin/doctor"
import type { BackupInfo } from "../plugin/config/writer"
import type { SettingView } from "../plugin/settings-service"
import { pickCompatibleFallbackModel } from "../plugin/profiles/model-catalog"
import { copyTextToClipboard, openUrlInBrowser } from "./desktop-helpers"
import { ADVANCED_SETTING_KEYS, formatSettingLabel, formatSettingListDescription, getSettingMetadata } from "./setting-metadata"
import type { DialogCardTheme, DialogFooterActionItem, SelectListOption, SettingChoiceOption } from "./view"

export type DashboardArea = "status" | "accounts" | "quota" | "settings" | "doctor" | "fork-upgrade"

export const PLUGIN_REPO_URL = "https://github.com/SuperBypassUdinnn/opencode-antigravity-provider"
export const FORK_REPO_URL = "https://github.com/SuperBypassUdinnn/opencode"
export const FORK_RELEASES_URL = "https://github.com/SuperBypassUdinnn/opencode/releases/latest"
const UPSTREAM_FORK_NOTICE =
  "Running on stock OpenCode. The fork adds structured edit diff cards, progressive mid-turn usage, zero-round-trip ctx.session.tool plus MCP resources/prompts, interactive question forms, shadow subagent sessions, and the live cache-state footer badge: select Upgrade to Fork above."

/** Five core dashboard areas in display order (Migrate lives in Doctor when needed). */
export const DASHBOARD_AREAS: ReadonlyArray<{ id: Exclude<DashboardArea, "fork-upgrade">; label: string; description: string }> = [
  { id: "status", label: "Status", description: "Session account, default account, runtime, login, and bench state" },
  { id: "accounts", label: "Accounts", description: "Add, select, set default, re-auth, retry after review, and delete accounts" },
  { id: "quota", label: "Quota", description: "On-demand agy usage with a 60-second cache and manual refresh" },
  { id: "settings", label: "Settings", description: "Editable registry keys with provenance, validation, and risky-save confirmation" },
  { id: "doctor", label: "Doctor", description: "Plugin diagnostics with copy-only commands and links to Settings/Migrate" },
]

interface DashboardModelApi {
  current?(): { readonly providerID: string; readonly modelID: string; readonly variant?: string } | undefined
  set?(
    model: { readonly providerID: string; readonly modelID: string; readonly variant?: string },
    options?: { readonly recent?: boolean },
  ): boolean
}

export interface FooterQuotaBucket {
  readonly window?: string
  readonly group?: string
  readonly remainingPercent?: number
  readonly resetsAt?: string
}

export interface FooterQuotaSnapshot {
  readonly accountID: string
  readonly buckets: readonly FooterQuotaBucket[]
  readonly fetchedAt: number
}

/** The narrow injected context every dashboard action runs over. */
export interface DashboardContext {
  rpc: RpcClient<typeof AntigravityDashboardRpc>
  ui: Pick<UI, "dialog" | "toast"> & { model?: DashboardModelApi }
  location: { directory: string }
  currentSessionID?: string
  now?: () => number
  pendingProfile?: {
    get(): string | undefined
    set(id: string | undefined): void
  }
  onStateChanged?: (info?: { readonly accountCount?: number }) => void
  onQuotaUpdated?: (snapshot: FooterQuotaSnapshot) => void
  dialogTheme?: DialogCardTheme
  hostKind?: "fork" | "upstream"
  openUrl?: (url: string) => boolean
  copyText?: (text: string) => boolean
}

const ACP_PROVIDER_ID = "antigravity-provider"
const QUOTA_CACHE_TTL_MS = 60_000
const CLEAR_PENDING_VALUE = "__clear_pending__"
const ADD_ACCOUNT_VALUE = "__add_account__"
const ADVANCED_SETTINGS_VALUE = "__advanced_settings__"
const UNSET_SENTINEL = "__unset__"
const ACCOUNT_ADD_BIND = "ctrl+g"
const ACCOUNT_CLEAR_PENDING_BIND = "ctrl+y"
const UUIDV4_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const NO_ACCOUNT_EMPTY_MESSAGE = "No Antigravity accounts configured. Select Add account... to sign in."

type AccountEntry = Awaited<ReturnType<DashboardContext["rpc"]["accounts"]>>["accounts"][number]

/** Returns the first 8 characters for lowercase UUIDv4 IDs, or the full ID for legacy slugs. */
export function formatAccountShortID(accountID: string): string {
  return UUIDV4_ID_REGEX.test(accountID) ? accountID.slice(0, 8) : accountID
}

function formatAccountDisplayLabel(account: { id: string; accountEmail?: string }): string {
  if (account.accountEmail !== undefined && account.accountEmail !== "") {
    return account.accountEmail
  }
  return formatAccountShortID(account.id)
}

export function formatQuotaCacheState(fetchedAt: number, now: number): { fresh: boolean; ageSeconds: number; label: string } {
  const ageMs = now - fetchedAt
  const ageSeconds = Math.max(0, Math.floor(ageMs / 1_000))
  const fresh = ageMs < QUOTA_CACHE_TTL_MS
  const ttlSeconds = QUOTA_CACHE_TTL_MS / 1_000
  const label = fresh
    ? `quota cache fresh · ${ageSeconds}s old (${ttlSeconds}s TTL)`
    : `quota cache stale · ${ageSeconds}s old (${ttlSeconds}s TTL, press r)`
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

/** Compact remaining countdown until `iso` relative to `now`, e.g. `(2d 13h 35m)`. */
function formatResetCountdown(iso: string | undefined, now: number): string {
  if (iso === undefined || iso === "") return ""
  const target = new Date(iso).getTime()
  if (Number.isNaN(target)) return ""
  const diffMs = target - now
  if (diffMs <= 0) return " (ready)"
  const totalMinutes = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return ` (${days}d ${hours}h ${minutes}m)`
  if (hours > 0) return ` (${hours}h ${minutes}m)`
  return ` (${minutes}m)`
}

/** Quota popup rows mirroring the `agy usage` shape: one line per model group
 * (Gemini Models, Claude and GPT models) separated by a blank line and its 1w/5h
 * tiers with two-decimal remaining percent and optional countdown. */
export function quotaRows(
  buckets: Array<{ label: string; group?: string; window?: string; remainingPercent?: number; resetsAt?: string }> | undefined,
  opts: { timeZone?: string; now?: number } = {},
): string[] {
  if (buckets === undefined) return ["Quota has not been loaded yet."]
  if (buckets.length === 0) return ["No quota buckets reported by agy usage."]
  const rows: string[] = []
  let lastGroup: string | undefined
  for (const bucket of buckets) {
    if (bucket.group !== lastGroup) {
      if (bucket.group !== undefined && bucket.group !== "") {
        if (lastGroup !== undefined) rows.push("")
        rows.push(bucket.group)
      }
      lastGroup = bucket.group
    }
    const tier = bucket.window === "weekly" ? "1w" : bucket.window === "5h" ? "5h" : bucket.label
    const remaining =
      bucket.remainingPercent === undefined ? "unknown remaining" : `${bucket.remainingPercent.toFixed(2)}% left`
    const missingReset = bucket.resetsAt === undefined || bucket.resetsAt === ""
    const reset = missingReset
      ? bucket.remainingPercent === 100
        ? "timer not started"
        : "reset time unknown"
      : `${formatResetStamp(bucket.resetsAt, opts)}${opts.now !== undefined ? formatResetCountdown(bucket.resetsAt, opts.now) : ""}`
    rows.push(`  ${tier}: ${remaining} · ${reset}`)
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
  if (view.locked === true) {
    parts.push(`locked: ${view.lockedReason ?? "unavailable on this OpenCode host"}`)
  } else if (!view.editable) {
    parts.push("not editable through the dashboard")
  }
  if (view.hostNote !== undefined && view.locked !== true) {
    parts.push(view.hostNote)
  }
  if (view.risk === "risky") {
    parts.push(`risk: ${view.reason ?? view.key}`)
  }
  return parts.join("; ")
}

export function buildManualLoginInstructions(accountID: string, home: string): string {
  return [
    `Account ${accountID} is not signed in.`,
    `  HOME="${shellDoubleQuote(home)}" agy login --no-browser`,
    "After signing in, open Status and choose Retry after review, or poll account login status, to recheck whether the account is signed in.",
  ].join("\n")
}

/** Escape a value for safe interpolation inside a double-quoted shell word.
 * Double quote, backslash, dollar, and backtick are backslash-escaped so a
 * hostile account home cannot break out of the `HOME="..."` command. */
function shellDoubleQuote(value: string): string {
  return value.replace(/[\\"$`]/g, (ch) => `\\${ch}`)
}

function formatSettingValue(value: unknown): string {
  if (value === undefined || value === null) return String(value)
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

export function formatSettingPromptDescription(view: SettingView): string {
  const meta = getSettingMetadata(view.key)
  const lines: string[] = [
    `Key: ${view.key}`,
    `Default: ${formatSettingValue(view.defaultValue)}`,
    `Current: ${formatSettingValue(view.effective)}`,
    meta.detail,
  ]
  if (meta.recommendation !== undefined) {
    lines.push(`Recommended: ${meta.recommendation}`)
  }
  if (view.hostNote !== undefined) {
    lines.push(`Host note: ${view.hostNote}`)
  }
  if (view.lockedValues !== undefined && view.lockedValues.length > 0 && view.lockedReason !== undefined) {
    lines.push(`Locked option(s) (${view.lockedValues.join(", ")}): ${view.lockedReason}`)
  }
  if (view.key === "agy_path") {
    lines.push("Enter an executable name in PATH (e.g. agy) or an absolute path.")
  }
  if (view.valueType === "string-array") {
    lines.push('Enter a JSON array (e.g. ["a","b"]) or comma-separated values.')
  }
  if (view.validation === "invalid-fallback") {
    lines.push(`Validation: invalid-fallback (${view.validationMessage ?? "invalid value"})`)
  }
  if (view.restartPending) {
    lines.push("Restart pending: applies on the next agy spawn.")
  }
  return lines.join("\n")
}

function formatAccountVerificationStatus(account: AccountEntry): string {
  if (account.bench === undefined) return "verified"
  switch (account.bench.kind) {
    case "verification_required":
      return "needs verification"
    case "tos_disabled":
      return "tos disabled"
    case "license_required":
      return "needs license"
    default:
      return account.bench.kind
  }
}

function formatAccountDescription(account: AccountEntry): string {
  return formatAccountVerificationStatus(account)
}

/** Compact one-line quota summary for switch-account picker descriptions, e.g.
 * `G • 5h: 50%, 1w: 40%; C • 5h: 80%, 1w: 60%`. */
export function formatQuotaSummary(
  buckets:
    | ReadonlyArray<{ label: string; group?: string; window?: string; remainingPercent?: number }>
    | undefined,
): string | undefined {
  if (buckets === undefined || buckets.length === 0) return undefined

  const formatTiers = (
    groupBuckets: ReadonlyArray<{ window?: string; remainingPercent?: number }>,
  ): string | undefined => {
    const fiveHour = groupBuckets.find(
      (b) => b.window === "5h" && typeof b.remainingPercent === "number" && Number.isFinite(b.remainingPercent),
    )
    const weekly = groupBuckets.find(
      (b) =>
        (b.window === "weekly" || b.window === "7d") &&
        typeof b.remainingPercent === "number" &&
        Number.isFinite(b.remainingPercent),
    )
    const parts: string[] = []
    if (fiveHour?.remainingPercent !== undefined) {
      parts.push(`5h: ${Math.round(fiveHour.remainingPercent)}%`)
    }
    if (weekly?.remainingPercent !== undefined) {
      parts.push(`1w: ${Math.round(weekly.remainingPercent)}%`)
    }
    return parts.length > 0 ? parts.join(", ") : undefined
  }

  const geminiBuckets = buckets.filter((b) => (b.group ?? "").toLowerCase().includes("gemini"))
  const claudeBuckets = buckets.filter((b) => {
    const group = (b.group ?? "").toLowerCase()
    return group.includes("claude") || group.includes("gpt")
  })
  const segments: string[] = []
  const geminiText = formatTiers(geminiBuckets)
  if (geminiText !== undefined) segments.push(`G • ${geminiText}`)
  const claudeText = formatTiers(claudeBuckets)
  if (claudeText !== undefined) segments.push(`C • ${claudeText}`)
  if (segments.length > 0) return segments.join("; ")

  const ungrouped = buckets.filter((b) => b.group === undefined || b.group === "")
  return formatTiers(ungrouped)
}

function formatBenchRefusal(label: string, bench: NonNullable<AccountEntry["bench"]>): string {
  const appeal = bench.appealUrl !== undefined && bench.appealUrl !== "" ? ` appeal: ${bench.appealUrl}` : ""
  return `Account ${label} is benched (${bench.kind}): ${bench.message}${appeal}`
}

function parseStringArrayInput(input: string): { ok: true; value: string[] } | { ok: false; error: string } {
  const trimmed = input.trim()
  if (trimmed === "") return { ok: true, value: [] }
  if (trimmed.startsWith("[")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      return { ok: false, error: `invalid JSON array: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      return { ok: false, error: "expected a JSON array of strings" }
    }
    return { ok: true, value: parsed }
  }
  return {
    ok: true,
    value: trimmed
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  }
}

interface WideContentDialog<Content> {
  show(render: () => Content, onClose?: () => void): void
  set(options: Parameters<UI["dialog"]["set"]>[0]): void
}

type DialogSize = NonNullable<DialogOptions["size"]>

function applyDialogOptions(dialog: Pick<UI["dialog"], "set">, options: DialogOptions): void {
  if (typeof dialog.set !== "function") return
  try {
    dialog.set(options)
  } catch (error) {
    // Host mocks or older hosts may reject set() on certain dialog kinds.
    void error
  }
}

function openSelectDialog<Value>(
  dialog: DashboardContext["ui"]["dialog"],
  options: DialogSelectOptions<Value>,
  size: DialogSize = "medium",
): Promise<Value | undefined> {
  const pending = dialog.select(options)
  applyDialogOptions(dialog, { size, centered: true })
  return pending
}

async function openSelectCard(
  ctx: DashboardContext,
  opts: {
    readonly title: string
    readonly options: readonly SelectListOption[]
    readonly current?: string
    readonly placeholder?: string
    readonly emptyMessage?: string
    readonly compactRows?: boolean
    readonly size?: DialogSize
    readonly actions?: ReadonlyArray<{
      readonly id: string
      readonly bind: string
      readonly title: string
      readonly onTrigger: () => void
    }>
  },
): Promise<string | undefined> {
  const { ui } = ctx
  const size = opts.size ?? "medium"
  if (!hasCustomDialog(ui)) {
    return openSelectDialog(
      ui.dialog,
      {
        title: opts.title,
        current: opts.current,
        placeholder: opts.placeholder,
        options: opts.options.map((opt) => ({ ...opt })),
        actions: opts.actions?.map((action) => ({
          bind: action.bind,
          title: action.title,
          selection: "none" as const,
          side: "right" as const,
          onTrigger: action.onTrigger,
        })),
      },
      size,
    )
  }
  const { renderSelectListView } = await import("./view")
  return showCustomDialog<string | undefined>(
    ui.dialog,
    (finish) =>
      createComponent(renderSelectListView, {
        title: opts.title,
        options: opts.options,
        initialValue: opts.current,
        placeholder: opts.placeholder,
        emptyMessage: opts.emptyMessage,
        compactRows: opts.compactRows,
        actions: opts.actions?.map((action) => ({
          id: action.id,
          key: action.bind,
          title: action.title,
          onTrigger: () => {
            action.onTrigger()
            finish(undefined)
          },
        })),
        theme: ctx.dialogTheme,
        onSelect: (value) => finish(value),
        onCancel: () => finish(undefined),
      }),
    undefined,
    { size, centered: true },
  )
}

function hasCustomDialog(ui: DashboardContext["ui"]): boolean {
  return typeof ui.dialog.show === "function" && typeof ui.dialog.set === "function"
}

// Content factories passed here must return real Solid components via
// createComponent (never plain function calls): the card views register
// their keyboard listeners inside onMount, which only runs with component
// ownership under the host mount tree. Plain calls render the JSX but leave
// the cards dead to keyboard input.
async function showCustomDialog<Result, Content = unknown>(
  dialog: WideContentDialog<Content> & { clear(): void },
  render: (finish: (result: Result) => void) => Content,
  onCloseResult: Result,
  options: { size?: DialogSize; centered?: boolean } = {},
): Promise<Result> {
  const { size = "medium", centered = true } = options
  let closed = false
  let settled = false
  let resolveResult!: (result: Result) => void
  const wait = new Promise<Result>((resolve) => {
    resolveResult = resolve
  })
  const done = (result: Result): void => {
    if (settled) return
    settled = true
    resolveResult(result)
  }
  dialog.show(
    () =>
      render((result) => {
        done(result)
        dialog.clear()
      }),
    () => {
      closed = true
      done(onCloseResult)
    },
  )
  if (!closed) {
    applyDialogOptions(dialog, { size, centered })
  }
  return wait
}

interface CardAlertOptions {
  readonly title: string
  readonly message: string
  readonly okLabel?: string
  readonly extraActions?: readonly DialogFooterActionItem[]
  readonly bindings?: Readonly<Record<string, string>>
  readonly onExtraAction?: (action: string) => void
  readonly size?: DialogSize
}

async function showCardAlert(ctx: DashboardContext, opts: CardAlertOptions): Promise<string> {
  const { ui } = ctx
  const size = opts.size ?? "medium"
  if (!hasCustomDialog(ui)) {
    const pending = ui.dialog.alert({ title: opts.title, message: opts.message })
    applyDialogOptions(ui.dialog, { size, centered: true })
    await pending
    return "ok"
  }
  const { renderAlertView } = await import("./view")
  return showCustomDialog<string>(
    ui.dialog,
    (finish) =>
      createComponent(renderAlertView, {
        title: opts.title,
        message: opts.message,
        okLabel: opts.okLabel,
        extraActions: opts.extraActions,
        bindings: opts.bindings,
        theme: ctx.dialogTheme,
        onOk: () => finish("ok"),
        onExtraAction: (action) => {
          opts.onExtraAction?.(action)
          finish(action)
        },
      }),
    "close",
    { size, centered: true },
  )
}

interface CardConfirmOptions {
  readonly title: string
  readonly message: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly defaultFocused?: "confirm" | "cancel"
  readonly size?: DialogSize
}

async function showCardConfirm(ctx: DashboardContext, opts: CardConfirmOptions): Promise<boolean> {
  const { ui } = ctx
  const size = opts.size ?? "medium"
  if (!hasCustomDialog(ui)) {
    const pending = ui.dialog.confirm({
      title: opts.title,
      message: opts.message,
      label: {
        confirm: opts.confirmLabel ?? "Confirm",
        cancel: opts.cancelLabel ?? "Cancel",
      },
    })
    applyDialogOptions(ui.dialog, { size, centered: true })
    return (await pending) === true
  }
  const { renderConfirmView } = await import("./view")
  return showCustomDialog<boolean>(
    ui.dialog,
    (finish) =>
      createComponent(renderConfirmView, {
        title: opts.title,
        message: opts.message,
        confirmLabel: opts.confirmLabel,
        cancelLabel: opts.cancelLabel,
        defaultFocused: opts.defaultFocused,
        theme: ctx.dialogTheme,
        onResult: (confirmed) => finish(confirmed),
      }),
    false,
    { size, centered: true },
  )
}

interface CardPromptOptions {
  readonly title: string
  readonly description?: string
  readonly placeholder?: string
  readonly value?: string
  readonly size?: DialogSize
}

async function showCardPrompt(
  ctx: DashboardContext,
  opts: CardPromptOptions,
): Promise<string | undefined> {
  const { ui } = ctx
  const size = opts.size ?? "medium"
  if (!hasCustomDialog(ui)) {
    // Do not call dialog.set({ centered: true }) on native prompt fallback:
    // the Rust host rejects centered positioning on native prompts.
    return ui.dialog.prompt({
      title: opts.title,
      description: opts.description,
      placeholder: opts.placeholder,
      value: opts.value,
    })
  }
  const { renderPromptView } = await import("./view")
  return showCustomDialog<string | undefined>(
    ui.dialog,
    (finish) =>
      createComponent(renderPromptView, {
        title: opts.title,
        description: opts.description,
        placeholder: opts.placeholder,
        initialValue: opts.value,
        theme: ctx.dialogTheme,
        onSubmit: (value) => finish(value),
        onCancel: () => finish(undefined),
      }),
    undefined,
    { size, centered: true },
  )
}

interface LoginCodeDialogOptions {
  readonly title: string
  readonly intro: string
  readonly url: string
  readonly codePrompt?: string
  readonly placeholder?: string
}

async function showLoginCodeDialog(
  ctx: DashboardContext,
  opts: LoginCodeDialogOptions,
): Promise<string | undefined> {
  const openUrl = ctx.openUrl ?? openUrlInBrowser
  const copyText = ctx.copyText ?? copyTextToClipboard
  const opened = openUrl(opts.url)
  const statusMessage = opened
    ? "Opened sign-in URL in your browser. Paste the authorization code below."
    : "Open the URL in a browser, then paste the authorization code below."

  if (!hasCustomDialog(ctx.ui)) {
    await showCardAlert(ctx, {
      title: opts.title,
      message: `${opts.intro}\n\n${opts.url}\n\n${statusMessage}`,
      size: "large",
    })
    const raw = await showCardPrompt(ctx, {
      title: "Paste authorization code",
      description: opts.codePrompt ?? "Paste the code from the sign-in page.",
      placeholder: opts.placeholder ?? "Authorization code",
    })
    const trimmed = raw?.trim()
    return trimmed !== undefined && trimmed !== "" ? trimmed : undefined
  }

  const { renderLoginCodeView } = await import("./view")
  const result = await showCustomDialog<string | undefined>(
    ctx.ui.dialog,
    (finish) =>
      createComponent(renderLoginCodeView, {
        title: opts.title,
        intro: opts.intro,
        url: opts.url,
        codePrompt: opts.codePrompt,
        placeholder: opts.placeholder,
        statusMessage,
        theme: ctx.dialogTheme,
        onCopyUrl: () => copyText(opts.url),
        onSubmit: (code) => finish(code),
        onCancel: () => finish(undefined),
      }),
    undefined,
    { size: "large", centered: true },
  )
  const trimmed = result?.trim()
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined
}

function verificationDialogTitle(errorKind: string | undefined): string {
  if (errorKind === "tos_disabled") return "Account appeal required"
  if (errorKind === "license_required") return "Account license required"
  return "Account verification required"
}

async function showVerificationDialog(
  ctx: DashboardContext,
  opts: { readonly title: string; readonly message: string; readonly url: string },
): Promise<void> {
  const openUrl = ctx.openUrl ?? openUrlInBrowser
  const copyText = ctx.copyText ?? copyTextToClipboard
  const opened = openUrl(opts.url)
  const hint = opened
    ? "Opened verification URL in your browser."
    : "Open this verification URL in your browser, complete verification, then try signing in again."
  const message = `${opts.message}\n\n${opts.url}\n\n${hint}`

  if (!hasCustomDialog(ctx.ui)) {
    await showCardAlert(ctx, { title: opts.title, message, size: "large" })
    return
  }

  const { renderAlertView } = await import("./view")
  while (true) {
    const action = await showCustomDialog<string>(
      ctx.ui.dialog,
      (finish) =>
        createComponent(renderAlertView, {
          title: opts.title,
          message,
          extraActions: [
            { title: "open url", key: "o", onTrigger: () => finish("open") },
            { title: "copy url", key: "alt+c", onTrigger: () => finish("copy") },
          ],
          bindings: { o: "open", copy: "copy" },
          theme: ctx.dialogTheme,
          onOk: () => finish("ok"),
          onExtraAction: (next) => finish(next),
        }),
      "close",
      { size: "large", centered: true },
    )
    if (action === "open") {
      const reopened = openUrl(opts.url)
      await ctx.ui.toast.show({
        title: reopened ? "Opened URL" : "Browser unavailable",
        message: reopened
          ? "Opened verification URL in your browser."
          : "Could not open browser automatically; open the URL manually.",
        variant: reopened ? "info" : "warning",
      })
      continue
    }
    if (action === "copy") {
      const copied = copyText(opts.url)
      await ctx.ui.toast.show({
        title: copied ? "Copied URL" : "Copy unavailable",
        message: copied
          ? "Copied verification URL to clipboard."
          : "Clipboard unavailable; copy the URL manually.",
        variant: copied ? "info" : "warning",
      })
      continue
    }
    return
  }
}

function formatLoginMessageSuffix(signedIn: boolean, message: string | undefined): string {
  const trimmed = message?.trim()
  if (trimmed === undefined || trimmed === "") return ""
  const normalized = trimmed.toLowerCase().replace(/\.+$/, "")
  const redundant = signedIn ? "signed in" : "not signed in"
  if (normalized === redundant) return ""
  return ` - ${trimmed}`
}

async function alertFailure(ctx: DashboardContext, title: string, error: unknown): Promise<void> {
  await showCardAlert(ctx, { title, message: String(error ?? "an unexpected error occurred") })
}

async function confirmAction(
  ctx: DashboardContext,
  title: string,
  message: string,
  labels: { confirm: string; cancel: string },
  defaultFocused?: "confirm" | "cancel",
): Promise<boolean> {
  return showCardConfirm(ctx, {
    title,
    message,
    confirmLabel: labels.confirm,
    cancelLabel: labels.cancel,
    defaultFocused,
  })
}

type DashboardStatusPayload = Awaited<ReturnType<DashboardContext["rpc"]["status"]>>

export type DashboardStatus =
  | { available: false; hostKind?: "fork" | "upstream" }
  | ({ available: true } & DashboardStatusPayload)

/** Formats live dashboard state for the Status option description without raw home paths. */
export function statusDescription(status: DashboardStatus): string {
  if (!status.available) return "state unavailable"
  if (status.accountCount === 0 || status.defaultAccount === undefined) {
    return "no account configured; open Accounts and select Add account..."
  }
  const session = status.activeAccount ?? status.defaultAccount
  const sessionLabel = formatAccountDisplayLabel(session)
  const defaultLabel = formatAccountDisplayLabel(status.defaultAccount)
  const parts: string[] = [
    `session: ${sessionLabel}`,
    `default: ${defaultLabel}`,
  ]
  if (status.bench !== undefined && status.activeAccount !== undefined) {
    parts.push(`bench: ${status.bench.kind}: ${status.bench.message}`)
  }
  return parts.join("\n")
}

/** Builds the menu options: five core areas plus Upgrade to Fork on upstream hosts. */
export function dashboardMenuOptions(status: DashboardStatus): { title: string; value: string; description: string }[] {
  const options: { title: string; value: string; description: string }[] = DASHBOARD_AREAS.map((area) => ({
    title: area.label,
    value: area.id,
    description: area.id === "status" ? statusDescription(status) : area.description,
  }))
  if (status.hostKind === "upstream") {
    options.push({
      title: "Upgrade to Fork",
      value: "fork-upgrade",
      description: "Switch from stock OpenCode to the fork for structured edit diffs, progressive mid-turn usage, zero-round-trip host tools and MCP resources/prompts, interactive question forms, shadow subagents, and the live cache-state badge",
    })
  }
  return options
}

/** Opens the looping dashboard menu (custom card with repo link and upstream fork notice). */
export async function showDashboard(ctx: DashboardContext): Promise<void> {
  const { ui, rpc, currentSessionID } = ctx
  const openUrl = ctx.openUrl ?? openUrlInBrowser
  let selectedArea: string | undefined
  while (true) {
    let status: DashboardStatus
    try {
      status = { available: true, ...(await rpc.status({ sessionID: currentSessionID })) }
    } catch (error) {
      await alertFailure(ctx, "Fetch dashboard state failed", error)
      status = { available: false }
    }
    const effectiveHostKind = status.hostKind ?? ctx.hostKind
    const effectiveStatus: DashboardStatus =
      effectiveHostKind !== undefined ? { ...status, hostKind: effectiveHostKind } : status
    const options = dashboardMenuOptions(effectiveStatus)
    let choice: string | undefined
    if (hasCustomDialog(ui)) {
      const { renderDashboardMenuView } = await import("./view")
      const noticeLines = effectiveHostKind === "upstream" ? [UPSTREAM_FORK_NOTICE] : []
      choice = await showCustomDialog<string | undefined>(
        ui.dialog,
        (finish) =>
          createComponent(renderDashboardMenuView, {
            title: "Antigravity dashboard",
            options,
            initialValue: selectedArea,
            repoUrl: PLUGIN_REPO_URL,
            noticeLines,
            theme: ctx.dialogTheme,
            onSelect: (value) => finish(value),
            onOpenRepo: () => {
              const opened = openUrl(PLUGIN_REPO_URL)
              void ui.toast.show({
                title: opened ? "Opened repository" : "Browser unavailable",
                message: opened
                  ? PLUGIN_REPO_URL
                  : `Open manually: ${PLUGIN_REPO_URL}`,
                variant: opened ? "info" : "warning",
              })
            },
            onCancel: () => finish(undefined),
          }),
        undefined,
        { size: "medium", centered: true },
      )
    } else {
      choice = await openSelectDialog(ui.dialog, {
        title: "Antigravity dashboard",
        current: selectedArea,
        options,
      })
    }
    if (choice === undefined) return
    selectedArea = choice
    switch (choice) {
      case "status":
        await showStatus(ctx)
        break
      case "accounts":
        await showAccounts(ctx)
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
      case "fork-upgrade":
        await showForkUpgrade(ctx)
        break
    }
  }
}

/** Formats the read-only guide for upgrading from stock OpenCode to the fork. */
export function formatForkUpgradeGuide(): string[] {
  return [
    "Upgrade to the OpenCode fork (read-only guide)",
    "",
    "You are currently running stock upstream OpenCode. This plugin works out of",
    "the box on stock OpenCode (native tool cards via the aisdk-v3 language model",
    "path and host-tool bridging through the round-trip adapter), and the fork adds:",
    "",
    "  - Structured edit diff cards with minimal unified diffs",
    "  - Progressive mid-turn token usage updates",
    "  - Zero-round-trip ctx.session.tool execution plus MCP resources and prompts (ctx.mcp)",
    "  - Interactive question forms (ctx.session.form)",
    "  - Read-only shadow subagent sessions (ctx.session.shadow)",
    "  - Live session cache-state labels in the footer badge",
    "",
    `Fork repository: ${FORK_REPO_URL}`,
    `Latest releases: ${FORK_RELEASES_URL}`,
    "",
    "Manual install (Linux x64/arm64):",
    "  1. Download opencode-linux-*.tar.gz and SHA256SUMS-linux from Releases.",
    "  2. Verify checksum: sha256sum -c SHA256SUMS-linux --ignore-missing",
    "  3. Extract opencode to a directory on your PATH (for example ~/.local/bin)",
    "     and restart OpenCode.",
    "",
    "macOS / other platforms: clone the fork repository and build from source.",
    "This guide is read-only and never modifies your host binary automatically.",
  ]
}

/** Read-only Upgrade to Fork info card (only surfaced on stock upstream OpenCode). */
export async function showForkUpgrade(ctx: DashboardContext): Promise<void> {
  const { ui } = ctx
  const openUrl = ctx.openUrl ?? openUrlInBrowser
  const copyText = ctx.copyText ?? copyTextToClipboard
  const lines = formatForkUpgradeGuide()
  const { renderInfoView } = await import("./view")
  const forkBindings: Readonly<Record<string, "open-repo" | "open-releases" | "copy">> = {
    o: "open-repo",
    r: "open-releases",
    c: "copy",
  }
  while (true) {
    const action = await showKeyedInfoDialog<"open-repo" | "open-releases" | "copy">(
      ui.dialog,
      (onAction, onClose) =>
        createComponent(renderInfoView, {
          title: "Upgrade to Fork",
          lines,
          bindings: forkBindings,
          footerActions: [
            { title: "open repo", key: "o", onTrigger: () => onAction("open-repo") },
            { title: "releases", key: "r", onTrigger: () => onAction("open-releases") },
            { title: "copy link", key: "c", onTrigger: () => onAction("copy") },
          ],
          theme: ctx.dialogTheme,
          onClose,
          onAction,
        }),
      { size: "large", centered: true },
    )
    if (action === "open-repo") {
      const opened = openUrl(FORK_REPO_URL)
      await ui.toast.show({
        title: opened ? "Opened fork repository" : "Browser unavailable",
        message: opened ? FORK_REPO_URL : `Open manually: ${FORK_REPO_URL}`,
        variant: opened ? "info" : "warning",
      })
      continue
    }
    if (action === "open-releases") {
      const opened = openUrl(FORK_RELEASES_URL)
      await ui.toast.show({
        title: opened ? "Opened fork releases" : "Browser unavailable",
        message: opened ? FORK_RELEASES_URL : `Open manually: ${FORK_RELEASES_URL}`,
        variant: opened ? "info" : "warning",
      })
      continue
    }
    if (action === "copy") {
      const copied = copyText(FORK_RELEASES_URL)
      await ui.toast.show({
        title: copied ? "Copied releases URL" : "Copy unavailable",
        message: copied
          ? `Copied ${FORK_RELEASES_URL} to clipboard.`
          : `Clipboard unavailable; copy manually: ${FORK_RELEASES_URL}`,
        variant: copied ? "info" : "warning",
      })
      continue
    }
    return
  }
}

/** Status: session account, global default, runtime, and bench state
 * (or explicit zero-account empty state) inside a view-only info dialog. */
export async function showStatus(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let force = false

  while (true) {
    let result: DashboardStatusPayload
    try {
      result = force
        ? await rpc.status({ sessionID: currentSessionID, force: true })
        : await rpc.status({ sessionID: currentSessionID })
    } catch (error) {
      await alertFailure(ctx, "Status failed", error)
      return
    }
    force = false

    const lines: string[] = []
    let canRetry = false
    let retryAccount: AccountEntry | undefined

    if (result.accountCount === 0 || result.defaultAccount === undefined) {
      lines.push(NO_ACCOUNT_EMPTY_MESSAGE)
      lines.push("Runtime: ACP via agy (opencode-antigravity-provider)")
    } else {
      const defaultLabel = formatAccountDisplayLabel(result.defaultAccount)
      if (result.activeAccount !== undefined) {
        lines.push(`Session account: ${formatAccountDisplayLabel(result.activeAccount)}${result.activeAccount.currentDefault ? " (default)" : ""}`)
      } else if (currentSessionID === undefined) {
        const pendingID = ctx.pendingProfile?.get()
        if (pendingID !== undefined) {
          let pendingEmail: string | undefined
          try {
            const pendingAccount = (await rpc.accounts({})).accounts.find((account) => account.id === pendingID)
            pendingEmail = pendingAccount?.accountEmail
          } catch {
            // Fail open: fall back to the short account id below.
          }
          lines.push(`Pending account (next session): ${pendingEmail ?? formatAccountShortID(pendingID)}`)
        } else {
          lines.push(`Session account: ${defaultLabel} (default)`)
        }
      } else {
        lines.push(`Session account: ${defaultLabel} (default)`)
      }
      lines.push(`Global default: ${defaultLabel}`)
      if (result.bench !== undefined) {
        lines.push(`Bench: ${result.bench.kind}: ${result.bench.message}${result.bench.appealUrl ? ` appeal: ${result.bench.appealUrl}` : ""}`)
      }
      lines.push("Runtime: ACP via agy (opencode-antigravity-provider)")
      retryAccount = result.activeAccount ?? result.defaultAccount
      canRetry = result.bench !== undefined && retryAccount !== undefined
    }

    const bindings: Record<string, "refresh" | "retry"> = canRetry
      ? { r: "refresh", x: "retry" }
      : { r: "refresh" }

    const { renderInfoView } = await import("./view")
    const action = await showKeyedInfoDialog<"refresh" | "retry">(
      ui.dialog,
      (onAction, onClose) => {
        const footerActions: DialogFooterActionItem[] = [
          { title: "refresh", key: "r", onTrigger: () => onAction("refresh") },
          ...(canRetry
            ? [{ title: "retry after review", key: "x", onTrigger: () => onAction("retry") }]
            : []),
        ]
        return createComponent(renderInfoView, {
          title: "Antigravity status",
          lines,
          bindings,
          footerActions,
          theme: ctx.dialogTheme,
          onClose,
          onAction,
        })
      },
      { size: "medium", centered: true },
    )

    if (action === "refresh") {
      force = true
      continue
    }
    if (action === "retry" && canRetry && result.bench !== undefined && retryAccount !== undefined) {
      const label = formatAccountDisplayLabel(retryAccount)
      const kindLabel = result.activeAccount !== undefined ? "session" : "default"
      const confirmed = await showCardConfirm(ctx, {
        title: "Retry after review",
        message: `The ${kindLabel} account ${label} is benched (${result.bench.kind}). Clearing the bench requires an explicit retry after review. Retry now?`,
        confirmLabel: "Retry",
        cancelLabel: "Later",
      })
      if (confirmed) {
        try {
          await rpc.accountRetryAfterReview({ accountID: retryAccount.id })
          ctx.onStateChanged?.()
          await ui.toast.show({
            title: "Bench cleared",
            message: `Retry after review completed for account ${label}; the next turn starts fresh.`,
            variant: "success",
          })
          force = true
        } catch (error) {
          await alertFailure(ctx, "Retry after review failed", error)
        }
      }
      continue
    }
    return
  }
}

async function clearPendingAccount(ctx: DashboardContext): Promise<void> {
  ctx.pendingProfile?.set(undefined)
  ctx.onStateChanged?.()
  await ctx.ui.toast.show({
    title: "Pending account cleared",
    message: "Next Antigravity session will use the default account.",
    variant: "info",
  })
}

/** Add account flow: calls accountAddStart, shows sign-in URL, prompts code,
 * calls accountAddComplete, and distinguishes added vs refreshed accounts. */
export async function showAddAccount(ctx: DashboardContext): Promise<string | undefined> {
  const { rpc, ui } = ctx

  await ui.toast.show({
    title: "Adding account",
    message: "Starting sign-in...",
    variant: "info",
  })

  let started
  try {
    started = await rpc.accountAddStart({})
  } catch (error) {
    await alertFailure(ctx, "Add account failed", error)
    return undefined
  }
  if (!started.ok || started.pendingID === undefined || started.url === undefined || started.url === "") {
    if (started.verificationUrl !== undefined) {
      await showVerificationDialog(ctx, {
        title: "Account verification required",
        message: started.message,
        url: started.verificationUrl,
      })
      return undefined
    }
    const manual = started.manualCommand !== undefined && started.manualCommand !== ""
      ? `\n\nManual fallback:\n  ${started.manualCommand}`
      : ""
    await showCardAlert(ctx, {
      title: "Add account failed",
      message: `${started.message ?? "login did not produce a sign-in URL"}${manual}`,
    })
    return undefined
  }

  const code = await showLoginCodeDialog(ctx, {
    title: "Add Antigravity account",
    intro: "Open this sign-in URL in a browser:",
    url: started.url,
  })
  if (code === undefined || code === "") {
    try {
      await rpc.accountAddCancel?.({ pendingID: started.pendingID })
    } catch (error) {
      // Best-effort cancellation: TTL cleanup also reclaims abandoned staging homes.
      void error
    }
    return undefined
  }

  let result
  try {
    result = await rpc.accountAddComplete({ pendingID: started.pendingID, code })
  } catch (error) {
    await alertFailure(ctx, "Add account failed", error)
    return undefined
  }
  if (!result.ok) {
    if (result.verificationUrl !== undefined) {
      await showVerificationDialog(ctx, {
        title: verificationDialogTitle(result.errorKind),
        message: result.message ?? "Account verification required.",
        url: result.verificationUrl,
      })
      return undefined
    }
    const manual = result.manualCommand !== undefined && result.manualCommand !== ""
      ? `\n\nManual fallback:\n  ${result.manualCommand}`
      : ""
    await showCardAlert(ctx, {
      title: "Add account failed",
      message: `${result.message ?? "login did not complete"}${manual}`,
    })
    return undefined
  }

  ctx.onStateChanged?.()
  const label = result.accountEmail !== undefined && result.accountEmail !== ""
    ? result.accountEmail
    : result.accountID !== undefined
      ? formatAccountShortID(result.accountID)
      : "account"
  if (result.action === "refreshed") {
    await ui.toast.show({
      title: "Account refreshed",
      message: `Refreshed existing account ${label} without changing its sessions or state.`,
      variant: "success",
    })
  } else {
    await ui.toast.show({
      title: "Account added",
      message: `Added account ${label}.`,
      variant: "success",
    })
  }
  return result.accountID
}

function formatModelRef(modelID: string, variant?: string): string {
  return variant !== undefined && variant !== "" ? `${modelID}#${variant}` : modelID
}

async function checkAndApplyModelFallback(ctx: DashboardContext, accountID: string, label: string): Promise<void> {
  const { rpc, ui } = ctx
  const current = ui.model?.current?.()
  if (current?.providerID !== ACP_PROVIDER_ID) return
  if (typeof rpc.accountModels !== "function") return

  let res: Awaited<ReturnType<typeof rpc.accountModels>>
  try {
    res = await rpc.accountModels({ accountID })
  } catch (error) {
    // Fail open: never block or fail an account switch because model probing failed.
    void error
    return
  }
  if (!res || !res.ok || !res.available || res.wireModelIds.length === 0) return

  const supportedModels = res.wireModelIds.map((modelId) => ({ modelId, name: modelId }))
  const check = pickCompatibleFallbackModel({
    currentModelID: current.modelID,
    currentVariant: current.variant,
    supportedModels,
  })
  if (check.compatible || check.fallback === undefined) return

  const fromRef = formatModelRef(current.modelID, current.variant)
  const toRef = formatModelRef(check.fallback.modelID, check.fallback.variant)
  const setModel = ui.model?.set
  if (typeof setModel === "function") {
    const applied = setModel.call(
      ui.model,
      {
        providerID: ACP_PROVIDER_ID,
        modelID: check.fallback.modelID,
        ...(check.fallback.variant !== undefined ? { variant: check.fallback.variant } : {}),
      },
      { recent: true },
    )
    if (applied) {
      await ui.toast.show({
        title: "Model switched",
        message: `Switched model from ${fromRef} to ${toRef} because account ${label} does not support ${current.modelID}.`,
        variant: "info",
      })
      return
    }
  }

  await ui.toast.show({
    title: "Model incompatible with account",
    message: `Account ${label} does not support ${fromRef}. Switch manually to ${toRef}.`,
    variant: "warning",
  })
}

async function selectAccountForTarget(ctx: DashboardContext, account: AccountEntry): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  const label = formatAccountDisplayLabel(account)
  if (currentSessionID === undefined) {
    if (account.bench !== undefined) {
      await showCardAlert(ctx, {
        title: "Account selection refused",
        message: formatBenchRefusal(label, account.bench),
      })
      return
    }
    if (ctx.pendingProfile !== undefined) {
      ctx.pendingProfile.set(account.id)
      ctx.onStateChanged?.()
      await ui.toast.show({
        title: "Pending account",
        message: `Account ${label} selected for the next Antigravity session.`,
        variant: "success",
      })
      await checkAndApplyModelFallback(ctx, account.id, label)
      return
    }
    await showCardAlert(ctx, {
      title: "Account selection refused",
      message: "No active session is bound to this dashboard view, so no session account can be selected. Open the dashboard from a session, or set a default instead.",
    })
    return
  }

  let result
  try {
    result = await rpc.accountSelect({ sessionID: currentSessionID, accountID: account.id })
  } catch (error) {
    await alertFailure(ctx, "Account selection failed", error)
    return
  }
  if ("ok" in result && result.ok === true) {
    ctx.onStateChanged?.()
    if (result.unchanged === true) {
      await ui.toast.show({
        title: "Account unchanged",
        message: `Session already uses account ${label}.`,
        variant: "info",
      })
    } else if (result.continuedConversation === true) {
      await ui.toast.show({
        title: "Account selected",
        message: `Session now uses account ${label}. Conversation continues on the shared agy session (prompt cache starts fresh on the new account).`,
        variant: "info",
      })
    } else if (result.hadStoredSession === true) {
      await ui.toast.show({
        title: "Account selected",
        message: `Session now uses account ${label}. The next turn starts a fresh agy session and replays the OpenCode transcript; old agy-internal state and prompt cache do not carry over.`,
        variant: "info",
      })
    } else {
      await ui.toast.show({
        title: "Account selected",
        message: `Session now uses account ${label}.`,
        variant: "success",
      })
    }
    await checkAndApplyModelFallback(ctx, account.id, label)
    return
  }
  await showCardAlert(ctx, {
    title: "Account selection refused",
    message: `${result.code}: ${result.message}`,
  })
}

/** Deletes an account: confirmation, optional plugin-owned home deletion
 * (showing the raw home path only here), RPC call, immediate zero-account
 * notification, and default-promotion toast when applicable. */
async function deleteAccountAction(
  ctx: DashboardContext,
  account: AccountEntry,
  remainingCount: number,
): Promise<boolean> {
  const { rpc, ui } = ctx
  const label = formatAccountDisplayLabel(account)
  const confirmed = await confirmAction(
    ctx,
    "Delete account",
    `Remove ${label} from the configuration?`,
    { confirm: "Delete", cancel: "Cancel" },
    "cancel",
  )
  if (!confirmed) return false

  let deleteHome = false
  if (account.ownership === "plugin") {
    deleteHome = await confirmAction(
      ctx,
      "Delete account home",
      `Plugin-owned directory: ${account.home}\n\nDelete this home directory too? This cannot be undone.`,
      { confirm: "Delete home", cancel: "Keep home" },
      "cancel",
    )
  }

  try {
    const result = await rpc.accountDelete({ accountID: account.id, deleteHome })
    if (ctx.pendingProfile?.get() === account.id) {
      ctx.pendingProfile.set(undefined)
    }
    ctx.onStateChanged?.(remainingCount === 0 ? { accountCount: 0 } : undefined)
    const promotedNote = result.newDefaultAccountID !== undefined
      ? ` New default: ${
          result.newDefaultEmail !== undefined && result.newDefaultEmail !== ""
            ? result.newDefaultEmail
            : formatAccountShortID(result.newDefaultAccountID)
        }.`
      : ""
    await ui.toast.show({
      title: "Account deleted",
      message: `Account ${label} deleted (home: ${result.homeStatus}, cleared sessions: ${result.clearedSessions.length}).${promotedNote}`,
      variant: "success",
    })
    return true
  } catch (error) {
    await alertFailure(ctx, "Delete failed", error)
    return false
  }
}

/** Accounts: nested loops (Accounts list <-> Account actions) with ctrl+g to add
 * accounts, no Create profile or Rename actions, and an explicit empty state. */
export async function showAccounts(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let selectedAccountID: string | undefined

  while (true) {
    let accounts: AccountEntry[]
    try {
      accounts = (await rpc.accounts({})).accounts
    } catch (error) {
      await alertFailure(ctx, "Accounts failed", error)
      return
    }

    const pendingID = currentSessionID === undefined ? ctx.pendingProfile?.get() : undefined
    const options: Array<{ title: string; value: string; description?: string }> = accounts.map((account) => {
      const label = formatAccountDisplayLabel(account)
      const tags: string[] = []
      if (account.currentDefault) tags.push("- default")
      if (pendingID === account.id) tags.push("- next")
      if (account.bench !== undefined) tags.push("[benched]")
      return {
        title: tags.length > 0 ? `${label} ${tags.join(" ")}` : label,
        value: account.id,
        description: formatAccountDescription(account),
      }
    })
    if (selectedAccountID !== undefined && !options.some((option) => option.value === selectedAccountID)) {
      selectedAccountID = undefined
    }

    let triggered: "add" | "clear-pending" | undefined
    const actions: Array<{
      id: string
      bind: string
      title: string
      onTrigger: () => void
    }> = [
      {
        id: "add",
        bind: ACCOUNT_ADD_BIND,
        title: "Add account",
        onTrigger: () => {
          triggered = "add"
          ui.dialog.clear()
        },
      },
    ]
    if (currentSessionID === undefined && pendingID !== undefined) {
      actions.push({
        id: "clear-pending",
        bind: ACCOUNT_CLEAR_PENDING_BIND,
        title: "Clear pending account",
        onTrigger: () => {
          triggered = "clear-pending"
          ui.dialog.clear()
        },
      })
    }

    const choice = await openSelectCard(ctx, {
      title: "Accounts",
      current: selectedAccountID,
      options,
      emptyMessage: "No Antigravity accounts configured. Press ctrl+g to add an account.",
      compactRows: true,
      size: "medium",
      actions,
    })
    if (triggered === "clear-pending") {
      await clearPendingAccount(ctx)
      continue
    }
    if (triggered === "add") {
      await showAddAccount(ctx)
      continue
    }
    if (choice === undefined) return
    selectedAccountID = choice

    const account = accounts.find((entry) => entry.id === choice)
    if (account === undefined) continue
    const label = formatAccountDisplayLabel(account)
    let selectedAction: string | undefined

    while (true) {
      const actionOptions: Array<{ title: string; value: string; description?: string }> = [
        {
          title: "Use for this session",
          value: "select",
          description: currentSessionID === undefined && ctx.pendingProfile !== undefined
            ? "Queue for the next Antigravity session"
            : undefined,
        },
        { title: "Set default", value: "set-default" },
        { title: "Re-auth", value: "reauth" },
      ]
      if (account.bench?.kind === "verification_required") {
        actionOptions.push({ title: "Verify", value: "verify" })
      }
      if (account.bench !== undefined) {
        actionOptions.push({ title: "Retry after review", value: "retry" })
      }
      actionOptions.push(
        { title: "Delete", value: "delete" },
        { title: "Back", value: "back" },
      )
      if (selectedAction !== undefined && !actionOptions.some((option) => option.value === selectedAction)) {
        selectedAction = undefined
      }

      const action = await openSelectCard(ctx, {
        title: `Account ${label}`,
        current: selectedAction,
        options: actionOptions,
        size: "medium",
      })
      if (action === undefined || action === "back" || action === "cancel") break
      selectedAction = action

      switch (action) {
        case "select":
          await selectAccountForTarget(ctx, account)
          break
        case "set-default": {
          try {
            await rpc.accountSetDefault({ accountID: account.id })
            ctx.onStateChanged?.()
            await ui.toast.show({
              title: "Default account",
              message: `Account ${label} is now the default.`,
              variant: "success",
            })
          } catch (error) {
            await alertFailure(ctx, "Set default failed", error)
          }
          break
        }
        case "reauth":
          await showReauth(ctx, account.id, label)
          break
        case "verify": {
          const bench = account.bench
          if (bench?.kind !== "verification_required") break
          if (bench.appealUrl !== undefined && bench.appealUrl !== "") {
            await showVerificationDialog(ctx, {
              title: verificationDialogTitle(bench.kind),
              message: bench.message,
              url: bench.appealUrl,
            })
            const done = await confirmAction(
              ctx,
              "Verification complete?",
              `Clear the verification bench for ${label} and retry now?`,
              { confirm: "Clear & retry", cancel: "Not yet" },
            )
            if (done) {
              try {
                await rpc.accountRetryAfterReview({ accountID: account.id })
                ctx.onStateChanged?.()
                await ui.toast.show({
                  title: "Account verified",
                  message: `Cleared verification bench for account ${label}.`,
                  variant: "success",
                })
              } catch (error) {
                await alertFailure(ctx, "Retry after review failed", error)
              }
            }
          } else {
            const runReauth = await confirmAction(
              ctx,
              "Verify account",
              `No verification URL is stored for ${label}. Run Re-auth to trigger verification?`,
              { confirm: "Re-auth", cancel: "Cancel" },
            )
            if (runReauth) {
              await showReauth(ctx, account.id, label)
            }
          }
          break
        }
        case "retry": {
          try {
            await rpc.accountRetryAfterReview({ accountID: account.id })
            ctx.onStateChanged?.()
            await ui.toast.show({
              title: "Retry after review",
              message: `Retry after review completed for account ${label}.`,
              variant: "success",
            })
          } catch (error) {
            await alertFailure(ctx, "Retry after review failed", error)
          }
          break
        }
        case "delete": {
          const deleted = await deleteAccountAction(ctx, account, Math.max(0, accounts.length - 1))
          if (!deleted) continue
          break
        }
      }
      break
    }
  }
}

/** Single-step quick account picker invoked from the footer badge,
 * `/ag account`, `/ag-account`, and `/models`. */
export async function showQuickAccountPicker(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let accounts: AccountEntry[]
  try {
    accounts = (await rpc.accounts({})).accounts
  } catch (error) {
    await alertFailure(ctx, "Accounts failed", error)
    return
  }

  let activeAccountID: string | undefined
  if (currentSessionID !== undefined && accounts.length > 0) {
    try {
      const status = await rpc.status({ sessionID: currentSessionID })
      activeAccountID = (status.activeAccount ?? status.defaultAccount)?.id
    } catch (error) {
      await alertFailure(ctx, "Status failed", error)
    }
  }

  const pendingID = currentSessionID === undefined ? ctx.pendingProfile?.get() : undefined

  // Read cached quota summaries without spawning slow uncached agy usage
  // subprocesses, so the picker opens immediately even when quota is stale.
  const quotaSummaries = new Map<string, string>()
  if (typeof rpc.quotaGet === "function") {
    const settled = await Promise.allSettled(
      accounts.map((account) => rpc.quotaGet({ accountID: account.id, cacheOnly: true })),
    )
    for (const item of settled) {
      if (item.status !== "fulfilled") continue
      const res = item.value
      if (!res?.ok) continue
      const summary = formatQuotaSummary(res.buckets)
      if (summary !== undefined) {
        quotaSummaries.set(res.accountID, summary)
      }
    }
  }

  const options: Array<{ title: string; value: string; description?: string }> = accounts.map((account) => {
    const label = formatAccountDisplayLabel(account)
    const tags: string[] = []
    if (currentSessionID !== undefined && account.id === activeAccountID) tags.push("- current")
    if (account.currentDefault) tags.push("- default")
    if (currentSessionID === undefined && account.id === pendingID) tags.push("- next")
    if (account.bench !== undefined) tags.push("[benched]")
    const summary = quotaSummaries.get(account.id)
    const description =
      summary !== undefined
        ? account.bench !== undefined
          ? `${formatAccountVerificationStatus(account)} · ${summary}`
          : summary
        : formatAccountDescription(account)
    return {
      title: tags.length > 0 ? `${label} ${tags.join(" ")}` : label,
      value: account.id,
      description,
    }
  })

  if (currentSessionID === undefined && pendingID !== undefined) {
    options.push({
      title: "Clear pending account",
      value: CLEAR_PENDING_VALUE,
      description: `Stop queuing account ${formatAccountShortID(pendingID)} for the next session`,
    })
  }
  options.push({
    title: "Add account...",
    value: ADD_ACCOUNT_VALUE,
    description: accounts.length === 0 ? NO_ACCOUNT_EMPTY_MESSAGE : "Sign in to add or refresh an Antigravity account",
  })

  const choice = await openSelectCard(ctx, {
    title: "Switch Antigravity account",
    options,
    current: currentSessionID !== undefined ? activeAccountID : pendingID,
    size: "medium",
  })
  if (choice === undefined) return
  if (choice === CLEAR_PENDING_VALUE) {
    await clearPendingAccount(ctx)
    return
  }
  if (choice === ADD_ACCOUNT_VALUE) {
    await showAddAccount(ctx)
    return
  }

  const account = accounts.find((entry) => entry.id === choice)
  if (account === undefined) return
  await selectAccountForTarget(ctx, account)
}

/** Re-auth: single-stage sign-in inside an existing account's own home. */
export async function showReauth(ctx: DashboardContext, accountID: string, displayLabel?: string): Promise<void> {
  const { rpc, ui } = ctx
  const label = displayLabel ?? formatAccountShortID(accountID)

  await ui.toast.show({
    title: "Re-authenticating",
    message: `Starting sign-in for account ${label}...`,
    variant: "info",
  })

  let started
  try {
    started = await rpc.accountReauthStart({ accountID })
  } catch (error) {
    await alertFailure(ctx, `Re-auth failed for ${label}`, error)
    return
  }
  if (started.alreadySignedIn === true) {
    const emailPart =
      started.accountEmail !== undefined &&
      started.accountEmail !== "" &&
      started.accountEmail !== label
        ? ` as ${started.accountEmail}`
        : ""
    const overwrite = await confirmAction(
      ctx,
      `Overwrite credentials for ${label}?`,
      `Account ${label} is already signed in${emailPart}. Sign in again to overwrite existing credentials?`,
      { confirm: "Overwrite", cancel: "Cancel" },
      "cancel",
    )
    if (!overwrite) return
    try {
      started = await rpc.accountReauthStart({ accountID, force: true })
    } catch (error) {
      await alertFailure(ctx, `Re-auth failed for ${label}`, error)
      return
    }
  }
  if (started.url === undefined || started.url === "") {
    if (started.verificationUrl !== undefined) {
      await showVerificationDialog(ctx, {
        title: verificationDialogTitle(started.errorKind),
        message: started.message ?? "Account verification required.",
        url: started.verificationUrl,
      })
      return
    }
    const manual = started.manualCommand ?? buildManualLoginInstructions(label, "")
    await showCardAlert(ctx, {
      title: `Re-auth failed for ${label}`,
      message: `${started.message ?? "login did not produce a sign-in URL"}\n\nManual fallback:\n  ${manual}`,
    })
    await recheckLoginStatus(ctx, accountID, label)
    return
  }

  const code = await showLoginCodeDialog(ctx, {
    title: `Re-auth account ${label}`,
    intro: "Open this sign-in URL in a browser:",
    url: started.url,
  })
  if (code === undefined || code === "") return

  let result
  try {
    result = await rpc.accountReauthComplete({ accountID, code })
  } catch (error) {
    await alertFailure(ctx, `Re-auth failed for ${label}`, error)
    await recheckLoginStatus(ctx, accountID, label)
    return
  }
  if (result.ok === true || result.alreadySignedIn === true) {
    ctx.onStateChanged?.()
    const emailPart = result.accountEmail !== undefined && result.accountEmail !== ""
      ? ` as ${result.accountEmail}`
      : ""
    await ui.toast.show({
      title: "Signed in",
      message: `Signed in to account ${label}${emailPart}.`,
      variant: "success",
    })
    return
  }
  if (result.verificationUrl !== undefined) {
    await showVerificationDialog(ctx, {
      title: verificationDialogTitle(result.errorKind),
      message: result.message ?? "Account verification required.",
      url: result.verificationUrl,
    })
    return
  }
  const manual = result.manualCommand ?? buildManualLoginInstructions(label, "")
  await showCardAlert(ctx, {
    title: `Re-auth failed for ${label}`,
    message: `${result.message ?? "login did not complete"}\n\nManual fallback:\n  ${manual}`,
  })
  await recheckLoginStatus(ctx, accountID, label)
}

async function recheckLoginStatus(ctx: DashboardContext, accountID: string, label: string): Promise<void> {
  const { rpc } = ctx
  const recheck = await showCardConfirm(ctx, {
    title: "Recheck login status",
    message: `Recheck whether account ${label} is now signed in?`,
    confirmLabel: "Recheck",
    cancelLabel: "Cancel",
  })
  if (!recheck) return
  try {
    const status = await rpc.accountLoginStatus({ accountID })
    ctx.onStateChanged?.()
    const emailPart = status.accountEmail !== undefined && status.accountEmail !== ""
      ? ` as ${status.accountEmail}`
      : ""
    const messageSuffix = formatLoginMessageSuffix(status.signedIn, status.message)
    await showCardAlert(ctx, {
      title: "Login status",
      message: `${status.signedIn ? "signed in" : "not signed in"}${emailPart}${messageSuffix}`,
    })
  } catch (error) {
    await alertFailure(ctx, "Login status failed", error)
  }
}

/** Quota: view-only dialog displaying cache freshness and bucket rows. */
export async function showQuota(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID, now } = ctx
  let accountID: string
  let accountLabel: string
  try {
    const status = await rpc.status({ sessionID: currentSessionID })
    const target = status.activeAccount ?? status.defaultAccount
    if (status.accountCount === 0 || target === undefined) {
      await showCardAlert(ctx, { title: "Quota", message: NO_ACCOUNT_EMPTY_MESSAGE })
      return
    }
    accountID = target.id
    accountLabel = formatAccountDisplayLabel(target)
  } catch (error) {
    await alertFailure(ctx, "Quota failed", error)
    return
  }

  let force = false
  type QuotaResult = Awaited<ReturnType<DashboardContext["rpc"]["quotaGet"]>>
  const quotaCache = new Map<string, QuotaResult>()
  while (true) {
    const cached = !force ? quotaCache.get(accountID) : undefined
    let result: QuotaResult
    if (cached !== undefined && (now ? now() : Date.now()) - cached.fetchedAt < QUOTA_CACHE_TTL_MS) {
      result = cached
    } else {
      await ui.toast.show({
        title: "Quota",
        message: force ? "Fetching fresh quota..." : "Reading cached quota...",
        variant: "info",
      })
      try {
        result = await rpc.quotaGet({ accountID, force })
      } catch (error) {
        await alertFailure(ctx, "Quota failed", error)
        return
      }
      if (result.ok) {
        quotaCache.set(accountID, result)
      }
    }
    force = false

    const currentNow = now ? now() : Date.now()
    if (result.ok) {
      ctx.onQuotaUpdated?.({
        accountID,
        buckets: result.buckets,
        fetchedAt: result.fetchedAt,
      })
    }
    const state = formatQuotaCacheState(result.fetchedAt, currentNow)
    const rows = result.ok ? quotaRows(result.buckets, { now: currentNow }) : [`Error: ${result.error}`]
    const { renderInfoView } = await import("./view")
    const action = await showKeyedInfoDialog<"refresh" | "switch">(
      ui.dialog,
      (onAction, onClose) =>
        createComponent(renderInfoView, {
          title: `Quota - ${accountLabel}`,
          subtitle: state.label,
          lines: rows,
          bindings: { r: "refresh", s: "switch" } as const,
          footerActions: [
            { title: "refresh", key: "r", onTrigger: () => onAction("refresh") },
            { title: "switch account", key: "s", onTrigger: () => onAction("switch") },
          ],
          theme: ctx.dialogTheme,
          onClose,
          onAction,
        }),
      { size: "medium", centered: true },
    )

    if (action === "refresh") {
      force = true
      continue
    }
    if (action === "switch") {
      const outcome = await switchAccountForQuota(ctx, accountID, quotaCache)
      if (outcome.kind === "switched") {
        accountID = outcome.accountID
        accountLabel = outcome.label
      } else if (outcome.kind === "no-other-accounts") {
        await ui.toast.show({
          title: "Quota",
          message: "No other accounts are configured.",
          variant: "info",
        })
      }
      continue
    }
    return
  }
}

async function showKeyedInfoDialog<Action extends string, Content = unknown>(
  dialog: WideContentDialog<Content> & { clear(): void },
  render: (onAction: (action: Action) => void, onClose: () => void) => Content,
  options: { size?: DialogSize; centered?: boolean } = {},
): Promise<Action | "close"> {
  const { size = "medium", centered = true } = options
  return showCustomDialog<Action | "close", Content>(
    dialog,
    (finish) => render((action) => finish(action), () => finish("close")),
    "close",
    { size, centered },
  )
}

type QuotaSwitchOutcome =
  | { kind: "switched"; accountID: string; label: string }
  | { kind: "cancelled" }
  | { kind: "no-other-accounts" }

async function switchAccountForQuota(
  ctx: DashboardContext,
  currentAccountID: string,
  quotaCache?: Map<string, Awaited<ReturnType<DashboardContext["rpc"]["quotaGet"]>>>,
): Promise<QuotaSwitchOutcome> {
  const { rpc, ui } = ctx
  let accounts: AccountEntry[]
  try {
    accounts = (await rpc.accounts({})).accounts
  } catch (error) {
    await alertFailure(ctx, "Accounts failed", error)
    return { kind: "no-other-accounts" }
  }
  const otherAccounts = accounts.filter((account) => account.id !== currentAccountID)
  if (otherAccounts.length === 0) return { kind: "no-other-accounts" }

  const summaries = new Map<string, string>()
  const settled = await Promise.allSettled(
    otherAccounts.map(async (account) => {
      const res = await rpc.quotaGet({ accountID: account.id, force: false })
      return { accountID: account.id, res }
    }),
  )
  for (const item of settled) {
    if (item.status !== "fulfilled") continue
    const { accountID, res } = item.value
    if (!res.ok) continue
    quotaCache?.set(accountID, res)
    ctx.onQuotaUpdated?.({
      accountID,
      buckets: res.buckets,
      fetchedAt: res.fetchedAt,
    })
    const summary = formatQuotaSummary(res.buckets)
    if (summary !== undefined) {
      summaries.set(accountID, summary)
    }
  }

  const choice = await openSelectDialog(ui.dialog, {
    title: "Switch account",
    options: otherAccounts.map((account) => {
      const summary = summaries.get(account.id)
      const description =
        summary !== undefined
          ? account.bench !== undefined
            ? `${formatAccountVerificationStatus(account)} · ${summary}`
            : summary
          : formatAccountDescription(account)
      return {
        title: formatAccountDisplayLabel(account),
        value: account.id,
        description,
      }
    }),
  })
  if (choice === undefined) return { kind: "cancelled" }
  const picked = otherAccounts.find((account) => account.id === choice)
  return {
    kind: "switched",
    accountID: choice,
    label: picked !== undefined ? formatAccountDisplayLabel(picked) : formatAccountShortID(choice),
  }
}

type SettingEditInput =
  | { kind: "cancel" }
  | { kind: "invalid" }
  | { kind: "value"; value: unknown }

async function showSettingChoiceDialog(
  ctx: DashboardContext,
  opts: {
    readonly title: string
    readonly description: string
    readonly options: readonly SettingChoiceOption[]
    readonly initialValue?: string
  },
): Promise<string | undefined> {
  const { ui } = ctx
  if (!hasCustomDialog(ui)) {
    return openSelectDialog(ui.dialog, {
      title: opts.title,
      current: opts.initialValue,
      options: opts.options.map((option) => {
        const descParts: string[] = []
        if (option.current === true) descParts.push("current")
        if (option.recommended === true) descParts.push("recommended")
        if (option.locked === true) descParts.push(`locked - ${option.lockedReason ?? "unavailable on this OpenCode host"}`)
        if (option.description !== undefined && option.description !== "") descParts.push(option.description)
        return {
          title: option.label,
          value: option.value,
          description: descParts.length > 0 ? descParts.join("; ") : undefined,
          ...(option.locked === true ? { disabled: true } : {}),
        }
      }),
    })
  }
  const { renderSettingChoiceView } = await import("./view")
  return showCustomDialog<string | undefined>(
    ui.dialog,
    (finish) =>
      createComponent(renderSettingChoiceView, {
        title: opts.title,
        description: opts.description,
        options: opts.options,
        initialValue: opts.initialValue,
        theme: ctx.dialogTheme,
        onSelect: (value) => finish(value),
        onCancel: () => finish(undefined),
      }),
    undefined,
    { size: "medium", centered: true },
  )
}

async function promptSettingValue(ctx: DashboardContext, view: SettingView): Promise<SettingEditInput> {
  const meta = getSettingMetadata(view.key)
  const label = formatSettingLabel(view.key)
  const title = `Set ${label}`
  const promptDescription = formatSettingPromptDescription(view)
  const lockedValues = new Set(view.lockedValues ?? [])

  if (view.valueType === "boolean") {
    const choiceOptions: SettingChoiceOption[] = ["true", "false"].map((value) => {
      const isLocked = lockedValues.has(value)
      return {
        value,
        label: value,
        description: isLocked
          ? (view.lockedReason ?? meta.options?.[value])
          : meta.options?.[value],
        current: view.effective === (value === "true"),
        recommended: meta.recommendedValue === value,
        locked: isLocked,
        ...(isLocked && view.lockedReason !== undefined ? { lockedReason: view.lockedReason } : {}),
      }
    })
    const selected = await showSettingChoiceDialog(ctx, {
      title,
      description: promptDescription,
      options: choiceOptions,
      initialValue: view.effective === true ? "true" : "false",
    })
    if (selected === undefined) return { kind: "cancel" }
    if (lockedValues.has(selected)) {
      await showCardAlert(ctx, {
        title: `${selected} is unavailable`,
        message: view.lockedReason ?? `${view.key}=${selected} is locked on this OpenCode host.`,
      })
      return { kind: "invalid" }
    }
    return { kind: "value", value: selected === "true" }
  }

  if (view.valueType === "enum") {
    const options: SettingChoiceOption[] = []
    if (view.optional === true) {
      options.push({
        value: UNSET_SENTINEL,
        label: "(unset)",
        description: meta.options?.[UNSET_SENTINEL] ?? "Clear value and use default behavior.",
        current: view.effective === undefined,
        recommended: meta.recommendedValue === UNSET_SENTINEL,
      })
    }
    for (const option of view.enumValues ?? []) {
      const isLocked = lockedValues.has(option)
      options.push({
        value: option,
        label: option,
        description: isLocked
          ? (view.lockedReason ?? meta.options?.[option])
          : meta.options?.[option],
        current: view.effective === option,
        recommended: meta.recommendedValue === option,
        locked: isLocked,
        ...(isLocked && view.lockedReason !== undefined ? { lockedReason: view.lockedReason } : {}),
      })
    }
    const current = view.effective === undefined && view.optional === true
      ? UNSET_SENTINEL
      : typeof view.effective === "string"
        ? view.effective
        : undefined
    const selected = await showSettingChoiceDialog(ctx, {
      title,
      description: promptDescription,
      options,
      initialValue: current,
    })
    if (selected === undefined) return { kind: "cancel" }
    if (lockedValues.has(selected)) {
      await showCardAlert(ctx, {
        title: `${selected} is unavailable`,
        message: view.lockedReason ?? `${view.key}=${selected} is locked on this OpenCode host.`,
      })
      return { kind: "invalid" }
    }
    return { kind: "value", value: selected === UNSET_SENTINEL ? null : selected }
  }

  if (view.valueType === "number") {
    const input = await showCardPrompt(ctx, {
      title,
      description: promptDescription,
      value: String(view.effective ?? ""),
    })
    if (input === undefined) return { kind: "cancel" }
    const trimmed = input.trim()
    const num = trimmed === "" ? Number.NaN : Number(trimmed)
    if (!Number.isFinite(num)) {
      await showCardAlert(ctx, {
        title: "Invalid number",
        message: `Expected a finite number for ${view.key}, got "${input}".`,
      })
      return { kind: "invalid" }
    }
    return { kind: "value", value: num }
  }

  if (view.valueType === "string-array") {
    const input = await showCardPrompt(ctx, {
      title,
      description: promptDescription,
      value: Array.isArray(view.effective) ? view.effective.join(", ") : formatSettingValue(view.effective ?? ""),
    })
    if (input === undefined) return { kind: "cancel" }
    const parsed = parseStringArrayInput(input)
    if (!parsed.ok) {
      await showCardAlert(ctx, {
        title: "Invalid string list",
        message: `Could not parse ${view.key}: ${parsed.error}.`,
      })
      return { kind: "invalid" }
    }
    return { kind: "value", value: parsed.value }
  }

  const input = await showCardPrompt(ctx, {
    title,
    description: promptDescription,
    value: String(view.effective ?? ""),
  })
  if (input === undefined) return { kind: "cancel" }
  return { kind: "value", value: input }
}

interface LoadedSettingsList {
  settings: SettingView[]
  diagnostics: ConfigDiagnostic[]
  ignoredKeys: LoadedConfig["ignoredKeys"]
}

async function loadSettingsList(ctx: DashboardContext): Promise<LoadedSettingsList | undefined> {
  try {
    return (await ctx.rpc.settingsList({})) as LoadedSettingsList
  } catch (error) {
    await alertFailure(ctx, "Settings failed", error)
    return undefined
  }
}

async function editAndSaveSetting(ctx: DashboardContext, view: SettingView): Promise<void> {
  const { rpc, ui } = ctx
  if (view.locked === true) {
    await showCardAlert(ctx, {
      title: `${view.key} is locked`,
      message: view.lockedReason ?? `${view.key} is unavailable on this OpenCode host.`,
    })
    return
  }
  const edit = await promptSettingValue(ctx, view)
  if (edit.kind !== "value") return
  const parsed = edit.value

  const riskyUpdate =
    view.risk === "risky" &&
    ((view.key === "acp_auto_approve" && parsed === true) || (view.key === "acp_permission_fallback" && parsed === "allow"))

  if (riskyUpdate) {
    const consequence =
      view.key === "acp_auto_approve"
        ? "Enabling acp_auto_approve automatically approves every tool call without per-turn consent; tools can read files, run commands, and access the network without asking you first."
        : "Setting acp_permission_fallback to allow silently permits actions that would otherwise require approval."
    const confirmed = await showCardConfirm(ctx, {
      title: `Confirm risky change to ${view.key}`,
      message: `Security consequence: ${consequence}\n\nSave ${view.key} = ${formatSettingValue(parsed)} anyway?`,
      confirmLabel: "Save",
      cancelLabel: "Cancel",
      defaultFocused: "cancel",
    })
    if (!confirmed) {
      await ui.toast.show({ title: "Save cancelled", message: `No changes were written for ${view.key}.`, variant: "info" })
      return
    }
  }

  let result
  try {
    result = await rpc.settingsSave({ updates: { [view.key]: parsed }, confirmRisky: riskyUpdate })
  } catch (error) {
    await alertFailure(ctx, "Save failed", error)
    return
  }
  if (!result.ok) {
    await showCardAlert(ctx, { title: "Save failed", message: `${result.code ?? "error"}: ${result.message ?? "save failed"}` })
    return
  }
  const value = result.value
  if (value === undefined) {
    await showCardAlert(ctx, { title: "Save failed", message: "save returned no result" })
    return
  }
  ctx.onStateChanged?.()
  await ui.toast.show({ title: "Settings saved", message: `Saved ${view.key} to ${value.path}.`, variant: "success" })
  if (view.applies === "spawn") {
    await showCardAlert(ctx, {
      title: "Spawn-time setting pending",
      message: `${view.key} is a spawn-time setting; the saved value stays pending until the account runtime is recreated.`,
    })
  }
}

async function showAdvancedSettings(ctx: DashboardContext): Promise<void> {
  let selectedKey: string | undefined
  while (true) {
    const loaded = await loadSettingsList(ctx)
    if (loaded === undefined) return
    const advancedEditable = loaded.settings.filter(
      (view) => (view.editable || view.locked === true) && ADVANCED_SETTING_KEYS.has(view.key),
    )
    if (advancedEditable.length === 0) return
    if (selectedKey !== undefined && !advancedEditable.some((view) => view.key === selectedKey)) {
      selectedKey = undefined
    }

    const choice = await openSelectCard(ctx, {
      title: "Advanced settings",
      current: selectedKey,
      options: advancedEditable.map((view) => ({
        title: formatSettingLabel(view.key),
        value: view.key,
        description: formatSettingListDescription(view),
      })),
      size: "medium",
    })
    if (choice === undefined) return
    selectedKey = choice

    const view = loaded.settings.find((v) => v.key === choice)
    if (view === undefined) continue
    await editAndSaveSetting(ctx, view)
  }
}

/** Settings editor: looping list <-> typed key editor with an Advanced settings submenu. */
export async function showSettings(ctx: DashboardContext): Promise<void> {
  const { ui } = ctx
  let selectedSettingKey: string | undefined

  while (true) {
    const loaded = await loadSettingsList(ctx)
    if (loaded === undefined) return
    const { settings, diagnostics, ignoredKeys } = loaded

    const editable = settings.filter((view) => view.editable || view.locked === true)
    if (editable.length === 0) {
      const lines: string[] = ["No settings are editable through the dashboard."]
      for (const diagnostic of diagnostics) {
        lines.push(`Diagnostic: ${diagnostic.code}: ${diagnostic.message}`)
      }
      for (const ignored of ignoredKeys) {
        lines.push(`Ignored: ${ignored.key} (${ignored.source}): ${ignored.reason}`)
      }
      await showCardAlert(ctx, { title: "Settings", message: lines.join("\n") })
      return
    }

    const mainEditable = editable.filter((view) => !ADVANCED_SETTING_KEYS.has(view.key))
    const advancedEditable = editable.filter((view) => ADVANCED_SETTING_KEYS.has(view.key))
    const options: Array<{ title: string; value: string; description: string }> = mainEditable.map((view) => ({
      title: formatSettingLabel(view.key),
      value: view.key,
      description: formatSettingListDescription(view),
    }))
    if (advancedEditable.length > 0) {
      options.push({
        title: "Advanced settings...",
        value: ADVANCED_SETTINGS_VALUE,
        description: `${advancedEditable.length} rarely edited setting(s) (version floor, narration, MCP scope, allowlists, revert forks, and deid vault rules)`,
      })
    }
    if (selectedSettingKey !== undefined && !options.some((option) => option.value === selectedSettingKey)) {
      selectedSettingKey = undefined
    }

    const choice = await openSelectCard(ctx, {
      title: "Settings",
      current: selectedSettingKey,
      options,
      size: "medium",
    })
    if (choice === undefined) return
    selectedSettingKey = choice

    if (choice === ADVANCED_SETTINGS_VALUE) {
      await showAdvancedSettings(ctx)
      continue
    }

    const view = settings.find((v) => v.key === choice)
    if (view === undefined) continue
    await editAndSaveSetting(ctx, view)
  }
}

/** Formats a doctor report for the custom dialog surface without raw home paths. */
export function formatDoctorReport(report: DoctorReport, collectedAt?: number): string {
  const lines: string[] = [
    "Antigravity doctor",
    collectedAt === undefined
      ? "Snapshot is static until refreshed."
      : `Snapshot collected at ${new Date(collectedAt).toISOString()}; static until refreshed.`,
    "",
  ]
  lines.push(`agy: ${report.agy.path} - ${report.agy.reachable ? "reachable" : "not reachable"}${report.agy.error ? ` (${report.agy.error})` : ""}`)
  lines.push(`ACP: ${report.acp.available ? "available" : "not available"}${report.acp.capabilities.length > 0 ? ` (${report.acp.capabilities.join(", ")})` : ""}${report.acp.error ? ` (${report.acp.error})` : ""}`)
  const latestSchema = report.config.latestSchemaVersion ?? 3
  if (report.config.userConfigExists === false) {
    lines.push(`Config schema: v${latestSchema} (default; no user config file yet)`)
  } else if (report.config.needsMigration === true) {
    const currentLabel =
      report.config.schemaVersion !== undefined ? `v${report.config.schemaVersion}` : "unversioned"
    lines.push(`Config schema: ${currentLabel} (migration available; latest is v${latestSchema})`)
  } else {
    lines.push(`Config schema: v${report.config.schemaVersion ?? latestSchema} (latest)`)
  }
  if (report.activeProfile !== undefined) {
    const activeLabel =
      report.activeProfile.accountEmail !== undefined && report.activeProfile.accountEmail !== ""
        ? report.activeProfile.accountEmail
        : formatAccountShortID(report.activeProfile.id)
    lines.push(`Active account: ${activeLabel} (${report.activeProfile.ownership})`)
  }
  for (const { profileID, record } of report.benches) {
    lines.push(`Bench on ${formatAccountShortID(profileID)}: ${record.kind}: ${record.message}${record.appealUrl ? ` appeal: ${record.appealUrl}` : ""}`)
  }
  for (const diagnostic of report.config.diagnostics) {
    lines.push(`Config diagnostic: ${diagnostic.code}: ${diagnostic.message}${diagnostic.key ? ` (key: ${diagnostic.key})` : ""}`)
  }
  for (const ignored of report.config.ignoredKeys) {
    lines.push(`Ignored key: ${ignored.key} (${ignored.source}): ${ignored.reason}`)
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
  const expose = report.expose
  lines.push(`Tool parts: ${report.toolParts.mode} (${report.toolParts.provider ?? "narration"})`)
  lines.push(`Tool expose: ${expose.executionMode ?? "unavailable"}${expose.bridgeInjected ? " (bridge injected)" : ""}${expose.capabilities.length > 0 ? ` capabilities: ${expose.capabilities.join(", ")}` : ""}`)
  if (expose.allowlist.length > 0) {
    lines.push(`Allowlist: ${expose.allowlist.join(", ")}`)
  }
  const mcp = report.mcp
  lines.push(`MCP transport: ${mcp.transport}`)
  if (mcp.transport === "bridge") {
    const bridge = mcp.bridge
    if (bridge.failClosedReason !== undefined) {
      lines.push(`Bridge: inactive (fail-closed: ${bridge.failClosedReason})`)
    } else if (bridge.degraded) {
      lines.push(`Bridge: degraded (tools-only; missing: ${bridge.missingHostApis.join(", ")})`)
    } else {
      lines.push(`active surfaces: ${bridge.surfaces.join(", ")}`)
    }
  }
  if (mcp.ignoredHomeMirrorEntries.length > 0) {
    lines.push(`Ignored home mirror entries: ${mcp.ignoredHomeMirrorEntries.join(", ")}`)
  }
  for (const warning of mcp.customRootWarnings) {
    lines.push(`Custom root warning: ${warning}`)
  }
  for (const diagnostic of mcp.mirrorDiagnostics) {
    lines.push(`Mirror diagnostic: ${diagnostic}`)
  }
  for (const failure of mcp.reloadFailures) {
    lines.push(`Reload failure: ${failure}`)
  }
  lines.push("")
  lines.push("All commands above are copy-only: run them manually. Doctor never repairs state silently.")
  return lines.join("\n")
}

const DEFAULT_DOCTOR_PAGE_SIZE = 20

export interface PaginatedDoctorReport {
  readonly text: string
  readonly page: number
  readonly pageCount: number
  readonly startLine: number
  readonly endLine: number
  readonly totalLines: number
  readonly indicator?: string
}

export function paginateDoctorReport(
  content: string,
  page: number,
  pageSize = DEFAULT_DOCTOR_PAGE_SIZE,
): PaginatedDoctorReport {
  const safePageSize = Math.max(1, Math.floor(pageSize))
  const allLines = content.split("\n")
  const hasHeader = allLines.length >= 3 && allLines[2] === ""
  const header = hasHeader ? allLines.slice(0, 2) : []
  const bodyLines = hasHeader ? allLines.slice(3) : allLines
  const totalLines = bodyLines.length
  const pageCount = Math.max(1, Math.ceil(totalLines / safePageSize))
  const clampedPage = Math.max(0, Math.min(page, pageCount - 1))
  if (pageCount === 1) {
    return {
      text: content,
      page: 0,
      pageCount: 1,
      startLine: 1,
      endLine: totalLines,
      totalLines,
    }
  }
  const startIndex = clampedPage * safePageSize
  const endIndex = Math.min(startIndex + safePageSize, totalLines)
  const indicator = `Page ${clampedPage + 1} of ${pageCount} (lines ${startIndex + 1}-${endIndex} of ${totalLines})`
  const slice = bodyLines.slice(startIndex, endIndex)
  const sections = hasHeader
    ? [...header, "", ...slice, "", indicator]
    : [...slice, "", indicator]
  return {
    text: sections.join("\n"),
    page: clampedPage,
    pageCount,
    startLine: startIndex + 1,
    endLine: endIndex,
    totalLines,
    indicator,
  }
}

/** Doctor: view-only diagnostics rendered via `renderInfoView` + `showKeyedInfoDialog`. */
export async function showDoctor(ctx: DashboardContext, options: { pageSize?: number } = {}): Promise<void> {
  const { rpc, ui, now } = ctx
  const pageSize = options.pageSize ?? DEFAULT_DOCTOR_PAGE_SIZE
  const copyText = ctx.copyText ?? copyTextToClipboard
  let content = ""
  let canMigrate = false
  let page = 0
  let needsLoad = true

  while (true) {
    if (needsLoad) {
      await ui.toast.show({
        title: "Doctor",
        message: "Collecting diagnostics...",
        variant: "info",
      })
      let report: DoctorReport
      try {
        report = (await rpc.doctor({})) as DoctorReport
      } catch (error) {
        await alertFailure(ctx, "Doctor failed", error)
        return
      }
      content = formatDoctorReport(report, now ? now() : Date.now())
      canMigrate = report.config.needsMigration === true
      page = 0
      needsLoad = false
    }

    const slice = paginateDoctorReport(content, page, pageSize)
    page = slice.page
    const bindings: Record<
      string,
      "refresh" | "prev" | "next" | "copy" | "settings" | "migrate"
    > = { r: "refresh", c: "copy", s: "settings" }
    if (canMigrate) bindings.m = "migrate"
    const hasPrev = slice.pageCount > 1 && slice.page > 0
    const hasNext = slice.pageCount > 1 && slice.page < slice.pageCount - 1
    if (hasPrev) {
      bindings.up = "prev"
      bindings.k = "prev"
    }
    if (hasNext) {
      bindings.down = "next"
      bindings.j = "next"
    }

    const title = slice.pageCount > 1 ? `Doctor (${slice.page + 1}/${slice.pageCount})` : "Doctor"
    const { renderInfoView } = await import("./view")
    const action = await showKeyedInfoDialog<
      "refresh" | "prev" | "next" | "copy" | "settings" | "migrate"
    >(
      ui.dialog,
      (onAction, onClose) => {
        const footerActions: DialogFooterActionItem[] = [
          { title: "refresh", key: "r", onTrigger: () => onAction("refresh") },
          { title: "copy", key: "c", onTrigger: () => onAction("copy") },
          { title: "settings", key: "s", onTrigger: () => onAction("settings") },
        ]
        if (canMigrate) {
          footerActions.push({ title: "migrate", key: "m", onTrigger: () => onAction("migrate") })
        }
        if (hasPrev) {
          footerActions.push({ title: "prev", key: "up", onTrigger: () => onAction("prev") })
        }
        if (hasNext) {
          footerActions.push({ title: "next", key: "down", onTrigger: () => onAction("next") })
        }
        return createComponent(renderInfoView, {
          title,
          lines: slice.text.split("\n"),
          bindings,
          footerActions,
          theme: ctx.dialogTheme,
          onClose,
          onAction,
        })
      },
      { size: "medium", centered: true },
    )
    if (action === "refresh") {
      needsLoad = true
      continue
    }
    if (action === "copy") {
      const copied = copyText(content)
      await ui.toast.show({
        title: copied ? "Copied report" : "Copy unavailable",
        message: copied
          ? "Copied the full doctor report to the clipboard."
          : "Clipboard unavailable; copy the report manually.",
        variant: copied ? "info" : "warning",
      })
      continue
    }
    if (action === "settings") {
      await showSettings(ctx)
      needsLoad = true
      continue
    }
    if (action === "migrate") {
      await showMigrate(ctx)
      needsLoad = true
      continue
    }
    if (action === "prev" && slice.page > 0) {
      page = slice.page - 1
      continue
    }
    if (action === "next" && slice.page < slice.pageCount - 1) {
      page = slice.page + 1
      continue
    }
    return
  }
}

/** Migrate: explicit confirmation, then reports backup path, removed keys,
 * and preserved unknown keys. */
export async function showMigrate(ctx: DashboardContext): Promise<void> {
  const { rpc, ui } = ctx
  const confirmed = await showCardConfirm(ctx, {
    title: "Migrate user config to v3",
    message: "This will rewrite the user config as v3: create a backup, remove obsolete keys, and preserve unknown keys. Project config is never edited. Continue?",
    confirmLabel: "Migrate",
    cancelLabel: "Cancel",
  })
  if (!confirmed) {
    await ui.toast.show({ title: "Migration cancelled", message: "No changes were written.", variant: "info" })
    return
  }

  let result
  try {
    result = await rpc.migrate({})
  } catch (error) {
    await alertFailure(ctx, "Migrate failed", error)
    return
  }
  if (!result.ok) {
    await showCardAlert(ctx, {
      title: "Migration failed",
      message: `${result.code ?? "error"}: ${result.message ?? "migration failed"}`,
    })
    return
  }
  const value = result.value as { path: string; removedKeys: string[]; preservedUnknownKeys: string[]; backup?: BackupInfo } | undefined
  if (value === undefined) {
    await showCardAlert(ctx, { title: "Migration failed", message: "migration returned no result" })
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
  await showCardAlert(ctx, { title: "Migration complete", message: lines.join("\n") })
}
