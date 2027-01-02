// Purpose: Map agy tool_call notifications to OpenCode tool-part start, complete, fail calls so tools render as native parts; hosts without it keep narration.
// Data & Logic Flow: reflect dispatches by status: failed or cancelled call fail with joined content, completed calls start then complete with joined output, other statuses call start with redacted input; host failure resolves false and falls back to narration.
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
import { CAPABILITIES } from "../../expose/capabilities/types"
import type { BridgedCallTracker } from "../../expose/host-server"
import type { AcpToolCallObservation, ToolPartGateway } from "../ports"
import type { QuestionStateProvider } from "./opencode-form-gateway"
import {
  buildDiffMetadata,
  extractTextContent,
  formatTodoOutput,
  mapToolForDisplay,
  normalizeTodoInput,
  redactInput,
} from "../tool-display"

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

/** MCP server name used by the local opencode-tools bridge. */
const BRIDGED_MCP_SERVER_NAME = "opencode-tools"

function readStringField(
  input: Record<string, unknown> | undefined,
  ...keys: readonly string[]
): string {
  if (!input) return ""
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue
    const value = input[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return ""
}

/**
 * Joins the text chunks of a tool call's content; undefined when there is
 * none. Handles both flat text blocks and agy's nested content block shape.
 * Image and resource chunks are not representable in the gateway's text-only
 * output for now and are skipped.
 */
const MAX_RAW_OUTPUT_CHARS = 8192

function truncateOutput(text: string): string {
  return text.length > MAX_RAW_OUTPUT_CHARS
    ? `${text.slice(0, MAX_RAW_OUTPUT_CHARS - 1)}…`
    : text
}

/**
 * Extract readable fallback output text when `content` chunks are absent,
 * supporting string payloads, `{ text | output | content }` objects, and
 * bounded JSON serialization for other structured values.
 */
function formatRawOutput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") {
    return value.trim().length > 0 ? truncateOutput(value) : undefined
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (typeof record.text === "string" && record.text.trim().length > 0) {
      return truncateOutput(record.text)
    }
    if (typeof record.output === "string" && record.output.trim().length > 0) {
      return truncateOutput(record.output)
    }
    if (Array.isArray(record.content)) {
      const texts = extractTextContent(record.content as AcpToolCallObservation["content"])
      if (texts.length > 0) return truncateOutput(texts.join("\n"))
    }
  }
  if (Array.isArray(value)) {
    const texts = extractTextContent(value as AcpToolCallObservation["content"])
    if (texts.length > 0) return truncateOutput(texts.join("\n"))
  }
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined || serialized === "{}" || serialized === "[]") return undefined
    return truncateOutput(serialized)
  } catch {
    // Non-serializable fallback values (circular references, BigInt) have no text representation.
    return undefined
  }
}

