// Purpose: Parses and validates the acp_auto_compact_override config value as a 50-95% or >=128K token count.
// Data & Logic Flow: parseCompactionOverride -> ParsedOverride or syntax/percent-range/token-floor rejection; validateCompactionOverride adds above-window rejection and yields envValue.
// Key Components: ParsedOverride, parseCompactionOverride, validateCompactionOverride.

/**
 * Parsing and validation of the `acp_auto_compact_override` config value.
 *
 * Purpose:
 *     One parser and validator serves config load, runtime spawn, dashboard
 *     editing, and doctor (spec 7.3). Accepted syntax is an integer percentage
 *     with `%` from `50%` through `95%`, or an absolute integer token count
 *     with an optional case-insensitive `K`/`M` suffix. Absolute values must be
 *     at least `128K` (`131072`) tokens.
 *
 * Data & Logic Flow:
 *     parseCompactionOverride parses the raw text into a ParsedOverride or
 *     returns a syntax / percent-range / token-floor rejection. validateCompactionOverride
 *     builds on the parser and additionally rejects absolute values that exceed
 *     the selected model's context window (above-window). An accepted override
 *     yields its envValue (the original text) for the AGY_CLI_AUTO_COMPACT_OVERRIDE
 *     spawn environment.
 *
 * Key Components: ParsedOverride, parseCompactionOverride, validateCompactionOverride.
 */

export type ParsedOverride =
  | { kind: "percent"; percent: number }
  | { kind: "tokens"; tokens: number }

interface ParseSuccess {
  ok: true
  value: ParsedOverride
}
interface ParseFailure {
  ok: false
  code: "syntax" | "percent-range" | "token-floor"
  message: string
}
export type ParseResult = ParseSuccess | ParseFailure

const PERCENT = /^(\d+)%$/
const TOKENS = /^(\d+)([KkMm])?$/
const TOKEN_FLOOR = 131_072
const PERCENT_MIN = 50
const PERCENT_MAX = 95

/** Parses a raw compaction override string into a ParsedOverride. */
export function parseCompactionOverride(input: string): ParseResult {
  if (input.length === 0 || /^\s*$/.test(input)) {
    return { ok: false, code: "syntax", message: "compaction override is empty" }
  }

  const percent = input.match(PERCENT)
  if (percent !== null) {
    const value = Number(percent[1])
    if (value < PERCENT_MIN || value > PERCENT_MAX) {
      return {
        ok: false,
        code: "percent-range",
        message: `compaction percentage ${value}% is outside the allowed range ${PERCENT_MIN}% through ${PERCENT_MAX}%`,
      }
    }
    return { ok: true, value: { kind: "percent", percent: value } }
  }

  const tokens = input.match(TOKENS)
  if (tokens !== null) {
    const value = Number(tokens[1])
    const suffix = tokens[2]
    let tokensValue = value
    if (suffix !== undefined) {
      const multiplier = suffix.toUpperCase() === "K" ? 1_024 : 1_024 * 1_024
      tokensValue = value * multiplier
    }
    if (tokensValue < TOKEN_FLOOR) {
      return {
        ok: false,
        code: "token-floor",
        message: `compaction token count ${tokensValue} is below the 128K (${TOKEN_FLOOR}) floor`,
      }
    }
    return { ok: true, value: { kind: "tokens", tokens: tokensValue } }
  }

  return { ok: false, code: "syntax", message: `unrecognized compaction override: ${input}` }
}

interface ValidateSuccess {
  ok: true
  value: ParsedOverride
  envValue: string
}
interface ValidateFailure {
  ok: false
  reason: "invalid" | "above-window"
  message: string
}
export type ValidateResult = ValidateSuccess | ValidateFailure

/**
 * Validates an override against a model's context window. Returns the parsed
 * override and its env value, or a failure. An absolute override above the
 * model window is reported as above-window so the caller can fall back to the
 * derived default (85%) instead of sending an out-of-range threshold.
 */
export function validateCompactionOverride(input: string, modelWindow: number): ValidateResult {
  const parsed = parseCompactionOverride(input)
  if (!parsed.ok) {
    return { ok: false, reason: "invalid", message: parsed.message }
  }
  // S3 measured the effective default compaction point as 891,289 tokens on
  // the 1,048,576-token window (85%). Use Math.floor here so the validator's
  // target computation matches deriveCompactionPlan exactly and the advertised
  // window stays pinned to S3's 891,289 (not 891,290 from Math.round).
  let target: number
  if (parsed.value.kind === "percent") {
    target = Math.floor(modelWindow * parsed.value.percent / 100)
  } else {
    target = parsed.value.tokens
  }
  if (target > modelWindow) {
    return {
      ok: false,
      reason: "above-window",
      message: `compaction override ${input} (${target} tokens) exceeds the model context window ${modelWindow}`,
    }
  }
  return { ok: true, value: parsed.value, envValue: input }
}
