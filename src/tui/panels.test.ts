/**
 * Panel helper and flow tests.
 *
 * Pure formatters are tested directly. Dialog flows run against a fake RPC
 * client and injected host dialogs/toasts: profiles (select/set-default/
 * login/retry/delete including the replay-required refusal and the second
 * home-deletion confirmation), settings (risky save confirmation, cancel
 * writes nothing, restart pending), quota (force refresh, advisory switch
 * that never selects automatically), login (URL, pasted code, manual
 * fallback without raw identity), and migrate (backup/removed-key report).
 * These tests import only panels.ts: no JSX, no host renderer.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { DoctorReport } from "../plugin/doctor"
import type { SettingView } from "../plugin/settings-service"
import type { DashboardContext, ProfileView, QuotaView, SettingsData, StatusView } from "./panels"
import {
  buildManualLoginInstructions,
  doctorLines,
  fetchStatus,
  footerSummaryLine,
  formatQuotaCacheState,
  formatResetStamp,
  formatSettingProvenance,
  loginFlow,
  migrateFlow,
  profileRows,
  profilesMenuFlow,
  quotaRows,
  quotaViewLines,
  refreshQuotaFlow,
  retryAfterReviewFlow,
  settingsEditFlow,
  settingsRows,
  statusLines,
  migrateOutcomeViewLines,
} from "./panels"

const now = 1_700_000_000_000

function view(overrides: Partial<SettingView>): SettingView {
  return {
    key: "acp_idle_ms",
    effective: 600000,
    defaultValue: 600000,
    provenance: "default",
    validation: "valid",
    channel: "spawn-env",
    applies: "spawn",
    editable: true,
    risk: "normal",
    restartPending: false,
    description: "ACP child idle timeout in milliseconds",
    ...overrides,
  }
}

function profile(id: string, overrides: { home?: string; builtin?: boolean; ownership?: "builtin" | "plugin" | "user"; currentDefault?: boolean } = {}): ProfileView {
  return {
    id,
    home: overrides.home ?? (id === "default" ? "/real/home" : `/tmp/${id}-home`),
    builtin: overrides.builtin ?? id === "default",
    ownership: overrides.ownership ?? (id === "default" ? "builtin" : "plugin"),
    currentDefault: overrides.currentDefault ?? id === "default",
  }
}

function statusResult(overrides: Partial<StatusView> = {}): StatusView {
  return {
    defaultProfile: profile("default"),
    login: { signedIn: false, message: "not signed in" },
    ...overrides,
  }
}

function quotaResult(overrides: Partial<QuotaView> = {}): QuotaView {
  return {
    ok: true,
    profileID: "default",
    buckets: [],
    fetchedAt: now,
    ...overrides,
  }
}

function fullDoctorReport(): DoctorReport {
  return {
    agy: { path: "agy", reachable: false, error: "agy binary not found" },
    acp: { available: false, capabilities: [], error: "no ACP capability detected" },
    activeProfile: undefined,
    benches: [],
    config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
    migrationBackups: [],
    legacyArtifacts: [],
    compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
    toolParts: { mode: "narration", narration: "summary" },
    staleSessionMappings: [],
    renameWarnings: [],
    incidents: [],
  }
}

function rpcClient(overrides: Partial<RpcClient<typeof AntigravityDashboardRpc>> = {}): RpcClient<typeof AntigravityDashboardRpc> {
  const base = {
    status: vi.fn(),
    profiles: vi.fn(),
    profileCreate: vi.fn(),
    profileSelect: vi.fn(),
    profileSetDefault: vi.fn(),
    profileDelete: vi.fn(),
    profileRetryAfterReview: vi.fn(),
    profileLogin: vi.fn(),
    profileLoginStatus: vi.fn(),
    quotaGet: vi.fn(),
    settingsList: vi.fn(),
    settingsSave: vi.fn(),
    migrate: vi.fn(),
    doctor: vi.fn(),
  }
  return { ...base, ...overrides } as unknown as RpcClient<typeof AntigravityDashboardRpc>
}

interface MockUi {
  dialog: {
    select: Mock
    alert: Mock
    confirm: Mock
    prompt: Mock
  }
  toast: { show: Mock }
}

function uiHost(): MockUi {
  return {
    dialog: {
      select: vi.fn(),
      alert: vi.fn(),
      confirm: vi.fn(),
      prompt: vi.fn(),
    },
    toast: { show: vi.fn() },
  }
}

/** Returns the options object of the n-th mock call (first call by default). */
function optionsOf<T = Record<string, unknown>>(mock: Mock, index = 0): T {
  const call = mock.mock.calls.at(index)
  return (call?.[0] ?? {}) as T
}

