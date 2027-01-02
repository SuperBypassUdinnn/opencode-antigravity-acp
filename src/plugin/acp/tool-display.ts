// Purpose: Translate agy tool names/kinds into canonical OpenCode display specs with redacted input; select native or narration mode.
// Data & Logic Flow: mapToolForDisplay consults AGY_TO_NATIVE/KIND_TO_NATIVE; redactInput maps allowlisted aliases to canonical keys; extractTextContent handles flat and nested content; selectToolDisplay picks native when available.
// Key Components: NativeInputField, NativeToolSpec, TodoStatus, ToolEventSpec, ToolDisplayMode, mapToolForDisplay, redactInput, extractTextContent, selectToolDisplay.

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

import { isAbsolute, relative } from "node:path"
import type { AcpToolCallObservation } from "./ports"
import type { AcpToolNarrationMode } from "./dialect"
import type { ToolPartGateway } from "./ports"

/**
 * Native OpenCode display spec for one agy tool. `name` is the canonical TUI
 * display name rendered in the tool part; `inputFields` map allowlisted agy
 * rawInput keys onto the canonical keys the renderers read (everything else is
 * redacted).
 */
export interface NativeInputField {
  readonly key: string
  readonly aliases: readonly string[]
}

export interface NativeToolSpec {
  readonly name: string
  readonly inputFields: readonly NativeInputField[]
  /** The tool emits a diff extracted from content blocks (edit family). */
  readonly diff?: boolean
  /** The tool is a todo list whose statuses are normalized. */
  readonly todo?: boolean
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

const field = (key: string, ...aliases: string[]): NativeInputField => ({ key, aliases })

const shellSpec: NativeToolSpec = { name: "shell", inputFields: [field("command", "CommandLine")] }
const readSpec: NativeToolSpec = {
  name: "read",
  inputFields: [field("path", "Path"), field("offset", "StartLine"), field("limit", "EndLine")],
}
const writeSpec: NativeToolSpec = {
  name: "write",
  inputFields: [field("path", "Path"), field("content", "Content")],
}
const editSpec: NativeToolSpec = {
  name: "edit",
  inputFields: [
    field("path", "Path"),
    field("old_str", "OldStr", "oldText"),
    field("new_str", "NewStr", "newText"),
  ],
  diff: true,
}
const grepSpec: NativeToolSpec = {
  name: "grep",
  inputFields: [field("pattern", "Pattern", "Query"), field("path", "Path")],
}
const globSpec: NativeToolSpec = {
  name: "glob",
  inputFields: [field("pattern", "Pattern"), field("path", "Path")],
}
const websearchSpec: NativeToolSpec = { name: "websearch", inputFields: [field("query", "Query")] }
const webfetchSpec: NativeToolSpec = { name: "webfetch", inputFields: [field("url", "Url", "URL")] }
const subagentSpec: NativeToolSpec = {
  name: "subagent",
  inputFields: [
    field("description", "Description", "Role"),
    field("agent", "Agent", "SubagentType", "TypeName"),
    field("model", "Model"),
    field("prompt", "Prompt"),
  ],
}
const manageSubagentsSpec: NativeToolSpec = {
  name: "manage_subagents",
  inputFields: [
    field("action", "Action"),
    field("agent_name", "AgentName"),
    field("conversation_ids", "ConversationIds"),
    field("prompt", "Prompt"),
  ],
}
const manageTaskSpec: NativeToolSpec = {
  name: "manage_task",
  inputFields: [
    field("action", "Action"),
    field("task_id", "TaskId"),
  ],
}
const scheduleSpec: NativeToolSpec = {
  name: "schedule",
  inputFields: [
    field("duration_seconds", "DurationSeconds"),
    field("cron_expression", "CronExpression"),
    field("max_iterations", "MaxIterations"),
    field("timer_condition", "TimerCondition"),
    field("is_daemon", "IsDaemon"),
  ],
}
const defineSubagentSpec: NativeToolSpec = {
  name: "define_subagent",
  inputFields: [
    field("name", "Name"),
    field("description", "Description"),
  ],
}
const sendMessageSpec: NativeToolSpec = {
  name: "send_message",
  inputFields: [
    field("recipient", "Recipient"),
  ],
}
const listResourcesSpec: NativeToolSpec = {
  name: "list_resources",
  inputFields: [
    field("server", "ServerName"),
  ],
}
const readResourceSpec: NativeToolSpec = {
  name: "read_resource",
  inputFields: [
    field("server", "ServerName"),
    field("uri", "Uri"),
  ],
}
const runWorkflowSpec: NativeToolSpec = {
  name: "run_workflow",
  inputFields: [
    field("description", "Description"),
    field("script_path", "ScriptPath"),
    field("cwd", "Cwd"),
  ],
}
const swarmSpec: NativeToolSpec = {
  name: "swarm",
  inputFields: [
    field("action", "Action"),
    field("name", "Name"),
    field("model", "Model"),
    field("workspace", "Workspace"),
    field("title", "Title"),
  ],
}
const questionSpec: NativeToolSpec = {
  name: "question",
  inputFields: [field("questions", "Questions")],
}
const todoSpec: NativeToolSpec = { name: "todowrite", inputFields: [field("todos", "Todos")], todo: true }
const updateStepsSpec: NativeToolSpec = {
  name: "todowrite",
  inputFields: [field("todos", "steps", "Steps", "Todos")],
  todo: true,
}
const callMcpToolSpec: NativeToolSpec = {
  name: "call_mcp_tool",
  inputFields: [
    field("server", "ServerName"),
    field("tool", "ToolName"),
    field("arguments", "Arguments"),
  ],
}

const MAX_DISPLAY_ARGUMENTS_CHARS = 2048

/**
 * Pure mapping table: agy tool name -> canonical native display spec. Mapped
 * names emit the canonical OpenCode display name and canonical input keys.
 * Unmapped names keep their own name with all input redacted, so they can
 * never collide with a native tool they do not implement (collision avoidance).
 */
const AGY_TO_NATIVE: Record<string, NativeToolSpec> = {
  // Shell / command family
  run_command: shellSpec,
  shell: shellSpec,
  // Read family
  read_file: readSpec,
  view_file: readSpec,
  read: readSpec,
  // Write family
  write_file: writeSpec,
  write_to_file: writeSpec,
  write: writeSpec,
  // Edit family: diffs extracted from content blocks
  edit_file: editSpec,
  replace_file_content: editSpec,
  multi_replace_file_content: editSpec,
  str_replace_editor: editSpec,
  edit: editSpec,
  // Grep family
  grep: grepSpec,
  // Glob family
  glob: globSpec,
  // Web family
  web_search: websearchSpec,
  search_web: websearchSpec,
  websearch: websearchSpec,
  webfetch: webfetchSpec,
  read_url_content: webfetchSpec,
  fetch: webfetchSpec,
  fetch_page: webfetchSpec,
  // Subagent family
  invoke_subagent: subagentSpec,
  manage_subagents: manageSubagentsSpec,
  define_subagent: defineSubagentSpec,
  send_message: sendMessageSpec,
  // Task & scheduling family (agy-specific names kept to avoid collisions)
  manage_task: manageTaskSpec,
  schedule: scheduleSpec,
  run_workflow: runWorkflowSpec,
  swarm: swarmSpec,
  // Question family
  ask_question: questionSpec,
  // Todo family: status normalization
  todo: todoSpec,
  todowrite: todoSpec,
  update_steps: updateStepsSpec,
  // MCP family
  call_mcp_tool: callMcpToolSpec,
  list_resources: listResourcesSpec,
  read_resource: readResourceSpec,
}

/** Kind-only fallback for names the table does not record. */
const KIND_TO_NATIVE: Record<string, NativeToolSpec> = {
  shell: { name: "shell", inputFields: [] },
  web_search: { name: "websearch", inputFields: [] },
  websearch: { name: "websearch", inputFields: [] },
}

/**
 * Translate an agy tool name (optionally qualified by its ACP kind) into a
 * canonical native display spec. Pure: no side effects, no request mutation.
 */
export function mapToolForDisplay(name: string, kind?: string): NativeToolSpec {
  const byName = AGY_TO_NATIVE[name]
  if (byName !== undefined) return byName
  if (kind !== undefined) {
    const byKind = KIND_TO_NATIVE[kind]
    if (byKind !== undefined) return byKind
  }
  return { name, inputFields: [] }
}

function boundDisplayValue(value: unknown, maxChars: number): unknown {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    return "[unserializable arguments]"
  }
  if (serialized === undefined) {
    return value === undefined ? undefined : "[unserializable arguments]"
  }
  if (serialized.length <= maxChars) return value
  return `${serialized.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * Keep only the allowlisted input fields, mapping each raw key (canonical
 * lowercase key or accepted agy alias) to the canonical key read by the TUI
 * renderer. Everything else is redacted.
 */
export function redactInput(
  input: Record<string, unknown> | undefined,
  fields: readonly NativeInputField[],
): Record<string, unknown> | undefined {
  if (!input) return undefined
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const source = [field.key, ...field.aliases].find((candidate) =>
      Object.prototype.hasOwnProperty.call(input, candidate),
    )
    if (source !== undefined) {
      if (field.key === "limit" && source === "EndLine") {
        const end = typeof input[source] === "number" ? input[source] : Number.NaN
        const rawStart =
          typeof out.offset === "number"
            ? out.offset
            : typeof input.StartLine === "number"
              ? input.StartLine
              : 1
        if (Number.isFinite(end) && Number.isFinite(rawStart) && end >= rawStart) {
          out[field.key] = Math.trunc(end - rawStart + 1)
        }
        continue
      }
      out[field.key] =
        field.key === "arguments" ? boundDisplayValue(input[source], MAX_DISPLAY_ARGUMENTS_CHARS) : input[source]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function isTextType(type: string | undefined): boolean {
  return type === undefined || type === "text"
}

/**
 * Extract text chunks from tool content, supporting both flat `{ type: "text",
 * text }` blocks and agy's nested `{ type: "content", content: { type: "text",
 * text } }` shape. Non-text blocks are skipped.
 */
export function extractTextContent(
  content: AcpToolCallObservation["content"] | undefined,
): string[] {
  if (!content) return []
  const texts: string[] = []
  for (const chunk of content) {
    if (!chunk || typeof chunk !== "object") continue
    if (isTextType(chunk.type) && typeof chunk.text === "string") {
      texts.push(chunk.text)
      continue
    }
    const inner = chunk.content
    if (inner && typeof inner === "object" && isTextType(inner.type) && typeof inner.text === "string") {
      texts.push(inner.text)
    }
  }
  return texts
}

/** Extract diff text from content blocks (edit family). */
export function extractDiffs(content: AcpToolCallObservation["content"] | undefined): string[] | undefined {
  const texts = extractTextContent(content)
  return texts.length > 0 ? texts : undefined
}

export interface ToolDiffFile {
  type: "add" | "update"
  relativePath: string
  filePath: string
  patch: string
  additions: number
  deletions: number
}

export interface ToolDiffMetadata {
  files: ToolDiffFile[]
}

export interface BuildDiffMetadataOptions {
  /** Absolute workspace root used to relativize display paths. */
  readonly workspaceRoot?: string
}

/** Relativizes a display path against the workspace root, keeping it absolute when it escapes the root. */
function displayPath(path: string, workspaceRoot: string | undefined): string {
  if (!workspaceRoot || !isAbsolute(path)) return path
  const relativePath = relative(workspaceRoot, path)
  return relativePath.length > 0 && !relativePath.startsWith("..") ? relativePath : path
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text
  return normalized.length === 0 ? [] : normalized.split("\n")
}

/** Maximum edit distance Myers will pursue before giving up so callers fall back to a whole-file hunk. */
const MYERS_MAX_EDIT_DISTANCE = 2000

/** Context lines shown around each change cluster in a minimal hunk. */
const DIFF_CONTEXT_LINES = 3

type DiffKind = "equal" | "delete" | "insert"

interface LineDiff {
  /** Per-line op kinds covering every old and new line in order. */
  readonly kinds: DiffKind[]
  readonly oldTotal: number
  readonly newTotal: number
}

/**
 * Myers O(ND) shortest-edit-script search on `oldLines[oldStart..oldEnd)` vs
 * `newLines[newStart..newEnd)`. Returns the op sequence (`"equal" | "delete" |
 * "insert"`) or `undefined` when the edit distance exceeds `maxD`.
 *
 * The forward pass keeps one mutable frontier `V` and stores a snapshot per
 * step `d` as an `Int32Array` of length `2 * d + 1` (diagonals `-d..d`) — not
 * a full `2 * maxD + 1` table per step — so worst-case memory stays small
 * (about 16 MB at `d = 2000`). Backtracking replays the snapshots to emit the
 * exact op sequence in order.
 */
function myersMiddle(
  oldLines: readonly string[],
  oldStart: number,
  oldEnd: number,
  newLines: readonly string[],
  newStart: number,
  newEnd: number,
  maxD: number,
): DiffKind[] | undefined {
  const nMid = oldEnd - oldStart
  const mMid = newEnd - newStart
  const width = 2 * maxD + 1
  const v = new Int32Array(width)
  const offset = maxD
  const snapshots: Int32Array[] = []
  let foundD = -1
  for (let d = 0; d <= maxD; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[(k - 1) + offset]! < v[(k + 1) + offset]!)) {
        x = v[(k + 1) + offset]!
      } else {
        x = v[(k - 1) + offset]! + 1
      }
      let y = x - k
      while (x < nMid && y < mMid && oldLines[oldStart + x] === newLines[newStart + y]) {
        x += 1
        y += 1
      }
      v[k + offset] = x
      if (x >= nMid && y >= mMid) {
        foundD = d
        break
      }
    }
    const snap = new Int32Array(2 * d + 1)
    for (let k = -d; k <= d; k += 1) {
      snap[k + d] = v[k + offset]!
    }
    snapshots.push(snap)
    if (foundD !== -1) {
      break
    }
  }
  if (foundD === -1) {
    return undefined
  }
  const rev: DiffKind[] = []
  let d = foundD
  let k = nMid - mMid
  let xEnd = nMid
  while (d > 0) {
    const prev = snapshots[d - 1]!
    const idxPlus = k + d
    const idxMinus = k + d - 2
    const insertion = k === -d || (k !== d && prev[idxMinus]! < prev[idxPlus]!)
    const xStart = insertion ? prev[idxPlus]! : prev[idxMinus]! + 1
    for (let e = 0; e < xEnd - xStart; e += 1) {
      rev.push("equal")
    }
    rev.push(insertion ? "insert" : "delete")
    if (insertion) {
      k += 1
      xEnd = xStart
    } else {
      k -= 1
      xEnd = xStart - 1
    }
    d -= 1
  }
  for (let e = 0; e < xEnd; e += 1) {
    rev.push("equal")
  }
  rev.reverse()
  return rev
}

/**
 * Prefix/suffix-trimmed Myers O(ND) line diff reduced to per-line op kinds.
 * Identical leading and trailing lines are trimmed first (bounded so the
 * trim never consumes past the shorter input), the remaining middle slices go
 * through a bounded Myers search, and the trimmed ends re-attach as `"equal"`
 * ops. Returns `undefined` when the middle edit distance exceeds
 * `MYERS_MAX_EDIT_DISTANCE` so `buildDiffMetadata` can fall back to a bounded
 * whole-file single hunk for genuine massive rewrites.
 */
function diffLineKinds(
  oldLines: readonly string[],
  newLines: readonly string[],
): LineDiff | undefined {
  const n = oldLines.length
  const m = newLines.length
  const minLen = Math.min(n, m)
  let prefixLen = 0
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1
  }
  let suffixLen = 0
  while (suffixLen < minLen - prefixLen && oldLines[n - 1 - suffixLen] === newLines[m - 1 - suffixLen]) {
    suffixLen += 1
  }
  const oldMidEnd = n - suffixLen
  const newMidEnd = m - suffixLen
  const nMid = oldMidEnd - prefixLen
  const mMid = newMidEnd - prefixLen

  const kinds: DiffKind[] = []
  for (let i = 0; i < prefixLen; i += 1) {
    kinds.push("equal")
  }
  if (nMid === 0) {
    for (let i = 0; i < mMid; i += 1) {
      kinds.push("insert")
    }
  } else if (mMid === 0) {
    for (let i = 0; i < nMid; i += 1) {
      kinds.push("delete")
    }
  } else {
    const middle = myersMiddle(
      oldLines,
      prefixLen,
      oldMidEnd,
      newLines,
      prefixLen,
      newMidEnd,
      MYERS_MAX_EDIT_DISTANCE,
    )
    if (middle === undefined) {
      return undefined
    }
    for (const op of middle) {
      kinds.push(op)
    }
  }
  for (let i = 0; i < suffixLen; i += 1) {
    kinds.push("equal")
  }
  return { kinds, oldTotal: n, newTotal: m }
}

interface ChangeSpan {
  oldStart: number
  oldEnd: number
  newStart: number
  newEnd: number
}

/** Collects the contiguous old/new line spans each non-equal op touches. */
function collectChangeSpans(kinds: readonly DiffKind[]): ChangeSpan[] {
  const spans: ChangeSpan[] = []
  let oldLine = 0
  let newLine = 0
  for (const kind of kinds) {
    if (kind === "delete") {
      spans.push({ oldStart: oldLine, oldEnd: oldLine + 1, newStart: newLine, newEnd: newLine })
      oldLine += 1
    } else if (kind === "insert") {
      spans.push({ oldStart: oldLine, oldEnd: oldLine, newStart: newLine, newEnd: newLine + 1 })
      newLine += 1
    } else {
      oldLine += 1
      newLine += 1
    }
  }
  return spans
}

/** Merges spans whose context ranges touch or overlap (git diff -U3 behavior). */
function clusterChangeSpans(spans: readonly ChangeSpan[]): Array<{ first: number; last: number }> {
  const clusters: Array<{ first: number; last: number }> = []
  let current: { first: number; last: number } | undefined
  for (let position = 0; position < spans.length; position += 1) {
    const span = spans[position]!
    if (current === undefined) {
      current = { first: position, last: position }
      continue
    }
    const previous = spans[current.last]!
    if (
      span.oldStart - previous.oldEnd <= DIFF_CONTEXT_LINES * 2 &&
      span.newStart - previous.newEnd <= DIFF_CONTEXT_LINES * 2
    ) {
      current.last = position
    } else {
      clusters.push(current)
      current = { first: position, last: position }
    }
  }
  if (current !== undefined) clusters.push(current)
  return clusters
}

/**
 * Renders the diff as unified hunks with at most DIFF_CONTEXT_LINES context
 * lines and `@@ -l,c +l,c @@` headers (a zero count renders as `l,0` with the
 * line the change sits before, per unified-diff convention). Every patch line
 * comes straight from the input arrays, so nothing is fabricated. Returns an
 * empty array when nothing changed.
 */
function buildMinimalHunks(
  kinds: readonly DiffKind[],
  oldLines: readonly string[],
  newLines: readonly string[],
): string[] {
  const spans = collectChangeSpans(kinds)
  if (spans.length === 0) return []
  const clusters = clusterChangeSpans(spans)
  const oldTotal = oldLines.length
  const newTotal = newLines.length
  const hunks: string[] = []
  for (const cluster of clusters) {
    const first = spans[cluster.first]!
    const last = spans[cluster.last]!
    const oldFrom = Math.max(0, first.oldStart - DIFF_CONTEXT_LINES)
    const newFrom = Math.max(0, first.newStart - DIFF_CONTEXT_LINES)
    const oldTo = Math.min(oldTotal, last.oldEnd + DIFF_CONTEXT_LINES)
    const newTo = Math.min(newTotal, last.newEnd + DIFF_CONTEXT_LINES)
    const body: string[] = []
    let oldCursor = oldFrom
    let newCursor = newFrom
    for (let position = cluster.first; position <= cluster.last; position += 1) {
      const span = spans[position]!
      while (oldCursor < span.oldStart || newCursor < span.newStart) {
        body.push(` ${oldLines[oldCursor] ?? ""}`)
        oldCursor += 1
        newCursor += 1
      }
      while (oldCursor < span.oldEnd) {
        body.push(`-${oldLines[oldCursor] ?? ""}`)
        oldCursor += 1
      }
      while (newCursor < span.newEnd) {
        body.push(`+${newLines[newCursor] ?? ""}`)
        newCursor += 1
      }
    }
    while (oldCursor < oldTo || newCursor < newTo) {
      body.push(` ${oldLines[oldCursor] ?? ""}`)
      oldCursor += 1
      newCursor += 1
    }
    const oldCount = oldTo - oldFrom
    const newCount = newTo - newFrom
    const oldPart = oldCount === 0 ? `${oldFrom},0` : `${oldFrom + 1},${oldCount}`
    const newPart = newCount === 0 ? `${newFrom},0` : `${newFrom + 1},${newCount}`
    hunks.push(`@@ -${oldPart} +${newPart} @@`, ...body)
  }
  return hunks
}

/**
 * Build TUI `parseApplyPatchFiles`-compatible metadata from ACP diff content
 * blocks (`{ type: "diff", path, oldText?, newText? }`). The path comes from
 * the diff block, falling back to the raw input's `path` field (spec 5.2 #2).
 * The patch is a minimal unified diff (prefix/suffix-trimmed Myers O(ND),
 * context-bounded hunks) between the real oldText/newText. The whole-file
 * single hunk (`-all old / +all new`) is used only as a fallback when the
 * edit distance exceeds `MYERS_MAX_EDIT_DISTANCE` (a genuine massive
 * rewrite); a file merely exceeding 2,000 lines no longer triggers it.
 * Returns `undefined` when no usable diff block is present or the texts are
 * identical so nothing is fabricated.
 */
export function buildDiffMetadata(
  observation: AcpToolCallObservation,
  options?: BuildDiffMetadataOptions,
): ToolDiffMetadata | undefined {
  const content = observation.content
  if (!content || content.length === 0) return undefined
  const rawPath = observation.rawInput?.path ?? observation.rawInput?.Path
  const fallbackPath = typeof rawPath === "string" ? rawPath : undefined
  const files: ToolDiffFile[] = []
  for (const chunk of content) {
    if (!chunk || chunk.type !== "diff") continue
    const rawPathFromChunk = typeof chunk.path === "string" && chunk.path.length > 0 ? chunk.path : fallbackPath
    if (!rawPathFromChunk) continue
    const path = displayPath(rawPathFromChunk, options?.workspaceRoot)
    const hasOld = typeof chunk.oldText === "string"
    const hasNew = typeof chunk.newText === "string"
    if (!hasOld && !hasNew) continue
    // Nothing fabricated: identical texts are never a change, whatever their
    // size (the guard must run before the oversized fallback too).
    if (hasOld && hasNew && chunk.oldText === chunk.newText) continue
    const oldLines = hasOld ? splitDiffLines(chunk.oldText as string) : []
    const newLines = hasNew ? splitDiffLines(chunk.newText as string) : []
    const pushFile = (type: "add" | "update", header: string[], body: string[], additions: number, deletions: number): void => {
      files.push({
        type,
        relativePath: path,
        filePath: path,
        patch: [...header, ...body].join("\n"),
        additions,
        deletions,
      })
    }
    if (!hasOld) {
      const newPart = newLines.length === 0 ? "0,0" : `1,${newLines.length}`
      pushFile("add", [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +${newPart} @@`], newLines.map((line) => `+${line}`), newLines.length, 0)
      continue
    }
    // Minimal hunks from a real line diff; when the edit distance exceeds
    // MYERS_MAX_EDIT_DISTANCE (genuine massive rewrite) fall back to a bounded
    // whole-file single hunk instead of an unbounded DP table.
    const diff = diffLineKinds(oldLines, newLines)
    if (diff === undefined) {
      const body = [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)]
      const oldPart = oldLines.length === 0 ? "0,0" : `1,${oldLines.length}`
      const newPart = newLines.length === 0 ? "0,0" : `1,${newLines.length}`
      pushFile("update", [`--- a/${path}`, `+++ b/${path}`, `@@ -${oldPart} +${newPart} @@`], body, newLines.length, oldLines.length)
      continue
    }
    const hunks = buildMinimalHunks(diff.kinds, oldLines, newLines)
    if (hunks.length === 0) continue
    const additions = diff.kinds.filter((kind) => kind === "insert").length
    const deletions = diff.kinds.filter((kind) => kind === "delete").length
    pushFile("update", [`--- a/${path}`, `+++ b/${path}`], hunks, additions, deletions)
  }
  return files.length > 0 ? { files } : undefined
}

