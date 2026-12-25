// Purpose: Tests SseSynthesizer: ACP updates to SSE frames: deltas, tool narration, usage frames, tool-part gateway integration.
// Data & Logic Flow: updates dedupe into SSE data frames; turnDone emits finish with usageMetadata; tool calls narrate once per id unless the host tool-part API claims them.
// Key Components: SseSynthesizer, onUpdate, onTurnDone, fail, stream, chunks, narration modes, occupancy tracking, @ai-sdk/google parsing.

import { describe, expect, it } from "vitest"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { SseSynthesizer } from "./synthesizer"
import type { AcpTurnResult, AcpUpdate } from "./types"

const usage = {
  inputTokens: 10,
  outputTokens: 5,
  thoughtTokens: 2,
  cachedReadTokens: 1,
  cachedWriteTokens: 0,
  totalTokens: 17,
}

function messageChunk(text: string): AcpUpdate {
  return {
    sessionId: "s1",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    },
  }
}

function thoughtChunk(text: string): AcpUpdate {
  return {
    sessionId: "s1",
    update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text },
    },
  }
}

function toolCall(
  title: string,
  status: string,
  id = "call_1",
  toolSummary?: string,
): AcpUpdate {
  return {
    sessionId: "s1",
    update: {
      sessionUpdate: "tool_call",
      id,
      title,
      status,
      ...(toolSummary !== undefined ? { rawInput: { toolSummary } } : {}),
    },
  }
}

function toolCallUpdate(status: string, id = "call_1", title?: string): AcpUpdate {
  return {
    sessionId: "s1",
    update: {
      sessionUpdate: "tool_call_update",
      id,
      ...(title !== undefined ? { title } : {}),
      status,
    },
  }
}

function toolCallFull(update: Record<string, unknown>): AcpUpdate {
  return { sessionId: "s1", update: update as AcpUpdate["update"] }
}

function usageUpdate(occupancy: { used: number; size: number }): AcpUpdate {
  return {
    sessionId: "s1",
    update: {
      sessionUpdate: "usage_update",
      used: occupancy.used,
      size: occupancy.size,
    },
  }
}

function tosNotice(): AcpUpdate {
  return {
    sessionId: "s1",
    update: {
      sessionUpdate: "tos-notice-mid-stream",
      text: "violation of Terms of Service https://antigravity.google.com/appeal",
    },
  }
}

const result: AcpTurnResult = { stopReason: "end_turn", usage }

function synth(): SseSynthesizer {
  const s = new SseSynthesizer({ modelId: "gemini-4-neon-high" })
  s.start()
  return s
}

