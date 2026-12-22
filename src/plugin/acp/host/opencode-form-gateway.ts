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

/**
 * OpenCode adapter of the `FormGateway` port. It evaluates the question
 * permission, maps the agy elicitation schema to an OpenCode form, creates the
 * form, waits for the user to reply or cancel, and maps the answer back to the
 * elicitation `content` agy expects.
 *
 * There is no wait timeout, matching the built-in question tool: the user may
 * take as long as needed. A headless turn, a denied question permission, an
 * unsupported schema, a gateway failure, or an event stream that ends before
 * settlement answers `{ action: "error" }`, which makes agy fall back to the
 * numbered text question and end the turn; a cancelled form answers
 * `{ action: "cancel" }` so agy skips the question tool. No form is left
 * pending on any exit path.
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
}): FormGateway {
  const { form, events, assert, onDiagnostic } = options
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

    // Wait until the user replies or cancels, with no timeout bound (the same
    // behaviour as the built-in question tool). The pending-form entry is
    // cleared on every exit path of request, so a form abandoned by an event
    // stream that ends mid-wait is cancelled rather than left behind for
    // dispose or forgetSession to clean up.
    let settled: SettledForm | undefined
    try {
      settled = await waitForFormEvent(events, formID)
    } catch {
      settled = undefined
    }
    let result: AcpElicitationResult
    if (settled === undefined) {
      // The form event stream ended before the form settled: abandon and cancel.
      await cancelForm(meta.openCodeSessionID, formID)
      result = { action: "error", message: "the form request was abandoned" }
    } else if (settled.type === "cancelled") {
      result = (await isHeadlessRunCancellation(meta.openCodeSessionID, formID))
        ? { action: "error", message: "elicitation is not available in this run" }
        : { action: "cancel" }
    } else {
      result = { action: "accept", content: mapFormAnswer(fields, settled.answer ?? {}) }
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
