// Purpose: Unit tests for src/tui/panels.ts covering the six dashboard areas, quota cache contract, setting provenance formatting, and manual login instruction quoting.
// Data & Logic Flow: vitest suites import pure exports from ./panels and assert DASHBOARD_AREAS order/labels, formatQuotaCacheState freshness, formatResetStamp stamps, quotaRows grouping, formatSettingProvenance segments, and login instruction quoting/escaping.
// Key Components: DASHBOARD_AREAS, formatQuotaCacheState, formatResetStamp, quotaRows, formatSettingProvenance, buildManualLoginInstructions, CLOSE_ITEM, dashboardMenuOptions, statusDescription

/**
 * Panel helper tests (Task 14, Step 1).
 *
 * Covers the six dashboard areas with their exact labels and order, the
 * 60-second quota cache contract, setting provenance formatting, and manual
 * login instruction quoting. These tests import only pure exports from
 * panels.ts: no host dialogs, no RPC, no credentials.
 */

import { describe, expect, it } from "vitest"

import type { SettingView } from "../plugin/settings-service"
import {
  buildManualLoginInstructions,
  CLOSE_ITEM,
  DASHBOARD_AREAS,
  dashboardMenuOptions,
  formatQuotaCacheState,
  formatResetStamp,
  formatSettingProvenance,
  quotaRows,
  statusDescription,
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

describe("DASHBOARD_AREAS", () => {
  it("has six areas in the contracted order with exact labels", () => {
    expect(DASHBOARD_AREAS).toHaveLength(6)
    expect(DASHBOARD_AREAS.map((area) => area.id)).toEqual([
      "status",
      "profiles",
      "quota",
      "settings",
      "doctor",
      "migrate",
    ])
    expect(DASHBOARD_AREAS.map((area) => area.label)).toEqual([
      "Status",
      "Profiles",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
    ])
    for (const area of DASHBOARD_AREAS) {
      expect(typeof area.description).toBe("string")
      expect(area.description.length).toBeGreaterThan(0)
    }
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
    expect(quotaRows([{ label: "6-hour", remainingPercent: undefined, resetsAt: undefined }])).toEqual([
      "  6-hour: unknown remaining, reset time unknown",
    ])
  })

  it("handles empty and unloaded states", () => {
    expect(quotaRows([])).toEqual(["No quota buckets reported by agy usage."])
    expect(quotaRows(undefined)).toEqual(["Quota has not been loaded yet."])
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

describe("CLOSE_ITEM", () => {
  it("defines the trailing Close exit item", () => {
    expect(CLOSE_ITEM.id).toBe("__close__")
    expect(CLOSE_ITEM.label).toBe("Close")
    expect(typeof CLOSE_ITEM.description).toBe("string")
    expect(CLOSE_ITEM.description.length).toBeGreaterThan(0)
  })
})

describe("dashboardMenuOptions", () => {
  it("orders the six dashboard areas followed by the trailing Close item with live Status description", () => {
    const options = dashboardMenuOptions({
      available: true,
      activeProfile: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
    })
    expect(options.map((option) => option.value)).toEqual([
      "status",
      "profiles",
      "quota",
      "settings",
      "doctor",
      "migrate",
      CLOSE_ITEM.id,
    ])
    expect(options.map((option) => option.title)).toEqual([
      "Status",
      "Profiles",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
      CLOSE_ITEM.label,
    ])
    expect(options[0]?.description).toContain("session: work (/tmp/work-home, plugin)")
    expect(options[0]?.description).toContain("default: default (/real/home, builtin)")
    expect(options[0]?.description).toContain("login: signed in")
    for (const area of DASHBOARD_AREAS) {
      if (area.id === "status") continue
      const option = options.find((entry) => entry.value === area.id)
      expect(option?.description).toBe(area.description)
    }
    expect(options.at(-1)?.description).toBe(CLOSE_ITEM.description)
  })

  it("renders state unavailable in the Status option when status is unavailable", () => {
    const options = dashboardMenuOptions({ available: false })
    expect(options.find((option) => option.value === "status")?.description).toBe("state unavailable")
    expect(options.at(-1)?.value).toBe(CLOSE_ITEM.id)
  })
})

describe("statusDescription", () => {
  it("returns state unavailable when available is false", () => {
    expect(statusDescription({ available: false })).toBe("state unavailable")
  })

  it("reports the session profile, global default, login state, and bench when present", () => {
    const result = statusDescription({
      available: true,
      activeProfile: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
      bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
    })
    expect(result).toContain("session: work (/tmp/work-home, plugin)")
    expect(result).toContain("default: default (/real/home, builtin)")
    expect(result).toContain("login: signed in")
    expect(result).toContain("bench: verification_required — waiting for identity verification")
  })

  it("falls back to the default profile as the session when no session profile is bound", () => {
    const result = statusDescription({
      available: true,
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: false, message: "not signed in" },
    })
    expect(result).toContain("session: default (/real/home, builtin)")
    expect(result).toContain("default: default (/real/home, builtin)")
    expect(result).toContain("login: not signed in")
    expect(result).not.toContain("bench")
  })

  it("omits the bench segment when no bench is reported", () => {
    const result = statusDescription({
      available: true,
      activeProfile: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
    })
    expect(result).toContain("session: work")
    expect(result).not.toContain("bench")
  })
})