/** Returns the options object of the first mock call matching the predicate. */
function findCall<T = Record<string, unknown>>(mock: Mock, predicate: (options: T) => boolean): T | undefined {
  return mock.mock.calls
    .map((call) => call?.[0])
    .filter((options): options is T => options !== undefined)
    .find(predicate)
}

function makeContext(overrides: {
  rpc?: Partial<RpcClient<typeof AntigravityDashboardRpc>>
  currentSessionID?: string
  now?: () => number
} = {}): { ctx: DashboardContext; ui: MockUi; rpc: RpcClient<typeof AntigravityDashboardRpc> } {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost()
  const context = {
    rpc,
    ui: ui as unknown as DashboardContext["ui"],
    location: { directory: "/tmp/antigravity-test" },
    currentSessionID: overrides.currentSessionID ?? "sess-1",
    now: overrides.now,
  } as unknown as DashboardContext
  return { ctx: context, ui, rpc }
}

describe("formatQuotaCacheState", () => {
  it("is fresh at age 0", () => {
    const state = formatQuotaCacheState(now, now)
    expect(state.fresh).toBe(true)
    expect(state.ageSeconds).toBe(0)
    expect(state.label).toContain("fresh")
    expect(state.label).toContain("60")
  })

  it("is fresh at age 59 seconds", () => {
    const state = formatQuotaCacheState(now - 59_000, now)
    expect(state.fresh).toBe(true)
    expect(state.ageSeconds).toBe(59)
  })

  it("is stale at age 60 seconds", () => {
    const state = formatQuotaCacheState(now - 60_000, now)
    expect(state.fresh).toBe(false)
    expect(state.ageSeconds).toBe(60)
    expect(state.label).toContain("60")
    expect(state.label).toContain("stale")
  })

  it("clamps negative ages to zero seconds and stays fresh", () => {
    const state = formatQuotaCacheState(now + 10_000, now)
    expect(state.fresh).toBe(true)
    expect(state.ageSeconds).toBe(0)
  })
})

describe("formatSettingProvenance", () => {
  it("names the schema default origin without a path", () => {
    const result = formatSettingProvenance(view({ provenance: "default" }))
    expect(result).toContain("default")
    expect(result).toContain("schema default")
    expect(result).not.toContain("/")
  })

  it("names the user config path", () => {
    const result = formatSettingProvenance(
      view({ provenance: "user", sourcePath: "/tmp/cfg/antigravity.json" }),
    )
    expect(result).toContain("user")
    expect(result).toContain("/tmp/cfg/antigravity.json")
  })

  it("names the project path and marks it read-only", () => {
    const result = formatSettingProvenance(
      view({ provenance: "project", sourcePath: "/tmp/proj/.opencode/antigravity.json" }),
    )
    expect(result).toContain("project")
    expect(result).toContain("/tmp/proj/.opencode/antigravity.json")
    expect(result).toContain("read-only")
  })

  it("shows validation fallback status with its message", () => {
    const result = formatSettingProvenance(
      view({
        provenance: "user",
        validation: "invalid-fallback",
        validationMessage: "expected an integer between 50 and 95",
      }),
    )
    expect(result).toContain("invalid-fallback")
    expect(result).toContain("expected an integer between 50 and 95")
  })

  it("shows restart pending for spawn-time keys", () => {
    const result = formatSettingProvenance(view({ applies: "spawn", restartPending: true }))
    expect(result).toContain("restart")
  })

  it("never prints effective or secret values", () => {
    const result = formatSettingProvenance(
      view({ provenance: "user", effective: "sk-antigravity-secret-12345", sourcePath: "/tmp/cfg/antigravity.json" }),
    )
    expect(result).not.toContain("sk-antigravity-secret-12345")
    expect(result).not.toContain("effective")
  })
})

