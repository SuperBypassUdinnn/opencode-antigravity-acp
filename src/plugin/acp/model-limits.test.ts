import { describe, expect, it } from "vitest"
import { OPENCODE_V2_MODEL_DEFINITIONS } from "../config/models-v2"
import { acpModelLimits, acpNativeModelKey } from "./model-limits"

describe("acpNativeModelKey", () => {
  it("maps tier-suffixed ACP IDs to their native definition key", () => {
    expect(acpNativeModelKey("gemini-4-hydrogen-high")).toBe("antigravity-gemini-4-hydrogen")
    expect(acpNativeModelKey("claude-opus-5-5-medium")).toBe("antigravity-claude-opus-5-5")
  })

  it("keeps non-tiered IDs under the native prefix", () => {
    expect(acpNativeModelKey("gemini-pro-orchestrator-neon")).toBe("antigravity-gemini-pro-orchestrator-neon")
    expect(acpNativeModelKey("gemini-pro-orchestrator")).toBe("antigravity-gemini-pro-orchestrator")
  })
})

describe("acpModelLimits", () => {
  it("returns the limit of the matching native definition", () => {
    expect(acpModelLimits("gemini-4-hydrogen-high", OPENCODE_V2_MODEL_DEFINITIONS)).toEqual({
      context: 1048576,
      output: 262144,
    })
    expect(acpModelLimits("claude-opus-5-5-medium", OPENCODE_V2_MODEL_DEFINITIONS)).toEqual({
      context: 200000,
      output: 64000,
    })
  })

  it("falls back to the native fallback limit for unknown models", () => {
    expect(acpModelLimits("gemini-pro-orchestrator-neon", OPENCODE_V2_MODEL_DEFINITIONS)).toEqual({
      context: 200000,
      output: 64000,
    })
    expect(acpModelLimits("does-not-exist", OPENCODE_V2_MODEL_DEFINITIONS)).toEqual({
      context: 200000,
      output: 64000,
    })
  })
})
