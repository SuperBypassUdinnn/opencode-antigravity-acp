// Purpose: Tests AcpSessionMap turn planning plus bounded-handoff helpers: fingerprints, block mapping, compaction checkpoint detection, the 32,000-byte prefix budget.
// Data & Logic Flow: planTurn classifies delta, replayFresh, or freshCompaction via checkpoint detection and longest-common-prefix; commits advance fingerprints; boundedPrefixBlocks keeps newest blocks within budget without splitting UTF-8 surrogates.
// Key Components: AcpSessionMap, COMPACTION_CHECKPOINT_TAG, isCompactionCheckpoint, planTurn, commitFresh, commitDelta, contentFingerprint, geminiPartsToAcpBlocks, boundedPrefixBlocks, utf8TrimToBytes.

import { describe, expect, it } from "vitest"
import {
  AcpSessionMap,
  AGY_MAX_PROMPT_BYTES,
  boundedPrefixBlocks,
  blockBytes,
  BOUNDED_HANDOFF_BUDGET_BYTES,
  CHECKPOINT_CARVE_OUT_CHARS,
  COMPACTION_CHECKPOINT_TAG,
  contentFingerprint,
  geminiPartsToAcpBlocks,
  hasSerializablePart,
  isCompactionCheckpoint,
  isForwardTurnWithIntactUserSpine,
  legacyContentFingerprint,
  MAX_PREFIX_CHUNKS,
  planChunkedPrefix,
  splitTextIntoUtf8Chunks,
  TOOL_CALL_TAG,
  TOOL_FILE_TAG,
  TOOL_PART_TAG,
  TOOL_RESULT_TAG,
  totalTextBytes,
  type GeminiContent,
  type GeminiPart,
  type TurnPlan,
  utf8TrimToBytes,
} from "./session-map"
import type { AcpContentBlock } from "./types"
import type { CompactionEpochSignal } from "./ports"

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

  it("matches legacyContentFingerprint for text/image-only content and differentiates tool parts", () => {
    expect(contentFingerprint(u1)).toBe(legacyContentFingerprint(u1))
    expect(contentFingerprint({ role: "user", parts: [image("image/png", "abc")] })).toBe(
      legacyContentFingerprint({ role: "user", parts: [image("image/png", "abc")] }),
    )
    const callA: GeminiContent = {
      role: "model",
      parts: [{ functionCall: { id: "c1", name: "read", args: { path: "a.ts" } } }],
    }
    const callB: GeminiContent = {
      role: "model",
      parts: [{ functionCall: { id: "c1", name: "read", args: { path: "b.ts" } } }],
    }
    const callASigned: GeminiContent = {
      role: "model",
      parts: [
        {
          functionCall: { id: "c1", name: "read", args: { path: "a.ts" } },
          thoughtSignature: "skip_thought_signature_validator",
        },
      ],
    }
    expect(contentFingerprint(callA)).not.toBe(contentFingerprint(callB))
    expect(contentFingerprint(callA)).toBe(contentFingerprint(callASigned))
    expect(legacyContentFingerprint(callA)).toBe(legacyContentFingerprint(callB))
  })
})

