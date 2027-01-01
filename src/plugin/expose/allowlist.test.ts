// Purpose: Unit tests for V1 allowlist matching, preset expansion, and non-overridable hard denylist enforcement.
// Data & Logic Flow: Exercises expandAllowlistTokens, isHardDenylisted, isToolAllowlisted, and filterExposedTools against preset, wildcard, exact, ambiguous-name, empty, missing, and denylisted descriptors.
// Key Components: HARD_DENYLIST, ALLOWLIST_PRESETS, expandAllowlistTokens, isHardDenylisted, isToolAllowlisted, filterExposedTools

import { describe, expect, it } from "vitest"

import {
  ALLOWLIST_PRESETS,
  HARD_DENYLIST,
  expandAllowlistTokens,
  filterExposedTools,
  isHardDenylisted,
  isToolAllowlisted,
} from "./allowlist"
import type { ExposeToolDescriptor } from "./allowlist"

const DENYLIST_NAMES = [
  "read",
  "write",
  "edit",
  "patch",
  "grep",
  "glob",
  "question",
  "todowrite",
  "execute",
  "file_diff",
  "cancel",
] as const

const CODING_TOKENS = [
  "subagent",
  "shell",
  "worktree:*",
  "session-files:*",
  "skill",
  "mcp-profiles:*",
  "lsp",
  "effort_set",
  "automation:*",
] as const

const GUI_TOKENS = [
  "desktop:*",
  "screenshot:*",
  "operator:*",
] as const

const SAMPLE_TOOLS: readonly ExposeToolDescriptor[] = [
  { id: "subagent", name: "subagent" },
  { id: "shell", name: "shell" },
  { id: "worktree_worktree_status", name: "worktree_status", namespace: "worktree" },
  { id: "worktree_worktree_create", name: "worktree_create", namespace: "worktree" },
  { id: "worktree_other_tool", name: "worktree_other_tool", namespace: "worktree-other" },
  { id: "session-files_status", name: "session_files_status", namespace: "session-files" },
  { id: "skill", name: "skill" },
  { id: "mcp-profiles_list", name: "mcp_profiles_list", namespace: "mcp-profiles" },
  { id: "lsp", name: "lsp" },
  { id: "effort_set", name: "effort_set" },
  { id: "automation_schedule", name: "automation_schedule", namespace: "automation" },
  { id: "desktop_window_a11y", name: "window_a11y", namespace: "desktop" },
  { id: "screenshot_capture", name: "capture", namespace: "screenshot" },
  { id: "operator_click", name: "click", namespace: "operator" },
  { id: "local-capability", name: "local-capability" },
  { id: "unrelated_tool", name: "unrelated_tool", namespace: "other" },
]

describe("HARD_DENYLIST", () => {
  it("contains exactly the 11 non-overridable built-in and loop tool names", () => {
    expect([...HARD_DENYLIST].sort()).toEqual([...DENYLIST_NAMES].sort())
    expect(HARD_DENYLIST.has("shell")).toBe(false)
  })

  it.each(DENYLIST_NAMES)("blocks %s when matched by id or name", (name) => {
    expect(isHardDenylisted({ id: name, name: "safe_alias" })).toBe(true)
    expect(isHardDenylisted({ id: `ns_${name}`, name })).toBe(true)
  })

  it("does not block non-denylisted tools", () => {
    expect(isHardDenylisted({ id: "subagent", name: "subagent" })).toBe(false)
    expect(isHardDenylisted({ id: "shell", name: "shell" })).toBe(false)
    expect(isHardDenylisted({ id: "worktree_status", name: "status" })).toBe(false)
    expect(isHardDenylisted({ id: "local-capability", name: "local-capability" })).toBe(false)
  })
})

describe("ALLOWLIST_PRESETS and expandAllowlistTokens", () => {
  it("defines preset:coding, preset:gui, and preset:v1 as their deduplicated union", () => {
    expect(ALLOWLIST_PRESETS["preset:coding"]).toEqual(CODING_TOKENS)
    expect(ALLOWLIST_PRESETS["preset:gui"]).toEqual(GUI_TOKENS)
    expect(ALLOWLIST_PRESETS["preset:v1"]).toEqual([...CODING_TOKENS, ...GUI_TOKENS])
  })

  it("expands presets, trims entries, drops empties, and deduplicates in deterministic order", () => {
    const expanded = expandAllowlistTokens([
      "  ",
      "preset:coding",
      "subagent",
      " preset:gui ",
      "local-capability",
      "",
      "local-capability",
    ])
    expect(expanded).toEqual([...CODING_TOKENS, ...GUI_TOKENS, "local-capability"])
  })

  it("does not expand prototype property names", () => {
    expect(expandAllowlistTokens(["toString", "__proto__", "constructor"])).toEqual([
      "toString",
      "__proto__",
      "constructor",
    ])
  })
})

describe("empty allowlist (I3)", () => {
  it("returns false for every tool and [] from filterExposedTools", () => {
    expect(isToolAllowlisted({ id: "subagent", name: "subagent" }, [])).toBe(false)
    expect(isToolAllowlisted({ id: "local-capability", name: "local-capability" }, ["  ", ""])).toBe(false)
    expect(filterExposedTools(SAMPLE_TOOLS, [])).toEqual([])
    expect(filterExposedTools(SAMPLE_TOOLS, ["", "   "])).toEqual([])
  })
})

