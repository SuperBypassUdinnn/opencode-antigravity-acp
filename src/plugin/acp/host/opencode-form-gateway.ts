import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  FormGateway,
} from "../ports"
import { mapElicitationSchema, mapFormAnswer, type AcpFormField } from "../elicitation"

/**
 * How long the gateway waits for the user to reply to or cancel a form before
 * treating the turn as abandoned. A bound is required so a headless or
 * abandoned turn cannot leave a pending form behind (spec section 12.4).
 */
const FORM_WAIT_MS = 30_000

/**
 * OpenCode adapter of the `FormGateway` port. It evaluates the question
 * permission, maps the agy elicitation schema to an OpenCode form, creates the
 * form, waits for the user to reply or cancel, and maps the answer back to the
 * elicitation `content` agy expects.
 *
 * A headless turn, a denied question permission, an unsupported schema, a
 * cancellation, or a timeout answers `{ action: "error" }` so agy falls back
 * to the numbered text question and ends the turn; no form is left pending.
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
    }) => Promise<{ state: { status: string; answer?: Record<string, unknown> } }>
    cancel: (input: {
      sessionID: string
      formID: string
      message?: string
    }) => Promise<void>
  }
  events: AsyncIterable<{
    type: string
    data?: { formID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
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
  // form id so they can be cancelled on timeout, session deletion, and dispose.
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
        metadata: { agySessionId: request.agySessionID },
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

    // The pending-form entry is cleared on every exit path of request, so an
    // abandoned form (stream ended mid-wait) is cancelled rather than left
    // behind for dispose or forgetSession to clean up.
    let settled: SettledForm | undefined
    try {
      settled = await waitForFormSettled(events, formID)
    } catch {
      settled = undefined
    }
    let result: AcpElicitationResult
    if (settled === undefined) {
      // The form event stream ended before the form settled: abandon and cancel.
      await cancelForm(meta.openCodeSessionID, formID)
      result = { action: "error", message: "the form request was abandoned" }
    } else if (settled.type === "timeout") {
      await cancelForm(meta.openCodeSessionID, formID)
      result = { action: "error", message: "the request for input timed out" }
    } else if (settled.type === "cancelled") {
      result = { action: "cancel" }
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
  | { type: "timeout" }

async function waitForFormSettled(
  events: AsyncIterable<{
    type: string
    data?: { formID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
  }>,
  formID: string,
): Promise<SettledForm> {
  const raceResult = await Promise.race([
    waitForFormEvent(events, formID),
    new Promise<SettledForm>((resolve) => {
      setTimeout(() => resolve({ type: "timeout" }), FORM_WAIT_MS)
    }),
  ])
  return raceResult
}

async function waitForFormEvent(
  events: AsyncIterable<{
    type: string
    data?: { formID?: string; form?: { id?: string }; answer?: Record<string, unknown> }
  }>,
  formID: string,
): Promise<{ type: "replied"; answer?: Record<string, unknown> } | { type: "cancelled" }> {
  for await (const event of events) {
    if (event.data?.formID !== formID) continue
    if (event.type === "form.replied") {
      return { type: "replied", answer: event.data.answer }
    }
    if (event.type === "form.cancelled") {
      return { type: "cancelled" }
    }
  }
  throw new Error("the form event stream ended before the form was settled")
}
