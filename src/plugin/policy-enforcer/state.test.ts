// Purpose: Unit tests for policy-enforcer state paths and atomic state writes plus synchronous size-capped policy.log behavior.
// Data & Logic Flow: temp gemini roots receive state.json and policy.log; tests assert modes, JSON content, overwrite, temp cleanup, trimming threshold, and never-throwing log failures.
// Key Components: policyEnforcerPaths, writePolicyEnforcerStateAtomic, appendPolicyEnforcerLog, POLICY_LOG_MAX_BYTES.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  appendPolicyEnforcerLog,
  createPolicyEnforcerState,
  POLICY_LOG_MAX_BYTES,
  policyEnforcerPaths,
  writePolicyEnforcerStateAtomic,
} from "./state"

describe("policyEnforcerPaths", () => {
  it("derives bundle and plugin_data paths under the gemini root", () => {
    const root = "/state/gemini-root"
    const paths = policyEnforcerPaths(root)
    expect(paths.pluginDir).toBe(join(root, "config", "plugins", "policy-enforcer"))
    expect(paths.dataDir).toBe(join(root, "antigravity-cli", "plugin_data", "policy-enforcer"))
    expect(paths.statePath).toBe(join(paths.dataDir, "state.json"))
    expect(paths.logPath).toBe(join(paths.dataDir, "policy.log"))
  })
})

describe("writePolicyEnforcerStateAtomic", () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "policy-enforcer-state-"))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("writes state.json atomically with mode 0600 and 0700 data dir without leftover temp files", () => {
    const paths = policyEnforcerPaths(root)
    const state = createPolicyEnforcerState({
      subagentBridged: true,
      guardEnabled: true,
      conversations: {
        conv: { openCodeSessionID: "ses_1", allowNativeInvokeSubagent: true },
      },
    })
    writePolicyEnforcerStateAtomic(paths.statePath, state)
    expect(existsSync(paths.statePath)).toBe(true)
    expect(statSync(paths.statePath).mode & 0o777).toBe(0o600)
    expect(statSync(paths.dataDir).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(paths.statePath, "utf8"))).toEqual(state)
    expect(readdirSync(paths.dataDir).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  it("atomically replaces an existing state file with updated content", () => {
    const paths = policyEnforcerPaths(root)
    writePolicyEnforcerStateAtomic(
      paths.statePath,
      createPolicyEnforcerState({ subagentBridged: false, guardEnabled: true }),
    )
    const next = createPolicyEnforcerState({
      subagentBridged: true,
      guardEnabled: false,
      shellBridged: true,
      shellGuardEnabled: true,
      conversations: { conv2: { openCodeSessionID: "ses_2", allowNativeInvokeSubagent: false } },
    })
    writePolicyEnforcerStateAtomic(paths.statePath, next)
    expect(JSON.parse(readFileSync(paths.statePath, "utf8"))).toEqual(next)
    expect(statSync(paths.statePath).mode & 0o777).toBe(0o600)
    expect(readdirSync(paths.dataDir).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})

describe("createPolicyEnforcerState", () => {
  it("includes optional shellBridged and shellGuardEnabled when provided", () => {
    const state = createPolicyEnforcerState({
      subagentBridged: true,
      guardEnabled: true,
      shellBridged: true,
      shellGuardEnabled: false,
    })
    expect(state.shellBridged).toBe(true)
    expect(state.shellGuardEnabled).toBe(false)
  })

  it("omits shellBridged and shellGuardEnabled when not provided (backward compatible)", () => {
    const state = createPolicyEnforcerState({
      subagentBridged: true,
      guardEnabled: true,
    })
    expect(state.shellBridged).toBeUndefined()
    expect(state.shellGuardEnabled).toBeUndefined()
  })
})

describe("appendPolicyEnforcerLog", () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "policy-enforcer-log-"))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("appends one JSON line synchronously per call", () => {
    const logPath = join(root, "plugin_data", "policy.log")
    appendPolicyEnforcerLog(logPath, { event: "state-missing", error: "ENOENT" })
    appendPolicyEnforcerLog(logPath, {
      event: "state-corrupt",
      error: "bad json",
      conversationId: "conv_1",
      toolName: "invoke_subagent",
    })
    const lines = readFileSync(logPath, "utf8").trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "state-missing", error: "ENOENT" })
    expect(JSON.parse(lines[1]!)).toMatchObject({
      event: "state-corrupt",
      conversationId: "conv_1",
      toolName: "invoke_subagent",
    })
  })

  it("trims an oversized log to the bounded tail before appending", () => {
    const logPath = join(root, "policy.log")
    const filler = "x".repeat(2048)
    const existing =
      Array.from({ length: 300 }, (_, i) => JSON.stringify({ at: "now", event: "e", i, filler })).join("\n") + "\n"
    expect(Buffer.byteLength(existing, "utf8")).toBeGreaterThan(POLICY_LOG_MAX_BYTES)
    writeFileSync(logPath, existing, "utf8")
    appendPolicyEnforcerLog(logPath, { event: "latest", error: "trimmed" })
    const content = readFileSync(logPath, "utf8")
    expect(Buffer.byteLength(content, "utf8")).toBeLessThan(POLICY_LOG_MAX_BYTES)
    const lines = content.trimEnd().split("\n")
    expect(lines.length).toBeLessThanOrEqual(201)
    expect(JSON.parse(lines[lines.length - 1]!)).toMatchObject({ event: "latest" })
  })

  it("never throws when the log path is unusable", () => {
    const blocked = join(root, "blocked")
    writeFileSync(blocked, "file")
    chmodSync(blocked, 0o400)
    expect(() =>
      appendPolicyEnforcerLog(join(blocked, "policy.log"), { event: "x" }),
    ).not.toThrow()
  })
})
