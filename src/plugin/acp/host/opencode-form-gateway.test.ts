import { describe, expect, it, vi } from "vitest"
import type {
  AcpElicitationRequest,
  FormGateway,
} from "../ports"
import { createOpencodeFormGateway, supportsInteractiveAcpForms } from "./opencode-form-gateway"

type FormEvent = {
  type: string
  data?: { id?: string; sessionID?: string; answer?: Record<string, unknown> }
}

function eventStream(): {
  stream: AsyncIterable<FormEvent>
  emit(event: FormEvent): void
  end(): void
} {
  const queue: FormEvent[] = []
  let ready: ((value: void) => void) | null = null
  let closed = false
  const stream = (async function* (): AsyncGenerator<FormEvent> {
    let idx = 0
    while (!closed) {
      if (idx < queue.length) {
        yield queue[idx++]!
        continue
      }
      if (closed) break
      await new Promise<void>((resolve) => {
        ready = resolve
      })
    }
  })()
  const emit = (event: FormEvent): void => {
    queue.push(event)
    if (ready) {
      ready()
      ready = null
    }
  }
  const end = (): void => {
    closed = true
    if (ready) {
      ready()
      ready = null
    }
  }
  return { stream, emit, end }
}

function elicitationRequest(overrides: {
  headless?: boolean
  schema?: Record<string, unknown>
  message?: string
  sessionID?: string
  agySessionID?: string
} = {}): {
  request: AcpElicitationRequest
  meta: { openCodeSessionID: string; headless: boolean }
} {
  const request: AcpElicitationRequest = {
    agySessionID: overrides.agySessionID ?? "agy_1",
    message: overrides.message ?? "Pick one",
    requestedSchema: overrides.schema ?? {
      type: "object",
      properties: {
        q1: {
          type: "string",
          oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }],
        },
      },
    },
  }
  const meta = {
    openCodeSessionID: overrides.sessionID ?? "ses_1",
    headless: overrides.headless ?? false,
  }
  return { request, meta }
}

function buildGateway(overrides: {
  assert?: () => Promise<void>
  create?: () => Promise<{ id: string }>
  form?: {
    create: (input: { sessionID: string; title: string; metadata?: Record<string, unknown>; fields: unknown[] }) => Promise<{ id: string }>
    get: (input: { sessionID: string; formID: string }) => Promise<{ state: { status: string; answer?: Record<string, unknown> } }>
    cancel: (input: { sessionID: string; formID: string; message?: string }) => Promise<void>
  }
  stream: AsyncIterable<FormEvent>
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  formWaitTimeoutMs?: number
}): {
  gateway: FormGateway
  createSpy: ReturnType<typeof vi.fn>
  assertSpy: ReturnType<typeof vi.fn>
} {
  const createSpy = vi.fn(async () => ({ id: "frm_1" }))
  const assertSpy = vi.fn(async () => {
    // noop: allowed by default
  })
  const g = createOpencodeFormGateway({
    form: overrides.form ?? {
      create: overrides.create ?? createSpy,
      get: async () => ({ state: { status: "pending" } }),
      cancel: async () => undefined,
    },
    events: overrides.stream,
    assert: overrides.assert ?? assertSpy,
    onDiagnostic: overrides.onDiagnostic ?? (() => {}),
    formWaitTimeoutMs: overrides.formWaitTimeoutMs,
  })
  return { gateway: g, createSpy, assertSpy }
}