/** Normalize a todo status to pending / in_progress / completed / cancelled. */
export function normalizeTodoStatus(status: string | undefined): TodoStatus | undefined {
  if (!status) return undefined
  const lowered = status.toLowerCase()
  if (lowered === "completed" || lowered === "done" || lowered === "finished") return "completed"
  if (lowered === "in_progress" || lowered === "in-progress" || lowered === "started" || lowered === "running") return "in_progress"
  if (lowered === "cancelled" || lowered === "canceled" || lowered === "skipped" || lowered === "failed") return "cancelled"
  return "pending"
}

export interface NormalizedTodoItem {
  content: string
  status: TodoStatus
}

/**
 * Normalizes `todowrite`/`update_steps` raw input (`todos` or `steps`, passed
 * either as an array or as a JSON-encoded string) into OpenCode's canonical
 * `{ todos: [{ content, status }] }` shape.
 */
export function normalizeTodoInput(
  input: Record<string, unknown> | undefined,
): { todos: NormalizedTodoItem[] } | undefined {
  const raw = input?.todos
  let list: unknown = raw
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(list)) return undefined
  const todos: NormalizedTodoItem[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const content =
      typeof rec.content === "string" && rec.content.length > 0
        ? rec.content
        : typeof rec.title === "string" && rec.title.length > 0
          ? rec.title
          : ""
    if (content.length === 0) continue
    const status = normalizeTodoStatus(typeof rec.status === "string" ? rec.status : undefined) ?? "pending"
    todos.push({ content, status })
  }
  return todos.length > 0 ? { todos } : undefined
}

