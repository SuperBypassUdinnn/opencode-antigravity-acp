// Purpose: Unit tests for src/tui/panels.ts covering the six dashboard areas (Accounts v3), Add account staging flow, deletion with default promotion, zero-account empty states, quota cache contract, setting provenance formatting, and manual login instruction quoting.
// Data & Logic Flow: vitest suites import pure exports and panel actions from ./panels with mocked v3 AntigravityDashboardRpc methods and host dialogs/toasts.
// Key Components: DASHBOARD_AREAS, formatAccountShortID, formatQuotaCacheState, formatResetStamp, quotaRows, formatSettingProvenance, buildManualLoginInstructions, dashboardMenuOptions, statusDescription, showAccounts, showAddAccount, showQuickAccountPicker, showReauth, showQuota, showStatus

import { describe, expect, it, vi } from "vitest"

type MockKeyHandler = (key: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  shift?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}) => void

const mockKeyboardHandlers: MockKeyHandler[] = []

vi.mock("@opentui/solid", () => ({
  useKeyboard: (handler: MockKeyHandler) => {
    mockKeyboardHandlers.push(handler)
  },
}))

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import type { RpcClient } from "@opencode/client"
import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { DoctorReport } from "../plugin/doctor"
import type { SettingView } from "../plugin/settings-service"
import {
  buildManualLoginInstructions,
  DASHBOARD_AREAS,
  dashboardMenuOptions,
  type DashboardContext,
  FORK_RELEASES_URL,
  FORK_REPO_URL,
  formatAccountShortID,
  formatDoctorReport,
  formatForkUpgradeGuide,
  formatQuotaCacheState,
  formatQuotaSummary,
  formatResetStamp,
  formatSettingPromptDescription,
  formatSettingProvenance,
  paginateDoctorReport,
  PLUGIN_REPO_URL,
  quotaRows,
  showAccounts,
  showAddAccount,
  showDashboard,
  showDoctor,
  showForkUpgrade,
  showQuickAccountPicker,
  showQuota,
  showReauth,
  showSettings,
  showStatus,
  statusDescription,
} from "./panels"

const now = 1_700_000_000_000
const UUID_A = "550e8400-e29b-41d4-a716-446655440000"
const UUID_B = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"

function view(overrides: Partial<SettingView>): SettingView {
  return {
    key: "acp_idle_ms",
    effective: 600000,
    defaultValue: 600000,
    valueType: "number",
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

describe("DASHBOARD_AREAS", () => {
  it("has five core areas in the contracted order without Migrate on the main menu", () => {
    expect(DASHBOARD_AREAS).toHaveLength(5)
    expect(DASHBOARD_AREAS.map((area) => area.id)).toEqual([
      "status",
      "accounts",
      "quota",
      "settings",
      "doctor",
    ])
    expect(DASHBOARD_AREAS.map((area) => area.label)).toEqual([
      "Status",
      "Accounts",
      "Quota",
      "Settings",
      "Doctor",
    ])
    for (const area of DASHBOARD_AREAS) {
      expect(typeof area.description).toBe("string")
      expect(area.description.length).toBeGreaterThan(0)
    }
  })
})

describe("formatAccountShortID", () => {
  it("shortens lowercase UUIDv4 IDs to 8 chars and preserves legacy slugs", () => {
    expect(formatAccountShortID(UUID_A)).toBe("550e8400")
    expect(formatAccountShortID("free-tier")).toBe("free-tier")
    expect(formatAccountShortID("system")).toBe("system")
  })
})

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

  it("keeps cache labels within the 54-column medium dialog content width", () => {
    expect(formatQuotaCacheState(now, now).label.length).toBeLessThanOrEqual(54)
    expect(formatQuotaCacheState(now - 604_800_000, now).label.length).toBeLessThanOrEqual(54)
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

describe("quotaRows", () => {
  const buckets = [
    { label: "Weekly Limit Remaining", group: "Gemini Models", window: "weekly", remainingPercent: 95, resetsAt: "2026-12-28T06:29:41Z" },
    { label: "Five Hour Limit Remaining", group: "Gemini Models", window: "5h", remainingPercent: 100, resetsAt: "2026-12-24T09:44:44Z" },
    { label: "Weekly Limit Remaining", group: "Claude and GPT models", window: "weekly", remainingPercent: 50, resetsAt: "2026-12-27T01:36:41Z" },
    { label: "Five Hour Limit Remaining", group: "Claude and GPT models", window: "5h", remainingPercent: 100 },
  ]

  it("mirrors the agy usage shape: one header per model group separated by a blank line, 1w and 5h tiers with two decimals and countdown", () => {
    const fixedNow = Date.parse("2026-12-25T16:54:41Z")
    expect(quotaRows(buckets, { timeZone: "UTC", now: fixedNow })).toEqual([
      "Gemini Models",
      "  1w: 95.00% left · resets 28 Dec 06:29 (2d 13h 35m)",
      "  5h: 100.00% left · resets 24 Dec 09:44 (ready)",
      "",
      "Claude and GPT models",
      "  1w: 50.00% left · resets 27 Dec 01:36 (1d 8h 42m)",
      "  5h: 100.00% left · timer not started",
    ])
  })

  it("keeps consecutive rows under the same group header without leading or trailing blank lines", () => {
    const rows = quotaRows([buckets[0]!, buckets[1]!], { timeZone: "UTC" })
    expect(rows.filter((row) => !row.startsWith(" "))).toEqual(["Gemini Models"])
    expect(rows[0]).not.toBe("")
    expect(rows[rows.length - 1]).not.toBe("")
  })

  it("falls back to the bucket label as tier and marks unknown percents", () => {
    expect(quotaRows([{ label: "6-hour", remainingPercent: undefined, resetsAt: undefined }])).toEqual([
      "  6-hour: unknown remaining · reset time unknown",
    ])
  })

  it("reports timer not started for full buckets with empty or missing reset time and unknown for partial ones", () => {
    expect(
      quotaRows([
        { label: "5h", window: "5h", remainingPercent: 100, resetsAt: "" },
        { label: "5h", window: "5h", remainingPercent: 80, resetsAt: "" },
        { label: "5h", window: "5h", remainingPercent: 80 },
      ]),
    ).toEqual([
      "  5h: 100.00% left · timer not started",
      "  5h: 80.00% left · reset time unknown",
      "  5h: 80.00% left · reset time unknown",
    ])
  })

  it("handles empty and unloaded states", () => {
    expect(quotaRows([])).toEqual(["No quota buckets reported by agy usage."])
    expect(quotaRows(undefined)).toEqual(["Quota has not been loaded yet."])
  })

  it("keeps every quota row within the 54-column medium dialog content width", () => {
    const fixedNow = Date.parse("2026-09-20T16:54:41Z")
    const rows = quotaRows(
      [
        { label: "Weekly", group: "Gemini Models", window: "weekly", remainingPercent: 100, resetsAt: "2026-09-28T06:29:41Z" },
        { label: "Weekly", group: "Claude and GPT models", window: "weekly", remainingPercent: 50, resetsAt: "2026-09-27T01:36:41Z" },
      ],
      { timeZone: "UTC", now: fixedNow },
    )
    expect(Math.max(...rows.map((row) => row.length))).toBeLessThanOrEqual(54)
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
    const result = buildManualLoginInstructions("system", "/tmp/home")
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

describe("dashboardMenuOptions", () => {
  it("orders the five core dashboard areas on fork hosts without Migrate or Upgrade to Fork", () => {
    const options = dashboardMenuOptions({
      available: true,
      hostKind: "fork",
      accountCount: 2,
      activeAccount: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false, accountEmail: "work@example.com" },
      defaultAccount: { id: "system", home: "/real/home", builtin: false, ownership: "plugin", currentDefault: true },
      login: { signedIn: true, message: "signed in", accountEmail: "work@example.com" },
    })
    expect(options.map((option) => option.value)).toEqual([
      "status",
      "accounts",
      "quota",
      "settings",
      "doctor",
    ])
    expect(options.map((option) => option.title)).toEqual([
      "Status",
      "Accounts",
      "Quota",
      "Settings",
      "Doctor",
    ])
    expect(options[0]?.description).toBe("session: work@example.com\ndefault: system")
    expect(options[0]?.description).not.toContain("(plugin)")
    expect(options[0]?.description).not.toContain("/tmp/work-home")
    expect(options[0]?.description).not.toContain("/real/home")
    expect(options[0]?.description).not.toContain("login")
    for (const area of DASHBOARD_AREAS) {
      if (area.id === "status") continue
      const option = options.find((entry) => entry.value === area.id)
      expect(option?.description).toBe(area.description)
    }
  })

  it("appends Upgrade to Fork only when hostKind is upstream", () => {
    const upstreamOptions = dashboardMenuOptions({
      available: true,
      hostKind: "upstream",
      accountCount: 1,
    })
    expect(upstreamOptions.map((option) => option.value)).toEqual([
      "status",
      "accounts",
      "quota",
      "settings",
      "doctor",
      "fork-upgrade",
    ])
    expect(upstreamOptions.at(-1)?.title).toBe("Upgrade to Fork")
  })

  it("renders state unavailable in the Status option when status is unavailable", () => {
    const options = dashboardMenuOptions({ available: false })
    expect(options.find((option) => option.value === "status")?.description).toBe("state unavailable")
    expect(options).toHaveLength(5)
  })
})

describe("statusDescription", () => {
  it("returns state unavailable when available is false", () => {
    expect(statusDescription({ available: false })).toBe("state unavailable")
  })

  it("returns empty-state instructions when accountCount is 0", () => {
    const result = statusDescription({
      available: true,
      accountCount: 0,
    })
    expect(result).toContain("Add account...")
    expect(result.toLowerCase()).toContain("no account")
  })

  it("reports session account, global default, and bench when present", () => {
    const result = statusDescription({
      available: true,
      accountCount: 2,
      activeAccount: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultAccount: { id: "system", home: "/real/home", builtin: false, ownership: "plugin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
      bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
    })
    expect(result).toContain("session: work")
    expect(result).toContain("default: system")
    expect(result).not.toContain("(plugin)")
    expect(result).not.toContain("/tmp/work-home")
    expect(result).not.toContain("/real/home")
    expect(result).not.toContain("login")
    expect(result).toContain("bench: verification_required: waiting for identity verification")
  })

  it("falls back to the default account as the session when no session account is bound", () => {
    const result = statusDescription({
      available: true,
      accountCount: 1,
      defaultAccount: { id: UUID_A, home: "/tmp/a-home", builtin: false, ownership: "plugin", currentDefault: true },
      login: { signedIn: false, message: "not signed in" },
    })
    expect(result).toBe("session: 550e8400\ndefault: 550e8400")
    expect(result).not.toContain("(plugin)")
    expect(result).not.toContain("/tmp/a-home")
    expect(result).not.toContain("login")
    expect(result).not.toContain("bench")
  })
})

describe("formatDoctorReport", () => {
  it("formats diagnostics, staleness timestamp, appeal URLs, and copy-only footer without raw home paths", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true, version: "1.6.0" },
        acp: { available: true, capabilities: ["tools", "forms"] },
        activeProfile: { id: "work", home: "/tmp/work-home", ownership: "plugin", accountEmail: "alice@example.com" },
        benches: [{ profileID: "work", record: { kind: "license_required", message: "license rejected", appealUrl: "https://example.com/appeal", recordedAt: new Date(now).toISOString() } }],
        config: {
          usable: true,
          diagnostics: [{ code: "legacy-key", key: "google_search", source: "user", path: "/tmp/cfg/antigravity.json", message: "obsolete native key", severity: "warning" }],
          ignoredKeys: [{ key: "foo", source: "project", path: "/tmp/proj/antigravity.json", reason: "user-only" }],
          provenance: {},
        },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: ["/tmp/cfg/antigravity-logs"],
        compaction: {
          configured: "85%",
          bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 },
          diagnostic: "override clamped",
        },
        toolParts: { mode: "narration", provider: "narration", displaySetting: "auto", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [], executionMode: "unavailable" },
        mcp: {
          transport: "native",
          bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [{ scope: "runtime", message: "spawn warning", appealUrl: "https://example.com/incident" }],
      },
      now,
    )
    expect(output).toContain("Antigravity doctor")
    expect(output).toContain(new Date(now).toISOString())
    expect(output).toContain("static until refreshed")
    expect(output).toContain("agy: /usr/bin/agy")
    expect(output).toContain("reachable")
    expect(output).toContain("ACP: available (tools, forms)")
    expect(output).toContain("Active account: alice@example.com (plugin)")
    expect(output).not.toContain("/tmp/work-home")
    expect(output).toContain("Bench on work: license_required")
    expect(output).toContain("https://example.com/appeal")
    expect(output).toContain("Config diagnostic: legacy-key")
    expect(output).toContain("(key: google_search)")
    expect(output).toContain("Ignored key: foo (project)")
    expect(output).toContain("Compaction: override clamped")
    expect(output).toContain("Legacy artifact: /tmp/cfg/antigravity-logs")
    expect(output).toContain("Incident (runtime): spawn warning")
    expect(output).toContain("https://example.com/incident")
    expect(output).toContain("copy-only")
    expect(output).toContain("Tool parts: narration (narration)")
    expect(output).toContain("Tool expose: unavailable")
    expect(output).toContain("MCP transport: native")
  })

  it("reports native tool parts via aisdk-v3 and round-trip expose on stock 2.7.0+ hosts", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "native", provider: "aisdk-v3", displaySetting: "auto", narration: "summary" },
        expose: { enabled: true, allowlist: [], bridgeInjected: false, capabilities: [], executionMode: "round-trip" },
        mcp: {
          transport: "native",
          bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("Tool parts: native (aisdk-v3)")
    expect(output).toContain("Tool expose: round-trip")
  })

  it("falls back to the short account ID when no active account email is attached", () => {
    const output = formatDoctorReport({
      agy: { path: "agy", reachable: true },
      acp: { available: true, capabilities: [] },
      activeProfile: { id: "work", home: "/tmp/work-home", ownership: "plugin" },
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: {
        integration: false,
        mode: "partial",
        active: false,
        vaultDetected: false,
        vaultReadable: false,
        hooks: [],
        diagnostics: [],
        strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" },
      },
      migrationBackups: [],
      legacyArtifacts: [],
      compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      mcp: {
        transport: "native",
        bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
        ignoredHomeMirrorEntries: [],
        customRootWarnings: [],
        mirrorDiagnostics: [],
        reloadFailures: [],
      },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    })
    expect(output).toContain("Active account: work (plugin)")
  })

  it("states staleness even when no timestamp is provided", () => {
    const output = formatDoctorReport({
      agy: { path: "agy", reachable: false, error: "agy binary not found" },
      acp: { available: false, capabilities: [], error: "no ACP capability detected" },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: {
        integration: false,
        mode: "partial",
        active: false,
        vaultDetected: false,
        vaultReadable: false,
        hooks: [],
        diagnostics: [],
        strict: {
          denyRulesArmed: false,
          mediaListSource: "off",
          mediaExtensionCount: 0,
          inboundScan: "off",
        },
      },
      migrationBackups: [],
      legacyArtifacts: [],
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      mcp: {
        transport: "native",
        bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
        ignoredHomeMirrorEntries: [],
        customRootWarnings: [],
        mirrorDiagnostics: [],
        reloadFailures: [],
      },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    })
    expect(output).toContain("Antigravity doctor")
    expect(output).toContain("static until refreshed")
    expect(output).toContain("not reachable")
    expect(output).toContain("copy-only")
  })

  it("reports native MCP transport without bridge lines", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          transport: "native",
          bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("MCP transport: native")
    expect(output).not.toContain("active surfaces")
    expect(output).not.toContain("Ignored home mirror entries")
    expect(output).not.toContain("Custom root warning")
    expect(output).not.toContain("Mirror diagnostic")
  })

  it("reports bridge with full MCP surfaces", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          transport: "bridge",
          bridge: { active: true, surfaces: ["tools", "resources", "prompts"], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("MCP transport: bridge")
    expect(output).toContain("active surfaces: tools, resources, prompts")
    expect(output).not.toContain("degraded")
  })

  it("reports degraded bridge with missing host API names", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          transport: "bridge",
          bridge: {
            active: true,
            surfaces: ["tools"],
            degraded: true,
            missingHostApis: ["resources", "readResource", "prompts", "prompt"],
          },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("MCP transport: bridge")
    expect(output).toContain("Bridge: degraded (tools-only; missing: resources, readResource, prompts, prompt)")
  })

  it("reports fail-closed bridge with the reason", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          transport: "bridge",
          bridge: {
            active: false,
            surfaces: [],
            degraded: false,
            missingHostApis: [],
            failClosedReason: "missing_session_tool",
          },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("MCP transport: bridge")
    expect(output).toContain("Bridge: inactive (fail-closed: missing_session_tool)")
  })

  it("reports ignored mirror entries, custom root warnings, and mirror diagnostics", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "opencode-managed", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          transport: "bridge",
          bridge: { active: true, surfaces: ["tools"], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: ["config/mcp_config.json"],
          customRootWarnings: [
            "acp_mcp_transport is bridge but the effective config uses a user-owned or legacy Gemini root",
          ],
          mirrorDiagnostics: ['acp_home_mirror entry "config/mcp_config.json" is ignored while bridge transport is active'],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("Ignored home mirror entries: config/mcp_config.json")
    expect(output).toContain("Custom root warning:")
    expect(output).toContain("Mirror diagnostic:")
    expect(output).not.toContain("Reload failure")
  })
})

