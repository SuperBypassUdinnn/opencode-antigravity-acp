// Purpose: Tests for `createAcpLanguageModelV3`: model identity, doStream header and
// session handling, tool observation, round-trip resume, turn establishment wiring,
// stream cancellation, doGenerate aggregation, and registerTurn gating.

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { Mock } from "vitest"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { AcpTurnHandle, AcpTurnOutcome, AcpTurnSink } from "../runtime"
import type { StructuredTurnParams, StructuredTurnSession } from "../transport"
import type { AcpLanguageModelDeps, RoundTripModelHook } from "./language-model"
import { createAcpLanguageModelV3 } from "./language-model"
import { AcpV3StreamAdapter } from "./stream-adapter"

vi.mock("./stream-adapter", () => {
  const AcpV3StreamAdapter = vi.fn(function (this: any, options: any) {
    this.options = options
    this.onCancel = options?.onCancel
    let controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | null = null
    this.stream = vi.fn(() =>
      new ReadableStream<LanguageModelV3StreamPart>({
        start: (c) => {
          controller = c
        },
        cancel: () => {
          this.onCancel?.()
        },
      }),
    )
    this.enqueue = (part: LanguageModelV3StreamPart) => {
      controller?.enqueue(part)
    }
    this.close = () => {
      controller?.close()
    }
    this.start = vi.fn()
    this.markPromptWritten = vi.fn()
    this.onUpdate = vi.fn()
    this.onTurnDone = vi.fn()
    this.fail = vi.fn()
  })
  return { AcpV3StreamAdapter }
})

beforeEach(() => {
  vi.clearAllMocks()
})

function adapterInstance(): any {
  return vi.mocked(AcpV3StreamAdapter).mock.instances[0]
}

type StartStructuredTurn = (
  params: StructuredTurnParams,
  sink: AcpTurnSink,
) => Promise<StructuredTurnSession>

function makeTurnSession(overrides: Partial<StructuredTurnSession> = {}): StructuredTurnSession {
  const handle: AcpTurnHandle = {
    done: Promise.resolve({
      sessionId: "sess-1",
      modelId: "gemini-4-hydrogen",
      result: { stopReason: "stop" },
    }),
    cancel: vi.fn(),
  }
  return {
    handle,
    key: { kind: "primary", openCodeSessionID: "sess-1" },
    sessionID: "sess-1",
    requestKind: "primary",
    isCompaction: false,
    modelId: "gemini-4-hydrogen",
    promptEstimateTokens: 7,
    toolDisplay: "auto",
    toolNarration: "summary",
    recordVerifiedWindow: vi.fn(),
    notifyParentTurnEnd: vi.fn(),
    ...overrides,
  }
}

function buildDeps(overrides: {
  session?: StructuredTurnSession
  roundTrip?: RoundTripModelHook
  onToolsObserved?: AcpLanguageModelDeps["onToolsObserved"]
  onDiagnostic?: AcpLanguageModelDeps["onDiagnostic"]
} = {}): { deps: AcpLanguageModelDeps; startStructuredTurn: Mock<StartStructuredTurn> } {
  const startStructuredTurn = vi.fn<StartStructuredTurn>().mockResolvedValue(overrides.session ?? makeTurnSession())
  const resolveTurnStack = vi.fn().mockResolvedValue({
    stack: { transport: { startStructuredTurn } },
  })
  const deps: AcpLanguageModelDeps = {
    modelId: "gemini-4-hydrogen",
    resolveTurnStack,
    ...(overrides.roundTrip !== undefined ? { roundTrip: overrides.roundTrip } : {}),
    ...(overrides.onToolsObserved !== undefined ? { onToolsObserved: overrides.onToolsObserved } : {}),
    ...(overrides.onDiagnostic !== undefined ? { onDiagnostic: overrides.onDiagnostic } : {}),
  }
  return { deps, startStructuredTurn }
}