describe("buildManualLoginInstructions", () => {
  it("quotes a path with spaces and names the manual login command", () => {
    const result = buildManualLoginInstructions("work", "/tmp/my profile/home")
    expect(result).toContain(`HOME="/tmp/my profile/home" agy login --no-browser`)
    expect(result).toContain("work")
    expect(result).toContain("recheck")
  })

  it("quotes a path without spaces too", () => {
    const result = buildManualLoginInstructions("default", "/tmp/home")
    expect(result).toContain('HOME="/tmp/home" agy login --no-browser')
    expect(result).toContain("agy login --no-browser")
  })

  it("escapes shell metacharacters in a hostile home path", () => {
    const home = '/tmp/my "weird" $HOME `dir` \\end'
    const result = buildManualLoginInstructions("work", home)
    expect(result).toContain(
      `HOME="/tmp/my \\"weird\\" \\$HOME \\\`dir\\\` \\\\end" agy login --no-browser`,
    )
    expect(result).toContain("agy login --no-browser")
  })
})

describe("formatResetStamp", () => {
  it("formats a UTC stamp deterministically", () => {
    expect(formatResetStamp("2026-12-28T06:29:41Z", { timeZone: "UTC" })).toBe("resets 28 Dec 06:29")
  })

  it("formats midnight without the hour-24 quirk", () => {
    expect(formatResetStamp("2026-12-28T00:30:00Z", { timeZone: "UTC" })).toBe("resets 28 Dec 00:30")
  })

  it("returns reset time unknown for missing stamps", () => {
    expect(formatResetStamp(undefined)).toBe("reset time unknown")
    expect(formatResetStamp("")).toBe("reset time unknown")
  })

  it("passes through unparseable stamps verbatim", () => {
    expect(formatResetStamp("not-a-date")).toBe("resets at not-a-date")
  })
})

describe("statusLines", () => {
  it("renders session profile, global default, login, bench, and runtime", () => {
    const lines = statusLines(
      statusResult({
        activeProfile: profile("work", { currentDefault: false }),
        login: { signedIn: true, message: "signed in" },
        bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
      }),
    )
    const text = lines.join("\n")
    expect(text).toContain("Global default: default (/real/home, builtin)")
    expect(text).toContain("Session profile: work (/tmp/work-home, plugin)")
    expect(text).toContain("Login: signed in — signed in")
    expect(text).toContain("Bench: verification_required — waiting for identity verification")
    expect(text).toContain("appeal: https://example.com/appeal")
    expect(text).toContain("Runtime: ACP via agy (opencode-antigravity-acp)")
  })

  it("omits session and bench lines when absent", () => {
    const text = statusLines(statusResult()).join("\n")
    expect(text).not.toContain("Session profile")
    expect(text).not.toContain("Bench")
    expect(text).toContain("Login: not signed in — not signed in")
  })

  it("has a placeholder before the first load", () => {
    expect(statusLines(undefined)).toEqual(["Status has not been loaded yet."])
  })
})

describe("footerSummaryLine", () => {
  it("prefers the session profile and includes bench state", () => {
    const line = footerSummaryLine(
      statusResult({
        activeProfile: profile("work", { currentDefault: false }),
        login: { signedIn: true, message: "signed in" },
        bench: { kind: "tos_disabled", message: "TOS disabled" },
      }),
    )
    expect(line).toBe("ag work · signed in · bench tos_disabled")
  })

  it("falls back to the default profile without a bench", () => {
    expect(footerSummaryLine(statusResult())).toBe("ag default · not signed in")
  })

  it("degrades gracefully before the first load", () => {
    expect(footerSummaryLine(undefined)).toBe("ag: status unavailable")
  })
})