describe("geminiPartsToAcpBlocks", () => {
  it("maps text parts to text blocks", () => {
    expect(geminiPartsToAcpBlocks([text("hi"), text("there")])).toEqual(blocks("hi", "there"))
  })

  it("maps inlineData parts to image blocks", () => {
    expect(geminiPartsToAcpBlocks([image("image/png", "abc")])).toEqual([{ type: "image", data: "abc", mimeType: "image/png" }])
  })

  it("maps non-image inlineData (such as application/pdf) to ACP resource embedded blobs", () => {
    expect(
      geminiPartsToAcpBlocks([
        { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
        image("image/png", "abc"),
      ]),
    ).toEqual([
      {
        type: "resource",
        resource: {
          uri: expect.stringMatching(/^attachment:\/\//),
          mimeType: "application/pdf",
          blob: "JVBERi0=",
        },
      },
      { type: "image", data: "abc", mimeType: "image/png" },
    ])
  })

  it("counts resource blob sizes in blockBytes and drops oversized resource blobs without truncating them", () => {
    const olderText = { type: "text" as const, text: "older" }
    const resourceBlock = {
      type: "resource" as const,
      resource: { uri: "attachment://inline-0", mimeType: "application/pdf", blob: "a".repeat(120) },
    }
    const newerText = { type: "text" as const, text: "newer" }
    expect(blockBytes(resourceBlock)).toBe(120)
    expect(boundedPrefixBlocks([olderText, resourceBlock, newerText], 100, 0)).toEqual([newerText])
    expect(boundedPrefixBlocks([resourceBlock], 120, 0)).toEqual([resourceBlock])
  })

  it("skips empty and reasoning-metadata-only parts", () => {
    expect(
      geminiPartsToAcpBlocks([
        text("hi"),
        {},
        { text: undefined },
        { thought: true },
        { thoughtSignature: "sig" },
        image("image/png", "abc"),
        {},
      ]),
    ).toEqual([
      { type: "text", text: "hi" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ])
    expect(hasSerializablePart({})).toBe(false)
    expect(hasSerializablePart({ thought: true })).toBe(false)
    expect(hasSerializablePart({ text: undefined })).toBe(false)
  })

  it("serializes functionCall, functionResponse, fileData, and unknown parts into text blocks", () => {
    const unknownPart = { executableCode: { language: "PYTHON", code: "1 + 1" } } as unknown as GeminiPart
    const out = geminiPartsToAcpBlocks([
      { functionCall: { id: "call_1", name: "read_file", args: { path: "src/index.ts" } } },
      {
        functionResponse: {
          id: "call_1",
          name: "read_file",
          response: { content: "export {}" },
        },
      },
      { fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/spec.pdf" } },
      unknownPart,
    ])
    expect(out).toEqual([
      {
        type: "text",
        text: `${TOOL_CALL_TAG}{"id":"call_1","name":"read_file","args":{"path":"src/index.ts"}}`,
      },
      {
        type: "text",
        text: `${TOOL_RESULT_TAG}{"id":"call_1","name":"read_file","response":{"content":"export {}"}}`,
      },
      {
        type: "text",
        text: `${TOOL_FILE_TAG}{"mimeType":"application/pdf","fileUri":"gs://bucket/spec.pdf"}`,
      },
      {
        type: "text",
        text: `${TOOL_PART_TAG}{"executableCode":{"language":"PYTHON","code":"1 + 1"}}`,
      },
    ])
  })

  it("emits nested inlineData media inside functionResponse as separate image blocks without dumping base64 into JSON", () => {
    const out = geminiPartsToAcpBlocks([
      {
        functionResponse: {
          id: "call_img",
          name: "screenshot",
          response: { content: "captured" },
          parts: [{ inlineData: { mimeType: "image/png", data: "BASE64DATA" } }],
        },
      },
    ])
    expect(out).toEqual([
      {
        type: "text",
        text: `${TOOL_RESULT_TAG}{"id":"call_img","name":"screenshot","response":{"content":"captured"}}`,
      },
      { type: "image", mimeType: "image/png", data: "BASE64DATA" },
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
    expect(delta.driftResync).toBeUndefined()
  })

  it("diverge-with-append (revert) -> replayFresh with only surviving prefix and new prompt", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s2", "agy-2", "gemini-2.5", [u1, a1, u2])
    const plan = map.planTurn("s2", [u1, a1, u2b])

    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual(blocks("u1", "a1"))
    expect(replay.promptBlocks).toEqual(blocks("u2-b"))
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

  const checkpointText = "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>"
  const cp: GeminiContent = { role: "user", parts: [text(checkpointText)] }

  it("detects a compaction checkpoint only as a leading user text tag", () => {
    expect(COMPACTION_CHECKPOINT_TAG).toBe("<conversation-checkpoint>")
    expect(isCompactionCheckpoint(u("  \n" + checkpointText))).toBe(true)
    expect(isCompactionCheckpoint({ role: "model", parts: [text(checkpointText)] })).toBe(false)
    expect(isCompactionCheckpoint(u("hello <conversation-checkpoint>"))).toBe(false)
  })

  it("new checkpoint on an unmapped session -> freshCompaction with all blocks untrimmed", () => {
    const map = new AcpSessionMap()
    const big = u("x".repeat(40_000))
    const plan = map.planTurn("cp1", [cp, big, a1])
    const fresh = expectPlanKind(plan, "freshCompaction")
    expect(fresh.promptBlocks).toEqual([
      { type: "text", text: checkpointText },
      { type: "text", text: "x".repeat(40_000) },
      { type: "text", text: "a1" },
    ])
  })

  it("new checkpoint replacing committed history -> freshCompaction", () => {
    const map = new AcpSessionMap()
    map.commitFresh("cp2", "agy-old", "gemini-helium-high", [u1, a1])
    const plan = map.planTurn("cp2", [cp, u2])
    const fresh = expectPlanKind(plan, "freshCompaction")
    expect(fresh.promptBlocks).toEqual([
      { type: "text", text: checkpointText },
      { type: "text", text: "u2" },
    ])
  })

  it("unchanged checkpoint plus appended turn -> delta with only the new tail", () => {
    const map = new AcpSessionMap()
    map.commitFresh("cp3", "agy-fresh", "gemini-helium-high", [cp, a1])
    const plan = map.planTurn("cp3", [cp, a1, u2])
    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(2)
    expect(delta.promptBlocks).toEqual(blocks("u2"))
    expect(delta.driftResync).toBeUndefined()
  })

  it("regenerate within post-compaction history -> replayFresh", () => {
    const map = new AcpSessionMap()
    map.commitFresh("cp4", "agy-fresh", "gemini-helium-high", [cp, a1])
    const plan = map.planTurn("cp4", [cp])
    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual([])
    expect(replay.promptBlocks).toEqual([{ type: "text", text: checkpointText }])
  })

  it("non-checkpoint divergence uses replayFresh and a checkpoint appended later is not a boundary", () => {
    const map = new AcpSessionMap()
    map.commitFresh("cp5", "agy-old", "gemini-helium-high", [u1, a1, u2])
    const replay = expectPlanKind(map.planTurn("cp5", [u1, a1, u2b]), "replayFresh")
    expect(replay.prefixBlocks).toEqual(blocks("u1", "a1"))
    expect(replay.promptBlocks).toEqual(blocks("u2-b"))
    const appended = expectPlanKind(map.planTurn("cp5", [u1, cp]), "replayFresh")
    expect(appended.prefixBlocks).toEqual(blocks("u1"))
    expect(appended.promptBlocks).toEqual([{ type: "text", text: checkpointText }])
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
      fingerprintVersion: 2,
    })
    expect(map.get("missing")).toBeUndefined()
  })

  it("restored legacy (v1) mapping with tool history keeps delta LCP without spurious fork", () => {
    const map = new AcpSessionMap()
    const toolCallMsg: GeminiContent = {
      role: "model",
      parts: [{ functionCall: { id: "c1", name: "bash", args: { cmd: "ls" } } }],
    }
    const toolResultMsg: GeminiContent = {
      role: "user",
      parts: [{ functionResponse: { id: "c1", name: "bash", response: { content: "file.txt" } } }],
    }
    const legacyStored = [u1, toolCallMsg, toolResultMsg].map(legacyContentFingerprint)
    map.restore("legacy-1", "agy-legacy", "gemini-4-neon", legacyStored)

    const plan = map.planTurn("legacy-1", [u1, toolCallMsg, toolResultMsg, u2])
    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(3)
    expect(delta.promptBlocks).toEqual(blocks("u2"))

    map.commitDelta("legacy-1", map.get("legacy-1")!, [u2])
    expect(map.get("legacy-1")?.fingerprintVersion).toBe(1)
    expect(map.get("legacy-1")?.fingerprints).toEqual([...legacyStored, legacyContentFingerprint(u2)])
  })

  it("v2 mapping preserves tool history on first turn and detects tool-result divergence", () => {
    const map = new AcpSessionMap()
    const toolCallMsg: GeminiContent = {
      role: "model",
      parts: [{ functionCall: { id: "c1", name: "bash", args: { cmd: "ls" } } }],
    }
    const toolResultA: GeminiContent = {
      role: "user",
      parts: [{ functionResponse: { id: "c1", name: "bash", response: { content: "a.txt" } } }],
    }
    const toolResultB: GeminiContent = {
      role: "user",
      parts: [{ functionResponse: { id: "c1", name: "bash", response: { content: "b.txt" } } }],
    }
    const first = expectPlanKind(map.planTurn("v2-1", [u1, toolCallMsg, toolResultA]), "delta")
    expect(first.promptBlocks).toEqual([
      { type: "text", text: "u1" },
      { type: "text", text: `${TOOL_CALL_TAG}{"id":"c1","name":"bash","args":{"cmd":"ls"}}` },
      { type: "text", text: `${TOOL_RESULT_TAG}{"id":"c1","name":"bash","response":{"content":"a.txt"}}` },
    ])

    map.commitFresh("v2-1", "agy-v2", "gemini-4-neon", [u1, toolCallMsg, toolResultA])
    // Tool-part serialization drift on a user-role message with an intact user
    // spine stays on delta with driftResync (only the new tail is delivered).
    const resynced = expectPlanKind(map.planTurn("v2-1", [u1, toolCallMsg, toolResultB, u2]), "delta")
    expect(resynced.sentCount).toBe(3)
    expect(resynced.promptBlocks).toEqual([{ type: "text", text: "u2" }])
    expect(resynced.driftResync).toBe(true)

    // commitDelta with replaceFingerprints resyncs stored fingerprints so the
    // next turn hits the exact LCP fast path without driftResync.
    map.commitDelta("v2-1", map.get("v2-1")!, [u2], {
      replaceFingerprints: [u1, toolCallMsg, toolResultB, u2],
    })
    const next = map.planTurn("v2-1", [u1, toolCallMsg, toolResultB, u2, u3])
    const nextDelta = expectPlanKind(next, "delta")
    expect(nextDelta.sentCount).toBe(4)
    expect(nextDelta.promptBlocks).toEqual(blocks("u3"))
    expect(nextDelta.driftResync).toBeUndefined()
  })

  it("tool-result user message with changed images breaks the spine -> replayFresh", () => {
    const map = new AcpSessionMap()
    const withImg = {
      role: "user" as const,
      parts: [
        {
          functionResponse: {
            id: "c1",
            name: "bash",
            response: { content: "a.txt" },
            parts: [{ inlineData: { mimeType: "image/png", data: "img-a" } }],
          },
        },
      ],
    }
    const withImg2 = {
      role: "user" as const,
      parts: [
        {
          functionResponse: {
            id: "c1",
            name: "bash",
            response: { content: "a.txt" },
            parts: [{ inlineData: { mimeType: "image/png", data: "img-b" } }],
          },
        },
      ],
    }
    const toolCallMsg: GeminiContent = {
      role: "model",
      parts: [{ functionCall: { id: "c1", name: "bash", args: { cmd: "ls" } } }],
    }
    map.commitFresh("v2-img", "agy-v2-img", "gemini-4-neon", [u1, toolCallMsg, withImg])
    const plan = map.planTurn("v2-img", [u1, toolCallMsg, withImg2, u2])
    expectPlanKind(plan, "replayFresh")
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

describe("AcpSessionMap checkpoints (Option B)", () => {
  const u1 = { role: "user" as const, parts: [{ text: "u1" }] }
  const a1 = { role: "model" as const, parts: [{ text: "a1" }] }
  const u2 = { role: "user" as const, parts: [{ text: "u2" }] }
  const u2Alt = { role: "user" as const, parts: [{ text: "u2-alt" }] }
  const a2 = { role: "model" as const, parts: [{ text: "a2" }] }
  const u3 = { role: "user" as const, parts: [{ text: "u3" }] }

  it("plans restoreCheckpoint on exact frozen checkpoint match (newest first)", () => {
    const map = new AcpSessionMap()
    const cp0 = {
      agySessionID: "00000000-0000-4000-8000-000000000001",
      fingerprints: [contentFingerprint(u1)],
      fingerprintVersion: 2 as const,
    }
    const cp1 = {
      agySessionID: "00000000-0000-4000-8000-000000000002",
      fingerprints: [contentFingerprint(u1), contentFingerprint(a1)],
      fingerprintVersion: 2 as const,
    }
    map.restore(
      "primary:ses_cp",
      "00000000-0000-4000-8000-000000000003",
      "gemini-4-neon-high",
      [u1, a1, u2, a2].map(contentFingerprint),
      2,
      [cp0, cp1],
    )
    const plan = map.planTurn("primary:ses_cp", [u1, a1, u2Alt])
    const restored = expectPlanKind(plan, "restoreCheckpoint")
    expect(restored.agySessionId).toBe(cp1.agySessionID)
    expect(restored.checkpointIndex).toBe(1)
    expect(restored.sentCount).toBe(2)
    expect(restored.promptBlocks).toEqual([{ type: "text", text: "u2-alt" }])
  })

  it("falls back to replayFresh when revert does not match any stored checkpoint", () => {
    const map = new AcpSessionMap()
    const cp0 = {
      agySessionID: "00000000-0000-4000-8000-000000000001",
      fingerprints: [contentFingerprint(u1), contentFingerprint(a1)],
      fingerprintVersion: 2 as const,
    }
    map.restore(
      "primary:ses_miss",
      "00000000-0000-4000-8000-000000000002",
      "gemini-4-neon-high",
      [u1, a1, u2, a2, u3].map(contentFingerprint),
      2,
      [cp0],
    )
    // Edited first message matches neither stored history nor cp0.
    const plan = map.planTurn("primary:ses_miss", [{ role: "user", parts: [{ text: "u1-edited" }] }, a1, u2Alt])
    expectPlanKind(plan, "replayFresh")
  })

  it("tracks active/retained session ids and trims pruned ids cleanly", () => {
    const map = new AcpSessionMap()
    const cp0 = {
      agySessionID: "00000000-0000-4000-8000-000000000001",
      fingerprints: [contentFingerprint(u1)],
      fingerprintVersion: 2 as const,
    }
    map.restore(
      "primary:ses_prune",
      "00000000-0000-4000-8000-000000000002",
      "gemini-4-neon-high",
      [u1, u2].map(contentFingerprint),
      2,
      [cp0],
      ["00000000-0000-4000-8000-000000000099", "00000000-0000-4000-8000-000000000098"],
    )
    const protectedIds = map.activeAndRetainedSessionIds()
    expect(protectedIds.has("00000000-0000-4000-8000-000000000001")).toBe(true)
    expect(protectedIds.has("00000000-0000-4000-8000-000000000002")).toBe(true)
    expect(protectedIds.has("00000000-0000-4000-8000-000000000099")).toBe(false)

    map.removePendingPruneIds(new Set(["00000000-0000-4000-8000-000000000099"]))
    expect(map.get("primary:ses_prune")?.pendingPruneSessionIDs).toEqual([
      "00000000-0000-4000-8000-000000000098",
    ])
  })

  it("updates modelId when commitDelta receives a new modelId", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s-model", "agy-1", "gemini-4-neon-high", [u1])
    map.commitDelta("s-model", map.get("s-model")!, [a1, u2], { modelId: "gemini-helium-high" })
    expect(map.get("s-model")?.modelId).toBe("gemini-helium-high")
  })
})

describe("chunked prefix delivery (agy per-prompt byte ceiling)", () => {
  it("returns a single unchanged chunk when text fits within maxChunkBytes", () => {
    const input: AcpContentBlock[] = [{ type: "text", text: "hello" }, { type: "text", text: "world" }]
    expect(totalTextBytes(input)).toBe(10)
    expect(planChunkedPrefix(input, { maxChunkBytes: 100, maxChunks: 6 })).toEqual({
      chunks: [input],
      omittedBytes: 0,
      omittedChunks: 0,
    })
    expect(AGY_MAX_PROMPT_BYTES).toBe(120_000)
    expect(MAX_PREFIX_CHUNKS).toBe(6)
  })

  it("splits oversized text blocks safely on UTF-8 boundaries without losing bytes or splitting surrogates", () => {
    const surrogate = "\uD834\uDD1E"
    const textVal = `START-${surrogate.repeat(500)}-END`
    const pieces = splitTextIntoUtf8Chunks(textVal, 500)
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.join("")).toBe(textVal)
    for (const piece of pieces) {
      expect(new TextEncoder().encode(piece).length).toBeLessThanOrEqual(500)
      expect(piece).not.toContain("\uFFFD")
    }
  })

  it("packs multiple blocks into bounded chunks without omitting anything when within maxChunks", () => {
    const input: AcpContentBlock[] = Array.from({ length: 6 }, (_, i) => ({
      type: "text" as const,
      text: `BLOCK-${i}-` + "a".repeat(400),
    }))
    const plan = planChunkedPrefix(input, { maxChunkBytes: 1_000, maxChunks: 6 })
    expect(plan.omittedChunks).toBe(0)
    expect(plan.omittedBytes).toBe(0)
    expect(plan.chunks.length).toBeGreaterThan(1)
    expect(plan.chunks.length).toBeLessThanOrEqual(6)
    const reconstructed = plan.chunks.flat().map((b) => (b.type === "text" ? b.text : "")).join("")
    const original = input.map((b) => (b.type === "text" ? b.text : "")).join("")
    expect(reconstructed).toBe(original)
    for (const chunk of plan.chunks) {
      expect(totalTextBytes(chunk)).toBeLessThanOrEqual(1_000)
    }
  })

  it("preserves head checkpoint and newest tail chunks with an omission marker when exceeding maxChunks", () => {
    const input: AcpContentBlock[] = [
      { type: "text", text: "<conversation-checkpoint>\nHEAD-SUMMARY\n" + "h".repeat(300) },
      ...Array.from({ length: 10 }, (_, i) => ({
        type: "text" as const,
        text: `MSG-${i}-` + "m".repeat(350),
      })),
    ]
    const plan = planChunkedPrefix(input, { maxChunkBytes: 600, maxChunks: 4, preserveHead: true })
    expect(plan.chunks).toHaveLength(4)
    expect(plan.omittedChunks).toBeGreaterThan(0)
    expect(plan.omittedBytes).toBeGreaterThan(0)
    const headText = plan.chunks[0]!.map((b) => (b.type === "text" ? b.text : "")).join("")
    const tailText = plan.chunks[3]!.map((b) => (b.type === "text" ? b.text : "")).join("")
    expect(headText).toContain("HEAD-SUMMARY")
    expect(tailText).toContain("MSG-9-")
    const allText = plan.chunks.flat().map((b) => (b.type === "text" ? b.text : "")).join("\n")
    expect(allText).toContain("omitted")
  })
})

describe("compaction epoch signaling (R14)", () => {
  const ckptText = "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>"
  const ckpt: GeminiContent = { role: "user", parts: [{ text: ckptText }] }

  const authNone = { authoritative: true, epoch: undefined }
  const authEpoch = (id: string): CompactionEpochSignal => ({ authoritative: true, epoch: id })

  it("cold start + authoritative epoch -> freshCompaction even without a checkpoint tag", () => {
    const map = new AcpSessionMap()
    const plan = map.planTurn("s1", [u("hello"), u("world")], authEpoch("msg_cmp_1"))
    const fresh = expectPlanKind(plan, "freshCompaction")
    expect(fresh.promptBlocks).toEqual(blocks("hello", "world"))
  })

  it("cold start + authoritative none + leading checkpoint tag -> delta, no false reset", () => {
    const map = new AcpSessionMap()
    const plan = map.planTurn("s2", [ckpt, u2], authNone)
    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(0)
    expect(delta.promptBlocks).toEqual([{ type: "text", text: ckptText }, blocks("u2")[0]])
  })

  it("pre-upgrade record + authoritative none -> delta, zero spurious resets", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s3", "agy-3", "gemini-2.5", [u1, a1]) // compactionEpoch undefined
    const plan = map.planTurn("s3", [u1, a1, u2], authNone)
    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(2)
    expect(delta.promptBlocks).toEqual(blocks("u2"))
  })

  it("epoch change msg_cmp_1 -> msg_cmp_2 -> freshCompaction", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s4", "agy-4", "gemini-2.5", [u1, a1], { compactionEpoch: "msg_cmp_1" })
    expect(map.get("s4")?.compactionEpoch).toBe("msg_cmp_1")
    const plan = map.planTurn("s4", [u1, a1, u2], authEpoch("msg_cmp_2"))
    const fresh = expectPlanKind(plan, "freshCompaction")
    expect(fresh.promptBlocks).toEqual(blocks("u1", "a1", "u2"))
  })

  it("revert msg_cmp_2 -> msg_cmp_1 -> freshCompaction", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s5", "agy-5", "gemini-2.5", [u1, a1], { compactionEpoch: "msg_cmp_2" })
    const plan = map.planTurn("s5", [u1, a1, u2], authEpoch("msg_cmp_1"))
    const fresh = expectPlanKind(plan, "freshCompaction")
    expect(fresh.promptBlocks).toEqual(blocks("u1", "a1", "u2"))
  })

  it("revert msg_cmp_1 -> none -> replayFresh and clears compactionEpoch even when a post-compaction checkpoint exists", () => {
    const map = new AcpSessionMap()
    const cpFingerprints = [contentFingerprint(u1), contentFingerprint(a1)]
    map.commitFresh("s6", "agy-6", "gemini-2.5", [u1, a1], {
      compactionEpoch: "msg_cmp_1",
      checkpoints: [{ agySessionID: "agy-cp-post", fingerprints: cpFingerprints, fingerprintVersion: 2 }],
    })
    const plan = map.planTurn("s6", [u1, a1, u2], authNone)
    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual(blocks("u1", "a1"))
    expect(replay.promptBlocks).toEqual(blocks("u2"))
    // commitFresh for the replayFresh establishment clears compactionEpoch via explicit undefined.
    map.commitFresh("s6", "agy-new", "gemini-2.5", [u1, a1, u2], { compactionEpoch: undefined })
    expect(map.get("s6")?.compactionEpoch).toBeUndefined()
  })

  it("header absent (null) preserves legacy checkpoint fallback end-to-end", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s7", "agy-7", "gemini-2.5", [u1, a1])
    // Leading checkpoint tag whose fingerprint differs from stored -> freshCompaction (legacy path).
    const fresh = expectPlanKind(map.planTurn("s7", [ckpt, u2]), "freshCompaction")
    expect(fresh.promptBlocks).toEqual([{ type: "text", text: ckptText }, blocks("u2")[0]])
    // No tag -> normal delta path continues.
    const delta = expectPlanKind(map.planTurn("s7", [u1, a1, u2]), "delta")
    expect(delta.sentCount).toBe(2)
    expect(delta.promptBlocks).toEqual(blocks("u2"))
  })

  it("commitDelta updates/clears compactionEpoch via nextState and preserves when absent", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1], { compactionEpoch: "msg_cmp_1" })
    expect(map.get("s")?.compactionEpoch).toBe("msg_cmp_1")
    // Absent key preserves the existing epoch.
    map.commitDelta("s", map.get("s")!, [a1])
    expect(map.get("s")?.compactionEpoch).toBe("msg_cmp_1")
    // Explicit undefined clears it.
    map.commitDelta("s", map.get("s")!, [a1], { compactionEpoch: undefined })
    expect(map.get("s")?.compactionEpoch).toBeUndefined()
    // A new epoch overwrites it.
    map.commitDelta("s", map.get("s")!, [a1], { compactionEpoch: "msg_cmp_2" })
    expect(map.get("s")?.compactionEpoch).toBe("msg_cmp_2")
  })
})

