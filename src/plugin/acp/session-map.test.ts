// Purpose: Tests AcpSessionMap turn planning plus bounded-handoff helpers: fingerprints, block mapping, the 32,000-byte prefix budget.
// Data & Logic Flow: planTurn classifies delta, forkAndContinue, or replayFresh via longest-common-prefix; commits advance fingerprints; boundedPrefixBlocks keeps newest blocks within budget without splitting UTF-8 surrogates.
// Key Components: AcpSessionMap, planTurn, commitFresh, commitDelta, contentFingerprint, geminiPartsToAcpBlocks, boundedPrefixBlocks, utf8TrimToBytes.

import { describe, expect, it } from "vitest"
import {
  AcpSessionMap,
  boundedPrefixBlocks,
  blockBytes,
  BOUNDED_HANDOFF_BUDGET_BYTES,
  CHECKPOINT_CARVE_OUT_CHARS,
  contentFingerprint,
  geminiPartsToAcpBlocks,
  type GeminiContent,
  type GeminiPart,
  type TurnPlan,
  utf8TrimToBytes,
} from "./session-map"
import type { AcpContentBlock } from "./types"

const text = (t: string): GeminiPart => ({ text: t })
const image = (mimeType: string, data: string): GeminiPart => ({ inlineData: { mimeType, data } })
const u = (t: string): GeminiContent => ({ role: "user", parts: [text(t)] })
const m = (t: string): GeminiContent => ({ role: "model", parts: [text(t)] })

const u1 = u("u1")
const a1 = m("a1")
const u2 = u("u2")
const a2 = m("a2")
const u2b = u("u2-b")
const u3 = u("u3")

function blocks(...texts: string[]): AcpContentBlock[] {
  return texts.map((t) => ({ type: "text", text: t }))
}

function expectPlanKind<K extends TurnPlan["kind"]>(plan: TurnPlan, kind: K): Extract<TurnPlan, { kind: K }> {
  expect(plan.kind).toBe(kind)
  return plan as Extract<TurnPlan, { kind: typeof kind }>
}

describe("contentFingerprint", () => {
  it("is stable and role-aware", () => {
    expect(contentFingerprint(u1)).toBe(contentFingerprint(u("u1")))
    expect(contentFingerprint(u1)).not.toBe(contentFingerprint(m("u1")))
  })

  it("includes image parts", () => {
    expect(contentFingerprint({ role: "user", parts: [image("image/png", "abc")] })).toContain("image/png")
    expect(contentFingerprint({ role: "user", parts: [image("image/png", "abc")] })).not.toBe(
      contentFingerprint({ role: "user", parts: [image("image/png", "abd")] }),
    )
  })
})

describe("geminiPartsToAcpBlocks", () => {
  it("maps text parts to text blocks", () => {
    expect(geminiPartsToAcpBlocks([text("hi"), text("there")])).toEqual(blocks("hi", "there"))
  })

  it("maps inlineData parts to image blocks", () => {
    expect(geminiPartsToAcpBlocks([image("image/png", "abc")])).toEqual([{ type: "image", data: "abc", mimeType: "image/png" }])
  })

  it("skips parts with neither text nor inlineData", () => {
    expect(geminiPartsToAcpBlocks([text("hi"), {}, image("image/png", "abc"), {}])).toEqual([
      { type: "text", text: "hi" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ])
  })
})

describe("AcpSessionMap.planTurn", () => {
  it("first turn (no mapping) -> delta with all contents", () => {
    const map = new AcpSessionMap()
    const plan = map.planTurn("s1", [u1, a1])

    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(0)
    expect(delta.promptBlocks).toEqual(blocks("u1", "a1"))
  })

  it("append -> delta with only the new tail", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s1", "agy-1", "gemini-2.5", [u1, a1])
    const plan = map.planTurn("s1", [u1, a1, u2])

    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(2)
    expect(delta.promptBlocks).toEqual(blocks("u2"))
  })

  it("diverge-with-append -> forkAndContinue with prompt from LCP", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s2", "agy-2", "gemini-2.5", [u1, a1, u2])
    const plan = map.planTurn("s2", [u1, a1, u2b])

    const fork = expectPlanKind(plan, "forkAndContinue")
    expect(fork.forkFrom).toBe("agy-2")
    expect(fork.promptBlocks).toEqual(blocks("u2-b"))
  })

  it("regenerate (shorter than stored) -> replayFresh with empty prefix and prompt = last", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s3", "agy-3", "gemini-2.5", [u1, a1])
    const plan = map.planTurn("s3", [u1])

    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual([])
    expect(replay.promptBlocks).toEqual(blocks("u1"))
  })

  it("identical contents -> replayFresh with prompt = last content", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s4", "agy-4", "gemini-2.5", [u1, a1])
    const plan = map.planTurn("s4", [u1, a1])

    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual(blocks("u1"))
    expect(replay.promptBlocks).toEqual(blocks("a1"))
  })

  it("branch from an early point -> replayFresh", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s5", "agy-5", "gemini-2.5", [u1, a1, u2, a2])
    const plan = map.planTurn("s5", [u1])

    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual([])
    expect(replay.promptBlocks).toEqual(blocks("u1"))
  })
})

