// Purpose: Tests for `RoundTripCoordinator`: suspend/resume lifecycle, micro-batch
// coalescing and the max-batch cap, overflow queuing, update buffering through the
// stream adapter, and fail-closed failure modes F1, F2a, F2b, F2c, F3, and F5.
// Note: `suspendCall` returns a promise that stays suspended until the call is
// resolved (resume/timeout/teardown), so registrations are never awaited directly.

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { AcpTurnHandle, AcpTurnOutcome } from "../runtime"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { SessionToolExecuteResult } from "../../expose/host-server"
import {
  ROUND_TRIP_COALESCE_MS,
  ROUND_TRIP_MAX_BATCH,
  ROUND_TRIP_MAX_BUFFERED_UPDATES,
  ROUND_TRIP_TIMEOUT_MS,
  RoundTripCoordinator,
} from "./round-trip-coordinator"
import { AcpV3StreamAdapter } from "./stream-adapter"

class FakeAdapter {
  emitRoundTripToolCalls = vi.fn()
  attachNextStream = vi.fn(() => new ReadableStream<LanguageModelV3StreamPart>({ start() {} }))
}

function makeHandle(done: Promise<AcpTurnOutcome>): AcpTurnHandle {
  return { done, cancel: vi.fn() }
}

function registerSession(
  coordinator: RoundTripCoordinator,
  sessionID: string,
  options: { done?: Promise<AcpTurnOutcome> } = {},
): { adapter: AcpV3StreamAdapter; handle: AcpTurnHandle } {
  const adapter = new FakeAdapter() as unknown as AcpV3StreamAdapter
  const done = options.done ?? new Promise<AcpTurnOutcome>(() => {})
  const handle: AcpTurnHandle = makeHandle(done)
  coordinator.registerTurn({ sessionID, adapter, handle, onDone: done.then(() => undefined) })
  return { adapter, handle }
}

function toolResultPrompt(calls: Array<{ callID: string; output: LanguageModelV3ToolResultOutput }>): LanguageModelV3Prompt {
  return [
    { role: "user", content: [{ type: "text", text: "resume" }] },
    ...calls.map(({ callID, output }) => ({
      role: "tool" as const,
      content: [{ type: "tool-result" as const, toolCallId: callID, toolName: "shell", output }],
    })),
  ]
}

async function drainStream(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  expected: number,
): Promise<LanguageModelV3StreamPart[]> {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  try {
    for (let i = 0; i < expected; i += 1) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value!)
    }
  } finally {
    reader.releaseLock()
  }
  return parts
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("RoundTripCoordinator constants", () => {
  it("exports the round-trip limits", () => {
    expect(ROUND_TRIP_TIMEOUT_MS).toBe(300_000)
    expect(ROUND_TRIP_COALESCE_MS).toBe(25)
    expect(ROUND_TRIP_MAX_BATCH).toBe(8)
    expect(ROUND_TRIP_MAX_BUFFERED_UPDATES).toBe(256)
  })
})