function outputText(observation: AcpToolCallObservation): string | undefined {
  const texts = extractTextContent(observation.content)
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
/** Maximum number of tracked bridged call ids per gateway (FIFO eviction). */
const BRIDGED_CALL_MAP_CAP = 256

export function createOpencodeToolPartGateway(options: {
  toolPart: AcpToolPartAPI
  onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  workspaceRoot?: string
  questionState?: QuestionStateProvider
  bridgedTools?: { enabled: boolean; tracker?: BridgedCallTracker }
}): ToolPartGateway {
  const { toolPart, onDiagnostic, workspaceRoot, questionState, bridgedTools } = options
  // Bounded per-gateway map: toolCallId -> inner tool name for bridged
  // opencode-tools calls. agy may split a call across a full `tool_call` frame
  // (name + rawInput) and sparse `tool_call_update` frames (only toolCallId +
  // status), so sparse updates are matched against this map and handled as the
  // same bridged call. FIFO-evicted when the cap is reached so abandoned calls
  // cannot leak memory.
  const bridgedCallNames = new Map<string, string>()
  const callSpecs = new Map<string, ReturnType<typeof mapToolForDisplay>>()
  function rememberCallSpec(toolCallId: string, spec: ReturnType<typeof mapToolForDisplay>): void {
    if (callSpecs.size >= BRIDGED_CALL_MAP_CAP && !callSpecs.has(toolCallId)) {
      const oldest = callSpecs.keys().next().value
      if (oldest !== undefined) callSpecs.delete(oldest)
    }
    callSpecs.set(toolCallId, spec)
  }
  function trackBridgedCall(toolCallId: string, innerToolName: string): void {
    if (bridgedCallNames.size >= BRIDGED_CALL_MAP_CAP) {
      const oldest = bridgedCallNames.keys().next().value
      if (oldest !== undefined) bridgedCallNames.delete(oldest)
    }
    bridgedCallNames.set(toolCallId, innerToolName)
  }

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
    // Bridged opencode-tools calls are already rendered as native tool parts
    // by ctx.session.tool.execute; suppress duplicate cards unless a terminal
    // failure was never handed to the host bridge. A call is bridged either
    // because this frame carries name + rawInput, or because it is a sparse
    // update for a previously tracked toolCallId.
    const rawInnerToolName = readStringField(observation.rawInput, "ToolName", "tool")
    const isLocalCapability = rawInnerToolName.length > 0 && Object.hasOwn(CAPABILITIES, rawInnerToolName)
    const frameIsBridged =
      bridgedTools?.enabled === true &&
      observation.name === "call_mcp_tool" &&
      readStringField(observation.rawInput, "ServerName", "server") === BRIDGED_MCP_SERVER_NAME &&
      !isLocalCapability
    const sparseBridged = !frameIsBridged && bridgedTools?.enabled === true && bridgedCallNames.has(id)
    const isBridgedCall = frameIsBridged || sparseBridged
    let innerToolName = ""
    if (frameIsBridged) {
      innerToolName = rawInnerToolName
      if (innerToolName.length > 0) trackBridgedCall(id, innerToolName)
    } else if (sparseBridged) {
      innerToolName = bridgedCallNames.get(id) ?? ""
    }
    if (isBridgedCall) {
      if (!FAILURE_STATUSES.has(status)) {
        // Non-failure statuses suppress the duplicate card. On terminal
        // completion, consume the tracker entry so a later pre-bridge failure
        // for the same tool name cannot match a stale entry, then clear the id.
        if (status === COMPLETED_STATUS) {
          if (innerToolName.length > 0) bridgedTools.tracker?.consumeHandled(sessionID, innerToolName)
          bridgedCallNames.delete(id)
        }
        return true
      }
      // Terminal failure: suppress only when the host bridge confirmed the
      // call via the tracker (non-empty inner name required).
      if (innerToolName.length > 0 && bridgedTools.tracker?.consumeHandled(sessionID, innerToolName) === true) {
        bridgedCallNames.delete(id)
        return true
      }
      // Pre-bridge failure or unconfirmed tracker: surface it normally, then
      // clear the entry so the id can be reused independently.
      bridgedCallNames.delete(id)
    }
    const fields = { openCodeSessionID: sessionID, toolCallId: id, status }
    // The L2 mapping table translates the agy tool name/kind into a native
    // display name and allowlisted input fields; everything else is redacted,
    // so tool events carry only tool name, status, and redacted metadata.
    // Retain the initial spec per toolCallId so sparse tool_call_update frames
    // (carrying only toolCallId + status + content) keep diff/todo flags.
    const hasNameOrKind =
      (observation.name !== undefined && observation.name.length > 0) ||
      (observation.kind !== undefined && observation.kind.length > 0)
    const spec = hasNameOrKind
      ? mapToolForDisplay(observation.name ?? "", observation.kind)
      : (callSpecs.get(id) ?? mapToolForDisplay(observation.title ?? "tool"))
    if (hasNameOrKind) rememberCallSpec(id, spec)
    const displayName = spec.name
    const redactedInput = redactInput(observation.rawInput, spec.inputFields)
    const normalizedTodos = spec.todo ? normalizeTodoInput(redactedInput) : undefined
    const input = spec.todo ? normalizedTodos : redactedInput
    try {
      if (FAILURE_STATUSES.has(status)) {
        callSpecs.delete(id)
        const message =
          outputText(observation) ??
          formatRawOutput(observation.rawOutput) ??
          `Tool call ${observation.title ?? displayName} ${status}`
        return await toolPart.fail({ sessionID, id, message })
      }
      if (status === COMPLETED_STATUS) {
        callSpecs.delete(id)
        // The first observation of a call may already be terminal, so make
        // sure the running part exists before settling it.
        const isQuestion = displayName === "question"
        const settledQuestion = isQuestion ? questionState?.consumeAnswer(sessionID) : undefined
        const pendingQuestions =
          isQuestion && !input && !settledQuestion ? questionState?.peekQuestions(sessionID) : undefined
        const startInput =
          input ??
          (settledQuestion
            ? { questions: settledQuestion.questions }
            : pendingQuestions
              ? { questions: pendingQuestions }
              : undefined)
        await toolPart.start({ sessionID, id, name: displayName, input: startInput })
        const diffMetadata = spec.diff ? buildDiffMetadata(observation, { workspaceRoot }) : undefined
        const metadata = diffMetadata
          ? { files: diffMetadata.files }
          : settledQuestion
            ? { answers: settledQuestion.answers }
            : undefined
        const fallbackOutput =
          settledQuestion?.output ??
          (normalizedTodos !== undefined ? formatTodoOutput(normalizedTodos.todos) : undefined) ??
          formatRawOutput(observation.rawOutput)
        return await toolPart.complete({
          sessionID,
          id,
          output: outputText(observation) ?? fallbackOutput,
          ...(metadata !== undefined ? { metadata } : {}),
        })
      }
      const pendingQuestions =
        displayName === "question" && !input ? questionState?.peekQuestions(sessionID) : undefined
      const startInput = input ?? (pendingQuestions ? { questions: pendingQuestions } : undefined)
      return await toolPart.start({ sessionID, id, name: displayName, input: startInput })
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
