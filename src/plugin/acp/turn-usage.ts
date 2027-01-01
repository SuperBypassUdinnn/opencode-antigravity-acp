// Purpose: Pure prompt token estimation, occupancy clamping, and occupancy-derived turn usage resolution for ACP turns.
// Data & Logic Flow: estimatePromptTokens counts outbound text, serialized tool parts, and images; clampOccupancyPromptTokens bounds live occupancy to the base model window; resolveTurnUsage maps attributed occupancy or fallback estimate plus scaled cache share to ResolvedTurnUsage.
// Key Components: PROMPT_CHARS_PER_TOKEN, PROMPT_TOKENS_PER_IMAGE, TurnOccupancy, ResolveTurnUsageInput, ResolvedTurnUsage, clampOccupancyPromptTokens, estimatePromptTokens, resolveTurnUsage.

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
  const promptTokens =
    input.occupancy !== undefined && Number.isFinite(input.occupancy.used) && input.occupancy.used > 0
      ? clampOccupancyPromptTokens(input.modelId, input.occupancy.used)
      : Math.min(sanitizeTokenCount(input.promptEstimateTokens), window)

  const inputTokens = sanitizeTokenCount(input.usage?.inputTokens)
  const cachedReadTokens = sanitizeTokenCount(input.usage?.cachedReadTokens)
  const cachedWriteTokens = sanitizeTokenCount(input.usage?.cachedWriteTokens)
  const outputTokens = sanitizeTokenCount(input.usage?.outputTokens)
  const thoughtTokens = sanitizeTokenCount(input.usage?.thoughtTokens)

  const denom = inputTokens + cachedReadTokens + cachedWriteTokens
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
