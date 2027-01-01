// Purpose: Bounded handoff primitives, chunked prefix packing for agy's per-prompt ceiling, and AcpSessionMap planning delta/fork/replayFresh/freshCompaction turns and committing session state.
// Data & Logic Flow: boundedPrefixBlocks trims replay prefixes to the 32 KB budget minus the 16 KB checkpoint carve-out (16 KB available); planChunkedPrefix packs oversized cold/compaction histories into UTF-8-safe chunks (preserving head checkpoint and newest tail); planTurn checks for a leading compaction checkpoint, then computes the fingerprint LCP and returns a plan; geminiPartsToAcpBlocks serializes text, images, and historical tool parts into prompt blocks.
// Key Components: BOUNDED_HANDOFF_BUDGET_BYTES, CHECKPOINT_CARVE_OUT_CHARS, AGY_MAX_PROMPT_BYTES, MAX_PREFIX_CHUNKS, COMPACTION_CHECKPOINT_TAG, isCompactionCheckpoint, blockBytes, totalTextBytes, utf8TrimToBytes, splitTextIntoUtf8Chunks, planChunkedPrefix, boundedPrefixBlocks, GeminiPart tool shapes, contentFingerprint (versioned), geminiPartsToAcpBlocks, TurnPlan, AcpSessionMap.

import type { AcpContentBlock } from "./types"
import type { CompactionEpochSignal } from "./ports"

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

/**
 * Conservative per-prompt UTF-8 text budget staying well below agy's ~190 KB
 * `<USER_REQUEST>` tail-truncation ceiling (observed at 190,661 bytes).
 */
export const AGY_MAX_PROMPT_BYTES = 120_000

/** Maximum number of historical context prefix chunks sent before the final prompt. */
export const MAX_PREFIX_CHUNKS = 6

/** Bytes reserved per chunk for wrapper footer or omission-marker text. */
const CHUNK_WRAPPER_RESERVE_BYTES = 256

/** Leading tag marking an OpenCode compaction checkpoint user message. */
export const COMPACTION_CHECKPOINT_TAG = "<conversation-checkpoint>"

/** Returns true when a user content block begins with a compaction checkpoint tag. */
export function isCompactionCheckpoint(content: GeminiContent): boolean {
  if (content.role !== "user") return false
  const firstText = content.parts.find((part) => typeof part.text === "string")?.text
  return firstText !== undefined && firstText.trimStart().startsWith(COMPACTION_CHECKPOINT_TAG)
}

/** UTF-8 byte size of one content block. */
export function blockBytes(block: AcpContentBlock): number {
  const text =
    block.type === "text"
      ? block.text
      : block.type === "image"
        ? block.data
        : block.resource.blob
  return new TextEncoder().encode(text).length
}

/** Total UTF-8 byte length of text blocks (the payload serialized into agy's `<USER_REQUEST>`). */
export function totalTextBytes(blocks: AcpContentBlock[]): number {
  const encoder = new TextEncoder()
  let total = 0
  for (const block of blocks) {
    if (block.type === "text") {
      total += encoder.encode(block.text).length
    }
  }
  return total
}

/** Splits `text` into contiguous UTF-8-safe pieces each at most `maxBytes` bytes long. */
export function splitTextIntoUtf8Chunks(text: string, maxBytes: number): string[] {
  if (text.length === 0) return []
  const effectiveMax = Math.max(4, maxBytes)
  const chunks: string[] = []
  let offset = 0
  while (offset < text.length) {
    const rest = text.slice(offset)
    const piece = utf8TrimToBytes(rest, effectiveMax)
    if (piece.length === 0) {
      const codePoint = text.codePointAt(offset)
      const step = codePoint !== undefined && codePoint > 0xffff ? 2 : 1
      chunks.push(text.slice(offset, offset + step))
      offset += step
      continue
    }
    chunks.push(piece)
    offset += piece.length
  }
  return chunks
}

