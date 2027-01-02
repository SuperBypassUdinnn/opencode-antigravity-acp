// Purpose: Unit tests for the bridge MCP transport planning helper: native
// pass-through, bridge full/partial host API, tools-only degradation, session
// tool fail-closed, exposure-off server start, and input immutability.
// Data & Logic Flow: planBridge is pure; each case builds an input, runs the
// planner, and asserts the plan shape plus diagnostics without secrets.
// Key Components: planBridge, BridgePlanInput, BridgePlan

import { describe, expect, it } from "vitest"

import { planBridge, type BridgePlanInput } from "./bridge-plan"

function bridgeInput(overrides: Partial<BridgePlanInput>): BridgePlanInput {
  return {
    transport: "bridge",
    toolExposeEnabled: false,
    allowlist: [],
    sessionToolAvailable: true,
    mcpHost: { available: true, missing: [] },
    ...overrides,
  }
}

function nativeInput(overrides: Partial<BridgePlanInput>): BridgePlanInput {
  return bridgeInput({ transport: "native", ...overrides })
}

describe("planBridge native mode", () => {
  it("starts the server only when exposure is on, allowlist non-empty, and session tool available", () => {
    const plan = planBridge(nativeInput({ toolExposeEnabled: true, allowlist: ["local-capability"], sessionToolAvailable: true }))
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual(["local-capability"])
    expect(plan.mcpSurfaces).toBeUndefined()
    expect(plan.degraded).toBe(false)
    expect(plan.missingHostApis).toEqual([])
    expect(plan.failClosedReason).toBeUndefined()
    expect(plan.diagnostics).toEqual([])
  })

  it("does not start when exposure is off", () => {
    const plan = planBridge(nativeInput({ toolExposeEnabled: false, allowlist: ["local-capability"], sessionToolAvailable: true }))
    expect(plan.startServer).toBe(false)
    expect(plan.diagnostics).toEqual([])
  })

  it("does not start with an empty allowlist", () => {
    const plan = planBridge(nativeInput({ toolExposeEnabled: true, allowlist: [], sessionToolAvailable: true }))
    expect(plan.startServer).toBe(false)
  })

  it("does not start without the session tool API", () => {
    const plan = planBridge(nativeInput({ toolExposeEnabled: true, allowlist: ["local-capability"], sessionToolAvailable: false }))
    expect(plan.startServer).toBe(false)
  })

  it("copies the allowlist instead of mutating the input", () => {
    const allowlist = ["local-capability"]
    const input = nativeInput({ toolExposeEnabled: true, allowlist, sessionToolAvailable: true })
    planBridge(input)
    expect(input.allowlist).toEqual(["local-capability"])
  })
})

describe("planBridge bridge mode", () => {
  it("starts the server with full host APIs even without acp_tool_expose", () => {
    const plan = planBridge(bridgeInput({}))
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual([])
    expect(plan.mcpSurfaces).toEqual(["tools", "resources", "prompts"])
    expect(plan.degraded).toBe(false)
    expect(plan.missingHostApis).toEqual([])
    expect(plan.failClosedReason).toBeUndefined()
    expect(plan.diagnostics).toEqual([])
  })

  it("uses the configured allowlist when exposure is on", () => {
    const plan = planBridge(bridgeInput({ toolExposeEnabled: true, allowlist: ["subagent", "shell"] }))
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual(["subagent", "shell"])
    expect(plan.mcpSurfaces).toEqual(["tools", "resources", "prompts"])
    expect(plan.degraded).toBe(false)
  })

  it("degrades to tools-only when the host lacks resources/prompts APIs", () => {
    const plan = planBridge(bridgeInput({ mcpHost: { available: false, missing: ["resources", "readResource", "prompts", "prompt"] } }))
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual([])
    expect(plan.mcpSurfaces).toEqual(["tools"])
    expect(plan.degraded).toBe(true)
    expect(plan.missingHostApis).toEqual(["resources", "readResource", "prompts", "prompt"])
    expect(plan.failClosedReason).toBeUndefined()
    expect(plan.diagnostics).toHaveLength(1)
    const diag = plan.diagnostics[0]!
    expect(diag.level).toBe("warn")
    expect(diag.message).toContain("degrades to tools-only")
    expect(diag.fields).toMatchObject({ missing: ["resources", "readResource", "prompts", "prompt"] })
    expect(JSON.stringify(plan.diagnostics)).not.toContain("http")
    expect(JSON.stringify(plan.diagnostics)).not.toContain("token")
  })

  it("fails closed without the session tool API", () => {
    const plan = planBridge(bridgeInput({ sessionToolAvailable: false, mcpHost: { available: true, missing: [] } }))
    expect(plan.startServer).toBe(false)
    expect(plan.toolAllowlist).toEqual([])
    expect(plan.mcpSurfaces).toBeUndefined()
    expect(plan.degraded).toBe(false)
    expect(plan.missingHostApis).toEqual([])
    expect(plan.failClosedReason).toBe("missing_session_tool")
    expect(plan.diagnostics).toHaveLength(1)
    expect(plan.diagnostics[0]!.level).toBe("warn")
    expect(plan.diagnostics[0]!.message).toContain("ctx.session.tool.execute")
    expect(plan.diagnostics[0]!.message).toContain("ctx.session.tool.definitions")
    expect(plan.diagnostics[0]!.message).toContain("failing closed")
    expect(JSON.stringify(plan.diagnostics)).not.toContain("http")
  })

  it("still starts the server with exposure off and an empty allowlist", () => {
    const plan = planBridge(bridgeInput({ toolExposeEnabled: false, allowlist: [], sessionToolAvailable: true }))
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual([])
    expect(plan.mcpSurfaces).toEqual(["tools", "resources", "prompts"])
  })

  it("does not mutate the input arrays", () => {
    const allowlist = ["subagent"]
    const missing = ["resources"]
    const input = bridgeInput({ toolExposeEnabled: true, allowlist, mcpHost: { available: false, missing } })
    planBridge(input)
    expect(input.allowlist).toEqual(["subagent"])
    expect(input.mcpHost.missing).toEqual(["resources"])
  })
})