describe("createAcpLanguageModelV3", () => {
  describe("model identity", () => {
    it("exposes the v3 specification, the antigravity provider, and the requested model id", () => {
      const { deps } = buildDeps()
      const model = createAcpLanguageModelV3(deps)

      expect(model.specificationVersion).toBe("v3")
      expect(model.provider).toBe("antigravity-provider")
      expect(model.modelId).toBe("gemini-4-hydrogen")
      expect(model.supportedUrls).toEqual({})
    })
  })

  describe("doStream", () => {
    it("converts the prompt, forwards headers and providerOptions, starts a turn, and returns the adapter stream", async () => {
      const { deps, startStructuredTurn } = buildDeps()
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: {
          "x-opencode-session-id": "sess-1",
          "x-opencode-acp-kind": "chat",
          "x-opencode-model-variant": "high",
          "x-opencode-agent": "plan",
        },
        providerOptions: { google: { thinkingConfig: { thinkingBudget: 1000 } } },
      })
      await Promise.resolve()

      const adapter = adapterInstance()
      expect(deps.resolveTurnStack).toHaveBeenCalledWith("sess-1", "gemini-4-hydrogen")
      expect(startStructuredTurn).toHaveBeenCalledTimes(1)
      const [params, sink] = startStructuredTurn.mock.calls[0]!
      expect(params.modelId).toBe("gemini-4-hydrogen")
      expect(params.contents).toEqual([{ role: "user", parts: [{ text: "hello" }] }])
      expect(params.systemPrompt).toBeUndefined()
      expect(params.headers).toBeInstanceOf(Headers)
      expect(params.headers.get("x-opencode-session-id")).toBe("sess-1")
      expect(params.headers.get("x-opencode-acp-kind")).toBe("chat")
      expect(params.headers.get("x-opencode-model-variant")).toBe("high")
      expect(params.headers.get("x-opencode-agent")).toBe("plan")
      expect(params.body).toEqual({ providerOptions: { google: { thinkingConfig: { thinkingBudget: 1000 } } } })
      expect(params.signal).toBeUndefined()
      expect(sink).toEqual({ onUpdate: expect.any(Function) })

      expect(vi.mocked(AcpV3StreamAdapter)).toHaveBeenCalledTimes(1)
      expect(adapter.options.modelId).toBe("gemini-4-hydrogen")
      expect(adapter.options.promptEstimateTokens).toBe(7)
      expect(adapter.options.displayMode).toBe("native")
      expect(adapter.options.toolNarration).toBe("summary")
      expect(adapter.options.isCompaction).toBe(false)
      expect(adapter.options.sessionID).toBe("sess-1")
      expect(typeof adapter.options.onVerifiedWindow).toBe("function")
      expect(typeof adapter.options.onCancel).toBe("function")
      expect(adapter.start).toHaveBeenCalledTimes(1)
      expect(adapter.markPromptWritten).toHaveBeenCalledTimes(1)
      expect(adapter.stream).toHaveBeenCalledTimes(1)

      expect(adapter.onTurnDone).toHaveBeenCalledWith({ stopReason: "stop" })
      expect(sink).toEqual({ onUpdate: expect.any(Function) })
    })

    it("falls back to the x-opencode-session header when x-opencode-session-id is absent", async () => {
      const { deps, startStructuredTurn } = buildDeps()
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session": "sess-fallback" },
      })
      await Promise.resolve()

      expect(deps.resolveTurnStack).toHaveBeenCalledWith("sess-fallback", "gemini-4-hydrogen")
      const [params] = startStructuredTurn.mock.calls[0]!
      expect(params.headers.get("x-opencode-session-id")).toBeNull()
      expect(params.headers.get("x-opencode-session")).toBe("sess-fallback")
    })

    it("calls onToolsObserved when a session id and tools are present", async () => {
      const onToolsObserved = vi.fn()
      const { deps, startStructuredTurn } = buildDeps({ onToolsObserved })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
        tools: [{ type: "function", name: "read_file", description: "d", inputSchema: {} }],
      })
      await Promise.resolve()

      expect(onToolsObserved).toHaveBeenCalledWith("sess-1", [
        { type: "function", name: "read_file", description: "d", inputSchema: {} },
      ])
      expect(startStructuredTurn).toHaveBeenCalledTimes(1)
    })

    it("never lets an onToolsObserved error break the turn; emits a diagnostic instead", async () => {
      const onToolsObserved = vi.fn().mockImplementation(() => {
        throw new Error("observation boom")
      })
      const onDiagnostic = vi.fn()
      const { deps, startStructuredTurn } = buildDeps({ onToolsObserved, onDiagnostic })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
        tools: [{ type: "function", name: "read_file", description: "d", inputSchema: {} }],
      })
      await Promise.resolve()

      expect(onDiagnostic).toHaveBeenCalledWith(
        "warn",
        expect.stringContaining("onToolsObserved failed"),
        expect.objectContaining({ sessionID: "sess-1" }),
      )
      expect(startStructuredTurn).toHaveBeenCalledTimes(1)
    })

    it("skips tool observation, round-trip resume, and registration when there is no session id", async () => {
      const onToolsObserved = vi.fn()
      const roundTrip = { tryResume: vi.fn(), registerTurn: vi.fn(), onStreamCancel: vi.fn() }
      const { deps, startStructuredTurn } = buildDeps({ onToolsObserved, roundTrip })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: {},
      })
      await Promise.resolve()

      expect(onToolsObserved).not.toHaveBeenCalled()
      expect(roundTrip.tryResume).not.toHaveBeenCalled()
      expect(startStructuredTurn).toHaveBeenCalledTimes(1)
      expect(roundTrip.registerTurn).not.toHaveBeenCalled()
    })

    it("returns the resumed round-trip stream immediately without starting a new agy turn", async () => {
      const resumedStream = new ReadableStream<LanguageModelV3StreamPart>({ start() {} })
      const roundTrip: RoundTripModelHook = {
        tryResume: vi.fn().mockResolvedValue(resumedStream),
        registerTurn: vi.fn(),
        onStreamCancel: vi.fn(),
      }
      const { deps } = buildDeps({ roundTrip })
      const model = createAcpLanguageModelV3(deps)

      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "resume" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })

      expect(deps.roundTrip?.tryResume).toHaveBeenCalledWith("sess-1", [
        { role: "user", content: [{ type: "text", text: "resume" }] },
      ])
      expect(deps.resolveTurnStack).not.toHaveBeenCalled()
      expect(stream).toBe(resumedStream)
    })

    it("proceeds to a normal turn when tryResume returns undefined", async () => {
      const roundTrip = {
        tryResume: vi.fn().mockResolvedValue(undefined),
        registerTurn: vi.fn(),
        onStreamCancel: vi.fn(),
      }
      const { deps, startStructuredTurn } = buildDeps({ roundTrip })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "resume" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })
      await Promise.resolve()

      expect(deps.resolveTurnStack).toHaveBeenCalledTimes(1)
      expect(startStructuredTurn).toHaveBeenCalledTimes(1)
    })

    it("cancelling the returned stream invokes handle.cancel and roundTrip.onStreamCancel", async () => {
      const handleCancel = vi.fn()
      const onStreamCancel = vi.fn()
      const roundTrip: RoundTripModelHook = {
        tryResume: vi.fn().mockResolvedValue(undefined),
        registerTurn: vi.fn(),
        onStreamCancel,
      }
      const session = makeTurnSession({
        handle: {
          done: Promise.resolve({ sessionId: "sess-1", modelId: "gemini-4-hydrogen", result: undefined }),
          cancel: handleCancel,
        },
      })
      const { deps } = buildDeps({ roundTrip, session })
      const model = createAcpLanguageModelV3(deps)

      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })

      await stream.cancel()
      expect(handleCancel).toHaveBeenCalledTimes(1)
      expect(onStreamCancel).toHaveBeenCalledWith("sess-1")
    })

    it("cancelling the stream invokes handle.cancel without roundTrip when no hook is wired", async () => {
      const handleCancel = vi.fn()
      const session = makeTurnSession({
        handle: {
          done: Promise.resolve<AcpTurnOutcome>({ sessionId: "sess-1", modelId: "gemini-4-hydrogen", result: undefined }),
          cancel: handleCancel,
        },
      })
      const { deps } = buildDeps({ session })
      const model = createAcpLanguageModelV3(deps)

      const { stream } = await model.doStream({ prompt: [], headers: {} })

      await stream.cancel()
      expect(handleCancel).toHaveBeenCalledTimes(1)
    })

    it("wires handle.done success to onTurnDone and notifyParentTurnEnd completed", async () => {
      const session = makeTurnSession()
      const { deps } = buildDeps({ session })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })
      await Promise.resolve()
      const adapter = adapterInstance()

      expect(adapter.onTurnDone).toHaveBeenCalledWith({ stopReason: "stop" })
      expect(session.notifyParentTurnEnd).toHaveBeenCalledWith("completed")
    })

    it("wires handle.done failure to adapter.fail and notifyParentTurnEnd failed", async () => {
      const error = new Error("turn failed")
      const session = makeTurnSession({ handle: { done: Promise.reject(error), cancel: vi.fn() } })
      const { deps } = buildDeps({ session })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({ prompt: [], headers: {} })
      await Promise.resolve()
      const adapter = adapterInstance()

      expect(adapter.fail).toHaveBeenCalledWith(error)
      expect(session.notifyParentTurnEnd).toHaveBeenCalledWith("failed")
    })

    it("maps an abort-like rejection to notifyParentTurnEnd cancelled", async () => {
      const abort = new Error("user aborted")
      abort.name = "AbortError"
      const session = makeTurnSession({ handle: { done: Promise.reject(abort), cancel: vi.fn() } })
      const { deps } = buildDeps({ session })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({ prompt: [], headers: {} })
      await Promise.resolve()
      const adapter = adapterInstance()

      expect(adapter.fail).toHaveBeenCalledWith(abort)
      expect(session.notifyParentTurnEnd).toHaveBeenCalledWith("cancelled")
    })

    it("registers the turn with roundTrip for primary non-compaction sessions with a session id", async () => {
      const registerTurn = vi.fn()
      const roundTrip = { tryResume: vi.fn().mockResolvedValue(undefined), registerTurn, onStreamCancel: vi.fn() }
      const session = makeTurnSession()
      const { deps } = buildDeps({ roundTrip, session })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })
      await Promise.resolve()

      expect(registerTurn).toHaveBeenCalledTimes(1)
      const adapter = adapterInstance()
      const call = registerTurn.mock.calls[0]![0]
      expect(call.sessionID).toBe("sess-1")
      expect(call.adapter).toBe(adapter)
      expect(call.handle).toBe(session.handle)
      expect(call.onDone).toBeInstanceOf(Promise)
    })

    it("does not register the turn for compaction sessions", async () => {
      const registerTurn = vi.fn()
      const roundTrip = { tryResume: vi.fn().mockResolvedValue(undefined), registerTurn, onStreamCancel: vi.fn() }
      const session = makeTurnSession({ isCompaction: true, requestKind: "compaction", sessionID: "sess-1" })
      const { deps } = buildDeps({ roundTrip, session })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })
      await Promise.resolve()

      expect(registerTurn).not.toHaveBeenCalled()
    })

    it("does not register the turn when there is no session id", async () => {
      const registerTurn = vi.fn()
      const roundTrip = { tryResume: vi.fn(), registerTurn, onStreamCancel: vi.fn() }
      const session = makeTurnSession({ sessionID: undefined })
      const { deps } = buildDeps({ roundTrip, session })
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: {},
      })
      await Promise.resolve()

      expect(registerTurn).not.toHaveBeenCalled()
    })
  })

  describe("doGenerate", () => {
    it("collects doStream into content, finishReason, usage, and warnings", async () => {
      const { deps } = buildDeps()
      const model = createAcpLanguageModelV3(deps)

      const resultPromise = model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": "sess-1" },
      })
      await new Promise((resolve) => setTimeout(resolve, 0))

      const adapter = adapterInstance()
      adapter.enqueue({ type: "text-delta", id: "text-0", delta: "ab" })
      adapter.enqueue({ type: "text-delta", id: "text-0", delta: "cd" })
      adapter.enqueue({ type: "reasoning-delta", id: "reasoning-0", delta: "thinking" })
      adapter.enqueue({
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "read_file",
        input: "{\"path\":\"/tmp/x\"}",
      })
      adapter.enqueue({ type: "tool-result", toolCallId: "call-1", toolName: "read_file", result: "contents", isError: false })
      adapter.enqueue({
        type: "finish",
        usage: {
          inputTokens: { total: 10, noCache: 6, cacheRead: 4, cacheWrite: 0 },
          outputTokens: { total: 5, text: 3, reasoning: 2 },
        },
        finishReason: { unified: "stop", raw: "stop" },
      })

      adapter.close()

      const result = await resultPromise

      expect(result.content).toEqual([
        { type: "text", text: "abcd" },
        { type: "reasoning", text: "thinking" },
        { type: "tool-call", toolCallId: "call-1", toolName: "read_file", input: "{\"path\":\"/tmp/x\"}" },
        { type: "tool-result", toolCallId: "call-1", toolName: "read_file", result: "contents", isError: false },
      ])
      expect(result.finishReason).toEqual({ unified: "stop", raw: "stop" })
      expect(result.usage).toEqual({
        inputTokens: { total: 10, noCache: 6, cacheRead: 4, cacheWrite: 0 },
        outputTokens: { total: 5, text: 3, reasoning: 2 },
      })
      expect(result.warnings).toEqual([])
    })

    it("rethrows stream error parts", async () => {
      const { deps } = buildDeps()
      const model = createAcpLanguageModelV3(deps)

      const resultPromise = model.doGenerate({ prompt: [], headers: {} })
      await new Promise((resolve) => setTimeout(resolve, 0))

      const adapter = adapterInstance()
      adapter.enqueue({ type: "error", error: new Error("boom") })

      await expect(resultPromise).rejects.toThrow("boom")
    })

    it("defaults to a stop finish reason with empty usage when the stream ends without finish", async () => {
      const { deps } = buildDeps()
      const model = createAcpLanguageModelV3(deps)

      const resultPromise = model.doGenerate({ prompt: [], headers: {} })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const adapter = adapterInstance()
      adapter.enqueue({ type: "text-delta", id: "text-0", delta: "ok" })
      adapter.close()

      const result = await resultPromise

      expect(result.content).toEqual([{ type: "text", text: "ok" }])
      expect(result.finishReason).toEqual({ unified: "stop", raw: undefined })
      expect(result.usage).toEqual({
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      })
      expect(result.warnings).toEqual([])
    })

    it("forwards asynchronous AcpUpdate frames arriving after startStructuredTurn resolves", async () => {
      const { deps, startStructuredTurn } = buildDeps()
      const model = createAcpLanguageModelV3(deps)
      await model.doStream({ prompt: [], headers: { "x-opencode-session-id": "s-async" } })

      const sink = startStructuredTurn.mock.calls[0]![1]! as { onUpdate: (u: { sessionId: string; update: Record<string, unknown> }) => void }
      const adapter = adapterInstance()
      sink.onUpdate({
        sessionId: "agy-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live delta" } },
      })

      expect(adapter.onUpdate).toHaveBeenCalledWith({
        sessionId: "agy-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live delta" } },
      })
    })
  })
})