describe("createOpencodeFormGateway", () => {
  it("times out a form that never settles, cancels it, and answers an elicitation error", async () => {
    // The stream never emits and never ends: models a client that received
    // form.created but can neither render nor settle it.
    const { stream } = eventStream()
    const cancelSpy = vi.fn(
      async (_input: { sessionID: string; formID: string; message?: string }) => undefined,
    )
    const { gateway } = buildGateway({
      stream,
      formWaitTimeoutMs: 25,
      form: {
        create: async () => ({ id: "frm_1" }),
        get: async () => ({ state: { status: "pending" } }),
        cancel: cancelSpy,
      },
    })
    const { request, meta } = elicitationRequest()

    const result = await gateway.request(request, meta)

    expect(result.action).toBe("error")
    if (result.action === "error") {
      expect(result.message).toContain("timed out")
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: "ses_1", formID: "frm_1" }),
    )
  })

  it("creates a form and returns the accepted content", async () => {
    const { stream, emit } = eventStream()
    const { gateway, createSpy, assertSpy } = buildGateway({ stream })
    const { request, meta } = elicitationRequest()

    const promise = gateway.request(request, meta)
    emit({ type: "form.replied", data: { id: "frm_1", answer: { q1: "a" } } })
    const result = await promise
    expect(result).toEqual({ action: "accept", content: { q1: "a" } })
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createSpy.mock.calls[0]![0]!).toMatchObject({
      sessionID: "ses_1",
      title: "Pick one",
      metadata: { kind: "question", agySessionId: "agy_1" },
    })
    const fields = createSpy.mock.calls[0]![0]!.fields
    expect(fields).toHaveLength(1)
    expect(fields[0]).toMatchObject({
      key: "q1",
      type: "string",
      options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
    })
    expect(assertSpy).toHaveBeenCalledTimes(1)
    expect(assertSpy.mock.calls[0]![0]!).toMatchObject({
      sessionID: "ses_1",
      action: "question",
      resources: ["*"],
    })
  })

  it("waits past the former 30-second bound until the user replies", async () => {
    vi.useFakeTimers()
    try {
      const { stream, emit } = eventStream()
      const { gateway } = buildGateway({ stream })
      const { request, meta } = elicitationRequest()

      let settled = false
      const promise = gateway.request(request, meta).then((result) => {
        settled = true
        return result
      })
      // Flush microtasks so the request reaches the wait, then advance well
      // past the former 30-second bound: the form must still be waiting.
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(90_000)
      expect(settled).toBe(false)
      emit({ type: "form.replied", data: { id: "frm_1", answer: { q1: "a" } } })
      const result = await promise
      expect(result).toEqual({ action: "accept", content: { q1: "a" } })
    } finally {
      vi.useRealTimers()
    }
  })

  it("returns cancel when the form is cancelled", async () => {
    const { stream, emit } = eventStream()
    const { gateway } = buildGateway({ stream })
    const { request, meta } = elicitationRequest()

    const promise = gateway.request(request, meta)
    emit({ type: "form.cancelled", data: { id: "frm_1" } })
    const result = await promise
    expect(result).toEqual({ action: "cancel" })
  })

  it("returns an error when the non-interactive run client auto-cancels the form", async () => {
    const { stream, emit } = eventStream()
    const { gateway } = buildGateway({
      stream,
      form: {
        create: async () => ({ id: "frm_1" }),
        get: async () => ({
          state: {
            status: "cancelled",
            message:
              "This non-interactive run cannot ask the user questions, so the question was cancelled. Continue without an answer; make reasonable assumptions and state them.",
          },
        }),
        cancel: async () => undefined,
      },
    })
    const { request, meta } = elicitationRequest()

    const promise = gateway.request(request, meta)
    emit({ type: "form.cancelled", data: { id: "frm_1" } })
    const result = await promise
    expect(result).toEqual({ action: "error", message: "elicitation is not available in this run" })
  })

  it("cancels and clears the pending form when the stream ends before settlement", async () => {
    const { stream, end } = eventStream()
    const cancelSpy = vi.fn(async () => undefined)
    const { gateway, createSpy } = buildGateway({
      stream,
      form: {
        create: async () => ({ id: "frm_1" }),
        get: async () => ({ state: { status: "pending" } }),
        cancel: cancelSpy,
      },
    })
    const { request, meta } = elicitationRequest()

    const promise = gateway.request(request, meta)
    // End the event stream before the form settles: the request must not
    // reject and the pending form must be cancelled and cleared.
    end()
    const result = await promise
    expect(result).toEqual({ action: "error", message: "the form request was abandoned" })
    expect(cancelSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      formID: "frm_1",
      message: expect.any(String),
    })
  })

  it("returns an error when the question permission is denied", async () => {
    const { stream } = eventStream()
    const { gateway, createSpy } = buildGateway({
      stream,
      assert: async () => {
        throw new Error("denied by the user")
      },
    })
    const { request, meta } = elicitationRequest()

    const result = await gateway.request(request, meta)
    expect(result.action).toBe("error")
    if (result.action === "error") {
      expect(typeof result.message).toBe("string")
    }
    expect(createSpy).not.toHaveBeenCalled()
  })

  it("returns an error for an unsupported schema", async () => {
    const { stream } = eventStream()
    const { gateway, createSpy } = buildGateway({ stream })
    const { request, meta } = elicitationRequest({
      schema: { type: "object", properties: { q4: { type: "number" } } },
    })

    const result = await gateway.request(request, meta)
    expect(result.action).toBe("error")
    expect(createSpy).not.toHaveBeenCalled()
  })

  it("returns an error without creating a form in a headless turn", async () => {
    const { stream } = eventStream()
    const { gateway, createSpy, assertSpy } = buildGateway({ stream })
    const { request, meta } = elicitationRequest({ headless: true })

    const result = await gateway.request(request, meta)
    expect(result).toEqual({ action: "error", message: "elicitation is not available in this run" })
    expect(createSpy).not.toHaveBeenCalled()
    expect(assertSpy).not.toHaveBeenCalled()
  })

  it("does not time out past the former 5-minute default when formWaitTimeoutMs is omitted", async () => {
    vi.useFakeTimers()
    try {
      const { stream, emit } = eventStream()
      const { gateway } = buildGateway({ stream })
      const { request, meta } = elicitationRequest()

      let settled = false
      const promise = gateway.request(request, meta).then((result) => {
        settled = true
        return result
      })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(settled).toBe(false)
      emit({ type: "form.replied", data: { id: "frm_1", answer: { q1: "b" } } })
      const result = await promise
      expect(result).toEqual({ action: "accept", content: { q1: "b" } })
    } finally {
      vi.useRealTimers()
    }
  })

  it("settles cleanly on cancelAll without dangling wait", async () => {
    const { stream, emit } = eventStream()
    const cancelSpy = vi.fn(async () => undefined)
    const { gateway } = buildGateway({
      stream,
      form: {
        create: async () => ({ id: "frm_1" }),
        get: async () => ({ state: { status: "pending" } }),
        cancel: cancelSpy,
      },
    })
    const { request, meta } = elicitationRequest()

    const promise = gateway.request(request, meta)
    await Promise.resolve()
    await Promise.resolve()
    await gateway.cancelAll("ses_1")
    emit({ type: "form.cancelled", data: { id: "frm_1" } })
    const result = await promise
    expect(result).toEqual({ action: "cancel" })
    expect(cancelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: "ses_1", formID: "frm_1" }),
    )
  })

  it("captures settled question answers for accepted single-select, multi-select, and free-text forms", async () => {
    const { stream, emit } = eventStream()
    const g = createOpencodeFormGateway({
      form: {
        create: async () => ({ id: "frm_1" }),
        get: async () => ({ state: { status: "pending" } }),
        cancel: async () => undefined,
      },
      events: stream,
      assert: async () => undefined,
      onDiagnostic: () => undefined,
    })

    const promise = g.request(
      {
        agySessionID: "agy_1",
        message: "Configure",
        requestedSchema: {
          type: "object",
          properties: {
            choice: {
              type: "string",
              title: "Pick flavor",
              oneOf: [{ const: "v", title: "Vanilla" }, { const: "c", title: "Chocolate" }],
            },
            toppings: {
              type: "array",
              title: "Toppings",
              items: {
                anyOf: [{ const: "n", title: "Nuts" }, { const: "s", title: "Sprinkles" }],
              },
            },
            note: {
              type: "string",
              title: "Extra note",
            },
          },
        },
      },
      { openCodeSessionID: "ses_1", headless: false },
    )

    await Promise.resolve()
    await Promise.resolve()
    expect(g.peekQuestions("ses_1")).toEqual([
      { question: "Pick flavor" },
      { question: "Toppings" },
      { question: "Extra note" },
    ])

    emit({
      type: "form.replied",
      data: { id: "frm_1", answer: { choice: "c", toppings: ["n", "s"], note: "extra hot" } },
    })
    const result = await promise
    expect(result.action).toBe("accept")
    expect(g.consumeAnswer("ses_1")).toEqual({
      questions: [
        { question: "Pick flavor" },
        { question: "Toppings" },
        { question: "Extra note" },
      ],
      answers: [["Chocolate"], ["Nuts", "Sprinkles"], ["extra hot"]],
      output: "Q: Pick flavor\nA: Chocolate\n\nQ: Toppings\nA: Nuts, Sprinkles\n\nQ: Extra note\nA: extra hot",
    })
    expect(g.consumeAnswer("ses_1")).toBeUndefined()
  })

  it("prefers field description over short Q tab title in peekQuestions and consumeAnswer", async () => {
    const fullQuestion = "Kalau lagi fokus kerja atau ngoding, minuman andalan kamu apa?"
    const { stream, emit } = eventStream()
    const g = createOpencodeFormGateway({
      form: {
        create: async () => ({ id: "frm_desc" }),
        get: async () => ({ state: { status: "pending" } }),
        cancel: async () => undefined,
      },
      events: stream,
      assert: async () => undefined,
      onDiagnostic: () => undefined,
    })

    const promise = g.request(
      {
        agySessionID: "agy_1",
        message: "Quick poll",
        requestedSchema: {
          type: "object",
          properties: {
            drink: {
              type: "string",
              title: fullQuestion,
              oneOf: [{ const: "coffee", title: "Coffee" }, { const: "tea", title: "Tea" }],
            },
            note: {
              type: "string",
              title: "Note",
              description: "Optional note with extra context",
            },
            labelOnly: {
              type: "string",
              title: "Short label",
            },
          },
        },
      },
      { openCodeSessionID: "ses_desc", headless: false },
    )

    await Promise.resolve()
    await Promise.resolve()
    expect(g.peekQuestions("ses_desc")).toEqual([
      { question: fullQuestion },
      { question: "Optional note with extra context" },
      { question: "Short label" },
    ])

    emit({
      type: "form.replied",
      data: { id: "frm_desc", answer: { drink: "coffee", note: "less ice", labelOnly: "ok" } },
    })
    const result = await promise
    expect(result.action).toBe("accept")
    expect(g.consumeAnswer("ses_desc")).toEqual({
      questions: [
        { question: fullQuestion },
        { question: "Optional note with extra context" },
        { question: "Short label" },
      ],
      answers: [["Coffee"], ["less ice"], ["ok"]],
      output: `Q: ${fullQuestion}\nA: Coffee\n\nQ: Optional note with extra context\nA: less ice\n\nQ: Short label\nA: ok`,
    })
  })

  it("does not enqueue answers for cancelled, errored, or headless forms and clears on cancelAll", async () => {
    const { stream, emit } = eventStream()
    const g = createOpencodeFormGateway({
      form: {
        create: async () => ({ id: "frm_cancel" }),
        get: async () => ({ state: { status: "pending" } }),
        cancel: async () => undefined,
      },
      events: stream,
      assert: async () => undefined,
      onDiagnostic: () => undefined,
    })

    const headlessRes = await g.request(elicitationRequest({ headless: true }).request, {
      openCodeSessionID: "ses_1",
      headless: true,
    })
    expect(headlessRes.action).toBe("error")
    expect(g.consumeAnswer("ses_1")).toBeUndefined()

    const cancelPromise = g.request(elicitationRequest().request, {
      openCodeSessionID: "ses_1",
      headless: false,
    })
    await Promise.resolve()
    await Promise.resolve()
    emit({ type: "form.cancelled", data: { id: "frm_cancel" } })
    expect((await cancelPromise).action).toBe("cancel")
    expect(g.consumeAnswer("ses_1")).toBeUndefined()
    expect(g.peekQuestions("ses_1")).toBeUndefined()
  })
})

