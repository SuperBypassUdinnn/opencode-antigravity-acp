// Purpose: Tests acpBaseModelWindow and acpModelLimits: per-family base windows capped by the compaction plan window.
// Data & Logic Flow: acpBaseModelWindow returns gemini-4 (1M/256k), helium (1M/64k), claude (200k/64k) windows or undefined; acpModelLimits caps context at the plan window with family output.
// Key Components: acpBaseModelWindow, acpModelLimits, AcpModelWindow, AcpModelLimits, fallback output.

import { describe, expect, it } from "vitest"
import { acpModelLimits, type AcpModelLimits, acpBaseModelWindow, type AcpModelWindow } from "./model-windows"

describe("acpBaseModelWindow", () => {
  it("returns the base window for a tiered gemini-4-neon id", () => {
    expect(acpBaseModelWindow("gemini-4-neon-high")).toEqual({ context: 1_048_576, output: 262_144 })
    expect(acpBaseModelWindow("gemini-4-neon-low")).toEqual({ context: 1_048_576, output: 262_144 })
  })

  it("returns the base window for a tiered gemini-4-hydrogen id", () => {
    expect(acpBaseModelWindow("gemini-4-hydrogen-xhigh")).toEqual({ context: 1_048_576, output: 262_144 })
  })

  it("returns the base window for a tiered gemini-helium id", () => {
    expect(acpBaseModelWindow("gemini-helium-low")).toEqual({ context: 1_048_576, output: 65_536 })
    expect(acpBaseModelWindow("gemini-helium-xhigh")).toEqual({ context: 1_048_576, output: 65_536 })
  })

  it("returns the base window for claude 5.5 models", () => {
    expect(acpBaseModelWindow("claude-opus-5-5-medium")).toEqual({ context: 200_000, output: 64_000 })
    expect(acpBaseModelWindow("claude-sonnet-5-5-high")).toEqual({ context: 200_000, output: 64_000 })
  })

  it("returns undefined for a model with no ACP base window", () => {
    expect(acpBaseModelWindow("gemini-pro-orchestrator-neon")).toBeUndefined()
    expect(acpBaseModelWindow("does-not-exist")).toBeUndefined()
  })
})

describe("acpModelLimits", () => {
  const plan: { envValue?: string; advertisedWindow: number; triggerTokens: number; diagnostic?: string } = {
    envValue: "85%",
    advertisedWindow: 891_289,
    triggerTokens: 825_753,
  }

  it("advertises the plan's advertisedWindow as the context limit", () => {
    const limits = acpModelLimits("gemini-4-neon-high", plan)
    expect(limits.context).toBe(891_289)
    expect(limits.output).toBe(262_144)
  })

  it("advertises the plan window for claude models with their own output", () => {
    const limits = acpModelLimits("claude-opus-5-5-medium", { ...plan, advertisedWindow: 170_000 })
    expect(limits.context).toBe(170_000)
    expect(limits.output).toBe(64_000)
  })

  it("advertises the plan window for helium with its own output", () => {
    const limits = acpModelLimits("gemini-helium-xhigh", plan)
    expect(limits.context).toBe(891_289)
    expect(limits.output).toBe(65_536)
  })

  it("uses the fallback output for a model with no base window", () => {
    const limits = acpModelLimits("does-not-exist", plan)
    expect(limits.context).toBe(891_289)
    expect(limits.output).toBe(64_000)
  })

  it("never advertises a context above the plan window", () => {
    const limits: AcpModelLimits = acpModelLimits("gemini-4-neon-high", { ...plan, advertisedWindow: 500_000 })
    expect(limits.context).toBe(500_000)
    expect(limits.context).toBeLessThanOrEqual(1_048_576)
  })
})