describe("RoundTripCoordinator", () => {
  describe("suspendCall without an active bridge", () => {
    it("fails closed immediately with no active turn error", async () => {
      const coordinator = new RoundTripCoordinator()

      const result = await coordinator.suspendCall("unknown", {
        callID: "c1",
        tool: "shell",
        input: { command: "echo hi" },
      })

      expect(result).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "No active turn for round-trip execution" },
      })
      expect(
        await coordinator.tryResume("unknown", [{ role: "user", content: [{ type: "text", text: "x" }] }]),
      ).toBeUndefined()
    })
  })

  describe("single suspend / resume", () => {
    it("buffers inside the coalesce window, flushes to emitRoundTripToolCalls, and resolves on matching tryResume", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { adapter } = registerSession(coordinator, "s1")

      const suspended = coordinator.suspendCall("s1", {
        callID: "c1",
        tool: "shell",
        input: { command: "echo hi" },
      })
      expect(adapter.emitRoundTripToolCalls).not.toHaveBeenCalled()

      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(1)
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledWith([
        { toolCallId: "c1", toolName: "shell", input: { command: "echo hi" } },
      ])

      const stream = await coordinator.tryResume("s1", toolResultPrompt([{ callID: "c1", output: { type: "text", value: "hello world" } }]))
      expect(adapter.attachNextStream).toHaveBeenCalledTimes(1)
      expect(stream).toBeDefined()

      const result = await suspended
      expect(result).toEqual({
        status: "completed",
        callID: "c1",
        content: [{ type: "text", text: "hello world" }],
        output: "hello world",
      })
    })

    it("converts plain string and error outputs into SessionToolExecuteResult shapes", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { adapter } = registerSession(coordinator, "s2")

      const plain = coordinator.suspendCall("s2", { callID: "c1", tool: "read_file", input: { path: "/tmp/x" } })
      const errored = coordinator.suspendCall("s2", { callID: "c2", tool: "shell", input: { command: "false" } })
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledWith([
        { toolCallId: "c1", toolName: "read_file", input: { path: "/tmp/x" } },
        { toolCallId: "c2", toolName: "shell", input: { command: "false" } },
      ])

      const stream = await coordinator.tryResume("s2", [
        { role: "user", content: [{ type: "text", text: "resume" }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read_file", output: { type: "text", value: "raw output" } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c2", toolName: "shell", output: { type: "error-text", value: "kaboom" } }] },
      ])
      expect(stream).toBeDefined()

      expect(await plain).toEqual({
        status: "completed",
        callID: "c1",
        content: [{ type: "text", text: "raw output" }],
        output: "raw output",
      })
      expect(await errored).toEqual({
        status: "error",
        callID: "c2",
        error: { message: "kaboom" },
      })
    })
  })

  describe("micro-batch coalescing and cap", () => {
    it("coalesces parallel calls within the window into one batch", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 50, maxBatch: 3 })
      const { adapter } = registerSession(coordinator, "s3")

      coordinator.suspendCall("s3", { callID: "c1", tool: "shell", input: {} })
      coordinator.suspendCall("s3", { callID: "c2", tool: "subagent", input: {} })
      coordinator.suspendCall("s3", { callID: "c3", tool: "skill", input: {} })

      // The third call reaches maxBatch and flushes immediately; no timer flush follows.
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(1)
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledWith([
        { toolCallId: "c1", toolName: "shell", input: {} },
        { toolCallId: "c2", toolName: "subagent", input: {} },
        { toolCallId: "c3", toolName: "skill", input: {} },
      ])

      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(1)
    })

    it("flushes a partial batch when the coalesce timer fires", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { adapter } = registerSession(coordinator, "s4")

      coordinator.suspendCall("s4", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(1)
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledWith([
        { toolCallId: "c1", toolName: "shell", input: {} },
      ])
    })

    it("caps a batch at maxBatch and queues the overflow for the next resumption", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 50, maxBatch: 8 })
      const { adapter } = registerSession(coordinator, "s5")

      for (let i = 1; i <= 10; i += 1) {
        coordinator.suspendCall("s5", { callID: `c${i}`, tool: "shell", input: { index: i } })
      }

      // The 8th call reaches the cap and flushes immediately; 9th and 10th queue.
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(1)
      expect(adapter.emitRoundTripToolCalls).toHaveBeenLastCalledWith([
        { toolCallId: "c1", toolName: "shell", input: { index: 1 } },
        { toolCallId: "c2", toolName: "shell", input: { index: 2 } },
        { toolCallId: "c3", toolName: "shell", input: { index: 3 } },
        { toolCallId: "c4", toolName: "shell", input: { index: 4 } },
        { toolCallId: "c5", toolName: "shell", input: { index: 5 } },
        { toolCallId: "c6", toolName: "shell", input: { index: 6 } },
        { toolCallId: "c7", toolName: "shell", input: { index: 7 } },
        { toolCallId: "c8", toolName: "shell", input: { index: 8 } },
      ])

      const stream = await coordinator.tryResume("s5", toolResultPrompt([{ callID: "c1", output: { type: "text", value: "ok" } }]))
      expect(stream).toBeDefined()

      // Only c1 matched; c2..c8 remain pending, c9/c10 drain into a new batch.
      expect(adapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(2)
      expect(adapter.emitRoundTripToolCalls).toHaveBeenLastCalledWith([
        { toolCallId: "c9", toolName: "shell", input: { index: 9 } },
        { toolCallId: "c10", toolName: "shell", input: { index: 10 } },
      ])
    })
  })

  describe("update buffering through the adapter during suspension", () => {
    it("buffers AcpUpdate frames while suspended, caps at 256, and drains them in order on attachNextStream", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const adapter = new AcpV3StreamAdapter({
        modelId: "gemini-4-hydrogen",
        promptEstimateTokens: 0,
        displayMode: "native",
        sessionID: "s6",
      })
      adapter.start()
      const done = new Promise<AcpTurnOutcome>(() => {})
      const handle: AcpTurnHandle = makeHandle(done)
      coordinator.registerTurn({ sessionID: "s6", adapter, handle, onDone: done.then(() => undefined) })

      coordinator.suspendCall("s6", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))
      // The step stream is closed with finishReason "tool-calls"; the controller is detached.

      const updateCount = 300
      for (let i = 0; i < updateCount; i += 1) {
        adapter.onUpdate({
          sessionId: "s6",
          update: { sessionUpdate: "agent_message_chunk", content: { text: `chunk-${i}` } },
        })
      }

      const nextStream = await coordinator.tryResume("s6", toolResultPrompt([{ callID: "c1", output: { type: "text", value: "ok" } }]))
      expect(nextStream).toBeDefined()

      const parts = await drainStream(nextStream!, 256)
      expect(parts.length).toBe(ROUND_TRIP_MAX_BUFFERED_UPDATES)
      expect(parts.every((part) => part.type === "text-delta")).toBe(true)
      await nextStream!.cancel()
    })
  })

  describe("F1: mid-stream cancel", () => {
    it("rejects pending and queued calls and cancels agy", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { handle } = registerSession(coordinator, "s7")

      const first = coordinator.suspendCall("s7", { callID: "c1", tool: "shell", input: {} })
      const second = coordinator.suspendCall("s7", { callID: "c2", tool: "subagent", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      coordinator.onStreamCancel("s7")

      expect(await first).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "Turn cancelled by user" },
      })
      expect(await second).toEqual({
        status: "error",
        callID: "c2",
        error: { message: "Turn cancelled by user" },
      })
      expect(handle.cancel).toHaveBeenCalledTimes(1)
      expect(await coordinator.tryResume("s7", [{ role: "user", content: [{ type: "text", text: "x" }] }])).toBeUndefined()
    })
  })

  describe("F2a: orphaned bridge on new user prompt (Review Focus #2)", () => {
    it("tears down the bridge, rejects pending calls, cancels agy, and returns undefined", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { handle } = registerSession(coordinator, "s8")

      const suspended = coordinator.suspendCall("s8", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      const newPrompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "something else" }] }]
      const stream = await coordinator.tryResume("s8", newPrompt)

      expect(stream).toBeUndefined()
      expect(await suspended).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "Interrupted by new prompt" },
      })
      expect(handle.cancel).toHaveBeenCalledTimes(1)

      // A fresh turn can register on the same session after the orphan is cleared.
      const { handle: replacement } = registerSession(coordinator, "s8")
      expect(replacement.cancel).not.toHaveBeenCalled()
    })
  })

  describe("F2b: abortSession", () => {
    it("rejects pending calls with the reason and cancels agy", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { handle } = registerSession(coordinator, "s9")

      const suspended = coordinator.suspendCall("s9", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      coordinator.abortSession("s9", "Session closed")

      expect(await suspended).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "Session closed" },
      })
      expect(handle.cancel).toHaveBeenCalledTimes(1)
      expect(await coordinator.tryResume("s9", toolResultPrompt([{ callID: "c1", output: { type: "text", value: "ok" } }]))).toBeUndefined()
    })
  })

  describe("F2c: watchdog timeout", () => {
    it("rejects the suspended call with a timeout error, cancels agy, and tears down the bridge", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5, timeoutMs: 30 })
      const { handle } = registerSession(coordinator, "s10")

      const suspended = coordinator.suspendCall("s10", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 100))

      expect(await suspended).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "Round-trip tool execution timed out" },
      })
      expect(handle.cancel).toHaveBeenCalledTimes(1)
      expect(await coordinator.tryResume("s10", [{ role: "user", content: [{ type: "text", text: "x" }] }])).toBeUndefined()
    })
  })

  describe("F3: agy turn termination mid-suspension", () => {
    it("rejects pending calls when handle.done settles, clears timers, and removes the bridge", async () => {
      const turnFailed = Promise.reject<AcpTurnOutcome>(new Error("agy child crashed"))
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { handle } = registerSession(coordinator, "s11", { done: turnFailed })

      const suspended = coordinator.suspendCall("s11", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      await expect(turnFailed).rejects.toThrow("agy child crashed")

      const result = await suspended
      expect(result).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "ACP turn terminated before tool result delivery" },
      })
      expect(handle.cancel).toHaveBeenCalledTimes(1)
      expect(await coordinator.tryResume("s11", [{ role: "user", content: [{ type: "text", text: "x" }] }])).toBeUndefined()
    })
  })

  describe("F5: dispose", () => {
    it("aborts every active session with Plugin disposed", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { handle: h1 } = registerSession(coordinator, "s12")
      const { handle: h2 } = registerSession(coordinator, "s13")

      const first = coordinator.suspendCall("s12", { callID: "c1", tool: "shell", input: {} })
      const second = coordinator.suspendCall("s13", { callID: "c2", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      coordinator.dispose()

      expect(await first).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "Plugin disposed" },
      })
      expect(await second).toEqual({
        status: "error",
        callID: "c2",
        error: { message: "Plugin disposed" },
      })
      expect(h1.cancel).toHaveBeenCalledTimes(1)
      expect(h2.cancel).toHaveBeenCalledTimes(1)
    })

    it("is a no-op when no sessions are active", () => {
      const coordinator = new RoundTripCoordinator()
      expect(() => coordinator.dispose()).not.toThrow()
    })
  })

  describe("registerTurn supersession", () => {
    it("tears down an orphaned bridge fail-closed and keeps the new turn active", async () => {
      const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
      const { handle: firstHandle } = registerSession(coordinator, "s14")

      const orphaned = coordinator.suspendCall("s14", { callID: "c1", tool: "shell", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      const { adapter: secondAdapter, handle: secondHandle } = registerSession(coordinator, "s14")

      expect(await orphaned).toEqual({
        status: "error",
        callID: "c1",
        error: { message: "Superseded by new turn" },
      })
      expect(firstHandle.cancel).toHaveBeenCalledTimes(1)

      const fresh = coordinator.suspendCall("s14", { callID: "c2", tool: "subagent", input: {} })
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(secondAdapter.emitRoundTripToolCalls).toHaveBeenCalledTimes(1)
      expect(secondAdapter.emitRoundTripToolCalls).toHaveBeenLastCalledWith([
        { toolCallId: "c2", toolName: "subagent", input: {} },
      ])
      expect(await coordinator.tryResume("s14", toolResultPrompt([{ callID: "c2", output: { type: "text", value: "ok" } }]))).toBeDefined()
      expect(await fresh).toEqual({ status: "completed", callID: "c2", content: [{ type: "text", text: "ok" }], output: "ok" })
    })
  })
})
