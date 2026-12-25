// Purpose: Detects known agy soft-failure patterns in assistant text and surfaces them as plugin/agy errors.
// Data & Logic Flow: detectSoftFailure(text) tests each registered pattern and returns the first match as { kind, message } or undefined when none match.
// Key Components: SOFT_FAILURE_REGISTRY_VERSION, SOFT_FAILURE_PATTERNS, SoftFailurePattern, detectSoftFailure.

/**
 * Detection of agy soft failures returned as assistant text.
 *
 * Purpose:
 *     Known soft-failure patterns (e.g. `maxMessageTokens must be positive, got 0`)
 *     are surfaced as plugin/agy errors instead of normal model output (spec 7.3).
 *     Patterns are versioned so the registry can be audited and extended as agy
 *     emits new soft-failure shapes.
 *
 * Data & Logic Flow:
 *     detectSoftFailure(text) tests the text against each registered pattern and
 *     returns the first match as { kind, message }, or undefined when no pattern
 *     matches. Ordinary model text that merely mentions a pattern keyword outside
 *     the registered shape does not match.
 *
 * Key Components: SOFT_FAILURE_REGISTRY_VERSION, SOFT_FAILURE_PATTERNS,
 *     SoftFailurePattern, detectSoftFailure.
 */

export interface SoftFailurePattern {
  id: string
  version: number
  pattern: RegExp
  kind: "max_message_tokens"
  message: string
}

/** Version of the soft-failure pattern registry. Bump when patterns change. */
export const SOFT_FAILURE_REGISTRY_VERSION = 1

/** Registered soft-failure patterns, tested in order. */
const SOFT_FAILURE_PATTERNS: readonly SoftFailurePattern[] = [
  {
    id: "max-message-tokens-zero",
    version: SOFT_FAILURE_REGISTRY_VERSION,
    pattern: /maxMessageTokens must be positive, got 0/,
    kind: "max_message_tokens",
    message: "agy compaction soft failure: maxMessageTokens must be positive, got 0 (the compaction threshold is invalid); the turn is rejected and no model text is synthesized",
  },
]

/**
 * Detects a known agy soft failure in assistant text. Returns the matched
 * failure or undefined when no registered pattern matches.
 */
export function detectSoftFailure(text: string): { kind: "max_message_tokens"; message: string } | undefined {
  for (const pattern of SOFT_FAILURE_PATTERNS) {
    if (pattern.pattern.test(text)) {
      return { kind: pattern.kind, message: pattern.message }
    }
  }
  return undefined
}
