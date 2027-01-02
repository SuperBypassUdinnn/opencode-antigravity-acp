// Purpose: /antigravity (alias /ag) TUI plugin registering dashboard/picker commands, email-first reactive footer badges, zero-account empty state and filterModel hiding, pre-Turn-1 pending account binding, fork /auth and /models hooks, and stock session.created fallback.
// Data & Logic Flow: AntigravityTuiPlugin.setup builds a shared pending-account store and BadgeSnapshot signal, binds footer slot claims guarded by active route and ACP provider, wires experimental.providerUi when available (falling back to ctx.data.on("session.created")), and dispatches dashboard/picker flows in src/tui/panels.ts.
// Key Components: AntigravityTuiPlugin, BadgeSnapshot, FooterDisplayPrefs, FooterQuotaBucket, FooterQuotaSnapshot, selectFooterQuotaGroup, formatFooterQuota, formatAccountFooterLabel, formatProfileBadge, resolveBadgeColor, formatAuthEntryStatus, shouldRenderBadgeSlot

import type { Plugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client"
import type { JSX } from "@opentui/solid"
import { createComponent, createMemo, createSignal, Show } from "solid-js"
import { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import {
  normalizeSessionCacheUpdate,
  type SessionCacheState,
  type SessionCacheStateUpdate,
} from "./plugin/acp/ports"
import { copyTextToClipboard, openUrlInBrowser } from "./tui/desktop-helpers"
import {
  formatAccountShortID,
  showAccounts,
  showDashboard,
  showQuickAccountPicker,
  showQuota,
  type DashboardContext,
  type FooterQuotaBucket,
  type FooterQuotaSnapshot,
} from "./tui/panels"
import type { DialogCardTheme } from "./tui/view"

export type { FooterQuotaBucket, FooterQuotaSnapshot }

/**
 * `/antigravity` (alias `/ag`) TUI plugin: the agy-only account dashboard (Config v3).
 *
 * `accountEmail` stays strictly in memory for TUI display and is never logged
 * or persisted.
 */

const ACP_PROVIDER_ID = "antigravity-provider"
const PENDING_PROFILE_STORAGE_KEY = "antigravity.pendingProfile"
const DEFAULT_TERMINAL_WIDTH = 120

export const BADGE_EMAIL_MIN_WIDTH = 96
export const BADGE_QUOTA_MIN_WIDTH = 72
export const FOOTER_QUOTA_TTL_MS = 10_000
export const QUOTA_WARN_PERCENT = 25
export const QUOTA_ERROR_PERCENT = 10

/** Resolves the initial terminal width used to size the footer account badge:
 * renderer width first, then `process.stdout.columns`, then the default. A
 * full email renders at >= 96 cols and the local-part below that threshold.
 */
export function resolveInitialTerminalWidth(ctx: {
  renderer?: { readonly width?: number } | null | undefined
}): number {
  const rendererWidth = ctx.renderer?.width
  if (typeof rendererWidth === "number" && Number.isFinite(rendererWidth) && rendererWidth > 0) {
    return rendererWidth
  }
  const stdoutColumns = typeof process !== "undefined" && process.stdout ? process.stdout.columns : undefined
  if (typeof stdoutColumns === "number" && Number.isFinite(stdoutColumns) && stdoutColumns > 0) {
    return stdoutColumns
  }
  return DEFAULT_TERMINAL_WIDTH
}

export interface FooterDisplayPrefs {
  readonly showEmail: boolean
  readonly showQuota: boolean
}

export const DEFAULT_FOOTER_DISPLAY_PREFS: FooterDisplayPrefs = {
  showEmail: true,
  showQuota: true,
}

export interface FormattedFooterQuota {
  readonly text: string
  readonly tone: BadgeTone
}

export interface BadgeSnapshot {
  readonly accountCount: number
  readonly accountID?: string
  readonly accountEmail?: string
  readonly pending: boolean
  readonly signedIn: boolean
  readonly benched: boolean
}

export type BadgeTone = "muted" | "base" | "warning" | "error"

export interface FormattedProfileBadge {
  readonly text: string
  readonly tone: BadgeTone
}

export interface ExperimentalProviderAuthStatus {
  readonly connected: boolean
  readonly summary?: string
  readonly attention?: "warning" | "error"
}

interface ExperimentalProviderUiRegistration {
  readonly providerID: string
  readonly auth?: {
    readonly id: string
    readonly name: string
    readonly category?: string
    readonly searchText?: string
    readonly status: () => ExperimentalProviderAuthStatus
    readonly run: () => void | Promise<void>
  }
  readonly filterModel?: (input: {
    readonly providerID: string
    readonly modelID: string
    readonly sessionID?: string
  }) => boolean
  readonly onSessionCreated?: (input: {
    readonly sessionID: string
    readonly model: { readonly providerID: string; readonly modelID: string }
  }) => void | Promise<void>
  readonly sessionCacheState?: (sessionID: string) => SessionCacheState | undefined
}

interface ExperimentalProviderUi {
  register(registration: ExperimentalProviderUiRegistration): () => void
}

interface PendingProfileStore {
  pendingProfileID?: string
}

/** Formats the footer account label: full email at >= 96 cols, local-part
 * before "@" at < 96 cols (falling back to full email when empty), or short
 * UUID / legacy slug when no email is available. */
export function formatAccountFooterLabel(input: {
  accountID: string
  accountEmail?: string
  width: number
}): string {
  const email = input.accountEmail
  if (email !== undefined && email !== "" && email.includes("@")) {
    if (input.width >= BADGE_EMAIL_MIN_WIDTH) return email
    const localPart = email.slice(0, email.indexOf("@"))
    return localPart !== "" ? localPart : email
  }
  return formatAccountShortID(input.accountID)
}

/** Selects quota buckets matching the active model group, falling back to
 * ungrouped text-fallback buckets only when no structured groups match. */
export function selectFooterQuotaGroup(
  buckets: readonly FooterQuotaBucket[],
  modelID: string | undefined,
): readonly FooterQuotaBucket[] {
  const normalized = (modelID ?? "").toLowerCase()
  const isClaudeOrGpt = normalized.includes("claude") || normalized.includes("gpt")
  const matched = buckets.filter((bucket) => {
    const group = (bucket.group ?? "").toLowerCase()
    if (group === "") return false
    return isClaudeOrGpt
      ? group.includes("claude") || group.includes("gpt")
      : group.includes("gemini")
  })
  if (matched.length > 0) return matched
  const ungrouped = buckets.filter((bucket) => bucket.group === undefined || bucket.group === "")
  return ungrouped
}

/** Formats active-model-group 5h and 1w remaining quota percentages and
 * semantic warning/error tone for the footer. */
export function formatFooterQuota(
  buckets: readonly FooterQuotaBucket[],
  modelID: string | undefined,
  width: number,
  prefs: FooterDisplayPrefs = DEFAULT_FOOTER_DISPLAY_PREFS,
): FormattedFooterQuota | undefined {
  if (!prefs.showQuota || width < BADGE_QUOTA_MIN_WIDTH) return undefined
  const groupBuckets = selectFooterQuotaGroup(buckets, modelID)
  const fiveHour = groupBuckets.find(
    (bucket) =>
      bucket.window === "5h" &&
      typeof bucket.remainingPercent === "number" &&
      Number.isFinite(bucket.remainingPercent),
  )
  const weekly = groupBuckets.find(
    (bucket) =>
      (bucket.window === "weekly" || bucket.window === "7d") &&
      typeof bucket.remainingPercent === "number" &&
      Number.isFinite(bucket.remainingPercent),
  )
  const parts: string[] = []
  const percents: number[] = []
  if (fiveHour?.remainingPercent !== undefined) {
    parts.push(`5h ${Math.round(fiveHour.remainingPercent)}%`)
    percents.push(fiveHour.remainingPercent)
  }
  if (weekly?.remainingPercent !== undefined) {
    parts.push(`1w ${Math.round(weekly.remainingPercent)}%`)
    percents.push(weekly.remainingPercent)
  }
  if (parts.length === 0) return undefined
  const minPercent = Math.min(...percents)
  const tone: BadgeTone =
    minPercent <= QUOTA_ERROR_PERCENT
      ? "error"
      : minPercent <= QUOTA_WARN_PERCENT
        ? "warning"
        : "muted"
  return { text: parts.join(" · "), tone }
}

/** Formats the active/pending account badge text and semantic tone. */
export function formatProfileBadge(
  snapshot: BadgeSnapshot,
  width: number,
  prefs: FooterDisplayPrefs = DEFAULT_FOOTER_DISPLAY_PREFS,
): FormattedProfileBadge | undefined {
  if (!prefs.showEmail) return undefined
  if (snapshot.accountCount === 0 || snapshot.accountID === undefined) {
    return { text: "ag: no account", tone: "muted" }
  }
  const label = formatAccountFooterLabel({
    accountID: snapshot.accountID,
    accountEmail: snapshot.accountEmail,
    width,
  })
  if (snapshot.benched) {
    return { text: `ag: ${label} (benched)`, tone: "error" }
  }
  if (!snapshot.signedIn) {
    return { text: `ag: ${label} (signed out)`, tone: "warning" }
  }
  return {
    text: `ag: ${label}${snapshot.pending ? " (next)" : ""}`,
    tone: snapshot.pending ? "base" : "muted",
  }
}

/** Maps badge tone strictly to semantic theme tokens (no raw theme.hue). */
export function resolveBadgeColor(
  theme: Plugin.Context["theme"],
  tone: BadgeTone,
): Plugin.Context["theme"]["text"]["muted"] {
  switch (tone) {
    case "error":
      return theme.text.feedback.error.base
    case "warning":
      return theme.text.feedback.warning.base
    case "base":
      return theme.text.base
    case "muted":
      return theme.text.muted
  }
}

type ThemeSurfaceLike = {
  readonly text?: {
    readonly base?: Plugin.Context["theme"]["text"]["muted"]
    readonly muted?: Plugin.Context["theme"]["text"]["muted"]
    readonly feedback?: {
      readonly warning?: {
        readonly base?: Plugin.Context["theme"]["text"]["muted"]
      }
    }
    readonly action?: {
      readonly primary?: {
        readonly focused?: Plugin.Context["theme"]["text"]["muted"]
      }
    }
  }
  readonly background?: {
    readonly raised?: {
      readonly high?: Plugin.Context["theme"]["text"]["muted"]
    }
    readonly action?: {
      readonly primary?: {
        readonly focused?: Plugin.Context["theme"]["text"]["muted"]
      }
    }
  }
}

function resolveDialogCardTheme(theme: Plugin.Context["theme"] | undefined): DialogCardTheme | undefined {
  if (theme === undefined || theme === null || typeof theme !== "object") return undefined
  const withSurface = theme as { surface?: (name: string) => ThemeSurfaceLike | undefined }
  let surface: ThemeSurfaceLike | undefined
  try {
    surface =
      typeof withSurface.surface === "function"
        ? withSurface.surface("dialog")
        : (theme as ThemeSurfaceLike)
  } catch (error) {
    // Fall back to the base theme when a host mock rejects surface lookup.
    void error
    surface = theme as ThemeSurfaceLike
  }
  if (surface === undefined || surface === null) {
    surface = theme as ThemeSurfaceLike
  }
  return {
    textBase: surface?.text?.base,
    textMuted: surface?.text?.muted,
    textWarning: surface?.text?.feedback?.warning?.base ?? theme.text?.feedback?.warning?.base,
    footerBg: surface?.background?.raised?.high,
    actionPrimaryBg: surface?.background?.action?.primary?.focused,
    actionPrimaryText: surface?.text?.action?.primary?.focused,
  }
}

/** Formats the `/auth` integration entry status from the in-memory badge snapshot. */
export function formatAuthEntryStatus(
  snapshot: BadgeSnapshot | undefined,
): ExperimentalProviderAuthStatus {
  if (snapshot === undefined) {
    return { connected: false, summary: "loading..." }
  }
  if (snapshot.accountCount === 0 || snapshot.accountID === undefined) {
    return { connected: false, summary: "no account" }
  }
  const label =
    snapshot.accountEmail !== undefined && snapshot.accountEmail !== ""
      ? snapshot.accountEmail
      : formatAccountShortID(snapshot.accountID)
  if (snapshot.benched) {
    return {
      connected: false,
      summary: `${label} · benched`,
      attention: "error",
    }
  }
  if (!snapshot.signedIn) {
    return {
      connected: false,
      summary: `${label} · signed out`,
      attention: "warning",
    }
  }
  return {
    connected: true,
    summary: label,
  }
}

/** Ensures Home renders only `home.footer.status`, Session renders only
 * `prompt.footer.status`, and non-ACP models hide the badge completely. */
export function shouldRenderBadgeSlot(
  expectedRoute: "home" | "session",
  routeType: string | undefined,
  providerID: string | undefined,
): boolean {
  return routeType === expectedRoute && providerID === ACP_PROVIDER_ID
}

function getExperimentalProviderUi(ctx: Plugin.Context): ExperimentalProviderUi | undefined {
  if (!("experimental" in ctx)) return undefined
  const experimental = ctx.experimental
  if (experimental === null || typeof experimental !== "object" || !("providerUi" in experimental)) {
    return undefined
  }
  const providerUi = experimental.providerUi
  if (providerUi === null || typeof providerUi !== "object" || !("register" in providerUi)) {
    return undefined
  }
  const register = providerUi.register
  if (typeof register !== "function") return undefined
  return {
    register: (registration) => {
      const dispose: unknown = register.call(providerUi, registration)
      if (typeof dispose === "function") {
        return () => {
          dispose()
        }
      }
      return () => {
        // Host returned no disposer.
      }
    },
  }
}

function toFooterQuotaSnapshot(
  accountID: string,
  buckets: readonly FooterQuotaBucket[],
  fetchedAt: number,
): FooterQuotaSnapshot {
  return {
    accountID,
    buckets: buckets.map((bucket) => ({
      window: bucket.window,
      group: bucket.group,
      remainingPercent: bucket.remainingPercent,
      resetsAt: bucket.resetsAt,
    })),
    fetchedAt,
  }
}

function readFooterDisplayPrefs(
  settings: ReadonlyArray<{ readonly key?: unknown; readonly effective?: unknown }> | undefined,
): FooterDisplayPrefs {
  let showEmail = DEFAULT_FOOTER_DISPLAY_PREFS.showEmail
  let showQuota = DEFAULT_FOOTER_DISPLAY_PREFS.showQuota
  if (settings === undefined) return DEFAULT_FOOTER_DISPLAY_PREFS
  for (const entry of settings) {
    if (typeof entry.effective !== "boolean") continue
    if (entry.key === "acp_footer_show_email") showEmail = entry.effective
    else if (entry.key === "acp_footer_show_quota") showQuota = entry.effective
  }
  return { showEmail, showQuota }
}

function createPendingProfileAccessor(ctx: Plugin.Context): {
  get(): string | undefined
  set(id: string | undefined): void
} {
  if (typeof ctx.storage?.memory === "function") {
    const [store, update] = ctx.storage.memory<PendingProfileStore>(
      PENDING_PROFILE_STORAGE_KEY,
      { initial: {} },
    )
    return {
      get: () => store.pendingProfileID,
      set: (id) => {
        update((draft) => {
          draft.pendingProfileID = id
        })
      },
    }
  }
  const fallback: PendingProfileStore = {}
  return {
    get: () => fallback.pendingProfileID,
    set: (id) => {
      fallback.pendingProfileID = id
    },
  }
}

export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-provider",
  setup(ctx) {
    const rpc: RpcClient<typeof AntigravityDashboardRpc> = ctx.client.rpc(AntigravityDashboardRpc)
    const location = ctx.location === undefined ? { directory: "" } : { directory: ctx.location.directory }
    const pendingProfile = createPendingProfileAccessor(ctx)

    const currentSessionID = () => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const activeProviderID = () => ctx.ui.model?.current?.()?.providerID

    const [terminalWidth, setTerminalWidth] = createSignal(resolveInitialTerminalWidth(ctx))
    const [sessionCacheStates, setSessionCacheStates] = createSignal<Record<string, SessionCacheState>>({})
    const cacheStateTurns = new Map<string, number>()
    const cacheStateRequested = new Set<string>()
    const applySessionCacheUpdate = (update: SessionCacheStateUpdate): void => {
      const next = normalizeSessionCacheUpdate(update)
      setSessionCacheStates((current) => ({ ...current, [update.sessionID]: next }))
    }
    const fetchSessionCacheState = (sessionID: string): void => {
      if (typeof rpc.sessionCacheState !== "function") return
      const turn = (cacheStateTurns.get(sessionID) ?? 0) + 1
      cacheStateTurns.set(sessionID, turn)
      cacheStateRequested.add(sessionID)
      void rpc.sessionCacheState({ sessionID }).then(
        (res) => {
          if (cacheStateTurns.get(sessionID) !== turn) return
          applySessionCacheUpdate(res)
        },
        () => {
          // Non-critical: degrade to no cache suffix when RPC is unavailable.
          cacheStateRequested.delete(sessionID)
        },
      )
    }
    if (typeof rpc.events?.on === "function") {
      rpc.events.on("sessionCacheStateChanged", (event) => {
        for (const update of event.data.updates) {
          cacheStateTurns.set(update.sessionID, (cacheStateTurns.get(update.sessionID) ?? 0) + 1)
          cacheStateRequested.add(update.sessionID)
          applySessionCacheUpdate(update)
        }
      })
    }

    const handleTerminalResize = (nextWidth: number | undefined): void => {
      if (typeof nextWidth === "number" && Number.isFinite(nextWidth) && nextWidth > 0) {
        setTerminalWidth(nextWidth)
      }
    }

    const renderer = ctx.renderer
    if (renderer !== undefined && typeof renderer.on === "function") {
      // The host emits "resize" either as a plain width number or as a `{ width }`
      // object depending on the OpenCode version; accept both shapes.
      renderer.on("resize", (arg: unknown) => {
        const width =
          typeof arg === "number"
            ? arg
            : arg !== null && typeof arg === "object" && "width" in arg
              ? (arg as { readonly width?: number }).width
              : undefined
        handleTerminalResize(width)
      })
    } else if (
      typeof process !== "undefined" &&
      process.stdout !== undefined &&
      typeof process.stdout.on === "function"
    ) {
      // Fallback for hosts without a CliRenderer: resize is reported on stdout.
      process.stdout.on("resize", () => {
        handleTerminalResize(process.stdout.columns)
      })
    }

    const FOOTER_QUOTA_RETRY_MS = 15_000
    const MAX_CACHED_SESSION_BADGES = 128

    const [badgeBySession, setBadgeBySession] = createSignal<
      Readonly<Record<string, BadgeSnapshot>>
    >({})
    const [homeBadge, setHomeBadge] = createSignal<BadgeSnapshot | undefined>(undefined)
    const [footerPrefs, setFooterPrefs] = createSignal<FooterDisplayPrefs>(DEFAULT_FOOTER_DISPLAY_PREFS)
    const [quotaByAccount, setQuotaByAccount] = createSignal<
      Readonly<Record<string, FooterQuotaSnapshot>>
    >({})
    const [allowedModelIdsByAccount, setAllowedModelIdsByAccount] = createSignal<
      Readonly<Record<string, ReadonlySet<string>>>
    >({})
    const modelFetchInFlight = new Set<string>()
    const modelFetchAttempted = new Set<string>()
    const quotaFetchInFlight = new Map<string, number>()
    const quotaRetryAfter = new Map<string, number>()
    let quotaGeneration = 0
    let footerPrefsSeq = 0
    const refreshSeqByScope = new Map<string, number>()
    const lastRefreshKeys = new Map<string, string>()
    const inFlightRefreshKeys = new Map<string, string>()
    const scheduledScopes = new Map<string, { sessionID?: string; allowNonAcp: boolean }>()

    const scopeKeyFor = (sessionID: string | undefined): string => sessionID ?? "home"

    const currentBadge = (sessionID: string | undefined = currentSessionID()): BadgeSnapshot | undefined =>
      sessionID !== undefined ? badgeBySession()[sessionID] : homeBadge()

    const setScopedBadge = (
      sessionID: string | undefined,
      snapshot: BadgeSnapshot | undefined,
    ): void => {
      if (sessionID === undefined) {
        setHomeBadge(snapshot)
        return
      }
      setBadgeBySession((prev) => {
        if (snapshot === undefined) {
          if (!(sessionID in prev)) return prev
          const next = { ...prev }
          delete next[sessionID]
          return next
        }
        const next: Record<string, BadgeSnapshot> = { ...prev }
        delete next[sessionID]
        next[sessionID] = snapshot
        const keys = Object.keys(next)
        if (keys.length > MAX_CACHED_SESSION_BADGES) {
          const oldest = keys[0]
          if (oldest !== undefined) delete next[oldest]
        }
        return next
      })
    }

    const refreshFooterPrefs = async (): Promise<FooterDisplayPrefs> => {
      if (typeof rpc.settingsList !== "function") return footerPrefs()
      const seq = ++footerPrefsSeq
      try {
        const res = (await rpc.settingsList({})) as {
          settings?: ReadonlyArray<{ readonly key?: unknown; readonly effective?: unknown }>
        }
        if (seq !== footerPrefsSeq) return footerPrefs()
        const next = readFooterDisplayPrefs(res?.settings)
        setFooterPrefs(next)
        return next
      } catch (error) {
        // Fail open to current/default footer preferences; never block the badge.
        void error
        return footerPrefs()
      }
    }

    const applyQuotaSnapshot = (snapshot: FooterQuotaSnapshot): void => {
      quotaRetryAfter.delete(snapshot.accountID)
      setQuotaByAccount((prev) => {
        const existing = prev[snapshot.accountID]
        if (existing !== undefined && existing.fetchedAt > snapshot.fetchedAt) return prev
        return { ...prev, [snapshot.accountID]: snapshot }
      })
    }

    const fetchFooterQuota = async (accountID: string): Promise<void> => {
      if (typeof rpc.quotaGet !== "function") return
      if (!footerPrefs().showQuota) return
      const now = Date.now()
      const existing = quotaByAccount()[accountID]
      if (existing !== undefined) {
        const ageMs = now - existing.fetchedAt
        if (ageMs >= 0 && ageMs < FOOTER_QUOTA_TTL_MS) return
      }
      const retryUntil = quotaRetryAfter.get(accountID)
      if (retryUntil !== undefined && now < retryUntil) return
      const force = existing !== undefined
      const generation = quotaGeneration
      if (quotaFetchInFlight.get(accountID) === generation) return
      quotaFetchInFlight.set(accountID, generation)
      try {
        const res = await rpc.quotaGet({ accountID, force })
        if (generation !== quotaGeneration) return
        if (res?.ok && Array.isArray(res.buckets)) {
          applyQuotaSnapshot(toFooterQuotaSnapshot(accountID, res.buckets, res.fetchedAt))
        } else {
          quotaRetryAfter.set(accountID, Date.now() + FOOTER_QUOTA_RETRY_MS)
        }
      } catch (error) {
        // Fail open silently: keep any previous valid snapshot and allow bounded retry.
        if (generation === quotaGeneration) {
          quotaRetryAfter.set(accountID, Date.now() + FOOTER_QUOTA_RETRY_MS)
        }
        void error
      } finally {
        if (quotaFetchInFlight.get(accountID) === generation) {
          quotaFetchInFlight.delete(accountID)
        }
      }
    }

    const fetchAccountModels = async (accountID: string, opts: { force?: boolean } = {}): Promise<void> => {
      if (typeof rpc.accountModels !== "function") return
      if (!opts.force && (modelFetchInFlight.has(accountID) || modelFetchAttempted.has(accountID))) return
      modelFetchInFlight.add(accountID)
      modelFetchAttempted.add(accountID)
      try {
        const res = opts.force
          ? await rpc.accountModels({ accountID, force: true })
          : await rpc.accountModels({ accountID })
        if (res?.ok && res.available && res.models.length > 0) {
          const allowed = new Set(res.models.map((model) => model.modelId))
          setAllowedModelIdsByAccount((prev) => ({ ...prev, [accountID]: allowed }))
        } else {
          setAllowedModelIdsByAccount((prev) => {
            if (!(accountID in prev)) return prev
            const next = { ...prev }
            delete next[accountID]
            return next
          })
        }
      } catch (error) {
        // Fail open on transient RPC errors; never block startup or hide models.
        void error
      } finally {
        modelFetchInFlight.delete(accountID)
      }
    }

    const refreshBadge = async (
      opts: { force?: boolean; allowNonAcp?: boolean; sessionID?: string } = {},
    ): Promise<void> => {
      const { force = false, allowNonAcp = false } = opts
      const hasExplicitSession = Object.prototype.hasOwnProperty.call(opts, "sessionID")
      const sessionID = hasExplicitSession ? opts.sessionID : currentSessionID()
      if (!allowNonAcp && activeProviderID() !== ACP_PROVIDER_ID && !hasExplicitSession) return
      const scope = scopeKeyFor(sessionID)
      const seq = (refreshSeqByScope.get(scope) ?? 0) + 1
      refreshSeqByScope.set(scope, seq)
      const pendingID = sessionID === undefined ? pendingProfile.get() : undefined
      const key = `${scope}:${pendingID ?? ""}:${ACP_PROVIDER_ID}`
      inFlightRefreshKeys.set(scope, key)

      try {
        if (pendingID !== undefined) {
          const [accountsRes, loginRes] = await Promise.all([
            rpc.accounts({}),
            force
              ? rpc.accountLoginStatus({ accountID: pendingID, force: true })
              : rpc.accountLoginStatus({ accountID: pendingID }),
          ])
          if (refreshSeqByScope.get(scope) !== seq) return
          const entry = accountsRes.accounts.find((a) => a.id === pendingID)
          if (entry !== undefined) {
            lastRefreshKeys.set(scope, key)
            setScopedBadge(undefined, {
              accountCount: accountsRes.accounts.length,
              accountID: entry.id,
              ...(loginRes.accountEmail !== undefined
                ? { accountEmail: loginRes.accountEmail }
                : entry.accountEmail !== undefined
                  ? { accountEmail: entry.accountEmail }
                  : {}),
              pending: true,
              signedIn: loginRes.signedIn,
              benched: entry.bench !== undefined,
            })
            void fetchAccountModels(entry.id)
            void fetchFooterQuota(entry.id)
            return
          }
          pendingProfile.set(undefined)
          if (accountsRes.accounts.length === 0) {
            lastRefreshKeys.set(scope, `${scope}::${ACP_PROVIDER_ID}`)
            setQuotaByAccount({})
            setScopedBadge(sessionID, { accountCount: 0, pending: false, signedIn: false, benched: false })
            return
          }
        }

        const status = force
          ? await rpc.status({ sessionID, force: true })
          : await rpc.status({ sessionID })
        if (refreshSeqByScope.get(scope) !== seq) return
        const resolvedKey =
          pendingID !== undefined ? `${scope}::${ACP_PROVIDER_ID}` : key
        const account = status.activeAccount ?? status.defaultAccount
        if (status.accountCount === 0 || account === undefined) {
          lastRefreshKeys.set(scope, resolvedKey)
          setQuotaByAccount({})
          setScopedBadge(sessionID, { accountCount: 0, pending: false, signedIn: false, benched: false })
          return
        }
        lastRefreshKeys.set(scope, resolvedKey)
        const email = status.login?.accountEmail ?? account.accountEmail
        setScopedBadge(sessionID, {
          accountCount: status.accountCount,
          accountID: account.id,
          ...(email !== undefined ? { accountEmail: email } : {}),
          pending: false,
          signedIn: status.login?.signedIn ?? false,
          benched: status.bench !== undefined,
        })
        void fetchAccountModels(account.id)
        void fetchFooterQuota(account.id)
      } catch (error) {
        // Keep the previous cached snapshot on transient RPC failure; never log accountEmail.
        // Leave lastRefreshKeys uncommitted for this scope so the next render retries.
        if (refreshSeqByScope.get(scope) !== seq) return
        if (lastRefreshKeys.get(scope) === key) lastRefreshKeys.delete(scope)
        void error
      } finally {
        if (refreshSeqByScope.get(scope) === seq) {
          inFlightRefreshKeys.delete(scope)
        }
      }
    }

    const scheduleRefresh = (opts: { allowNonAcp?: boolean; sessionID?: string } = {}) => {
      const hasExplicitSession = Object.prototype.hasOwnProperty.call(opts, "sessionID")
      const sessionID = hasExplicitSession ? opts.sessionID : currentSessionID()
      const scope = scopeKeyFor(sessionID)
      const existing = scheduledScopes.get(scope)
      if (existing !== undefined) {
        if (opts.allowNonAcp === true) existing.allowNonAcp = true
        return
      }
      scheduledScopes.set(scope, { sessionID, allowNonAcp: opts.allowNonAcp === true })
      queueMicrotask(() => {
        const entry = scheduledScopes.get(scope)
        if (entry === undefined) return
        scheduledScopes.delete(scope)
        void refreshBadge({ sessionID: entry.sessionID, allowNonAcp: entry.allowNonAcp })
      })
    }

    const makeDashboardContext = (): DashboardContext => ({
      rpc,
      ui: ctx.ui,
      location,
      currentSessionID: currentSessionID(),
      dialogTheme: resolveDialogCardTheme(ctx.theme),
      hostKind: getExperimentalProviderUi(ctx) !== undefined ? "fork" : undefined,
      openUrl: openUrlInBrowser,
      copyText: copyTextToClipboard,
      pendingProfile: {
        get: () => pendingProfile.get(),
        set: (id) => {
          pendingProfile.set(id)
          if (id !== undefined) {
            void fetchAccountModels(id)
            void fetchFooterQuota(id)
          }
          void refreshBadge({ sessionID: undefined, allowNonAcp: true })
        },
      },
      onStateChanged: (info) => {
        modelFetchAttempted.clear()
        quotaGeneration += 1
        quotaRetryAfter.clear()
        lastRefreshKeys.clear()
        setQuotaByAccount({})
        const activeSessionID = currentSessionID()
        if (info?.accountCount === 0) {
          const empty: BadgeSnapshot = { accountCount: 0, pending: false, signedIn: false, benched: false }
          setBadgeBySession(activeSessionID !== undefined ? { [activeSessionID]: empty } : {})
          setHomeBadge(empty)
        } else {
          setBadgeBySession({})
          setHomeBadge(undefined)
        }
        void refreshFooterPrefs().then((prefs) => {
          const currentAccountID = currentBadge(activeSessionID)?.accountID
          if (prefs.showQuota && currentAccountID !== undefined) {
            void fetchFooterQuota(currentAccountID)
          }
        })
        void refreshBadge({ sessionID: activeSessionID, allowNonAcp: true })
        if (activeSessionID !== undefined) {
          void refreshBadge({ sessionID: undefined, allowNonAcp: true })
        }
      },
      onQuotaUpdated: (snapshot) => {
        applyQuotaSnapshot(toFooterQuotaSnapshot(snapshot.accountID, snapshot.buckets, snapshot.fetchedAt))
      },
    })

    const resolveBadgeView = (expectedRoute: "home" | "session") => {
      const route = ctx.ui.router.current()
      const providerID = activeProviderID()
      if (!shouldRenderBadgeSlot(expectedRoute, route.type, providerID)) return undefined
      const sessionID = route.type === "session" ? route.sessionID : undefined
      const scope = scopeKeyFor(sessionID)
      const pendingID = sessionID === undefined ? pendingProfile.get() : undefined
      const key = `${scope}:${pendingID ?? ""}:${providerID}`
      if (key !== lastRefreshKeys.get(scope) && key !== inFlightRefreshKeys.get(scope)) {
        scheduleRefresh({ sessionID })
      }
      const snapshot = currentBadge(sessionID)
      if (snapshot === undefined) return undefined
      const prefs = footerPrefs()
      const width = terminalWidth()
      const formatted = formatProfileBadge(snapshot, width, prefs)
      const accountID = snapshot.accountCount > 0 ? snapshot.accountID : undefined
      const quotaSnapshot = accountID !== undefined ? quotaByAccount()[accountID] : undefined
      const retryUntil = accountID !== undefined ? quotaRetryAfter.get(accountID) : undefined
      if (
        prefs.showQuota &&
        accountID !== undefined &&
        quotaSnapshot === undefined &&
        quotaFetchInFlight.get(accountID) !== quotaGeneration &&
        (retryUntil === undefined || Date.now() >= retryUntil)
      ) {
        queueMicrotask(() => {
          void fetchFooterQuota(accountID)
        })
      }
      const modelID = ctx.ui.model?.current?.()?.modelID
      const formattedQuota =
        quotaSnapshot !== undefined
          ? formatFooterQuota(quotaSnapshot.buckets, modelID, width, prefs)
          : undefined
      if (formatted === undefined && formattedQuota === undefined) return undefined
      return {
        ...(formatted !== undefined
          ? { text: formatted.text, color: resolveBadgeColor(ctx.theme, formatted.tone) }
          : {}),
        ...(formattedQuota !== undefined
          ? {
              quotaText: formattedQuota.text,
              quotaColor: resolveBadgeColor(ctx.theme, formattedQuota.tone),
              separatorColor: resolveBadgeColor(ctx.theme, "muted"),
            }
          : {}),
      }
    }

    const renderBadgeSlot = (
      expectedRoute: "home" | "session",
      badgeRenderer: () => typeof import("./tui/view").renderProfileBadge | undefined,
    ): JSX.Element => {
      type BadgeView = {
        readonly text?: string
        readonly color?: Plugin.Context["theme"]["text"]["muted"]
        readonly quotaText?: string
        readonly quotaColor?: Plugin.Context["theme"]["text"]["muted"]
        readonly separatorColor?: Plugin.Context["theme"]["text"]["muted"]
        readonly renderBadge: typeof import("./tui/view").renderProfileBadge
      }
      const current = createMemo<BadgeView | undefined>(
        () => {
          const view = resolveBadgeView(expectedRoute)
          const renderBadge = badgeRenderer()
          if (view === undefined || renderBadge === undefined) return undefined
          return { ...view, renderBadge }
        },
        undefined,
        {
          equals: (a, b) =>
            a?.text === b?.text &&
            a?.color === b?.color &&
            a?.quotaText === b?.quotaText &&
            a?.quotaColor === b?.quotaColor &&
            a?.separatorColor === b?.separatorColor &&
            a?.renderBadge === b?.renderBadge,
        },
      )
      const showBadge: (props: {
        readonly when: BadgeView | undefined
        readonly keyed: true
        readonly children: (item: BadgeView) => JSX.Element
      }) => JSX.Element = Show
      return createComponent(showBadge, {
        get when() {
          return current()
        },
        keyed: true,
        children: (item) =>
          item.renderBadge({
            text: item.text,
            color: item.color,
            quotaText: item.quotaText,
            quotaColor: item.quotaColor,
            separatorColor: item.separatorColor,
            onClick: () => {
              if ((currentBadge()?.accountCount ?? 0) === 0) {
                void showAccounts(makeDashboardContext())
                return
              }
              void showQuickAccountPicker(makeDashboardContext())
            },
            onQuotaClick: () => {
              void showQuota(makeDashboardContext())
            },
          }),
      })
    }

    if (typeof ctx.ui.slot === "function") {
      // Load `./tui/view` lazily so plain Node consumers importing the TUI
      // entrypoint without optional peer `@opentui/solid` do not fail at link time.
      const [badgeRenderer, setBadgeRenderer] = createSignal<
        typeof import("./tui/view").renderProfileBadge | undefined
      >(undefined)
      void import("./tui/view").then(
        (view) => {
          setBadgeRenderer(() => view.renderProfileBadge)
        },
        () => {
          // Host lacks optional peer `@opentui/solid`; leave footer badge slots empty.
        },
      )
      ctx.ui.slot({
        append: "prompt.footer.status",
        render: () => renderBadgeSlot("session", badgeRenderer),
      })
      ctx.ui.slot({
        append: "home.footer.status",
        render: () => renderBadgeSlot("home", badgeRenderer),
      })
    }

    const providerUi = getExperimentalProviderUi(ctx)
    if (activeProviderID() === ACP_PROVIDER_ID || providerUi !== undefined) {
      void refreshFooterPrefs()
      void refreshBadge({ allowNonAcp: providerUi !== undefined })
    }

    if (typeof ctx.data?.on === "function") {
      const sessionParents = new Map<string, string>()
      const MAX_PARENT_DEPTH = 8
      const MAX_SESSION_PARENTS = 512
      const isDescendantOfCurrentSession = (sessionID: string): boolean => {
        const active = currentSessionID()
        if (active === undefined || sessionID === active) return false
        const sessionApi = ctx.data.session
        if (sessionApi !== undefined) {
          if (typeof sessionApi.family === "function") {
            try {
              if (sessionApi.family(active).includes(sessionID)) return true
            } catch {
              // Fall through to root/parent map when host store lacks the session.
            }
          }
          if (typeof sessionApi.root === "function") {
            try {
              const rootActive = sessionApi.root(active)
              const rootTarget = sessionApi.root(sessionID)
              if (typeof rootTarget === "string" && rootTarget !== "" && rootTarget === rootActive) {
                return true
              }
            } catch {
              // Fall through to parent map when host store lacks the session.
            }
          }
        }
        const seen = new Set<string>([sessionID])
        let cursor: string | undefined = sessionParents.get(sessionID)
        for (let depth = 0; depth < MAX_PARENT_DEPTH && cursor !== undefined; depth++) {
          if (cursor === active) return true
          if (seen.has(cursor)) return false
          seen.add(cursor)
          cursor = sessionParents.get(cursor)
        }
        return false
      }
      const refreshFooterQuotaOnly = (sessionID: string) => {
        if (sessionID !== currentSessionID() && !isDescendantOfCurrentSession(sessionID)) return
        const currentAccountID = currentBadge()?.accountID
        if (currentAccountID !== undefined && footerPrefs().showQuota) {
          void fetchFooterQuota(currentAccountID)
        }
      }
      const refreshBadgeAndFooterQuota = (sessionID: string) => {
        if (sessionID === currentSessionID()) {
          scheduleRefresh({ sessionID })
        }
        refreshFooterQuotaOnly(sessionID)
      }
      ctx.data.on("session.created", (event) => {
        if (event.data.parentID !== undefined) {
          sessionParents.delete(event.data.sessionID)
          sessionParents.set(event.data.sessionID, event.data.parentID)
          if (sessionParents.size > MAX_SESSION_PARENTS) {
            const oldest = sessionParents.keys().next().value
            if (oldest !== undefined) sessionParents.delete(oldest)
          }
        }
      })
      ctx.data.on("session.model.selected", (event) => {
        if (event.data.model.providerID !== ACP_PROVIDER_ID) return
        refreshBadgeAndFooterQuota(event.data.sessionID)
      })
      ctx.data.on("session.usage.updated", (event) => {
        refreshFooterQuotaOnly(event.data.sessionID)
      })
      ctx.data.on("session.step.ended", (event) => {
        refreshFooterQuotaOnly(event.data.sessionID)
      })
      ctx.data.on("session.tool.success", (event) => {
        refreshFooterQuotaOnly(event.data.sessionID)
      })
      ctx.data.on("session.tool.failed", (event) => {
        refreshFooterQuotaOnly(event.data.sessionID)
      })
      ctx.data.on("session.execution.succeeded", (event) => {
        refreshBadgeAndFooterQuota(event.data.sessionID)
      })
      ctx.data.on("session.execution.interrupted", (event) => {
        refreshBadgeAndFooterQuota(event.data.sessionID)
      })
      ctx.data.on("session.execution.failed", (event) => {
        refreshBadgeAndFooterQuota(event.data.sessionID)
      })
      ctx.data.on("session.idle", (event) => {
        refreshBadgeAndFooterQuota(event.data.sessionID)
      })
      ;(ctx.data.on as (type: string, handler: () => void) => void)("server.connected", () => {
        const known = new Set<string>(cacheStateRequested)
        const active = currentSessionID()
        if (active !== undefined) known.add(active)
        cacheStateRequested.clear()
        for (const id of known) {
          fetchSessionCacheState(id)
        }
        quotaRetryAfter.clear()
        lastRefreshKeys.delete(scopeKeyFor(active))
        scheduleRefresh({ sessionID: active })
      })
    }

    if (providerUi !== undefined) {
      providerUi.register({
        providerID: ACP_PROVIDER_ID,
        auth: {
          id: ACP_PROVIDER_ID,
          name: "Antigravity",
          category: "Popular",
          searchText: "antigravity agy gemini google acp account",
          status: () => {
            const activeSessionID = currentSessionID()
            const scope = scopeKeyFor(activeSessionID)
            const snapshot = currentBadge(activeSessionID) ?? homeBadge()
            if (snapshot === undefined && !inFlightRefreshKeys.has(scope)) {
              scheduleRefresh({ sessionID: activeSessionID, allowNonAcp: true })
            }
            return formatAuthEntryStatus(snapshot)
          },
          run: async () => {
            await showAccounts(makeDashboardContext())
          },
        },
        filterModel: ({ providerID, modelID, sessionID }) => {
          if (providerID !== ACP_PROVIDER_ID) return true
          let targetAccountID: string | undefined
          if (sessionID !== undefined) {
            const snapshot = badgeBySession()[sessionID]
            if (snapshot?.accountCount === 0) return false
            targetAccountID = snapshot?.accountID
          } else {
            const route = ctx.ui.router.current()
            if (route.type === "home") {
              const snapshot = homeBadge()
              if (snapshot?.accountCount === 0) return false
              targetAccountID = pendingProfile.get() ?? snapshot?.accountID
            } else if (route.type === "session") {
              const snapshot = badgeBySession()[route.sessionID]
              if (snapshot?.accountCount === 0) return false
              targetAccountID = snapshot?.accountID
            } else {
              const snapshot = currentBadge() ?? homeBadge()
              if (snapshot?.accountCount === 0) return false
              targetAccountID = snapshot?.accountID
            }
          }
          if (targetAccountID === undefined) return true
          const allowed = allowedModelIdsByAccount()[targetAccountID]
          if (allowed === undefined) {
            if (!modelFetchAttempted.has(targetAccountID) && !modelFetchInFlight.has(targetAccountID)) {
              void fetchAccountModels(targetAccountID)
            }
            return true
          }
          return allowed.has(modelID)
        },
        onSessionCreated: async (input) => {
          const pending = pendingProfile.get()
          if (pending === undefined) return
          if (input.model.providerID !== ACP_PROVIDER_ID) return
          const res = await rpc.accountSelect({ sessionID: input.sessionID, accountID: pending })
          if (res.ok) {
            pendingProfile.set(undefined)
            void refreshBadge({ sessionID: input.sessionID, allowNonAcp: true })
            return
          }
          if (res.code === "profile-not-found") {
            pendingProfile.set(undefined)
            void refreshBadge({ allowNonAcp: true })
          }
          throw new Error(res.message)
        },
        sessionCacheState: (sessionID) => {
          const current = sessionCacheStates()[sessionID]
          if (!cacheStateRequested.has(sessionID)) {
            fetchSessionCacheState(sessionID)
          }
          return current
        },
      })
    } else if (typeof ctx.data?.on === "function") {
      ctx.data.on("session.created", (event) => {
        if (event.data.parentID !== undefined) return
        const pending = pendingProfile.get()
        if (pending === undefined) return
        const eventProviderID = event.data.model?.providerID ?? activeProviderID()
        if (eventProviderID !== ACP_PROVIDER_ID) return
        const sessionID = event.data.sessionID
        void (async () => {
          try {
            const res = await rpc.accountSelect({ sessionID, accountID: pending })
            if (res.ok) {
              pendingProfile.set(undefined)
              void refreshBadge({ allowNonAcp: true })
              if (res.hadStoredSession === true) {
                ctx.ui.toast.show({
                  title: "Account binding delayed",
                  message: `Turn 1 started before account ${formatAccountShortID(pending)} finished binding; the next turn will run on that account.`,
                  variant: "info",
                })
              }
              return
            }
            if (res.code === "profile-not-found") {
              pendingProfile.set(undefined)
              void refreshBadge({ allowNonAcp: true })
            }
            ctx.ui.toast.show({
              title: "Account binding failed",
              message: res.message,
              variant: "error",
            })
          } catch (error) {
            ctx.ui.toast.show({
              title: "Account binding failed",
              message: error instanceof Error ? error.message : String(error),
              variant: "error",
            })
          }
        })()
      })
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "antigravity.dashboard",
          title: "Antigravity dashboard",
          group: "Antigravity",
          palette: true,
          slash: { name: "ag", aliases: ["antigravity"] },
          run: async (input) => {
            const normalized = input?.trim().toLowerCase()
            if (normalized === "account" || normalized === "profile") {
              await showQuickAccountPicker(makeDashboardContext())
              return
            }
            await showDashboard(makeDashboardContext())
          },
        },
        {
          id: "antigravity.profile.switch",
          title: "Switch Antigravity account",
          group: "Antigravity",
          palette: true,
          slash: { name: "ag-account", aliases: ["antigravity-account"] },
          run: async () => {
            await showQuickAccountPicker(makeDashboardContext())
          },
        },
        {
          id: "antigravity.quota",
          title: "Check Antigravity quota",
          group: "Antigravity",
          palette: true,
          slash: { name: "ag-quota", aliases: ["antigravity-quota"] },
          run: async () => {
            await showQuota(makeDashboardContext())
          },
        },
      ],
    }))
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
