// Purpose: Tests acpModelLimits: advertises the compaction plan window as context limit plus a model-specific output limit.
// Data & Logic Flow: acpModelLimits reads the plan advertisedWindow as context and the base-window output (64k fallback), never advertising context above the plan window.
// Key Components: acpModelLimits, AcpModelLimits, per-model output defaults, fallback window.

import { describe, expect, it } from "vitest"
import { acpModelLimits, type AcpModelLimits } from "./model-limits"

const plan = {
  envValue: "85%",
  advertisedWindow: 891_289,
  triggerTokens: 825_753,
}

describe("acpModelLimits", () => {
  it("advertises the compaction plan's advertisedWindow as the context limit", () => {
    expect(acpModelLimits("gemini-4-hydrogen-high", plan)).toEqual<AcpModelLimits>({
      context: 891_289,
      output: 262_144,
    })
    expect(acpModelLimits("claude-opus-5-5-medium", plan)).toEqual<AcpModelLimits>({
      context: 891_289,
      output: 64_000,
    })
  })

  it("advertises a different plan window per model", () => {
    expect(acpModelLimits("gemini-4-neon-high", { ...plan, advertisedWindow: 500_000 }).context).toBe(500_000)
    expect(acpModelLimits("claude-sonnet-5-5-high", { ...plan, advertisedWindow: 100_000 }).context).toBe(100_000)
  })

  it("uses the fallback output for a model with no ACP base window", () => {
    expect(acpModelLimits("does-not-exist", plan)).toEqual<AcpModelLimits>({
      context: 891_289,
      output: 64_000,
    })
  })

  it("never advertises a context above the advertised window", () => {
    const limits = acpModelLimits("gemini-4-neon-high", { ...plan, advertisedWindow: 100_000 })
    expect(limits.context).toBe(100_000)
    expect(limits.context).toBeLessThanOrEqual(1_048_576)
  })
})
