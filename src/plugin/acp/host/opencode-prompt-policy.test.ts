// Purpose: Tests toAcpSystemParts and applyPromptPolicy: OpenCode system parts adapted to flat ACP system parts, policy applied in place.
// Data & Logic Flow: toAcpSystemParts reads experimental.instructions key or text fallback; applyPromptPolicy trims via the policy, keeps surviving part objects by reference, appends the agy overlay once.
// Key Components: toAcpSystemParts, applyPromptPolicy, SystemPart, AcpSystemPart, AGY_OVERLAY_TEXT.

import { describe, expect, it } from "vitest"
import type { SystemPart } from "@opencode/ai"
import { AGY_OVERLAY_TEXT } from "../agy-overlay"
import { createPromptPolicy } from "../prompt-policy"
import { applyPromptPolicy, toAcpSystemParts } from "./opencode-prompt-policy"

function part(text: string, key?: string): SystemPart {
  return {
    type: "text",
    text,
    ...(key === undefined ? {} : { experimental: { instructions: { key } } }),
  } as SystemPart
}

describe("toAcpSystemParts", () => {
  it("reads the key from experimental.instructions.key", () => {
    const parts = toAcpSystemParts([part("codemode", "core/codemode"), part("base")])
    expect(parts).toEqual([{ text: "codemode", key: "core/codemode" }, { text: "base" }])
  })
})

describe("applyPromptPolicy", () => {
  it("keeps the surviving part's object when a dropped part shares its text", () => {
    const policy = createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })
    const kept = part("shared text", "workspace")
    const dropped = part("shared text", "core/codemode")
    const system = [kept, dropped]
    applyPromptPolicy(system, policy)
    // The dropped part's object must not survive; the kept part's object must.
    expect(system).toHaveLength(2)
    expect(system[0]!).toBe(kept)
    expect(system[0]!.text).toBe("shared text")
    expect(system[1]!.text).toBe(AGY_OVERLAY_TEXT)
    expect(system).not.toContain(dropped)
  })

  it("keeps unknown parts in order and appends the overlay once", () => {
    const policy = createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })
    const system = [part("user/custom", "user/custom"), part("base")]
    applyPromptPolicy(system, policy)
    expect(system.map((p) => p.text)).toEqual(["user/custom", "base", AGY_OVERLAY_TEXT])
  })
})
