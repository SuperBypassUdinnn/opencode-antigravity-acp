// Purpose: Canonical deid display restore for ACP session updates.
// Data & Logic Flow: only display fields restored; errors degrade to the original; update classification is shared with strict activation.
// Key Components: transformInboundUpdate, transformInboundUpdateWith, createChunkRestorer, classifyInboundUpdate

import type { AcpUpdate } from "../acp/types"
import type { DeidEngine } from "./transform"

// Longest marker opening worth holding back: "\u00a7" plus a hex run, or "<<" plus
// a token preamble. Token labels are unbounded in theory, so the hold-back is
// capped at a small constant so a long unterminated run never pins the whole
// buffer. Mirrors the marker shapes in transform.ts (restoreRegex / tokenShape).
const MAX_HOLD_BACK = 48

// A trailing segment that could still grow into a complete marker: "\u00a7" plus hex
// digits, or "<<" plus an optional token preamble (label, "_", digits).
const MARKER_PREFIX_TAIL = /^(\u00a7[0-9a-f]*|<<(?:[A-Z](?:[A-Z0-9_]*_\d*)?)?)$/

export type InboundUpdateKind =
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "other"

export function classifyInboundUpdate(update: AcpUpdate): InboundUpdateKind {
  const kind = String(update.update["sessionUpdate"] ?? "")
  switch (kind) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "tool_call":
    case "tool_call_update":
      return kind
    default:
      return "other"
  }
}

function splitHoldBack(combined: string): { emit: string; hold: string } {
  const limit = Math.min(combined.length, MAX_HOLD_BACK)
  for (let n = limit; n >= 1; n -= 1) {
    const tail = combined.slice(-n)
    if (MARKER_PREFIX_TAIL.test(tail)) {
      return { emit: combined.slice(0, combined.length - n), hold: tail }
    }
  }
  return { emit: combined, hold: "" }
}

export function createChunkRestorer(restoreText: (s: string) => string): {
  push: (text: string) => string
  flush: () => string
} {
  let buffer = ""
  function push(text: string): string {
    const { emit, hold } = splitHoldBack(buffer + text)
    buffer = hold
    return restoreText(emit)
  }
  function flush(): string {
    const rest = buffer
    buffer = ""
    return restoreText(rest)
  }
  return { push, flush }
}

function applyString(
  transform: (value: string) => string,
  value: string,
): { restored: string; changed: boolean } {
  const restored = transform(value)
  return { restored, changed: restored !== value }
}

/** Bounds recursion when restoring nested rawInput structures. */
const RESTORE_DEPTH_LIMIT = 4

function restoreNestedValue(
  transform: (value: string) => string,
  value: unknown,
  depth: number,
): { value: unknown; changed: boolean } {
  if (depth > RESTORE_DEPTH_LIMIT) return { value, changed: false }
  if (typeof value === "string") {
    const { restored, changed } = applyString(transform, value)
    return { value: restored, changed }
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const result = restoreNestedValue(transform, item, depth + 1)
      changed = changed || result.changed
      return result.value
    })
    return changed ? { value: out, changed: true } : { value, changed: false }
  }
  if (value !== null && typeof value === "object") {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const result = restoreNestedValue(transform, item, depth + 1)
      out[key] = result.value
      changed = changed || result.changed
    }
    return changed ? { value: out, changed: true } : { value, changed: false }
  }
  return { value, changed: false }
}

function restoreChunkText(
  transform: (value: string) => string,
  update: AcpUpdate,
  key: string,
): AcpUpdate {
  const u = update.update
  const content = u[key]
  if (content === null || typeof content !== "object") return update
  const block = content as { text?: unknown }
  if (typeof block.text !== "string") return update
  const { restored, changed } = applyString(transform, block.text)
  if (!changed) return update
  return {
    sessionId: update.sessionId,
    update: { ...u, [key]: { ...block, text: restored } },
  }
}

function restoreToolCallDisplay(
  transform: (value: string) => string,
  update: AcpUpdate,
): AcpUpdate {
  const u = update.update
  let rewritten: Record<string, unknown> | undefined

  const set = (key: string, value: unknown): void => {
    if (!rewritten) {
      rewritten = { ...u }
    }
    rewritten[key] = value
  }

  const title = u["title"]
  if (typeof title === "string") {
    const { restored, changed } = applyString(transform, title)
    if (changed) set("title", restored)
  }

  const content = u["content"]
  if (Array.isArray(content)) {
    const blocks = content.map((block) => {
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        const { restored, changed } = applyString(transform, (block as { text: string }).text)
        return changed ? { ...block, text: restored } : block
      }
      return block
    })
    let changed = false
    for (let i = 0; i < blocks.length; i += 1) {
      if (blocks[i] !== content[i]) {
        changed = true
        break
      }
    }
    if (changed) set("content", blocks)
  }

  for (const key of ["output", "rawOutput"]) {
    const value = u[key]
    if (typeof value === "string") {
      const { restored, changed } = applyString(transform, value)
      if (changed) set(key, restored)
    }
  }

  // Tool input the model echoed back (e.g. masked file paths in write/edit
  // args) is restored like every other display surface: OpenCode-side data is
  // canonical, only what flows out to agy is masked. Without this, consumers
  // of rawInput (tool parts, the edit-attribution journals) see masked paths
  // that never match real filesystem paths.
  const rawInput = u["rawInput"]
  if (rawInput !== null && typeof rawInput === "object") {
    const { value, changed } = restoreNestedValue(transform, rawInput, 0)
    if (changed) set("rawInput", value)
  }

  if (!rewritten) return update
  return { sessionId: update.sessionId, update: rewritten }
}

export function transformInboundUpdateWith(
  update: AcpUpdate,
  transformText: (value: string) => string,
): AcpUpdate {
  try {
    const kind = classifyInboundUpdate(update)
    switch (kind) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return restoreChunkText(transformText, update, "content")
      case "tool_call":
      case "tool_call_update":
        return restoreToolCallDisplay(transformText, update)
      default:
        return update
    }
  } catch {
    // Fail closed: return the original (masked) update, never fabricate restored text.
    return update
  }
}

export function transformInboundUpdate(engine: DeidEngine, update: AcpUpdate): AcpUpdate {
  return transformInboundUpdateWith(update, (value) => engine.restore(value, true))
}