describe("paginateDoctorReport", () => {
  it("returns single-page reports unchanged with no page indicator", () => {
    const content = [
      "Antigravity doctor",
      "Snapshot is static until refreshed.",
      "",
      "agy: agy - reachable",
      "ACP: available",
    ].join("\n")
    const slice = paginateDoctorReport(content, 0, 14)
    expect(slice.text).toBe(content)
    expect(slice.page).toBe(0)
    expect(slice.pageCount).toBe(1)
    expect(slice.indicator).toBeUndefined()
  })

  it("splits long reports into pages while preserving title and staleness header on every page", () => {
    const content = [
      "Antigravity doctor",
      `Snapshot collected at ${new Date(now).toISOString()}; static until refreshed.`,
      "",
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
    ].join("\n")

    const page1 = paginateDoctorReport(content, 0, 2)
    expect(page1.page).toBe(0)
    expect(page1.pageCount).toBe(3)
    expect(page1.indicator).toBe("Page 1 of 3 (lines 1-2 of 5)")
    expect(page1.text).toContain("Antigravity doctor")
    expect(page1.text).toContain("static until refreshed.")
    expect(page1.text).toContain("line 1\nline 2")
    expect(page1.text).not.toContain("line 5")

    const page3 = paginateDoctorReport(content, 99, 2)
    expect(page3.page).toBe(2)
    expect(page3.indicator).toBe("Page 3 of 3 (lines 5-5 of 5)")
    expect(page3.text).toContain("line 5")
    expect(page3.text).not.toContain("line 1")
  })
})

type DialogAction =
  | { kind: "close" }
  | { kind: "cancel" }
  | { kind: "confirm" }
  | { kind: "input"; value: string }
  | { kind: "click"; label: string }
  | { kind: "run"; fn: () => void }
  | { kind: "key"; key: string; ctrl?: boolean; meta?: boolean; option?: boolean; super?: boolean; shift?: boolean }

type DialogStep = DialogAction | { kind: "sequence"; actions: DialogAction[] }

interface MockDialogNode {
  type?: unknown
  props?: Record<string, unknown> & { children?: unknown }
}

function collectDialogNodes(
  value: unknown,
  predicate: (node: MockDialogNode) => boolean,
  out: MockDialogNode[] = [],
): MockDialogNode[] {
  if (typeof value === "function") {
    return collectDialogNodes((value as () => unknown)(), predicate, out)
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDialogNodes(item, predicate, out)
    return out
  }
  if (value !== null && typeof value === "object" && "props" in value) {
    const node = value as MockDialogNode
    if (predicate(node)) out.push(node)
    collectDialogNodes(node.props?.children, predicate, out)
  }
  return out
}

function dialogNodeText(node: MockDialogNode | undefined): string {
  if (node === undefined) return ""
  const children = node.props?.children
  if (typeof children === "string" || typeof children === "number") return String(children)
  if (Array.isArray(children)) {
    return children
      .map((child) =>
        child !== null && typeof child === "object"
          ? dialogNodeText(child as MockDialogNode)
          : String(child ?? ""),
      )
      .join("")
  }
  return ""
}