describe("SseSynthesizer", () => {
  it("pong sequence: one text delta then a finish-only frame with usage totals", () => {
    const s = synth()
    s.onUpdate(messageChunk("PONG"))
    s.onTurnDone(result)
    expect(s.chunks()).toEqual([
      `data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"PONG"}]}}]}\n\n`,
      `data: {"candidates":[{"index":0,"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"totalTokenCount":17,"thoughtsTokenCount":2,"cachedContentTokenCount":1}}\n\n`,
    ])
  })

  it("consecutive deltas are emitted without repeating earlier text", () => {
    const s = synth()
    s.onUpdate(messageChunk("PO"))
    s.onUpdate(messageChunk("NG"))
    s.onTurnDone(result)
    expect(s.chunks()[0]).toContain('"text":"PO"')
    expect(s.chunks()[1]).toContain('"text":"NG"')
    expect(s.chunks()[1]).not.toContain('"text":"PONG"')
  })

  it("emits thinking as a native thought part", () => {
    const s = synth()
    s.onUpdate(thoughtChunk("thinking text"))
    s.onTurnDone(result)
    const first = JSON.parse(s.chunks()[0]!.slice(5).slice(0, -2))
    const parts = first.candidates[0].content.parts
    expect(parts).toEqual([{ text: "thinking text", thought: true }])
    expect(
      parts.some((part: { text?: unknown; thought?: unknown }) => "thinking" in part),
    ).toBe(false)
  })

  it("reports thought tokens in the usage frame", () => {
    const s = synth()
    s.onTurnDone({ stopReason: "end_turn", usage: { ...usage, thoughtTokens: 12 } })
    const frame = JSON.parse(s.chunks()[0]!.slice(5).slice(0, -2))
    expect(frame.usageMetadata.thoughtsTokenCount).toBe(12)
  })

  it("reports prompt-cache read tokens as cachedContentTokenCount in the usage frame", () => {
    const s = synth()
    s.onTurnDone({
      stopReason: "end_turn",
      // Live spike 2026-12-25: agy 1.6.3 carries cachedReadTokens on a real
      // turn (16169 of 20774 inputTokens; cached is a subset of prompt).
      usage: { ...usage, inputTokens: 20774, cachedReadTokens: 16169, totalTokens: 21018 },
    })
    const frame = JSON.parse(s.chunks()[0]!.slice(5).slice(0, -2))
    expect(frame.usageMetadata.cachedContentTokenCount).toBe(16169)
    expect(frame.usageMetadata.promptTokenCount).toBe(20774)
  })

  it("tool call with two status updates emits exactly ONE narration line", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "execute"))
    s.onUpdate(toolCallUpdate("execute"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool] echo test"))
    expect(narrations).toHaveLength(1)
  })

  it("reads the tool call id from the ACP toolCallId field", () => {
    const s = synth()
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc_1",
        title: "echo test",
        status: "execute",
      },
    })
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc_2",
        title: "echo test",
        status: "execute",
      },
    })
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool] echo test"))
    expect(narrations).toHaveLength(2)
  })

  it("usage_update records context occupancy (used, size) instead of token counters", () => {
    const s = synth()
    s.markPromptWritten()
    // Output must be produced before a usage_update can be attributed to the
    // turn (spec 7.1.1).
    s.onUpdate(messageChunk("part"))
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 }))
    s.onUpdate(usageUpdate({ used: 800_000, size: 1_048_576 }))
    s.onTurnDone({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 13, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 23 } })
    const usageFrames = s.chunks().filter((c) => c.includes("usageMetadata"))
    expect(usageFrames).toHaveLength(1)
    // Token counters come from the turn result, not from usage_update.
    expect(usageFrames[0]).toContain("totalTokenCount\":23")
    expect(s.occupancy()).toEqual({ used: 800_000, size: 1_048_576 })
  })

  it("usage_update no longer accumulates inputTokens or outputTokens", () => {
    const s = synth()
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "usage_update", inputTokens: 999, outputTokens: 999 } })
    s.onTurnDone({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 13, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 23 } })
    const usageFrames = s.chunks().filter((c) => c.includes("usageMetadata"))
    expect(usageFrames[0]).toContain("totalTokenCount\":23")
    expect(usageFrames[0]).not.toContain("totalTokenCount\":999")
  })

  it("occupancy tracks the peak used and size across notifications", () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(messageChunk("part")) // output produced: attributes subsequent usage_update
    s.onUpdate(usageUpdate({ used: 100, size: 1000 }))
    s.onUpdate(usageUpdate({ used: 50, size: 2000 }))
    expect(s.occupancy()).toEqual({ used: 100, size: 2000 })
  })

  it("fail() preserves the occupancy accumulated so far", () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(messageChunk("part")) // output produced: attributes the usage_update
    s.onUpdate(usageUpdate({ used: 700_000, size: 1_048_576 }))
    s.fail(new Error("boom"))
    expect(s.occupancy()).toEqual({ used: 700_000, size: 1_048_576 })
  })

  it("usage_update before the prompt is written (setup/resume) is dropped", () => {
    const s = synth()
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 }))
    s.markPromptWritten()
    s.onUpdate(messageChunk("part"))
    // No usage_update arrived after prompt+output, so nothing is attributed.
    expect(s.occupancy()).toEqual({ used: 0, size: 0 })
  })

  it("usage_update after the prompt is written but before any output is dropped", () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 }))
    s.onUpdate(messageChunk("part")) // output comes too late for the earlier update
    expect(s.occupancy()).toEqual({ used: 0, size: 0 })
  })

  it("usage_update is recorded once the prompt was written and the turn produced output", () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(messageChunk("part")) // first output
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 }))
    s.onUpdate(usageUpdate({ used: 800_000, size: 1_048_576 }))
    expect(s.occupancy()).toEqual({ used: 800_000, size: 1_048_576 })
  })

  it("reasoning and tool output also attribute a subsequent usage_update", () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(thoughtChunk("thinking"))
    s.onUpdate(toolCall("echo", "execute", "tc_1"))
    s.onUpdate(usageUpdate({ used: 300_000, size: 1_048_576 }))
    expect(s.occupancy()).toEqual({ used: 300_000, size: 1_048_576 })
  })

  it("tos-notice-mid-stream still ends in the final frame (notice ignored, no text invented/dropped)", () => {
    const s = synth()
    s.onUpdate(messageChunk("hello"))
    s.onUpdate(tosNotice())
    s.onTurnDone(result)
    expect(s.chunks()).toHaveLength(2)
    expect(s.chunks()[0]).toContain('"text":"hello"')
    expect(s.chunks()[1]).toContain('"finishReason":"STOP"')
  })

  it("stream() yields the same bytes as chunks()", async () => {
    const s = synth()
    s.onUpdate(messageChunk("PONG"))
    s.onTurnDone(result)

    const chunks = s.chunks()
    const stream = s.stream()
    const reader = stream.getReader()
    const parts: Uint8Array[] = []
    let done = false
    while (!done) {
      const { value, done: d } = await reader.read()
      done = d
      if (value) parts.push(value)
    }
    const joined = new TextDecoder().decode(Buffer.concat(parts))
    expect(joined).toBe(chunks.join(""))
  })

  it("frames parse through @ai-sdk/google into text deltas and a known stop reason", async () => {
    const s = synth()
    s.onUpdate(messageChunk("PO"))
    s.onUpdate(messageChunk("NG"))
    s.onTurnDone(result)
    const sse = s.chunks().join("")
    const google = createGoogleGenerativeAI({
      apiKey: "test",
      baseURL: "https://antigravity-acp.invalid/v1beta",
      fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    })
    const { stream } = await google("gemini-4-neon-high").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })
    let text = ""
    let finishReason: unknown
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const part = value as { type: string; delta?: string; finishReason?: unknown }
      if (part.type === "text-delta") text += part.delta
      if (part.type === "finish") finishReason = part.finishReason
    }
    expect(text).toBe("PONG")
    expect(finishReason).toEqual({ unified: "stop", raw: "STOP" })
  })

  it("delivers frames pushed after the stream was created", async () => {
    const s = synth()
    s.onUpdate(messageChunk("first"))
    const stream = s.stream()
    const reader = stream.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(new TextDecoder().decode(first.value!)).toContain('"text":"first"')
    s.onUpdate(messageChunk("second"))
    const second = await reader.read()
    expect(second.done).toBe(false)
    expect(new TextDecoder().decode(second.value!)).toContain('"text":"second"')
    // The stream must stay open: no close frame has been pushed yet.
    const notClosed = await Promise.race([
      reader.read(),
      new Promise<{ done: boolean }>((resolve) => setTimeout(() => resolve({ done: false }), 30)),
    ])
    expect(notClosed.done).toBe(false)
    reader.releaseLock()
  })

  it("closes the stream with an error frame", async () => {
    const s = synth()
    const stream = s.stream()
    const reader = stream.getReader()
    s.fail(new Error("boom"))
    const frames: string[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) frames.push(new TextDecoder().decode(value))
    }
    const last = frames[frames.length - 1]!
    const payload = JSON.parse(last.slice(5).slice(0, -2))
    expect(payload.candidates[0].finishReason).toBe("STOP")
    expect(payload.candidates[0].content.parts[0].text).toBe("boom")
  })

  it("emits one narration line for a tool call with several status changes", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "execute", "call_1"))
    s.onUpdate(toolCallUpdate("execute", "call_1"))
    s.onUpdate(toolCallUpdate("completed", "call_1"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool]"))
    expect(narrations).toHaveLength(1)
  })

  it("keeps one narration line per distinct tool call id", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "execute", "call_1"))
    s.onUpdate(toolCall("echo test", "execute", "call_2"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool]"))
    expect(narrations).toHaveLength(2)
  })

  it("reports a failure that arrives after the first status", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "execute", "call_1"))
    s.onUpdate(toolCallUpdate("failed", "call_1"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool]"))
    expect(narrations).toHaveLength(2)
    expect(narrations[1]!).toContain("failed")
  })

  it("emits only the failure line when the first status already failed", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "failed", "call_1"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => /\[tool\] echo test/.test(c))
    expect(narrations).toHaveLength(1)
    expect(narrations[0]!).toContain("failed")
  })

  it("puts each narration line on its own line", () => {
    const s = synth()
    s.onUpdate(toolCall("first call", "execute", "call_1"))
    s.onUpdate(toolCall("second call", "execute", "call_2"))
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toContain("[tool] first call\n[tool] second call")
    // No two narration markers share a line.
    expect(/\[tool\][^\n]*\[tool\]/.test(text)).toBe(false)
  })

  it("starts the answer that follows a narration on its own line", () => {
    const s = synth()
    s.onUpdate(toolCall("first call", "execute", "call_1"))
    s.onUpdate(messageChunk("the answer"))
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe("[tool] first call\nthe answer")
  })

  it("emits no narration in off mode", () => {
    const s = new SseSynthesizer({ modelId: "gemini-4-neon-high", toolNarration: "off" })
    s.start()
    s.onUpdate(toolCall("echo test", "execute", "call_1"))
    s.onTurnDone(result)
    expect(s.chunks().some((c) => c.includes("[tool]"))).toBe(false)
  })

  it("degrades to the title as identity when the payload carries no tool call id", () => {
    const s = synth()
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call", title: "echo test", status: "execute" } })
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call", title: "echo test", status: "completed" } })
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool] echo test"))
    expect(narrations).toHaveLength(1)
  })

  it("keeps the per-status narration in full mode", () => {
    const s = new SseSynthesizer({ modelId: "gemini-4-neon-high", toolNarration: "full" })
    s.start()
    s.onUpdate(toolCall("echo hi", "execute", "call_1"))
    s.onUpdate(toolCallUpdate("completed", "call_1", "echo hi"))
    s.onTurnDone(result)
    expect(s.chunks().some((c) => c.includes("[tool] echo hi execute"))).toBe(true)
    expect(s.chunks().some((c) => c.includes("[tool] echo hi completed"))).toBe(true)
  })

  it("uses the agy tool summary for the narration label", () => {
    const s = synth()
    s.onUpdate(toolCall("echo hi", "execute", "call_1", "run echo"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool]"))
    expect(narrations).toHaveLength(1)
    expect(narrations[0]!).toContain("[tool] run echo")
    expect(narrations[0]!).not.toContain("[tool] echo hi")
  })
})

