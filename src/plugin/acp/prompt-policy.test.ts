// Purpose: Tests the prompt policy: dropping OpenCode instruction parts, filtering reasoning parts, fingerprinting contents, composing PromptPolicy.
// Data & Logic Flow: trimSystemParts drops known keys and appends the agy overlay once; filterReasoningParts removes thought or signed parts; fingerprint ignores reasoning-only differences.
// Key Components: ACP_DROPPED_INSTRUCTION_KEYS, trimSystemParts, filterReasoningParts, fingerprintContents, createPromptPolicy.

import { describe, expect, it } from "vitest"
import { AGY_OVERLAY_TEXT, buildAgyOverlay, type AgyOverlayOptions } from "./agy-overlay"
import {
  ACP_DROPPED_INSTRUCTION_KEYS,
  analyzeWorkspaceRuleDedupe,
  createPromptPolicy,
  deduplicateWorkspaceRules,
  filterReasoningParts,
  fingerprintContents,
  trimSystemParts,
  type WorkspaceRuleDedupeEntry,
  type WorkspaceRuleDedupeReason,
} from "./prompt-policy"
import type { PromptPolicy } from "./ports"
import type { GeminiContent } from "./session-map"

describe("ACP_DROPPED_INSTRUCTION_KEYS", () => {
  it("lists the observed OpenCode-only instruction keys", () => {
    expect(ACP_DROPPED_INSTRUCTION_KEYS).toEqual([
      "core/codemode",
      "core/codemode-file",
      "core/codemode-agents",
      "core/skill-guidance",
      "core/reference-guidance",
      "core/mcp-guidance",
      "core/mcp-instructions",
      "core/date",
      "core/environment",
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

  it("preserves functionCall, inlineData, and fileData carrying Gemini 3 thoughtSignature while stripping the signature", () => {
    const contents: GeminiContent[] = [
      {
        role: "model",
        parts: [
          { text: "thinking", thought: true, thoughtSignature: "sig-thought" },
          {
            functionCall: { id: "c1", name: "read", args: { path: "a.ts" } },
            thoughtSignature: "skip_thought_signature_validator",
          },
          {
            inlineData: { mimeType: "image/png", data: "abc" },
            thoughtSignature: "sig-img",
          },
          {
            fileData: { mimeType: "application/pdf", fileUri: "gs://x/y.pdf" },
            thoughtSignature: "sig-file",
          },
          {
            executableCode: { language: "PYTHON", code: "print(1)" },
            thoughtSignature: "sig-exec",
          } as unknown as GeminiContent["parts"][number],
        ],
      },
    ]
    expect(filterReasoningParts(contents)).toEqual([
      {
        role: "model",
        parts: [
          { functionCall: { id: "c1", name: "read", args: { path: "a.ts" } } },
          { inlineData: { mimeType: "image/png", data: "abc" } },
          { fileData: { mimeType: "application/pdf", fileUri: "gs://x/y.pdf" } },
          { executableCode: { language: "PYTHON", code: "print(1)" } },
        ],
      },
    ])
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

  it("includes tool-only messages and ignores thoughtSignature on functionCall", () => {
    const a: GeminiContent[] = [
      { role: "model", parts: [{ functionCall: { id: "c1", name: "read", args: { path: "a.ts" } } }] },
    ]
    const aSigned: GeminiContent[] = [
      {
        role: "model",
        parts: [
          {
            functionCall: { id: "c1", name: "read", args: { path: "a.ts" } },
            thoughtSignature: "skip_thought_signature_validator",
          },
        ],
      },
    ]
    const b: GeminiContent[] = [
      { role: "model", parts: [{ functionCall: { id: "c1", name: "read", args: { path: "b.ts" } } }] },
    ]
    expect(fingerprintContents(a)).toBe(fingerprintContents(aSigned))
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

function estimateTokens(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length
  return Math.max(Math.ceil(text.length / 3.5), Math.ceil(words * 1.35))
}

describe("buildAgyOverlay", () => {
  it("builds Mode A overlay when subagentBridged is true", () => {
    const options: AgyOverlayOptions = {
      bridgeActive: true,
      subagentBridged: true,
      exposedToolSummary: ["subagent", "worktree:*", "mcp-profiles:*"],
    }
    const overlay = buildAgyOverlay(options)

    expect(overlay).toContain('ServerName="opencode-tools"')
    expect(overlay).toContain('ToolName="subagent"')
    expect(overlay).toContain("code review")
    expect(overlay).toContain("research")
    expect(overlay).not.toContain("SDD")
    expect(overlay).toContain('<background-result kind="subagent">')
    expect(overlay).toContain("running")
    expect(overlay).toContain("sessionID")
    expect(overlay).toMatch(/never\s+sleep,\s+poll/i)
    expect(overlay).toMatch(/invoke_subagent.*explicitly requested by the user/i)

    expect(overlay).toContain("subagent")
    expect(overlay).toContain("worktree:*")
    expect(overlay).toContain("mcp-profiles:*")
    expect(overlay).not.toContain("desktop:*")
    expect(overlay).not.toContain("screenshot:*")

    expect(overlay).toMatch(/do not\s+switch\s+OpenCode\s+modes/i)
    expect(overlay).toMatch(/directly\s+control\s+the\s+OpenCode\s+conversation\s+flow/i)
    expect(estimateTokens(overlay)).toBeLessThan(1200)
  })

  it("deduplicates and omits empty exposedToolSummary in Mode A", () => {
    const emptyOverlay = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: true,
      exposedToolSummary: [],
    })
    expect(emptyOverlay).not.toContain("Exposed opencode-tools:")
    expect(estimateTokens(emptyOverlay)).toBeLessThan(1200)

    const dedupedOverlay = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: true,
      exposedToolSummary: ["  worktree:*  ", "", "worktree:*", "skill"],
    })
    const summaryLine = dedupedOverlay
      .split("\n")
      .find((line) => line.startsWith("Exposed opencode-tools:"))
    expect(summaryLine).toBe("Exposed opencode-tools: worktree:*, skill.")
  })

  it("caps an oversized exposedToolSummary to stay under the token budget", () => {
    const hugeSummary = Array.from(
      { length: 200 },
      (_, index) => `namespace_${index}_tool_${"x".repeat(80)}`,
    )
    const overlay = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: true,
      exposedToolSummary: hugeSummary,
    })
    expect(overlay).toMatch(/\(\+\d+ more\)/)
    expect(estimateTokens(overlay)).toBeLessThan(1200)
  })

  it("builds Mode B overlay when subagentBridged is false or omitted", () => {
    const modeB = buildAgyOverlay({ bridgeActive: false, subagentBridged: false })
    const defaultOverlay = buildAgyOverlay()

    expect(modeB).toBe(defaultOverlay)
    expect(AGY_OVERLAY_TEXT).toBe(modeB)

    expect(modeB).toContain("You are a worker: OpenCode drives the session.")
    expect(modeB).toMatch(/writer or implementer subagents/i)
    expect(modeB).toMatch(/switch OpenCode modes/i)
    expect(modeB).toMatch(/directly control the OpenCode conversation flow/i)

    expect(modeB).toContain("invoke_subagent")
    expect(modeB).toMatch(/bounded read-only work/i)
    expect(modeB).toContain("research")
    expect(modeB).toContain("code-review")
    expect(modeB).not.toContain("SDD")
    expect(modeB).not.toContain("Standards + Spec")

    expect(modeB).not.toContain("opencode-tools")
    expect(modeB).not.toMatch(/\bsubagent\b/)
    expect(estimateTokens(modeB)).toBeLessThan(1200)
  })

  it("keeps Mode B when bridgeActive is true but subagent is not bridged", () => {
    const overlay = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: false,
      exposedToolSummary: ["worktree:*"],
    })
    expect(overlay).toBe(AGY_OVERLAY_TEXT)
    expect(overlay).not.toContain("opencode-tools")
    expect(overlay).not.toContain("worktree:*")
  })

  it("guides agy to slice logs with read_file and summarize verbose run_command output", () => {
    for (const overlay of [
      AGY_OVERLAY_TEXT,
      buildAgyOverlay({ bridgeActive: true, subagentBridged: true, exposedToolSummary: ["subagent"] }),
    ]) {
      expect(overlay).toContain("StartLine/EndLine")
      expect(overlay).toContain("compact error/summary lines")
      expect(overlay).not.toContain("test-gate")
      expect(overlay).not.toContain("/tmp/opencode")
      expect(estimateTokens(overlay)).toBeLessThan(1200)
    }
  })

  it("directs shell execution through the bridged opencode-tools shell tool when shellBridged is true", () => {
    const bridged = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: true,
      shellBridged: true,
      exposedToolSummary: ["shell", "subagent"],
    })
    expect(bridged).toContain("- shell:")
    expect(bridged).toContain('ServerName="opencode-tools"')
    expect(bridged).toContain('ToolName="shell"')
    expect(bridged).toContain("{ command, description, workdir?, timeout? }")
    expect(bridged).toContain("compact error/summary lines")
    expect(bridged).not.toContain("test-gate")
    expect(bridged).not.toContain("/tmp/opencode")
    // The native run_command bullet is replaced, not present alongside.
    expect(bridged).not.toContain("- run_command:")
    expect(estimateTokens(bridged)).toBeLessThan(1200)

    // Mode A without shell bridging keeps the native run_command bullet.
    const modeA = buildAgyOverlay({
      bridgeActive: true,
      subagentBridged: true,
      shellBridged: false,
      exposedToolSummary: ["shell", "subagent"],
    })
    expect(modeA).toContain("- run_command:")
    expect(modeA).not.toContain("- shell:")
    expect(estimateTokens(modeA)).toBeLessThan(1200)
  })

  it("keeps Mode B byte-identical to AGY_OVERLAY_TEXT regardless of shellBridged", () => {
    const modeBDefault = buildAgyOverlay({ bridgeActive: false, subagentBridged: false })
    const modeBExplicit = buildAgyOverlay({ bridgeActive: false, subagentBridged: false, shellBridged: true })
    expect(modeBDefault).toBe(AGY_OVERLAY_TEXT)
    expect(modeBExplicit).toBe(AGY_OVERLAY_TEXT)
    expect(modeBExplicit).toContain("- run_command:")
    expect(modeBExplicit).not.toContain("- shell:")
    expect(estimateTokens(modeBExplicit)).toBeLessThan(1200)
  })
})