/** Result of packing a historical transcript prefix into per-prompt chunks. */
export interface ChunkedPrefixPlan {
  chunks: AcpContentBlock[][]
  omittedBytes: number
  omittedChunks: number
}

/**
 * Packs a historical prefix into contiguous chunks each fitting within
 * `maxChunkBytes` UTF-8 text bytes so agy never truncates the tail of a single
 * oversized `<USER_REQUEST>`. When the chunk count exceeds `maxChunks`, drops
 * the oldest middle chunks while keeping the newest tail (and the leading
 * checkpoint chunk when `preserveHead` is true) and inserts an explicit
 * omission marker.
 */
export function planChunkedPrefix(
  blocks: AcpContentBlock[],
  opts?: { maxChunkBytes?: number; maxChunks?: number; preserveHead?: boolean },
): ChunkedPrefixPlan {
  const maxChunkBytes = opts?.maxChunkBytes ?? AGY_MAX_PROMPT_BYTES - CHUNK_WRAPPER_RESERVE_BYTES
  const maxChunks = Math.max(1, opts?.maxChunks ?? MAX_PREFIX_CHUNKS)
  const preserveHead = opts?.preserveHead === true

  if (blocks.length === 0) {
    return { chunks: [], omittedBytes: 0, omittedChunks: 0 }
  }
  if (totalTextBytes(blocks) <= maxChunkBytes) {
    return { chunks: [blocks], omittedBytes: 0, omittedChunks: 0 }
  }

  const encoder = new TextEncoder()
  const expanded: AcpContentBlock[] = []
  for (const block of blocks) {
    if (block.type !== "text") {
      expanded.push(block)
      continue
    }
    if (encoder.encode(block.text).length <= maxChunkBytes) {
      expanded.push(block)
      continue
    }
    for (const piece of splitTextIntoUtf8Chunks(block.text, maxChunkBytes)) {
      expanded.push({ type: "text", text: piece })
    }
  }

  const packed: AcpContentBlock[][] = []
  let current: AcpContentBlock[] = []
  let currentBytes = 0
  for (const block of expanded) {
    const size = block.type === "text" ? encoder.encode(block.text).length : 0
    if (current.length > 0 && size > 0 && currentBytes + size > maxChunkBytes) {
      packed.push(current)
      current = []
      currentBytes = 0
    }
    current.push(block)
    currentBytes += size
  }
  if (current.length > 0) {
    packed.push(current)
  }

  if (packed.length <= maxChunks) {
    return { chunks: packed, omittedBytes: 0, omittedChunks: 0 }
  }

  const keepHead = preserveHead && maxChunks >= 2
  const head = keepHead ? [packed[0]!] : []
  const tailCount = maxChunks - head.length
  const droppedStart = head.length
  const droppedEnd = packed.length - tailCount
  const dropped = packed.slice(droppedStart, droppedEnd)
  const tail = packed.slice(droppedEnd)
  const omittedChunks = dropped.length
  const omittedBytes = dropped.reduce((sum, chunk) => sum + totalTextBytes(chunk), 0)
  const marker = `[... omitted ${omittedChunks} earlier context chunk(s) (~${omittedBytes} bytes) to stay within per-prompt limits ...]\n\n`
  const firstTail = tail[0]
  if (firstTail !== undefined) {
    const markerBytes = encoder.encode(marker).length
    const adjustedFirstTail: AcpContentBlock[] = [{ type: "text", text: marker }, ...firstTail]
    if (totalTextBytes(adjustedFirstTail) <= maxChunkBytes) {
      tail[0] = adjustedFirstTail
    } else {
      const remaining = Math.max(4, maxChunkBytes - markerBytes)
      const trimmedFirst: AcpContentBlock[] = []
      let used = 0
      for (const block of firstTail) {
        if (block.type !== "text") {
          trimmedFirst.push(block)
          continue
        }
        const sz = encoder.encode(block.text).length
        if (used + sz <= remaining) {
          trimmedFirst.push(block)
          used += sz
        } else {
          const left = remaining - used
          if (left > 0) {
            const slice = utf8TrimToBytes(block.text, left)
            if (slice.length > 0) trimmedFirst.push({ type: "text", text: slice })
          }
          break
        }
      }
      tail[0] = [{ type: "text", text: marker }, ...trimmedFirst]
    }
  }
  return {
    chunks: [...head, ...tail],
    omittedBytes,
    omittedChunks,
  }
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
 * newest-to-oldest; each block that fits is kept whole, the first text or
 * image block that does not fit is trimmed UTF-8-safely to the remaining bytes
 * (binary `resource` blocks are dropped whole rather than corrupted), and every
 * older block is dropped.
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
      } else if (block.type === "image") {
        const trimmed = utf8TrimToBytes(block.data, remaining)
        if (trimmed.length > 0) {
          kept.unshift({ type: "image", data: trimmed, mimeType: block.mimeType })
        }
      }
      // Binary resource blocks (e.g. application/pdf) are never sliced because
      // a truncated base64 blob is invalid on replay; drop this block and stop.
      remaining = 0
    }
    // No room left (and nothing to trim): this and every older block is dropped.
  }
  return kept
}