describe("planBridge auto transport resolution", () => {
  function autoInput(overrides: Partial<BridgePlanInput>): BridgePlanInput {
    return bridgeInput({ transport: "auto", ...overrides })
  }

  it("resolves auto to bridge and starts the server when the session tool API is available", () => {
    const plan = planBridge(autoInput({}))
    expect(plan.effectiveTransport).toBe("bridge")
    expect(plan.startServer).toBe(true)
    expect(plan.failClosedReason).toBeUndefined()
  })

  it("resolves auto to native when the session tool API is absent", () => {
    const plan = planBridge(autoInput({ sessionToolAvailable: false }))
    expect(plan.effectiveTransport).toBe("native")
    expect(plan.startServer).toBe(false)
    expect(plan.failClosedReason).toBeUndefined()
  })

  it("does not fall back to native MCP when explicit bridge lacks the session tool API", () => {
    const plan = planBridge(bridgeInput({ sessionToolAvailable: false }))
    expect(plan.effectiveTransport).toBe("bridge")
    expect(plan.startServer).toBe(false)
    expect(plan.failClosedReason).toBe("missing_session_tool")
  })

  it("keeps explicit native as native regardless of session tool availability", () => {
    const plan = planBridge(nativeInput({ sessionToolAvailable: true }))
    expect(plan.effectiveTransport).toBe("native")
    expect(plan.failClosedReason).toBeUndefined()
  })
})

describe("planBridge stock upstream round-trip bridge (sessionToolAvailable: false)", () => {
  function stockInput(overrides: Partial<BridgePlanInput>): BridgePlanInput {
    return bridgeInput({
      transport: "bridge",
      sessionToolAvailable: false,
      roundTripBridgeAvailable: true,
      ...overrides,
    })
  }

  it("resolves auto to native on stock upstream even when the round-trip bridge is available", () => {
    const plan = planBridge(
      stockInput({ transport: "auto", toolExposeEnabled: true, allowlist: ["subagent", "shell"] }),
    )
    expect(plan.effectiveTransport).toBe("native")
    // hasBridgeExecution is true via roundTripBridgeAvailable, so the server starts.
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual(["subagent", "shell"])
    expect(plan.mcpSurfaces).toBeUndefined()
    expect(plan.degraded).toBe(false)
    expect(plan.failClosedReason).toBeUndefined()
    expect(plan.diagnostics).toEqual([])
  })

  it("resolves auto to native and does not start without exposure + allowlist on stock upstream", () => {
    const plan = planBridge(stockInput({ transport: "auto" }))
    expect(plan.effectiveTransport).toBe("native")
    expect(plan.startServer).toBe(false)
    expect(plan.failClosedReason).toBeUndefined()
  })

  it("explicit bridge starts in tools-only degraded mode on stock upstream", () => {
    const plan = planBridge(stockInput({}))
    expect(plan.effectiveTransport).toBe("bridge")
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual([])
    expect(plan.mcpSurfaces).toEqual(["tools"])
    expect(plan.degraded).toBe(true)
    expect(plan.failClosedReason).toBeUndefined()
    expect(plan.missingHostApis).toEqual([])
    expect(plan.diagnostics).toHaveLength(1)
    const diag = plan.diagnostics[0]!
    expect(diag.level).toBe("warn")
    expect(diag.message).toContain("degrades to tools-only")
    expect(diag.fields).toMatchObject({ missing: [] })
  })

  it("explicit bridge with exposure on uses the allowlist in degraded tools-only mode", () => {
    const plan = planBridge(stockInput({ toolExposeEnabled: true, allowlist: ["subagent"] }))
    expect(plan.startServer).toBe(true)
    expect(plan.toolAllowlist).toEqual(["subagent"])
    expect(plan.mcpSurfaces).toEqual(["tools"])
    expect(plan.degraded).toBe(true)
    expect(plan.failClosedReason).toBeUndefined()
  })

  it("explicit bridge fails closed with missing_session_tool when neither session tool nor round-trip bridge is available", () => {
    const plan = planBridge(
      bridgeInput({ sessionToolAvailable: false, roundTripBridgeAvailable: false, mcpHost: { available: true, missing: [] } }),
    )
    expect(plan.effectiveTransport).toBe("bridge")
    expect(plan.startServer).toBe(false)
    expect(plan.toolAllowlist).toEqual([])
    expect(plan.failClosedReason).toBe("missing_session_tool")
    expect(plan.diagnostics).toHaveLength(1)
    expect(plan.diagnostics[0]!.message).toContain("ctx.session.tool.execute")
    expect(plan.diagnostics[0]!.message).toContain("failing closed")
  })

  it("explicit bridge fails closed with missing_session_tool even when mcpHost reports resources/prompts available", () => {
    const plan = planBridge(
      bridgeInput({ sessionToolAvailable: false, roundTripBridgeAvailable: false, mcpHost: { available: true, missing: [] } }),
    )
    expect(plan.mcpSurfaces).toBeUndefined()
    expect(plan.degraded).toBe(false)
  })

  it("does not mutate the input", () => {
    const input = stockInput({ toolExposeEnabled: true, allowlist: ["subagent"] })
    planBridge(input)
    expect(input.sessionToolAvailable).toBe(false)
    expect(input.roundTripBridgeAvailable).toBe(true)
    expect(input.allowlist).toEqual(["subagent"])
  })
})
