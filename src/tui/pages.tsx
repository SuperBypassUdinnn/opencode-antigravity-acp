/**
 * Routed dashboard pages for the `/antigravity` TUI plugin.
 *
 * One OpenCode plugin route per dashboard area plus the menu page, matching
 * the approved wireframe (antigravity-dashboard rev-007): the menu page opens
 * a vertical `ui.dialog.select`, and each area page renders live content from
 * the pure formatters in src/tui/panels.ts. Workflows stay dialog-driven
 * (ui.dialog.select/prompt/confirm) and never touch credentials directly.
 *
 * These components are loaded by the OpenCode TUI host, which compiles this
 * file with the Solid JSX transform; they are intentionally NOT imported by
 * unit tests (the host renderer is not available under vitest). Solid
 * components here use PascalCase names: a JSX requirement, and an intentional
 * exception to the camelCase function convention.
 */

import { For, Show, createSignal, onMount } from "solid-js"
import type { JSX } from "@opentui/solid"
import type { Page } from "@opencode/plugin/tui/context"

import {
  DASHBOARD_AREAS,
  DASHBOARD_MENU_TITLE,
  dashboardContext,
  menuOptions,
  type DashboardEnv,
  type DashboardPageName,
} from "./registry"
import { notifyStatusChanged } from "./footer"
import {
  doctorLines,
  fetchDoctor,
  fetchProfiles,
  fetchQuota,
  fetchSettings,
  fetchStatus,
  migrateFlow,
  migrateOutcomeViewLines,
  profileCreateFlow,
  profileRows,
  profilesMenuFlow,
  quotaViewLines,
  refreshQuotaFlow,
  resolveQuotaProfileID,
  retryAfterReviewFlow,
  settingsEditFlow,
  settingsRows,
  statusLines,
  type DashboardContext,
  type MigrateOutcome,
  type QuotaView,
  type SettingsData,
  type StatusView,
} from "./panels"

/** A page-local keyboard action rendered in the footer hint. */
interface PageAction {
  readonly key: string
  readonly label: string
  readonly run: () => void
  readonly enabled?: () => boolean
}

/** Shared page chrome: title, hint, content, footer hint, and the page-local
 * keymap layer (back with escape, plus one binding per action). The layer is
 * removed when the page unmounts because it is created inside the component. */
function PageFrame(props: {
  env: DashboardEnv
  title: string
  hint?: string
  back?: DashboardPageName | "home"
  actions?: ReadonlyArray<PageAction>
  children: JSX.Element
}) {
  props.env.keymap.layer(() => {
    const back = props.back
    const backCommand =
      back === undefined
        ? []
        : [
            {
              title: "Antigravity: back",
              description: `Back to the ${back} page`,
              bind: "escape",
              run: () => {
                props.env.ui.router.navigate(back === "home" ? { type: "home" } : { type: "plugin", name: back })
              },
            },
          ]
    const actionCommands = (props.actions ?? []).map((action) => ({
      title: `Antigravity: ${action.label}`,
      bind: action.key,
      enabled: action.enabled,
      run: action.run,
    }))
    return { commands: [...backCommand, ...actionCommands] }
  })

  const actions = props.actions ?? []
  const footer = [
    props.back === undefined ? undefined : "Esc back",
    ...actions.map((action) => `${action.key} ${action.label.toLowerCase()}`),
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ")

  return (
    <box flexDirection="column" flexGrow={1} padding={1}>
      <text>{props.title}</text>
      <Show when={props.hint !== undefined}>
        <text>{props.hint}</text>
      </Show>
      {props.children}
      <Show when={footer !== ""}>
        <text>{footer}</text>
      </Show>
    </box>
  )
}

/** Menu page: opens the vertical area menu on mount; m reopens it. */
function DashboardMenuPage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [menuClosed, setMenuClosed] = createSignal(false)

  const openMenu = async (): Promise<void> => {
    setMenuClosed(false)
    const choice = await props.env.ui.dialog.select({ title: DASHBOARD_MENU_TITLE, options: menuOptions() })
    if (choice === undefined) {
      setMenuClosed(true)
      return
    }
    props.env.ui.router.navigate({ type: "plugin", name: choice })
  }

  onMount(() => {
    void openMenu()
  })

  return (
    <PageFrame
      env={props.env}
      title="Antigravity"
      hint={`Opened by /antigravity or /ag. Enter selects, / filters, ${DASHBOARD_AREAS.length} areas.`}
      back="home"
      actions={[{ key: "m", label: "Area menu", run: () => { void openMenu() } }]}
    >
      <text>Inference runs through the official agy binary over ACP; credentials stay agy-owned.</text>
      <Show when={menuClosed()}>
        <text>Menu closed. Press m to reopen the area menu.</text>
      </Show>
      <For each={DASHBOARD_AREAS}>{(area) => <text>{area.label} — {area.description}</text>}</For>
    </PageFrame>
  )
}

