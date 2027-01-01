import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  FormGateway,
} from "../ports"
import { mapElicitationSchema, mapFormAnswer, type AcpFormField } from "../elicitation"

// OpenCode's non-interactive `opencode run` client auto-cancels a pending form
// with this message when the form is tagged `metadata.kind = "question"`. It
// answers no form itself, so agy must receive an elicitation error and fall
// back to its numbered text question instead of treating the question as
// skipped by the user.
const HEADLESS_RUN_CANCEL_MARKER = "non-interactive run cannot ask the user questions"

const FORK_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)-fork\.(\d+)$/

/**
 * Detects whether the OpenCode host renders locationless plugin-created
 * `question` forms reliably (fork PR #2 landed in `2.6.7-fork.2`). Returns
 * `true` when `ctx.session.toolPart` is present or when `appVersion` carries
 * a `-fork.<N>` postfix at or after `2.6.7-fork.2` (including future rebases
 * such as `2.6.8-fork.1`). Stock OpenCode versions without `-fork.<N>` return
 * `false` so elicitations fall back immediately to numbered text questions.
 */
export function supportsInteractiveAcpForms(input: {
  appVersion?: string
  hasToolPartAPI: boolean
}): boolean {
  if (input.hasToolPartAPI) return true
  if (typeof input.appVersion !== "string") return false
  const match = FORK_VERSION_RE.exec(input.appVersion)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const forkN = Number(match[4])
  if (major > 2) return forkN >= 1
  if (major < 2) return false
  if (minor > 6) return forkN >= 1
  if (minor < 6) return false
  if (patch > 7) return forkN >= 1
  if (patch < 7) return false
  return forkN >= 2
}

const MAX_SETTLED_PER_SESSION = 16

export interface SettledQuestionAnswer {
  questions: Array<{ question: string }>
  answers: Array<Array<string>>
  output: string
}

export interface QuestionStateProvider {
  peekQuestions(openCodeSessionID: string): Array<{ question: string }> | undefined
  consumeAnswer(openCodeSessionID: string): SettledQuestionAnswer | undefined
}

export interface OpencodeFormGateway extends FormGateway, QuestionStateProvider {}

function formatOptionLabel(field: AcpFormField, value: string): string {
  const option = field.options?.find((candidate) => candidate.value === value)
  return option ? option.label : value
}

function buildSettledQuestionAnswer(
  fields: AcpFormField[],
  answer: Record<string, unknown>,
): SettledQuestionAnswer {
  const questions = fields.map((field) => ({
    question: field.description ?? field.title ?? field.key,
  }))
  const answers = fields.map((field) => {
    const raw = answer[field.key]
    if (field.type === "multiselect") {
      if (!Array.isArray(raw)) return []
      return raw
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .map((item) => formatOptionLabel(field, item))
    }
    if (typeof raw === "string" && raw.length > 0) {
      return [formatOptionLabel(field, raw)]
    }
    return []
  })
  const output = questions
    .map((q, index) => {
      const answerList = answers[index] ?? []
      return `Q: ${q.question}\nA: ${answerList.length > 0 ? answerList.join(", ") : "(no answer)"}`
    })
    .join("\n\n")
  return { questions, answers, output }
}

/**
 * OpenCode adapter of the `FormGateway` port. It evaluates the question
 * permission, maps the agy elicitation schema to an OpenCode form, creates the
 * form, waits for the user to reply or cancel, and maps the answer back to the
 * elicitation `content` agy expects.
 *
 * On capable fork hosts the wait is unbounded unless `formWaitTimeoutMs` is
 * explicitly supplied (used by tests): the form waits until the user replies
 * or cancels, the event stream ends, `cancelAll` runs, or the plugin disposes.
 * A headless turn, a denied question permission, an unsupported schema, a
 * gateway failure, or an event stream that ends before settlement answers
 * `{ action: "error" }` so agy falls back to its numbered text question; a
 * cancelled form answers `{ action: "cancel" }`. No form is left pending on
 * any exit path.
 */
