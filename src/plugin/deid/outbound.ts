// Purpose: Outbound deid transform for ACP turns: mask system prompt and message contents (including serialized tool history) fail-closed.
// Data & Logic Flow: transformOutboundSystemPrompt pseudonymizes the system prompt; transformOutboundContents walks GeminiContent parts, pseudonymizes text and string payloads inside functionCall/functionResponse/fileData/unknown parts (skipping binary inlineData), returns the input reference unchanged when nothing changed; vault errors surface through the caller's hostEngine.engine() call.
// Key Components: transformOutboundSystemPrompt, transformOutboundContents

import type { GeminiContent, GeminiPart } from "../acp/session-map"
import type { DeidEngine } from "./transform"

export function transformOutboundSystemPrompt(engine: DeidEngine, systemPrompt: string): string {
  return engine.pseudonymize(systemPrompt)
}

function maskUnknown(engine: DeidEngine, value: unknown): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const masked = engine.pseudonymize(value)
    return masked === value ? { value, changed: false } : { value: masked, changed: true }
  }
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => {
      const res = maskUnknown(engine, item)
      if (res.changed) changed = true
      return res.value
    })
    return changed ? { value: next, changed: true } : { value, changed: false }
  }
  if (value !== null && typeof value === "object") {
    let changed = false
    const record = value as Record<string, unknown>
    const next: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) {
      const maskedKey = engine.pseudonymize(key)
      const res = maskUnknown(engine, entry)
      if (maskedKey !== key || res.changed) changed = true
      next[maskedKey] = res.value
    }
    return changed ? { value: next, changed: true } : { value, changed: false }
  }
  return { value, changed: false }
}

function maskPart(engine: DeidEngine, part: GeminiPart): { part: GeminiPart; changed: boolean } {
  if (typeof part.text === "string") {
    const maskedText = engine.pseudonymize(part.text)
    if (maskedText !== part.text) {
      return { part: { ...part, text: maskedText }, changed: true }
    }
    return { part, changed: false }
  }
  if (part.inlineData !== undefined) {
    return { part, changed: false }
  }
  if (part.functionCall !== undefined) {
    const argsRes =
      part.functionCall.args !== undefined
        ? maskUnknown(engine, part.functionCall.args)
        : { value: undefined, changed: false }
    if (!argsRes.changed) return { part, changed: false }
    return {
      part: {
        ...part,
        functionCall: { ...part.functionCall, args: argsRes.value },
      },
      changed: true,
    }
  }
  if (part.functionResponse !== undefined) {
    const respRes = maskUnknown(engine, part.functionResponse.response)
    if (!respRes.changed) return { part, changed: false }
    return {
      part: {
        ...part,
        functionResponse: { ...part.functionResponse, response: respRes.value },
      },
      changed: true,
    }
  }
  if (part.fileData !== undefined) {
    const maskedUri = engine.pseudonymize(part.fileData.fileUri)
    if (maskedUri === part.fileData.fileUri) return { part, changed: false }
    return {
      part: {
        ...part,
        fileData: { ...part.fileData, fileUri: maskedUri },
      },
      changed: true,
    }
  }
  // Unrecognized non-text part shapes that will be serialized to text by
  // geminiPartsToAcpBlocks: mask string keys and values recursively so secrets
  // cannot bypass deid through unknown part payloads.
  const keys = Object.keys(part).filter((key) => key !== "thought" && key !== "thoughtSignature")
  if (keys.length === 0) return { part, changed: false }
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(part)) {
    if (key === "thought" || key === "thoughtSignature") {
      next[key] = entry
      continue
    }
    const maskedKey = engine.pseudonymize(key)
    const res = maskUnknown(engine, entry)
    if (maskedKey !== key || res.changed) changed = true
    next[maskedKey] = res.value
  }
  return changed ? { part: next as GeminiPart, changed: true } : { part, changed: false }
}

export function transformOutboundContents(engine: DeidEngine, contents: GeminiContent[]): GeminiContent[] {
  let changed = false
  const masked = contents.map((content) => {
    let contentChanged = false
    const parts = content.parts.map((part) => {
      const res = maskPart(engine, part)
      if (res.changed) contentChanged = true
      return res.part
    })
    if (contentChanged) {
      changed = true
      return { ...content, parts }
    }
    return content
  })
  return changed ? masked : contents
}
