// Purpose: Tests ACP_STATIC_CATALOG and mergeCatalog: 23 probe-observed models, discovered preferred over cached over static.
// Data & Logic Flow: the catalog asserts the exact probe model id set; mergeCatalog returns discovered, falls back to cached, then static, then empty.
// Key Components: ACP_STATIC_CATALOG, mergeCatalog, model-id assertions.

import { describe, expect, it } from "vitest"

import { ACP_STATIC_CATALOG, mergeCatalog } from "./catalog"

describe("ACP_STATIC_CATALOG", () => {
  it("has exactly 23 probe-observed models", () => {
    expect(ACP_STATIC_CATALOG).toHaveLength(23)
  })

  it("lists every model id from the probe", () => {
    const ids = ACP_STATIC_CATALOG.map(m => m.modelId)
    expect(ids).toContain("gemini-4-neon-high")
    expect(ids).toContain("gemini-4-neon-xhigh")
    expect(ids).toContain("gemini-4-neon-medium")
    expect(ids).toContain("gemini-4-neon-low")
    expect(ids).toContain("gemini-4-carbon-medium")
    expect(ids).toContain("gemini-4-carbon-high")
    expect(ids).toContain("gemini-4-carbon-low")
    expect(ids).toContain("gemini-4-hydrogen-high")
    expect(ids).toContain("gemini-4-hydrogen-xhigh")
    expect(ids).toContain("gemini-4-hydrogen-medium")
    expect(ids).toContain("gemini-4-hydrogen-low")
    expect(ids).toContain("gemini-helium-low")
    expect(ids).toContain("gemini-helium-medium")
    expect(ids).toContain("gemini-helium-high")
    expect(ids).toContain("gemini-helium-xhigh")
    expect(ids).toContain("gemini-pro-orchestrator-neon")
    expect(ids).toContain("gemini-pro-orchestrator")
    expect(ids).not.toContain("gemini-pro-orchestrator-argon")
    expect(ids).toContain("claude-opus-5-5-low")
    expect(ids).toContain("claude-opus-5-5-medium")
    expect(ids).toContain("claude-opus-5-5-high")
    expect(ids).toContain("claude-sonnet-5-5-low")
    expect(ids).toContain("claude-sonnet-5-5-medium")
    expect(ids).toContain("claude-sonnet-5-5-high")
  })
})

describe("mergeCatalog", () => {
  it("discovered wins over cached", () => {
    const cached = [{ modelId: "cached-model", name: "Cached" }]
    const discovered = [{ modelId: "discovered-model", name: "Discovered" }]
    expect(mergeCatalog(cached, discovered)).toEqual(discovered)
  })

  it("falls back to cached when discovered is missing", () => {
    const cached = [{ modelId: "cached-model", name: "Cached" }]
    expect(mergeCatalog(cached, undefined)).toEqual(cached)
  })

  it("falls back to static when both are missing", () => {
    expect(mergeCatalog(undefined, undefined)).toEqual(ACP_STATIC_CATALOG)
  })

  it("falls back to static when both are empty", () => {
    expect(mergeCatalog([], [])).toEqual(ACP_STATIC_CATALOG)
  })
})
