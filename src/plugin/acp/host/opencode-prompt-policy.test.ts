// Purpose: Tests toAcpSystemParts and applyPromptPolicy: OpenCode system parts adapted to flat ACP system parts, policy applied in place.
// Data & Logic Flow: toAcpSystemParts reads experimental.instructions key or text fallback; applyPromptPolicy trims via the policy, keeps surviving part objects by reference, appends the agy overlay once.
// Key Components: toAcpSystemParts, applyPromptPolicy, SystemPart, AcpSystemPart, AGY_OVERLAY_TEXT.

import { describe, expect, it } from "vitest"
import type { SystemPart } from "@opencode/ai"
import { AGY_OVERLAY_TEXT, buildAgyOverlay } from "../agy-overlay"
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

  it("appends dynamic Mode A overlay from buildAgyOverlay without disturbing kept parts", () => {
    const modeA = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: true,
      exposedToolSummary: ["subagent", "worktree:*", "mcp-profiles:*"],
    })
    const policy = createPromptPolicy({ overlay: modeA })
    const kept = part("base prompt", "workspace")
    const dropped = part("codemode", "core/codemode")
    const system = [dropped, kept]
    applyPromptPolicy(system, policy)

    expect(system).toHaveLength(2)
    expect(system[0]!).toBe(kept)
    expect(system[1]!.text).toBe(modeA)
    expect(system[1]!.text).toContain('ServerName="opencode-tools"')
    expect(system[1]!.text).toContain('ToolName="subagent"')
    expect(system[1]!.text).toContain('<background-result kind="subagent">')
    expect(system[1]!.text).toContain("worktree:*")
    expect(system[1]!.text).toContain("mcp-profiles:*")
    expect(system[1]!.text).not.toContain("desktop:*")
    expect(system[1]!.text.length / 3.5).toBeLessThan(1200)
  })

  it("appends Mode B overlay matching AGY_OVERLAY_TEXT when subagent is not bridged", () => {
    const modeB = buildAgyOverlay({ bridgeActive: false, subagentBridged: false })
    expect(modeB).toBe(AGY_OVERLAY_TEXT)
    const policy = createPromptPolicy({ overlay: modeB })
    const system = [part("base")]
    applyPromptPolicy(system, policy)

    expect(system.map((p) => p.text)).toEqual(["base", AGY_OVERLAY_TEXT])
    expect(system[1]!.text).not.toContain("opencode-tools")
    expect(system[1]!.text).not.toMatch(/\bsubagent\b/)
    expect(system[1]!.text).toContain("invoke_subagent")
    expect(system[1]!.text).toContain("research")
    expect(system[1]!.text).toContain("code-review")
    expect(system[1]!.text.length / 3.5).toBeLessThan(1200)
  })

  it("filters OpenCode v2 metadata.experimental.instructions arrays and drops the built-in harness prompt", () => {
    const policy = createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })
    const harness = {
      type: "text",
      text: "You are an AI agent running in OpenCode, a coding agent harness.\n# Harness\n...",
    } as SystemPart
    const joined = {
      type: "text",
      text: [
        "agents rules",
        "skill list",
        "codemode js",
        "codemode agents",
        "mcp guidance",
        "Wed Dec 30 2026",
        "<env>home</env>",
        "custom note",
      ].join("\n\n"),
      metadata: {
        experimental: {
          instructions: [
            { key: "core/instructions", text: "agents rules" },
            { key: "core/skill-guidance", text: "skill list" },
            { key: "core/codemode", text: "codemode js" },
            { key: "core/codemode-agents", text: "codemode agents" },
            { key: "core/mcp-guidance", text: "mcp guidance" },
            { key: "core/date", text: "Wed Dec 30 2026" },
            { key: "core/environment", text: "<env>home</env>" },
            { key: "user/custom", text: "custom note" },
          ],
        },
      },
    } as SystemPart
    const system = [harness, joined]
    applyPromptPolicy(system, policy)

    expect(system).toHaveLength(2)
    expect(system[0]!.text).toBe("agents rules\n\ncustom note")
    const meta = system[0]?.metadata as
      | { experimental?: { instructions?: Array<{ key: string }> } }
      | undefined
    expect(meta?.experimental?.instructions?.map((e) => e.key)).toEqual([
      "core/instructions",
      "user/custom",
    ])
    expect(system[1]!.text).toBe(AGY_OVERLAY_TEXT)
  })

  it("omits a metadata.experimental.instructions part when every entry is dropped and preserves custom agent system[0]", () => {
    const policy = createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })
    const customAgent = { type: "text", text: "You are a specialized release auditor." } as SystemPart
    const allDropped = {
      type: "text",
      text: "codemode js",
      metadata: {
        experimental: {
          instructions: [{ key: "core/codemode", text: "codemode js" }],
        },
      },
    } as SystemPart
    const system = [customAgent, allDropped]
    applyPromptPolicy(system, policy)

    expect(system).toHaveLength(2)
    expect(system[0]!).toBe(customAgent)
    expect(system[1]!.text).toBe(AGY_OVERLAY_TEXT)
  })
})