export function createOpencodeFormGateway(options: {
  form: {
    create: (input: {
      sessionID: string
      title: string
      metadata?: Record<string, unknown>
      fields: AcpFormField[]
    }) => Promise<{ id: string }>
    get: (input: {
      sessionID: string
      formID: string
    }) => Promise<{ state: { status: string; answer?: Record<string, unknown>; message?: string } }>
    cancel: (input: {
      sessionID: string
      formID: string
      message?: string
    }) => Promise<void>
  }
  events: AsyncIterable<{
    type: string
    // OpenCode's `form.replied` and `form.cancelled` events carry the form id
    // in `data.id` (verified against the v2.6.7 OpenAPI event schemas).
    data?: { id?: string; sessionID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
  }>
  assert: (input: {
    sessionID: string
    action: string
    resources: string[]
  }) => Promise<void>
  onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  // Optional upper bound on waiting for the user to answer the created form.
  // Omitted by default on capable fork hosts so interactive forms never time
  // out while the user is thinking.
  formWaitTimeoutMs?: number
}): OpencodeFormGateway {
  const { form, events, assert, onDiagnostic } = options
  const formWaitTimeoutMs = options.formWaitTimeoutMs
  // Forms created by this gateway that are still awaiting a reply, keyed by
  // form id so they can be cancelled on session deletion and dispose.
  const pending = new Map<string, { sessionID: string; formID: string; questions: Array<{ question: string }> }>()
  // Bounded FIFO queue of accepted question answers per session so the native
  // `question` tool card can display questions and answers when agy emits an
  // empty `tool_call_update` completion body.
  const settledBySession = new Map<string, SettledQuestionAnswer[]>()

  async function request(
    request: AcpElicitationRequest,
    meta: { openCodeSessionID: string; headless: boolean },
  ): Promise<AcpElicitationResult> {
    // A non-interactive turn must never show a form: answer an error so agy
    // falls back to the numbered text question and ends the turn.
    if (meta.headless) {
      onDiagnostic(
        "debug",
        "ACP: elicitation declined for a headless turn",
        { openCodeSessionID: meta.openCodeSessionID },
      )
      return { action: "error", message: "elicitation is not available in this run" }
    }

    // Parity with the built-in question tool: the question permission must
    // hold before a form is shown.
    try {
      await assert({
        sessionID: meta.openCodeSessionID,
        action: "question",
        resources: ["*"],
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      onDiagnostic(
        "warn",
        "ACP: question permission denied; not creating a form",
        { openCodeSessionID: meta.openCodeSessionID, error: message },
      )
      return { action: "error", message: `question permission denied: ${message}` }
    }

    const mapping = mapElicitationSchema(request.requestedSchema)
    if ("error" in mapping) {
      onDiagnostic(
        "debug",
        "ACP: unsupported elicitation schema; answering error",
        { openCodeSessionID: meta.openCodeSessionID, error: mapping.error },
      )
      return { action: "error", message: mapping.error }
    }
    const fields = mapping.fields

    let formID: string
    try {
      const created = await form.create({
        sessionID: meta.openCodeSessionID,
        title: request.message,
        // The built-in question tool tags its form with `metadata.kind =
        // "question"`. `opencode run` uses that marker to send its headless
        // cancellation message without failing the run.
        metadata: { kind: "question", agySessionId: request.agySessionID },
        fields,
      })
      formID = created.id
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      onDiagnostic(
        "warn",
        "ACP: failed to create the elicitation form",
        { openCodeSessionID: meta.openCodeSessionID, error: message },
      )
      return { action: "error", message: `failed to create form: ${message}` }
    }
    const questions = fields.map((field) => ({
      question: field.description ?? field.title ?? field.key,
    }))
    pending.set(formID, { sessionID: meta.openCodeSessionID, formID, questions })

    // Wait until the user replies or cancels, bounded by formWaitTimeoutMs so
    // a form that never settles cannot hang the agy turn. The pending-form
    // entry is cleared on every exit path of request, so a form abandoned by
    // an event stream that ends mid-wait is cancelled rather than left behind
    // for dispose or forgetSession to clean up.
    let outcome: FormWaitOutcome | "abandoned"
    try {
      outcome = await waitForFormSettlement(events, formID, formWaitTimeoutMs)
    } catch {
      outcome = "abandoned"
    }
    let result: AcpElicitationResult
    if (outcome === "abandoned" || outcome.kind === "timeout") {
      // The event stream ended before settlement, or the wait bound fired:
      // cancel the form and answer an error so agy falls back to the numbered
      // text question instead of waiting on an unanswered elicitation.
      if (outcome !== "abandoned") {
        onDiagnostic("warn", "ACP: form wait timed out; answering the elicitation with an error", {
          openCodeSessionID: meta.openCodeSessionID,
          formID,
          formWaitTimeoutMs,
        })
      }
      await cancelForm(meta.openCodeSessionID, formID)
      result = {
        action: "error",
        message:
          outcome === "abandoned"
            ? "the form request was abandoned"
            : `the form request timed out after ${String(formWaitTimeoutMs)} ms`,
      }
    } else if (outcome.settled.type === "cancelled") {
      result = (await isHeadlessRunCancellation(meta.openCodeSessionID, formID))
        ? { action: "error", message: "elicitation is not available in this run" }
        : { action: "cancel" }
    } else {
      const answer = outcome.settled.answer ?? {}
      const queue = settledBySession.get(meta.openCodeSessionID) ?? []
      queue.push(buildSettledQuestionAnswer(fields, answer))
      if (queue.length > MAX_SETTLED_PER_SESSION) {
        queue.splice(0, queue.length - MAX_SETTLED_PER_SESSION)
      }
      settledBySession.set(meta.openCodeSessionID, queue)
      result = { action: "accept", content: mapFormAnswer(fields, answer) }
    }
    pending.delete(formID)
    return result
  }

  function peekQuestions(openCodeSessionID: string): Array<{ question: string }> | undefined {
    let latest: Array<{ question: string }> | undefined
    for (const entry of pending.values()) {
      if (entry.sessionID === openCodeSessionID) {
        latest = entry.questions
      }
    }
    return latest
  }

  function consumeAnswer(openCodeSessionID: string): SettledQuestionAnswer | undefined {
    const queue = settledBySession.get(openCodeSessionID)
    if (!queue || queue.length === 0) return undefined
    const next = queue.shift()
    if (queue.length === 0) {
      settledBySession.delete(openCodeSessionID)
    }
    return next
  }

  async function cancelAll(openCodeSessionID: string): Promise<void> {
    settledBySession.delete(openCodeSessionID)
    for (const [formID, entry] of pending) {
      if (entry.sessionID !== openCodeSessionID) continue
      await cancelForm(openCodeSessionID, formID)
      pending.delete(formID)
    }
  }

  async function isHeadlessRunCancellation(sessionID: string, formID: string): Promise<boolean> {
    try {
      const detail = await form.get({ sessionID, formID })
      return (
        detail.state.status === "cancelled" &&
        typeof detail.state.message === "string" &&
        detail.state.message.includes(HEADLESS_RUN_CANCEL_MARKER)
      )
    } catch {
      return false
    }
  }

  async function cancelForm(sessionID: string, formID: string): Promise<void> {
    try {
      await form.cancel({ sessionID, formID, message: "The request for input was cancelled." })
    } catch {
      // The form may already be settled; nothing further to do.
    }
  }

  return { request, cancelAll, peekQuestions, consumeAnswer }
}

type SettledForm =
  | { type: "replied"; answer?: Record<string, unknown> }
  | { type: "cancelled" }

type FormWaitOutcome =
  | { kind: "timeout" }
  | { kind: "settled"; settled: SettledForm }

/**
 * Wait for the form event stream to settle `formID`. When `waitMs` is provided,
 * races against the timeout bound and always clears the timer so a settled form
 * never keeps the event loop alive. When `waitMs` is omitted, waits without a
 * timeout until settlement or stream end.
 */
async function waitForFormSettlement(
  events: AsyncIterable<{
    type: string
    data?: { id?: string; sessionID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
  }>,
  formID: string,
  waitMs: number | undefined,
): Promise<FormWaitOutcome> {
  if (waitMs === undefined) {
    const settled = await waitForFormEvent(events, formID)
    return { kind: "settled", settled }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<FormWaitOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), waitMs)
  })
  try {
    return await Promise.race([
      waitForFormEvent(events, formID).then((settled) => ({ kind: "settled" as const, settled })),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitForFormEvent(
  events: AsyncIterable<{
    type: string
    data?: { id?: string; sessionID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
  }>,
  formID: string,
): Promise<SettledForm> {
  for await (const event of events) {
    if (event.data?.id !== formID) continue
    if (event.type === "form.replied") {
      return { type: "replied", answer: event.data.answer }
    }
    if (event.type === "form.cancelled") {
      return { type: "cancelled" }
    }
  }
  throw new Error("the form event stream ended before the form was settled")
}
