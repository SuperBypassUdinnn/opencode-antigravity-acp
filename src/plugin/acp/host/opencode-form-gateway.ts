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

// Default bound for waiting on a created form: five minutes. The built-in
// question tool waits forever, but an ACP form that never settles also blocks
// the entire agy turn (and with it the OpenCode session), so the bridge must
// always be able to answer the elicitation.
const FORM_WAIT_TIMEOUT_MS = 300_000

/**
 * OpenCode adapter of the `FormGateway` port. It evaluates the question
 * permission, maps the agy elicitation schema to an OpenCode form, creates the
 * form, waits for the user to reply or cancel, and maps the answer back to the
 * elicitation `content` agy expects.
 *
 * The wait is bounded by `formWaitTimeoutMs` (default five minutes). Live
 * verification (2026-12-25, agy 1.6.3) showed a client that never renders or
 * settles the created form would otherwise hang the whole ACP turn: agy waits
 * on the unanswered `elicitation/create` and never ends the prompt. When the
 * bound fires the form is cancelled and the gateway answers
 * `{ action: "error" }`, which makes agy fall back to the numbered text
 * question and end the turn. A headless turn, a denied question permission, an
 * unsupported schema, a gateway failure, or an event stream that ends before
 * settlement answers `{ action: "error" }` the same way; a cancelled form
 * answers `{ action: "cancel" }` so agy skips the question tool. No form is
 * left pending on any exit path.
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
  // Upper bound on waiting for the user to answer the created form. The
  // default is generous enough for a user who steps away, while still
  // guaranteeing the elicitation is answered so the agy turn always ends.
  formWaitTimeoutMs?: number
}): FormGateway {
  const { form, events, assert, onDiagnostic } = options
  const formWaitTimeoutMs = options.formWaitTimeoutMs ?? FORM_WAIT_TIMEOUT_MS
  // Forms created by this gateway that are still awaiting a reply, keyed by
  // form id so they can be cancelled on session deletion and dispose.
  const pending = new Map<string, { sessionID: string; formID: string }>()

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
    pending.set(formID, { sessionID: meta.openCodeSessionID, formID })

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
      result = { action: "accept", content: mapFormAnswer(fields, outcome.settled.answer ?? {}) }
    }
    pending.delete(formID)
    return result
  }

  async function cancelAll(openCodeSessionID: string): Promise<void> {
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

  return { request, cancelAll }
}

type SettledForm =
  | { type: "replied"; answer?: Record<string, unknown> }
  | { type: "cancelled" }

type FormWaitOutcome =
  | { kind: "timeout" }
  | { kind: "settled"; settled: SettledForm }

/**
 * Race the form event wait against the timeout bound. Resolves
 * `{ kind: "timeout" }` when the bound fires first; rethrows when the event
 * stream ends before settlement (the caller treats that as abandoned). The
 * timer is always cleared, so a settled form never keeps the event loop alive
 * for the remaining bound.
 */
async function waitForFormSettlement(
  events: AsyncIterable<{
    type: string
    data?: { id?: string; sessionID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
  }>,
  formID: string,
  waitMs: number,
): Promise<FormWaitOutcome> {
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