describe("profileRows", () => {
  it("lists profiles with builtin, default, home, and ownership markers", () => {
    const rows = profileRows([profile("work", { currentDefault: false }), profile("default")])
    expect(rows).toEqual([
      "work — /tmp/work-home [plugin]",
      "default (builtin) - default — /real/home [builtin]",
    ])
  })

  it("handles empty and unloaded states", () => {
    expect(profileRows([])).toEqual(["No profiles are configured."])
    expect(profileRows(undefined)).toEqual(["Profiles have not been loaded yet."])
  })
})

describe("quotaRows", () => {
  const buckets = [
    { label: "Weekly Limit Remaining", group: "Gemini Models", window: "weekly", remainingPercent: 95, resetsAt: "2026-12-28T06:29:41Z" },
    { label: "Five Hour Limit Remaining", group: "Gemini Models", window: "5h", remainingPercent: 100, resetsAt: "2026-12-24T09:44:44Z" },
    { label: "Weekly Limit Remaining", group: "Claude and GPT models", window: "weekly", remainingPercent: 50, resetsAt: "2026-12-27T01:36:41Z" },
    { label: "Five Hour Limit Remaining", group: "Claude and GPT models", window: "5h", remainingPercent: 100 },
  ]

  it("mirrors the agy usage shape: one header per model group, weekly and 5h tiers", () => {
    expect(quotaRows(buckets, { timeZone: "UTC" })).toEqual([
      "Gemini Models",
      "  weekly: 95% remaining, resets 28 Dec 06:29",
      "  5h: 100% remaining, resets 24 Dec 09:44",
      "Claude and GPT models",
      "  weekly: 50% remaining, resets 27 Dec 01:36",
      "  5h: 100% remaining, reset time unknown",
    ])
  })

  it("keeps consecutive rows under the same group header", () => {
    const rows = quotaRows([buckets[0]!, buckets[1]!], { timeZone: "UTC" })
    expect(rows.filter((row) => !row.startsWith(" "))).toEqual(["Gemini Models"])
  })

  it("falls back to the bucket label as tier and marks unknown percents", () => {
    const rows = quotaRows([{ label: "6-hour", remainingPercent: undefined, resetsAt: undefined }])
    expect(rows).toEqual(["  6-hour: unknown remaining, reset time unknown"])
  })

  it("handles empty and unloaded states", () => {
    expect(quotaRows([])).toEqual(["No quota buckets reported by agy usage."])
    expect(quotaRows(undefined)).toEqual(["Quota has not been loaded yet."])
  })
})

describe("quotaViewLines", () => {
  it("renders the cache header plus group rows when ok", () => {
    const lines = quotaViewLines(
      quotaResult({ buckets: [{ label: "Weekly Limit Remaining", group: "Gemini Models", window: "weekly", remainingPercent: 95, resetsAt: "2026-12-28T06:29:41Z" }] }),
      now,
    )
    expect(lines[0]).toContain("Quota for profile default:")
    expect(lines[0]).toContain("fresh")
    const text = lines.join("\n")
    expect(text).toContain("Gemini Models")
    expect(text).toContain("weekly: 95% remaining")
  })

  it("renders the error state with the manual-switch advisory", () => {
    const lines = quotaViewLines(quotaResult({ ok: false, buckets: [], error: "not signed in" }), now)
    expect(lines[0]).toBe("Quota unavailable: not signed in")
    expect(lines.join("\n")).toContain("no profile is ever selected automatically")
  })

  it("has a placeholder before the first load", () => {
    expect(quotaViewLines(undefined, now)).toEqual(["Quota has not been loaded yet."])
  })
})