function pressMockKey(
  name: string,
  modifiers: { ctrl?: boolean; meta?: boolean; option?: boolean; super?: boolean; shift?: boolean } = {},
): void {
  const handler = mockKeyboardHandlers.at(-1)
  if (handler === undefined) throw new Error(`no keyboard handler registered for key ${name}`)
  handler({
    name,
    ctrl: modifiers.ctrl,
    meta: modifiers.meta,
    option: modifiers.option,
    super: modifiers.super,
    shift: modifiers.shift,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  })
}

function clickDialogLabel(root: unknown, label: string): void {
  const boxes = collectDialogNodes(root, (node) => node.type === "box" && typeof node.props?.onMouseUp === "function")
  const box = boxes.find((candidate) =>
    collectDialogNodes(candidate, (node) => node.type === "text").some((node) => dialogNodeText(node) === label),
  )
  if (box === undefined) throw new Error(`dialog action not found: ${label}`)
  ;(box.props?.onMouseUp as () => void)()
}

function submitDialogInput(root: unknown, value: string): void {
  const input = collectDialogNodes(root, (node) => node.type === "input")[0]
  if (input === undefined) throw new Error("dialog input not found")
  const onInput = input.props?.onInput as ((next: string) => void) | undefined
  if (typeof onInput === "function") onInput(value)
  const onSubmit = input.props?.onSubmit as ((next: string) => void) | undefined
  if (typeof onSubmit !== "function") throw new Error("dialog input has no onSubmit")
  onSubmit(value)
}

function makePanelHarness(overrides: {
  rpc?: Partial<Record<keyof RpcClient<typeof AntigravityDashboardRpc>, ReturnType<typeof vi.fn>>>
  currentSessionID?: string
  pendingAccountID?: string
  now?: () => number
  onQuotaUpdated?: DashboardContext["onQuotaUpdated"]
} = {}) {
  const rpc = {
    status: vi.fn(),
    accounts: vi.fn(),
    accountAddStart: vi.fn(),
    accountAddComplete: vi.fn(),
    accountAddCancel: vi.fn(),
    accountReauthStart: vi.fn(),
    accountReauthComplete: vi.fn(),
    accountLoginStatus: vi.fn(),
    accountSelect: vi.fn(),
    accountSetDefault: vi.fn(),
    accountDelete: vi.fn(),
    accountRetryAfterReview: vi.fn(),
    accountModels: vi.fn(),
    quotaGet: vi.fn(),
    settingsList: vi.fn(),
    settingsSave: vi.fn(),
    migrate: vi.fn(),
    doctor: vi.fn(),
    ...overrides.rpc,
  }
  const dialogSteps: DialogStep[] = []
  const dialogSnapshots: string[] = []
  const ui = {
    dialog: {
      show: vi.fn((render: () => unknown, onClose?: () => void) => {
        queueMicrotask(() => {
          mockKeyboardHandlers.length = 0
          const node = render()
          dialogSnapshots.push(
            JSON.stringify(node, (key, value: unknown) =>
              key === "children" && typeof value === "function" ? (value as () => unknown)() : value,
            ),
          )
          const step = dialogSteps.shift() ?? { kind: "close" }
          const actions = step.kind === "sequence" ? step.actions : [step]
          for (const action of actions) {
            if (action.kind === "close" || action.kind === "cancel") {
              onClose?.()
              return
            }
            if (action.kind === "confirm") {
              pressMockKey("y")
              continue
            }
            if (action.kind === "key") {
              pressMockKey(action.key, action)
              continue
            }
            if (action.kind === "run") {
              action.fn()
              continue
            }
            if (action.kind === "input") {
              submitDialogInput(node, action.value)
              continue
            }
            clickDialogLabel(node, action.label)
          }
        })
      }),
      set: vi.fn(),
      clear: vi.fn(),
      select: vi.fn(),
      alert: vi.fn(),
      confirm: vi.fn(),
      prompt: vi.fn(),
    },
    toast: { show: vi.fn() },
  }
  let pending = overrides.pendingAccountID
  const pendingProfile = {
    get: vi.fn(() => pending),
    set: vi.fn((id: string | undefined) => { pending = id }),
  }
  const onStateChanged = vi.fn()
  const openUrl = vi.fn((_url: string) => true)
  const copyText = vi.fn((_text: string) => true)
  const ctx: DashboardContext = {
    rpc: rpc as unknown as RpcClient<typeof AntigravityDashboardRpc>,
    ui: ui as unknown as DashboardContext["ui"],
    location: { directory: "/tmp/panels-test" },
    currentSessionID: overrides.currentSessionID,
    now: overrides.now,
    pendingProfile,
    onStateChanged,
    onQuotaUpdated: overrides.onQuotaUpdated,
    openUrl,
    copyText,
  }
  return { ctx, rpc, ui, pendingProfile, onStateChanged, dialogSteps, dialogSnapshots, openUrl, copyText }
}

function makeAccount(
  id: string,
  overrides: {
    home?: string
    builtin?: boolean
    ownership?: "builtin" | "plugin" | "user"
    currentDefault?: boolean
    bench?: { kind: "tos_disabled" | "verification_required" | "license_required"; message: string; appealUrl?: string }
    accountEmail?: string
  } = {},
) {
  return {
    id,
    home: overrides.home ?? `/tmp/${id}-home`,
    builtin: overrides.builtin ?? false,
    ownership: overrides.ownership ?? "plugin",
    currentDefault: overrides.currentDefault ?? false,
    ...(overrides.bench !== undefined ? { bench: overrides.bench } : {}),
    ...(overrides.accountEmail !== undefined ? { accountEmail: overrides.accountEmail } : {}),
  }
}

describe("showAddAccount (staging login flow)", () => {
  it("calls accountAddStart -> renders combined login card -> calls accountAddComplete and shows added toast", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots, openUrl } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-1",
          url: "https://accounts.google.com/o/oauth2/auth?add=1",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "added",
          accountEmail: "alice@example.com",
          message: "added",
        }),
      },
    })
    dialogSteps.push({ kind: "input", value: "auth-code-1" })

    await showAddAccount(ctx)

    expect(rpc.accountAddStart).toHaveBeenCalledWith({})
    expect(openUrl).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?add=1")
    expect(dialogSnapshots[0]).toContain("https://accounts.google.com/o/oauth2/auth?add=1")
    expect(dialogSnapshots[0]).toContain("copy url")
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "large", centered: true })
    expect(rpc.accountAddComplete).toHaveBeenCalledWith({ pendingID: "stage-1", code: "auth-code-1" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Account added",
      message: expect.stringContaining("alice@example.com"),
      variant: "success",
    }))
  })

  it("supports alt+c and ctrl+shift+c URL copy shortcuts on the login card", async () => {
    const { ctx, rpc, dialogSteps, copyText } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-copy",
          url: "https://accounts.google.com/o/oauth2/auth?copy=1",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "added",
          accountEmail: "alice@example.com",
        }),
      },
    })
    dialogSteps.push({
      kind: "sequence",
      actions: [
        { kind: "key", key: "c", meta: true },
        { kind: "key", key: "c", ctrl: true, shift: true },
        { kind: "input", value: "auth-code-copy" },
      ],
    })

    await showAddAccount(ctx)

    expect(copyText).toHaveBeenNthCalledWith(1, "https://accounts.google.com/o/oauth2/auth?copy=1")
    expect(copyText).toHaveBeenNthCalledWith(2, "https://accounts.google.com/o/oauth2/auth?copy=1")
    expect(rpc.accountAddComplete).toHaveBeenCalledWith({ pendingID: "stage-copy", code: "auth-code-copy" })
  })

  it("distinguishes duplicate account refresh toast from newly added account", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-2",
          url: "https://accounts.google.com/o/oauth2/auth?add=2",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "refreshed",
          accountEmail: "alice@example.com",
          message: "refreshed",
        }),
      },
    })
    dialogSteps.push({ kind: "input", value: "auth-code-2" })

    await showAddAccount(ctx)

    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Account refreshed",
      message: expect.stringContaining("alice@example.com"),
      variant: "success",
    }))
  })

  it("falls back to short UUID label when email is missing on add completion", async () => {
    const { ctx, rpc, ui, dialogSteps } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-3",
          url: "https://accounts.google.com/o/oauth2/auth?add=3",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "added",
          message: "added",
        }),
      },
    })
    dialogSteps.push({ kind: "input", value: "auth-code-3" })

    await showAddAccount(ctx)

    expect(rpc.accountAddComplete).toHaveBeenCalledWith({ pendingID: "stage-3", code: "auth-code-3" })
    const lastToast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string }
    expect(lastToast.message).toContain("550e8400")
    expect(lastToast.message).not.toContain(UUID_A)
  })

  it("surfaces failure alert without calling accountAddComplete when start fails or returns no URL", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSnapshots } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: false,
          message: "failed to capture sign-in URL",
        }),
      },
    })

    await showAddAccount(ctx)

    expect(rpc.accountAddComplete).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(dialogSnapshots[0]).toContain("Add account failed")
    expect(dialogSnapshots[0]).toContain("failed to capture sign-in URL")
  })

  it("calls accountAddCancel when the login card is cancelled", async () => {
    const { ctx, rpc, dialogSteps, openUrl } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            pendingID: "stage-cancel-1",
            url: "https://accounts.google.com/o/oauth2/auth?c=1",
            message: "open url",
          })
          .mockResolvedValueOnce({
            ok: true,
            pendingID: "stage-cancel-2",
            url: "https://accounts.google.com/o/oauth2/auth?c=2",
            message: "open url",
          }),
        accountAddCancel: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    dialogSteps.push(
      { kind: "key", key: "escape" },
      { kind: "key", key: "escape" },
    )

    expect(await showAddAccount(ctx)).toBeUndefined()
    expect(await showAddAccount(ctx)).toBeUndefined()
    expect(openUrl).toHaveBeenCalledTimes(2)
    expect(rpc.accountAddCancel).toHaveBeenNthCalledWith(1, { pendingID: "stage-cancel-1" })
    expect(rpc.accountAddCancel).toHaveBeenNthCalledWith(2, { pendingID: "stage-cancel-2" })
    expect(rpc.accountAddComplete).not.toHaveBeenCalled()
  })

  it("renders a verification card with the server URL and supports copy on complete failure", async () => {
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots, openUrl, copyText } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-verify",
          url: "https://accounts.google.com/o/oauth2/auth?verify=1",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: false,
          errorKind: "tos_disabled",
          message: "appeal required",
          verificationUrl: "https://example.com/appeal",
        }),
      },
    })
    dialogSteps.push(
      { kind: "input", value: "auth-code-verify" },
      { kind: "key", key: "c", meta: true },
      { kind: "close" },
    )

    await showAddAccount(ctx)

    expect(openUrl).toHaveBeenNthCalledWith(1, "https://accounts.google.com/o/oauth2/auth?verify=1")
    expect(openUrl).toHaveBeenNthCalledWith(2, "https://example.com/appeal")
    expect(dialogSnapshots[1]).toContain("Account appeal required")
    expect(dialogSnapshots[1]).toContain("https://example.com/appeal")
    expect(copyText).toHaveBeenCalledWith("https://example.com/appeal")
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Copied URL",
      variant: "info",
    }))
    expect(rpc.accountAddComplete).toHaveBeenCalledTimes(1)
  })
})