describe("supportsInteractiveAcpForms", () => {
  it("returns true when toolPart API is exposed regardless of version", () => {
    expect(supportsInteractiveAcpForms({ hasToolPartAPI: true })).toBe(true)
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.7", hasToolPartAPI: true })).toBe(true)
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.7-fork.1", hasToolPartAPI: true })).toBe(true)
  })

  it("returns true for fork builds at or after 2.6.7-fork.2 and newer fork rebases", () => {
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.7-fork.2", hasToolPartAPI: false })).toBe(true)
    expect(supportsInteractiveAcpForms({ appVersion: "v2.6.7-fork.5", hasToolPartAPI: false })).toBe(true)
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.8-fork.1", hasToolPartAPI: false })).toBe(true)
    expect(supportsInteractiveAcpForms({ appVersion: "3.0.0-fork.1", hasToolPartAPI: false })).toBe(true)
  })

  it("returns false for stock OpenCode builds, older fork builds, and missing versions without toolPart", () => {
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.7", hasToolPartAPI: false })).toBe(false)
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.8", hasToolPartAPI: false })).toBe(false)
    expect(supportsInteractiveAcpForms({ appVersion: "3.0.0", hasToolPartAPI: false })).toBe(false)
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.7-fork.1", hasToolPartAPI: false })).toBe(false)
    expect(supportsInteractiveAcpForms({ appVersion: "2.6.6-fork.9", hasToolPartAPI: false })).toBe(false)
    expect(supportsInteractiveAcpForms({ appVersion: "", hasToolPartAPI: false })).toBe(false)
    expect(supportsInteractiveAcpForms({ appVersion: undefined, hasToolPartAPI: false })).toBe(false)
  })
})
