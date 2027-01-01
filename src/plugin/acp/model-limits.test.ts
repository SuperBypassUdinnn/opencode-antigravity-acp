// Purpose: Tests acpModelLimits: advertises the compaction plan window as context limit plus a model-specific output limit.
// Data & Logic Flow: acpModelLimits reads the plan advertisedWindow as context and the base-window output (64k fallback), never advertising context above the plan window.
// Key Components: acpModelLimits, AcpModelLimits, per-model output defaults, fallback window.

import { describe, expect, it } from "vitest"
import { acpModelLimits, type AcpModelLimits } from "./model-limits"

describe("acpModelLimits", () => {
  it("advertises the full base context window and output limit per model", () => {
    expect(acpModelLimits("gemini-4-hydrogen-high")).toEqual<AcpModelLimits>({
      context: 1_048_576,
      output: 262_144,
    })
    expect(acpModelLimits("gemini-4-neon-high")).toEqual<AcpModelLimits>({
      context: 1_048_576,
      output: 262_144,
    })
    expect(acpModelLimits("claude-opus-5-5-medium")).toEqual<AcpModelLimits>({
      context: 1_000_000,
      output: 64_000,
    })
  })

  it("uses the fallback window for a model with no ACP base window", () => {
    expect(acpModelLimits("does-not-exist")).toEqual<AcpModelLimits>({
      context: 200_000,
      output: 64_000,
    })
  })
})