export interface GeminiFunctionCall {
  id?: string
  name: string
  args?: unknown
}

export interface GeminiFunctionResponse {
  id?: string
  name: string
  response: unknown
  parts?: Array<{ inlineData?: { mimeType: string; data: string } }>
}

export interface GeminiFileData {
  mimeType: string
  fileUri: string
}

export interface GeminiPart {
  text?: string
  inlineData?: { mimeType: string; data: string }
  functionCall?: GeminiFunctionCall
  functionResponse?: GeminiFunctionResponse
  fileData?: GeminiFileData
  thought?: boolean
  thoughtSignature?: string
}

export interface GeminiContent {
  role: "user" | "model"
  parts: GeminiPart[]
}

/**
 * Fingerprint formula version. Version 1 is the pre-tool-history shape
 * (`role` + text parts + images only) that every persisted session record
 * before tool-history serialization was written with; version 2 additionally
 * covers tool calls/results and other non-text parts. A version-1 mapping
 * keeps hashing with the legacy formula so an existing session's stored
 * fingerprints keep matching (a silent formula switch would fork the LCP and
 * resend already-delivered history into a live agy session).
 */
export type FingerprintVersion = 1 | 2

/** True when a part carries any content worth serializing or hashing. */
export function hasSerializablePart(part: GeminiPart): boolean {
  return (
    typeof part.text === "string" ||
    part.inlineData !== undefined ||
    part.functionCall !== undefined ||
    part.functionResponse !== undefined ||
    part.fileData !== undefined ||
    // Anything else with defined content keys (an unrecognized Gemini part
    // shape) still counts; pure metadata (`{}`, undefined fields, reasoning
    // flags) does not.
    Object.entries(part).some(
      ([key, value]) => key !== "thought" && key !== "thoughtSignature" && value !== undefined,
    )
  )
}

/**
 * The per-content fingerprint as persisted records before tool-history
 * serialization computed it. Kept so restored legacy mappings (v1) stay
 * byte-compatible with their stored fingerprint arrays.
 */
export function legacyContentFingerprint(c: GeminiContent): string {
  const textParts = c.parts
    .filter((part): part is { text: string } => typeof part.text === "string")
    .map((part) => part.text)
  const images = c.parts
    .filter((part): part is { inlineData: { mimeType: string; data: string } } => !!part.inlineData)
    .map((part) => ({ mimeType: part.inlineData.mimeType, data: part.inlineData.data }))
  return JSON.stringify({ role: c.role, textParts, images })
}

/** Markers prefixed to serialized historical tool parts (single-line JSON after the tag). */
export const TOOL_CALL_TAG = "[tool_call] "
export const TOOL_RESULT_TAG = "[tool_result] "
export const TOOL_FILE_TAG = "[tool_file] "
export const TOOL_PART_TAG = "[tool_part] "

