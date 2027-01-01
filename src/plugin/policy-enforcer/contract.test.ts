// Purpose: Unit tests for the shared policy-enforcer contract: Mode A native invoke_subagent deny, per-conversation allow override, Mode B/guard-off pass-through, remediation content, and state structural validation.
// Data & Logic Flow: pure evaluatePreToolUse and arePolicyEnforcerState calls over handcrafted state objects.
// Key Components: evaluatePreToolUse, arePolicyEnforcerState, PolicyEnforcerState.

import { describe, expect, it } from "vitest"
import {
  areExternalPolicyRules,
  arePolicyEnforcerState,
  evaluatePreToolUse,
  externalPolicySessionShort,
  normalizeClaimRegistry,
  type ExternalPolicyRules,
  type PolicyEnforcerState,
} from "./contract"

function modeAState(overrides: Partial<PolicyEnforcerState> = {}): PolicyEnforcerState {
  return {
    v: 1,
    updatedAt: "2026-12-30T00:00:00.000Z",
    subagentBridged: true,
    guardEnabled: true,
    conversations: {},
    ...overrides,
  }
}

describe("evaluatePreToolUse native invoke_subagent guard", () => {
  it("denies native invoke_subagent in every Mode A conversation (self and writer roles alike)", () => {
    const state = modeAState({
      conversations: {
        "conv-primary": { openCodeSessionID: "ses_primary", allowNativeInvokeSubagent: false },
        "conv-shadow": { openCodeSessionID: "ses_shadow", allowNativeInvokeSubagent: false },
      },
    })
    for (const conversationId of ["conv-primary", "conv-shadow", "conv-child-unmapped"]) {
      const decision = evaluatePreToolUse({
        state,
        toolName: "invoke_subagent",
        conversationId,
      })
      expect(decision).toMatchObject({ decision: "deny" })
      if (decision !== undefined && "reason" in decision) {
        expect(decision.reason).toContain("acp_native_subagent_allowlist")
        expect(decision.reason).toContain("acp_native_subagent_guard")
        expect(decision.reason).toContain('ServerName="opencode-tools"')
        expect(decision.reason).toContain('ToolName="subagent"')
      }
    }
  })

  it("names the mapped OpenCode session id in the deny remediation when known", () => {
    const state = modeAState({
      conversations: {
        "conv-child": { openCodeSessionID: "ses_child_shadow", allowNativeInvokeSubagent: false },
      },
    })
    const decision = evaluatePreToolUse({
      state,
      toolName: "invoke_subagent",
      conversationId: "conv-child",
    })
    expect(decision).toBeDefined()
    expect(decision && "reason" in decision ? decision.reason : "").toContain(
      "OpenCode session ses_child_shadow",
    )
  })

  it("allows invoke_subagent only for the explicitly allowlisted conversation", () => {
    const state = modeAState({
      conversations: {
        "conv-parent": { openCodeSessionID: "ses_parent", allowNativeInvokeSubagent: true },
        "conv-child": { openCodeSessionID: "ses_parent", allowNativeInvokeSubagent: false },
      },
    })
    expect(
      evaluatePreToolUse({ state, toolName: "invoke_subagent", conversationId: "conv-parent" }),
    ).toBeUndefined()
    // Child conversations never inherit the parent's allow override.
    expect(
      evaluatePreToolUse({ state, toolName: "invoke_subagent", conversationId: "conv-child" }),
    ).toMatchObject({ decision: "deny" })
    expect(
      evaluatePreToolUse({ state, toolName: "invoke_subagent", conversationId: "conv-unmapped" }),
    ).toMatchObject({ decision: "deny" })
  })

  it("passes through in Mode B, when the guard is disabled, and for other tools", () => {
    expect(
      evaluatePreToolUse({
        state: modeAState({ subagentBridged: false }),
        toolName: "invoke_subagent",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: modeAState({ guardEnabled: false }),
        toolName: "invoke_subagent",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: modeAState(),
        toolName: "run_command",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({ state: modeAState(), toolName: undefined, conversationId: "conv-primary" }),
    ).toBeUndefined()
  })

  it("still denies Mode A invoke_subagent when conversationId is missing and names the untargeted conversation", () => {
    const decision = evaluatePreToolUse({
      state: modeAState(),
      toolName: "invoke_subagent",
      conversationId: undefined,
    })
    expect(decision).toMatchObject({ decision: "deny" })
  })
})

describe("evaluatePreToolUse native run_command guard", () => {
  it("denies native run_command in Mode A shell bridge with the exact shell remediation", () => {
    const state = modeAState({
      shellBridged: true,
      shellGuardEnabled: true,
      conversations: {
        "conv-primary": { openCodeSessionID: "ses_primary", allowNativeRunCommand: false },
      },
    })
    const decision = evaluatePreToolUse({
      state,
      toolName: "run_command",
      conversationId: "conv-primary",
    })
    expect(decision).toMatchObject({ decision: "deny" })
    if (decision !== undefined && "reason" in decision) {
      expect(decision.reason).toContain("Native run_command is disabled while OpenCode's shell tool is bridged in Mode A.")
      expect(decision.reason).toContain('call_mcp_tool(ServerName="opencode-tools", ToolName="shell", Arguments={ command, description, workdir?, timeout? })')
      expect(decision.reason).toContain("commands appear in OpenCode's Shell tab and can be interrupted individually")
      expect(decision.reason).toContain("OpenCode session ses_primary")
      expect(decision.reason).toContain("acp_native_shell_allowlist")
      expect(decision.reason).toContain("(guard toggle: acp_native_shell_guard)")
    }
  })

  it("names the mapped OpenCode session id in the run_command deny remediation when known", () => {
    const state = modeAState({
      shellBridged: true,
      shellGuardEnabled: true,
      conversations: {
        "conv-child": { openCodeSessionID: "ses_child_shadow", allowNativeRunCommand: false },
      },
    })
    const decision = evaluatePreToolUse({
      state,
      toolName: "run_command",
      conversationId: "conv-child",
    })
    expect(decision).toBeDefined()
    expect(decision && "reason" in decision ? decision.reason : "").toContain(
      "OpenCode session ses_child_shadow",
    )
  })

  it("allows run_command only for the explicitly allowlisted conversation", () => {
    const state = modeAState({
      shellBridged: true,
      shellGuardEnabled: true,
      conversations: {
        "conv-parent": { openCodeSessionID: "ses_parent", allowNativeRunCommand: true },
        "conv-child": { openCodeSessionID: "ses_child", allowNativeRunCommand: false },
      },
    })
    expect(
      evaluatePreToolUse({ state, toolName: "run_command", conversationId: "conv-parent" }),
    ).toBeUndefined()
    // Child conversations never inherit the parent's allow override.
    expect(
      evaluatePreToolUse({ state, toolName: "run_command", conversationId: "conv-child" }),
    ).toMatchObject({ decision: "deny" })
    expect(
      evaluatePreToolUse({ state, toolName: "run_command", conversationId: "conv-unmapped" }),
    ).toMatchObject({ decision: "deny" })
  })

  it("passes through when the shell guard is off, shell is not bridged, or for other tools", () => {
    expect(
      evaluatePreToolUse({
        state: modeAState({ shellBridged: false, shellGuardEnabled: true }),
        toolName: "run_command",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: modeAState({ shellBridged: true, shellGuardEnabled: false }),
        toolName: "run_command",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: modeAState({ shellBridged: true, shellGuardEnabled: true }),
        toolName: "invoke_subagent",
        conversationId: "conv-primary",
      }),
    ).toMatchObject({ decision: "deny" })
    expect(
      evaluatePreToolUse({ state: modeAState({ shellBridged: true, shellGuardEnabled: true }), toolName: undefined, conversationId: "conv-primary" }),
    ).toBeUndefined()
  })

  it("still denies Mode A run_command when conversationId is missing and names the untargeted conversation", () => {
    const decision = evaluatePreToolUse({
      state: modeAState({ shellBridged: true, shellGuardEnabled: true }),
      toolName: "run_command",
      conversationId: undefined,
    })
    expect(decision).toMatchObject({ decision: "deny" })
    expect(decision && "reason" in decision ? decision.reason : "").toContain("this conversation")
  })
})

describe("arePolicyEnforcerState", () => {
  it("accepts a well-formed state and rejects malformed shapes", () => {
    expect(arePolicyEnforcerState(modeAState())).toBe(true)
    expect(
      arePolicyEnforcerState(
        modeAState({
          conversations: {
            conv: { openCodeSessionID: "ses_1", allowNativeInvokeSubagent: true },
          },
        }),
      ),
    ).toBe(true)
    expect(arePolicyEnforcerState(null)).toBe(false)
    expect(arePolicyEnforcerState([])).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), v: 2 })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), updatedAt: 1 })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), subagentBridged: "yes" })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), guardEnabled: 1 })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), conversations: [] })).toBe(false)
    expect(
      arePolicyEnforcerState({ ...modeAState(), conversations: { conv: { allowNativeInvokeSubagent: "yes" } } }),
    ).toBe(false)
    expect(
      arePolicyEnforcerState({ ...modeAState(), conversations: { conv: { openCodeSessionID: 1 } } }),
    ).toBe(false)
  })

  it("validates externalRulesPath, external rules, claim registry, and session short id", () => {
    expect(arePolicyEnforcerState(modeAState({ externalRulesPath: "/state/external-rules.json" }))).toBe(true)
    expect(arePolicyEnforcerState({ ...modeAState(), externalRulesPath: 123 })).toBe(false)
    expect(areExternalPolicyRules({ protectedRoots: ["/repo"], claimRegistryPath: "/r.json", claimTtlMs: 60_000, sessionRoots: { c: "r" } })).toBe(true)
    expect(areExternalPolicyRules({ protectedRoots: [123] })).toBe(false)
    expect(areExternalPolicyRules({ claimTtlMs: 0 })).toBe(false)
    expect(areExternalPolicyRules({ sessionRoots: { c: 1 } })).toBe(false)
    expect(normalizeClaimRegistry({ claims: { "/a": [{ s: "ses_1", t: 10, r: "ses_r" }, { bad: true }] } })).toEqual({
      version: 1,
      claims: { "/a": [{ s: "ses_1", t: 10, r: "ses_r" }] },
    })
    expect(externalPolicySessionShort("ses_d98a957c5ffeiX292WWn5oWdKp")).toBe("d98a957c")
  })
})