/** Status page: session profile, default profile, login, bench, runtime. */
function StatusPage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>()
  const [result, setResult] = createSignal<StatusView | undefined>()

  const reload = async (): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      setResult(await fetchStatus(props.ctx))
    } catch (caught) {
      setError(String(caught ?? "an unexpected error occurred"))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void reload()
  })

  const onRetry = async (): Promise<void> => {
    const current = result()
    if (current?.bench === undefined || current.activeProfile === undefined) return
    const cleared = await retryAfterReviewFlow(props.ctx, current.activeProfile.id)
    if (cleared) {
      notifyStatusChanged()
      void reload()
    }
  }

  const retryEnabled = () => {
    const current = result()
    return current?.bench !== undefined && current.activeProfile !== undefined
  }

  return (
    <PageFrame
      env={props.env}
      title="Antigravity status"
      hint="Session profile, default profile, runtime, login, and bench state."
      back="dashboard"
      actions={[{ key: "r", label: "Retry after review", run: () => { void onRetry() }, enabled: retryEnabled }]}
    >
      <Show when={error() === undefined} fallback={<text>Status failed: {error()}. Press Esc and reopen Status to retry.</text>}>
        <Show when={!loading()} fallback={<text>Checking profile status...</text>}>
          <For each={statusLines(result())}>{(line) => <text>{line}</text>}</For>
        </Show>
      </Show>
    </PageFrame>
  )
}

/** Profiles page: profile list with create and manage actions. */
function ProfilesPage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>()
  const [profiles, setProfiles] = createSignal<Awaited<ReturnType<typeof fetchProfiles>> | undefined>()

  const reload = async (): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      setProfiles(await fetchProfiles(props.ctx))
    } catch (caught) {
      setError(String(caught ?? "an unexpected error occurred"))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void reload()
  })

  const onCreate = async (): Promise<void> => {
    if (await profileCreateFlow(props.ctx)) {
      notifyStatusChanged()
      void reload()
    }
  }

  const onManage = async (): Promise<void> => {
    const refreshed = await profilesMenuFlow(props.ctx)
    if (refreshed === "refresh") {
      notifyStatusChanged()
      void reload()
    }
  }

  return (
    <PageFrame
      env={props.env}
      title="Antigravity profiles"
      hint="Create, select, set default, login, retry after review, and delete profiles."
      back="dashboard"
      actions={[
        { key: "n", label: "New profile", run: () => { void onCreate() } },
        { key: "p", label: "Manage profile", run: () => { void onManage() } },
      ]}
    >
      <Show when={error() === undefined} fallback={<text>Profiles failed: {error()}. Press Esc and reopen Profiles to retry.</text>}>
        <Show when={!loading()} fallback={<text>Loading profiles...</text>}>
          <For each={profileRows(profiles())}>{(line) => <text>{line}</text>}</For>
        </Show>
      </Show>
    </PageFrame>
  )
}

/** Quota page: agy usage rows (two model groups, weekly and 5h tiers) with a
 * 60-second cache and a manual refresh. */
function QuotaPage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>()
  const [profileID, setProfileID] = createSignal<string | undefined>()
  const [result, setResult] = createSignal<QuotaView | undefined>()

  const load = async (force: boolean): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      const status = await fetchStatus(props.ctx)
      const resolvedProfileID = resolveQuotaProfileID(status)
      setProfileID(resolvedProfileID)
      setResult(await fetchQuota(props.ctx, resolvedProfileID, force))
    } catch (caught) {
      setError(String(caught ?? "an unexpected error occurred"))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void load(false)
  })

  const onRefresh = async (): Promise<void> => {
    const currentProfileID = profileID()
    if (currentProfileID === undefined) {
      await load(false)
      return
    }
    const fresh = await refreshQuotaFlow(props.ctx, currentProfileID)
    setError(undefined)
    setResult(fresh)
  }

  const refreshEnabled = () => !loading()

  return (
    <PageFrame
      env={props.env}
      title="Antigravity quota"
      hint="Same shape as agy usage: two model groups, weekly and 5h buckets."
      back="dashboard"
      actions={[
        { key: "r", label: "Refresh quota", run: () => { void onRefresh() }, enabled: refreshEnabled },
        { key: "p", label: "Open profiles", run: () => { props.env.ui.router.navigate({ type: "plugin", name: "profiles" }) } },
      ]}
    >
      <Show when={error() === undefined} fallback={<text>Quota failed: {error()}. Press r to retry.</text>}>
        <Show when={!loading()} fallback={<text>Reading quota for the active profile...</text>}>
          <For each={quotaViewLines(result(), props.env.now === undefined ? Date.now() : props.env.now())}>
            {(line) => <text>{line}</text>}
          </For>
        </Show>
      </Show>
    </PageFrame>
  )
}