describe("AcpSessionMap lifecycle", () => {
  it("commitFresh/get/round-trip stored fingerprints", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s6", "agy-6", "gemini-2.5", [u1, a1])

    expect(map.get("s6")).toEqual({
      agySessionId: "agy-6",
      fingerprints: [contentFingerprint(u1), contentFingerprint(a1)],
      modelId: "gemini-2.5",
    })
    expect(map.get("missing")).toBeUndefined()
  })

  it("commitDelta stores the mapped session and advances fingerprints", () => {
    const map = new AcpSessionMap()
    map.commitDelta("s7", { agySessionId: "agy-7", fingerprints: ["f1", "f2"], modelId: "m" }, [
      u1,
    ])

    expect(map.get("s7")).toEqual({
      agySessionId: "agy-7",
      fingerprints: ["f1", "f2", contentFingerprint(u1)],
      modelId: "m",
    })
  })

  it("three consecutive delta turns only re-send the newest tail", () => {
    const map = new AcpSessionMap()
    // Turn 1: [u1] -> fresh commit, fingerprints [u1]
    map.commitFresh("s8", "agy-8", "gemini-2.5", [u1])
    // Turn 2: [u1, u2] -> delta with prompt [u2], commitDelta advances fingerprints to [u1, u2]
    const plan2 = map.planTurn("s8", [u1, u2])
    expect(plan2.kind).toBe("delta")
    map.commitDelta("s8", map.get("s8")!, [u2])
    // Turn 3: [u1, u2, u3] -> delta with prompt ONLY [u3] (pre-fix would be [u2, u3])
    const plan3 = map.planTurn("s8", [u1, u2, u3])
    const delta = expectPlanKind(plan3, "delta")
    expect(delta.promptBlocks).toEqual(blocks("u3"))
  })

  it("delete removes a mapping", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s8", "agy-8", "gemini-2.5", [u1])
    map.delete("s8")

    expect(map.get("s8")).toBeUndefined()
  })

  it("invalidateAll clears all mappings", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s9", "agy-9", "gemini-2.5", [u1])
    map.commitFresh("s10", "agy-10", "gemini-2.5", [u2])
    map.invalidateAll()

    expect(map.get("s9")).toBeUndefined()
    expect(map.get("s10")).toBeUndefined()
  })

  it("commitFresh records only the fingerprints of the contents it is given", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1, a1, u2])
    expect(map.get("s")!.fingerprints).toEqual([u1, a1, u2].map(contentFingerprint))

    // Re-committing with a delivered prefix replaces the stored fingerprints
    // with just the prefix: establishment paths commit only the prefix.
    map.commitFresh("s", "agy-2", "gemini-2.5", [u1])
    expect(map.get("s")!.agySessionId).toBe("agy-2")
    expect(map.get("s")!.fingerprints).toEqual([contentFingerprint(u1)])
    expect(map.get("s")!.modelId).toBe("gemini-2.5")
  })
})

