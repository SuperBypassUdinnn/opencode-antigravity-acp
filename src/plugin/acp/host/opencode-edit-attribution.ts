// Purpose: Content-free edit attribution sink (P-20261227-01): append path-only JSONL observations of agy-executed write/edit tool calls per OpenCode session under the plugin state dir.
// Data & Logic Flow: record classifies the tool via the display mapping table (write/edit family only), extracts paths from allowlisted input fields and content blocks, and appends one JSON line to <stateDir>/edit-attribution/<sanitized-session>.jsonl; oversized files are trimmed to the last lines; every failure is a diagnostic, never a throw.
// Key Components: EditAttributionRecord, editAttributionPaths, isEditAttributionTool, createOpencodeEditAttributionWriter.

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { AcpToolCallObservation, EditAttributionBridge } from "../ports"
import { mapToolForDisplay, type NativeToolSpec } from "../tool-display"

/**
 * One content-free attribution observation. `paths` carries file paths only;
 * file contents, diffs, and every other input field are dropped at extraction
 * time so the sink can never leak payload text (P-20261227-01).
 */
export interface EditAttributionRecord {
  v: 1
  sessionID: string
  at: string
  toolCallId: string
  tool: string
  status: string
  paths: string[]
}

/** Display names of the tool families that mutate files and can claim paths. */
const EDIT_ATTRIBUTION_TOOLS = new Set(["write", "edit"])

/**
 * True when the observation's tool belongs to the write/edit family, judged
 * by the same pure mapping table the display layer uses. Unknown tool names
 * keep their own name and are never recorded.
 */
export function isEditAttributionTool(name: string | undefined): boolean {
  const spec = mapToolForDisplay(name ?? "")
  return EDIT_ATTRIBUTION_TOOLS.has(spec.name)
}

/**
 * Extracts the observed file paths from one tool-call observation: the
 * allowlisted path input field (canonical key and its agy aliases) plus the
 * path fields of content blocks, flat and nested. Deduplicated, insertion
 * order preserved; empty strings dropped.
 */
export function editAttributionPaths(
  spec: NativeToolSpec,
  observation: AcpToolCallObservation,
): string[] {
  const out = new Set<string>()
  const pathField = spec.inputFields.find((candidate) => candidate.key === "path")
  if (pathField !== undefined && observation.rawInput !== undefined) {
    for (const alias of ["path", ...pathField.aliases]) {
      const value = observation.rawInput[alias]
      if (typeof value === "string" && value.length > 0) out.add(value)
    }
  }
  for (const chunk of observation.content ?? []) {
    for (const block of [chunk, chunk?.content]) {
      if (block && typeof block.path === "string" && block.path.length > 0) out.add(block.path)
    }
  }
  return [...out]
}

/** Restricts session ids to filename-safe characters (`unknown:<ts>` ids never reach the sink, but callers are untrusted). */
function safeSessionFileName(sessionID: string): string {
  return `${sessionID.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`
}

export interface EditAttributionWriterOptions {
  /** Plugin state dir; the sink lives under `<stateDir>/edit-attribution/`. An empty dir disables the writer entirely. */
  stateDir: string
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  /** Trim threshold: files larger than this are rewritten to their last `trimLines` lines before appending. */
  maxBytes?: number
  /** Lines kept when trimming an oversized file. */
  trimLines?: number
}

const DEFAULT_MAX_BYTES = 512 * 1024
const DEFAULT_TRIM_LINES = 200

/**
 * OpenCode adapter of the `EditAttributionBridge` port (P-20261227-01).
 *
 * Appends one JSON line per write/edit tool-call observation to
 * `<stateDir>/edit-attribution/<sanitized session id>.jsonl`. The sink is
 * scoped: turns without a session header are never recorded because the
 * transport does not wire the bridge for them. Fail-open by contract: any
 * filesystem error is demoted to a debug diagnostic and the observation is
 * dropped, so attribution can never break turns, display, or narration.
 */
export function createOpencodeEditAttributionWriter(
  options: EditAttributionWriterOptions,
): EditAttributionBridge {
  const {
    stateDir,
    onDiagnostic = () => {},
    maxBytes = DEFAULT_MAX_BYTES,
    trimLines = DEFAULT_TRIM_LINES,
  } = options
  const dir = stateDir.length > 0 ? join(stateDir, "edit-attribution") : ""
  const diagnostics = (message: string, fields: Record<string, unknown>): void => {
    onDiagnostic("debug", message, fields)
  }

  // Appends are read-modify-write (the trim path rewrites the file), so they
  // are serialized through a per-writer queue: agy emits tool_call updates in
  // bursts and concurrent appends would otherwise clobber each other's lines.
  let queue: Promise<void> = Promise.resolve()

  async function append(sessionID: string, record: EditAttributionRecord): Promise<void> {
    if (dir.length === 0) return
    const file = join(dir, safeSessionFileName(sessionID))
    let existing = ""
    try {
      existing = await readFile(file, "utf8")
    } catch {
      // Absent file: start a fresh journal.
    }
    let prefix = existing
    if (Buffer.byteLength(existing, "utf8") > maxBytes) {
      const kept = existing.split("\n").filter((line) => line.length > 0).slice(-trimLines)
      prefix = kept.length > 0 ? `${kept.join("\n")}\n` : ""
      diagnostics("ACP: edit attribution journal trimmed", {
        sessionID,
        keptLines: kept.length,
      })
    }
    await mkdir(dir, { recursive: true })
    await writeFile(file, `${prefix}${JSON.stringify(record)}\n`, "utf8")
  }

  function enqueue(sessionID: string, record: EditAttributionRecord): Promise<void> {
    const next = queue.then(() => append(sessionID, record))
    queue = next.catch(() => {})
    return next
  }

  return {
    record(observation, meta) {
      const sessionID = meta.openCodeSessionID
      if (sessionID.length === 0) return
      const name = observation.name ?? observation.title
      if (!isEditAttributionTool(name)) return
      const spec = mapToolForDisplay(name ?? "")
      const paths = editAttributionPaths(spec, observation)
      if (paths.length === 0) return
      const record: EditAttributionRecord = {
        v: 1,
        sessionID,
        at: new Date().toISOString(),
        toolCallId: observation.toolCallId,
        tool: spec.name,
        status: observation.status ?? "in_progress",
        paths,
      }
      void enqueue(sessionID, record).catch((error: unknown) => {
        diagnostics("ACP: edit attribution record failed; observation dropped", {
          sessionID,
          toolCallId: record.toolCallId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    },
  }
}
