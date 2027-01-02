// Purpose: Tests for the global #57044 history sanitizer: zero-cost fast path, Antigravity primary no-op, cross-provider switch sanitization, auxiliary-turn sanitization, Review Focus #3 mixed-provider preservation, regular OpenCode part preservation, empty `role: "tool"` removal, and input redaction/output truncation bounds.
// Data & Logic Flow: build `SessionRequestMessage`-shaped fixtures, run `sanitizeProviderExecutedHistory`, assert result counts and in-place message mutations.
// Key Components: sanitizeProviderExecutedHistory.

import { describe, expect, it } from "vitest"
import { sanitizeProviderExecutedHistory, type SanitizeHistoryOptions } from "./history-sanitizer"

const ACP_PROVIDER_ID = "antigravity-provider"
const ANTHROPIC = "anthropic"
const OPENAI = "openai"
const GOOGLE = "google"

function options(targetProviderID: string, kind: SanitizeHistoryOptions["kind"] = "primary"): SanitizeHistoryOptions {
  return { targetProviderID, acpProviderID: ACP_PROVIDER_ID, kind }
}

function textPart(text: string): Record<string, unknown> {
  return { type: "text", text }
}

function toolCall(id: string, name: string, input?: Record<string, unknown>, providerExecuted?: boolean, providerMetadata?: Record<string, unknown>): Record<string, unknown> {
  const part: Record<string, unknown> = { type: "tool-call", id, name }
  if (providerExecuted !== undefined) part.providerExecuted = providerExecuted
  if (input !== undefined) part.input = input
  if (providerMetadata !== undefined) part.providerMetadata = providerMetadata
  return part
}

function toolResult(id: string, name: string, result: unknown, providerExecuted?: boolean, providerMetadata?: Record<string, unknown>): Record<string, unknown> {
  const part: Record<string, unknown> = { type: "tool-result", id, name, result }
  if (providerExecuted !== undefined) part.providerExecuted = providerExecuted
  if (providerMetadata !== undefined) part.providerMetadata = providerMetadata
  return part
}

function withNative(part: Record<string, unknown>, native: Record<string, unknown>): Record<string, unknown> {
  return { ...part, native }
}

function antigravityTag(): Record<string, unknown> {
  return { antigravity: { acpTool: true } }
}

function assistantMessage(content: unknown[]): Record<string, unknown> {
  return { role: "assistant", content }
}

function toolMessage(content: unknown[]): Record<string, unknown> {
  return { role: "tool", content }
}

function userMessage(content: unknown[]): Record<string, unknown> {
  return { role: "user", content }
}

function resultOf(type: string, value: unknown): Record<string, unknown> {
  return { type, value }
}

