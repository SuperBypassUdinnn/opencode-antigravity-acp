import type { SystemPart } from "@opencode/ai"
import type { AcpSystemPart, PromptPolicy } from "../ports"
import { trimSystemParts } from "../prompt-policy"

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
  const trimmed = trimSystemParts(toAcpSystemParts(system))
  const originals = system.slice()
  system.length = 0
  let originalIndex = 0
  for (const part of trimmed) {
    while (
      originalIndex < originals.length &&
      originals[originalIndex]?.text !== part.text
    ) {
      originalIndex++
    }
    const original = originals[originalIndex]
    if (original !== undefined) {
      system.push(original)
      originalIndex++
    } else {
      system.push({ type: "text", text: part.text })
    }
  }
}
