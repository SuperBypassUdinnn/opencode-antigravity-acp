// Purpose: Tests for AcpV3StreamAdapter: text/reasoning block lifecycle, native providerExecuted tool parts, name-lock (Review Focus #1), bridged-call suppression, narration mode, compaction suppression, turn completion/usage/failure/cancel, and round-trip suspend/resume.

import { describe, expect, it, vi } from "vitest"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpToolNarrationMode } from "../dialect"
import type { BridgedCallTracker } from "../../expose/host-server"
import type { AcpToolCallObservation } from "../ports"
import type { AcpTurnResult, AcpUpdate, AcpUsageTokens } from "../types"
import { AcpV3StreamAdapter, ACP_TOOL_PROVIDER_METADATA, ZERO_V3_USAGE } from "./stream-adapter"

function update(sessionUpdate: string, fields: Record<string, unknown> = {}): AcpUpdate {
  return { sessionId: "sess-1", update: { sessionUpdate, ...fields } }
}

function toolObservation(toolCallId: string, fields: Record<string, unknown> = {}): AcpUpdate {
  return update("tool_call_update", { toolCallId, ...fields })
}

function usageUpdate(usage: Partial<AcpUsageTokens>, used?: number, size?: number): AcpUpdate {
  return update("usage_update", {
    used,
    size,
    _meta: { antigravity: { turnUsage: usage } },
  })
}

async function drain(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value!)
  }
  return parts
}

function adapter(options: Partial<ConstructorParameters<typeof AcpV3StreamAdapter>[0]> = {}): AcpV3StreamAdapter {
  return new AcpV3StreamAdapter({
    modelId: "gemini-4-hydrogen",
    promptEstimateTokens: 100,
    displayMode: "native",
    ...options,
  })
}