describe("deduplicateWorkspaceRules", () => {
  const cwd = "/work/repo"
  const globalPath = "/home/u/.config/opencode/AGENTS.md"
  const repoAgentsPath = "/work/repo/AGENTS.md"
  const parentAgentsPath = "/work/AGENTS.md"
  const repoAgents = "# Repo AGENTS\n- rule A\n- rule B\n"
  const files: Record<string, string> = {
    [repoAgentsPath]: repoAgents,
  }
  const reader = (p: string): string | undefined => files[p]

  it("strips only the matching workspace AGENTS.md block and preserves global, parent, and trailing sections", () => {
    const prompt = [
      "<available_skills>\n- s1\n</available_skills>",
      `Instructions from: ${globalPath}\n# Global\n- keep global`,
      `Instructions from: ${repoAgentsPath}\n${repoAgents}\n`,
      `Instructions from: ${parentAgentsPath}\n# Parent\n- keep parent`,
      "Today's date: Wed Dec 30 2026",
    ].join("\n\n")

    const deduped = deduplicateWorkspaceRules(prompt, [cwd], reader)
    expect(deduped).not.toContain(`Instructions from: ${repoAgentsPath}`)
    expect(deduped).not.toContain("# Repo AGENTS")
    expect(deduped).toContain(`Instructions from: ${globalPath}\n# Global\n- keep global`)
    expect(deduped).toContain(`Instructions from: ${parentAgentsPath}\n# Parent\n- keep parent`)
    expect(deduped).toContain("Today's date: Wed Dec 30 2026")
  })

  it("strips a matching block at the start or end cleanly", () => {
    const atStart = `Instructions from: ${repoAgentsPath}\n${repoAgents}\n\nNext section`
    expect(deduplicateWorkspaceRules(atStart, [cwd], reader)).toBe("Next section")

    const atEnd = `Header\n\nInstructions from: ${repoAgentsPath}\n${repoAgents}`
    expect(deduplicateWorkspaceRules(atEnd, [cwd], reader)).toBe("Header")
  })

  it("fails closed when the disk file is unreadable, differs, or is only a prefix of a longer block", () => {
    const modifiedPrompt = `Header\n\nInstructions from: ${repoAgentsPath}\n# Repo AGENTS\n- rule A\n- rule MODIFIED\n\nFooter`
    const extraLinePrompt = `Header\n\nInstructions from: ${repoAgentsPath}\n${repoAgents.trimEnd()}\n- rule C added before disk shrink\n\nFooter`
    const sameLineSuffixPrompt = `Header\n\nInstructions from: ${repoAgentsPath}\n${repoAgents.trimEnd()} extra\n\nFooter`
    expect(deduplicateWorkspaceRules(modifiedPrompt, [cwd], reader)).toBe(modifiedPrompt)
    expect(deduplicateWorkspaceRules(extraLinePrompt, [cwd], reader)).toBe(extraLinePrompt)
    expect(deduplicateWorkspaceRules(sameLineSuffixPrompt, [cwd], reader)).toBe(sameLineSuffixPrompt)
    expect(deduplicateWorkspaceRules(modifiedPrompt, [cwd], () => undefined)).toBe(modifiedPrompt)
  })

  it("leaves prompts untouched when no Instructions from header or workspace dir is present", () => {
    expect(deduplicateWorkspaceRules("plain system prompt", [cwd], reader)).toBe("plain system prompt")
    expect(deduplicateWorkspaceRules(`Instructions from: ${repoAgentsPath}\n${repoAgents}`, [], reader)).toContain(repoAgentsPath)
  })
})

