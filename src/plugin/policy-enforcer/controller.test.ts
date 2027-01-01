// Purpose: Unit tests for PolicyEnforcerController per-root state coordination: atomic state refresh on mode changes, session-id allowlist mapping, child non-inheritance, and fail-open write diagnostics.
// Data & Logic Flow: temp gemini roots are registered, mappings recorded, and state.json read back after each mutation.
// Key Components: PolicyEnforcerController.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { PolicyEnforcerController } from "./controller"
import { policyEnforcerPaths } from "./state"

describe("PolicyEnforcerController", () => {
  let root: string
  let statePath: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "policy-enforcer-controller-"))
    statePath = policyEnforcerPaths(root).statePath
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function readState(): Record<string, unknown> {
    return JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>
  }

  it("registers a root with initial Mode A and guard state using mode 0600", () => {
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: false,
    })
    controller.registerRoot("default", root)
    expect(statSync(statePath).mode & 0o777).toBe(0o600)
    expect(readState()).toMatchObject({
      v: 1,
      subagentBridged: false,
      guardEnabled: true,
      conversations: {},
    })
  })

  it("records mappings with per-session allow overrides and never inherits to child conversations", () => {
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: true,
      allowlist: ["ses_allowed"],
    })
    controller.registerRoot("default", root)
    controller.recordConversationMapping("default", "conv-allowed", "ses_allowed")
    controller.recordConversationMapping("default", "conv-other", "ses_other")
    const conversations = readState().conversations as Record<string, Record<string, unknown>>
    expect(conversations["conv-allowed"]).toEqual({
      openCodeSessionID: "ses_allowed",
      allowNativeInvokeSubagent: true,
      // ses_allowed is in the subagent allowlist but not the shell allowlist.
      allowNativeRunCommand: false,
    })
    expect(conversations["conv-other"]).toEqual({
      openCodeSessionID: "ses_other",
      allowNativeInvokeSubagent: false,
      allowNativeRunCommand: false,
    })
    // A child/shadow conversation id that was never mapped to an allowlisted
    // OpenCode session is absent and therefore denied by default.
    expect(conversations["conv-child"]).toBeUndefined()
    expect(controller.stateForProfile("default")?.conversations["conv-allowed"]).toMatchObject({
      allowNativeInvokeSubagent: true,
    })
  })

  it("rewrites every registered root when Mode A status changes", () => {
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: false,
    })
    controller.registerRoot("alpha", root)
    controller.setSubagentBridged(true)
    expect(readState().subagentBridged).toBe(true)
    controller.setSubagentBridged(false)
    expect(readState().subagentBridged).toBe(false)
  })

  it("rewrites every registered root when the shell bridge status changes", () => {
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: true,
      shellGuardEnabled: true,
      shellBridged: false,
      shellAllowlist: ["ses_allowed"],
    })
    controller.registerRoot("alpha", root)
    expect(readState().shellBridged).toBe(false)
    expect(readState().shellGuardEnabled).toBe(true)
    controller.setShellBridged(true)
    expect(readState().shellBridged).toBe(true)
    controller.setShellBridged(true)
    expect(readState().shellBridged).toBe(true)
    controller.setShellBridged(false)
    expect(readState().shellBridged).toBe(false)
  })

  it("records mappings with per-session run_command allow overrides and never inherits to child conversations", () => {
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: true,
      shellGuardEnabled: true,
      shellBridged: true,
      shellAllowlist: ["ses_allowed"],
    })
    controller.registerRoot("default", root)
    controller.recordConversationMapping("default", "conv-allowed", "ses_allowed")
    controller.recordConversationMapping("default", "conv-other", "ses_other")
    const conversations = readState().conversations as Record<string, Record<string, unknown>>
    expect(conversations["conv-allowed"]).toEqual({
      openCodeSessionID: "ses_allowed",
      allowNativeInvokeSubagent: false,
      allowNativeRunCommand: true,
    })
    expect(conversations["conv-other"]).toEqual({
      openCodeSessionID: "ses_other",
      allowNativeInvokeSubagent: false,
      allowNativeRunCommand: false,
    })
    // A child/shadow conversation id that was never mapped to an allowlisted
    // OpenCode session is absent and therefore denied by default.
    expect(conversations["conv-child"]).toBeUndefined()
    expect(controller.stateForProfile("default")?.conversations["conv-allowed"]).toMatchObject({
      allowNativeRunCommand: true,
    })
  })

  it("fails open on state write errors with a diagnostic instead of throwing", () => {
    const diagnostics: Array<{ message: string }> = []
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: true,
      onDiagnostic: (_level, message) => diagnostics.push({ message }),
    })
    // Registering under an impossible root fails at write time; the controller
    // must not throw and must emit a debug diagnostic.
    controller.registerRoot("broken", "\0invalid-root")
    expect(diagnostics.length).toBeGreaterThan(0)
  })

  it("shares one state file when two profiles use the same explicit gemini root", () => {
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: true,
    })
    controller.registerRoot("alpha", root)
    controller.registerRoot("beta", root)
    controller.recordConversationMapping("alpha", "conv-a", "ses_a")
    controller.recordConversationMapping("beta", "conv-b", "ses_b")
    const conversations = readState().conversations as Record<string, { openCodeSessionID: string }>
    expect(conversations["conv-a"]?.openCodeSessionID).toBe("ses_a")
    expect(conversations["conv-b"]?.openCodeSessionID).toBe("ses_b")
    expect(controller.stateForProfile("alpha")?.conversations["conv-b"]).toBeDefined()
  })

  it("ignores mappings for unregistered profiles and duplicate identical mappings", () => {
    const controller = new PolicyEnforcerController({ guardEnabled: true, subagentBridged: true })
    expect(() => controller.recordConversationMapping("missing", "conv", "ses")).not.toThrow()
    expect(controller.stateForProfile("missing")).toBeUndefined()
    controller.registerRoot("default", root)
    controller.recordConversationMapping("default", "conv", "ses")
    const before = readFileSync(statePath, "utf8")
    controller.recordConversationMapping("default", "conv", "ses")
    expect(readFileSync(statePath, "utf8")).toBe(before)
  })
})
