/**
 * ACP-owned base context windows.
 *
 * Purpose: Own base context windows for ACP catalog models without native Antigravity model definitions.
 * Data & Logic Flow: acpBaseModelWindow strips the tier suffix, looks up ACP_BASE_WINDOWS; acpModelLimits returns the compaction-plan window.
 * Key Components: AcpModelWindow, AcpModelLimits, ACP_BASE_WINDOWS, ACP_FALLBACK_WINDOW, acpBaseModelWindow, acpModelLimits.
 *
 * Purpose:
 *     Owns the base context window for each ACP catalog model without relying
 *     on the deleted native Antigravity model definitions (spec 7.3). The base
 *     window is the context size agy advertises for the model before compaction
 *     alignment; derived plans then advertise a validated, aligned window.
 *
 * Data & Logic Flow:
 *     acpBaseModelWindow(modelId) strips a trailing tier suffix (low/medium/high/xhigh)
 *     and looks the base up in ACP_BASE_WINDOWS. acpModelLimits(modelId, plan)
 *     returns { context: plan.advertisedWindow, output: base.output } so the
 *     advertised context is always the compaction-plan window, never a native
 *     definition limit.
 *
 * Key Components: AcpModelWindow, AcpModelLimits, ACP_BASE_WINDOWS,
 *     ACP_FALLBACK_WINDOW, acpBaseModelWindow, acpModelLimits.
 */

import type { CompactionPlan } from "../compaction/alignment"

export interface AcpModelWindow {
  context: number
  output: number
}

export interface AcpModelLimits {
  context: number
  output: number
}

/** Base context windows for ACP models, keyed by the tierless base id. */
export const ACP_BASE_WINDOWS: Record<string, AcpModelWindow> = {
  "gemini-4-hydrogen": { context: 1_048_576, output: 262_144 },
  "gemini-4-neon": { context: 1_048_576, output: 262_144 },
  // Google's Helium announcement and models.dev's google entry agree on a
  // 1M window with a 65,536 output cap; without this entry the model fell
  // to the 200K fallback window and OpenCode compacted far too early.
  "gemini-helium": { context: 1_048_576, output: 65_536 },
  "claude-opus-5-5": { context: 200_000, output: 64_000 },
  "claude-sonnet-5-5": { context: 200_000, output: 64_000 },
}

/** Fallback window for models without a known ACP base window. */
export const ACP_FALLBACK_WINDOW: AcpModelWindow = { context: 200_000, output: 64_000 }

const ACP_TIER_SUFFIX = /-(low|medium|high|xhigh)$/

/** Returns the base window for an ACP model id, or undefined when unknown. */
export function acpBaseModelWindow(acpModelId: string): AcpModelWindow | undefined {
  const base = acpModelId.replace(ACP_TIER_SUFFIX, "")
  return ACP_BASE_WINDOWS[base]
}

/**
 * Returns the model's limits for a compaction plan. The advertised context is
 * plan.advertisedWindow (already validated to be <= the model window); output
 * comes from the base window or the fallback.
 */
export function acpModelLimits(acpModelId: string, plan: CompactionPlan): AcpModelLimits {
  const base = acpBaseModelWindow(acpModelId) ?? ACP_FALLBACK_WINDOW
  return {
    context: plan.advertisedWindow,
    output: base.output,
  }
}
