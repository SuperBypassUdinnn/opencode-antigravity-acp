// Purpose: Unit tests for the executable policy-enforcer PreToolUse hook: Mode A deny remediation, allowlisted conversation exemption, child non-inheritance, Mode B pass-through, and fail-open logging on missing/corrupt state or malformed stdin.
// Data & Logic Flow: main(argv, stdin) reads argv[2] state.json, evaluates stdin payload, and prints a decision JSON object or {}.
// Key Components: main.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { main } from "./agy-policy-enforcer"
import { createPolicyEnforcerState, policyEnforcerPaths, writePolicyEnforcerStateAtomic } from "./state"

function payload(toolName: string, conversationId?: string): string {
  return JSON.stringify({
    toolCall: {
      id: "call_1",
      name: toolName,
      args: { Role: "alpha", TypeName: "self", Model: "inherit", Prompt: "secret" },
    },
    ...(conversationId !== undefined ? { conversationId } : {}),
  })
}

describe("policy-enforcer hook main", () => {
  let root: string
  let statePath: string
  let logPath: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "policy-enforcer-hook-"))
    const paths = policyEnforcerPaths(root)
    statePath = paths.statePath
    logPath = paths.logPath
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function writeState(overrides: {
    subagentBridged?: boolean
    guardEnabled?: boolean
    shellBridged?: boolean
    shellGuardEnabled?: boolean
    externalRulesPath?: string
    conversations?: Record<string, { openCodeSessionID?: string; allowNativeInvokeSubagent?: boolean; allowNativeRunCommand?: boolean }>
  } = {}): void {
    writePolicyEnforcerStateAtomic(
      statePath,
      createPolicyEnforcerState({
        subagentBridged: overrides.subagentBridged ?? true,
        guardEnabled: overrides.guardEnabled ?? true,
        shellBridged: overrides.shellBridged,
        shellGuardEnabled: overrides.shellGuardEnabled,
        externalRulesPath: overrides.externalRulesPath,
        conversations: overrides.conversations ?? {},
      }),
    )
  }

  function run(toolName: string, conversationId?: string): unknown {
    const result = main(["node", "agy-policy-enforcer.js", statePath], payload(toolName, conversationId))
    expect(result.exitCode).toBe(0)
    return JSON.parse(result.stdout) as unknown
  }

  it("denies native invoke_subagent in Mode A with remediation naming the config key and session id", () => {
    writeState({
      conversations: {
        "conv-primary": { openCodeSessionID: "ses_primary", allowNativeInvokeSubagent: false },
      },
    })
    const decision = run("invoke_subagent", "conv-primary") as { decision?: string; reason?: string }
    expect(decision.decision).toBe("deny")
    expect(decision.reason).toContain("acp_native_subagent_allowlist")
    expect(decision.reason).toContain("ses_primary")
    expect(decision.reason).toContain("call_mcp_tool")
    expect(decision.reason).toContain("opencode-tools")
    expect(decision.reason).not.toContain("secret")
    expect(existsSync(logPath)).toBe(false)
  })

  it("allows the explicitly allowlisted conversation but still denies unmapped child/shadow conversations", () => {
    writeState({
      conversations: {
        "conv-parent": { openCodeSessionID: "ses_parent", allowNativeInvokeSubagent: true },
      },
    })
    expect(run("invoke_subagent", "conv-parent")).toEqual({})
    // Bridged child/shadow conversation ids are not mapped to the parent session.
    expect(run("invoke_subagent", "conv-child")).toMatchObject({ decision: "deny" })
    expect(run("invoke_subagent", "conv-shadow")).toMatchObject({ decision: "deny" })
  })

  it("passes through Mode B, guard disabled, other tools, and valid payloads without tool calls", () => {
    writeState({ subagentBridged: false })
    expect(run("invoke_subagent", "conv-1")).toEqual({})

    writeState({ subagentBridged: true, guardEnabled: false })
    expect(run("invoke_subagent", "conv-1")).toEqual({})

    writeState()
    expect(run("run_command", "conv-1")).toEqual({})
    const empty = main(["node", "agy-policy-enforcer.js", statePath], "{}")
    expect(empty).toEqual({ stdout: "{}", exitCode: 0 })
    expect(existsSync(logPath)).toBe(false)
  })

  describe("native run_command guard (Mode A shell bridge)", () => {
    it("denies run_command in Mode A shell bridge with the shell remediation", () => {
      writeState({
        shellBridged: true,
        shellGuardEnabled: true,
        conversations: {
          "conv-primary": { openCodeSessionID: "ses_primary", allowNativeRunCommand: false },
        },
      })
      const decision = run("run_command", "conv-primary") as { decision?: string; reason?: string }
      expect(decision.decision).toBe("deny")
      expect(decision.reason).toContain("Native run_command is disabled while OpenCode's shell tool is bridged in Mode A.")
      expect(decision.reason).toContain('call_mcp_tool(ServerName="opencode-tools", ToolName="shell", Arguments={ command, description, workdir?, timeout? })')
      expect(decision.reason).toContain("commands appear in OpenCode's Shell tab and can be interrupted individually")
      expect(decision.reason).toContain("OpenCode session ses_primary")
      expect(decision.reason).toContain("acp_native_shell_allowlist")
      expect(decision.reason).toContain("(guard toggle: acp_native_shell_guard)")
      expect(decision.reason).not.toContain("secret")
      expect(existsSync(logPath)).toBe(false)
    })

    it("allows run_command for the allowlisted session and denies unmapped child/shadow sessions", () => {
      writeState({
        shellBridged: true,
        shellGuardEnabled: true,
        conversations: {
          "conv-parent": { openCodeSessionID: "ses_parent", allowNativeRunCommand: true },
        },
      })
      expect(run("run_command", "conv-parent")).toEqual({})
      // Bridged child/shadow conversation ids are not mapped to the parent session.
      expect(run("run_command", "conv-child")).toMatchObject({ decision: "deny" })
    })

    it("passes through run_command when shell is not bridged or the guard is disabled", () => {
      writeState({ shellBridged: false, shellGuardEnabled: true })
      expect(run("run_command", "conv-1")).toEqual({})

      writeState({ shellBridged: true, shellGuardEnabled: false })
      expect(run("run_command", "conv-1")).toEqual({})
    })

    it("fails open with {} and logs when state is missing, corrupt, or invalid", () => {
      // Missing state.
      const missing = main(["node", "agy-policy-enforcer.js", statePath], payload("run_command", "conv"))
      expect(missing).toEqual({ stdout: "{}", exitCode: 0 })
      const lines = readFileSync(logPath, "utf8").trimEnd().split("\n")
      expect(JSON.parse(lines[0]!)).toMatchObject({ event: "state-unreadable" })

      // Corrupt state.
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, "{not json", "utf8")
      expect(main(["node", "agy-policy-enforcer.js", statePath], payload("run_command", "conv"))).toEqual({
        stdout: "{}",
        exitCode: 0,
      })

      // Structurally invalid state: shellGuardEnabled is not a boolean.
      writeFileSync(statePath, JSON.stringify({ v: 1, shellGuardEnabled: "yes" }), "utf8")
      expect(main(["node", "agy-policy-enforcer.js", statePath], payload("run_command", "conv"))).toEqual({
        stdout: "{}",
        exitCode: 0,
      })
      const events = readFileSync(logPath, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => (JSON.parse(line) as { event: string }).event)
      expect(events).toContain("state-invalid")
    })
  })

  it("fails open with {} and logs synchronously when state is missing", () => {
    const result = main(["node", "agy-policy-enforcer.js", statePath], payload("invoke_subagent", "conv"))
    expect(result).toEqual({ stdout: "{}", exitCode: 0 })
    const lines = readFileSync(logPath, "utf8").trimEnd().split("\n")
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "state-unreadable" })
  })

  it("fails open with {} and logs when state is corrupt or structurally invalid", () => {
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, "{not json", "utf8")
    expect(main(["node", "agy-policy-enforcer.js", statePath], payload("invoke_subagent", "conv"))).toEqual({
      stdout: "{}",
      exitCode: 0,
    })
    writeFileSync(statePath, JSON.stringify({ v: 1, subagentBridged: "yes" }), "utf8")
    expect(main(["node", "agy-policy-enforcer.js", statePath], payload("invoke_subagent", "conv"))).toEqual({
      stdout: "{}",
      exitCode: 0,
    })
    const events = readFileSync(logPath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as { event: string }).event)
    expect(events).toEqual(["state-corrupt", "state-invalid"])
  })

  it("fails open with {} and logs when stdin is malformed", () => {
    writeState()
    expect(main(["node", "agy-policy-enforcer.js", statePath], "not json")).toEqual({
      stdout: "{}",
      exitCode: 0,
    })
    expect(readFileSync(logPath, "utf8")).toContain("invalid-stdin")
  })

  it("fails open without logging when the baked state path argument is absent", () => {
    expect(main(["node", "agy-policy-enforcer.js"], payload("invoke_subagent", "conv"))).toEqual({
      stdout: "{}",
      exitCode: 0,
    })
  })

  it("loads external protected-root and claim-registry rules and fails open when missing or corrupt", () => {
    const repo = join(root, "protected-repo")
    const rulesPath = join(root, "external-rules.json")
    const registryPath = join(root, "registry.json")
    writeState({
      subagentBridged: false,
      shellBridged: false,
      shellGuardEnabled: false,
      externalRulesPath: rulesPath,
      conversations: {
        "conv-1": { openCodeSessionID: "ses_alpha123", allowNativeRunCommand: true },
      },
    })

    // Missing external-rules.json fails open silently (no log noise for upstream users).
    const editPayload = JSON.stringify({
      toolCall: { name: "write_file", input: { Path: join(repo, "file.md") } },
      conversationId: "conv-1",
    })
    expect(main(["node", "agy-policy-enforcer.js", statePath], editPayload)).toEqual({
      stdout: "{}",
      exitCode: 0,
    })
    expect(existsSync(logPath)).toBe(false)

    // Valid rules deny main-tree write_file and foreign-claimed worktree edit.
    writeFileSync(
      rulesPath,
      JSON.stringify({ protectedRoots: [repo], claimRegistryPath: registryPath, claimTtlMs: 60_000 }),
      "utf8",
    )
    const deniedMain = JSON.parse(
      main(["node", "agy-policy-enforcer.js", statePath], editPayload).stdout,
    ) as { decision?: string; reason?: string }
    expect(deniedMain.decision).toBe("deny")
    expect(deniedMain.reason).toContain(".worktrees/alpha123/file.md")

    const claimedWtFile = join(repo, ".worktrees", "other999", "doc.md")
    writeFileSync(
      registryPath,
      JSON.stringify({ version: 1, claims: { [claimedWtFile]: [{ s: "ses_other", t: Date.now() }] } }),
      "utf8",
    )
    const wtPayload = JSON.stringify({
      toolCall: { name: "edit_file", input: { Path: claimedWtFile } },
      conversationId: "conv-1",
    })
    const deniedClaim = JSON.parse(
      main(["node", "agy-policy-enforcer.js", statePath], wtPayload).stdout,
    ) as { decision?: string; reason?: string }
    expect(deniedClaim.decision).toBe("deny")
    expect(deniedClaim.reason).toContain("ses_other")

    // Corrupt external rules fail open and record policy.log.
    writeFileSync(rulesPath, "{broken", "utf8")
    expect(main(["node", "agy-policy-enforcer.js", statePath], editPayload)).toEqual({
      stdout: "{}",
      exitCode: 0,
    })
    expect(readFileSync(logPath, "utf8")).toContain("external-rules-corrupt")
  })
})
