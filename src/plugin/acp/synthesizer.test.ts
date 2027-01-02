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

function synth(opts: { promptEstimateTokens?: number } = {}): SseSynthesizer {
  const s = new SseSynthesizer({
    modelId: "gemini-4-neon-high",
    promptEstimateTokens: opts.promptEstimateTokens ?? 0,
  })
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
      `data: {"candidates":[{"index":0,"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":0,"candidatesTokenCount":5,"totalTokenCount":7,"thoughtsTokenCount":2,"cachedContentTokenCount":0}}\n\n`,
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

  it("derives prompt and cache from attributed occupancy and result proportions", () => {
    const s = synth({ promptEstimateTokens: 10 })
    s.markPromptWritten()
    s.onUpdate(messageChunk("part"))
    s.onUpdate(usageUpdate({ used: 1000, size: 1_048_576 }))
    s.onTurnDone({
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 30, cachedWriteTokens: 10, totalTokens: 57 },
    })
    const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
    expect(frame.usageMetadata).toEqual({
      promptTokenCount: 1000,
      candidatesTokenCount: 5,
      totalTokenCount: 1007,
      thoughtsTokenCount: 2,
      cachedContentTokenCount: 600,
    })
  })

  it("bounds cumulative multi-step totals to attributed occupancy when per-step metadata is absent", () => {
    const s = synth({ promptEstimateTokens: 100 })
    s.markPromptWritten()
    s.onUpdate(messageChunk("working"))
    s.onUpdate(usageUpdate({ used: 281_507, size: 1_048_576 }))
    s.onTurnDone({
      stopReason: "end_turn",
      usage: { inputTokens: 0, outputTokens: 39_420, thoughtTokens: 7_853, cachedReadTokens: 12_678_526, cachedWriteTokens: 0, totalTokens: 12_725_799 },
    })
    const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
    expect(frame.usageMetadata).toEqual({
      promptTokenCount: 281_507 - 875 - 174,
      candidatesTokenCount: 875,
      totalTokenCount: 281_507,
      thoughtsTokenCount: 174,
      cachedContentTokenCount: 281_507 - 875 - 174,
    })
  })

  it("uses exact final-step _meta.antigravity.turnUsage delta across multi-step tool turns without double-counting", () => {
    const s = synth({ promptEstimateTokens: 100 })
    s.markPromptWritten()
    s.onUpdate(thoughtChunk("step 1 thinking"))
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "usage_update",
        used: 12_424,
        size: 1_048_576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 12_102,
              outputTokens: 322,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 279,
              totalTokens: 12_424,
            },
          },
        },
      },
    })
    s.onUpdate(messageChunk("final answer"))
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "usage_update",
        used: 12_506,
        size: 1_048_576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 14_668,
              outputTokens: 377,
              cachedReadTokens: 9_885,
              cachedWriteTokens: 0,
              thoughtTokens: 313,
              totalTokens: 24_930,
            },
          },
        },
      },
    })
    s.onTurnDone({
      stopReason: "end_turn",
      usage: {
        inputTokens: 14_668,
        outputTokens: 377,
        cachedReadTokens: 9_885,
        cachedWriteTokens: 0,
        thoughtTokens: 313,
        totalTokens: 24_930,
      },
    })
    const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
    expect(frame.usageMetadata).toEqual({
      promptTokenCount: 12_451,
      candidatesTokenCount: 21,
      thoughtsTokenCount: 34,
      totalTokenCount: 12_506,
      cachedContentTokenCount: 9_885,
    })
  })

  it("captures step 1 turnUsage baseline when step 1 emits usage_update before tool_call without prior text/thought", () => {
    const s = synth({ promptEstimateTokens: 100 })
    s.markPromptWritten()
    // Step 1: agy invokes a tool directly without thought/message text, emitting
    // usage_update just before tool_call while outputProduced is still false.
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "usage_update",
        used: 11_811,
        size: 1_048_576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 11_747,
              outputTokens: 64,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 40,
              totalTokens: 11_811,
            },
          },
        },
      },
    })
    s.onUpdate(toolCall("run_command", "in_progress"))
    s.onUpdate(messageChunk("acp-engine-ok"))
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "usage_update",
        used: 11_894,
        size: 1_048_576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 14_066,
              outputTokens: 138,
              cachedReadTokens: 9_501,
              cachedWriteTokens: 0,
              thoughtTokens: 64,
              totalTokens: 23_705,
            },
          },
        },
      },
    })
    s.onTurnDone({
      stopReason: "end_turn",
      usage: {
        inputTokens: 14_066,
        outputTokens: 138,
        cachedReadTokens: 9_501,
        cachedWriteTokens: 0,
        thoughtTokens: 64,
        totalTokens: 23_705,
      },
    })
    const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
    expect(frame.usageMetadata).toEqual({
      promptTokenCount: 11_820,
      candidatesTokenCount: 50,
      thoughtsTokenCount: 24,
      totalTokenCount: 11_894,
      cachedContentTokenCount: 9_501,
    })
  })

  it("falls back to the prompt estimate without attributed occupancy", () => {
    const s = synth({ promptEstimateTokens: 400 })
    s.markPromptWritten()
    s.onUpdate(messageChunk("ok"))
    s.onTurnDone({
      stopReason: "end_turn",
      usage: { inputTokens: 12, outputTokens: 3, thoughtTokens: 1, cachedReadTokens: 9, cachedWriteTokens: 0, totalTokens: 25 },
    })
    const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
    expect(frame.usageMetadata.promptTokenCount).toBe(400)
    // Spec 3.1 scales cache read against the resolved promptTokens (estimate fallback here):
    // round(400 * 9 / (12 + 9)) = 171.
    expect(frame.usageMetadata.cachedContentTokenCount).toBe(171)
    expect(frame.usageMetadata.totalTokenCount).toBe(404)
  })

  it("falls back to estimate when attributed occupancy is zero and zeroes missing result usage", () => {
    const s = synth({ promptEstimateTokens: 400 })
    s.markPromptWritten()
    s.onUpdate(messageChunk("ok"))
    s.onUpdate(usageUpdate({ used: 0, size: 1_048_576 }))
    s.onTurnDone({ stopReason: "end_turn" })
    const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
    expect(frame.usageMetadata).toEqual({
      promptTokenCount: 400,
      candidatesTokenCount: 0,
      totalTokenCount: 400,
      thoughtsTokenCount: 0,
      cachedContentTokenCount: 0,
    })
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

  it("usage_update records context occupancy (used, size) and emits progressive usageMetadata frames", () => {
    const s = synth()
    s.markPromptWritten()
    // Output must be produced before a usage_update can be attributed to the
    // turn (spec 7.1.1).
    s.onUpdate(messageChunk("part"))
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 }))
    s.onUpdate(usageUpdate({ used: 800_000, size: 1_048_576 }))
    s.onTurnDone({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 13, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 23 } })
    const usageFrames = s.chunks().filter((c) => c.includes("usageMetadata"))
    expect(usageFrames).toHaveLength(3)
    // Two progressive occupancy-only frames precede the final turn-done frame.
    expect(JSON.parse(usageFrames[0]!.slice(5).slice(0, -2))).toEqual({
      usageMetadata: { promptTokenCount: 400_000, totalTokenCount: 400_000 },
    })
    expect(JSON.parse(usageFrames[1]!.slice(5).slice(0, -2))).toEqual({
      usageMetadata: { promptTokenCount: 800_000, totalTokenCount: 800_000 },
    })
    // Attributed occupancy (800,000) drives final prompt; output and thought come from the turn result.
    expect(usageFrames[2]).toContain("totalTokenCount\":800013")
    expect(usageFrames[2]).toContain("promptTokenCount\":800000")
    expect(usageFrames[2]).toContain("cachedContentTokenCount\":0")
    expect(s.occupancy()).toEqual({ used: 800_000, size: 1_048_576 })
  })

  it("progressive usage frames deduplicate unchanged values, clamp to model window, and stay monotonic mid-turn", () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(messageChunk("working"))
    s.onUpdate(usageUpdate({ used: 0, size: 1_048_576 })) // ignored (non-positive)
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 }))
    s.onUpdate(usageUpdate({ used: 400_000, size: 1_048_576 })) // duplicate suppressed
    s.onUpdate(usageUpdate({ used: 220_000, size: 1_048_576 })) // transient mid-turn drop suppressed
    s.onUpdate(usageUpdate({ used: 2_000_000, size: 2_000_000 })) // clamped to 1_048_576
    s.onUpdate(usageUpdate({ used: 1_500_000, size: 2_000_000 })) // still clamps to 1_048_576 -> suppressed
    const usageFrames = s
      .chunks()
      .filter((c) => c.includes("usageMetadata"))
      .map((c) => JSON.parse(c.slice(5).slice(0, -2)))
    expect(usageFrames).toEqual([
      { usageMetadata: { promptTokenCount: 400_000, totalTokenCount: 400_000 } },
      { usageMetadata: { promptTokenCount: 1_048_576, totalTokenCount: 1_048_576 } },
    ])
    // Peak occupancy retains the maximum observed value.
    expect(s.occupancy()).toEqual({ used: 2_000_000, size: 2_000_000 })
  })

  it("delivers progressive usageMetadata frames over stream() before onTurnDone", async () => {
    const s = synth()
    s.markPromptWritten()
    const reader = s.stream().getReader()
    s.onUpdate(messageChunk("step 1"))
    expect(new TextDecoder().decode((await reader.read()).value!)).toContain('"text":"step 1"')
    s.onUpdate(usageUpdate({ used: 310_000, size: 1_048_576 }))
    const liveUsage = new TextDecoder().decode((await reader.read()).value!)
    expect(JSON.parse(liveUsage.slice(5).slice(0, -2))).toEqual({
      usageMetadata: { promptTokenCount: 310_000, totalTokenCount: 310_000 },
    })
    s.onTurnDone(result)
    const finalFrame = new TextDecoder().decode((await reader.read()).value!)
    expect(finalFrame).toContain('"finishReason":"STOP"')
    expect((await reader.read()).done).toBe(true)
  })

  it("fail() persists attributed verified window and retains progressive usage frames", () => {
    const windows: Array<{ modelId: string; used: number; size: number }> = []
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      onVerifiedWindow: (modelId, window) => {
        windows.push({ modelId, used: window.used, size: window.size })
      },
    })
    s.start()
    s.markPromptWritten()
    s.onUpdate(messageChunk("part"))
    s.onUpdate(usageUpdate({ used: 500_000, size: 1_048_576 }))
    s.fail(new Error("aborted"))
    expect(windows).toEqual([{ modelId: "gemini-4-neon-high", used: 500_000, size: 1_048_576 }])
    expect(s.chunks().some((c) => c.includes('"promptTokenCount":500000'))).toBe(true)
  })

  it("usage_update no longer accumulates inputTokens or outputTokens", () => {
    const s = synth()
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "usage_update", inputTokens: 999, outputTokens: 999 } })
    s.onTurnDone({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 13, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 23 } })
    const usageFrames = s.chunks().filter((c) => c.includes("usageMetadata"))
    expect(usageFrames[0]).toContain("totalTokenCount\":13")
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
      baseURL: "https://antigravity-provider.invalid/v1beta",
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

  it("frames with progressive usage_update chunks parse cleanly through @ai-sdk/google", async () => {
    const s = synth()
    s.markPromptWritten()
    s.onUpdate(messageChunk("PO"))
    s.onUpdate(usageUpdate({ used: 350_000, size: 1_048_576 }))
    s.onUpdate(messageChunk("NG"))
    s.onUpdate(usageUpdate({ used: 420_000, size: 1_048_576 }))
    s.onTurnDone({
      stopReason: "end_turn",
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        thoughtTokens: 2,
        cachedReadTokens: 80,
        cachedWriteTokens: 0,
        totalTokens: 107,
      },
    })
    const sse = s.chunks().join("")
    const google = createGoogleGenerativeAI({
      apiKey: "test",
      baseURL: "https://antigravity-provider.invalid/v1beta",
      fetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    })
    const { stream } = await google("gemini-4-neon-high").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })
    let text = ""
    let finishReason: unknown
    let finalUsage: unknown
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const part = value as { type: string; delta?: string; finishReason?: unknown; usage?: unknown }
      if (part.type === "text-delta") text += part.delta
      if (part.type === "finish") {
        finishReason = part.finishReason
        finalUsage = part.usage
      }
    }
    expect(text).toBe("PONG")
    expect(finishReason).toEqual({ unified: "stop", raw: "STOP" })
    expect(finalUsage).toMatchObject({
      inputTokens: { total: 420_000, cacheRead: 336_000 },
      outputTokens: { text: 5, reasoning: 2 },
    })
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

  it("drops updates after the consumer cancels the stream without throwing", async () => {
    const s = synth()
    const stream = s.stream()
    const reader = stream.getReader()
    s.onUpdate(messageChunk("first"))
    expect((await reader.read()).done).toBe(false)
    await reader.cancel()
    const before = s.chunks().join("")
    // agy keeps producing updates for a turn the host abandoned; none may
    // reach the cancelled controller or throw.
    expect(() => {
      s.onUpdate(messageChunk("late"))
      s.onTurnDone(result)
      s.fail(new Error("late failure"))
    }).not.toThrow()
    expect(s.chunks().join("")).toBe(before)
    // A stream created after cancellation stays closed and flushes nothing.
    const again = s.stream()
    const againReader = again.getReader()
    expect((await againReader.read()).done).toBe(true)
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

  it("separates narration from preceding prose without a trailing newline", () => {
    const s = synth()
    s.onUpdate(messageChunk("Ditemukan adanya bug...\nAku akan investigasi di bagian fatal."))
    s.onUpdate(toolCall("Read File a.ts", "in_progress", "call_1"))
    s.onUpdate(toolCall("Read File b.ts", "in_progress", "call_2"))
    s.onUpdate(messageChunk("Selesai."))
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe(
      "Ditemukan adanya bug...\nAku akan investigasi di bagian fatal.\n[tool] Read File a.ts\n[tool] Read File b.ts\nSelesai.",
    )
  })

  it("does not add a blank line when preceding prose already ends with a newline", () => {
    const s = synth()
    s.onUpdate(messageChunk("Investigating now.\n"))
    s.onUpdate(toolCall("Read File a.ts", "in_progress", "call_1"))
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe("Investigating now.\n[tool] Read File a.ts\n")
  })

  it("preserves exact agent_message text without adding a trailing newline", () => {
    const s = synth()
    s.onUpdate(messageChunk("Only explanation."))
    s.onUpdate(messageChunk(" Still same line."))
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe("Only explanation. Still same line.")
  })

  it("does not let an empty text chunk clobber newline tracking before narration", () => {
    const s = synth()
    s.onUpdate(messageChunk("Checking."))
    s.onUpdate(messageChunk(""))
    s.onUpdate(toolCall("Read File a.ts", "in_progress", "call_1"))
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe("Checking.\n[tool] Read File a.ts\n")
  })

  it("emits no narration in off mode", () => {
    const s = new SseSynthesizer({ modelId: "gemini-4-neon-high", promptEstimateTokens: 0, toolNarration: "off" })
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
    const s = new SseSynthesizer({ modelId: "gemini-4-neon-high", promptEstimateTokens: 0, toolNarration: "full" })
    s.start()
    s.onUpdate(toolCall("echo hi", "execute", "call_1"))
    s.onUpdate(toolCallUpdate("completed", "call_1", "echo hi"))
    s.onTurnDone(result)
    expect(s.chunks().some((c) => c.includes("[tool] echo hi (execute)"))).toBe(true)
    expect(s.chunks().some((c) => c.includes("[tool] echo hi (completed)"))).toBe(true)
  })

  it("synthesizes agy 1.6.7 native call_mcp_tool lifecycle in summary and full modes", () => {
    const toolArgs = { Arguments: { text: "acp-mcp-ok" }, ServerName: "echo-mcp", ToolName: "echo" }
    const base = {
      toolCallId: "call_mcp_1",
      name: "call_mcp_tool",
      kind: "execute",
      title: "MCP Tool echo",
      args: toolArgs,
      rawInput: toolArgs,
    }
    const lifecycle: AcpUpdate[] = [
      { sessionId: "s1", update: { sessionUpdate: "tool_call", ...base, status: "in_progress" } },
      { sessionId: "s1", update: { sessionUpdate: "tool_call_update", ...base, status: "pending" } },
      { sessionId: "s1", update: { sessionUpdate: "tool_call_update", ...base, status: "in_progress" } },
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          ...base,
          status: "completed",
          rawOutput: "acp-mcp-ok",
          content: [{ type: "content", content: { type: "text", text: "acp-mcp-ok" } }],
        },
      },
    ]

    const summary = synth()
    for (const u of lifecycle) summary.onUpdate(u)
    summary.onTurnDone(result)
    const summaryNarrations = summary.chunks().filter((c) => c.includes("[tool]"))
    expect(summaryNarrations).toHaveLength(1)
    expect(summaryNarrations[0]!).toContain("[tool] mcp echo-mcp/echo\\n")

    const full = new SseSynthesizer({ modelId: "gemini-4-neon-high", promptEstimateTokens: 0, toolNarration: "full" })
    full.start()
    for (const u of lifecycle) full.onUpdate(u)
    full.onTurnDone(result)
    const fullNarrations = full.chunks().filter((c) => c.includes("[tool]"))
    // The repeated in_progress for the same call is deduplicated by (call, status).
    expect(fullNarrations).toHaveLength(3)
    expect(fullNarrations[0]!).toContain("[tool] mcp echo-mcp/echo (in_progress)\\n")
    expect(fullNarrations[1]!).toContain("[tool] mcp echo-mcp/echo (pending)\\n")
    expect(fullNarrations[2]!).toContain("[tool] mcp echo-mcp/echo (completed) — acp-mcp-ok\\n")
  })

  it("uses the agy tool summary for the narration label", () => {
    const s = synth()
    s.onUpdate(toolCall("echo hi", "execute", "call_1", "run echo"))
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool]"))
    expect(narrations).toHaveLength(1)
    expect(narrations[0]!).toContain("[tool] echo hi run echo")
  })

  it("narrates write, read and edit as distinct actions on the same File title", () => {
    const s = synth()
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call",
        toolCallId: "w1",
        name: "write_file",
        title: "File ../../tmp/dummy.txt",
        status: "completed",
        rawInput: { Path: "../../tmp/dummy.txt" },
      }),
    )
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call",
        toolCallId: "r1",
        name: "read_file",
        title: "File ../../tmp/dummy.txt",
        status: "completed",
        rawInput: { Path: "../../tmp/dummy.txt", StartLine: 1, EndLine: 10 },
      }),
    )
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call",
        toolCallId: "e1",
        name: "edit_file",
        title: "File ../../tmp/dummy.txt",
        status: "completed",
        rawInput: { Path: "../../tmp/dummy.txt" },
      }),
    )
    s.onTurnDone(result)
    const narrations = s.chunks().filter((c) => c.includes("[tool]"))
    expect(narrations).toHaveLength(3)
    expect(narrations.some((c) => c.includes("[tool] write ../../tmp/dummy.txt"))).toBe(true)
    expect(narrations.some((c) => c.includes("[tool] read ../../tmp/dummy.txt (L1-10)"))).toBe(true)
    expect(narrations.some((c) => c.includes("[tool] edit ../../tmp/dummy.txt"))).toBe(true)
  })

  it("retains edit identity on a sparse tool_call_update with no name or rawInput (Review Focus #1)", () => {
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      toolNarration: "full",
    })
    s.start()
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        name: "edit_file",
        title: "File x.ts",
        status: "in_progress",
        rawInput: { Path: "x.ts", OldStr: "a", NewStr: "b" },
      },
    })
    // Sparse update carries only id + status; the prior identity is retained.
    s.onUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
      },
    })
    s.onTurnDone(result)
    const full = s.chunks().filter((c) => c.includes("[tool]"))
    expect(full).toHaveLength(2)
    expect(full[0]!).toContain("[tool] edit x.ts (in_progress)")
    expect(full[1]!).toContain("[tool] edit x.ts (completed)")
  })

  it("never deduplicates two distinct calls with identical title + status in full mode", () => {
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      toolNarration: "full",
    })
    s.start()
    s.onUpdate(toolCall("write config", "completed", "write_1"))
    s.onUpdate(toolCall("write config", "completed", "write_2"))
    s.onTurnDone(result)
    const full = s.chunks().filter((c) => c.includes("[tool]"))
    expect(full).toHaveLength(2)
    expect(full[0]!).toContain("[tool] write config (completed)")
    expect(full[1]!).toContain("[tool] write config (completed)")
  })
})