describe("showReauth (single-stage + overwrite)", () => {
  it("runs single-stage re-auth through the combined login card and notifies state change on success", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots, openUrl } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "ready",
          url: "https://accounts.google.com/o/oauth2/auth?x=1",
        }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "signed in",
          accountEmail: "new@example.com",
        }),
      },
    })
    dialogSteps.push({ kind: "input", value: "auth-code" })

    await showReauth(ctx, "work")

    expect(rpc.accountReauthStart).toHaveBeenCalledWith({ accountID: "work" })
    expect(openUrl).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?x=1")
    expect(dialogSnapshots[0]).toContain("Re-auth account work")
    expect(rpc.accountReauthComplete).toHaveBeenCalledWith({ accountID: "work", code: "auth-code" })
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
  })

  it("asks confirmation before overwriting an already-signed-in account and retries with force: true", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            message: "already signed in",
            alreadySignedIn: true,
            accountEmail: "old@example.com",
          })
          .mockResolvedValueOnce({
            ok: true,
            message: "ready",
            url: "https://accounts.google.com/o/oauth2/auth?overwrite=1",
          }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "signed in",
          replacementEmail: "replacement@example.com",
          accountEmail: "replacement@example.com",
        }),
      },
    })
    dialogSteps.push({ kind: "confirm" }, { kind: "input", value: "overwrite-code" })

    await showReauth(ctx, "work")

    expect(dialogSnapshots[0]).toContain("Overwrite credentials for work?")
    expect(dialogSnapshots[0]).toContain("already signed in as old@example.com")
    expect(rpc.accountReauthStart).toHaveBeenNthCalledWith(1, { accountID: "work" })
    expect(rpc.accountReauthStart).toHaveBeenNthCalledWith(2, { accountID: "work", force: true })
    expect(rpc.accountReauthComplete).toHaveBeenCalledWith({ accountID: "work", code: "overwrite-code" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    const lastToast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string; variant?: string }
    expect(lastToast.variant).toBe("success")
    expect(lastToast.message).toContain("replacement@example.com")
  })

  it("omits duplicate accountEmail in the overwrite confirmation and renders verification card on failure", async () => {
    const { ctx, rpc, dialogSteps, dialogSnapshots, openUrl } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            message: "already signed in",
            alreadySignedIn: true,
            accountEmail: "work@example.com",
          })
          .mockResolvedValueOnce({
            ok: true,
            message: "ready",
            url: "https://accounts.google.com/o/oauth2/auth?license=1",
          }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({
          ok: false,
          errorKind: "license_required",
          message: "license required",
          verificationUrl: "https://example.com/license",
        }),
      },
    })
    dialogSteps.push(
      { kind: "confirm" },
      { kind: "input", value: "license-code" },
      { kind: "close" },
    )

    await showReauth(ctx, "work@example.com", "work@example.com")

    expect(dialogSnapshots[0]).not.toContain("as work@example.com")
    expect(dialogSnapshots[2]).toContain("Account license required")
    expect(dialogSnapshots[2]).toContain("https://example.com/license")
    expect(openUrl).toHaveBeenLastCalledWith("https://example.com/license")
  })
})

describe("showAccounts (Accounts UI, no Create/Rename, zero-account empty state, default promotion)", () => {
  it("lists Accounts without an Add account... row (ctrl+g only), hides Create profile and Rename, and steps back on ESC", async () => {
    const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true, accountEmail: "def@example.com" }),
            makeAccount("work", {
              accountEmail: "work@example.com",
              bench: { kind: "verification_required", message: "verify identity", appealUrl: "https://example.com/appeal" },
            }),
          ],
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "work@example.com [benched]" },
      { kind: "close" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accounts).toHaveBeenCalledTimes(2)
    expect(dialogSnapshots[0]).toContain("Accounts")
    expect(dialogSnapshots[0]).not.toContain("Add account...")
    expect(dialogSnapshots[0]).not.toContain("Create profile")
    expect(dialogSnapshots[0]).toContain("def@example.com - default")
    expect(dialogSnapshots[0]).toContain("verified")
    expect(dialogSnapshots[0]).toContain("work@example.com [benched]")
    expect(dialogSnapshots[0]).toContain("needs verification")
    expect(dialogSnapshots[0]).not.toContain("/tmp/work-home")
    expect(dialogSnapshots[0]).toContain('"justifyContent":"flex-end"')
    expect(dialogSnapshots[0]).toContain("Add account")
    expect(dialogSnapshots[0]).toContain("ctrl+g")

    expect(dialogSnapshots[1]).toContain("Account work@example.com")
    for (const label of ["Use for this session", "Set default", "Re-auth", "Verify", "Retry after review", "Delete", "Back"]) {
      expect(dialogSnapshots[1]).toContain(label)
    }
    expect(dialogSnapshots[1]).not.toContain("Rename")
  })

  it("omits UUID from account detail, hides Verify for non-verification benches, and runs Verify flow for verification_required", async () => {
    const { ctx, rpc, dialogSteps, dialogSnapshots, openUrl } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount(UUID_A, { currentDefault: true, accountEmail: "ok@example.com" }),
            makeAccount(UUID_B, {
              accountEmail: "tos@example.com",
              bench: { kind: "tos_disabled", message: "disabled" },
            }),
            makeAccount("verify-me", {
              accountEmail: "check@example.com",
              bench: {
                kind: "verification_required",
                message: "Please verify your account.",
                appealUrl: "https://example.com/verify",
              },
            }),
          ],
        }),
        accountRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "tos@example.com [benched]" },
      { kind: "close" },
      { kind: "click", label: "check@example.com [benched]" },
      { kind: "click", label: "Verify" },
      { kind: "close" },
      { kind: "confirm" },
      { kind: "close" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(dialogSnapshots[0]).toContain("ok@example.com - default")
    expect(dialogSnapshots[0]).toContain("verified")
    expect(dialogSnapshots[0]).not.toContain(UUID_A.slice(0, 8))
    expect(dialogSnapshots[0]).toContain("tos disabled")
    expect(dialogSnapshots[1]).not.toContain('"Verify"')

    expect(openUrl).toHaveBeenCalledWith("https://example.com/verify")
    expect(dialogSnapshots.some((snap) => snap.includes("Account verification required"))).toBe(true)
    expect(rpc.accountRetryAfterReview).toHaveBeenCalledWith({ accountID: "verify-me" })
  })

  it("hides Retry after review when account is not benched", async () => {
    const { ctx, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [makeAccount("work", { accountEmail: "work@example.com" })],
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "work@example.com" },
      { kind: "close" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(dialogSnapshots[1]).toContain("Use for this session")
    expect(dialogSnapshots[1]).toContain("Set default")
    expect(dialogSnapshots[1]).toContain("Re-auth")
    expect(dialogSnapshots[1]).toContain("Delete")
    expect(dialogSnapshots[1]).toContain("Back")
    expect(dialogSnapshots[1]).not.toContain("Retry after review")
  })

  it("shows explicit empty state instructing user to press ctrl+g when 0 accounts exist", async () => {
    const { ctx, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValueOnce({ accounts: [] }),
      },
    })
    dialogSteps.push({ kind: "close" })

    await showAccounts(ctx)

    expect(dialogSnapshots[0]).toContain("Accounts")
    expect(dialogSnapshots[0]).not.toContain("Add account...")
    expect(dialogSnapshots[0]).toContain("No Antigravity accounts configured. Press ctrl+g to add an account.")
    expect(dialogSnapshots[0]).toContain("ctrl+g")
  })

  it("shows toast naming newDefaultEmail when deleting the default account", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount(UUID_A, { currentDefault: true, accountEmail: "first@example.com" }),
            makeAccount(UUID_B, { accountEmail: "second@example.com" }),
          ],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: ["sess-1"],
          homeStatus: "removed",
          newDefaultAccountID: UUID_B,
          newDefaultEmail: "second@example.com",
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "first@example.com - default" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "confirm" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountDelete).toHaveBeenCalledWith({ accountID: UUID_A, deleteHome: true })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    const toast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string; variant?: string }
    expect(toast.variant).toBe("success")
    expect(toast.message).toContain("second@example.com")
    expect(dialogSnapshots[2]).toContain("Delete account")
    expect(dialogSnapshots[2]).toContain("Remove first@example.com from the configuration?")
    // Raw home path is allowed in the second delete confirmation dialog.
    expect(dialogSnapshots[3]).toContain("Delete account home")
    expect(dialogSnapshots[3]).toContain(`/tmp/${UUID_A}-home`)
  })

  it("falls back to short ID when newDefaultEmail is absent after deleting default", async () => {
    const { ctx, rpc, ui, dialogSteps } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount(UUID_A, { currentDefault: true, ownership: "user" }),
            makeAccount(UUID_B),
          ],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: [],
          homeStatus: "not-owned",
          newDefaultAccountID: UUID_B,
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: `${formatAccountShortID(UUID_A)} - default` },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    const toast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string }
    expect(toast.message).toContain("6ba7b810")
    expect(toast.message).not.toContain(UUID_B)
  })

  it("notifies onStateChanged({ accountCount: 0 }) immediately when deleting the last account", async () => {
    const { ctx, rpc, onStateChanged, dialogSteps } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [makeAccount(UUID_A, { currentDefault: true, ownership: "plugin" })],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: [],
          homeStatus: "retained",
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: `${formatAccountShortID(UUID_A)} - default` },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "cancel" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountDelete).toHaveBeenCalledWith({ accountID: UUID_A, deleteHome: false })
    expect(onStateChanged).toHaveBeenCalledWith({ accountCount: 0 })
  })

  it("queues a pending account on Home without calling accountSelect, then clears it", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged, dialogSteps } = makePanelHarness({
      currentSessionID: undefined,
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work", { accountEmail: "work@example.com" }),
          ],
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "work@example.com" },
      { kind: "click", label: "Use for this session" },
      { kind: "key", key: "y", ctrl: true },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountSelect).not.toHaveBeenCalled()
    expect(pendingProfile.set).toHaveBeenNthCalledWith(1, "work")
    expect(pendingProfile.set).toHaveBeenNthCalledWith(2, undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(2)
    expect(ui.dialog.clear).toHaveBeenCalled()
  })

  it("refuses queuing a benched account on Home with stored message and appeal URL", async () => {
    const { ctx, rpc, pendingProfile, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: undefined,
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work", {
              bench: { kind: "tos_disabled", message: "account suspended", appealUrl: "https://example.com/tos-appeal" },
            }),
          ],
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "work [benched]" },
      { kind: "click", label: "Use for this session" },
      { kind: "close" },
      { kind: "close" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountSelect).not.toHaveBeenCalled()
    expect(pendingProfile.set).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
    expect(dialogSnapshots[2]).toContain("Account selection refused")
    expect(dialogSnapshots[2]).toContain("tos_disabled")
    expect(dialogSnapshots[2]).toContain("account suspended")
    expect(dialogSnapshots[2]).toContain("https://example.com/tos-appeal")
  })
})

