/**
 * Compaction-window alignment derived from spike S3 measurements.
 *
 * Purpose:
 *     Combines the model context window, the validated compaction override,
 *     and the measured agy default threshold into the env value passed to agy,
 *     the context window advertised to OpenCode, and the local compaction
 *     trigger. OpenCode never advertises a window larger than the point where
 *     agy will actually compact, and the local trigger never sits above agy's
 *     compaction point (a safety margin separates them).
 *
 * Data & Logic Flow:
 *     deriveCompactionPlan(modelWindow, overrideText, overrideValid?, agyDefaultTokens?)
 *     -> { envValue?, advertisedWindow, triggerTokens, diagnostic? }.
 *     An effective override sends its text as AGY_CLI_AUTO_COMPACT_OVERRIDE and
 *     derives advertisedWindow / triggerTokens from the override target. An
 *     invalid or above-window override sends no env and follows the measured
 *     agy default threshold minus the safety margin.
 *
 * Key Components: AGY_DEFAULT_COMPACTION_TOKENS, AGY_DEFAULT_COMPACTION_MARGIN_TOKENS,
 *     OPENCODE_COMPACTION_RATIO, OVERRIDE_CHANGES_THRESHOLD, CompactionPlan,
 *     deriveCompactionPlan.
 */

import { parseCompactionOverride, validateCompactionOverride } from "./override"

/**
 * S3 measured: the effective default compaction point on the 1,048,576-token
 * gemini-4-neon window (85% of the window). Provisional -- recorded in the
 * ledger; the effective default was never driven to its ceiling by S3.
 */
export const AGY_DEFAULT_COMPACTION_TOKENS = 891_289

/** Safety margin so the local trigger never sits above agy's compaction point. */
export const AGY_DEFAULT_COMPACTION_MARGIN_TOKENS = 65_536

/** The configured override ratio: 85% of the selected model window. */
export const OPENCODE_COMPACTION_RATIO = 0.85

/** S3 proved AGY_CLI_AUTO_COMPACT_OVERRIDE changes the real agy compaction point. */
export const OVERRIDE_CHANGES_THRESHOLD = true

/** The default override text applied when the user configures no override. */
export const DEFAULT_COMPACTION_OVERRIDE = "85%"

/**
 * The result of deriving a compaction plan for one model.
 */
export interface CompactionPlan {
  /** The AGY_CLI_AUTO_COMPACT_OVERRIDE value to send to agy, or undefined to
   *  send no override (the measured agy default applies). */
  envValue?: string
  /** The context window advertised to OpenCode; always <= modelWindow. */
  advertisedWindow: number
  /** The local compaction trigger; always <= advertisedWindow. */
  triggerTokens: number
  /** Human-readable reason when the configured override was ignored. */
  diagnostic?: string
}

function defaultPlan(modelWindow: number, reason: string, agyDefaultTokens?: number): CompactionPlan {
  const measured = agyDefaultTokens ?? Math.floor(modelWindow * OPENCODE_COMPACTION_RATIO)
  const advertisedWindow = Math.min(measured, modelWindow)
  return {
    advertisedWindow,
    triggerTokens: Math.max(0, advertisedWindow - AGY_DEFAULT_COMPACTION_MARGIN_TOKENS),
    diagnostic: reason,
  }
}

/**
 * Derives one model's compaction plan. When overrideValid is false the override
 * was already rejected at config load and is never sent. Otherwise the override
 * is parsed and checked against the model window; an above-window absolute
 * override falls back to the derived default 85%.
 */
export function deriveCompactionPlan(input: {
  modelWindow: number
  overrideText: string
  overrideValid?: boolean
  agyDefaultTokens?: number
}): CompactionPlan {
  const defaultTokens = input.agyDefaultTokens ?? AGY_DEFAULT_COMPACTION_TOKENS

  if (input.overrideValid === false) {
    return defaultPlan(input.modelWindow, `compaction override rejected at config load; using default ${Math.round(OPENCODE_COMPACTION_RATIO * 100)}%`, input.agyDefaultTokens)
  }

  const validated = validateCompactionOverride(input.overrideText, input.modelWindow)
  if (!validated.ok) {
    return defaultPlan(input.modelWindow, `compaction override ignored: ${validated.message}; using default ${Math.round(OPENCODE_COMPACTION_RATIO * 100)}%`, input.agyDefaultTokens)
  }

  const target = validated.value.kind === "percent"
    ? Math.floor(input.modelWindow * validated.value.percent / 100)
    : validated.value.tokens

  return {
    envValue: validated.envValue,
    advertisedWindow: target,
    triggerTokens: Math.max(0, target - AGY_DEFAULT_COMPACTION_MARGIN_TOKENS),
  }
}