describe("settingsRows", () => {
  it("lists every key with value and provenance, then diagnostics and ignored keys", () => {
    const data: SettingsData = {
      settings: [
        view({}),
        view({ key: "acp_auto_approve", effective: false, provenance: "user", sourcePath: "/tmp/cfg/antigravity.json", risk: "risky", reason: "Automatic tool approval removes per-turn consent" }),
      ],
      diagnostics: [{ severity: "warning", code: "legacy-key", message: "obsolete native key", key: "google_search", source: "user", path: "/tmp/cfg/antigravity.json" }],
      ignoredKeys: [{ key: "my_custom_key", source: "user", path: "/tmp/cfg/antigravity.json", reason: "unknown key" }],
    }
    const text = settingsRows(data).join("\n")
    expect(text).toContain("acp_idle_ms = 600000")
    expect(text).toContain("acp_auto_approve = false")
    expect(text).toContain("provenance: user (/tmp/cfg/antigravity.json)")
    expect(text).toContain("risk: Automatic tool approval removes per-turn consent")
    expect(text).toContain("Diagnostic: legacy-key — obsolete native key")
    expect(text).toContain("Ignored: my_custom_key (user) — unknown key")
    expect(text).not.toContain("effective")
  })

  it("handles empty and unloaded states", () => {
    expect(settingsRows({ settings: [], diagnostics: [], ignoredKeys: [] })).toEqual(["No settings are registered."])
    expect(settingsRows(undefined)).toEqual(["Settings have not been loaded yet."])
  })
})

describe("doctorLines", () => {
  it("renders diagnostics with appeal URLs and copy-only note, without secrets", () => {
    const report = fullDoctorReport()
    report.benches.push({ profileID: "work", record: { kind: "license_required", message: "license rejected", appealUrl: "https://example.com/appeal", recordedAt: "2026-12-24T00:00:00Z" } })
    report.config.diagnostics.push({ severity: "warning", code: "legacy-key", key: "google_search", source: "user", path: "/tmp/cfg/antigravity.json", message: "obsolete native key" })
    const text = doctorLines(report).join("\n")
    expect(text).toContain("agy: agy — not reachable (agy binary not found)")
    expect(text).toContain("ACP: not available (no ACP capability detected)")
    expect(text).toContain("Bench on work: license_required — license rejected")
    expect(text).toContain("https://example.com/appeal")
    expect(text).toContain("obsolete native key")
    expect(text).toContain("copy-only")
    expect(text).toContain("never repairs state silently")
    expect(text).not.toContain("not signed in")
  })

  it("has a placeholder before the first run", () => {
    expect(doctorLines(undefined)).toEqual(["Doctor has not been run yet."])
  })
})

describe("migrateOutcomeViewLines", () => {
  it("renders the pre-migration, cancelled, failed, and done states", () => {
    expect(migrateOutcomeViewLines(undefined)).toEqual(["Press m to start the migration."])
    expect(migrateOutcomeViewLines({ kind: "cancelled" })).toEqual(["Migration cancelled. No changes were written."])
    expect(migrateOutcomeViewLines({ kind: "failed", message: "disk full" })).toEqual(["Migration failed: disk full"])
    expect(
      migrateOutcomeViewLines({
        kind: "done",
        path: "/tmp/cfg/antigravity.json",
        backup: { path: "/tmp/legacy-backups/antigravity.json.bak" },
        removedKeys: ["google_search"],
        preservedUnknownKeys: ["my_custom_key"],
      }),
    ).toEqual([
      "Migration complete: /tmp/cfg/antigravity.json",
      "Backup: /tmp/legacy-backups/antigravity.json.bak",
      "Removed: google_search",
      "Preserved unknown keys: my_custom_key",
    ])
  })
})

describe("fetchStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("passes the explicit sessionID, falling back to the context session", async () => {
    const { ctx, rpc } = makeContext({ rpc: { status: vi.fn().mockResolvedValue(statusResult()) } })
    await fetchStatus(ctx, "sess-2")
    expect(rpc.status).toHaveBeenCalledWith({ sessionID: "sess-2" })
    await fetchStatus(ctx)
    expect(rpc.status).toHaveBeenLastCalledWith({ sessionID: "sess-1" })
  })
})