describe("showStatus (view-only dialog, zero-account empty state, r/x/esc)", () => {
  it("displays explicit empty state instructing user to select Add account... when accountCount is 0", async () => {
    const { ctx, rpc, ui, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 0,
        }),
      },
    })

    await showStatus(ctx)

    expect(rpc.status).toHaveBeenCalledWith({ sessionID: "sess-1" })
    expect(dialogSnapshots[0]).toContain("No Antigravity accounts configured")
    expect(dialogSnapshots[0]).toContain("Add account...")
    expect(dialogSnapshots[0]).not.toContain("retry after review")
    expect(dialogSnapshots[0]).not.toContain("esc close")
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: true })
  })

  it("displays accountEmail on the account label and refreshes on r with force: true without opening dialog.select", async () => {
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true, accountEmail: "me@example.com" }),
            login: { signedIn: true, message: "signed in", accountEmail: "me@example.com" },
          })
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true, accountEmail: "fresh@example.com" }),
            login: { signedIn: true, message: "signed in (fresh)", accountEmail: "fresh@example.com" },
          }),
      },
    })
    dialogSteps.push({ kind: "key", key: "r" })

    await showStatus(ctx)

    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: true })
    expect(dialogSnapshots[0]).toContain("Session account: me@example.com (default)")
    expect(dialogSnapshots[0]).toContain("Global default: me@example.com")
    expect(dialogSnapshots[0]!.indexOf("Session account:")).toBeLessThan(dialogSnapshots[0]!.indexOf("Global default:"))
    expect(dialogSnapshots[0]).not.toContain("(plugin)")
    expect(dialogSnapshots[0]).not.toContain("Login:")
    expect(dialogSnapshots[0]).not.toContain("login:")
    expect(dialogSnapshots[0]).toContain("refresh")
    expect(dialogSnapshots[0]).not.toContain("esc close")
    expect(dialogSnapshots[1]).toContain("Session account: fresh@example.com (default)")
    expect(dialogSnapshots[1]).toContain("Global default: fresh@example.com")
    expect(dialogSnapshots[1]!.indexOf("Session account:")).toBeLessThan(dialogSnapshots[1]!.indexOf("Global default:"))
    expect(dialogSnapshots[1]).not.toContain("(plugin)")
    expect(rpc.status).toHaveBeenNthCalledWith(1, { sessionID: "sess-1" })
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })

  it("offers Retry after review via x when benched and notifies state change", async () => {
    const { ctx, rpc, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 2,
            activeAccount: makeAccount("work"),
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
            bench: { kind: "verification_required", message: "verify" },
          })
          .mockResolvedValueOnce({
            accountCount: 2,
            activeAccount: makeAccount("work"),
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
          }),
        accountRetryAfterReview: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    dialogSteps.push({ kind: "key", key: "x" }, { kind: "confirm" })

    await showStatus(ctx)

    expect(dialogSnapshots[0]).toContain("retry after review")
    expect(dialogSnapshots[0]).toContain("x")
    expect(dialogSnapshots[1]).toContain("Retry after review")
    expect(dialogSnapshots[1]).toContain("session account work")
    expect(dialogSnapshots[2]).not.toContain("retry after review")
    expect(rpc.accountRetryAfterReview).toHaveBeenCalledWith({ accountID: "work" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })

  it("offers Retry after review via x when only defaultAccount is returned and benched", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
            bench: { kind: "tos_disabled", message: "suspended" },
          })
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
          }),
        accountRetryAfterReview: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    dialogSteps.push({ kind: "key", key: "x" }, { kind: "confirm" })

    await showStatus(ctx)

    expect(dialogSnapshots[0]).toContain("retry after review")
    expect(dialogSnapshots[1]).toContain("default account system")
    expect(dialogSnapshots[2]).not.toContain("retry after review")
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(rpc.accountRetryAfterReview).toHaveBeenCalledWith({ accountID: "system" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })

  it("displays the cached account email for a pending account instead of a truncated UUID", async () => {
    const { ctx, rpc, ui, dialogSnapshots } = makePanelHarness({
      currentSessionID: undefined,
      pendingAccountID: UUID_A,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount(UUID_A, { accountEmail: "alice@example.com" }),
          ],
        }),
      },
    })

    await showStatus(ctx)

    expect(dialogSnapshots[0]).toContain("Pending account (next session): alice@example.com")
    expect(dialogSnapshots[0]).not.toContain(formatAccountShortID(UUID_A))
    expect(rpc.accounts).toHaveBeenCalledWith({})
  })

  it("falls back to the short pending account id when accounts lookup fails or lacks the account", async () => {
    const { ctx, rpc, ui, dialogSnapshots } = makePanelHarness({
      currentSessionID: undefined,
      pendingAccountID: UUID_A,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockRejectedValueOnce(new Error("lookup failed")),
      },
    })

    await showStatus(ctx)

    expect(dialogSnapshots[0]).toContain(`Pending account (next session): ${formatAccountShortID(UUID_A)}`)
  })
})

describe("showQuota (view-only dialog with r/s/esc)", () => {
  it("renders view-only quota via dialog.show and refreshes on r without opening dialog.select", async () => {
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: makeAccount("system", { currentDefault: true, accountEmail: "me@example.com" }),
          login: { signedIn: true, message: "ok", accountEmail: "me@example.com" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            buckets: [{ label: "Weekly", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
            fetchedAt: now,
          })
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            buckets: [{ label: "Weekly", group: "Gemini Models", window: "weekly", remainingPercent: 75 }],
            fetchedAt: now + 1_000,
          }),
      },
    })
    dialogSteps.push({ kind: "key", key: "r" })

    await showQuota(ctx)

    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: true })
    expect(dialogSnapshots[0]).toContain("80.00% left")
    expect(dialogSnapshots[0]).toContain("refresh")
    expect(dialogSnapshots[0]).toContain("switch account")
    expect(dialogSnapshots[0]).not.toContain("esc close")
    expect(dialogSnapshots[1]).toContain("75.00%")
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { accountID: "system", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { accountID: "system", force: true })
  })

  it("switches account on s key without calling accountSelect", async () => {
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 2,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [makeAccount("system", { currentDefault: true }), makeAccount("work")],
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: true, accountID: "system", buckets: [], fetchedAt: now })
          .mockResolvedValueOnce({ ok: true, accountID: "work", buckets: [{ label: "5h", window: "5h", remainingPercent: 99 }], fetchedAt: now + 1_000 }),
      },
    })
    dialogSteps.push({ kind: "key", key: "s" })
    ui.dialog.select.mockResolvedValueOnce("work")

    await showQuota(ctx)

    expect(rpc.accountSelect).not.toHaveBeenCalled()
    expect(dialogSnapshots[1]).toContain("99.00%")
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { accountID: "system", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { accountID: "work", force: false })
  })

  it("shows compact quota summaries in the switch account picker description and falls back on errors", async () => {
    const { ctx, rpc, ui, dialogSteps } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 3,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work", { accountEmail: "work@example.com" }),
            makeAccount("broken", { accountEmail: "broken@example.com" }),
          ],
        }),
        quotaGet: vi.fn().mockImplementation(async ({ accountID }: { accountID: string }) => {
          if (accountID === "work") {
            return {
              ok: true,
              accountID,
              fetchedAt: now,
              buckets: [
                { label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 50.2 },
                { label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 40.4 },
                { label: "5h", group: "Claude and GPT models", window: "5h", remainingPercent: 80 },
                { label: "1w", group: "Claude and GPT models", window: "weekly", remainingPercent: 60 },
              ],
            }
          }
          if (accountID === "broken") {
            return { ok: false, accountID, fetchedAt: now, buckets: [], error: "timeout" }
          }
          return { ok: true, accountID, fetchedAt: now, buckets: [] }
        }),
      },
    })
    dialogSteps.push({ kind: "key", key: "s" })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showQuota(ctx)

    const picker = ui.dialog.select.mock.calls[0]?.[0] as {
      title: string
      options: Array<{ value: string; description?: string }>
    }
    expect(picker.title).toBe("Switch account")
    expect(picker.options.find((opt) => opt.value === "work")?.description).toBe(
      "G • 5h: 50%, 1w: 40%; C • 5h: 80%, 1w: 60%",
    )
    expect(picker.options.find((opt) => opt.value === "broken")?.description).toBe("verified")
    expect(rpc.quotaGet).toHaveBeenCalledWith({ accountID: "work", force: false })
    expect(rpc.quotaGet).toHaveBeenCalledWith({ accountID: "broken", force: false })
  })

  it("formatQuotaSummary handles grouped, ungrouped, partial, and empty buckets", () => {
    expect(formatQuotaSummary(undefined)).toBeUndefined()
    expect(formatQuotaSummary([])).toBeUndefined()
    expect(
      formatQuotaSummary([
        { label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 50 },
        { label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 40 },
        { label: "5h", group: "Claude and GPT models", window: "5h", remainingPercent: 75 },
      ]),
    ).toBe("G • 5h: 50%, 1w: 40%; C • 5h: 75%")
    expect(
      formatQuotaSummary([
        { label: "5h", window: "5h", remainingPercent: 90 },
        { label: "1w", window: "7d", remainingPercent: 85 },
      ]),
    ).toBe("5h: 90%, 1w: 85%")
  })

  it("emits onQuotaUpdated with accountID snapshots on ok responses and skips failures", async () => {
    const onQuotaUpdated = vi.fn()
    const { ctx, dialogSteps } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      onQuotaUpdated,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
            fetchedAt: now,
          })
          .mockResolvedValueOnce({
            ok: false,
            accountID: "system",
            buckets: [],
            fetchedAt: now + 3_000,
            error: "boom",
          }),
      },
    })
    dialogSteps.push({ kind: "key", key: "r" })

    await showQuota(ctx)

    expect(onQuotaUpdated).toHaveBeenCalledTimes(1)
    expect(onQuotaUpdated).toHaveBeenCalledWith({
      accountID: "system",
      buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
      fetchedAt: now,
    })
  })

  it("alerts empty state without calling quotaGet when accountCount is 0", async () => {
    const { ctx, rpc, ui, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ accountCount: 0 }),
      },
    })

    await showQuota(ctx)

    expect(rpc.quotaGet).not.toHaveBeenCalled()
    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(dialogSnapshots[0]).toContain("Quota")
    expect(dialogSnapshots[0]).toContain("Add account...")
  })
})