/** Formats normalized todos as ASCII checklist text for fallback tool output. */
export function formatTodoOutput(todos: readonly NormalizedTodoItem[]): string {
  return todos
    .map((item) => {
      const marker =
        item.status === "completed"
          ? "[x]"
          : item.status === "in_progress"
            ? "[>]"
            : item.status === "cancelled"
              ? "[-]"
              : "[ ]"
      return `${marker} ${item.content}`
    })
    .join("\n")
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

/**
 * The resolved action-aware identity of one tool call: the canonical native
 * display name, a clear distinct target string, and the native spec used to
 * redact input and drive detail excerpts.
 */
export interface ResolvedToolNarrationIdentity {
  readonly canonicalName: string
  readonly target: string
  readonly spec: NativeToolSpec
}

/** True when the observation carries enough information to (re)resolve an identity. */
export function hasIdentityFields(observation: AcpToolCallObservation): boolean {
  return (
    observation.name !== undefined ||
    observation.kind !== undefined ||
    observation.title !== undefined ||
    observation.rawInput !== undefined
  )
}

/** Strips the redundant leading "File " prefix agy prepends to some file titles. */
function cleanTitle(title: string): string {
  return title.startsWith("File ") ? title.slice(5) : title
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** Resolves the display path: canonical input path first, then the cleaned title. */
function pathFrom(redacted: Record<string, unknown> | undefined, title: string): string {
  const path = asString(redacted?.path)
  return path !== undefined ? path : cleanTitle(title)
}

function collapseNewlines(text: string): string {
  return text.replace(/\n/g, " | ")
}

function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(0, maxChars - 3)) + "..."
}