describe("preset matching", () => {
  it("preset:coding matches coding tools and excludes GUI and unrelated tools", () => {
    const ids = filterExposedTools(SAMPLE_TOOLS, ["preset:coding"]).map((tool) => tool.id)
    expect(ids).toEqual([
      "subagent",
      "shell",
      "worktree_worktree_status",
      "worktree_worktree_create",
      "session-files_status",
      "skill",
      "mcp-profiles_list",
      "lsp",
      "effort_set",
      "automation_schedule",
    ])
    expect(ALLOWLIST_PRESETS["preset:coding"]).toContain("shell")
    expect(ALLOWLIST_PRESETS["preset:v1"]).toContain("shell")
  })

  it("preset:gui matches desktop:*, screenshot:*, and operator:* only", () => {
    const ids = filterExposedTools(SAMPLE_TOOLS, ["preset:gui"]).map((tool) => tool.id)
    expect(ids).toEqual([
      "desktop_window_a11y",
      "screenshot_capture",
      "operator_click",
    ])
  })

  it("preset:v1 matches the union of preset:coding and preset:gui preserving input order", () => {
    const v1Ids = filterExposedTools(SAMPLE_TOOLS, ["preset:v1"]).map((tool) => tool.id)
    const codingSet = new Set(filterExposedTools(SAMPLE_TOOLS, ["preset:coding"]).map((t) => t.id))
    const guiSet = new Set(filterExposedTools(SAMPLE_TOOLS, ["preset:gui"]).map((t) => t.id))
    const expectedIds = SAMPLE_TOOLS.filter(
      (tool) => codingSet.has(tool.id) || guiSet.has(tool.id),
    ).map((tool) => tool.id)
    expect(v1Ids).toEqual(expectedIds)
  })
})

describe("wildcard and exact matching", () => {
  it("worktree:* matches namespace worktree and ignores worktree-other or unrelated tools", () => {
    const ids = filterExposedTools(SAMPLE_TOOLS, ["worktree:*"]).map((tool) => tool.id)
    expect(ids).toEqual([
      "worktree_worktree_status",
      "worktree_worktree_create",
    ])
    expect(
      isToolAllowlisted(
        { id: "worktree_status", name: "worktree_status" },
        ["worktree:*"],
      ),
    ).toBe(false)
    expect(
      isToolAllowlisted(
        { id: "empty_ns", name: "empty_ns", namespace: "" },
        [":*"],
      ),
    ).toBe(false)
  })

  it("matches exact tool.id, unambiguous tool.name, and local capability local-capability", () => {
    expect(
      isToolAllowlisted(
        { id: "worktree_worktree_status", name: "worktree_status", namespace: "worktree" },
        ["worktree_worktree_status"],
      ),
    ).toBe(true)
    expect(
      isToolAllowlisted(
        { id: "worktree_worktree_status", name: "worktree_status", namespace: "worktree" },
        ["worktree_status"],
      ),
    ).toBe(true)
    expect(
      isToolAllowlisted(
        { id: "local-capability", name: "local-capability" },
        ["local-capability"],
      ),
    ).toBe(true)
    expect(
      filterExposedTools(SAMPLE_TOOLS, ["local-capability", "worktree_status"]).map((t) => t.id),
    ).toEqual(["worktree_worktree_status", "local-capability"])
  })

  it("does not match ambiguous tool.name in filterExposedTools unless matched by id or wildcard", () => {
    const ambiguousTools: readonly ExposeToolDescriptor[] = [
      { id: "worktree_status", name: "status", namespace: "worktree" },
      { id: "session_status", name: "status", namespace: "session-files" },
    ]
    expect(filterExposedTools(ambiguousTools, ["status"])).toEqual([])
    expect(filterExposedTools(ambiguousTools, ["worktree_status"]).map((t) => t.id)).toEqual([
      "worktree_status",
    ])
    expect(filterExposedTools(ambiguousTools, ["worktree:*"]).map((t) => t.id)).toEqual([
      "worktree_status",
    ])
  })

  it("ignores uninstalled allowlisted tools silently without errors", () => {
    const withoutLsp = SAMPLE_TOOLS.filter((tool) => tool.id !== "lsp")
    expect(filterExposedTools(withoutLsp, ["lsp", "nonexistent:*", "missing_tool"])).toEqual([])
    expect(filterExposedTools(withoutLsp, ["lsp", "subagent"]).map((t) => t.id)).toEqual(["subagent"])
  })
})

describe("hard denylist overrides explicit tokens, wildcards, and presets", () => {
  it.each(DENYLIST_NAMES)("blocks %s even when explicitly listed", (name) => {
    const byId: ExposeToolDescriptor = { id: name, name: "custom_alias" }
    const byName: ExposeToolDescriptor = { id: `custom_${name}`, name }
    expect(isToolAllowlisted(byId, [name])).toBe(false)
    expect(isToolAllowlisted(byName, [name, `custom_${name}`])).toBe(false)
    expect(filterExposedTools([byId, byName], [name, `custom_${name}`])).toEqual([])
  })

  it.each(DENYLIST_NAMES)("blocks %s even when matched by namespace wildcard or preset:v1", (name) => {
    const toolInWorktreeById: ExposeToolDescriptor = {
      id: name,
      name: "safe_alias",
      namespace: "worktree",
    }
    const toolInWorktreeByName: ExposeToolDescriptor = {
      id: `worktree_${name}`,
      name,
      namespace: "worktree",
    }
    expect(isToolAllowlisted(toolInWorktreeById, ["worktree:*"])).toBe(false)
    expect(isToolAllowlisted(toolInWorktreeByName, ["worktree:*"])).toBe(false)
    expect(isToolAllowlisted(toolInWorktreeById, ["preset:v1"])).toBe(false)
    expect(isToolAllowlisted(toolInWorktreeByName, ["preset:v1"])).toBe(false)
    expect(
      filterExposedTools([toolInWorktreeById, toolInWorktreeByName], ["preset:v1", "worktree:*"]),
    ).toEqual([])
  })
})
