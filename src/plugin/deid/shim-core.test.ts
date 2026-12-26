// Purpose: Pin the deid shim core: deep PreToolUse restore with deny, PostToolUse masking with shape appends, and counter-only heartbeat records.
// Data & Logic Flow: vitest suites build in-memory vaults and temp state/heartbeat files, run handlePreToolUse/handlePostToolUse/recordHeartbeat/readHeartbeat, and assert decisions, appended state entries, heartbeat counters, and the fail-open empty decision for an unreadable vault via the shim entry.
// Key Components: handlePreToolUse, handlePostToolUse, recordHeartbeat, readHeartbeat, buildShimEngine, main

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  buildShimEngine,
  handlePostToolUse,
  handlePreToolUse,
  readHeartbeat,
  recordHeartbeat,
  type PreToolUseDecision,
  type ShimHeartbeat,
} from "./shim-core"
import { loadSecretShapes } from "./secret-state"
import { main } from "./shim"

const tok = (label: string, n: number): string => "<<" + label + "_" + n + ">>"
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), "deid-shim-test-"))
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

function writeVault(
  dir: string,
  values: Array<{ type: string; value: string; token: string; placeholder?: string }>,
): string {
  const path = join(dir, "vault.json")
  writeFileSync(path, JSON.stringify({ version: 1, values }))
  return path
}

function expectOverwrite(decision: PreToolUseDecision): Record<string, unknown> {
  expect("overwrite" in decision).toBe(true)
  if ("overwrite" in decision) {
    return decision.overwrite
  }
  throw new Error("expected an overwrite decision")
}

function expectDeny(decision: PreToolUseDecision): { decision: "deny"; reason: string } {
  expect("decision" in decision).toBe(true)
  if ("decision" in decision) {
    return decision
  }
  throw new Error("expected a deny decision")
}

describe("handlePreToolUse", () => {
  it("restores a placeholder nested inside MCP Arguments and returns the whole arguments object as overwrite", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      const args = {
        "MCP Arguments": {
          "file": "open " + ph("a1b2c3d4"),
          "nested": { "deep": "see " + ph("a1b2c3d4") + " now" },
        },
      }
      const before = JSON.stringify(args)
      const decision = handlePreToolUse(engine, { name: "mcp_echo", args })
      // The input is never mutated.
      expect(JSON.stringify(args)).toBe(before)
      const over = expectOverwrite(decision)
      expect(over).toEqual({
        "MCP Arguments": {
          "file": "open Alice Smith",
          "nested": { "deep": "see Alice Smith now" },
        },
      })
      expect("decision" in decision).toBe(false)
    } finally {
      removeDir(dir)
    }
  })

  it("denies with the unmatched shape in the reason when a token has no vault entry", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      const args = { name: "Alice Smith", token: tok("UNKNOWN", 99) }
      const decision = handlePreToolUse(engine, { name: "my_tool", args })
      const deny = expectDeny(decision)
      expect(deny.decision).toBe("deny")
      // The reason names the tool and the unmatched shape only.
      expect(deny.reason).toContain("my_tool")
      expect(deny.reason).toContain(tok("UNKNOWN", 99))
      // Never real values: the reason goes to the model.
      expect(deny.reason).not.toContain("Alice Smith")
      expect("overwrite" in decision).toBe(false)
    } finally {
      removeDir(dir)
    }
  })

  it("denies a loose placeholder shape that no vault entry can restore", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      // <<UNKNOWN>> is a loose shape (no trailing _N) with no vault entry.
      const args = { note: "see <<UNKNOWN>> here" }
      const decision = handlePreToolUse(engine, { name: "my_tool", args })
      const deny = expectDeny(decision)
      expect(deny.decision).toBe("deny")
      // The reason names the tool and the unmatched shape only.
      expect(deny.reason).toContain("my_tool")
      expect(deny.reason).toContain("<<UNKNOWN>>")
      // Never real values: the reason goes to the model.
      expect(deny.reason).not.toContain("Alice Smith")
      expect("overwrite" in decision).toBe(false)
    } finally {
      removeDir(dir)
    }
  })
})

describe("handlePostToolUse", () => {
  it("masks a PostToolUse result string and appends newly allocated shapes to the shim state file", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const state = join(dir, "state.jsonl")
      writeFileSync(state, "")
      const engine = buildShimEngine(join(dir, "vault.json"), state)
      const secret = "ghp_" + "aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3"
      const result = "token " + secret + " end"
      const decision = handlePostToolUse(engine, result)
      expect(decision.overwriteResult).not.toContain(secret)
      expect(new RegExp("\u00a7[0-9a-f]+\u00a7").test(decision.overwriteResult)).toBe(true)
      const entries = loadSecretShapes(state).entries
      expect(entries.some((entry) => entry.value === secret)).toBe(true)
    } finally {
      removeDir(dir)
    }
  })
})

