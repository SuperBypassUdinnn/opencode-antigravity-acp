import type { AcpContentBlock } from "./types"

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
    if (contents.length <= lcp) {
      const last = contents[contents.length - 1]
      return {
        kind: "replayFresh",
        prefixBlocks: geminiPartsToAcpBlocks(partsOf(contents.slice(0, -1))),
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
