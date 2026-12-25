// Purpose: Adapts OpenCode system parts into flat ACP system parts; applies the prompt policy in place preserving surviving part object identity.
// Data & Logic Flow: toAcpSystemParts reads experimental.instructions key or text fallback; applyPromptPolicy trims via policy.systemParts, keeps survivors by reference, appends added parts as fresh objects.
// Key Components: toAcpSystemParts, applyPromptPolicy, instructionMeta, SystemPart, AcpSystemPart.

import type { SystemPart } from "@opencode/ai"
import type { AcpSystemPart, PromptPolicy } from "../ports"

function instructionMeta(part: SystemPart): { key?: string; text?: string } {
  return (
    (part as { experimental?: { instructions?: { key?: string; text?: string } } }).experimental
      ?.instructions ?? {}
  )
}

/**
 * Map an OpenCode system part to the flat ACP system-part shape. The key is
 * read from `experimental.instructions.key`; when the part carries no `text`,
 * `experimental.instructions.text` is used as the text fallback.
 */
export function toAcpSystemParts(system: SystemPart[]): AcpSystemPart[] {
  return system.map((part) => {
    const meta = instructionMeta(part)
    return {
      text: part.text ?? meta.text ?? "",
      ...(meta.key !== undefined ? { key: meta.key } : {}),
    }
  })
}

/**
 * Apply the prompt policy to OpenCode's mutable system parts in place. The
 * array contents are replaced with the trimmed texts; original part objects
 * are kept for the parts that survive, and only added parts (the agy overlay)
 * are fresh objects, so OpenCode retains the identities of surviving parts.
 */
export function applyPromptPolicy(system: SystemPart[], policy: PromptPolicy): void {
  const originals = system.slice()
  const acpParts = toAcpSystemParts(originals)
  const trimmed = policy.systemParts(acpParts)
  system.length = 0
  let ti = 0
  // Walk originals by index: a survivor keeps its own part object. Match by
  // reference equality against the trimmed survivors (same object references as
  // acpParts, order preserved), never by text, so a dropped part that shares
  // its text with an earlier kept part is still removed and the kept part's
  // object is never lost.
  for (let i = 0; i < acpParts.length; i++) {
    if (ti < trimmed.length && trimmed[ti] === acpParts[i]) {
      system.push(originals[i]!)
      ti++
    }
  }
  // Any remaining trimmed entries are added parts (the agy overlay): fresh
  // objects with no original counterpart.
  for (; ti < trimmed.length; ti++) {
    system.push({ type: "text", text: trimmed[ti]!.text })
  }
}
