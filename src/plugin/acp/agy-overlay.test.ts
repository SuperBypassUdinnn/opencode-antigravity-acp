// Purpose: invariant tests for the agy overlay: no personal workspace leaks or SDD workflow jargon in the public system text.
// Data & Logic Flow: assert AGY_OVERLAY_TEXT and buildAgyOverlay variants exclude forbidden literals while retaining routing semantics.
// Key Components: AGY_OVERLAY_TEXT, buildAgyOverlay

import { describe, expect, it } from "vitest"

import { AGY_OVERLAY_TEXT, buildAgyOverlay } from "./agy-overlay"

const FORBIDDEN = ["test-gate", "/tmp/opencode", "SDD", "two-axis code-review"]

function assertNoForbidden(text: string, label: string): void {
  for (const token of FORBIDDEN) {
    expect(text).not.toContain(token)
  }
}

describe("agy overlay public-release hygiene", () => {
  it("AGY_OVERLAY_TEXT contains no test-gate, /tmp/opencode, SDD, or two-axis code-review", () => {
    assertNoForbidden(AGY_OVERLAY_TEXT, "AGY_OVERLAY_TEXT")
  })

  it("buildAgyOverlay() default (Mode B) contains no forbidden literals", () => {
    assertNoForbidden(buildAgyOverlay(), "buildAgyOverlay() Mode B")
  })

  it("buildAgyOverlay({ subagentBridged: true }) Mode A contains no forbidden literals", () => {
    assertNoForbidden(buildAgyOverlay({ subagentBridged: true }), "buildAgyOverlay() Mode A")
  })

  it("buildAgyOverlay({ subagentBridged: true, shellBridged: true }) contains no forbidden literals", () => {
    assertNoForbidden(buildAgyOverlay({ subagentBridged: true, shellBridged: true }), "buildAgyOverlay() Mode A bridged shell")
  })

  it("Mode A retains the subagent delegation routing semantics", () => {
    const text = buildAgyOverlay({ subagentBridged: true })
    expect(text).toContain('ServerName="opencode-tools"')
    expect(text).toContain('ToolName="subagent"')
    expect(text).toContain("<background-result kind=\"subagent\">")
    expect(text).toContain("{ agent, description, prompt, sessionID? }")
  })

  it("Mode B is worker-only and permits bounded read-only invoke_subagent", () => {
    const text = buildAgyOverlay()
    expect(text).toContain("You are a worker: OpenCode drives the session.")
    expect(text).toContain("invoke_subagent")
    expect(text).toContain("bounded read-only work")
  })
})
