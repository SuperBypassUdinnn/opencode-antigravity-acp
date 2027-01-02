// Purpose: Convert an AI SDK v3 `LanguageModelV3Prompt` into Gemini contents for the structured ACP turn seam.
// Data & Logic Flow: system messages join into `systemPrompt`; user messages map to `role: "user"` contents (text + inlineData files); assistant messages map to `role: "model"` (text, thought reasoning, functionCall, functionResponse); `role: "tool"` messages map to `role: "user"` functionResponse parts so `AcpSessionMap` fingerprints stay deterministic across delta/replayFresh/freshCompaction.
// Key Components: ExtractedToolResult, convertV3PromptToGemini, extractTrailingToolResults.

import type { GeminiContent, GeminiPart } from "../session-map"
import type {
  LanguageModelV3FilePart,
  LanguageModelV3Prompt,
} from "@ai-sdk/provider"

export interface ExtractedToolResult {
  toolCallId: string
  toolName: string
  output: unknown
  isError: boolean
}

type TaggedToolResultOutput = { type: string; value?: unknown; reason?: string }

function isTaggedToolResultOutput(output: unknown): output is TaggedToolResultOutput {
  return (
    typeof output === "object" && output !== null && "type" in output && typeof (output as Record<string, unknown>).type === "string"
  )
}

/** Converts an AI SDK v3 tool-result output into `{ output, isError }`. */
function extractToolResultOutput(output: unknown): { output: unknown; isError: boolean } {
  if (!isTaggedToolResultOutput(output)) {
    // Plain value passthrough: not a tagged AI SDK v3 output shape.
    return { output, isError: false }
  }
  switch (output.type) {
    case "text":
      return { output: output.value, isError: false }
    case "json":
      return { output: output.value, isError: false }
    case "content":
      return { output: output.value, isError: false }
    case "error-text":
      return { output: output.value, isError: true }
    case "error-json":
      return { output: output.value, isError: true }
    case "execution-denied":
      return { output: output.reason ?? undefined, isError: true }
    default:
      return { output, isError: false }
  }
}

function filePartToGemini(part: LanguageModelV3FilePart): GeminiPart {
  const { data, mediaType } = part
  if (data instanceof Uint8Array) {
    return { inlineData: { mimeType: mediaType, data: Buffer.from(data).toString("base64") } }
  }
  if (typeof data === "string") {
    // Base64-encoded data passed directly.
    return { inlineData: { mimeType: mediaType, data } }
  }
  // URL: clean text fallback preserving the original URL string.
  return { text: String(data) }
}

type V3SystemMessage = Extract<LanguageModelV3Prompt[number], { role: "system" }>
type V3UserMessage = Extract<LanguageModelV3Prompt[number], { role: "user" }>
type V3AssistantMessage = Extract<LanguageModelV3Prompt[number], { role: "assistant" }>
type V3ToolMessage = Extract<LanguageModelV3Prompt[number], { role: "tool" }>

export function convertV3PromptToGemini(prompt: LanguageModelV3Prompt): {
  systemPrompt?: string
  contents: GeminiContent[]
} {
  const systemTexts: string[] = []
  const contents: GeminiContent[] = []

  for (const message of prompt) {
    switch (message.role) {
      case "system": {
        systemTexts.push((message as V3SystemMessage).content)
        break
      }
      case "user": {
        const parts: GeminiPart[] = []
        for (const part of (message as V3UserMessage).content) {
          if (part.type === "text") {
            parts.push({ text: part.text })
          } else if (part.type === "file") {
            parts.push(filePartToGemini(part))
          }
        }
        contents.push({ role: "user", parts })
        break
      }
      case "assistant": {
        const parts: GeminiPart[] = []
        for (const part of (message as V3AssistantMessage).content) {
          if (part.type === "text") {
            parts.push({ text: part.text })
          } else if (part.type === "reasoning") {
            parts.push({ text: part.text, thought: true })
          } else if (part.type === "tool-call") {
            parts.push({ functionCall: { name: part.toolName, args: part.input } })
          } else if (part.type === "tool-result") {
            parts.push({ functionResponse: { name: part.toolName, response: part.output } })
          }
        }
        contents.push({ role: "model", parts })
        break
      }
      case "tool": {
        const parts: GeminiPart[] = []
        for (const part of (message as V3ToolMessage).content) {
          if (part.type === "tool-result") {
            parts.push({ functionResponse: { name: part.toolName, response: part.output } })
          } else if (part.type === "tool-approval-response") {
            parts.push({
              text: `[tool-approval-response] approved=${String(part.approved)}${part.reason !== undefined ? ` reason=${part.reason}` : ""}`,
            })
          }
        }
        contents.push({ role: "user", parts })
        break
      }
    }
  }

  const systemPrompt = systemTexts.join("\n\n") || undefined
  return { ...(systemPrompt !== undefined ? { systemPrompt } : {}), contents }
}

export function extractTrailingToolResults(prompt: LanguageModelV3Prompt): Map<string, ExtractedToolResult> {
  const results = new Map<string, ExtractedToolResult>()
  if (prompt.length === 0) return results
  if (prompt[prompt.length - 1]!.role !== "tool") return results

  let start = prompt.length - 1
  while (start > 0 && prompt[start - 1]!.role === "tool") {
    start -= 1
  }
  for (let i = start; i < prompt.length; i += 1) {
    const message = prompt[i]!
    for (const part of (message as V3ToolMessage).content) {
      if (part.type !== "tool-result") continue
      const extracted = extractToolResultOutput(part.output)
      results.set(part.toolCallId, {
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        ...extracted,
      })
    }
  }
  return results
}
