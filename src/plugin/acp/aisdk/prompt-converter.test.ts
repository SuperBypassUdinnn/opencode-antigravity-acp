// Purpose: Tests for convertV3PromptToGemini and extractTrailingToolResults.
// Data & Logic Flow: system/user/assistant/tool messages map to deterministic Gemini contents; trailing role:tool tool-results extract into ExtractedToolResult maps keyed by toolCallId.

import { describe, expect, it } from "vitest"
import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import { convertV3PromptToGemini, type ExtractedToolResult, extractTrailingToolResults } from "./prompt-converter"

function systemMessage(content: string): Extract<LanguageModelV3Prompt[number], { role: "system" }> {
  return { role: "system", content }
}

function userText(text: string): Extract<LanguageModelV3Prompt[number], { role: "user" }> {
  return { role: "user", content: [{ type: "text", text }] }
}

function userFile(data: Uint8Array | string | URL, mediaType: string): Extract<LanguageModelV3Prompt[number], { role: "user" }> {
  return { role: "user", content: [{ type: "file", data, mediaType }] }
}

function assistantText(text: string): Extract<LanguageModelV3Prompt[number], { role: "assistant" }> {
  return { role: "assistant", content: [{ type: "text", text }] }
}

function assistantToolCall(toolCallId: string, toolName: string, input: unknown): Extract<LanguageModelV3Prompt[number], { role: "assistant" }> {
  return { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] }
}

function assistantToolResult(toolCallId: string, toolName: string, output: LanguageModelV3ToolResultOutput): Extract<LanguageModelV3Prompt[number], { role: "assistant" }> {
  return { role: "assistant", content: [{ type: "tool-result", toolCallId, toolName, output }] }
}

function toolMessage(toolCallId: string, toolName: string, output: LanguageModelV3ToolResultOutput): Extract<LanguageModelV3Prompt[number], { role: "tool" }> {
  return { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output }] }
}

describe("convertV3PromptToGemini", () => {
  it("returns empty contents and no systemPrompt for an empty prompt", () => {
    const result = convertV3PromptToGemini([])
    expect(result.contents).toEqual([])
    expect(result.systemPrompt).toBeUndefined()
  })

  it("joins multiple system messages into systemPrompt with \\n\\n separator", () => {
    const result = convertV3PromptToGemini([systemMessage("first"), systemMessage("second")])
    expect(result.systemPrompt).toBe("first\n\nsecond")
    expect(result.contents).toEqual([])
  })

  it("returns undefined systemPrompt when the system content is empty", () => {
    const result = convertV3PromptToGemini([systemMessage("")])
    expect(result.systemPrompt).toBeUndefined()
    expect(result.contents).toEqual([])
  })

  it("converts a user text part into a text part", () => {
    const result = convertV3PromptToGemini([userText("hello world")])
    expect(result.contents).toEqual([{ role: "user", parts: [{ text: "hello world" }] }])
    expect(result.systemPrompt).toBeUndefined()
  })

  it("converts a user Uint8Array file part into base64 inlineData", () => {
    const data = new Uint8Array([1, 2, 3, 255])
    const result = convertV3PromptToGemini([userFile(data, "image/png")])
    expect(result.contents).toEqual([
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from(data).toString("base64") } }],
      },
    ])
  })

  it("passes a base64 string file data through directly", () => {
    const result = convertV3PromptToGemini([userFile("aGVsbG8=", "text/plain")])
    expect(result.contents).toEqual([
      { role: "user", parts: [{ inlineData: { mimeType: "text/plain", data: "aGVsbG8=" } }] },
    ])
  })

  it("represents a URL file part as a clean text fallback", () => {
    const url = new URL("https://example.com/image.png")
    const result = convertV3PromptToGemini([userFile(url, "image/png")])
    expect(result.contents).toEqual([{ role: "user", parts: [{ text: url.toString() }] }])
  })

  it("converts assistant text and reasoning parts, marking reasoning with thought: true", () => {
    const result = convertV3PromptToGemini([
      {
        role: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "reasoning", text: "thinking here" },
        ],
      },
    ])
    expect(result.contents).toEqual([
      {
        role: "model",
        parts: [
          { text: "answer" },
          { text: "thinking here", thought: true },
        ],
      },
    ])
  })

  it("converts assistant tool-call parts into functionCall", () => {
    const input = { path: "/a.ts", old_str: "x" }
    const result = convertV3PromptToGemini([assistantToolCall("c1", "edit", input)])
    expect(result.contents).toEqual([
      {
        role: "model",
        parts: [{ functionCall: { name: "edit", args: input } }],
      },
    ])
  })

  it("converts assistant inline tool-result parts into functionResponse", () => {
    const output: LanguageModelV3ToolResultOutput = { type: "json", value: { ok: true } }
    const result = convertV3PromptToGemini([assistantToolResult("c1", "read", output)])
    expect(result.contents).toEqual([
      {
        role: "model",
        parts: [{ functionResponse: { name: "read", response: output } }],
      },
    ])
  })

  it("converts role: tool messages into role: user functionResponse parts", () => {
    const output: LanguageModelV3ToolResultOutput = { type: "text", value: "hi" }
    const result = convertV3PromptToGemini([toolMessage("c1", "shell", output)])
    expect(result.contents).toEqual([
      {
        role: "user",
        parts: [{ functionResponse: { name: "shell", response: output } }],
      },
    ])
  })

  it("produces deterministic contents for a mixed prompt", () => {
    const prompt: LanguageModelV3Prompt = [
      systemMessage("sys"),
      userText("q"),
      assistantText("a"),
      toolMessage("c1", "read", { type: "text", value: "file" }),
    ]
    const result = convertV3PromptToGemini(prompt)
    expect(result.systemPrompt).toBe("sys")
    expect(result.contents).toEqual([
      { role: "user", parts: [{ text: "q" }] },
      { role: "model", parts: [{ text: "a" }] },
      { role: "user", parts: [{ functionResponse: { name: "read", response: { type: "text", value: "file" } } }] },
    ])
    // Determinism: repeated conversion is identical.
    expect(convertV3PromptToGemini(prompt)).toEqual(result)
  })
})