describe("profilesMenuFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("lists profiles, selects one for the session, and asks for a refresh", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "default" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select")

    const result = await profilesMenuFlow(ctx)

    expect(rpc.profiles).toHaveBeenCalledWith({})
    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    expect(result).toBe("refresh")
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("work") ?? false)
    expect(toast).toBe(true)
  })

  it("alerts instead of throwing when the profileSelect RPC fails", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockRejectedValueOnce(new Error("select down")),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select")

    expect(await profilesMenuFlow(ctx)).toBeUndefined()

    expect(rpc.profileSelect).toHaveBeenCalledTimes(1)
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Profile selection failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("select down")
  })

  it("displays a replay-required refusal and leaves the selection unchanged", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: false,
          code: "replay-required",
          message: 'session "sess-1" has stored history on profile "default"; switching profiles requires context replay, which is not supported',
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select")

    const result = await profilesMenuFlow(ctx)

    expect(rpc.profileSelect).toHaveBeenCalledTimes(1)
    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    expect(result).toBeUndefined()
    const alert = findCall(ui.dialog.alert, (options) => (options as { message?: string }).message?.includes("replay-required") ?? false)
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("context replay")
  })

  it("creates a new profile from the picker", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default")] }),
        profileCreate: vi.fn().mockResolvedValueOnce({ profile: profile("new-profile") }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("__create__")
    ui.dialog.prompt.mockResolvedValueOnce("new-profile")

    const result = await profilesMenuFlow(ctx)

    expect(rpc.profileCreate).toHaveBeenCalledWith({ id: "new-profile" })
    expect(result).toBe("refresh")
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("new-profile") ?? false)
    expect(toast).toBe(true)
  })

  it("sets the global default profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileSetDefault: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("set-default")

    expect(await profilesMenuFlow(ctx)).toBe("refresh")
    expect(rpc.profileSetDefault).toHaveBeenCalledWith({ profileID: "work" })
  })

  it("retries a benched profile after review", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("retry")

    expect(await profilesMenuFlow(ctx)).toBe("refresh")
    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
  })

  it("deleting a plugin-owned home asks a second confirmation before profileDelete({ deleteHome: true })", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work", { ownership: "plugin" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: ["sess-1"], homeStatus: "removed" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    expect(await profilesMenuFlow(ctx)).toBe("refresh")

    expect(rpc.profileDelete).toHaveBeenCalledTimes(1)
    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: true })
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(2)
  })

  it("deleting a plugin-owned home without the second confirmation keeps the home but still refreshes", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work", { ownership: "plugin" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "retained" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    expect(await profilesMenuFlow(ctx)).toBe("refresh")
    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
  })

  it("deleting a user-owned profile does not ask about the home", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work", { ownership: "user" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    expect(await profilesMenuFlow(ctx)).toBe("refresh")
    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
  })

  it("delete blocked on live runtime/turn shows the refusal verbatim and does not refresh", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("work"), profile("default")] }),
        profileDelete: vi.fn().mockRejectedValueOnce(new Error(`profile "work" has a live runtime or turn; deletion is blocked`)),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete")
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    expect(await profilesMenuFlow(ctx)).toBeUndefined()

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: true })
    const failed = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Delete failed")
    expect(failed).toBeDefined()
    expect((failed as { message: string }).message).toContain("has a live runtime or turn; deletion is blocked")
  })

  it("does nothing when the picker is cancelled", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default")] }) },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    expect(await profilesMenuFlow(ctx)).toBeUndefined()
    expect(rpc.profileSelect).not.toHaveBeenCalled()
    expect(rpc.profileCreate).not.toHaveBeenCalled()
  })

  it("alerts instead of throwing when the profiles RPC fails", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profiles: vi.fn().mockRejectedValueOnce(new Error("profiles down")) },
    })
    expect(await profilesMenuFlow(ctx)).toBeUndefined()
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Profiles failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("profiles down")
  })
})

describe("retryAfterReviewFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("clears the bench only via the explicit confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    expect(await retryAfterReviewFlow(ctx, "work")).toBe(true)
    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
  })

  it("does nothing when cancelled", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    expect(await retryAfterReviewFlow(ctx, "work")).toBe(false)
    expect(rpc.profileRetryAfterReview).not.toHaveBeenCalled()
  })

  it("alerts on failure without throwing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profileRetryAfterReview: vi.fn().mockRejectedValueOnce(new Error("retry down")) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    expect(await retryAfterReviewFlow(ctx, "work")).toBe(false)
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Retry after review failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("retry down")
  })
})