describe("showQuickAccountPicker", () => {
  it("switches the active session account in a single step and notifies state change", async () => {
    const { ctx, rpc, onStateChanged, dialogSteps } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 2,
          activeAccount: makeAccount("system", { currentDefault: true }),
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [
            makeAccount("system", { currentDefault: true, accountEmail: "def@example.com" }),
            makeAccount("work", { accountEmail: "work@example.com" }),
          ],
        }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system" }),
      },
    })
    dialogSteps.push({ kind: "click", label: "work@example.com" })

    await showQuickAccountPicker(ctx)

    expect(rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-1", accountID: "work" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("shows Add account... instead of Create profile... and clears pending account", async () => {
    const { ctx, ui, pendingProfile, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: undefined,
      pendingAccountID: "work",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work"),
            makeAccount("bad", { bench: { kind: "license_required", message: "no license" } }),
          ],
        }),
      },
    })

    dialogSteps.push({ kind: "click", label: "bad [benched]" }, { kind: "close" })
    await showQuickAccountPicker(ctx)
    expect(pendingProfile.set).not.toHaveBeenCalled()
    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(dialogSnapshots[1]).toContain("Account selection refused")

    dialogSteps.push({ kind: "click", label: "Clear pending account" })
    await showQuickAccountPicker(ctx)
    expect(dialogSnapshots[2]).toContain("Clear pending account")
    expect(dialogSnapshots[2]).toContain("Add account...")
    expect(dialogSnapshots[2]).not.toContain("Create profile")
    expect(pendingProfile.set).toHaveBeenCalledWith(undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("shows cached quota summaries in account descriptions without spawning uncached usage", async () => {
    const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 2,
          activeAccount: makeAccount("system", { currentDefault: true }),
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [
            makeAccount("system", { currentDefault: true, accountEmail: "def@example.com" }),
            makeAccount("work", { accountEmail: "work@example.com" }),
          ],
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            fetchedAt: now,
            buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 50 }],
          })
          .mockResolvedValueOnce({
            ok: true,
            accountID: "work",
            fetchedAt: now,
            buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 40 }],
          }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    dialogSteps.push({ kind: "click", label: "work@example.com" })

    await showQuickAccountPicker(ctx)

    expect(dialogSnapshots[0]).toContain("Switch Antigravity account")
    expect(dialogSnapshots[0]).toContain("G • 5h: 50%")
    expect(dialogSnapshots[0]).toContain("G • 1w: 40%")
    expect(rpc.quotaGet).toHaveBeenCalledWith({ accountID: "system", cacheOnly: true })
    expect(rpc.quotaGet).toHaveBeenCalledWith({ accountID: "work", cacheOnly: true })
    expect(rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-1", accountID: "work" })
  })

  it("falls back to the verification status when no cached quota is available for an account", async () => {
    const { ctx, dialogSteps, dialogSnapshots } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 2,
          activeAccount: makeAccount("system", { currentDefault: true }),
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work", { accountEmail: "work@example.com" }),
          ],
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: false, accountID: "system", fetchedAt: now, buckets: [], error: "not cached" })
          .mockResolvedValueOnce({ ok: false, accountID: "work", fetchedAt: now, buckets: [], error: "not cached" }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    dialogSteps.push({ kind: "click", label: "work@example.com" })

    await showQuickAccountPicker(ctx)

    expect(dialogSnapshots[0]).toContain("verified")
  })
})

