// Purpose: Adapts OpenCode system parts into flat ACP system parts; applies the prompt policy in place preserving surviving part object identity.
// Data & Logic Flow: Handles OpenCode v2 metadata.experimental.instructions arrays, legacy single-object experimental.instructions, and drops the built-in OpenCode harness prompt while keeping custom prompts intact; applies policy.systemParts once and rebuilds joined text/metadata for partially filtered arrays.
// Key Components: toAcpSystemParts, applyPromptPolicy, isOpenCodeHarnessPrompt, SystemPart, AcpSystemPart.

import type { SystemPart } from "@opencode/ai"
import type { AcpSystemPart, PromptPolicy } from "../ports"

const OPENCODE_HARNESS_PREFIX = "You are an AI agent running in OpenCode, a coding agent harness."

interface InstructionEntry {
  key?: string
  text?: string
  [extra: string]: unknown
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function getMetadataInstructionArray(part: SystemPart): InstructionEntry[] | undefined {
  const meta = asRecord((part as { metadata?: unknown }).metadata)
  const exp = asRecord(meta?.experimental)
  const raw = exp?.instructions
  if (!Array.isArray(raw)) return undefined
  const entries: InstructionEntry[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec || typeof rec.key !== "string" || typeof rec.text !== "string") {
      return undefined
    }
    entries.push(rec as InstructionEntry)
  }
  return entries
}

function instructionMeta(part: SystemPart): { key?: string; text?: string } {
  const legacyExp = asRecord((part as { experimental?: unknown }).experimental)
  const legacyInst = asRecord(legacyExp?.instructions)
  if (legacyInst) {
    return {
      ...(typeof legacyInst.key === "string" ? { key: legacyInst.key } : {}),
      ...(typeof legacyInst.text === "string" ? { text: legacyInst.text } : {}),
    }
  }
  const meta = asRecord((part as { metadata?: unknown }).metadata)
  const metaExp = asRecord(meta?.experimental)
  const metaInst = asRecord(metaExp?.instructions)
  if (metaInst) {
    return {
      ...(typeof metaInst.key === "string" ? { key: metaInst.key } : {}),
      ...(typeof metaInst.text === "string" ? { text: metaInst.text } : {}),
    }
  }
  return {}
}

function isOpenCodeHarnessPrompt(part: SystemPart): boolean {
  if (getMetadataInstructionArray(part) !== undefined) return false
  if (instructionMeta(part).key !== undefined) return false
  return typeof part.text === "string" && part.text.startsWith(OPENCODE_HARNESS_PREFIX)
}

interface ExpandedItem {
  originIndex: number
  entryIndex?: number
  acp: AcpSystemPart
}

function expandSystemParts(system: SystemPart[], dropHarness: boolean): ExpandedItem[] {
  const expanded: ExpandedItem[] = []
  for (let i = 0; i < system.length; i++) {
    const part = system[i]!
    if (dropHarness && isOpenCodeHarnessPrompt(part)) continue
    const entries = getMetadataInstructionArray(part)
    if (entries !== undefined) {
      for (let j = 0; j < entries.length; j++) {
        const entry = entries[j]!
        expanded.push({
          originIndex: i,
          entryIndex: j,
          acp: { text: entry.text ?? "", key: entry.key },
        })
      }
      continue
    }
    const meta = instructionMeta(part)
    expanded.push({
      originIndex: i,
      acp: {
        text: part.text ?? meta.text ?? "",
        ...(meta.key !== undefined ? { key: meta.key } : {}),
      },
    })
  }
  return expanded
}

/**
 * Map OpenCode system parts to flat ACP system parts. Expands OpenCode v2
 * `metadata.experimental.instructions` arrays into keyed entries, and falls
 * back to legacy single-object `experimental.instructions` or plain text.
 */
export function toAcpSystemParts(system: SystemPart[]): AcpSystemPart[] {
  return expandSystemParts(system, false).map((item) => item.acp)
}

/**
 * Apply the prompt policy to OpenCode's mutable system parts in place. Drops
 * OpenCode's built-in harness prompt (preserving custom agent prompts), filters
 * `metadata.experimental.instructions` array entries individually so kept
 * entries survive with rebuilt joined text, keeps untouched part objects by
 * reference, and appends any newly added parts (the agy overlay) once.
 */
export function applyPromptPolicy(system: SystemPart[], policy: PromptPolicy): void {
  const originals = system.slice()
  const expanded = expandSystemParts(originals, true)
  const trimmed = policy.systemParts(expanded.map((item) => item.acp))

  const originByAcp = new Map<AcpSystemPart, ExpandedItem>()
  for (const item of expanded) {
    originByAcp.set(item.acp, item)
  }

  const keptArrayEntries = new Map<number, number[]>()
  const output: Array<{ kind: "single"; originIndex: number } | { kind: "array"; originIndex: number } | { kind: "added"; text: string }> = []
  const emittedArrays = new Set<number>()

  for (const item of trimmed) {
    const origin = originByAcp.get(item)
    if (origin === undefined) {
      output.push({ kind: "added", text: item.text })
      continue
    }
    if (origin.entryIndex === undefined) {
      output.push({ kind: "single", originIndex: origin.originIndex })
      continue
    }
    let list = keptArrayEntries.get(origin.originIndex)
    if (list === undefined) {
      list = []
      keptArrayEntries.set(origin.originIndex, list)
    }
    list.push(origin.entryIndex)
    if (!emittedArrays.has(origin.originIndex)) {
      emittedArrays.add(origin.originIndex)
      output.push({ kind: "array", originIndex: origin.originIndex })
    }
  }

  system.length = 0
  for (const slot of output) {
    if (slot.kind === "added") {
      system.push({ type: "text", text: slot.text })
      continue
    }
    const orig = originals[slot.originIndex]!
    if (slot.kind === "single") {
      system.push(orig)
      continue
    }
    const allEntries = getMetadataInstructionArray(orig)!
    const keptIndices = keptArrayEntries.get(slot.originIndex) ?? []
    if (keptIndices.length === 0) continue
    if (keptIndices.length === allEntries.length) {
      system.push(orig)
      continue
    }
    const surviving = keptIndices.map((idx) => allEntries[idx]!)
    const joined = surviving
      .map((entry) => entry.text ?? "")
      .filter((text) => text.length > 0)
      .join("\n\n")
    const origMeta = asRecord((orig as { metadata?: unknown }).metadata) ?? {}
    const origExp = asRecord(origMeta.experimental) ?? {}
    system.push({
      ...orig,
      text: joined,
      metadata: {
        ...origMeta,
        experimental: {
          ...origExp,
          instructions: surviving,
        },
      },
    } as SystemPart)
  }
}
