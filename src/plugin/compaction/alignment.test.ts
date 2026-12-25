// Purpose: Unit tests for src/plugin/compaction/alignment.ts covering the S3 alignment constants and deriveCompactionPlan invariants.
// Data & Logic Flow: vitest suites import constants and deriveCompactionPlan from ./alignment and assert triggerTokens <= advertisedWindow <= modelWindow, fallback behavior, clamping, and the CompactionPlan type shape.
// Key Components: AGY_DEFAULT_COMPACTION_TOKENS, AGY_DEFAULT_COMPACTION_MARGIN_TOKENS, OPENCODE_COMPACTION_RATIO, OVERRIDE_CHANGES_THRESHOLD, CompactionPlan, deriveCompactionPlan, PlanShape

import { describe, expect, it } from "vitest"
import {
  AGY_DEFAULT_COMPACTION_MARGIN_TOKENS,
  AGY_DEFAULT_COMPACTION_TOKENS,
  OPENCODE_COMPACTION_RATIO,
  OVERRIDE_CHANGES_THRESHOLD,
  type CompactionPlan,
  deriveCompactionPlan,
} from "./alignment"

describe("S3 alignment constants", () => {
  it("pins the S3-measured compaction constants", () => {
    expect(OVERRIDE_CHANGES_THRESHOLD).toBe(true)
    expect(AGY_DEFAULT_COMPACTION_TOKENS).toBe(891_289)
    expect(AGY_DEFAULT_COMPACTION_MARGIN_TOKENS).toBe(65_536)
    expect(OPENCODE_COMPACTION_RATIO).toBe(0.85)
  })

  it("derives the default from 85% of the 1M gemini-4-neon window", () => {
    expect(Math.floor(1_048_576 * OPENCODE_COMPACTION_RATIO)).toBe(891_289)
  })
})

describe("deriveCompactionPlan", () => {
  const modelWindow = 1_048_576

  it("applies an effective 85% override: env sent, advertised window and trigger derived", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "85%" })
    expect(plan.envValue).toBe("85%")
    expect(plan.advertisedWindow).toBe(891_289)
    expect(plan.triggerTokens).toBe(891_289 - 65_536)
  })

  it("guarantees triggerTokens <= advertisedWindow <= modelWindow for the override", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "85%" })
    expect(plan.triggerTokens).toBeLessThanOrEqual(plan.advertisedWindow)
    expect(plan.advertisedWindow).toBeLessThanOrEqual(modelWindow)
  })

  it("applies a 50% override with the same invariant", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "50%" })
    expect(plan.envValue).toBe("50%")
    expect(plan.advertisedWindow).toBe(524_288)
    expect(plan.triggerTokens).toBe(524_288 - 65_536)
    expect(plan.triggerTokens).toBeLessThanOrEqual(plan.advertisedWindow)
    expect(plan.advertisedWindow).toBeLessThanOrEqual(modelWindow)
  })

  it("applies an absolute token override below the window", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "200K" })
    expect(plan.envValue).toBe("200K")
    expect(plan.advertisedWindow).toBe(204800)
    expect(plan.triggerTokens).toBe(204800 - 65_536)
  })

  it("falls back to the derived default 85% when no override is configured", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "" })
    expect(plan.envValue).toBeUndefined()
    expect(plan.advertisedWindow).toBe(AGY_DEFAULT_COMPACTION_TOKENS)
    expect(plan.triggerTokens).toBe(AGY_DEFAULT_COMPACTION_TOKENS - AGY_DEFAULT_COMPACTION_MARGIN_TOKENS)
  })

  it("falls back to the derived default when the override is invalid", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "99%" })
    expect(plan.envValue).toBeUndefined()
    expect(plan.advertisedWindow).toBe(AGY_DEFAULT_COMPACTION_TOKENS)
    expect(plan.diagnostic).toBeDefined()
  })

  it("falls back to the derived default when the override exceeds the model window", () => {
    const plan = deriveCompactionPlan({ modelWindow, overrideText: "2000000" })
    expect(plan.envValue).toBeUndefined()
    expect(plan.advertisedWindow).toBe(AGY_DEFAULT_COMPACTION_TOKENS)
    expect(plan.triggerTokens).toBe(AGY_DEFAULT_COMPACTION_TOKENS - AGY_DEFAULT_COMPACTION_MARGIN_TOKENS)
    expect(plan.diagnostic).toContain("exceeds")
    expect(plan.diagnostic).toContain("2000000")
  })

  it("clamps the advertised window to a smaller model window and keeps the invariant", () => {
    const plan = deriveCompactionPlan({ modelWindow: 200_000, overrideText: "85%" })
    expect(plan.advertisedWindow).toBe(170_000)
    expect(plan.triggerTokens).toBe(170_000 - 65_536)
    expect(plan.triggerTokens).toBeLessThanOrEqual(plan.advertisedWindow)
    expect(plan.advertisedWindow).toBeLessThanOrEqual(200_000)
  })

  it("clamps the default window to a small model window", () => {
    const plan = deriveCompactionPlan({ modelWindow: 100_000, overrideText: "" })
    expect(plan.advertisedWindow).toBe(85_000)
    expect(plan.triggerTokens).toBe(85_000 - 65_536)
    expect(plan.triggerTokens).toBeLessThanOrEqual(plan.advertisedWindow)
  })

  it("never produces a negative trigger", () => {
    const plan = deriveCompactionPlan({ modelWindow: 1000, overrideText: "" })
    expect(plan.triggerTokens).toBeGreaterThanOrEqual(0)
    expect(plan.triggerTokens).toBeLessThanOrEqual(plan.advertisedWindow)
  })

  it("uses an injected measured agy default threshold when provided", () => {
    const plan = deriveCompactionPlan({ modelWindow: 2_000_000, overrideText: "",  agyDefaultTokens: 1_700_000 })
    expect(plan.advertisedWindow).toBe(1_700_000)
    expect(plan.triggerTokens).toBe(1_700_000 - 65_536)
  })
})

/** CompactionPlan shape used by the alignment module. */
interface PlanShape {
  envValue?: string
  advertisedWindow: number
  triggerTokens: number
  diagnostic?: string
}

describe("CompactionPlan type", () => {
  it("admits a plan with no env and no diagnostic", () => {
    const plan: PlanShape = { advertisedWindow: 100, triggerTokens: 50 }
    expect(plan.envValue).toBeUndefined()
    expect(plan.diagnostic).toBeUndefined()
  })
})