describe("isForwardTurnWithIntactUserSpine", () => {
  it("returns false for an empty stored prefix", () => {
    expect(isForwardTurnWithIntactUserSpine([], [u1, u2])).toBe(false)
  })

  it("returns false when contents did not grow beyond the stored prefix", () => {
    expect(isForwardTurnWithIntactUserSpine([contentFingerprint(u1)], [u1])).toBe(false)
  })

  it("returns false when the stored prefix has no user turns", () => {
    const stored = [m("a1"), m("a2")].map(contentFingerprint)
    expect(isForwardTurnWithIntactUserSpine(stored, [...[m("a1"), m("a2")], u1])).toBe(false)
  })

  it("returns true when every stored user message matches at the same index despite earlier model drift", () => {
    const stored = [u1, m("a1"), u2].map(contentFingerprint)
    const contents = [u1, m("a1-edited"), u2, u3]
    expect(isForwardTurnWithIntactUserSpine(stored, contents)).toBe(true)
  })

  it("returns false when a stored user message's text changed", () => {
    const stored = [u1, m("a1"), u2].map(contentFingerprint)
    const contents = [u1, m("a1"), u("u2-edited"), u3]
    expect(isForwardTurnWithIntactUserSpine(stored, contents)).toBe(false)
  })

  it("returns false when a stored user message's images changed", () => {
    const withImg = { role: "user" as const, parts: [image("image/png", "abc")] }
    const withImg2 = { role: "user" as const, parts: [image("image/png", "abd")] }
    const stored = [contentFingerprint(withImg), contentFingerprint(m("a1"))]
    const contents = [withImg2, m("a1"), u1]
    expect(isForwardTurnWithIntactUserSpine(stored, contents)).toBe(false)
  })

  it("returns false when a user message is inserted where a stored model turn was", () => {
    const stored = [contentFingerprint(u1), contentFingerprint(m("a1")), contentFingerprint(u2)]
    const contents = [u1, u("inserted-user"), u2, u3]
    expect(isForwardTurnWithIntactUserSpine(stored, contents)).toBe(false)
  })

  it("returns false when a stored user message changed role to model", () => {
    const stored = [contentFingerprint(u1), contentFingerprint(u2)]
    const contents = [u1, m("now-model"), u3]
    expect(isForwardTurnWithIntactUserSpine(stored, contents)).toBe(false)
  })

  it("returns false for a stored fingerprint that is not valid JSON", () => {
    expect(isForwardTurnWithIntactUserSpine(["{not-json"], [u1, u2])).toBe(false)
  })

  it("returns false for a stored fingerprint lacking a role", () => {
    expect(isForwardTurnWithIntactUserSpine(['{"textParts":["u1"]}'], [u1, u2])).toBe(false)
  })

  it("treats v1 and v2 fingerprints compatibly: a stored v1 user fingerprint matches identical incoming user content", () => {
    const withImg = { role: "user" as const, parts: [image("image/png", "abc"), text("caption")] }
    const stored = [legacyContentFingerprint(withImg), contentFingerprint(m("a1"))]
    const contents = [withImg, m("a1"), u2]
    expect(isForwardTurnWithIntactUserSpine(stored, contents)).toBe(true)
  })
})