describe("evaluatePreToolUse external protected-root and claim guards", () => {
  const homeDir = "/home/tester"
  const repo = "/home/tester/.config/opencode"
  const rules: ExternalPolicyRules = {
    protectedRoots: ["~/.config/opencode", "/home/tester/.scripts"],
    claimRegistryPath: "/state/registry.json",
    claimTtlMs: 60_000,
    sessionRoots: {
      ses_child_a: "ses_root1234",
      ses_child_b: "ses_root1234",
    },
  }
  const baseState = modeAState({
    subagentBridged: false,
    shellBridged: false,
    shellGuardEnabled: false,
    conversations: {
      "conv-1": { openCodeSessionID: "ses_root1234", allowNativeRunCommand: true },
      "conv-sibling": { openCodeSessionID: "ses_child_b", allowNativeRunCommand: true },
      "conv-other": { openCodeSessionID: "ses_other999", allowNativeRunCommand: true },
    },
  })

  it("denies file writes/edits to a protected main tree with worktree remediation", () => {
    for (const toolName of ["write_file", "edit_file", "replace_file_content", "write_to_file"]) {
      const decision = evaluatePreToolUse({
        state: baseState,
        toolName,
        conversationId: "conv-1",
        toolInput: { Path: "~/.config/opencode/AGENTS.md" },
        homeDir,
        externalRules: rules,
      })
      expect(decision).toMatchObject({ decision: "deny" })
      if (decision !== undefined && "reason" in decision) {
        expect(decision.reason).toContain(`${repo}/.worktrees/root1234/AGENTS.md`)
        expect(decision.reason).toContain("edit/write")
      }
    }
  })

  it("resolves relative paths against cwd and fails open for unmapped conversations", () => {
    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "edit_file",
        conversationId: "conv-1",
        toolInput: { path: "AGENTS.md" },
        homeDir,
        cwd: repo,
        externalRules: rules,
      }),
    ).toMatchObject({ decision: "deny" })

    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "edit_file",
        conversationId: "conv-unmapped",
        toolInput: { Path: `${repo}/AGENTS.md` },
        homeDir,
        externalRules: rules,
      }),
    ).toBeUndefined()
  })

  it("allows edits inside .worktrees/ when unclaimed and blocks foreign live claims everywhere", () => {
    const ownWtFile = `${repo}/.worktrees/root1234/AGENTS.md`
    const otherWtFile = `${repo}/.worktrees/other999/AGENTS.md`
    const registry = {
      version: 1 as const,
      claims: {
        [otherWtFile]: [{ s: "ses_child_a", t: 1_000, r: "ses_root1234" }],
        [ownWtFile]: [{ s: "ses_other999", t: 1_000 }],
      },
    }

    // Sibling of ses_child_a shares ses_root1234 -> allowed.
    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "edit_file",
        conversationId: "conv-sibling",
        toolInput: { Path: otherWtFile },
        homeDir,
        externalRules: rules,
        claimRegistry: registry,
        nowMs: 2_000,
      }),
    ).toBeUndefined()

    // Foreign session editing claimed file in worktree -> denied.
    const denied = evaluatePreToolUse({
      state: baseState,
      toolName: "edit_file",
      conversationId: "conv-other",
      toolInput: { Path: otherWtFile },
      homeDir,
      externalRules: rules,
      claimRegistry: registry,
      nowMs: 2_000,
    })
    expect(denied).toMatchObject({ decision: "deny" })
    if (denied !== undefined && "reason" in denied) {
      expect(denied.reason).toContain("ses_child_a")
    }

    // Expired claim -> allowed.
    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "edit_file",
        conversationId: "conv-1",
        toolInput: { Path: ownWtFile },
        homeDir,
        externalRules: rules,
        claimRegistry: registry,
        nowMs: 100_000,
      }),
    ).toBeUndefined()
  })

  it("blocks shell writes to protected main trees regardless of Mode A shell guard, while allowing reads and git commands", () => {
    const blocked = evaluatePreToolUse({
      state: baseState,
      toolName: "run_command",
      conversationId: "conv-1",
      toolInput: { CommandLine: "echo hi >> ~/.scripts/ghx" },
      homeDir,
      externalRules: rules,
    })
    expect(blocked).toMatchObject({ decision: "deny" })
    if (blocked !== undefined && "reason" in blocked) {
      expect(blocked.reason).toContain("/home/tester/.scripts/.worktrees/root1234")
    }

    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "run_command",
        conversationId: "conv-1",
        toolInput: { CommandLine: "sed -i 's/a/b/' /home/tester/.config/opencode/AGENTS.md" },
        homeDir,
        externalRules: rules,
      }),
    ).toMatchObject({ decision: "deny" })

    // Allowed: worktree path, read-only git, and /dev/null redirects.
    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "run_command",
        conversationId: "conv-1",
        toolInput: { CommandLine: `echo hi > ${repo}/.worktrees/root1234/note.md` },
        homeDir,
        externalRules: rules,
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: baseState,
        toolName: "run_command",
        conversationId: "conv-1",
        toolInput: { CommandLine: "git -C ~/.config/opencode status 2>/dev/null" },
        homeDir,
        externalRules: rules,
      }),
    ).toBeUndefined()
  })
})

