// Purpose: Pure prompt token estimation, occupancy clamping, and single-step occupancy-derived turn usage resolution for ACP turns.
// Data & Logic Flow: estimatePromptTokens counts outbound text, serialized tool parts, and images; clampOccupancyPromptTokens bounds live occupancy to the base model window; resolveTurnUsage maps exact final-step usage deltas (or occupancy-scaled multi-step fallbacks) without double-counting cumulative output, thoughts, or output already included in occupancy.
// Key Components: PROMPT_CHARS_PER_TOKEN, PROMPT_TOKENS_PER_IMAGE, TurnOccupancy, ResolveTurnUsageInput, ResolvedTurnUsage, clampOccupancyPromptTokens, estimatePromptTokens, diffStepUsage, resolveTurnUsage.

import { ACP_FALLBACK_WINDOW, acpBaseModelWindow } from "./model-windows"
import { geminiPartsToAcpBlocks, type GeminiContent } from "./session-map"
import type { AcpUsageTokens } from "./types"


export const PROMPT_CHARS_PER_TOKEN = 4
export const PROMPT_TOKENS_PER_IMAGE = 258

export interface TurnOccupancy {
  used: number
  size: number
}

export interface ResolveTurnUsageInput {
  modelId: string
  usage: AcpUsageTokens | undefined
  occupancy: TurnOccupancy | undefined
  promptEstimateTokens: number
  /** Single-step usage for the final LLM call of the turn, derived from per-step `usage_update` deltas when available. */
  lastStepUsage?: AcpUsageTokens | undefined
}

export interface ResolvedTurnUsage {
  promptTokens: number
  cachedContentTokens: number
  outputTokens: number
  thoughtTokens: number
  totalTokens: number
}


function sanitizeTokenCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0
  }
  return value
}

function normalizeUsageTokens(usage: AcpUsageTokens): Required<AcpUsageTokens> {
  return {
    inputTokens: sanitizeTokenCount(usage.inputTokens),
    outputTokens: sanitizeTokenCount(usage.outputTokens),
    thoughtTokens: sanitizeTokenCount(usage.thoughtTokens),
    cachedReadTokens: sanitizeTokenCount(usage.cachedReadTokens),
    cachedWriteTokens: sanitizeTokenCount(usage.cachedWriteTokens),
    totalTokens: sanitizeTokenCount(usage.totalTokens),
  }
}

/** Returns true when `curr` is monotonically non-decreasing relative to `prev` with at least one counter advancing. */
export function hasUsageAdvanced(curr: AcpUsageTokens, prev: AcpUsageTokens): boolean {
  const c = normalizeUsageTokens(curr)
  const p = normalizeUsageTokens(prev)
  const nonDecreasing =
    c.inputTokens >= p.inputTokens &&
    c.outputTokens >= p.outputTokens &&
    c.thoughtTokens >= p.thoughtTokens &&
    c.cachedReadTokens >= p.cachedReadTokens &&
    c.cachedWriteTokens >= p.cachedWriteTokens &&
    c.totalTokens >= p.totalTokens
  if (!nonDecreasing) return false
  return (
    c.inputTokens > p.inputTokens ||
    c.outputTokens > p.outputTokens ||
    c.thoughtTokens > p.thoughtTokens ||
    c.cachedReadTokens > p.cachedReadTokens ||
    c.cachedWriteTokens > p.cachedWriteTokens ||
    c.totalTokens > p.totalTokens
  )
}

/**
 * Computes the final single-step usage delta from consecutive cumulative turnUsage
 * snapshots. If `prev` is absent or `curr` is not a monotonic cumulative progression
 * (e.g. a runtime that already reports per-step usage), returns normalized `curr`.
 */
export function diffStepUsage(
  curr: AcpUsageTokens,
  prev: AcpUsageTokens | undefined,
): Required<AcpUsageTokens> {
  const c = normalizeUsageTokens(curr)
  if (prev === undefined) return c
  const p = normalizeUsageTokens(prev)
  const monotonic =
    c.inputTokens >= p.inputTokens &&
    c.outputTokens >= p.outputTokens &&
    c.thoughtTokens >= p.thoughtTokens &&
    c.cachedReadTokens >= p.cachedReadTokens &&
    c.cachedWriteTokens >= p.cachedWriteTokens &&
    c.totalTokens >= p.totalTokens
  if (!monotonic) return c
  return {
    inputTokens: c.inputTokens - p.inputTokens,
    outputTokens: c.outputTokens - p.outputTokens,
    thoughtTokens: c.thoughtTokens - p.thoughtTokens,
    cachedReadTokens: c.cachedReadTokens - p.cachedReadTokens,
    cachedWriteTokens: c.cachedWriteTokens - p.cachedWriteTokens,
    totalTokens: c.totalTokens - p.totalTokens,
  }
}

function splitOutputAndThoughts(
  promptTokens: number,
  outputRaw: number,
  thoughtRaw: number,
  totalRaw: number,
  strictComparison: boolean,
): { outputTokens: number; thoughtTokens: number } {
  const includesThoughts =
    thoughtRaw > 0 &&
    outputRaw >= thoughtRaw &&
    totalRaw > 0 &&
    (strictComparison
      ? Math.abs(promptTokens + outputRaw - totalRaw) <
        Math.abs(promptTokens + outputRaw + thoughtRaw - totalRaw)
      : Math.abs(promptTokens + outputRaw - totalRaw) <=
        Math.abs(promptTokens + outputRaw + thoughtRaw - totalRaw))
  return {
    outputTokens: includesThoughts ? Math.max(0, outputRaw - thoughtRaw) : outputRaw,
    thoughtTokens: thoughtRaw,
  }
}