describe("analyzeWorkspaceRuleDedupe", () => {
  const cwd = "/work/repo"
  const repoAgentsPath = "/work/repo/AGENTS.md"
  const repoAgents = "# Repo AGENTS\n- rule A\n- rule B\n"

  const cases: Array<{
    name: string
    prompt: string
    dirs: readonly string[]
    reader: (filePath: string) => string | undefined
    expectedReason: WorkspaceRuleDedupeReason
    checkEntry?: (entry: WorkspaceRuleDedupeEntry) => void
  }> = [
    {
      name: "stripped",
      prompt: `Header\n\nInstructions from: ${repoAgentsPath}\n${repoAgents}\n\nFooter`,
      dirs: [cwd],
      reader: () => repoAgents,
      expectedReason: "stripped",
    },
    {
      name: "no-header-prefix",
      prompt: "plain system prompt without instructions header",
      dirs: [cwd],
      reader: () => repoAgents,
      expectedReason: "no-header-prefix",
    },
    {
      name: "no-workspace-dir",
      prompt: `Instructions from: ${repoAgentsPath}\n${repoAgents}`,
      dirs: ["", ""],
      reader: () => repoAgents,
      expectedReason: "no-workspace-dir",
    },
    {
      name: "header-not-found",
      prompt: "Instructions from: /other/repo/AGENTS.md\n# Other\n",
      dirs: [cwd],
      reader: () => repoAgents,
      expectedReason: "header-not-found",
    },
    {
      name: "unreadable-or-empty (undefined)",
      prompt: `Instructions from: ${repoAgentsPath}\n${repoAgents}`,
      dirs: [cwd],
      reader: () => undefined,
      expectedReason: "unreadable-or-empty",
    },
    {
      name: "unreadable-or-empty (whitespace only)",
      prompt: `Instructions from: ${repoAgentsPath}\n${repoAgents}`,
      dirs: [cwd],
      reader: () => "   \n\t\n",
      expectedReason: "unreadable-or-empty",
    },
    {
      name: "content-mismatch",
      prompt: `Header\n\nInstructions from: ${repoAgentsPath}\n# Repo AGENTS\n- rule X\n\nFooter`,
      dirs: [cwd],
      reader: () => repoAgents,
      expectedReason: "content-mismatch",
      checkEntry: (entry) => {
        expect(entry.firstDiffOffset).toBe("# Repo AGENTS\n- rule ".length)
        expect(entry.diskLength).toBe(repoAgents.trimEnd().length)
        expect(entry.blockLength).toBe("# Repo AGENTS\n- rule X".length)
      },
    },
    {
      name: "boundary-rejected",
      prompt: `Header\n\nInstructions from: ${repoAgentsPath}\n${repoAgents.trimEnd()}\n- trailing line\n\nFooter`,
      dirs: [cwd],
      reader: () => repoAgents,
      expectedReason: "boundary-rejected",
    },
  ]

  it.each(cases)("$name", ({ prompt, dirs, reader, expectedReason, checkEntry }) => {
    const analyzed = analyzeWorkspaceRuleDedupe(prompt, dirs, reader)
    expect(analyzed.entries).toHaveLength(1)
    const entry = analyzed.entries[0]!
    expect(entry.reason).toBe(expectedReason)
    if (expectedReason === "stripped") {
      expect(analyzed.result).toBe("Header\n\nFooter")
    } else {
      expect(analyzed.result).toBe(prompt)
    }
    checkEntry?.(entry)
  })

  it("strips a block whose header path and/or body were pseudonymized upstream", () => {
    const s = "\u00a7"
    const maskedCwd = "/work/repo"
    const maskedPath = `/work/${s}owner1${s}/AGENTS.md`
    const rawBody = "# Repo AGENTS\n- owner alice\n- rule B\n"
    const mask = (text: string): string =>
      text.replaceAll("/work/repo/AGENTS.md", maskedPath).replaceAll("alice", `${s}user1${s}`)

    const bothMasked = `Header\n\nInstructions from: ${maskedPath}\n${mask(rawBody)}\n\nFooter`
    const analyzedBoth = analyzeWorkspaceRuleDedupe(bothMasked, [maskedCwd], () => rawBody, mask)
    expect(analyzedBoth.result).toBe("Header\n\nFooter")
    expect(analyzedBoth.entries).toEqual([
      {
        dir: maskedCwd,
        candidate: `${maskedCwd}/AGENTS.md`,
        reason: "stripped",
        matchedForm: "masked",
      },
    ])

    const bodyOnlyMasked = `Header\n\nInstructions from: ${maskedCwd}/AGENTS.md\n${mask(rawBody)}\n\nFooter`
    const analyzedBodyOnly = analyzeWorkspaceRuleDedupe(
      bodyOnlyMasked,
      [maskedCwd],
      () => rawBody,
      mask,
    )
    expect(analyzedBodyOnly.result).toBe("Header\n\nFooter")
    expect(analyzedBodyOnly.entries[0]?.matchedForm).toBe("masked")

    // Without maskForMatch, a masked header reports header-not-found and leaves prompt intact.
    const withoutMask = analyzeWorkspaceRuleDedupe(bothMasked, [maskedCwd], () => rawBody)
    expect(withoutMask.result).toBe(bothMasked)
    expect(withoutMask.entries[0]?.reason).toBe("header-not-found")
  })

  it("fails closed when a masked block differs from masked disk content or fails boundary checks", () => {
    const s = "\u00a7"
    const maskedCwd = "/work/repo"
    const maskedPath = `/work/${s}owner1${s}/AGENTS.md`
    const rawBody = "# Repo AGENTS\n- owner alice\n"
    const mask = (text: string): string =>
      text.replaceAll("/work/repo/AGENTS.md", maskedPath).replaceAll("alice", `${s}user1${s}`)

    const modified = `Header\n\nInstructions from: ${maskedPath}\n# Repo AGENTS\n- owner ${s}other1${s}\n\nFooter`
    const mismatch = analyzeWorkspaceRuleDedupe(modified, [maskedCwd], () => rawBody, mask)
    expect(mismatch.result).toBe(modified)
    expect(mismatch.entries[0]?.reason).toBe("content-mismatch")

    const longer = `Header\n\nInstructions from: ${maskedPath}\n${mask(rawBody).trimEnd()}\n- extra rule\n\nFooter`
    const boundary = analyzeWorkspaceRuleDedupe(longer, [maskedCwd], () => rawBody, mask)
    expect(boundary.result).toBe(longer)
    expect(boundary.entries[0]?.reason).toBe("boundary-rejected")
  })
})