describe("SseSynthesizer tool-part gateway", () => {
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  function synthWithGateway(impl: (observation: unknown) => Promise<boolean>) {
    const observations: unknown[] = []
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      onToolObservation: (observation) => {
        observations.push(observation)
        return impl(observation)
      },
    })
    s.start()
    return { s, observations }
  }

  it("suppresses narration for calls the host displayed as tool parts", async () => {
    const { s, observations } = synthWithGateway(() => Promise.resolve(true))
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        name: "run_command",
        title: "echo hi",
        status: "in_progress",
        rawInput: { CommandLine: "echo hi", toolSummary: "run echo" },
      }),
    )
    await flush()
    expect(observations).toEqual([
      {
        toolCallId: "call_1",
        name: "run_command",
        title: "echo hi",
        status: "in_progress",
        rawInput: { CommandLine: "echo hi", toolSummary: "run echo" },
      },
    ])
    expect(s.chunks().some((c) => c.includes("[tool]"))).toBe(false)
  })

  it("falls back to narration when the host refuses the reflection", async () => {
    const { s } = synthWithGateway(() => Promise.resolve(false))
    s.onUpdate(toolCall("echo test", "execute"))
    await flush()
    expect(s.chunks().some((c) => c.includes("[tool] echo test"))).toBe(true)
  })

  it("falls back to narration when the reflection rejects", async () => {
    const { s } = synthWithGateway(() => Promise.reject(new Error("No active model step")))
    s.onUpdate(toolCall("echo test", "execute"))
    await flush()
    expect(s.chunks().some((c) => c.includes("[tool] echo test"))).toBe(true)
  })

  it("forwards every status update; the host deduplicates", async () => {
    const { s, observations } = synthWithGateway(() => Promise.resolve(true))
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_1", status: "in_progress" }))
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" }))
    await flush()
    expect(observations).toHaveLength(2)
    expect(s.chunks().some((c) => c.includes("[tool]"))).toBe(false)
  })

  it("keeps narrating when no gateway is wired", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "execute"))
    expect(s.chunks().some((c) => c.includes("[tool] echo test"))).toBe(true)
  })
})

describe("SseSynthesizer display mode", () => {
  it("reports narration mode by default", () => {
    expect(synth().displayMode).toBe("narration")
  })

  it("reports native display mode when constructed for native tool parts", () => {
    const s = new SseSynthesizer({ modelId: "gemini-4-neon-high", displayMode: "native" })
    s.start()
    expect(s.displayMode).toBe("native")
  })

  it("in native mode a displayed tool call contributes no model text and never leaks raw input", async () => {
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      displayMode: "native",
      onToolObservation: async () => true,
    })
    s.start()
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        name: "run_command",
        title: "echo hi",
        status: "in_progress",
        rawInput: { CommandLine: "echo hi", token: "secret" },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    const joined = s.chunks().join("")
    expect(joined).not.toContain("[tool]")
    expect(joined).not.toContain("CommandLine")
    expect(joined).not.toContain("echo hi")
    expect(joined).not.toContain("secret")
  })

  it("in native mode falls back to narration when the host refuses the reflection", async () => {
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      displayMode: "native",
      onToolObservation: async () => false,
    })
    s.start()
    s.onUpdate(toolCall("echo test", "execute"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks().some((c) => c.includes("[tool] echo test"))).toBe(true)
  })
})