describe("heartbeat", () => {
  it("heartbeat counters advance only for handled events and the file never contains payload text", () => {
    const dir = makeDir()
    try {
      const file = join(dir, "heartbeat.json")
      const payloadText = ph("39e5ab83909cd1cbf1795bd241d3e2f84b5f")
      recordHeartbeat(file, "pre")
      recordHeartbeat(file, "post")
      recordHeartbeat(file, "deny")
      recordHeartbeat(file, "pre")
      const hb = readHeartbeat(file)
      expect(hb).not.toBeNull()
      if (hb) {
        expect(hb.version).toBe(1)
        expect(hb.counts).toEqual({ pre: 2, post: 1, deny: 1, error: 0 })
        expect(new Date(hb.lastEventAt).getTime()).toBeGreaterThan(0)
      }
      // Missing and corrupt files read as null.
      expect(readHeartbeat(join(dir, "missing.json"))).toBeNull()
      const corrupt = join(dir, "corrupt.json")
      writeFileSync(corrupt, "not json")
      expect(readHeartbeat(corrupt)).toBeNull()
      // The file never contains payload text.
      const raw = readFileSync(file, "utf8")
      expect(raw).not.toContain(payloadText)
      expect(JSON.stringify(readHeartbeat(file))).not.toContain(payloadText)
    } finally {
      removeDir(dir)
    }
  })
})

describe("shim entry fail-open residual", () => {
  it("a shim engine with an unreadable vault yields the empty decision (fail-open residual, documented)", () => {
    const dir = makeDir()
    try {
      // A directory is not readable as JSON, so the engine cannot build.
      const vaultDir = join(dir, "vault-dir")
      mkdirSync(vaultDir)
      const state = join(dir, "state.jsonl")
      const heartbeat = join(dir, "heartbeat.json")
      process.env.DEID_VAULT_PATH = vaultDir
      process.env.DEID_SHIM_STATE = state
      process.env.DEID_SHIM_HEARTBEAT = heartbeat
      try {
        const result = main(["pre"], JSON.stringify({ toolCall: { name: "t", args: { a: 1 } } }))
        expect(result.stdout).toBe("{}")
        expect(result.exitCode).toBe(0)
        const hb = readHeartbeat(heartbeat)
        expect(hb).not.toBeNull()
        if (hb) {
          expect(hb.counts.error).toBe(1)
        }
      } finally {
        delete process.env.DEID_VAULT_PATH
        delete process.env.DEID_SHIM_STATE
        delete process.env.DEID_SHIM_HEARTBEAT
      }
    } finally {
      removeDir(dir)
    }
  })

  it("bad argv yields {} on stdout, exit 0, and advances the error heartbeat", () => {
    const dir = makeDir()
    try {
      const heartbeat = join(dir, "heartbeat.json")
      process.env.DEID_SHIM_HEARTBEAT = heartbeat
      try {
        const result = main(["nope"], JSON.stringify({ toolCall: { name: "t", args: {} } }))
        expect(result.stdout).toBe("{}")
        expect(result.exitCode).toBe(0)
        const hb = readHeartbeat(heartbeat)
        expect(hb).not.toBeNull()
        if (hb) {
          expect(hb.counts.error).toBe(1)
        }
      } finally {
        delete process.env.DEID_SHIM_HEARTBEAT
      }
    } finally {
      removeDir(dir)
    }
  })

  it("bad JSON stdin yields {} on stdout, exit 0, and advances the error heartbeat", () => {
    const dir = makeDir()
    try {
      const heartbeat = join(dir, "heartbeat.json")
      process.env.DEID_SHIM_HEARTBEAT = heartbeat
      try {
        const result = main(["pre"], "not json")
        expect(result.stdout).toBe("{}")
        expect(result.exitCode).toBe(0)
        const hb = readHeartbeat(heartbeat)
        expect(hb).not.toBeNull()
        if (hb) {
          expect(hb.counts.error).toBe(1)
        }
      } finally {
        delete process.env.DEID_SHIM_HEARTBEAT
      }
    } finally {
      removeDir(dir)
    }
  })

  it("a successful pre invocation advances the pre heartbeat counter", () => {
    const dir = makeDir()
    try {
      const heartbeat = join(dir, "heartbeat.json")
      const vault = writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      process.env.DEID_VAULT_PATH = vault
      process.env.DEID_SHIM_HEARTBEAT = heartbeat
      try {
        const result = main(["node", "shim", "pre"], JSON.stringify({ toolCall: { name: "t", args: { a: 1 } } }))
        expect(result.stdout).not.toBe("{}")
        expect(result.exitCode).toBe(0)
        const hb = readHeartbeat(heartbeat)
        expect(hb).not.toBeNull()
        if (hb) {
          expect(hb.counts.pre).toBe(1)
        }
      } finally {
        delete process.env.DEID_VAULT_PATH
        delete process.env.DEID_SHIM_HEARTBEAT
      }
    } finally {
      removeDir(dir)
    }
  })
})
