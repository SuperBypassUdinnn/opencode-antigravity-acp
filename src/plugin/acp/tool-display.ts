// Purpose: Translate agy tool names/kinds into native OpenCode display specs with redacted input; select native or narration mode.
// Data & Logic Flow: mapToolForDisplay consults AGY_TO_NATIVE/KIND_TO_NATIVE; redactInput keeps allowlisted fields; selectToolDisplay picks native when available.
// Key Components: NativeToolSpec, TodoStatus, ToolEventSpec, ToolDisplayMode, mapToolForDisplay, redactInput, selectToolDisplay.

/**
 * Tool display adapter: the pure L2 mapping table that translates agy tool
 * names and kinds into native OpenCode display names and input fields, plus
 * the native-vs-narration display-mode selection.
 *
 * The table is pure and display-only: it never mutates requests, never
 * forwards OpenCode tool definitions to agy, never executes tools, and never
 * performs I/O. The host API shape (`ToolPartCapability`) is structurally
 * typed here so this module never imports the gateway and keeps loading on
 * cores without the display-only tool-part API.
 */

import type { AcpToolCallObservation } from "./ports"
import type { AcpToolNarrationMode } from "./dialect"
import type { ToolPartGateway } from "./ports"

/**
 * Native OpenCode display spec for one agy tool. `name` is the display name
 * rendered in the tool part; `inputFields` are the only input fields that may
 * surface in the display-only part (everything else is redacted).
 */
export interface NativeToolSpec {
  name: string
  inputFields: readonly string[]
  /** The tool emits a diff extracted from content blocks (edit family). */
  diff?: boolean
  /** The tool is a todo list whose statuses are normalized. */
  todo?: boolean
}

export type TodoStatus = "pending" | "in_progress" | "completed"

/**
 * Pure mapping table: agy tool name -> native display spec. Mapped names keep
 * their identity when they correspond to a native tool. Unmapped names keep
 * their own name with all input redacted, so they can never collide with a
 * native tool they do not implement (collision avoidance).
 */
const AGY_TO_NATIVE: Record<string, NativeToolSpec> = {
  // Shell / command family
  run_command: { name: "run_command", inputFields: ["CommandLine"] },
  shell: { name: "run_command", inputFields: ["CommandLine"] },
  // Read family
  read_file: { name: "read_file", inputFields: ["path"] },
  read: { name: "read_file", inputFields: ["path"] },
  // Write family
  write_file: { name: "write_file", inputFields: ["path", "content"] },
  write: { name: "write_file", inputFields: ["path", "content"] },
  // Edit family: diffs extracted from content blocks
  edit_file: { name: "edit_file", inputFields: ["path", "old_str", "new_str"], diff: true },
  str_replace_editor: { name: "edit_file", inputFields: ["path", "old_str", "new_str"], diff: true },
  edit: { name: "edit_file", inputFields: ["path", "old_str", "new_str"], diff: true },
  // Grep family
  grep: { name: "grep", inputFields: ["pattern", "path"] },
  // Glob family
  glob: { name: "glob", inputFields: ["pattern"] },
  // Web family
  web_search: { name: "web_search", inputFields: ["query"] },
  websearch: { name: "web_search", inputFields: ["query"] },
  webfetch: { name: "fetch_page", inputFields: ["url"] },
  fetch: { name: "fetch_page", inputFields: ["url"] },
  fetch_page: { name: "fetch_page", inputFields: ["url"] },
  // Subagent family: passthrough by name
  invoke_subagent: { name: "invoke_subagent", inputFields: ["description", "prompt"] },
  manage_subagents: { name: "manage_subagents", inputFields: ["action", "agent_name", "prompt"] },
  // Todo family: status normalization
  todo: { name: "todo", inputFields: ["todos"], todo: true },
  todowrite: { name: "todo", inputFields: ["todos"], todo: true },
}