/**
 * Resolves the canonical name, clear target, and native spec for one tool
 * observation. When neither `name` nor `kind` is present the title is used as
 * the lookup name so title-only frames still resolve cleanly.
 */
export function resolveToolNarrationIdentity(
  observation: AcpToolCallObservation,
): ResolvedToolNarrationIdentity {
  const name = observation.name
  const kind = observation.kind
  const title = observation.title ?? ""
  const lookupName = name !== undefined || kind !== undefined ? (name ?? "") : title
  const spec = mapToolForDisplay(lookupName, kind)
  const canonicalName = spec.name
  const redacted = redactInput(observation.rawInput, spec.inputFields)
  const target = buildTarget(spec, redacted, observation.rawInput, title)
  return { canonicalName, target, spec }
}

function buildTarget(
  spec: NativeToolSpec,
  redacted: Record<string, unknown> | undefined,
  rawInput: Record<string, unknown> | undefined,
  title: string,
): string {
  switch (spec.name) {
    case "read": {
      const path = pathFrom(redacted, title)
      const offset = asFiniteNumber(redacted?.offset)
      const limit = asFiniteNumber(redacted?.limit)
      if (offset !== undefined && limit !== undefined) {
        return `${path} (L${offset}-${offset + limit - 1})`
      }
      if (offset !== undefined) {
        return `${path} (L${offset}+)`
      }
      return path
    }
    case "write":
    case "edit":
      return pathFrom(redacted, title)
    case "shell": {
      const toolSummary = asString(rawInput?.toolSummary)
      if (toolSummary) return toolSummary
      const command = asString(redacted?.command)
      if (command) return command
      return title
    }
    case "grep":
    case "glob": {
      const pattern = asString(redacted?.pattern)
      const path = asString(redacted?.path)
      if (!pattern) return ""
      return path ? `"${pattern}" in ${path}` : `"${pattern}"`
    }
    case "websearch": {
      const query = asString(redacted?.query)
      return query ? `"${query}"` : ""
    }
    case "webfetch":
      return asString(redacted?.url) ?? ""
    case "subagent": {
      const agent = asString(redacted?.agent)
      const description = asString(redacted?.description)
      if (agent && description) return `(${agent}) ${description}`
      if (description) return description
      if (agent) return agent
      return ""
    }
    case "call_mcp_tool": {
      const server = asString(redacted?.server)
      const tool = asString(redacted?.tool)
      if (server && tool) return `${server}/${tool}`
      return ""
    }
    case "list_resources":
    case "read_resource": {
      const server = asString(redacted?.server)
      const uri = asString(redacted?.uri)
      if (!server) return ""
      return uri ? `${server} ${uri}` : server
    }
    case "todowrite": {
      const todos = normalizeTodoInput(redacted)
      const count = todos ? todos.todos.length : 0
      return count > 0 ? `(${count} items)` : ""
    }
    case "question": {
      const questions = redacted?.questions
      const count = Array.isArray(questions) ? questions.length : 0
      return count > 0 ? `(${count} questions)` : ""
    }
    case "manage_subagents": {
      const action = asString(redacted?.action)
      const agentName = asString(redacted?.agent_name)
      if (!action) return ""
      return agentName ? `${action} ${agentName}` : action
    }
    case "manage_task": {
      const action = asString(redacted?.action)
      const taskId = asString(redacted?.task_id)
      if (!action) return ""
      return taskId ? `${action} ${taskId}` : action
    }
    case "swarm": {
      const action = asString(redacted?.action)
      const name = asString(redacted?.name)
      if (!action) return ""
      return name ? `${action} ${name}` : action
    }
    case "schedule": {
      const cron = asString(redacted?.cron_expression)
      const duration = asFiniteNumber(redacted?.duration_seconds)
      if (cron) return cron
      if (duration !== undefined) return `${duration}`
      return ""
    }
    case "define_subagent":
      return asString(redacted?.name) ?? ""
    case "send_message":
      return asString(redacted?.recipient) ?? ""
    case "run_workflow": {
      const description = asString(redacted?.description)
      const scriptPath = asString(redacted?.script_path)
      if (description) return description
      if (scriptPath) return scriptPath
      return ""
    }
    default: {
      const cleaned = cleanTitle(title)
      if (cleaned !== "" && cleaned !== spec.name) return cleaned
      return asString(rawInput?.toolSummary) ?? ""
    }
  }
}