describe("settingsEditFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("saves a normal setting without confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }) },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms")
    ui.dialog.prompt.mockResolvedValueOnce("120000")

    const result = await settingsEditFlow(ctx, [view({})])

    expect(rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_idle_ms: 120000 }, confirmRisky: false })
    expect(result).toBe("refresh")
    const toast = optionsOf<{ message: string }>(ui.toast.show)
    expect(toast.message).toContain("Saved")
  })

  it("cancel writes nothing", async () => {
    const { ctx, ui, rpc } = makeContext({ rpc: { settingsSave: vi.fn() } })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms")
    ui.dialog.prompt.mockResolvedValueOnce(undefined)

    expect(await settingsEditFlow(ctx, [view({})])).toBeUndefined()
    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("risky save shows the security consequence and writes only after confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({ rpc: { settingsSave: vi.fn() } })
    ui.dialog.select.mockResolvedValueOnce("acp_auto_approve")
    ui.dialog.prompt.mockResolvedValueOnce("true")
    ui.dialog.confirm.mockResolvedValueOnce(false)

    expect(
      await settingsEditFlow(ctx, [
        view({ key: "acp_auto_approve", effective: false, defaultValue: false, provenance: "user", channel: "managed-settings", risk: "risky", reason: "Automatic tool approval removes per-turn consent", description: "Auto approve" }),
      ]),
    ).toBeUndefined()

    const confirmCall = optionsOf<{ message: string }>(ui.dialog.confirm)
    expect(confirmCall.message).toContain("automatically approves every tool call")
    expect(confirmCall.message).toContain("per-turn consent")
    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("risky save writes after confirmation and marks restart pending for spawn-time keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }) },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_auto_approve")
    ui.dialog.prompt.mockResolvedValueOnce("true")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    expect(
      await settingsEditFlow(ctx, [
        view({ key: "acp_auto_approve", effective: false, defaultValue: false, provenance: "user", channel: "managed-settings", risk: "risky", reason: "Automatic tool approval removes per-turn consent", description: "Auto approve" }),
      ]),
    ).toBe("refresh")

    expect(rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_auto_approve: true }, confirmRisky: true })
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Restart pending")
    expect(alert).toBeDefined()
    expect((alert as { title: string; message: string }).title).toBe("Restart pending")
    expect((alert as { message: string }).message).toContain("spawn")
  })

  it("alerts when no settings are editable", async () => {
    const { ctx, ui } = makeContext({})
    expect(await settingsEditFlow(ctx, [view({ editable: false })])).toBeUndefined()
    const alert = optionsOf<{ message: string }>(ui.dialog.alert)
    expect(alert.message).toContain("No settings are editable")
    expect(ui.dialog.select).not.toHaveBeenCalled()
  })

  it("alerts instead of throwing when the save RPC fails", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { settingsSave: vi.fn().mockRejectedValueOnce(new Error("save down")) },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms")
    ui.dialog.prompt.mockResolvedValueOnce("120000")

    expect(await settingsEditFlow(ctx, [view({})])).toBeUndefined()
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Save failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("save down")
  })
})

describe("refreshQuotaFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("forces a fresh fetch past the cache", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        quotaGet: vi.fn().mockResolvedValue(
          quotaResult({ buckets: [{ label: "Weekly Limit Remaining", group: "Gemini Models", window: "weekly", remainingPercent: 95 }] }),
        ),
      },
      now: () => now,
    })

    const result = await refreshQuotaFlow(ctx, "default")

    expect(rpc.quotaGet).toHaveBeenCalledWith({ profileID: "default", force: true })
    expect(result.ok).toBe(true)
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("fresh quota") ?? false)
    expect(toast).toBe(true)
  })

  it("quota advisory switch requires confirmation and never selects automatically", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        quotaGet: vi.fn().mockResolvedValueOnce(quotaResult({ ok: false, buckets: [], error: "not signed in" })),
        profileSelect: vi.fn(),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    const result = await refreshQuotaFlow(ctx, "default")

    expect(result.ok).toBe(false)
    expect(rpc.profileSelect).not.toHaveBeenCalled()
    const confirmMessage = optionsOf<{ message: string }>(ui.dialog.confirm).message
    expect(confirmMessage).toContain("automatically")
  })

  it("alerts and returns an error view when the RPC throws", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { quotaGet: vi.fn().mockRejectedValueOnce(new Error("quota down")) },
      now: () => now,
    })

    const result = await refreshQuotaFlow(ctx, "default")

    expect(result.ok).toBe(false)
    expect(result.error).toContain("quota down")
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Quota failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("quota down")
  })
})