/** Settings page: registry keys with provenance plus an edit flow. */
function SettingsPage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>()
  const [data, setData] = createSignal<SettingsData | undefined>()

  const reload = async (): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      setData(await fetchSettings(props.ctx))
    } catch (caught) {
      setError(String(caught ?? "an unexpected error occurred"))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void reload()
  })

  const onEdit = async (): Promise<void> => {
    const refreshed = await settingsEditFlow(props.ctx, data()?.settings ?? [])
    if (refreshed === "refresh") {
      notifyStatusChanged()
      void reload()
    }
  }

  const editEnabled = () => (data()?.settings ?? []).some((view) => view.editable)

  return (
    <PageFrame
      env={props.env}
      title="Antigravity settings"
      hint="Editable registry keys; project config is read-only."
      back="dashboard"
      actions={[{ key: "e", label: "Edit key", run: () => { void onEdit() }, enabled: editEnabled }]}
    >
      <Show when={error() === undefined} fallback={<text>Settings failed: {error()}. Press Esc and reopen Settings to retry.</text>}>
        <Show when={!loading()} fallback={<text>Loading settings...</text>}>
          <For each={settingsRows(data())}>{(line) => <text>{line}</text>}</For>
        </Show>
      </Show>
    </PageFrame>
  )
}

/** Doctor page: diagnostics with copy-only commands; never repairs state. */
function DoctorPage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | undefined>()
  const [report, setReport] = createSignal<Awaited<ReturnType<typeof fetchDoctor>> | undefined>()

  const reload = async (): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      setReport(await fetchDoctor(props.ctx))
    } catch (caught) {
      setError(String(caught ?? "an unexpected error occurred"))
    } finally {
      setLoading(false)
    }
  }

  onMount(() => {
    void reload()
  })

  return (
    <PageFrame
      env={props.env}
      title="Antigravity doctor"
      hint="Diagnostics with copy-only commands. Doctor never repairs state silently."
      back="dashboard"
      actions={[{ key: "s", label: "Open settings", run: () => { props.env.ui.router.navigate({ type: "plugin", name: "settings" }) } }]}
    >
      <Show when={error() === undefined} fallback={<text>Doctor failed: {error()}. Press Esc and reopen Doctor to retry.</text>}>
        <Show when={!loading()} fallback={<text>Collecting diagnostics...</text>}>
          <For each={doctorLines(report())}>{(line) => <text>{line}</text>}</For>
        </Show>
      </Show>
    </PageFrame>
  )
}

/** Migrate page: explicit confirmation, then the v2 rewrite with a backup and
 * a removed-key report rendered as the page result state. */
function MigratePage(props: { env: DashboardEnv; ctx: DashboardContext }) {
  const [running, setRunning] = createSignal(false)
  const [outcome, setOutcome] = createSignal<MigrateOutcome | undefined>()

  const onMigrate = async (): Promise<void> => {
    if (running()) return
    setRunning(true)
    try {
      setOutcome(await migrateFlow(props.ctx))
    } finally {
      setRunning(false)
    }
  }

  return (
    <PageFrame
      env={props.env}
      title="Antigravity migrate"
      hint="Rewrite user config as v2 with backup and removed-key report."
      back="dashboard"
      actions={[
        { key: "m", label: "Start migration", run: () => { void onMigrate() }, enabled: () => !running() },
        { key: "s", label: "Open settings", run: () => { props.env.ui.router.navigate({ type: "plugin", name: "settings" }) } },
      ]}
    >
      <text>This creates a backup, removes obsolete native keys, and preserves unknown keys. Project config is never edited.</text>
      <Show when={!running()} fallback={<text>Migrating user config...</text>}>
        <Show when={outcome() !== undefined} fallback={<text>Press m to start the migration.</text>}>
          <For each={migrateOutcomeViewLines(outcome())}>{(line) => <text>{line}</text>}</For>
        </Show>
      </Show>
    </PageFrame>
  )
}

/** Builds every routed dashboard page over one injected env. */
export function createDashboardPages(env: DashboardEnv): Record<DashboardPageName, Page> {
  const ctx: DashboardContext = dashboardContext(env)
  return {
    dashboard: { name: "dashboard", render: () => <DashboardMenuPage env={env} ctx={ctx} /> },
    status: { name: "status", render: () => <StatusPage env={env} ctx={ctx} /> },
    profiles: { name: "profiles", render: () => <ProfilesPage env={env} ctx={ctx} /> },
    quota: { name: "quota", render: () => <QuotaPage env={env} ctx={ctx} /> },
    settings: { name: "settings", render: () => <SettingsPage env={env} ctx={ctx} /> },
    doctor: { name: "doctor", render: () => <DoctorPage env={env} ctx={ctx} /> },
    migrate: { name: "migrate", render: () => <MigratePage env={env} ctx={ctx} /> },
  }
}