/** Kind-only fallback for names the table does not record. */
const KIND_TO_NATIVE: Record<string, string> = {
  shell: "run_command",
  web_search: "web_search",
  websearch: "web_search",
}

/**
 * Translate an agy tool name (optionally qualified by its ACP kind) into a
 * native display spec. Pure: no side effects, no request mutation.
 */
export function mapToolForDisplay(name: string, kind?: string): NativeToolSpec {
  const byName = AGY_TO_NATIVE[name]
  if (byName !== undefined) return byName
  if (kind !== undefined) {
    const byKind = KIND_TO_NATIVE[kind]
    if (byKind !== undefined) return { name: byKind, inputFields: [] }
  }
  return { name, inputFields: [] }
}

/** Keep only the allowlisted input fields; everything else is redacted. */
export function redactInput(input: Record<string, unknown> | undefined, fields: readonly string[]): Record<string, unknown> | undefined {
  if (!input) return undefined
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      out[field] = input[field]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function contentTexts(content: AcpToolCallObservation["content"] | undefined): string[] {
  if (!content) return []
  const texts: string[] = []
  for (const chunk of content) {
    if (chunk && typeof chunk === "object" && typeof chunk.type === "string" && typeof chunk.text === "string") {
      texts.push(chunk.text)
    }
  }
  return texts
}

/** Extract diff text from content blocks (edit family). */
export function extractDiffs(content: AcpToolCallObservation["content"] | undefined): string[] | undefined {
  const texts = contentTexts(content)
  return texts.length > 0 ? texts : undefined
}

/** Normalize a todo status to pending / in_progress / completed. */
export function normalizeTodoStatus(status: string | undefined): TodoStatus | undefined {
  if (!status) return undefined
  const lowered = status.toLowerCase()
  if (lowered === "completed" || lowered === "done" || lowered === "finished") return "completed"
  if (lowered === "in_progress" || lowered === "in-progress" || lowered === "started" || lowered === "running") return "in_progress"
  return "pending"
}

/**
 * The metadata a tool event may carry: tool name, status, redacted input, and
 * (for diff tools) extracted diffs. Nothing else enters the transcript.
 */
export interface ToolEventSpec {
  name: string
  status: string
  input?: Record<string, unknown>
  diffs?: string[]
}

export function toolEventMetadata(observation: AcpToolCallObservation): ToolEventSpec {
  const nameRaw = observation.name ?? observation.title ?? "tool"
  const spec = mapToolForDisplay(nameRaw)
  const status = observation.status ?? "in_progress"
  const result: ToolEventSpec = { name: spec.name, status }
  const input = redactInput(observation.rawInput, spec.inputFields)
  if (input !== undefined) result.input = input
  if (spec.diff) {
    const diffs = extractDiffs(observation.content)
    if (diffs !== undefined) result.diffs = diffs
  }
  return result
}

/** The host capability shape, structurally typed. */
export interface ToolPartCapability {
  start: (input: unknown) => Promise<boolean>
  complete: (input: unknown) => Promise<boolean>
  fail: (input: unknown) => Promise<boolean>
}

export type ToolDisplayMode =
  | { kind: "native"; gateway: ToolPartGateway }
  | { kind: "narration"; narration: AcpToolNarrationMode }

/**
 * Select the tool display mode. When the host exposes the display-only
 * tool-part capability, native mode wins and text narration is forced off;
 * otherwise narration mode applies, controlled by `acp_tool_narration`.
 * Callers obtain `capability` from `detectToolPartAPI`, which already guards
 * against `__proto__` and non-function capability shapes.
 */
export function selectToolDisplay(input: {
  /** Already shape-validated by `detectToolPartAPI`; only presence matters here. */
  capability: unknown
  gateway: ToolPartGateway
  narration: AcpToolNarrationMode
}): ToolDisplayMode {
  return input.capability !== undefined
    ? { kind: "native", gateway: input.gateway }
    : { kind: "narration", narration: input.narration }
}
