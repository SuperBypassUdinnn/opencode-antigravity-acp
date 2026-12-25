// Purpose: Tests groupAcpModelFamilies, acpVariantSettings, acpRepresentativeWireId: grouping tiered ACP models into variant families.
// Data & Logic Flow: tier-suffixed ids group into families; xhigh uses the budget sentinel, other tiers use thinkingLevel; the wire id picks high or the first tier.
// Key Components: groupAcpModelFamilies, acpVariantSettings, acpRepresentativeWireId, XHIGH_TIER_BUDGET, TIER_ORDER.

import { describe, expect, it } from "vitest"
import { ACP_STATIC_CATALOG } from "./catalog"
import { acpRepresentativeWireId, acpVariantSettings, groupAcpModelFamilies } from "./model-families"
import { XHIGH_TIER_BUDGET } from "../config/models"

describe("groupAcpModelFamilies", () => {
  it("groups tiered ACP catalog models into variant families", () => {
    const families = groupAcpModelFamilies(ACP_STATIC_CATALOG)
    expect(families).toEqual([
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon", tiers: ["low", "medium", "high", "xhigh"] },
      { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon", tiers: ["low", "medium", "high"] },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", tiers: ["low", "medium", "high", "xhigh"] },
      { modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "medium", "high", "xhigh"] },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5", tiers: ["low", "medium", "high"] },
      { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", tiers: ["low", "medium", "high"] },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", tiers: [] },
      { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", tiers: [] },
    ])
  })

  it("strips tier labels from family names and passes non-family names through", () => {
    const grouped = groupAcpModelFamilies([
      { modelId: "some-model-low", name: "Some Model (Low)" },
      { modelId: "some-model-high", name: "Some Model (High)" },
    ])
    expect(grouped).toEqual([{ modelId: "some-model", name: "Some Model", tiers: ["low", "high"] }])

    const alone = groupAcpModelFamilies([{ modelId: "odd-model-minimal", name: "Odd Model (Minimal)" }])
    expect(alone).toEqual([{ modelId: "odd-model-minimal", name: "Odd Model (Minimal)", tiers: [] }])
  })

  it("groups a synthetic tier only when its family has 2+ tiers", () => {
    const alone = groupAcpModelFamilies([{ modelId: "some-model-minimal", name: "Some Model (Minimal)" }])
    expect(alone).toEqual([{ modelId: "some-model-minimal", name: "Some Model (Minimal)", tiers: [] }])

    const grouped = groupAcpModelFamilies([
      { modelId: "some-model-minimal", name: "Some Model (Minimal)" },
      { modelId: "some-model-low", name: "Some Model (Low)" },
    ])
    expect(grouped).toEqual([{ modelId: "some-model", name: "Some Model", tiers: ["minimal", "low"] }])
  })
})

describe("acpVariantSettings", () => {
  it("rides the xhigh budget sentinel for xhigh", () => {
    expect(acpVariantSettings("xhigh")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingBudget: XHIGH_TIER_BUDGET },
    })
  })

  it("rides thinkingLevel for every other tier", () => {
    expect(acpVariantSettings("high")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "high" },
    })
  })
})

describe("acpRepresentativeWireId", () => {
  it("picks the high tier wire id when high is published", () => {
    expect(acpRepresentativeWireId({ modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", tiers: ["low", "medium", "high", "xhigh"] }))
      .toBe("gemini-4-hydrogen-high")
  })

  it("picks the first TIER_ORDER tier wire id when high is absent", () => {
    expect(acpRepresentativeWireId({ modelId: "some-family", name: "Some Family", tiers: ["minimal", "low"] }))
      .toBe("some-family-minimal")
  })

  it("returns the plain model id for non-family registrations", () => {
    expect(acpRepresentativeWireId({ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", tiers: [] }))
      .toBe("gemini-pro-orchestrator-neon")
  })
})