describe("showSettings (nested ESC + typed editors + multiline prompts)", () => {
  it("renders multiline free-text prompt descriptions with key, detail, and recommendation without provenance", () => {
    const numberLines = formatSettingPromptDescription(
      view({
        valueType: "number",
        defaultValue: 600000,
        effective: 120000,
        provenance: "user",
        sourcePath: "/tmp/cfg/antigravity.json",
      }),
    ).split("\n")
    expect(numberLines[0]).toBe("Key: acp_idle_ms")
    expect(numberLines[1]).toBe("Default: 600000")
    expect(numberLines[2]).toBe("Current: 120000")
    expect(numberLines.some((line) => line.startsWith("Recommended:"))).toBe(true)
    expect(numberLines.join("\n")).not.toContain("provenance")
    expect(numberLines.join("\n")).not.toContain("/tmp/cfg")

    const arrayLines = formatSettingPromptDescription(
      view({
        key: "acp_mcp_include",
        valueType: "string-array",
        defaultValue: [],
        effective: ["a"],
        provenance: "user",
        sourcePath: "/tmp/cfg/antigravity.json",
      }),
    ).split("\n")
    expect(arrayLines[0]).toBe("Key: acp_mcp_include")
    expect(arrayLines[1]).toBe("Default: []")
    expect(arrayLines[2]).toBe('Current: ["a"]')
    expect(arrayLines).toContain('Enter a JSON array (e.g. ["a","b"]) or comma-separated values.')
  })

  it("supports boolean, enum, optional enum, and string-array settings", async () => {
    const boolSetting = view({
      key: "acp_sandbox",
      valueType: "boolean",
      effective: true,
      defaultValue: false,
      applies: "turn",
    })
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [boolSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Sandbox Mode" },
      { kind: "click", label: "false (recommended)" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(dialogSnapshots[0]).toContain("Sandbox Mode")
    expect(dialogSnapshots[0]).toContain("restricted sandbox")
    expect(dialogSnapshots[0]).toContain("move")
    expect(dialogSnapshots[0]).toContain("up/down")
    expect(dialogSnapshots[0]).toContain("select")
    expect(dialogSnapshots[0]).toContain("enter")
    expect(dialogSnapshots[1]).toContain("Set Sandbox Mode")
    expect(dialogSnapshots[1]).toContain("Key: acp_sandbox")
    expect(dialogSnapshots[1]).toContain("Pass --sandbox to agy")
    expect(rpc.settingsSave).toHaveBeenCalledWith({
      updates: { [boolSetting.key]: false },
      confirmRisky: false,
    })
  })

  it("returns to Settings list on ESC from edit and supports boolean select", async () => {
    const boolSetting = view({
      key: "acp_sandbox",
      valueType: "boolean",
      effective: true,
      defaultValue: false,
      applies: "turn",
    })
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [boolSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Sandbox Mode" },
      { kind: "close" },
      { kind: "click", label: "Sandbox Mode" },
      { kind: "click", label: "false (recommended)" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(ui.dialog.prompt).not.toHaveBeenCalled()
    expect(dialogSnapshots[0]).toContain("Sandbox Mode")
    expect(dialogSnapshots[0]).toContain("up/down")
    expect(dialogSnapshots[1]).toContain("true (current)")
    expect(dialogSnapshots[1]).toContain("false (recommended)")
    expect(rpc.settingsSave).toHaveBeenCalledTimes(1)
  })

  it("supports enum and optional enum with (unset) mapped to JSON-safe null", async () => {
    const optEnum = view({
      key: "acp_thought_level",
      valueType: "enum",
      enumValues: ["low", "medium", "high"],
      optional: true,
      effective: "medium",
      defaultValue: undefined,
      applies: "turn",
    })
    const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [optEnum],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn()
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} })
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Default Thought Level" },
      { kind: "click", label: "high" },
      { kind: "click", label: "Default Thought Level" },
      { kind: "click", label: "(unset) (recommended)" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(dialogSnapshots[1]).toContain("(unset) (recommended)")
    expect(dialogSnapshots[1]).toContain("Deeper reasoning")
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(1, {
      updates: { acp_thought_level: "high" },
      confirmRisky: false,
    })
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(2, {
      updates: { acp_thought_level: null },
      confirmRisky: false,
    })
  })

  it("parses JSON array and comma-separated string-array inputs without provenance in prompt", async () => {
    const arrSetting = view({
      key: "acp_mcp_include",
      valueType: "string-array",
      effective: ["a"],
      defaultValue: [],
      applies: "turn",
    })
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [arrSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn()
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} })
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "MCP Include List" },
      { kind: "input", value: '["alpha", "beta"]' },
      { kind: "click", label: "MCP Include List" },
      { kind: "input", value: "one, two,  three " },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenNthCalledWith(1, {
      updates: { [arrSetting.key]: ["alpha", "beta"] },
      confirmRisky: false,
    })
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(2, {
      updates: { [arrSetting.key]: ["one", "two", "three"] },
      confirmRisky: false,
    })
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
    expect(dialogSnapshots[1]).toContain("Default: []")
    expect(dialogSnapshots[1]).toContain('Enter a JSON array (e.g. [\\"a\\",\\"b\\"]) or comma-separated values.')
    expect(dialogSnapshots[1]).not.toContain("provenance")
    expect(dialogSnapshots[1]).not.toContain("/tmp/cfg")
  })

  it("confirms risky saves, writes nothing on cancel, and reports restart pending for spawn-time keys", async () => {
    const riskySetting = view({
      key: "acp_auto_approve",
      valueType: "boolean",
      effective: false,
      defaultValue: false,
      applies: "spawn",
      risk: "risky",
      reason: "Automatic tool approval removes per-turn consent",
    })
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [riskySetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Auto-Approve Tools" },
      { kind: "click", label: "true" },
      { kind: "cancel" },
      { kind: "click", label: "Auto-Approve Tools" },
      { kind: "click", label: "true" },
      { kind: "confirm" },
      { kind: "close" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(dialogSnapshots[2]).toContain("Confirm risky change to acp_auto_approve")
    expect(dialogSnapshots[2]).toContain("automatically approves every tool call")
    expect(dialogSnapshots[6]).toContain("Spawn-time setting pending")
    expect(dialogSnapshots[6]).toContain("stays pending")
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(rpc.settingsSave).toHaveBeenCalledTimes(1)
    expect(rpc.settingsSave).toHaveBeenCalledWith({
      updates: { acp_auto_approve: true },
      confirmRisky: true,
    })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Save cancelled",
      variant: "info",
    }))
  })

  it("rejects invalid number and invalid JSON string-array inputs without saving", async () => {
    const numSetting = view({ key: "acp_idle_ms", valueType: "number", effective: 600000 })
    const arrSetting = view({ key: "acp_mcp_include", valueType: "string-array", effective: [] })
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [numSetting, arrSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Idle Timeout (ms)" },
      { kind: "input", value: "not-a-number" },
      { kind: "close" },
      { kind: "click", label: "MCP Include List" },
      { kind: "input", value: '["ok", 42]' },
      { kind: "close" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(rpc.settingsSave).not.toHaveBeenCalled()
    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(dialogSnapshots.some((rendered) => rendered.includes("Invalid number"))).toBe(true)
    expect(dialogSnapshots.some((rendered) => rendered.includes("Invalid string list"))).toBe(true)
  })

  it("hides advanced keys under Advanced settings... and edits them in the submenu", async () => {
    const normalSetting = view({ key: "acp_sandbox", valueType: "boolean", effective: true })
    const advancedSetting = view({
      key: "acp_tool_narration",
      valueType: "enum",
      enumValues: ["summary", "full", "off"],
      effective: "summary",
      defaultValue: "summary",
      applies: "turn",
    })
    const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [normalSetting, advancedSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Advanced settings..." },
      { kind: "click", label: "Tool Narration" },
      { kind: "click", label: "full" },
      { kind: "close" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(dialogSnapshots[0]).toContain("Settings")
    expect(dialogSnapshots[0]).toContain("Sandbox Mode")
    expect(dialogSnapshots[0]).toContain("Advanced settings...")
    expect(dialogSnapshots[0]).not.toContain("Tool Narration")
    expect(dialogSnapshots[1]).toContain("Advanced settings")
    expect(dialogSnapshots[1]).toContain("Tool Narration")
    expect(dialogSnapshots[1]).toContain("up/down")
    expect(rpc.settingsSave).toHaveBeenCalledWith({
      updates: { acp_tool_narration: "full" },
      confirmRisky: false,
    })
  })

  it("shows PATH or absolute-path guidance in the agy_path prompt", async () => {
    const agySetting = view({
      key: "agy_path",
      valueType: "string",
      effective: "agy",
      defaultValue: "agy",
      applies: "spawn",
    })
    const { ctx, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [agySetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })

    dialogSteps.push(
      { kind: "click", label: "Agy Binary Path" },
      { kind: "close" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(ui.dialog.prompt).not.toHaveBeenCalled()
    expect(dialogSnapshots[1]).toContain("Enter an executable name in PATH (e.g. agy) or an absolute path.")
  })

  it("locks bridge transport option and fork-only settings on upstream hosts", async () => {
    const settingsSave = vi.fn()
    const { ctx, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [
            view({
              key: "acp_mcp_transport",
              valueType: "enum",
              enumValues: ["auto", "bridge", "native"],
              effective: "native",
              defaultValue: "auto",
              lockedValues: ["bridge"],
              lockedReason: "Requires OpenCode fork with ctx.session.tool.{execute,definitions}; use native on upstream OpenCode.",
            }),
            view({
              key: "acp_native_shell_guard",
              valueType: "boolean",
              effective: true,
              defaultValue: true,
              editable: false,
              locked: true,
              lockedReason: "Requires OpenCode fork with ctx.session.tool for Mode A shell bridging.",
            }),
          ],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave,
      },
    })

    dialogSteps.push(
      { kind: "click", label: "MCP Transport" },
      {
        kind: "sequence",
        actions: [
          { kind: "click", label: "bridge (locked)" },
          { kind: "close" },
        ],
      },
      { kind: "click", label: "Native Shell Guard" },
      { kind: "close" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(dialogSnapshots[1]).toContain("Set MCP Transport")
    expect(dialogSnapshots[1]).toContain("bridge (locked)")
    expect(dialogSnapshots[1]).toContain("Requires OpenCode fork")
    expect(settingsSave).not.toHaveBeenCalled()
    expect(dialogSnapshots[3]).toContain("acp_native_shell_guard is locked")
  })
})

describe("restored regression suites (panels)", () => {
  it("statusDescription omits the bench segment when no bench is reported", () => {
    const result = statusDescription({
      available: true,
      accountCount: 2,
      activeAccount: makeAccount("work"),
      defaultAccount: makeAccount("system", { currentDefault: true }),
      login: { signedIn: true, message: "signed in" },
    })
    expect(result).toContain("session: work")
    expect(result).not.toContain("bench")
  })

  it("formatDoctorReport renders the expose section when enabled with a bridge and an allowlist", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", provider: "narration", displaySetting: "auto", narration: "summary" },
        expose: { enabled: true, allowlist: ["local-capability"], bridgeInjected: true, capabilities: ["local-capability"], executionMode: "direct" },
        mcp: {
          transport: "native",
          bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("Tool parts: narration (narration)")
    expect(output).toContain("Tool expose: direct (bridge injected)")
    expect(output).toContain("capabilities: local-capability")
    expect(output).toContain("Allowlist: local-capability")
    expect(output).toContain("MCP transport: native")
  })

  it("showReauth aborts on cancel when account is already signed in", async () => {
    const { ctx, rpc, ui, onStateChanged, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "already signed in",
          alreadySignedIn: true,
          accountEmail: "old@example.com",
        }),
      },
    })
    dialogSteps.push({ kind: "cancel" })

    await showReauth(ctx, "work")

    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(dialogSnapshots[0]).toContain("Overwrite credentials for work?")
    expect(rpc.accountReauthStart).toHaveBeenCalledTimes(1)
    expect(rpc.accountReauthComplete).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
  })

  it("clears a matching pending account when that account is deleted", async () => {
    const { ctx, rpc, pendingProfile, onStateChanged, dialogSteps } = makePanelHarness({
      currentSessionID: undefined,
      pendingAccountID: "work",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [makeAccount("system", { currentDefault: true }), makeAccount("work", { ownership: "user" })],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "work - next" },
      { kind: "click", label: "Delete" },
      { kind: "confirm" },
      { kind: "close" },
    )

    await showAccounts(ctx)

    expect(rpc.accountDelete).toHaveBeenCalledWith({ accountID: "work", deleteHome: false })
    expect(pendingProfile.set).toHaveBeenCalledWith(undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("showDoctor navigates pages via down/up, refreshes via r resetting to page 1, and exits on esc", async () => {
    const baseReport = {
      agy: { path: "agy", reachable: false, error: "agy binary not found" },
      acp: { available: false, capabilities: [], error: "no ACP capability detected" },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: {
        integration: false,
        mode: "partial",
        active: false,
        vaultDetected: false,
        vaultReadable: false,
        hooks: [],
        diagnostics: [],
        strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" },
      },
      migrationBackups: [],
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      mcp: {
        transport: "native",
        bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
        ignoredHomeMirrorEntries: [],
        customRootWarnings: [],
        mirrorDiagnostics: [],
        reloadFailures: [],
      },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    }
    const longReport = (prefix: string) => ({
      ...baseReport,
      legacyArtifacts: Array.from({ length: 18 }, (_, i) => `${prefix}-artifact-${i + 1}`),
    })
    let tick = now
    const { ctx, rpc, ui, dialogSteps, dialogSnapshots } = makePanelHarness({
      now: () => tick,
      rpc: {
        doctor: vi.fn()
          .mockResolvedValueOnce(longReport("v1"))
          .mockResolvedValueOnce(longReport("v2")),
      },
    })

    dialogSteps.push(
      { kind: "key", key: "down" },
      { kind: "key", key: "up" },
      {
        kind: "sequence",
        actions: [
          { kind: "run", fn: () => { tick = now + 5_000 } },
          { kind: "key", key: "r" },
        ],
      },
    )

    await showDoctor(ctx, { pageSize: 10 })

    expect(rpc.doctor).toHaveBeenCalledTimes(2)
    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: true })
    expect(dialogSnapshots[0]).toContain("Doctor (1/3)")
    expect(dialogSnapshots[0]).toContain("refresh")
    expect(dialogSnapshots[0]).toContain("next")
    expect(dialogSnapshots[0]).toContain("down")
    expect(dialogSnapshots[0]).not.toContain("esc close")
    expect(dialogSnapshots[1]).toContain("Doctor (2/3)")
    expect(dialogSnapshots[1]).toContain("prev")
    expect(dialogSnapshots[1]).toContain("up")
    expect(dialogSnapshots[2]).toContain("Doctor (1/3)")
    expect(dialogSnapshots[3]).toContain("v2-artifact-1")
    expect(dialogSnapshots[3]).toContain(new Date(now + 5_000).toISOString())
  })

  describe("showDoctor copy / settings / migrate shortcuts", () => {
    function doctorReport(): DoctorReport {
      return {
        agy: { path: "agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        mcp: {
          transport: "native",
          bridge: { active: false, surfaces: [], degraded: false, missingHostApis: [] },
          ignoredHomeMirrorEntries: [],
          customRootWarnings: [],
          mirrorDiagnostics: [],
          reloadFailures: [],
        },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      }
    }

    it("hides migrate action in Doctor when config schema is already on latest v3", async () => {
      const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
        now: () => now,
        rpc: {
          doctor: vi.fn().mockResolvedValue({
            ...doctorReport(),
            config: {
              ...doctorReport().config,
              schemaVersion: 3,
              latestSchemaVersion: 3,
              userConfigExists: true,
              needsMigration: false,
            },
          }),
        },
      })
      dialogSteps.push({ kind: "close" })
      await showDoctor(ctx, { pageSize: 100 })

      expect(rpc.doctor).toHaveBeenCalledTimes(1)
      expect(dialogSnapshots[0]).toContain("Config schema: v3 (latest)")
      expect(dialogSnapshots[0]).toContain("refresh")
      expect(dialogSnapshots[0]).toContain("copy")
      expect(dialogSnapshots[0]).toContain("settings")
      expect(dialogSnapshots[0]).not.toContain("migrate")
    })

    it("shows migrate action in Doctor when config schema is below latest v3", async () => {
      const outdated = {
        ...doctorReport(),
        config: {
          ...doctorReport().config,
          schemaVersion: 2,
          latestSchemaVersion: 3,
          userConfigExists: true,
          needsMigration: true,
        },
      }
      const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
        now: () => now,
        rpc: { doctor: vi.fn().mockResolvedValue(outdated) },
      })
      dialogSteps.push({ kind: "close" })
      await showDoctor(ctx, { pageSize: 100 })

      expect(rpc.doctor).toHaveBeenCalledTimes(1)
      expect(dialogSnapshots[0]).toContain("Config schema: v2 (migration available; latest is v3)")
      expect(dialogSnapshots[0]).toContain("migrate")
    })

    it("copies the full report via copyText with a toast and stays in Doctor on c", async () => {
      const report = doctorReport()
      const content = formatDoctorReport(report, now)
      const { ctx, rpc, ui, dialogSteps, dialogSnapshots, copyText } = makePanelHarness({
        now: () => now,
        rpc: { doctor: vi.fn().mockResolvedValue(report) },
      })
      dialogSteps.push({ kind: "key", key: "c" }, { kind: "close" })

      await showDoctor(ctx, { pageSize: 100 })

      expect(rpc.doctor).toHaveBeenCalledTimes(1)
      expect(copyText).toHaveBeenCalledWith(content)
      expect(ui.toast.show).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Copied report", variant: "info" }),
      )
      expect(dialogSnapshots[0]).toContain("Doctor")
    })

    it("opens Settings on s and re-collects diagnostics on return", async () => {
      const { ctx, rpc, ui, dialogSteps } = makePanelHarness({
        now: () => now,
        rpc: {
          doctor: vi.fn().mockResolvedValue(doctorReport()),
          settingsList: vi.fn().mockResolvedValue({ settings: [], diagnostics: [], ignoredKeys: [] }),
          settingsSave: vi.fn(),
        },
      })
      dialogSteps.push({ kind: "key", key: "s" }, { kind: "close" })

      await showDoctor(ctx, { pageSize: 100 })

      expect(rpc.settingsList).toHaveBeenCalledTimes(1)
      expect(rpc.doctor).toHaveBeenCalledTimes(2)
    })

    it("opens Migrate on m when needsMigration is true and re-collects diagnostics on return", async () => {
      const outdated = {
        ...doctorReport(),
        config: {
          ...doctorReport().config,
          schemaVersion: 2,
          latestSchemaVersion: 3,
          userConfigExists: true,
          needsMigration: true,
        },
      }
      const { ctx, rpc, dialogSteps, dialogSnapshots } = makePanelHarness({
        now: () => now,
        rpc: {
          doctor: vi.fn().mockResolvedValue(outdated),
          migrate: vi.fn().mockResolvedValue({
            ok: true,
            value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          }),
        },
      })
      dialogSteps.push({ kind: "key", key: "m" }, { kind: "confirm" }, { kind: "close" })

      await showDoctor(ctx, { pageSize: 100 })

      expect(rpc.migrate).toHaveBeenCalledTimes(1)
      expect(rpc.doctor).toHaveBeenCalledTimes(2)
      expect(dialogSnapshots.some((text) => text.includes("Migration complete"))).toBe(true)
    })
  })

  it("keeps deid keys out of the main Settings list and lists them under Advanced settings...", async () => {
    const { ctx, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [
            view({ key: "acp_sandbox", valueType: "boolean", effective: true }),
            view({
              key: "acp_deid_mode",
              valueType: "enum",
              enumValues: ["partial", "strict"],
              effective: "partial",
              defaultValue: "partial",
            }),
            view({ key: "acp_deid_strict_deny_tools", valueType: "string", effective: "" }),
          ],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "Advanced settings..." },
      { kind: "close" },
      { kind: "close" },
    )

    await showSettings(ctx)

    expect(dialogSnapshots[0]).toContain("Settings")
    expect(dialogSnapshots[0]).toContain("Sandbox Mode")
    expect(dialogSnapshots[0]).toContain("Advanced settings...")
    expect(dialogSnapshots[0]).toContain("deid")
    expect(dialogSnapshots[0]).not.toContain("Deid Mode")
    expect(dialogSnapshots[1]).toContain("Advanced settings")
    expect(dialogSnapshots[1]).toContain("Deid Mode")
    expect(dialogSnapshots[1]).toContain("Deid Strict Deny Tools")
  })

  it("right-aligns account footer actions and preserves highlight within nested loops only", async () => {
    const first = makeAccount("alpha", { currentDefault: true })
    const second = makeAccount("beta")
    const { ctx, dialogSteps, dialogSnapshots } = makePanelHarness({
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 2,
          hostKind: "fork",
          defaultAccount: first,
          login: { signedIn: true, message: "signed in" },
        }),
        accounts: vi.fn().mockResolvedValue({ accounts: [first, second] }),
      },
    })

    // Enter Dashboard (custom card) -> Accounts -> select second account -> Back ->
    // returns to Accounts -> ESC to Dashboard -> re-enter Accounts -> exit both.
    dialogSteps.push(
      { kind: "click", label: "Accounts" },
      { kind: "click", label: "beta" },
      { kind: "click", label: "Back" },
      { kind: "close" },
      { kind: "click", label: "Accounts" },
      { kind: "close" },
      { kind: "close" },
    )

    await showDashboard(ctx)

    // Accounts dialog (snapshot 1) has right-aligned footer with Add account ctrl+g.
    expect(dialogSnapshots[1]).toContain('"justifyContent":"flex-end"')
    expect(dialogSnapshots[1]).toContain("Add account")
    expect(dialogSnapshots[1]).toContain("ctrl+g")
    // Returning to Accounts after Back preserves initial focus on beta (snapshot 3).
    expect(dialogSnapshots[3]).toMatch(/"> ".*?"beta"/)
    // Re-entering Accounts from Dashboard resets initial focus to alpha (snapshot 5).
    expect(dialogSnapshots[5]).toMatch(/"> ".*?"alpha - default"/)
  })

  it("renders repo link and upstream-only Upgrade to Fork notice/helper in showDashboard", async () => {
    const upstream = makePanelHarness({
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          hostKind: "upstream",
          defaultAccount: makeAccount("alpha", { currentDefault: true }),
          login: { signedIn: true, message: "signed in" },
        }),
      },
    })
    upstream.dialogSteps.push(
      { kind: "click", label: "Upgrade to Fork" },
      { kind: "key", key: "o" },
      { kind: "key", key: "r" },
      { kind: "key", key: "c" },
      { kind: "close" },
      { kind: "close" },
    )

    await showDashboard(upstream.ctx)

    expect(upstream.dialogSnapshots[0]).toContain("opencode-antigravity-provider")
    expect(upstream.dialogSnapshots[0]).toContain(PLUGIN_REPO_URL)
    expect(upstream.dialogSnapshots[0]).toContain("Upgrade to Fork")
    expect(upstream.dialogSnapshots[0]).toContain("Running on stock OpenCode")
    expect(upstream.dialogSnapshots[1]).toContain(FORK_REPO_URL)
    expect(upstream.dialogSnapshots[1]).toContain(FORK_RELEASES_URL)
    expect(upstream.openUrl).toHaveBeenCalledWith(FORK_REPO_URL)
    expect(upstream.openUrl).toHaveBeenCalledWith(FORK_RELEASES_URL)
    expect(upstream.copyText).toHaveBeenCalledWith(FORK_RELEASES_URL)

    const forkHost = makePanelHarness({
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          hostKind: "fork",
          defaultAccount: makeAccount("alpha", { currentDefault: true }),
          login: { signedIn: true, message: "signed in" },
        }),
      },
    })
    forkHost.dialogSteps.push({ kind: "close" })

    await showDashboard(forkHost.ctx)

    expect(forkHost.dialogSnapshots[0]).toContain(PLUGIN_REPO_URL)
    expect(forkHost.dialogSnapshots[0]).not.toContain("Upgrade to Fork")
    expect(forkHost.dialogSnapshots[0]).not.toContain("Running on stock OpenCode")
    expect(formatForkUpgradeGuide().join("\n")).toContain("read-only")
  })

  it("uses uniform medium width across Dashboard, Accounts, Quick Picker, and Settings cards", async () => {
    const { ctx, ui, dialogSteps } = makePanelHarness({
      rpc: {
        status: vi.fn().mockResolvedValue({
          accountCount: 1,
          hostKind: "fork",
          defaultAccount: makeAccount("alpha", { currentDefault: true, accountEmail: "alpha@example.com" }),
          login: { signedIn: true, message: "signed in" },
        }),
        accounts: vi.fn().mockResolvedValue({
          defaultAccountID: "alpha",
          accounts: [makeAccount("alpha", { currentDefault: true, accountEmail: "alpha@example.com" })],
        }),
        settingsList: vi.fn().mockResolvedValue({
          settings: [
            view({
              key: "acp_tool_narration",
              valueType: "enum",
              effective: "summary",
              defaultValue: "summary",
              applies: "turn",
            }),
            view({
              key: "acp_min_version",
              valueType: "string",
              effective: "1.5.22",
              defaultValue: "1.5.22",
              applies: "spawn",
            }),
          ],
          diagnostics: [],
          ignoredKeys: [],
        }),
      },
    })
    dialogSteps.push(
      { kind: "click", label: "Accounts" },
      { kind: "close" },
      { kind: "click", label: "Settings" },
      { kind: "click", label: "Advanced settings..." },
      { kind: "close" },
      { kind: "close" },
      { kind: "close" },
    )

    await showDashboard(ctx)
    dialogSteps.push({ kind: "close" })
    await showQuickAccountPicker(ctx)

    const setCalls = (ui.dialog.set as ReturnType<typeof vi.fn>).mock.calls.map(([arg]) => arg)
    expect(setCalls.length).toBeGreaterThanOrEqual(5)
    for (const call of setCalls) {
      expect(call).toEqual({ size: "medium", centered: true })
    }
  })
})