describe("sanitizeProviderExecutedHistory", () => {
  describe("fast path", () => {
    it("returns without mutating anything when no providerExecuted part exists", () => {
      const grepCall = toolCall("c1", "grep", { pattern: "TODO" }, false)
      const messages = [userMessage([textPart("hello")]), assistantMessage([textPart("hi"), grepCall])]
      const assistantRef = messages[1]
      const before = structuredClone(messages)
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toEqual(before)
      expect(messages[1]).toBe(assistantRef)
    })

    it("returns without mutating anything when messages is empty", () => {
      const messages: Array<Record<string, unknown>> = []
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))
      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toEqual([])
    })

    it("ignores messages without content arrays", () => {
      const messages: Array<Record<string, unknown>> = [{ role: "assistant" }, { role: "tool" }]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))
      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toHaveLength(2)
    })
  })

  describe("activation", () => {
    it("primary turn on Antigravity is an immediate no-op even with providerExecuted parts", () => {
      const part = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const messages = [assistantMessage([part])]
      const assistantRef = messages[0]
      const before = structuredClone(messages)
      const result = sanitizeProviderExecutedHistory(messages, options(ACP_PROVIDER_ID, "primary"))

      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toEqual(before)
      expect(messages[0]).toBe(assistantRef)
    })

    it.each(["anthropic", "openai", "google"] as const)("switching to %s sanitises Antigravity tool-call and result pairs", (target) => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const inlineResult = toolResult("c1", "read", resultOf("text", "file contents"), true, antigravityTag())
      const assistant = assistantMessage([call, inlineResult])
      const trailing = toolMessage([toolResult("c1", "read", resultOf("text", "file contents"), true, antigravityTag())])
      const messages = [assistant, trailing]
      const result = sanitizeProviderExecutedHistory(messages, options(target as SanitizeHistoryOptions["kind"]))

      expect(result).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 1 })
      expect(messages).toHaveLength(1)
      const content = messages[0]!.content as unknown[]
      expect(content).toEqual([
        { type: "text", text: `[Previous tool: read({"path":"/etc/hosts"}) -> completed: file contents]` },
      ])
    })

    it.each(["compaction", "title", "generate"] as const)("auxiliary %s requests sanitise Antigravity providerExecuted parts even on Antigravity", (kind) => {
      const call = toolCall("c1", "write", { path: "/tmp/note.txt", content: "draft" }, true, antigravityTag())
      const messages = [assistantMessage([call])]
      const result = sanitizeProviderExecutedHistory(messages, options(ACP_PROVIDER_ID, kind as SanitizeHistoryOptions["kind"]))

      expect(result).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 0 })
      const content = messages[0]!.content as unknown[]
      expect(content).toEqual([
        { type: "text", text: `[Previous tool: write({"path":"/tmp/note.txt","content":"draft"}) -> completed]` },
      ])
    })

    it("foreign-only providerExecuted parts: full scan runs but nothing is sanitised", () => {
      const part = toolCall("c1", "web_search", { query: "secrets" }, true, { anthropic: { serverTool: true } })
      const messages = [assistantMessage([part])]
      const before = structuredClone(messages)
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toEqual(before)
    })
  })

  describe("Review Focus #3: mixed Antigravity and foreign native server tools", () => {
    it("sanitises only the Antigravity part and leaves Anthropic native web_search untouched", () => {
      const agCall = toolCall("c1", "read", { path: "/etc/passwd" }, true, antigravityTag())
      const agResult = toolResult("c1", "read", resultOf("text", "root:x:0:0"), true, antigravityTag())
      const anthropicCall = toolCall("c2", "web_search", { query: "secret" }, true, { anthropic: { serverTool: true } })
      const anthropicResult = toolResult("c2", "web_search", resultOf("text", "anthropic native result"), true, { anthropic: { serverTool: true } })
      const regularCall = toolCall("c3", "grep", { pattern: "TODO" }, false)
      const assistant = assistantMessage([agCall, anthropicCall, regularCall, agResult])
      const messages = [assistant]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 0 })
      const content = messages[0]!.content as unknown[]
      expect(content).toEqual([
        { type: "text", text: `[Previous tool: read({"path":"/etc/passwd"}) -> completed: root:x:0:0]` },
        anthropicCall,
        regularCall,
      ])
    })

    it("native foreign metadata blocks sanitisation even for a canonical tool name", () => {
      const part = withNative(toolCall("c1", "web_search", { query: "x" }, true), { openai: { web_search: true } })
      const messages = [assistantMessage([part])]
      const before = structuredClone(messages)
      const result = sanitizeProviderExecutedHistory(messages, options(OPENAI))

      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toEqual(before)
    })

    it("providerMetadata with only antigravity plus the acpTool tag is sanitised", () => {
      const part = toolCall("c1", "shell", { command: "echo hi" }, true, { antigravity: { acpTool: true } })
      const messages = [assistantMessage([part])]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result.sanitizedCalls).toBe(1)
      const content = messages[0]!.content as unknown[]
      expect((content[0]! as Record<string, unknown>).type).toBe("text")
    })

    it("native.antigravity.acpTool tag is sanitised", () => {
      const part = withNative(toolCall("c1", "read", { path: "/etc/hosts" }, true), { antigravity: { acpTool: true } })
      const messages = [assistantMessage([part])]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result.sanitizedCalls).toBe(1)
    })
  })

  describe("regular OpenCode tool parts", () => {
    it("providerExecuted !== true tool calls and results are never modified", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, false)
      const result = toolResult("c1", "read", resultOf("text", "contents"), false)
      const foreign = toolResult("c2", "some_native_tool", resultOf("text", "matches"), true)
      const assistant = assistantMessage([call, result])
      const trailing = toolMessage([foreign])
      const messages = [assistant, trailing]
      const before = structuredClone(messages)
      const res = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(res).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
      expect(messages).toEqual(before)
    })

    it("providerExecuted absent parts are left alone by the fast path", () => {
      const part: Record<string, unknown> = { type: "tool-call", id: "c1", name: "read", input: { path: "/etc/hosts" } }
      const messages = [assistantMessage([part])]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))
      expect(result).toEqual({ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 })
    })
  })

  describe("role: \"tool\" message handling", () => {
    it("strips matching tool-result and removes the message when content becomes empty", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const assistant = assistantMessage([call])
      const trailing = toolMessage([toolResult("c1", "read", resultOf("text", "contents"), true, antigravityTag())])
      const messages = [assistant, trailing]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 1 })
      expect(messages).toHaveLength(1)
    })

    it("strips matching tool-result but keeps the message when other results remain", () => {
      const agCall = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const assistant = assistantMessage([agCall])
      const kept = toolResult("c2", "web_search", resultOf("text", "anthropic result"), true, { anthropic: { serverTool: true } })
      const trailing = toolMessage([
        toolResult("c1", "read", resultOf("text", "contents"), true, antigravityTag()),
        kept,
      ])
      const messages = [assistant, trailing]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 0 })
      expect(messages).toHaveLength(2)
      const content = (messages[1] as Record<string, unknown>).content as unknown[]
      expect(content).toEqual([kept])
    })

    it("strips a tool-result without providerExecuted when its call id belongs to a sanitised tool-call", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const result: Record<string, unknown> = { type: "tool-result", id: "c1", name: "read", result: resultOf("text", "contents") }
      const assistant = assistantMessage([call])
      const trailing = toolMessage([result])
      const messages = [assistant, trailing]
      const result_ = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result_).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 1 })
      expect(messages).toHaveLength(1)
    })
  })

  describe("summary format and truncation bounds", () => {
    it("renders completed without output when no matching result was found", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const messages = [assistantMessage([call])]
      sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      const content = messages[0]!.content as unknown[]
      expect(content).toEqual([
        { type: "text", text: `[Previous tool: read({"path":"/etc/hosts"}) -> completed]` },
      ])
    })

    it("renders error status for an error tool result", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const result = toolResult("c1", "read", resultOf("error", "boom"), true, antigravityTag())
      const messages = [assistantMessage([call, result])]
      sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      const content = messages[0]!.content as unknown[]
      expect(content).toEqual([
        { type: "text", text: `[Previous tool: read({"path":"/etc/hosts"}) -> error: boom]` },
      ])
    })

    it("redacts unallowlisted args and bounds brief input to <= 120 chars", () => {
      const longInput = { path: "/etc/hosts", password: "hunter2", note: "x".repeat(300) }
      const call = toolCall("c1", "read", longInput, true, antigravityTag())
      const messages = [assistantMessage([call])]
      sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      const text = (messages[0]!.content as unknown[])[0]! as Record<string, unknown>
      const summary = text.text as string
      expect(summary).not.toContain("hunter2")
      const brief = summary.match(/read\((.*)\) ->/)?.[1]
      expect(brief).toBeDefined()
      expect(brief!.length).toBeLessThanOrEqual(120)
    })

    it("bounds truncated output to <= 300 chars", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const result = toolResult("c1", "read", resultOf("text", "o".repeat(500)), true, antigravityTag())
      const messages = [assistantMessage([call, result])]
      sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      const text = (messages[0]!.content as unknown[])[0]! as Record<string, unknown>
      const summary = text.text as string
      const output = summary.split("-> completed: ")[1]!.replace(/\]$/, "")
      expect(output).toBeDefined()
      expect(output.length).toBeLessThanOrEqual(300)
    })

    it("assistant message with only sanitised parts keeps a text part and is never empty", () => {
      const call = toolCall("c1", "read", { path: "/etc/hosts" }, true, antigravityTag())
      const messages = [assistantMessage([call])]
      const result = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(result.mutated).toBe(true)
      expect(messages).toHaveLength(1)
      const content = messages[0]!.content as unknown[]
      expect(content).toHaveLength(1)
      expect((content[0]! as Record<string, unknown>).type).toBe("text")
    })
  })

  describe("AI SDK shape (toolCallId / toolName / output)", () => {
    it("matches and sanitises AI SDK shaped tool parts", () => {
      const call: Record<string, unknown> = {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "read_file",
        input: { Path: "/etc/hosts" },
        providerExecuted: true,
        providerMetadata: antigravityTag(),
      }
      const result: Record<string, unknown> = {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "read_file",
        output: "file contents",
        providerExecuted: true,
        providerMetadata: antigravityTag(),
      }
      const messages = [assistantMessage([call, result])]
      const res = sanitizeProviderExecutedHistory(messages, options(ANTHROPIC))

      expect(res).toEqual({ mutated: true, sanitizedCalls: 1, removedEmptyToolMessages: 0 })
      const content = messages[0]!.content as unknown[]
      expect(content).toEqual([
        { type: "text", text: `[Previous tool: read({"path":"/etc/hosts"}) -> completed: file contents]` },
      ])
    })
  })
})