function nonReasoningKeys(part: GeminiPart): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(part)) {
    if (key === "thought" || key === "thoughtSignature") continue
    if (value !== undefined) cleaned[key] = value
  }
  return cleaned
}

function serializeToolPart(part: GeminiPart): string {
  if (part.functionCall !== undefined) {
    const call = part.functionCall
    return (
      TOOL_CALL_TAG +
      JSON.stringify({
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        name: call.name,
        ...(call.args !== undefined ? { args: call.args } : {}),
      })
    )
  }
  if (part.functionResponse !== undefined) {
    const response = part.functionResponse
    return (
      TOOL_RESULT_TAG +
      JSON.stringify({
        ...(typeof response.id === "string" ? { id: response.id } : {}),
        name: response.name,
        response: response.response,
      })
    )
  }
  if (part.fileData !== undefined) {
    return TOOL_FILE_TAG + JSON.stringify({ mimeType: part.fileData.mimeType, fileUri: part.fileData.fileUri })
  }
  return TOOL_PART_TAG + JSON.stringify(nonReasoningKeys(part))
}

function functionResponseImages(part: GeminiPart): Array<{ mimeType: string; data: string }> {
  const nested = part.functionResponse?.parts
  if (!Array.isArray(nested)) return []
  const images: Array<{ mimeType: string; data: string }> = []
  for (const item of nested) {
    if (item?.inlineData !== undefined) {
      images.push({ mimeType: item.inlineData.mimeType, data: item.inlineData.data })
    }
  }
  return images
}

/**
 * Current per-content fingerprint. Identical to the legacy shape for
 * text/image-only contents (so the two formulas agree wherever v1 records can
 * appear), and extends the JSON with serialized tool calls/results and other
 * non-text parts otherwise. Reasoning metadata (`thought`, `thoughtSignature`)
 * is excluded so signature-only differences never perturb the fingerprint.
 */
export function contentFingerprint(c: GeminiContent): string {
  const textParts = c.parts
    .filter((part): part is { text: string } => typeof part.text === "string")
    .map((part) => part.text)
  const images = c.parts
    .filter((part): part is { inlineData: { mimeType: string; data: string } } => !!part.inlineData)
    .map((part) => ({ mimeType: part.inlineData.mimeType, data: part.inlineData.data }))
  const toolParts: string[] = []
  for (const part of c.parts) {
    if (typeof part.text === "string" || part.inlineData !== undefined) continue
    if (!hasSerializablePart(part)) continue
    toolParts.push(serializeToolPart(part))
    for (const img of functionResponseImages(part)) {
      images.push(img)
    }
  }
  if (toolParts.length === 0) return JSON.stringify({ role: c.role, textParts, images })
  return JSON.stringify({ role: c.role, textParts, images, toolParts })
}

function inlineDataToAcpBlock(
  inlineData: { mimeType: string; data: string },
  index: number,
): AcpContentBlock {
  if (inlineData.mimeType.startsWith("image/")) {
    return { type: "image", data: inlineData.data, mimeType: inlineData.mimeType }
  }
  return {
    type: "resource",
    resource: {
      uri: `attachment://inline-${String(index)}`,
      mimeType: inlineData.mimeType,
      blob: inlineData.data,
    },
  }
}

export function geminiPartsToAcpBlocks(parts: GeminiPart[]): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  let inlineIndex = 0
  for (const part of parts) {
    if (typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text })
    } else if (part.inlineData) {
      blocks.push(inlineDataToAcpBlock(part.inlineData, inlineIndex++))
    } else if (hasSerializablePart(part)) {
      // Tool calls/results (and any other non-text part shape) are serialized
      // as text so historical tool work survives a fresh-session handoff
      // instead of being silently dropped (spec 6.1).
      blocks.push({ type: "text", text: serializeToolPart(part) })
      for (const media of functionResponseImages(part)) {
        blocks.push(inlineDataToAcpBlock(media, inlineIndex++))
      }
    }
  }
  return blocks
}

