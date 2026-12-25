// Purpose: Bounded handoff primitives and the AcpSessionMap planning delta/fork/replayFresh turns and committing session state.
// Data & Logic Flow: boundedPrefixBlocks trims blocks newest-to-oldest within the budget; planTurn computes the fingerprint LCP and returns a plan.
// Key Components: BOUNDED_HANDOFF_BUDGET_BYTES, CHECKPOINT_CARVE_OUT_CHARS, blockBytes, utf8TrimToBytes, boundedPrefixBlocks, TurnPlan, AcpSessionMap.

import type { AcpContentBlock } from "./types"

/**
 * Bounded handoff (spec 7.1.1, adopted C2).
 *
 * A replay or fresh-establishment prompt is bounded to a 32,000-byte budget
 * with newest-message preservation and UTF-8-safe trimming. A 16,000-character
 * carve-out within the budget is reserved for compaction checkpoints (the
 * checkpoint format arrives later; only the constant is reserved here), so
 * downstream truncation cannot cut the current user request.
 */

/** Total byte budget for a replay/fresh-establishment prefix prompt. */
export const BOUNDED_HANDOFF_BUDGET_BYTES = 32_000

/** Characters of the handoff budget reserved for compaction checkpoints. */
export const CHECKPOINT_CARVE_OUT_CHARS = 16_000

/** UTF-8 byte size of one content block. */
export function blockBytes(block: AcpContentBlock): number {
  const text = block.type === "text" ? block.text : block.data
  return new TextEncoder().encode(text).length
}
/**
 * Returns the longest prefix of `text` whose UTF-8 encoding fits within
 * `maxBytes`, never splitting a multi-byte sequence (and therefore never
 * splitting a surrogate pair, which encodes as one 4-byte UTF-8 sequence).
 */
export function utf8TrimToBytes(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= maxBytes) return text
  let lastValidEnd = 0
  let i = 0
  const n = bytes.length
  while (i < n) {
    const leading = bytes[i]
    if (leading === undefined) break
    let seqLen: number
    if (leading < 0x80) seqLen = 1
    else if ((leading & 0xE0) === 0xC0) seqLen = 2
    else if ((leading & 0xF0) === 0xE0) seqLen = 3
    else if ((leading & 0xF8) === 0xF0) seqLen = 4
    else seqLen = 1
    if (i + seqLen > maxBytes) break
    lastValidEnd = i + seqLen
    i += seqLen
  }
  return new TextDecoder().decode(bytes.slice(0, lastValidEnd))
}

/**
 * Trims a transcript prefix to the bounded handoff budget, preserving the
 * newest messages and dropping the oldest overflow. Blocks are walked
 * newest-to-oldest; each block that fits is kept whole, the first block that
 * does not fit is trimmed UTF-8-safely to the remaining bytes (or dropped when
 * no bytes remain), and every older block is dropped.
 */
export function boundedPrefixBlocks(
  blocks: AcpContentBlock[],
  budgetBytes: number = BOUNDED_HANDOFF_BUDGET_BYTES,
  checkpointCarveOutChars: number = CHECKPOINT_CARVE_OUT_CHARS,
): AcpContentBlock[] {
  const availableBytes = Math.max(0, budgetBytes - checkpointCarveOutChars)
  const kept: AcpContentBlock[] = []
  let remaining = availableBytes
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (block === undefined) continue
    const size = blockBytes(block)
    if (size <= remaining) {
      kept.unshift(block)
      remaining -= size
    } else if (remaining > 0) {
      if (block.type === "text") {
        const trimmed = utf8TrimToBytes(block.text, remaining)
        if (trimmed.length > 0) {
          kept.unshift({ type: "text", text: trimmed })
        }
      } else {
        const trimmed = utf8TrimToBytes(block.data, remaining)
        if (trimmed.length > 0) {
          kept.unshift({ type: "image", data: trimmed, mimeType: block.mimeType })
        }
      }
      remaining = 0
    }
    // No room left (and nothing to trim): this and every older block is dropped.
  }
  return kept
}

export interface GeminiPart {
  text?: string
  inlineData?: { mimeType: string; data: string }
  thought?: boolean
  thoughtSignature?: string
}

export interface GeminiContent {
  role: "user" | "model"
  parts: GeminiPart[]
}

