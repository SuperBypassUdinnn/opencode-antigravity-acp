/**
 * ACP-owned base context windows.
 *
 * Purpose: Own base context windows for ACP catalog models without native Antigravity model definitions.
 * Data & Logic Flow: acpBaseModelWindow strips the tier suffix, looks up ACP_BASE_WINDOWS; acpModelLimits returns the full base window and output cap.
 * Key Components: AcpModelWindow, AcpModelLimits, ACP_BASE_WINDOWS, ACP_FALLBACK_WINDOW, acpBaseModelWindow, acpModelLimits.
 */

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
  // Opus 5.5 shares the 1M window of Sonnet 5.5 (owner-directed; no observed
  // usage_update record yet, so re-verify once one exists).
  "claude-opus-5-5": { context: 1_000_000, output: 64_000 },
  // agy usage_update reports size 1,000,000 for Sonnet 5.5 on every profile
  // (verified-window records); a 200K advertisement made OpenCode compact a
  // 356K session after a model switch and truncate its newest context.
  "claude-sonnet-5-5": { context: 1_000_000, output: 64_000 },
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
 * Returns the model's full advertised limits directly from its base window (or
 * fallback). OpenCode's own compaction settings govern when compaction fires.
 */
export function acpModelLimits(acpModelId: string): AcpModelLimits {
  const base = acpBaseModelWindow(acpModelId) ?? ACP_FALLBACK_WINDOW
  return {
    context: base.context,
    output: base.output,
  }
}