describe("planTurn forward-turn user-spine preservation (Batch A Task 3)", () => {
  it("forward turn with earlier model-text drift stays on delta with driftResync and sends only the tail", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1, a1, u2])
    const plan = map.planTurn("s", [u1, m("a1-edited"), u2, u3])

    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(3)
    expect(delta.promptBlocks).toEqual(blocks("u3"))
    expect(delta.driftResync).toBe(true)
  })

  it("commitDelta replaceFingerprints resyncs stored fingerprints; the next turn hits exact LCP delta without driftResync", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1, a1, u2])
    const drift = map.planTurn("s", [u1, m("a1-edited"), u2, u3])
    expect(drift.kind).toBe("delta")
    expect((drift as { driftResync?: true }).driftResync).toBe(true)

    const mapped = map.get("s")!
    map.commitDelta("s", mapped, [u3], { replaceFingerprints: [u1, m("a1-edited"), u2, u3] })
    expect(map.get("s")!.fingerprints).toEqual([u1, m("a1-edited"), u2, u3].map(contentFingerprint))

    const next = map.planTurn("s", [u1, m("a1-edited"), u2, u3, u2b])
    const delta = expectPlanKind(next, "delta")
    expect(delta.sentCount).toBe(4)
    expect(delta.promptBlocks).toEqual(blocks("u2-b"))
    expect(delta.driftResync).toBeUndefined()
  })

  it("user edit within the stored prefix plus an append falls back to replayFresh, never delta", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1, a1, u2])
    const plan = map.planTurn("s", [u1, a1, u("u2-edited"), u3])

    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual(blocks("u1", "a1", "u2-edited"))
    expect(replay.promptBlocks).toEqual(blocks("u3"))
  })

  it("revert without a checkpoint replays the full untrimmed prefix (no 16 KB cap)", () => {
    const map = new AcpSessionMap()
    const stored = Array.from({ length: 11 }, (_, i) =>
      i % 2 === 0
        ? u((`u${i}` + "x".repeat(2_000)).slice(0, 2_000))
        : m((`a${i}` + "x".repeat(2_000)).slice(0, 2_000)),
    )
    map.commitFresh("s", "agy-1", "gemini-2.5", stored)
    const contents = stored.slice(0, -1)
    const plan = map.planTurn("s", contents)

    const replay = expectPlanKind(plan, "replayFresh")
    // The surviving prefix excludes the last message (it becomes promptBlocks).
    const expectedPrefix = contents.slice(0, -1).flatMap((c) => c.parts)
    expect(replay.prefixBlocks).toEqual(geminiPartsToAcpBlocks(expectedPrefix))
    expect(replay.prefixBlocks).toHaveLength(contents.length - 1)
    const totalBytes = replay.prefixBlocks.reduce((sum, b) => sum + blockBytes(b), 0)
    // 9 blocks x 2,000 bytes = 18,000 bytes exceeds the 16,000 bytes the old
    // boundedPrefixBlocks cap (32,000 budget - 16,000 carve-out) would allow.
    expect(totalBytes).toBeGreaterThan(BOUNDED_HANDOFF_BUDGET_BYTES - CHECKPOINT_CARVE_OUT_CHARS)
    const last = contents[contents.length - 1]!
    expect(replay.promptBlocks).toEqual([{ type: "text", text: last.parts[0]!.text }])
  })

  it("authoritative revert to none (past compaction) replays the untrimmed prefix", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1, a1], { compactionEpoch: "msg_cmp_1" })
    const plan = map.planTurn("s", [u1, a1, u2], { authoritative: true, epoch: undefined })

    const replay = expectPlanKind(plan, "replayFresh")
    expect(replay.prefixBlocks).toEqual(blocks("u1", "a1"))
    expect(replay.promptBlocks).toEqual(blocks("u2"))
  })

  it("v1 stored fingerprint: model-text drift with an intact user spine -> delta with driftResync", () => {
    const map = new AcpSessionMap()
    map.restore("s", "agy-1", "gemini-4-neon", [u1, a1, u2].map(legacyContentFingerprint))
    expect(map.get("s")?.fingerprintVersion).toBe(1)

    const plan = map.planTurn("s", [u1, m("a1-edited"), u2, u3])
    const delta = expectPlanKind(plan, "delta")
    expect(delta.sentCount).toBe(3)
    expect(delta.promptBlocks).toEqual(blocks("u3"))
    expect(delta.driftResync).toBe(true)
  })

  it("v1 stored fingerprint: stored user text changed -> replayFresh", () => {
    const map = new AcpSessionMap()
    map.restore("s", "agy-1", "gemini-4-neon", [u1, a1, u2].map(legacyContentFingerprint))
    const plan = map.planTurn("s", [u("u1-edited"), a1, u2, u3])
    expectPlanKind(plan, "replayFresh")
  })

  it("v1 stored fingerprint with nested functionResponse image stays on delta (driftResync) when model turn drifts", () => {
    const map = new AcpSessionMap()
    const userToolImg: GeminiContent = {
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "read",
            response: { ok: true },
            parts: [{ inlineData: { mimeType: "image/png", data: "abc" } }],
          },
        },
      ],
    }
    // Restored without fingerprintVersion => v1 legacyContentFingerprint
    map.restore("s", "agy-1", "gemini-4-neon", [u1, a1, userToolImg].map(legacyContentFingerprint))
    const plan = map.planTurn("s", [u1, m("a1-drifted"), userToolImg, u3])
    const delta = expectPlanKind(plan, "delta")
    expect(delta.driftResync).toBe(true)
    expect(delta.sentCount).toBe(3)
    expect(delta.promptBlocks).toEqual([{ type: "text", text: "u3" }])
  })

  it("v2 stored fingerprint: stored user images changed -> replayFresh", () => {
    const map = new AcpSessionMap()
    const withImg = { role: "user" as const, parts: [image("image/png", "abc")] }
    map.commitFresh("s", "agy-1", "gemini-2.5", [withImg, m("a1"), u2])
    const plan = map.planTurn("s", [
      { role: "user" as const, parts: [image("image/png", "abd")] },
      m("a1"),
      u2,
      u3,
    ])
    expectPlanKind(plan, "replayFresh")
  })

  it("a user message shifted into a stored model position -> replayFresh (spine broken)", () => {
    const map = new AcpSessionMap()
    map.commitFresh("s", "agy-1", "gemini-2.5", [u1, a1, u2])
    const plan = map.planTurn("s", [u1, u("inserted-user"), u2, u3])
    expectPlanKind(plan, "replayFresh")
  })

  it("a stored fingerprint that is not valid JSON fails closed to replayFresh", () => {
    const map = new AcpSessionMap()
    map.restore("s", "agy-1", "gemini-4-neon", ["{not-json"])
    const plan = map.planTurn("s", [u1, a1, u2, u3])
    expectPlanKind(plan, "replayFresh")
  })

  it("a stored fingerprint lacking a role fails closed to replayFresh", () => {
    const map = new AcpSessionMap()
    map.restore("s", "agy-1", "gemini-4-neon", ['{"textParts":["u1"]}'])
    const plan = map.planTurn("s", [u1, u2, u3])
    expectPlanKind(plan, "replayFresh")
  })
})