/**
 * A bounded single-line preview of tool content text, with newlines collapsed
 * to ` | `, used for terminal-status detail and failure excerpts.
 */
function contentPreview(content: AcpToolCallObservation["content"] | undefined, maxChars: number): string | undefined {
  const texts = extractTextContent(content)
  if (texts.length === 0) return undefined
  return boundText(collapseNewlines(texts.join(" | ")), maxChars)
}

/** Short diff line preview from diff blocks when no +/- counts are available. */
function diffPreview(content: AcpToolCallObservation["content"] | undefined): string | undefined {
  if (!content) return undefined
  for (const chunk of content) {
    if (!chunk || typeof chunk !== "object") continue
    const text =
      asString(chunk.text) ??
      asString((chunk as { newText?: unknown }).newText) ??
      asString((chunk as { oldText?: unknown }).oldText)
    if (text) return boundText(collapseNewlines(text), 80)
    const inner = (chunk as { content?: unknown }).content
    if (inner && typeof inner === "object" && asString((inner as { text?: unknown }).text)) {
      return boundText(collapseNewlines(asString((inner as { text?: unknown }).text)!), 80)
    }
  }
  return undefined
}

/**
 * Counts added (`+`) and removed (`-`) lines across diff texts, or returns a
 * short diff preview when there are none.
 */