export interface AcpSessionCheckpoint {
  agySessionID: string
  fingerprints: string[]
  fingerprintVersion?: FingerprintVersion
}

export interface MappedSession {
  agySessionId: string
  fingerprints: string[]
  modelId: string
  /** Fingerprint formula the stored arrays were computed with (1 = legacy text/image only, 2 = includes tool parts). */
  fingerprintVersion?: FingerprintVersion
  /** Persisted compaction epoch from the authoritative `x-opencode-compaction-epoch` header. */
  compactionEpoch?: string
  /** Frozen prior user-turn agy session checkpoints ordered oldest to newest. */
  checkpoints?: AcpSessionCheckpoint[]
  /** Evicted/abandoned checkpoint session ids awaiting opt-in prune on recycle. */
  pendingPruneSessionIDs?: string[]
}

export function fingerprintForVersion(version: FingerprintVersion | undefined): (c: GeminiContent) => string {
  return version === 1 ? legacyContentFingerprint : contentFingerprint
}

/**
 * Returns true when `contents` strictly grew forward from the stored fingerprint
 * prefix and every stored `role === "user"` message still matches its incoming
 * counterpart at the exact same index. Non-user/model/tool-part serialization
 * drift earlier in the transcript is tolerated, which lets a forward turn stay
 * on `delta` for the same `agySessionId` instead of falling back to `replayFresh`.
 *
 * - `contents.length > storedFingerprints.length` is a prerequisite (checked by
 *   the caller; enforced here defensively).
 * - Each stored fingerprint is parsed as JSON `{ role, textParts, images }`
 *   (shared by v1 and v2 fingerprints). Invalid JSON or a missing `role` fails
 *   closed (`false`).
 * - When the stored entry at `i` is `"user"`, `contents[i]` must be `"user"` and
 *   its textParts+images signature must match the stored one (v1/v2 compatible:
 *   only `textParts` and `images` are compared, so a v1 stored fingerprint of a
 *   text/image-only user message matches identical incoming user content).
 * - When the stored entry is not `"user"`, `contents[i]` must not be `"user"`
 *   (a user message inserted or shifted into a model/tool position breaks the
 *   spine).
 * - At least one stored user turn must match; an empty stored prefix or a
 *   prefix without any user turn returns `false`.
 */
export function isForwardTurnWithIntactUserSpine(
  storedFingerprints: readonly string[],
  contents: readonly GeminiContent[],
  fp: (c: GeminiContent) => string = contentFingerprint,
): boolean {
  if (storedFingerprints.length === 0 || contents.length <= storedFingerprints.length) {
    return false
  }

  let userTurnsMatched = 0
  for (let i = 0; i < storedFingerprints.length; i++) {
    const stored = storedFingerprints[i]!
    let parsed: { role?: unknown; textParts?: unknown; images?: unknown }
    try {
      parsed = JSON.parse(stored) as { role?: unknown; textParts?: unknown; images?: unknown }
    } catch {
      // Fail closed: a stored fingerprint that is not valid JSON cannot be
      // trusted to validate the user spine.
      return false
    }
    if (parsed === null || typeof parsed !== "object" || typeof parsed.role !== "string") {
      return false
    }
    const incoming = contents[i]!
    if (parsed.role === "user") {
      if (incoming.role !== "user") return false
      let incomingSig: { textParts?: unknown; images?: unknown }
      try {
        incomingSig = JSON.parse(fp(incoming)) as { textParts?: unknown; images?: unknown }
      } catch {
        return false
      }
      if (JSON.stringify(parsed.textParts) !== JSON.stringify(incomingSig.textParts)) return false
      if (JSON.stringify(parsed.images) !== JSON.stringify(incomingSig.images)) return false
      userTurnsMatched++
    } else if (incoming.role === "user") {
      // A user message appeared where stored history held a non-user turn:
      // the spine was inserted or shifted.
      return false
    }
  }
  return userTurnsMatched > 0
}

