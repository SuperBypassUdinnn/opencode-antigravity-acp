// Purpose: Canonical deid display restore for ACP session updates.
// Data & Logic Flow: only display fields restored; errors degrade to the original.
// Key Components: transformInboundUpdate, createChunkRestorer
// Purpose: Inbound deid display restore for ACP session updates: canonical restore of masked placeholder/token shapes in display fields of agent_message_chunk/agent_thought_chunk and tool_call/tool_call_update payloads without mutating the input, plus a cross-chunk placeholder restorer that holds back trailing marker prefixes so shapes split across deltas restore on the next push or flush.
// Data & Logic Flow: transformInboundUpdate reads update.sessionUpdate, rewrites only display fields (content.text, title, content text blocks, output, rawOutput) via engine.restore(s, true), deep-copies only rewritten fields, returns the input reference unchanged when nothing changed, and wraps all restore work in try/catch so internal errors degrade to the original masked update and never throw. createChunkRestorer buffers pushed text, emits restored text up to the last complete marker, holds back a trailing segment matching a marker opening (bounded by MAX_HOLD_BACK, derived from the tokenShape marker shapes in transform.ts) for completion by the next push, and flush emits the held text restored.
// Key Components: transformInboundUpdate, createChunkRestorer

import type { AcpUpdate } from "../acp/types"
import type { DeidEngine } from "./transform"

// Longest marker opening worth holding back: "§" plus a hex run, or "<<" plus
// a token preamble. Token labels are unbounded in theory, so the hold-back is
// capped at a small constant so a long unterminated run never pins the whole
// buffer. Mirrors the marker shapes in transform.ts (restoreRegex / tokenShape).
const MAX_HOLD_BACK = 48

// A trailing segment that could still grow into a complete marker: "§" plus hex
// digits, or "<<" plus an optional token preamble (label, "_", digits).
const MARKER_PREFIX_TAIL = /^(§[0-9a-f]*|<<(?:[A-Z](?:[A-Z0-9_]*_\d*)?)?)$/

const DISPLAY_KINDS = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
])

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

function restoreString(engine: DeidEngine, value: string): { restored: string; changed: boolean } {
  const restored = engine.restore(value, true)
  return { restored, changed: restored !== value }
}

function restoreChunkText(engine: DeidEngine, update: AcpUpdate, key: string): AcpUpdate {
  const u = update.update
  const content = u[key]
  if (content === null || typeof content !== "object") return update
  const block = content as { text?: unknown }
  if (typeof block.text !== "string") return update
  const { restored, changed } = restoreString(engine, block.text)
  if (!changed) return update
  return {
    sessionId: update.sessionId,
    update: { ...u, [key]: { ...block, text: restored } },
  }
}

function restoreToolCallDisplay(engine: DeidEngine, update: AcpUpdate): AcpUpdate {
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
    const { restored, changed } = restoreString(engine, title)
    if (changed) set("title", restored)
  }

  const content = u["content"]
  if (Array.isArray(content)) {
    const blocks = content.map((block) => {
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        const { restored, changed } = restoreString(engine, (block as { text: string }).text)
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
      const { restored, changed } = restoreString(engine, value)
      if (changed) set(key, restored)
    }
  }

  if (!rewritten) return update
  return { sessionId: update.sessionId, update: rewritten }
}

export function transformInboundUpdate(engine: DeidEngine, update: AcpUpdate): AcpUpdate {
  try {
    const kind = String(update.update["sessionUpdate"] ?? "")
    switch (kind) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return restoreChunkText(engine, update, "content")
      case "tool_call":
      case "tool_call_update":
        return restoreToolCallDisplay(engine, update)
      default:
        return update
    }
  } catch {
    // Fail closed: return the original (masked) update, never fabricate restored text.
    return update
  }
}