export function contentFingerprint(c: GeminiContent): string {
  const textParts = c.parts
    .filter((part): part is { text: string } => typeof part.text === "string")
    .map((part) => part.text)
  const images = c.parts
    .filter((part): part is { inlineData: { mimeType: string; data: string } } => !!part.inlineData)
    .map((part) => ({ mimeType: part.inlineData.mimeType, data: part.inlineData.data }))
  return JSON.stringify({ role: c.role, textParts, images })
}

export function geminiPartsToAcpBlocks(parts: GeminiPart[]): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  for (const part of parts) {
    if (typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text })
    } else if (part.inlineData) {
      blocks.push({ type: "image", data: part.inlineData.data, mimeType: part.inlineData.mimeType })
    }
    // parts with neither text nor inlineData are skipped (spec 6.1)
  }
  return blocks
}

export interface MappedSession {
  agySessionId: string
  fingerprints: string[]
  modelId: string
}

export type TurnPlan =
  | { kind: "delta"; promptBlocks: AcpContentBlock[]; sentCount: number }
  | { kind: "forkAndContinue"; forkFrom: string; promptBlocks: AcpContentBlock[] }
  | { kind: "replayFresh"; promptBlocks: AcpContentBlock[]; prefixBlocks: AcpContentBlock[] }

export class AcpSessionMap {
  private readonly sessions = new Map<string, MappedSession>()

  planTurn(key: string, contents: GeminiContent[]): TurnPlan {
    const mapped = this.sessions.get(key)
    const fingerprints = contents.map(contentFingerprint)

    // first turn (no mapping) -> delta with all contents
    if (!mapped) {
      return { kind: "delta", promptBlocks: geminiPartsToAcpBlocks(partsOf(contents)), sentCount: 0 }
    }

    const stored = mapped.fingerprints
    let lcp = 0
    while (lcp < fingerprints.length && lcp < stored.length && fingerprints[lcp] === stored[lcp]) {
      lcp++
    }

    // contents.length <= LCP (regenerate / truncate / branch from an early point) -> replayFresh.
    // Never fork here: forking would inherit the answer being regenerated.
    // The replayed prefix is bounded to the handoff budget so downstream
    // truncation cannot cut the current user request (spec 7.1.1).
    if (contents.length <= lcp) {
      const last = contents[contents.length - 1]
      return {
        kind: "replayFresh",
        prefixBlocks: boundedPrefixBlocks(geminiPartsToAcpBlocks(partsOf(contents.slice(0, -1)))),
        promptBlocks: last ? geminiPartsToAcpBlocks(last.parts) : [],
      }
    }

    // LCP === stored && contents longer -> delta with prompt = new tail
    if (lcp === stored.length) {
      return {
        kind: "delta",
        promptBlocks: geminiPartsToAcpBlocks(partsOf(contents.slice(stored.length))),
        sentCount: stored.length,
      }
    }

    // LCP < stored && contents longer than LCP -> forkAndContinue at the LCP point
    return {
      kind: "forkAndContinue",
      forkFrom: mapped.agySessionId,
      promptBlocks: geminiPartsToAcpBlocks(partsOf(contents.slice(lcp))),
    }
  }

  commitDelta(key: string, mapped: MappedSession, newTail: GeminiContent[]): void {
    // Advance stored fingerprints by the newly-sent tail so the next delta
    // re-sends only truly-new messages (spec 5.4). Without this, already-sent
    // messages would be re-appended into the live agy session on every turn.
    this.sessions.set(key, {
      ...mapped,
      fingerprints: [...mapped.fingerprints, ...newTail.map(contentFingerprint)],
    })
  }

  commitFresh(key: string, agySessionId: string, modelId: string, contents: GeminiContent[]): void {
    this.sessions.set(key, { agySessionId, fingerprints: contents.map(contentFingerprint), modelId })
  }

  invalidateAll(): void {
    this.sessions.clear()
  }

  /**
   * Restore a persisted record into the map so the next `planTurn` uses the
   * stored fingerprints and agy session id instead of starting from scratch.
   * Used after a persisted record is loaded from the session store.
   */
  restore(key: string, agySessionId: string, modelId: string, fingerprints: string[]): void {
    this.sessions.set(key, { agySessionId, fingerprints: [...fingerprints], modelId })
  }

  get(key: string): MappedSession | undefined {
    return this.sessions.get(key)
  }

  delete(key: string): void {
    this.sessions.delete(key)
  }
}

function partsOf(contents: GeminiContent[]): GeminiPart[] {
  return contents.flatMap((content) => content.parts)
}