export type TurnPlan =
  | { kind: "delta"; promptBlocks: AcpContentBlock[]; sentCount: number; driftResync?: true }
  | {
      kind: "restoreCheckpoint"
      agySessionId: string
      checkpointIndex: number
      promptBlocks: AcpContentBlock[]
      sentCount: number
      fingerprintVersion?: FingerprintVersion
    }
  | { kind: "replayFresh"; promptBlocks: AcpContentBlock[]; prefixBlocks: AcpContentBlock[] }
  | { kind: "freshCompaction"; promptBlocks: AcpContentBlock[] }

function checkpointsMatchPrefix(
  checkpoint: AcpSessionCheckpoint,
  prefixContents: GeminiContent[],
  defaultVersion: FingerprintVersion | undefined,
): boolean {
  if (checkpoint.fingerprints.length !== prefixContents.length) return false
  const fp = fingerprintForVersion(checkpoint.fingerprintVersion ?? defaultVersion)
  for (let i = 0; i < prefixContents.length; i++) {
    const item = prefixContents[i]
    if (item === undefined || fp(item) !== checkpoint.fingerprints[i]) return false
  }
  return true
}

export class AcpSessionMap {
  private readonly sessions = new Map<string, MappedSession>()

  planTurn(
    key: string,
    contents: GeminiContent[],
    compactionEpoch?: CompactionEpochSignal,
  ): TurnPlan {
    const mapped = this.sessions.get(key)
    const fp = fingerprintForVersion(mapped?.fingerprintVersion)
    const fingerprints = contents.map(fp)
    const promptBlocks = geminiPartsToAcpBlocks(partsOf(contents))

    // Authoritative compaction-epoch header from the fork host (Part 1). Never
    // run the legacy <conversation-checkpoint> text matching on this path: the
    // header is authoritative, so user messages beginning with the tag must not
    // trigger false resets, and upstream wrapper format changes cannot break it.
    if (compactionEpoch !== undefined && compactionEpoch.authoritative) {
      if (mapped === undefined) {
        // Cold start: a non-"none" epoch establishes a fresh compacted session;
        // "none" (epoch undefined) normalizes to a delta with zero sent count so
        // pre-upgrade records (compactionEpoch: undefined) stay on delta.
        if (compactionEpoch.epoch !== undefined) {
          return { kind: "freshCompaction", promptBlocks }
        }
        return { kind: "delta", promptBlocks, sentCount: 0 }
      }
      if (compactionEpoch.epoch !== mapped.compactionEpoch) {
        if (compactionEpoch.epoch !== undefined) {
          // New compaction or revert to an earlier compaction epoch.
          return { kind: "freshCompaction", promptBlocks }
        }
        // Reverted past compaction back to pre-compaction history: replay the
        // surviving prefix fresh and deliver only the last message. The prefix
        // is untrimmed here; chunking is delegated to planChunkedPrefix
        // (up to 6 x 120 KB chunks) at the AcpRuntime runBoundedReplay layer.
        const last = contents[contents.length - 1]
        const prefixContents = contents.slice(0, -1)
        return {
          kind: "replayFresh",
          prefixBlocks: geminiPartsToAcpBlocks(partsOf(prefixContents)),
          promptBlocks: last ? geminiPartsToAcpBlocks(last.parts) : [],
        }
      }
      // Same epoch (including undefined === undefined when "none" lands on a
      // pre-upgrade record): fall through to normal LCP / delta /
      // restoreCheckpoint / replayFresh logic without tag checking.
    } else {
      // Stock OpenCode fallback (no header): legacy leading compaction
      // checkpoint detection.
      const checkpoint =
        contents.length > 0 && contents[0] !== undefined && isCompactionCheckpoint(contents[0])
      if (checkpoint && (mapped === undefined || mapped.fingerprints[0] !== fingerprints[0])) {
        return { kind: "freshCompaction", promptBlocks }
      }
    }

    // first turn (no mapping) -> delta with all contents
    if (!mapped) {
      return { kind: "delta", promptBlocks: geminiPartsToAcpBlocks(partsOf(contents)), sentCount: 0 }
    }

    const stored = mapped.fingerprints
    let lcp = 0
    while (lcp < fingerprints.length && lcp < stored.length && fingerprints[lcp] === stored[lcp]) {
      lcp++
    }

    // LCP === stored && contents longer -> delta with prompt = new tail
    if (lcp === stored.length && contents.length > stored.length) {
      return {
        kind: "delta",
        promptBlocks: geminiPartsToAcpBlocks(partsOf(contents.slice(stored.length))),
        sentCount: stored.length,
      }
    }

    // Check frozen user-turn checkpoints newest-to-oldest for an exact prefix
    // match so reverts keep full agy context occupancy instead of falling back
    // to replayFresh.
    const last = contents[contents.length - 1]
    const prefixContents = contents.slice(0, -1)
    const checkpoints = mapped.checkpoints ?? []
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      const cp = checkpoints[i]
      if (cp === undefined) continue
      if (checkpointsMatchPrefix(cp, prefixContents, mapped.fingerprintVersion)) {
        return {
          kind: "restoreCheckpoint",
          agySessionId: cp.agySessionID,
          checkpointIndex: i,
          promptBlocks: last ? geminiPartsToAcpBlocks(last.parts) : [],
          sentCount: cp.fingerprints.length,
          ...(cp.fingerprintVersion !== undefined
            ? { fingerprintVersion: cp.fingerprintVersion }
            : {}),
        }
      }
    }

