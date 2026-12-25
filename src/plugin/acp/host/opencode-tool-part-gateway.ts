// Purpose: Map agy tool_call notifications to OpenCode tool-part start, complete, fail calls so tools render as native parts; hosts without it keep narration.
// Data & Logic Flow: reflect dispatches by status: failed or cancelled call fail with joined content, completed calls start then complete with joined output, other statuses call start with raw input; host failure resolves false and falls back to narration.
// Key Components: AcpToolPartAPI, createOpencodeToolPartGateway, detectToolPartAPI, outputText, displayName helpers.
//
// OpenCode adapter of the `ToolPartGateway` port: maps agy ACP tool call
// notifications onto the host's display-only tool-part API.
//
// Purpose:
//     Reflect every agy `tool_call` / `tool_call_update` notification into
//     the OpenCode transcript as a display-only tool part through
//     `ctx.session.toolPart` (start/complete/fail), so tool calls render as
//     native parts on cores that expose the API. Hosts without it never
//     construct this gateway (feature detection) and the synthesizer keeps
//     the F-004 text narration.
//
// Data & Logic Flow:
//     reflect(observation, meta) -> status dispatch: failed/cancelled
//     statuses call `fail` with the joined content text (or a derived
//     message); `completed` calls `start` then `complete` with the joined
//     output; every other status (pending/in_progress and unknowns) calls
//     `start` with the raw input. Each host call is idempotent per tool call
//     id, so repeated agy status snapshots collapse in the host. Any host
//     failure resolves `false` and is logged as a debug diagnostic; the
//     gateway never throws, and the caller falls back to narration.
//
// Key Components:
//     AcpToolPartAPI (feature-detected host surface),
//     createOpencodeToolPartGateway (the adapter), detectToolPartAPI
//     (runtime feature detection), outputText/displayName helpers.
//
//
import type { AcpToolCallObservation, ToolPartGateway } from "../ports"
import { mapToolForDisplay, redactInput } from "../tool-display"

/**
 * Host API shape of `ctx.session.toolPart` as shipped by OpenCode cores that
 * expose display-only tool parts. The plugin feature-detects this surface at
 * runtime and never imports `@opencode/plugin` types for it, so the plugin
 * keeps loading on older OpenCode versions.
 */
export interface AcpToolPartAPI {
  start: (input: {
    sessionID: string
    id: string
    name: string
    input?: Record<string, unknown>
  }) => Promise<boolean>
  complete: (input: {
    sessionID: string
    id: string
    output?: string
    metadata?: Record<string, unknown>
  }) => Promise<boolean>
  fail: (input: { sessionID: string; id: string; message: string }) => Promise<boolean>
}

/** ACP tool-call statuses that map to a failed tool part. */
const FAILURE_STATUSES = new Set(["failed", "error", "cancelled", "canceled"])

/** The ACP tool-call status that maps to a completed tool part. */
const COMPLETED_STATUS = "completed"

/**
 * Joins the text chunks of a tool call's content; undefined when there is
 * none. Image and resource chunks are not representable in the gateway's
 * text-only output for now and are skipped.
 */
function outputText(observation: AcpToolCallObservation): string | undefined {
  const texts = (observation.content ?? [])
    .filter((chunk) => (chunk.type === undefined || chunk.type === "text") && typeof chunk.text === "string")
    .map((chunk) => chunk.text as string)
  if (texts.length === 0) return undefined
  return texts.join("\n")
}

function displayName(observation: AcpToolCallObservation): string {
  const name = observation.name?.trim()
  return name !== undefined && name.length > 0 ? name : "tool"
}

/**
 * OpenCode adapter of the `ToolPartGateway` port. It maps each agy tool_call
 * or tool_call_update notification onto `ctx.session.toolPart` calls:
 * pending/in-progress statuses start (or re-recognize) a running display-only
 * part, `completed` settles it with the joined output text, and failed or
 * cancelled statuses settle it as an error.
 *
 * Every host call is idempotent per tool call id, so agy's repeated status
 * snapshots collapse in the host. A refused or failed reflection resolves
 * `false`; the synthesizer then keeps the F-004 text narration for that call
 * so the transcript still shows the tool. The gateway never throws.
 */
export function createOpencodeToolPartGateway(options: {
  toolPart: AcpToolPartAPI
  onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): ToolPartGateway {
  const { toolPart, onDiagnostic } = options

  async function reflect(
    observation: AcpToolCallObservation,
    meta: { openCodeSessionID: string },
  ): Promise<boolean> {
    const { openCodeSessionID: sessionID } = meta
    const id = observation.toolCallId
    if (id.length === 0) {
      onDiagnostic("debug", "ACP: tool call update without an id; not reflected as a tool part", {
        openCodeSessionID: sessionID,
      })
      return false
    }
    const status = (observation.status ?? "in_progress").toLowerCase()
    const fields = { openCodeSessionID: sessionID, toolCallId: id, status }
    // The L2 mapping table translates the agy tool name/kind into a native
    // display name and allowlisted input fields; everything else is redacted,
    // so tool events carry only tool name, status, and redacted metadata.
    const spec = mapToolForDisplay(observation.name ?? observation.title ?? "tool")
    const displayName = spec.name
    const input = redactInput(observation.rawInput, spec.inputFields)
    try {
      if (FAILURE_STATUSES.has(status)) {
        const message = outputText(observation) ?? `Tool call ${observation.title ?? displayName} ${status}`
        return await toolPart.fail({ sessionID, id, message })
      }
      if (status === COMPLETED_STATUS) {
        // The first observation of a call may already be terminal, so make
        // sure the running part exists before settling it.
        await toolPart.start({ sessionID, id, name: displayName, input })
        return await toolPart.complete({
          sessionID,
          id,
          output: outputText(observation),
        })
      }
      return await toolPart.start({ sessionID, id, name: displayName, input })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      onDiagnostic("debug", "ACP: tool part reflection failed; falling back to narration", {
        ...fields,
        error: message,
      })
      return false
    }
  }

  return { reflect }
}

/**
 * Feature detection: returns the host's `ctx.session.toolPart` API when the
 * running OpenCode core exposes it, otherwise undefined so the plugin degrades
 * to text narration on older cores.
 */
export function detectToolPartAPI(session: unknown): AcpToolPartAPI | undefined {
  if (!session || typeof session !== "object") return undefined
  const toolPart = (session as { toolPart?: unknown }).toolPart
  if (!toolPart || typeof toolPart !== "object") return undefined
  const api = toolPart as Partial<AcpToolPartAPI>
  if (typeof api.start !== "function" || typeof api.complete !== "function" || typeof api.fail !== "function") {
    return undefined
  }
  return api as AcpToolPartAPI
}