function editDetail(observation: AcpToolCallObservation): string | undefined {
  const diffs = extractDiffs(observation.content)
  if (diffs) {
    let add = 0
    let del = 0
    for (const diff of diffs) {
      for (const line of diff.split("\n")) {
        if (line.startsWith("+")) add += 1
        else if (line.startsWith("-")) del += 1
      }
    }
    if (add > 0 || del > 0) return `+${add}/-${del}`
  }
  return diffPreview(observation.content)
}

/**
 * Bounded detail excerpt appended on terminal statuses: diff counts for edit,
 * a single-line checklist preview for todowrite, and a content excerpt
 * otherwise.
 */
function terminalDetail(observation: AcpToolCallObservation, spec: NativeToolSpec): string | undefined {
  if (spec.diff) return editDetail(observation)
  if (spec.todo) {
    const redacted = redactInput(observation.rawInput, spec.inputFields)
    const todos = normalizeTodoInput(redacted)
    if (todos) return boundText(collapseNewlines(formatTodoOutput(todos.todos)), 200)
    return undefined
  }
  return contentPreview(observation.content, 200)
}

function narrationLine(identity: ResolvedToolNarrationIdentity): string {
  const action = identity.canonicalName === "call_mcp_tool" ? "mcp" : identity.canonicalName
  return identity.target ? `[tool] ${action} ${identity.target}` : `[tool] ${action}`
}

