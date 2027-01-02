// Purpose: Tests prompt token estimation and occupancy-derived turn usage resolution.
// Data & Logic Flow: Exercises estimatePromptTokens and resolveTurnUsage across occupancy, cache scaling, clamping, fallback, and sanitization cases.
// Key Components: PROMPT_CHARS_PER_TOKEN, PROMPT_TOKENS_PER_IMAGE, estimatePromptTokens, resolveTurnUsage.

import { describe, expect, it } from "vitest"
import { ACP_FALLBACK_WINDOW } from "./model-windows"
import type { GeminiContent } from "./session-map"
import {
  PROMPT_CHARS_PER_TOKEN,
  PROMPT_TOKENS_PER_IMAGE,
  clampOccupancyPromptTokens,
  diffStepUsage,
  estimatePromptTokens,
  hasUsageAdvanced,
  resolveTurnUsage,
} from "./turn-usage"
import type { AcpUsageTokens } from "./types"

const baseUsage: AcpUsageTokens = {
  inputTokens: 0, outputTokens: 21, thoughtTokens: 3,
  cachedReadTokens: 31, cachedWriteTokens: 7, totalTokens: 62,
}

describe("turn-usage", () => {
  it("estimates prompt tokens from text plus per-image allowance and excludes thought parts", () => {
    expect(PROMPT_CHARS_PER_TOKEN).toBe(4)
    expect(PROMPT_TOKENS_PER_IMAGE).toBe(258)
    const contents: GeminiContent[] = [
      { role: "user", parts: [
        { text: "abcd" },
        { inlineData: { mimeType: "image/png", data: "x".repeat(4000) } },
        { text: "ignored", thought: true },
      ] },
    ]
    expect(estimatePromptTokens("12345678", contents)).toBe(2 + 1 + 258)
    expect(estimatePromptTokens(undefined, [])).toBe(0)
  })

  it("counts non-image resource attachments (PDF) in estimatePromptTokens", () => {
    const contents: GeminiContent[] = [
      {
        role: "user",
        parts: [
          { text: "abcd" },
          { inlineData: { mimeType: "application/pdf", data: "x".repeat(4000) } },
        ],
      },
    ]
    expect(estimatePromptTokens(undefined, contents)).toBe(1 + 258)
  })

  it("derives prompt from occupancy and scales cache reads by result proportions", () => {
    expect(resolveTurnUsage({
      modelId: "gemini-helium-medium",
      occupancy: { used: 1000, size: 1_048_576 },
      promptEstimateTokens: 50,
      usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 30, cachedWriteTokens: 10, totalTokens: 999_999 },
    })).toEqual({ promptTokens: 1000, cachedContentTokens: 600, outputTokens: 5, thoughtTokens: 2, totalTokens: 1007 })
  })

  it("caps scaled cache read at prompt", () => {
    const out = resolveTurnUsage({
      modelId: "gemini-helium",
      occupancy: { used: 10, size: 1_048_576 },
      promptEstimateTokens: 0,
      usage: { inputTokens: 1, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 999, cachedWriteTokens: 1, totalTokens: 0 },
    })
    expect(out.cachedContentTokens).toBe(10)
    expect(out.cachedContentTokens).toBeLessThanOrEqual(out.promptTokens)
  })

  it("clamps occupancy to the base window and uses the fallback window for unknown models", () => {
    expect(resolveTurnUsage({ modelId: "gemini-helium-high", occupancy: { used: 2_000_000, size: 2_000_000 }, promptEstimateTokens: 0, usage: baseUsage }).promptTokens).toBe(1_048_576)
    expect(resolveTurnUsage({ modelId: "unknown-model", occupancy: { used: 500_000, size: 500_000 }, promptEstimateTokens: 0, usage: baseUsage }).promptTokens).toBe(ACP_FALLBACK_WINDOW.context)
  })

  it("falls back to the outbound estimate when occupancy is absent or unusable", () => {
    for (const occupancy of [
      undefined, { used: 0, size: 1_048_576 }, { used: Number.NaN, size: 1_048_576 },
      { used: Number.POSITIVE_INFINITY, size: 1_048_576 }, { used: -5, size: 1_048_576 },
    ]) {
      expect(resolveTurnUsage({ modelId: "gemini-helium-high", occupancy, promptEstimateTokens: 1234, usage: baseUsage }).promptTokens).toBe(1234)
    }
  })

  it("clamps the fallback estimate to the model window", () => {
    expect(resolveTurnUsage({ modelId: "unknown-model", occupancy: undefined, promptEstimateTokens: 500_000, usage: undefined }).promptTokens).toBe(200_000)
  })

  it("keeps prompt from occupancy or estimate and zeroes cache/output/thought when usage is missing", () => {
    expect(resolveTurnUsage({ modelId: "gemini-helium", occupancy: { used: 900, size: 1_048_576 }, promptEstimateTokens: 50, usage: undefined }))
      .toEqual({ promptTokens: 900, cachedContentTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 900 })
    expect(resolveTurnUsage({ modelId: "gemini-helium", occupancy: undefined, promptEstimateTokens: 50, usage: undefined }))
      .toEqual({ promptTokens: 50, cachedContentTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 50 })
  })

  it("scales cumulative multi-step output and thought totals to occupancy without spiking totalTokens", () => {
    const out = resolveTurnUsage({
      modelId: "gemini-helium-medium",
      occupancy: { used: 281_507, size: 1_048_576 },
      promptEstimateTokens: 100,
      usage: { inputTokens: 0, outputTokens: 39_420, thoughtTokens: 7_853, cachedReadTokens: 12_678_526, cachedWriteTokens: 0, totalTokens: 12_725_799 },
    })
    expect(out.totalTokens).toBe(281_507)
    expect(out.outputTokens).toBe(875)
    expect(out.thoughtTokens).toBe(174)
    expect(out.promptTokens).toBe(281_507 - 875 - 174)
    expect(out.cachedContentTokens).toBe(out.promptTokens)
  })

  it("uses exact final-step delta from lastStepUsage without double-counting thoughts or output included in used", () => {
    const step1: AcpUsageTokens = {
      inputTokens: 12_102, outputTokens: 322, thoughtTokens: 279,
      cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 12_424,
    }
    const step2: AcpUsageTokens = {
      inputTokens: 14_668, outputTokens: 377, thoughtTokens: 313,
      cachedReadTokens: 9_885, cachedWriteTokens: 0, totalTokens: 24_930,
    }
    expect(hasUsageAdvanced(step2, step1)).toBe(true)
    expect(hasUsageAdvanced(step2, step2)).toBe(false)

    const delta = diffStepUsage(step2, step1)
    expect(delta).toEqual({
      inputTokens: 2_566, outputTokens: 55, thoughtTokens: 34,
      cachedReadTokens: 9_885, cachedWriteTokens: 0, totalTokens: 12_506,
    })

    const out = resolveTurnUsage({
      modelId: "gemini-4-neon",
      occupancy: { used: 12_506, size: 1_048_576 },
      promptEstimateTokens: 100,
      usage: step2,
      lastStepUsage: delta,
    })
    expect(out).toEqual({
      promptTokens: 12_451,
      cachedContentTokens: 9_885,
      outputTokens: 21,
      thoughtTokens: 34,
      totalTokens: 12_506,
    })
  })

  it("treats non-monotonic turnUsage snapshots as already per-step in diffStepUsage", () => {
    const prev: AcpUsageTokens = {
      inputTokens: 12_102, outputTokens: 322, thoughtTokens: 279,
      cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 12_424,
    }
    const perStep: AcpUsageTokens = {
      inputTokens: 2_566, outputTokens: 55, thoughtTokens: 34,
      cachedReadTokens: 9_885, cachedWriteTokens: 0, totalTokens: 12_506,
    }
    expect(diffStepUsage(perStep, prev)).toEqual(perStep)
  })

  it("counts serialized tool parts and nested functionResponse images in estimatePromptTokens", () => {
    const contents: GeminiContent[] = [
      {
        role: "model",
        parts: [{ functionCall: { id: "c1", name: "read", args: { path: "a.ts" } } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c1",
              name: "read",
              response: { content: "ok" },
              parts: [{ inlineData: { mimeType: "image/png", data: "x".repeat(4000) } }],
            },
          },
        ],
      },
    ]
    const estimated = estimatePromptTokens(undefined, contents)
    expect(estimated).toBeGreaterThan(PROMPT_TOKENS_PER_IMAGE)
    expect(estimated).toBeLessThan(PROMPT_TOKENS_PER_IMAGE + 100)
  })

  it("clampOccupancyPromptTokens bounds positive occupancy to the model base window", () => {
    expect(clampOccupancyPromptTokens("gemini-helium-high", 400_000)).toBe(400_000)
    expect(clampOccupancyPromptTokens("gemini-helium-high", 2_000_000)).toBe(1_048_576)
    expect(clampOccupancyPromptTokens("unknown-model", 500_000)).toBe(ACP_FALLBACK_WINDOW.context)
    expect(clampOccupancyPromptTokens("gemini-helium-high", 0)).toBe(0)
    expect(clampOccupancyPromptTokens("gemini-helium-high", -10)).toBe(0)
    expect(clampOccupancyPromptTokens("gemini-helium-high", Number.NaN)).toBe(0)
  })

  it("treats negative or non-finite counters as zero", () => {
    expect(resolveTurnUsage({
      modelId: "gemini-helium",
      occupancy: undefined,
      promptEstimateTokens: 100,
      usage: { inputTokens: -5, outputTokens: Number.NaN, thoughtTokens: Number.POSITIVE_INFINITY, cachedReadTokens: -1, cachedWriteTokens: Number.NaN, totalTokens: -9 },
    })).toEqual({ promptTokens: 100, cachedContentTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 100 })
  })

  it("falls back to occupancy-bounded scaling when lastStepUsage still exceeds live occupancy", () => {
    const cumulativeMissedStep: AcpUsageTokens = {
      inputTokens: 14_066,
      cachedReadTokens: 9_501,
      cachedWriteTokens: 0,
      outputTokens: 138,
      thoughtTokens: 64,
      totalTokens: 23_705,
    }
    const resolved = resolveTurnUsage({
      modelId: "gemini-4-neon-high",
      occupancy: { used: 11_894, size: 1_048_576 },
      promptEstimateTokens: 500,
      usage: cumulativeMissedStep,
      lastStepUsage: cumulativeMissedStep,
    })
    expect(resolved.totalTokens).toBe(11_894)
    expect(resolved.promptTokens + resolved.outputTokens + resolved.thoughtTokens).toBe(11_894)
    expect(resolved.cachedContentTokens).toBeLessThanOrEqual(resolved.promptTokens)
    expect(resolved.thoughtTokens).toBeGreaterThan(0)
  })
})
