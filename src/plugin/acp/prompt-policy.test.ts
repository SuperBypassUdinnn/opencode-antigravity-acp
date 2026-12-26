// Purpose: Tests the prompt policy: dropping OpenCode instruction parts, filtering reasoning parts, fingerprinting contents, composing PromptPolicy.
// Data & Logic Flow: trimSystemParts drops known keys and appends the agy overlay once; filterReasoningParts removes thought or signed parts; fingerprint ignores reasoning-only differences.
// Key Components: ACP_DROPPED_INSTRUCTION_KEYS, trimSystemParts, filterReasoningParts, fingerprintContents, createPromptPolicy.

import { describe, expect, it } from "vitest"
import { AGY_OVERLAY_TEXT } from "./agy-overlay"
import {
  ACP_DROPPED_INSTRUCTION_KEYS,
  createPromptPolicy,
  filterReasoningParts,
  fingerprintContents,
  trimSystemParts,
} from "./prompt-policy"
import type { PromptPolicy } from "./ports"
import type { GeminiContent } from "./session-map"

describe("ACP_DROPPED_INSTRUCTION_KEYS", () => {
  it("lists the observed OpenCode-only instruction keys", () => {
    expect(ACP_DROPPED_INSTRUCTION_KEYS).toEqual([
      "core/codemode",
      "core/skill-guidance",
      "core/reference-guidance",
      "core/mcp-instructions",
    ])
  })
})

describe("trimSystemParts", () => {
  it("drops the known OpenCode-only instruction parts", () => {
    const parts = [
      { text: "codemode rules", key: "core/codemode" },
      { text: "skill rules", key: "core/skill-guidance" },
      { text: "base prompt" },
      { text: "workspace rules", key: "workspace" },
    ]
    expect(trimSystemParts(parts).map((part) => part.text)).toEqual(["base prompt", "workspace rules"])
  })

  it("keeps unknown parts", () => {
    const parts = [{ text: "user instruction", key: "user/custom" }]
    expect(trimSystemParts(parts)).toHaveLength(1)
  })

  it("keeps parts without a key", () => {
    const parts = [{ text: "base prompt" }, { text: "also kept" }]
    expect(trimSystemParts(parts).map((part) => part.text)).toEqual(["base prompt", "also kept"])
  })

  it("appends the agy overlay once", () => {
    const parts = trimSystemParts([{ text: "base" }], AGY_OVERLAY_TEXT)
    expect(parts.filter((part) => part.text === AGY_OVERLAY_TEXT)).toHaveLength(1)
    expect(parts.at(-1)?.key).toBeUndefined()
  })

  it("does not append the overlay when none is configured", () => {
    const parts = trimSystemParts([{ text: "base" }])
    expect(parts).toHaveLength(1)
  })
})

describe("filterReasoningParts", () => {
  it("removes reasoning parts from the outgoing contents", () => {
    const contents: GeminiContent[] = [
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ text: "reasoning", thought: true }, { text: "answer" }] },
    ]
    expect(filterReasoningParts(contents)[1]?.parts).toEqual([{ text: "answer" }])
  })

  it("removes parts that carry a thinking signature", () => {
    const contents: GeminiContent[] = [{ role: "model", parts: [{ text: "signed", thoughtSignature: "sig" }] }]
    expect(filterReasoningParts(contents)[0]?.parts).toEqual([])
  })

  it("drops a part carrying both thought and a signature", () => {
    const contents: GeminiContent[] = [{ role: "model", parts: [{ text: "reasoning", thought: true, thoughtSignature: "sig" }] }]
    expect(filterReasoningParts(contents)[0]?.parts).toEqual([])
  })

  it("returns the contents unchanged when nothing was removed", () => {
    const contents: GeminiContent[] = [{ role: "user", parts: [{ text: "hello" }] }]
    expect(filterReasoningParts(contents)).toBe(contents)
  })
})

describe("fingerprintContents", () => {
  it("keeps the fingerprint stable across reasoning-only differences", () => {
    const a: GeminiContent[] = [{ role: "user", parts: [{ text: "hello" }] }]
    const b: GeminiContent[] = [
      { role: "user", parts: [{ text: "hello" }] },
      { role: "user", parts: [{ text: "reasoning", thought: true }] },
    ]
    expect(fingerprintContents(filterReasoningParts(b))).toBe(fingerprintContents(filterReasoningParts(a)))
  })

  it("differs when visible text differs", () => {
    const a: GeminiContent[] = [{ role: "user", parts: [{ text: "hello" }] }]
    const b: GeminiContent[] = [{ role: "user", parts: [{ text: "hello!" }] }]
    expect(fingerprintContents(a)).not.toBe(fingerprintContents(b))
  })
})

describe("createPromptPolicy", () => {
  it("builds a PromptPolicy that trims, filters, and fingerprints", () => {
    const policy: PromptPolicy = createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })
    const parts = [
      { text: "codemode", key: "core/codemode" },
      { text: "keep me" },
    ]
    const trimmed = policy.systemParts(parts)
    expect(trimmed.map((part) => part.text)).toEqual(["keep me", AGY_OVERLAY_TEXT])
    const contents: GeminiContent[] = [
      { role: "model", parts: [{ text: "thought", thought: true }, { text: "answer" }] },
    ]
    expect(policy.filterContents(contents)[0]?.parts).toEqual([{ text: "answer" }])
    expect(typeof policy.fingerprint(contents)).toBe("string")
  })
})
