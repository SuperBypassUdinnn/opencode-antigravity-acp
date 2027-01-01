// Purpose: Per-gemini-root policy-enforcer state coordinator: tracks profile roots and conversation mappings, and rewrites atomic state.json whenever Mode A status, guard toggle, or mappings change.
// Data & Logic Flow: registerRoot binds a profile to its gemini root (state is keyed by statePath so profiles sharing an explicit gemini dir share one state file) and writes initial state; setSubagentBridged rewrites every registered root; recordConversationMapping maps conversationId -> openCodeSessionID and sets allowNativeInvokeSubagent only when that OpenCode session id is in acp_native_subagent_allowlist (children never inherit).
// Key Components: PolicyEnforcerController, PolicyEnforcerControllerOptions.

import type { PolicyConversationState, PolicyEnforcerState } from "./contract"
import {
  createPolicyEnforcerState,
  policyEnforcerPaths,
  writePolicyEnforcerStateAtomic,
} from "./state"

export interface PolicyEnforcerControllerOptions {
  guardEnabled: boolean
  subagentBridged: boolean
  shellGuardEnabled?: boolean
  shellBridged?: boolean
  allowlist?: readonly string[]
  shellAllowlist?: readonly string[]
  externalRulesPath?: string
  onDiagnostic?: (
    level: "warn" | "debug",
    message: string,
    fields?: Record<string, unknown>,
  ) => void
}

interface PolicyRoot {
  readonly statePath: string
  readonly conversations: Map<string, string>
}

/**
 * Owns the plugin-side half of the policy-enforcer contract. State writes are
 * best-effort/fail-open: a write failure logs a debug diagnostic and leaves
 * the hook failing open on missing or stale state.
 */
export class PolicyEnforcerController {
  private guardEnabled: boolean
  private subagentBridged: boolean
  private shellGuardEnabled: boolean
  private shellBridged: boolean
  private readonly shellAllowlist: Set<string>
  private readonly allowlist: Set<string>
  private readonly externalRulesPath: string | undefined
  private readonly rootsByStatePath = new Map<string, PolicyRoot>()
  private readonly profileStatePaths = new Map<string, string>()
  private readonly onDiagnostic: PolicyEnforcerControllerOptions["onDiagnostic"]

  constructor(opts: PolicyEnforcerControllerOptions) {
    this.guardEnabled = opts.guardEnabled
    this.subagentBridged = opts.subagentBridged
    this.shellGuardEnabled = opts.shellGuardEnabled ?? true
    this.shellBridged = opts.shellBridged === true
    this.shellAllowlist = new Set((opts.shellAllowlist ?? []).filter((id) => id.length > 0))
    this.allowlist = new Set((opts.allowlist ?? []).filter((id) => id.length > 0))
    this.externalRulesPath =
      typeof opts.externalRulesPath === "string" && opts.externalRulesPath.length > 0
        ? opts.externalRulesPath
        : undefined
    this.onDiagnostic = opts.onDiagnostic
  }

  registerRoot(profileID: string, geminiRoot: string): void {
    const paths = policyEnforcerPaths(geminiRoot)
    const previousStatePath = this.profileStatePaths.get(profileID)
    this.profileStatePaths.set(profileID, paths.statePath)
    let root = this.rootsByStatePath.get(paths.statePath)
    if (root === undefined) {
      root = { statePath: paths.statePath, conversations: new Map<string, string>() }
      this.rootsByStatePath.set(paths.statePath, root)
    }
    if (previousStatePath !== undefined && previousStatePath !== paths.statePath) {
      const stillUsed = [...this.profileStatePaths.values()].includes(previousStatePath)
      if (!stillUsed) this.rootsByStatePath.delete(previousStatePath)
    }
    this.writeRoot(root)
  }

  setSubagentBridged(subagentBridged: boolean): void {
    if (this.subagentBridged === subagentBridged) return
    this.subagentBridged = subagentBridged
    for (const root of this.rootsByStatePath.values()) {
      this.writeRoot(root)
    }
  }

  setShellBridged(shellBridged: boolean): void {
    if (this.shellBridged === shellBridged) return
    this.shellBridged = shellBridged
    for (const root of this.rootsByStatePath.values()) {
      this.writeRoot(root)
    }
  }

  recordConversationMapping(
    profileID: string,
    conversationId: string,
    openCodeSessionID: string,
  ): void {
    const statePath = this.profileStatePaths.get(profileID)
    if (statePath === undefined) return
    const root = this.rootsByStatePath.get(statePath)
    if (root === undefined) return
    if (root.conversations.get(conversationId) === openCodeSessionID) return
    root.conversations.set(conversationId, openCodeSessionID)
    this.writeRoot(root)
  }

  /** Test/diagnostic snapshot of the current state for one registered profile. */
  stateForProfile(profileID: string): PolicyEnforcerState | undefined {
    const statePath = this.profileStatePaths.get(profileID)
    if (statePath === undefined) return undefined
    const root = this.rootsByStatePath.get(statePath)
    if (root === undefined) return undefined
    return this.buildState(root)
  }

  private buildState(root: PolicyRoot): PolicyEnforcerState {
    const conversations: Record<string, PolicyConversationState> = {}
    for (const [conversationId, openCodeSessionID] of root.conversations) {
      conversations[conversationId] = {
        openCodeSessionID,
        allowNativeInvokeSubagent: this.allowlist.has(openCodeSessionID),
        // Per-conversation shell allowance: never inherited by child/shadow
        // sessions because each conversation carries its own mapped OpenCode
        // session id.
        allowNativeRunCommand: this.shellAllowlist.has(openCodeSessionID),
      }
    }
    return createPolicyEnforcerState({
      guardEnabled: this.guardEnabled,
      subagentBridged: this.subagentBridged,
      shellGuardEnabled: this.shellGuardEnabled,
      shellBridged: this.shellBridged,
      ...(this.externalRulesPath !== undefined ? { externalRulesPath: this.externalRulesPath } : {}),
      conversations,
    })
  }

  private writeRoot(root: PolicyRoot): void {
    try {
      writePolicyEnforcerStateAtomic(root.statePath, this.buildState(root))
    } catch (error) {
      this.onDiagnostic?.(
        "debug",
        "ACP: policy-enforcer state write failed; hook fails open on stale state",
        {
          statePath: root.statePath,
          error: error instanceof Error ? error.message : String(error),
        },
      )
    }
  }
}