describe("extractTrailingToolResults", () => {
  it("returns an empty map when the prompt is empty", () => {
    expect(extractTrailingToolResults([])).toEqual(new Map())
  })

  it("returns an empty map when the last message is not role: tool", () => {
    expect(extractTrailingToolResults([userText("last")])).toEqual(new Map())
    expect(extractTrailingToolResults([toolMessage("c1", "read", { type: "text", value: "x" }), userText("last")])).toEqual(new Map())
  })

  it("extracts text output from a trailing role: tool message", () => {
    const result = extractTrailingToolResults([toolMessage("c1", "read", { type: "text", value: "file contents" })])
    expect(Array.from(result.entries())).toEqual([
      ["c1", { toolCallId: "c1", toolName: "read", output: "file contents", isError: false }],
    ])
  })

  it("extracts json output as non-error", () => {
    const result = extractTrailingToolResults([toolMessage("c1", "write", { type: "json", value: { bytes: 12 } })])
    expect(Array.from(result.entries())).toEqual([
      ["c1", { toolCallId: "c1", toolName: "write", output: { bytes: 12 }, isError: false }],
    ])
  })

  it("extracts content output as non-error", () => {
    const result = extractTrailingToolResults([toolMessage("c1", "edit", { type: "content", value: [{ type: "text", text: "diff" }] })])
    expect(Array.from(result.entries())).toEqual([
      ["c1", { toolCallId: "c1", toolName: "edit", output: [{ type: "text", text: "diff" }], isError: false }],
    ])
  })

  it("extracts error-text output as an error", () => {
    const result = extractTrailingToolResults([toolMessage("c1", "shell", { type: "error-text", value: "command not found" })])
    expect(Array.from(result.entries())).toEqual([
      ["c1", { toolCallId: "c1", toolName: "shell", output: "command not found", isError: true }],
    ])
  })

  it("extracts error-json output as an error", () => {
    const result = extractTrailingToolResults([toolMessage("c1", "grep", { type: "error-json", value: { code: 2 } })])
    expect(Array.from(result.entries())).toEqual([
      ["c1", { toolCallId: "c1", toolName: "grep", output: { code: 2 }, isError: true }],
    ])
  })

  it("passes a plain value through as non-error", () => {
    const plain: unknown = "just a string"
    const result = extractTrailingToolResults([toolMessage("c1", "read", plain as LanguageModelV3ToolResultOutput)])
    expect(Array.from(result.entries())).toEqual([
      ["c1", { toolCallId: "c1", toolName: "read", output: "just a string", isError: false }],
    ])
  })

  it("extracts from all trailing tool messages, last write wins per toolCallId", () => {
    const result = extractTrailingToolResults([
      toolMessage("c1", "read", { type: "text", value: "first" }),
      toolMessage("c2", "write", { type: "text", value: "second" }),
      toolMessage("c1", "read", { type: "error-text", value: "overwritten" }),
    ])
    expect(result.get("c1")).toEqual<ExtractedToolResult>({
      toolCallId: "c1",
      toolName: "read",
      output: "overwritten",
      isError: true,
    })
    expect(result.get("c2")).toEqual<ExtractedToolResult>({
      toolCallId: "c2",
      toolName: "write",
      output: "second",
      isError: false,
    })
  })

  it("ignores non-tool-result parts inside role: tool messages", () => {
    const result = extractTrailingToolResults([
      { role: "tool", content: [{ type: "tool-approval-response", approvalId: "a1", approved: true }] },
    ])
    expect(result).toEqual(new Map())
  })
})