function textParts(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamPart[] {
  return parts.filter((p) => p.type === "text-start" || p.type === "text-delta" || p.type === "text-end")
}

function reasoningParts(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamPart[] {
  return parts.filter((p) => p.type === "reasoning-start" || p.type === "reasoning-delta" || p.type === "reasoning-end")
}

function toolCallParts(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamPart[] {
  return parts.filter((p) => p.type === "tool-call")
}

function toolResultParts(parts: LanguageModelV3StreamPart[]): LanguageModelV3StreamPart[] {
  return parts.filter((p) => p.type === "tool-result")
}

describe("AcpV3StreamAdapter", () => {
  describe("stream lifecycle", () => {
    it("returns the same stream instance on repeated stream() calls", () => {
      const a = adapter()
      const s1 = a.stream()
      const s2 = a.stream()
      expect(s1).toBe(s2)
    })

    it("start and markPromptWritten do not throw", () => {
      const a = adapter()
      a.start()
      a.markPromptWritten()
      expect(a.stream()).toBeDefined()
    })
  })

  describe("text and reasoning blocks", () => {
    it("emits text-start, text-delta, text-end in order", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(update("agent_message_chunk", { content: { text: "hello" } }))
      a.onUpdate(update("agent_message_chunk", { content: { text: " world" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const texts = textParts(parts)
      expect(texts).toEqual([
        { type: "text-start", id: "text-0" },
        { type: "text-delta", id: "text-0", delta: "hello" },
        { type: "text-delta", id: "text-0", delta: " world" },
        { type: "text-end", id: "text-0" },
      ])
    })

    it("closes an open text block before opening a reasoning block", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(update("agent_message_chunk", { content: { text: "text first" } }))
      a.onUpdate(update("agent_thought_chunk", { content: { text: "thinking" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const texts = textParts(parts)
      const reasoning = reasoningParts(parts)
      expect(texts).toEqual([
        { type: "text-start", id: "text-0" },
        { type: "text-delta", id: "text-0", delta: "text first" },
        { type: "text-end", id: "text-0" },
      ])
      expect(reasoning).toEqual([
        { type: "reasoning-start", id: "reasoning-0" },
        { type: "reasoning-delta", id: "reasoning-0", delta: "thinking" },
        { type: "reasoning-end", id: "reasoning-0" },
      ])
    })

    it("closes open blocks before finish", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(update("agent_message_chunk", { content: { text: "open" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const ends = parts.filter((p) => p.type === "text-end" || p.type === "reasoning-end")
      expect(ends).toEqual([{ type: "text-end", id: "text-0" }])
      const finish = parts.find((p) => p.type === "finish")
      expect(finish).toBeDefined()
    })
  })

  describe("native tool parts (providerExecuted: true)", () => {
    it("emits tool-input-start, tool-input-end, tool-call, tool-result on terminal status", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", {
        name: "edit_file",
        kind: "edit",
        status: "in_progress",
        rawInput: { Path: "/a.ts", OldStr: "x", NewStr: "y" },
      }))
      a.onUpdate(toolObservation("c1", {
        name: "edit_file",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "/a.ts", oldText: "x", newText: "y" }],
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)

      const starts = parts.filter((p) => p.type === "tool-input-start")
      expect(starts).toEqual([{ type: "tool-input-start", id: "c1", toolName: "edit", providerExecuted: true, providerMetadata: ACP_TOOL_PROVIDER_METADATA }])

      const calls = toolCallParts(parts)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ type: "tool-call", toolCallId: "c1", toolName: "edit", providerExecuted: true, providerMetadata: ACP_TOOL_PROVIDER_METADATA })

      const results = toolResultParts(parts)
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ type: "tool-result", toolCallId: "c1", toolName: "edit", isError: false, providerMetadata: ACP_TOOL_PROVIDER_METADATA })
    })

    it("formats edit diffs directly into tool-result.result", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", {
        name: "edit_file",
        kind: "edit",
        status: "completed",
        content: [{ type: "text", text: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y" }],
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const results = toolResultParts(parts)
      expect(results[0]).toMatchObject({ result: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y" })
    })

    it("formats todowrite as an ASCII checklist", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", {
        name: "todowrite",
        kind: "todo",
        status: "completed",
        rawInput: { todos: JSON.stringify([{ content: "do it", status: "completed" }]) },
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const results = toolResultParts(parts)
      expect(results[0]).toMatchObject({ result: "[x] do it" })
    })

    it("emits providerMetadata on every providerExecuted part", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", { name: "read", kind: "read", status: "completed", rawInput: { Path: "/a.ts" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      for (const part of parts) {
        if (part.type === "tool-input-start" || part.type === "tool-call" || part.type === "tool-result") {
          expect(part.providerMetadata).toBe(ACP_TOOL_PROVIDER_METADATA)
          if (part.type === "tool-input-start" || part.type === "tool-call") {
            expect(part.providerExecuted).toBe(true)
          }
        }
      }
    })
  })

  describe("Review Focus #1: toolName stability lock", () => {
    it("keeps the locked canonical toolName when a sparse update carries a mutated name", async () => {
      const a = adapter()
      const stream = a.stream()
      // First observation establishes the locked name "edit" (from edit_file).
      a.onUpdate(toolObservation("c1", {
        name: "edit_file",
        kind: "edit",
        status: "in_progress",
        rawInput: { Path: "/a.ts" },
      }))
      // Sparse update with a different name/title must NOT change the locked name.
      a.onUpdate(toolObservation("c1", {
        name: "write_file",
        title: "File /a.ts",
        status: "completed",
        rawInput: { Path: "/a.ts" },
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const calls = toolCallParts(parts)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ toolCallId: "c1", toolName: "edit" })
      // No tool-input-start with a different name may appear.
      const starts = parts.filter((p) => p.type === "tool-input-start")
      expect(starts.map((p) => (p as { toolName?: string }).toolName)).toEqual(["edit"])
    })
  })

  describe("bridged-call suppression", () => {
    it("suppresses the wrapper card when the bridge handled the call", async () => {
      const tracker: BridgedCallTracker = {
        markActive: vi.fn(),
        consumeHandled: vi.fn(() => true),
      }
      const a = adapter({ sessionID: "sess-1", bridgedCalls: tracker })
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", {
        name: "call_mcp_tool",
        status: "completed",
        rawInput: { ServerName: "opencode-tools", ToolName: "shell" },
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      expect(parts.filter((p) => p.type === "tool-call")).toEqual([])
      expect(parts.filter((p) => p.type === "tool-result")).toEqual([])
    })

    it("surfaces a pre-bridge failure when the bridge did not handle it", async () => {
      const tracker: BridgedCallTracker = {
        markActive: vi.fn(),
        consumeHandled: vi.fn(() => false),
      }
      const a = adapter({ sessionID: "sess-1", bridgedCalls: tracker })
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", {
        name: "call_mcp_tool",
        status: "failed",
        rawInput: { ServerName: "opencode-tools", ToolName: "shell" },
        content: [{ type: "text", text: "denied" }],
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const results = toolResultParts(parts)
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ toolCallId: "c1", isError: true })
    })
  })

  describe("compaction and narration", () => {
    it("suppresses all tool parts on compaction turns", async () => {
      const a = adapter({ isCompaction: true })
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", { name: "read", kind: "read", status: "completed", rawInput: { Path: "/a.ts" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      expect(parts.filter((p) => p.type === "tool-call")).toEqual([])
      expect(parts.filter((p) => p.type === "tool-result")).toEqual([])
    })

    it("emits action-aware narration text deltas in narration mode", async () => {
      const a = adapter({ displayMode: "narration", toolNarration: "summary" })
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", {
        name: "read_file",
        kind: "read",
        status: "in_progress",
        rawInput: { Path: "/a.ts" },
      }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const texts = textParts(parts).map((p) => (p as { delta?: string }).delta).filter(Boolean)
      expect(texts.join("")).toContain("[tool] read /a.ts")
      // No providerExecuted tool parts in narration mode.
      expect(parts.filter((p) => p.type === "tool-call")).toEqual([])
    })

    it("full mode emits every distinct (call, status) transition", async () => {
      const a = adapter({ displayMode: "narration", toolNarration: "full" })
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", { name: "shell", kind: "shell", status: "in_progress", rawInput: { CommandLine: "ls" } }))
      a.onUpdate(toolObservation("c1", { name: "shell", kind: "shell", status: "completed", rawInput: { CommandLine: "ls" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const texts = textParts(parts).map((p) => (p as { delta?: string }).delta).filter(Boolean)
      expect(texts.join("")).toContain("(in_progress)")
      expect(texts.join("")).toContain("(completed)")
    })
  })

  describe("onTurnDone", () => {
    it("auto-closes a dangling tool-input-start with a synthetic terminal tool-call/tool-result", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(toolObservation("c1", { name: "read", kind: "read", status: "in_progress", rawInput: { Path: "/a.ts" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const ends = parts.filter((p) => p.type === "tool-input-end")
      expect(ends).toEqual([{ type: "tool-input-end", id: "c1" }])
      const calls = toolCallParts(parts)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ toolCallId: "c1", toolName: "read", providerExecuted: true })
      const results = toolResultParts(parts)
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ toolCallId: "c1", isError: true })
    })

    it("emits finish with occupancy-derived usage and invokes onVerifiedWindow", async () => {
      const onVerifiedWindow = vi.fn()
      const a = adapter({ modelId: "gemini-4-hydrogen", onVerifiedWindow })
      const stream = a.stream()
      a.onUpdate(usageUpdate({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }, 500, 1_048_576))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream)
      const finish = parts.find((p) => p.type === "finish") as { usage?: unknown; finishReason?: unknown } | undefined
      expect(finish).toBeDefined()
      expect(finish!.usage).toBeDefined()
      expect(finish!.finishReason).toMatchObject({ unified: "stop", raw: "stop" })
      expect(onVerifiedWindow).toHaveBeenCalledWith("gemini-4-hydrogen", { used: 500, size: 1_048_576 })
    })

    it("maps a tool-calls stopReason to finishReason tool-calls", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onTurnDone({ stopReason: "tool_calls", usage: undefined })
      const parts = await drain(stream)
      const finish = parts.find((p) => p.type === "finish") as { finishReason?: unknown } | undefined
      expect(finish!.finishReason).toMatchObject({ unified: "tool-calls", raw: "tool_calls" })
    })
  })

  describe("fail", () => {
    it("emits an error part and closes the stream", async () => {
      const a = adapter()
      const stream = a.stream()
      const error = new Error("boom")
      a.fail(error)
      const parts = await drain(stream)
      const errors = parts.filter((p) => p.type === "error")
      expect(errors).toHaveLength(1)
      expect((errors[0] as { error: unknown }).error).toBe(error)
    })
  })

  describe("cancel", () => {
    it("calls onCancel once when not closing for round trip", () => {
      const onCancel = vi.fn()
      const a = adapter({ onCancel })
      a.stream()
      a.cancel()
      expect(onCancel).toHaveBeenCalledTimes(1)
    })

    it("does not call onCancel when closing for round trip", () => {
      const onCancel = vi.fn()
      const a = adapter({ onCancel })
      a.stream()
      a.emitRoundTripToolCalls([])
      a.cancel()
      expect(onCancel).not.toHaveBeenCalled()
    })
  })

  describe("round-trip suspend/resume", () => {
    it("emitRoundTripToolCalls emits providerExecuted: false tool-calls and a tool-calls finish, then closes without onCancel", async () => {
      const onCancel = vi.fn()
      const a = adapter({ onCancel })
      const stream = a.stream()
      a.emitRoundTripToolCalls([{ toolCallId: "c1", toolName: "shell", input: { cmd: "ls" } }])
      const parts = await drain(stream)
      const calls = toolCallParts(parts)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ type: "tool-call", toolCallId: "c1", toolName: "shell", input: JSON.stringify({ cmd: "ls" }), providerExecuted: false })
      const finish = parts.find((p) => p.type === "finish") as { usage?: unknown; finishReason?: unknown } | undefined
      expect(finish).toBeDefined()
      expect(finish!.usage).toEqual(ZERO_V3_USAGE)
      expect(finish!.finishReason).toMatchObject({ unified: "tool-calls", raw: "tool_calls" })
      expect(onCancel).not.toHaveBeenCalled()
    })

    it("attachNextStream creates a fresh stream, clears closingForRoundTrip, and flushes buffered parts", async () => {
      const a = adapter()
      const stream1 = a.stream()
      // Emit a part, close for round trip (buffering happens after close since controller is nulled).
      a.emitRoundTripToolCalls([])
      // Close stream1 fully by reading to end.
      await drain(stream1)
      const stream2 = a.attachNextStream()
      expect(stream2).not.toBe(stream1)
      a.onUpdate(update("agent_message_chunk", { content: { text: "resumed" } }))
      a.onTurnDone({ stopReason: "stop", usage: undefined })
      const parts = await drain(stream2)
      const texts = textParts(parts)
      expect(texts.map((p) => (p as { delta?: string }).delta).filter(Boolean).join("")).toBe("resumed")
    })
  })

  describe("sparse tool_call_update regressions (live E2E)", () => {
    it("retains initial rawInput and formats structured diff blocks into unified patches on sparse edit completion", async () => {
      const a = adapter()
      const stream = a.stream()
      a.onUpdate(update("tool_call", {
        toolCallId: "e-sparse",
        name: "edit_file",
        title: "File dummy.txt",
        status: "in_progress",
        rawInput: { Path: "dummy.txt", OldStr: "old", NewStr: "new" },
      }))
      a.onUpdate(update("tool_call_update", {
        toolCallId: "e-sparse",
        status: "completed",
        content: [{ type: "diff", path: "dummy.txt", oldText: "old", newText: "new" }],
      }))
      a.onTurnDone({ stopReason: "end_turn", usage: undefined })
      const parts = await drain(stream)
      const calls = toolCallParts(parts)
      const results = toolResultParts(parts)
      expect(calls[0]).toMatchObject({
        toolCallId: "e-sparse",
        toolName: "edit",
        input: JSON.stringify({ path: "dummy.txt", old_str: "old", new_str: "new" }),
      })
      expect(String((results[0] as { result?: unknown }).result)).toContain("-old")
      expect(String((results[0] as { result?: unknown }).result)).toContain("+new")
    })
  })
})