export function estimatePromptTokens(
  systemPrompt: string | undefined,
  contents: GeminiContent[],
): number {
  let textChars = typeof systemPrompt === "string" ? systemPrompt.length : 0
  let imageCount = 0

  for (const content of contents) {
    const nonThought = content.parts.filter((part) => part.thought !== true)
    for (const block of geminiPartsToAcpBlocks(nonThought)) {
      if (block.type === "text") {
        textChars += block.text.length
      } else {
        imageCount += 1
      }
    }
  }

  return Math.ceil(textChars / PROMPT_CHARS_PER_TOKEN) + imageCount * PROMPT_TOKENS_PER_IMAGE
}


export function clampOccupancyPromptTokens(modelId: string, used: number): number {
  if (!Number.isFinite(used) || used <= 0) return 0
  const window = acpBaseModelWindow(modelId)?.context ?? ACP_FALLBACK_WINDOW.context
  return Math.min(used, window)
}


export function resolveTurnUsage(input: ResolveTurnUsageInput): ResolvedTurnUsage {
  const window = acpBaseModelWindow(input.modelId)?.context ?? ACP_FALLBACK_WINDOW.context
  const hasOccupancy =
    input.occupancy !== undefined && Number.isFinite(input.occupancy.used) && input.occupancy.used > 0
  const occupiedTokens = hasOccupancy
    ? clampOccupancyPromptTokens(input.modelId, input.occupancy!.used)
    : Math.min(sanitizeTokenCount(input.promptEstimateTokens), window)

  // Primary path: exact final-step usage delta from agy `_meta.antigravity.turnUsage`.
  // Prevents multi-step cumulative inflation and double-counting of thoughts or
  // output already included in `usage_update.used`.
  if (input.lastStepUsage !== undefined) {
    const step = normalizeUsageTokens(input.lastStepUsage)
    const stepPromptRaw = step.inputTokens + step.cachedReadTokens + step.cachedWriteTokens
    const { outputTokens, thoughtTokens } = splitOutputAndThoughts(
      stepPromptRaw,
      step.outputTokens,
      step.thoughtTokens,
      step.totalTokens,
      false,
    )
    const totalOutput = outputTokens + thoughtTokens
    const stepTotal = stepPromptRaw + totalOutput
    // Guard against missed intermediate usage_update snapshots: a single step
    // cannot exceed live context occupancy, so fall through to occupancy-bounded
    // scaling whenever the candidate step delta still reflects multi-step totals.
    if (!hasOccupancy || stepTotal <= occupiedTokens) {
      const promptTokens =
        stepPromptRaw > 0
          ? clampOccupancyPromptTokens(input.modelId, stepPromptRaw)
          : hasOccupancy
            ? Math.max(0, occupiedTokens - totalOutput)
            : occupiedTokens
      const cachedContentTokens = Math.min(promptTokens, step.cachedReadTokens)
      return {
        promptTokens,
        cachedContentTokens,
        outputTokens,
        thoughtTokens,
        totalTokens: promptTokens + outputTokens + thoughtTokens,
      }
    }
  }

  const inputTokens = sanitizeTokenCount(input.usage?.inputTokens)
  const cachedReadTokens = sanitizeTokenCount(input.usage?.cachedReadTokens)
  const cachedWriteTokens = sanitizeTokenCount(input.usage?.cachedWriteTokens)
  const outputTokensRaw = sanitizeTokenCount(input.usage?.outputTokens)
  const thoughtTokensRaw = sanitizeTokenCount(input.usage?.thoughtTokens)
  const totalTokensRaw = sanitizeTokenCount(input.usage?.totalTokens)

  const denom = inputTokens + cachedReadTokens + cachedWriteTokens
  const isMultiStep = hasOccupancy && denom > occupiedTokens

  const { outputTokens: unscaledOutput, thoughtTokens: unscaledThoughts } = splitOutputAndThoughts(
    denom,
    outputTokensRaw,
    thoughtTokensRaw,
    totalTokensRaw,
    true,
  )

  let outputTokens = unscaledOutput
  let thoughtTokens = unscaledThoughts
  let promptTokens = occupiedTokens

  if (isMultiStep) {
    // Fallback when per-step `_meta.antigravity.turnUsage` is unavailable: scale
    // cumulative multi-step output/thought totals down to single-step magnitude
    // and carve them out of `used` so OpenCode's `prompt + output + reasoning`
    // stays bounded by live context occupancy rather than spiking prematurely.
    const scale = occupiedTokens / denom
    outputTokens = Math.round(unscaledOutput * scale)
    thoughtTokens =
      unscaledThoughts > 0 ? Math.max(1, Math.round(unscaledThoughts * scale)) : 0
    const combinedOutput = outputTokens + thoughtTokens
    if (combinedOutput < occupiedTokens) {
      promptTokens = occupiedTokens - combinedOutput
    } else {
      promptTokens = occupiedTokens
      outputTokens = 0
      thoughtTokens = 0
    }
  }

  // Read share is capped at promptTokens; any companion write share is bounded
  // by (promptTokens - cachedContentTokens) so read + write never exceeds prompt.
  const cachedContentTokens =
    denom > 0
      ? Math.min(promptTokens, Math.round(promptTokens * (cachedReadTokens / denom)))
      : 0

  return {
    promptTokens,
    cachedContentTokens,
    outputTokens,
    thoughtTokens,
    totalTokens: promptTokens + outputTokens + thoughtTokens,
  }
}