describe("SseSynthesizer tool-part gateway", () => {
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  function synthWithGateway(impl: (observation: unknown) => Promise<boolean>) {
    const observations: unknown[] = []
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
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

  it("forwards nested tool content blocks to the gateway", async () => {
    const { s, observations } = synthWithGateway(() => Promise.resolve(true))
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "ok" } }],
      }),
    )
    await flush()
    expect(observations).toEqual([
      {
        toolCallId: "call_1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "ok" } }],
      },
    ])
  })

  it("keeps narrating when no gateway is wired", () => {
    const s = synth()
    s.onUpdate(toolCall("echo test", "execute"))
    expect(s.chunks().some((c) => c.includes("[tool] echo test"))).toBe(true)
  })

  it("carries ACP diff block fields through to the tool observation", async () => {
    const { s, observations } = synthWithGateway(() => Promise.resolve(true))
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call",
        toolCallId: "call_diff",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }],
      }),
    )
    await flush()
    expect(observations).toEqual([
      {
        toolCallId: "call_diff",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
    ])
  })
})

describe("SseSynthesizer display mode", () => {
  it("reports narration mode by default", () => {
    expect(synth().displayMode).toBe("narration")
  })

  it("reports native display mode when constructed for native tool parts", () => {
    const s = new SseSynthesizer({ modelId: "gemini-4-neon-high", promptEstimateTokens: 0, displayMode: "native" })
    s.start()
    expect(s.displayMode).toBe("native")
  })

  it("in native mode a displayed tool call contributes no model text and never leaks raw input", async () => {
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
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
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: async () => false,
    })
    s.start()
    s.onUpdate(toolCall("echo test", "execute"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks().some((c) => c.includes("[tool] echo test"))).toBe(true)
  })
})