    // Forward turn with an intact user-spine: only non-user/model/tool-part
    // serialization drifted earlier in the transcript, so stay on `delta` for
    // the same agy session and resync stored fingerprints on commit
    // (driftResync). New turns are delivered as the tail beyond stored.length.
    if (contents.length > stored.length && isForwardTurnWithIntactUserSpine(stored, contents, fp)) {
      return {
        kind: "delta",
        promptBlocks: geminiPartsToAcpBlocks(partsOf(contents.slice(stored.length))),
        sentCount: stored.length,
        driftResync: true,
      }
    }

    // Any divergence, revert, regenerate, or truncation without a matching
    // checkpoint -> replayFresh with a fresh session/new and the full surviving
    // prefix. The 16 KB boundedPrefixBlocks cap is removed here: prefix
    // chunking is delegated to planChunkedPrefix (up to 6 x 120 KB chunks) at
    // the AcpRuntime runBoundedReplay layer. boundedPrefixBlocks remains
    // exported as a pure utility so direct callers and unit tests stay intact.
    return {
      kind: "replayFresh",
      prefixBlocks: geminiPartsToAcpBlocks(partsOf(prefixContents)),
      promptBlocks: last ? geminiPartsToAcpBlocks(last.parts) : [],
    }
  }

  commitDelta(
    key: string,
    mapped: MappedSession,
    newTail: GeminiContent[],
    nextState?: {
      agySessionId?: string
      modelId?: string
      compactionEpoch?: string
      checkpoints?: AcpSessionCheckpoint[]
      pendingPruneSessionIDs?: string[]
      // When supplied (e.g. on a driftResync delta commit), replaces the stored
      // fingerprints entirely instead of appending the new tail, so subsequent
      // turns hit the exact LCP fast path again.
      replaceFingerprints?: readonly GeminiContent[],
    },
  ): void {
    // Advance stored fingerprints by the newly-sent tail using the session's
    // existing fingerprint formula so the next delta re-sends only truly-new
    // messages (spec 5.4). Without this, already-sent messages would be
    // re-appended into the live agy session on every turn.
    const fp = fingerprintForVersion(mapped.fingerprintVersion)
    const checkpoints = nextState?.checkpoints ?? mapped.checkpoints
    const pendingPrune = nextState?.pendingPruneSessionIDs ?? mapped.pendingPruneSessionIDs
    // `compactionEpoch` is applied only when the key is present so an explicit
    // `undefined` clears a previously stored epoch while an absent key
    // preserves it (mirrors how modelId / checkpoints are updated).
    this.sessions.set(key, {
      ...mapped,
      ...(nextState?.agySessionId !== undefined ? { agySessionId: nextState.agySessionId } : {}),
      ...(nextState?.modelId !== undefined ? { modelId: nextState.modelId } : {}),
      ...(nextState !== undefined && "compactionEpoch" in nextState
        ? { compactionEpoch: nextState.compactionEpoch }
        : {}),
      fingerprints:
        nextState !== undefined && nextState.replaceFingerprints !== undefined
          ? nextState.replaceFingerprints.map(fp)
          : [...mapped.fingerprints, ...newTail.map(fp)],
      ...(checkpoints !== undefined ? { checkpoints: checkpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) } : {}),
      ...(pendingPrune !== undefined ? { pendingPruneSessionIDs: [...pendingPrune] } : {}),
    })
  }

  commitFresh(
    key: string,
    agySessionId: string,
    modelId: string,
    contents: GeminiContent[],
    nextState?: {
      checkpoints?: AcpSessionCheckpoint[]
      pendingPruneSessionIDs?: string[]
      compactionEpoch?: string
    },
  ): void {
    this.sessions.set(key, {
      agySessionId,
      fingerprints: contents.map(contentFingerprint),
      modelId,
      fingerprintVersion: 2,
      ...(nextState !== undefined && "compactionEpoch" in nextState
        ? { compactionEpoch: nextState.compactionEpoch }
        : {}),
      ...(nextState?.checkpoints !== undefined
        ? { checkpoints: nextState.checkpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) }
        : {}),
      ...(nextState?.pendingPruneSessionIDs !== undefined
        ? { pendingPruneSessionIDs: [...nextState.pendingPruneSessionIDs] }
        : {}),
    })
  }

  /** Returns every session id currently active or retained as a checkpoint across all keys. */
  activeAndRetainedSessionIds(): Set<string> {
    const ids = new Set<string>()
    for (const mapped of this.sessions.values()) {
      ids.add(mapped.agySessionId)
      for (const cp of mapped.checkpoints ?? []) {
        ids.add(cp.agySessionID)
      }
    }
    return ids
  }

  /** Remove pruned session ids from all in-memory pendingPruneSessionIDs lists. */
  removePendingPruneIds(pruned: ReadonlySet<string>): void {
    if (pruned.size === 0) return
    for (const [key, mapped] of this.sessions.entries()) {
      if (!mapped.pendingPruneSessionIDs || mapped.pendingPruneSessionIDs.length === 0) continue
      const remaining = mapped.pendingPruneSessionIDs.filter((id) => !pruned.has(id))
      this.sessions.set(key, { ...mapped, pendingPruneSessionIDs: remaining })
    }
  }

  invalidateAll(): void {
    this.sessions.clear()
  }

  /**
   * Restore a persisted record into the map so the next `planTurn` uses the
   * stored fingerprints and agy session id instead of starting from scratch.
   * Used after a persisted record is loaded from the session store. Defaults to
   * fingerprint version 1 when omitted so pre-tool-history persisted records
   * keep matching their stored fingerprints without spurious forks.
   */
  restore(
    key: string,
    agySessionId: string,
    modelId: string,
    fingerprints: string[],
    fingerprintVersion: FingerprintVersion = 1,
    checkpoints?: AcpSessionCheckpoint[],
    pendingPruneSessionIDs?: string[],
    compactionEpoch?: string,
  ): void {
    this.sessions.set(key, {
      agySessionId,
      fingerprints: [...fingerprints],
      modelId,
      fingerprintVersion,
      ...(compactionEpoch !== undefined ? { compactionEpoch } : {}),
      ...(checkpoints !== undefined
        ? { checkpoints: checkpoints.map((cp) => ({ ...cp, fingerprints: [...cp.fingerprints] })) }
        : {}),
      ...(pendingPruneSessionIDs !== undefined
        ? { pendingPruneSessionIDs: [...pendingPruneSessionIDs] }
        : {}),
    })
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
