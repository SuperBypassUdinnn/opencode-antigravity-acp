// Purpose: Build a PromptPolicy trimming OpenCode-only keys, filtering reasoning parts, fingerprinting filtered contents for agy.
// Data & Logic Flow: trimSystemParts drops keyed instructions; filterReasoningParts drops thought parts; fingerprintContents hashes filtered content.
// Key Components: ACP_DROPPED_INSTRUCTION_KEYS, trimSystemParts, filterReasoningParts, fingerprintContents, createPromptPolicy.

import { createHash } from "node:crypto"
import type { AcpSystemPart, PromptPolicy } from "./ports"
import { contentFingerprint, type GeminiContent } from "./session-map"

/**
 * OpenCode instruction keys that agy cannot use and that are dropped from the
 * agy system prompt. The list is a fixed allowlist of keys observed in real
 * context dumps (spec 9.2): a key is added only after it is observed, and
 * anything not on the list is kept so user instructions are never lost by a
 * heuristic.
 */
export const ACP_DROPPED_INSTRUCTION_KEYS: string[] = [
  "core/codemode",
  "core/skill-guidance",
  "core/reference-guidance",
  "core/mcp-instructions",
]

/**
 * Drop parts whose key is on the OpenCode-only drop list, keep every other
 * part in order, and append the agy overlay as a keyless part when an overlay
 * is supplied.
 */
export function trimSystemParts(parts: AcpSystemPart[], overlay?: string): AcpSystemPart[] {
  const trimmed = parts.filter(
    (part) => part.key === undefined || !ACP_DROPPED_INSTRUCTION_KEYS.includes(part.key),
  )
  if (overlay !== undefined) {
    trimmed.push({ text: overlay })
  }
  return trimmed
}

/**
 * Drop every part with `thought === true` or a non-empty `thoughtSignature`.
 * Reasoning is stored in OpenCode and never replayed to agy (spec D7, 10).
 * Returns the contents unchanged when nothing was removed.
 */
export function filterReasoningParts(contents: GeminiContent[]): GeminiContent[] {
  let removed = false
  const filtered = contents.map((content) => {
    const parts = content.parts.filter(
      (part) => part.thought !== true && (part.thoughtSignature ?? "").length === 0,
    )
    if (parts.length !== content.parts.length) removed = true
    return { ...content, parts }
  })
  return removed ? filtered : contents
}

/**
 * Hash the reasoning-filtered contents with SHA-256 over the JSON of each
 * content's role, text parts, and inline data, and return the hex digest.
 * Reasoning differences do not change the fingerprint (spec 7.3, 10).
 */
export function fingerprintContents(contents: GeminiContent[]): string {
  const hash = createHash("sha256")
  for (const content of filterReasoningParts(contents)) {
    // A content whose parts were all filtered out (e.g. a reasoning-only
    // model message) contributes nothing to the fingerprint.
    if (
      content.parts.every((part) => typeof part.text !== "string" && !part.inlineData)
    ) {
      continue
    }
    // `contentFingerprint` is the single source of truth for the per-content
    // hash shape; `fingerprintContents` only adds the reasoning filter and the
    // empty-content skip before delegating to it.
    hash.update(contentFingerprint(content))
  }
  return hash.digest("hex")
}

/**
 * Build a `PromptPolicy`: `systemParts` trims with the configured overlay,
 * `filterContents` removes reasoning parts, and `fingerprint` hashes the
 * filtered contents.
 */
export function createPromptPolicy(options?: { overlay?: string }): PromptPolicy {
  const overlay = options?.overlay
  return {
    systemParts: (parts) => trimSystemParts(parts, overlay),
    filterContents: filterReasoningParts,
    fingerprint: fingerprintContents,
  }
}