describe("SseSynthesizer native tool-start SSE barrier (P-20261228-06)", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it("holds post-tool thought and text chunks until the first native observation resolves, preserving FIFO order", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "run shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "post-tool thought" } } })
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "post-tool text" } } })

    expect(s.chunks()).toHaveLength(0)

    gate.resolve(true)
    await s.flush()

    const joined = s.chunks().join("")
    const thoughtIdx = joined.indexOf("post-tool thought")
    const textIdx = joined.indexOf("post-tool text")
    expect(thoughtIdx).toBeGreaterThanOrEqual(0)
    expect(textIdx).toBeGreaterThan(thoughtIdx)
  })

  it("releases independent tool-start gates in FIFO order without letting slow B block after-A", async () => {
    const gateA = deferred<boolean>()
    const gateB = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: (obs) => (obs.toolCallId === "call_a" ? gateA.promise : gateB.promise),
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_a", title: "shell A", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-A" } } })
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_b", title: "shell B", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-B" } } })

    expect(s.chunks()).toHaveLength(0)

    gateA.resolve(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const mid = s.chunks().join("")
    expect(mid).toContain("after-A")
    expect(mid).not.toContain("after-B")

    gateB.resolve(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const done = s.chunks().join("")
    expect(done.indexOf("after-A")).toBeLessThan(done.indexOf("after-B"))
  })

  it("keeps fallback narration for a later gate in FIFO order when it rejects before an earlier gate resolves", async () => {
    const gateA = deferred<boolean>()
    const gateB = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: (obs) => (obs.toolCallId === "call_a" ? gateA.promise : gateB.promise),
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_a", title: "shell A", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-A" } } })
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_b", title: "shell B", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-B" } } })

    gateB.reject(new Error("rpc B down"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks()).toHaveLength(0)

    gateA.resolve(true)
    await s.flush()
    const joined = s.chunks().join("")
    const afterA = joined.indexOf("after-A")
    const narrateB = joined.indexOf("[tool] shell B")
    const afterB = joined.indexOf("after-B")
    expect(afterA).toBeGreaterThanOrEqual(0)
    expect(narrateB).toBeGreaterThan(afterA)
    expect(afterB).toBeGreaterThan(narrateB)
  })

  it("separates narration fallback in native gated mode without double newlines", async () => {
    const first = deferred<boolean>()
    const second = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      toolNarration: "summary",
      onToolObservation: (obs) => (obs.toolCallId === "call_1" ? first.promise : second.promise),
    })
    s.start()
    s.onUpdate(messageChunk("Checking files."))
    s.onUpdate(toolCall("Read File a.ts", "in_progress", "call_1"))
    s.onUpdate(toolCall("Read File b.ts", "in_progress", "call_2"))
    s.onUpdate(messageChunk("Done."))
    first.resolve(false)
    second.resolve(false)
    await s.flush()
    s.onTurnDone(result)
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe("Checking files.\n[tool] Read File a.ts\n[tool] Read File b.ts\nDone.")
  })

  it("releases the barrier on timeout without duplicating narration when the slow host later resolves true", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 20,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_slow", title: "slow shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-slow" } } })

    expect(s.chunks()).toHaveLength(0)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(s.chunks().join("")).toContain("after-slow")
    expect(s.chunks().join("")).not.toContain("[tool]")

    // Host finishes late and displayed the native card: still zero narration.
    gate.resolve(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks().join("")).not.toContain("[tool]")
  })

  it("narrates fallback exactly once before releasing deferred chunks on false or rejection", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_rej", title: "rejected shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-rej" } } })

    gate.reject(new Error("rpc down"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const joined = s.chunks().join("")
    expect(joined.match(/\[tool\] rejected shell/g)).toHaveLength(1)
    expect(joined.indexOf("[tool] rejected shell")).toBeLessThan(joined.indexOf("after-rej"))
  })

  it("defers onTurnDone STOP frame behind pending chunks and resolves flush() after STOP is buffered", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_end", title: "final shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tail" } } })
    s.onTurnDone({ stopReason: "end_turn" })

    const flushed = s.flush()
    expect(s.chunks()).toHaveLength(0)

    gate.resolve(true)
    await flushed

    const joined = s.chunks().join("")
    const tailIdx = joined.indexOf("tail")
    const stopIdx = joined.indexOf('"finishReason":"STOP"')
    expect(tailIdx).toBeGreaterThanOrEqual(0)
    expect(stopIdx).toBeGreaterThan(tailIdx)
  })

  it("fail() flushes queued content frames immediately without waiting for barrier timeout", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 5000,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_fail", title: "hanging shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before-fail" } } })
    s.fail(new Error("boom"))

    const joined = s.chunks().join("")
    expect(joined.indexOf("before-fail")).toBeGreaterThanOrEqual(0)
    expect(joined.indexOf("boom")).toBeGreaterThan(joined.indexOf("before-fail"))
    expect(joined).toContain('"finishReason":"STOP"')

    gate.resolve(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks().join("")).not.toContain("[tool]")
  })

  it("fail() separates drained gate narration lines from preceding prose without a trailing newline", async () => {
    const first = deferred<boolean>()
    const second = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      toolNarration: "summary",
      onToolObservation: (obs) => (obs.toolCallId === "call_1" ? first.promise : second.promise),
      toolStartBarrierTimeoutMs: 5000,
    })
    s.start()
    s.onUpdate(messageChunk("Checking files."))
    s.onUpdate(toolCall("Read File a.ts", "in_progress", "call_1"))
    s.onUpdate(toolCall("Read File b.ts", "in_progress", "call_2"))

    // Resolve only the second gate so its narration line sits queued in fail().
    second.resolve(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks().join("")).toContain("Checking files.")
    expect(s.chunks().join("")).not.toContain("[tool]")

    s.fail(new Error("boom"))
    const text = s.chunks()
      .map((chunk) => JSON.parse(chunk.slice(5).slice(0, -2)).candidates?.[0]?.content?.parts?.[0]?.text ?? "")
      .join("")
    expect(text).toBe("Checking files.\n[tool] Read File b.ts\nboom")

    first.resolve(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks().join("")).not.toContain("[tool] Read File a.ts")
  })

  it("does not gate SSE frames in narration mode even when onToolObservation is wired", () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "narration",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_n", title: "shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "immediate" } } })

    expect(s.chunks().join("")).toContain("immediate")
  })

  it("does not gate updates to already-started tool calls or id-less observations", async () => {
    const first = deferred<boolean>()
    const second = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: (obs) => (obs.status === "completed" ? second.promise : first.promise),
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    // Id-less tool call never gates.
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call", title: "no id", status: "execute" } })
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-idless" } } })
    expect(s.chunks().join("")).toContain("after-idless")

    // First observation for call_1 gates until resolved.
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "shell", status: "in_progress" }))
    first.resolve(true)
    await s.flush()

    // Subsequent completed update for call_1 stays non-blocking.
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call_update", toolCallId: "call_1", title: "shell", status: "completed" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "after-complete" } } })
    expect(s.chunks().join("")).toContain("after-complete")
  })

  it("keeps usage_update attribution synchronous and bypasses the visual barrier", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    s.markPromptWritten()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_u", title: "shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "usage_update", used: 12345, size: 1000000 } })

    expect(s.occupancy()).toEqual({ used: 12345, size: 1000000 })
    expect(s.chunks().join("")).toContain('"promptTokenCount":12345')
    gate.resolve(true)
    await s.flush()
  })

  it("cancels pending barriers cleanly and ignores late callbacks from an earlier turn", async () => {
    const gate = deferred<boolean>()
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => gate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s.start()
    const reader = s.stream().getReader()
    s.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_c", title: "shell", status: "in_progress" }))
    s.onUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "dropped" } } })
    await reader.cancel()

    gate.resolve(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s.chunks()).toHaveLength(0)

    // Generation guard: late rejection from turn 1 must not pollute turn 2.
    const oldGate = deferred<boolean>()
    const s2 = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: () => oldGate.promise,
      toolStartBarrierTimeoutMs: 500,
    })
    s2.start()
    s2.onUpdate(toolCallFull({ sessionUpdate: "tool_call", toolCallId: "call_old", title: "old shell", status: "in_progress" }))
    s2.start()
    oldGate.reject(new Error("late failure"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(s2.chunks()).toHaveLength(0)
  })

  it("forwards rawOutput and falls back to output on tool_call_update observations", async () => {
    const observed: Array<Record<string, unknown>> = []
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      displayMode: "native",
      onToolObservation: async (obs) => {
        observed.push(obs as unknown as Record<string, unknown>)
        return true
      },
    })
    s.start()
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_raw",
        name: "manage_task",
        status: "completed",
        rawOutput: "No background tasks are currently running.",
      }),
    )
    s.onUpdate(
      toolCallFull({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_out",
        name: "search_web",
        status: "completed",
        output: { text: "Search summary" },
      }),
    )
    await s.flush()
    expect(observed[0]?.rawOutput).toBe("No background tasks are currently running.")
    expect(observed[1]?.rawOutput).toEqual({ text: "Search summary" })
  })

  it("invokes onCancel exactly once when stream consumer cancels", async () => {
    let cancelCount = 0
    const s = new SseSynthesizer({
      modelId: "gemini-4-neon-high",
      promptEstimateTokens: 0,
      onCancel: () => {
        cancelCount += 1
      },
    })
    s.start()
    const stream = s.stream()
    await stream.cancel()
    await stream.cancel().catch(() => undefined)
    expect(cancelCount).toBe(1)
  })
})