describe("bounded handoff (spec 7.1.1 C2)", () => {
  const availableBytes = BOUNDED_HANDOFF_BUDGET_BYTES - CHECKPOINT_CARVE_OUT_CHARS

  it("reserves the 16,000-character checkpoint carve-out inside the 32,000-byte budget", () => {
    expect(availableBytes).toBe(16_000)
    expect(CHECKPOINT_CARVE_OUT_CHARS).toBe(16_000)
    expect(BOUNDED_HANDOFF_BUDGET_BYTES).toBe(32_000)
  })

  it("keeps the newest messages and drops the oldest overflow", () => {
    const blocks: AcpContentBlock[] = []
    for (let i = 0; i < 20; i++) {
      // Every block is exactly 2,000 bytes; the leading "m<N>" distinguishes it.
      blocks.push({ type: "text", text: (`m${i}` + "x".repeat(2_000)).slice(0, 2_000) })
    }
    // 20 blocks * 2,000 bytes = 40,000 bytes; only 16,000 bytes are available
    // after the checkpoint carve-out, so exactly the 8 newest blocks fit.
    const kept = boundedPrefixBlocks(blocks)
    expect(kept).toHaveLength(8)
    // Newest-message preservation: kept blocks are the last 8 (indices 12-19),
    // in original order.
    expect(kept[0]).toEqual({ type: "text", text: (`m12` + "x".repeat(2_000)).slice(0, 2_000) })
    expect(kept[7]).toEqual({ type: "text", text: (`m19` + "x".repeat(2_000)).slice(0, 2_000) })
    const totalBytes = kept.reduce((sum, b) => sum + blockBytes(b), 0)
    expect(totalBytes).toBeLessThanOrEqual(availableBytes)
    // Oldest overflow is dropped: block m0 is not present.
    expect(kept.some((b) => b.type === "text" && (b.text as string).startsWith("m0"))).toBe(false)
  })

  it("trims the boundary block instead of dropping it when bytes remain", () => {
    const blocks: AcpContentBlock[] = [
      { type: "text", text: "old".repeat(1_000) }, // ~3,000 bytes, oldest
      { type: "text", text: "new".repeat(1_000) }, // ~3,000 bytes, newest
    ]
    const kept = boundedPrefixBlocks(blocks, 5_000, 0)
    expect(kept).toHaveLength(2)
    const totalBytes = kept.reduce((sum, b) => sum + blockBytes(b), 0)
    expect(totalBytes).toBeLessThanOrEqual(5_000)
  })

  it("never splits a surrogate pair when trimming UTF-8", () => {
    const surrogate = "\uD834\uDD1E" // U+1D11E, a surrogate pair encoding to 4 UTF-8 bytes (non-emoji)
    expect(utf8TrimToBytes(`ab${surrogate}cd`, 6)).toBe(`ab${surrogate}`)
    // 5 bytes fits "ab" (2) but not the 4-byte surrogate: it is kept whole
    // or dropped, never split into a replacement character.
    expect(utf8TrimToBytes(`ab${surrogate}cd`, 5)).toBe("ab")
    expect(utf8TrimToBytes(`ab${surrogate}cd`, 3)).toBe("ab")
    expect(utf8TrimToBytes(`${surrogate}${surrogate}${surrogate}`, 4)).toBe(surrogate)
    expect(utf8TrimToBytes(`${surrogate}${surrogate}${surrogate}`, 8)).toBe(`${surrogate}${surrogate}`)
    expect(utf8TrimToBytes(`${surrogate}${surrogate}${surrogate}`, 5)).toBe(surrogate)
    // The trimmed result never contains a replacement character from a split
    // multi-byte sequence.
    expect(utf8TrimToBytes(`ab${surrogate}cd`, 5)).not.toContain("\uFFFD")
  })

  it("bounded prefix preserves surrogates in the replayFresh boundary block", () => {
    const surrogate = "\uD834\uDD1E"
    const blocks: AcpContentBlock[] = [
      { type: "text", text: "x".repeat(15_000) }, // oldest, mostly dropped
      { type: "text", text: `prefix${surrogate}suffix` }, // boundary block
      { type: "text", text: "y".repeat(1_000) }, // newest
    ]
    const kept = boundedPrefixBlocks(blocks)
    // Newest message ("y...") is kept whole; the boundary block's surrogate is not
    // split; oldest overflow is dropped.
    expect(kept[kept.length - 1]).toEqual({ type: "text", text: "y".repeat(1_000) })
    const boundary = kept.find((b) => b.type === "text" && (b.text as string).includes(surrogate))
    expect(boundary).toBeDefined()
    expect((boundary as { text: string }).text).toContain(surrogate)
    expect((boundary as { text: string }).text).not.toContain("\uFFFD")
    const totalBytes = kept.reduce((sum, b) => sum + blockBytes(b), 0)
    expect(totalBytes).toBeLessThanOrEqual(BOUNDED_HANDOFF_BUDGET_BYTES)
  })

  it("stays within the 32,000-byte budget for any input", () => {
    const blocks: AcpContentBlock[] = []
    for (let i = 0; i < 100; i++) {
      blocks.push({ type: "text", text: "z".repeat(400) }) // 400 bytes each
    }
    const kept = boundedPrefixBlocks(blocks)
    const totalBytes = kept.reduce((sum, b) => sum + blockBytes(b), 0)
    expect(totalBytes).toBeLessThanOrEqual(BOUNDED_HANDOFF_BUDGET_BYTES)
  })
})
