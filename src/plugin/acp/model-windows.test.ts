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
    expect(acpBaseModelWindow("claude-opus-5-5-medium")).toEqual({ context: 1_000_000, output: 64_000 })
    expect(acpBaseModelWindow("claude-sonnet-5-5-high")).toEqual({ context: 1_000_000, output: 64_000 })
  })

  it("returns undefined for a model with no ACP base window", () => {
    expect(acpBaseModelWindow("gemini-pro-orchestrator-neon")).toBeUndefined()
    expect(acpBaseModelWindow("does-not-exist")).toBeUndefined()
  })
})

describe("acpModelLimits", () => {
  it("advertises the full base context window and model output", () => {
    const limits = acpModelLimits("gemini-4-neon-high")
    expect(limits.context).toBe(1_048_576)
    expect(limits.output).toBe(262_144)
  })

  it("advertises the full context window for claude models with their own output", () => {
    const limits = acpModelLimits("claude-opus-5-5-medium")
    expect(limits.context).toBe(1_000_000)
    expect(limits.output).toBe(64_000)
  })

  it("advertises the full context window for helium with its own output", () => {
    const limits = acpModelLimits("gemini-helium-xhigh")
    expect(limits.context).toBe(1_048_576)
    expect(limits.output).toBe(65_536)
  })

  it("uses the fallback context and output for a model with no base window", () => {
    const limits: AcpModelLimits = acpModelLimits("does-not-exist")
    expect(limits.context).toBe(200_000)
    expect(limits.output).toBe(64_000)
  })
})