describe("migrateFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("migrates after confirmation and reports backup, removed keys, and preserved unknown keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        migrate: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: {
            path: "/tmp/cfg/antigravity.json",
            backup: { path: "/tmp/legacy-backups/antigravity.json.bak", sha256: "abc123", size: 456 },
            removedKeys: ["google_search", "auto_update"],
            preservedUnknownKeys: ["my_custom_key"],
          },
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    const outcome = await migrateFlow(ctx)

    expect(rpc.migrate).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({
      kind: "done",
      path: "/tmp/cfg/antigravity.json",
      backup: { path: "/tmp/legacy-backups/antigravity.json.bak" },
      removedKeys: ["google_search", "auto_update"],
      preservedUnknownKeys: ["my_custom_key"],
    })
  })

  it("cancel writes nothing", async () => {
    const { ctx, ui, rpc } = makeContext({ rpc: { migrate: vi.fn() } })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    expect(await migrateFlow(ctx)).toEqual({ kind: "cancelled" })
    expect(rpc.migrate).not.toHaveBeenCalled()
  })

  it("surfaces failed migrations without throwing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { migrate: vi.fn().mockResolvedValueOnce({ ok: false, code: "backup-failed", message: "could not write the backup" }) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    const outcome = await migrateFlow(ctx)

    expect(outcome).toEqual({ kind: "failed", message: "backup-failed: could not write the backup" })
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Migration failed")
    expect(alert).toBeDefined()
  })

  it("alerts instead of throwing when the migrate RPC fails", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { migrate: vi.fn().mockRejectedValueOnce(new Error("migrate down")) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    const outcome = await migrateFlow(ctx)

    expect(outcome).toEqual({ kind: "failed", message: "Error: migrate down" })
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Migrate failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("migrate down")
  })
})

describe("loginFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("shows progress, renders the extracted URL, accepts the pasted code, and polls status", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLogin: vi.fn()
          .mockResolvedValueOnce({
            ok: false,
            message: "sign-in required",
            url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
            manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
          })
          .mockResolvedValueOnce({ ok: true, signedIn: true, message: "signed in to profile work" }),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("the-pasted-code")

    await loginFlow(ctx, "work")

    expect(ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("sign-in") ?? false)).toBe(true)
    const urlAlert = optionsOf<{ message: string }>(ui.dialog.alert)
    expect(urlAlert.message).toContain("https://accounts.google.com/o/oauth2/auth?challenge=abc")
    expect(ui.dialog.prompt).toHaveBeenCalled()
    expect(rpc.profileLogin).toHaveBeenNthCalledWith(2, { profileID: "work", code: "the-pasted-code" })
    const signedIn = ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("Signed in") ?? false)
    expect(signedIn).toBe(true)
  })

  it("failure renders the manual command fallback and rechecks status without printing raw identity", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLogin: vi.fn()
          .mockResolvedValueOnce({
            ok: false,
            message: "sign-in required",
            url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
            manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
          })
          .mockResolvedValueOnce({ ok: false, message: "code rejected", manualCommand: 'HOME="/tmp/work-home" agy login --no-browser' }),
        profileLoginStatus: vi.fn().mockResolvedValueOnce({ signedIn: false, message: "not signed in" }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("bad-code")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await loginFlow(ctx, "work")

    const manualAlert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title?.includes("failed") ?? false)
    expect(manualAlert).toBeDefined()
    expect((manualAlert as { message: string }).message).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(rpc.profileLoginStatus).toHaveBeenCalledWith({ profileID: "work" })
    const rendered = JSON.stringify({ alert: ui.dialog.alert.mock.calls, toast: ui.toast.show.mock.calls })
    expect(rendered).not.toContain("raw identity")
    expect(rendered).not.toMatch(/@/)
  })
})
