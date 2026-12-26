// Purpose: Outbound deid transform for ACP turns: mask system prompt and message contents fail-closed.
// Data & Logic Flow: transformOutboundSystemPrompt pseudonymizes the system prompt; transformOutboundContents deep-walks GeminiContent parts, pseudonymizes each text field, returns the input reference unchanged when nothing changed; vault errors surface through the caller's hostEngine.engine() call.
// Key Components: transformOutboundSystemPrompt, transformOutboundContents

import type { GeminiContent } from "../acp/session-map"
import type { DeidEngine } from "./transform"

export function transformOutboundSystemPrompt(engine: DeidEngine, systemPrompt: string): string {
  return engine.pseudonymize(systemPrompt)
}

export function transformOutboundContents(engine: DeidEngine, contents: GeminiContent[]): GeminiContent[] {
  let changed = false
  const masked = contents.map((content) => {
    const parts = content.parts.map((part) => {
      if (typeof part.text === "string") {
        const maskedText = engine.pseudonymize(part.text)
        if (maskedText !== part.text) {
          changed = true
        }
        return { ...part, text: maskedText }
      }
      return part
    })
    return { ...content, parts }
  })
  return changed ? masked : contents
}