/** True for terminal statuses that receive a bounded detail excerpt in full mode. */
function isTerminalStatus(status: string | undefined): boolean {
  if (!status) return false
  const lowered = status.toLowerCase()
  return (
    lowered === "completed" ||
    lowered === "failed" ||
    lowered === "error" ||
    lowered === "cancelled" ||
    lowered === "canceled"
  )
}

/**
 * Formats one structured tool narration line. Returns `undefined` in `off`
 * mode. Merges a prior per-call identity with any new identity fields on the
 * observation so sparse `tool_call_update` frames retain `canonicalName` and
 * `target`.
 */
export function formatStructuredToolNarration(
  observation: AcpToolCallObservation,
  mode: AcpToolNarrationMode,
  prior?: ResolvedToolNarrationIdentity,
): string | undefined {
  if (mode === "off") return undefined
  const resolved = prior && !hasIdentityFields(observation) ? prior : resolveToolNarrationIdentity(observation)
  let line = narrationLine(resolved)
  if (mode === "full") {
    const status = observation.status
    if (status) {
      line += ` (${status})`
      if (isTerminalStatus(status)) {
        const detail = terminalDetail(observation, resolved.spec)
        if (detail) line += ` — ${detail}`
      }
    }
  }
  return mode === "summary" ? boundText(line, 100) : line
}

/**
 * Formats one structured tool failure line: `[tool] <action> <target>
 * (<status>)` plus a bounded failure detail from `observation.content` when
 * present.
 */
export function formatStructuredToolFailure(
  observation: AcpToolCallObservation,
  prior?: ResolvedToolNarrationIdentity,
): string {
  const resolved = prior && !hasIdentityFields(observation) ? prior : resolveToolNarrationIdentity(observation)
  let line = narrationLine(resolved)
  const status = observation.status
  if (status) line += ` (${status})`
  const detail = contentPreview(observation.content, 200)
  if (detail) line += ` — ${detail}`
  return line
}