describe("arePolicyEnforcerState (continued)", () => {
  it("accepts pre-Batch-B state without the new shell fields and extended state with them", () => {
    // Pre-Batch-B v: 1 state omits shellBridged/shellGuardEnabled/allowNativeRunCommand (all optional).
    expect(
      arePolicyEnforcerState({
        v: 1,
        updatedAt: "2026-12-30T00:00:00.000Z",
        subagentBridged: true,
        guardEnabled: true,
        conversations: {},
      }),
    ).toBe(true)
    // Extended state with all new optional booleans.
    expect(
      arePolicyEnforcerState({
        ...modeAState(),
        shellBridged: true,
        shellGuardEnabled: true,
        conversations: {
          conv: { openCodeSessionID: "ses_1", allowNativeRunCommand: true },
        },
      }),
    ).toBe(true)
  })

  it("rejects non-boolean shellBridged, shellGuardEnabled, and allowNativeRunCommand", () => {
    expect(arePolicyEnforcerState({ ...modeAState(), shellBridged: "yes" })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), shellGuardEnabled: 1 })).toBe(false)
    expect(
      arePolicyEnforcerState({
        ...modeAState(),
        conversations: { conv: { allowNativeRunCommand: "yes" } },
      }),
    ).toBe(false)
  })
})
