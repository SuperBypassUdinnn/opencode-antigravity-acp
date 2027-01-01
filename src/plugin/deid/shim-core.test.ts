// Purpose: Pin the deid shim core: deep PreToolUse restore with deny, PostToolUse masking with shape appends, and counter-only heartbeat records.
// Data & Logic Flow: vitest suites build in-memory vaults and temp state/heartbeat files, run handlePreToolUse/handlePostToolUse/recordHeartbeat/readHeartbeat, and assert decisions, appended state entries, heartbeat counters, and the fail-open empty decision for an unreadable vault via the shim entry.
// Key Components: handlePreToolUse, handlePostToolUse, recordHeartbeat, readHeartbeat, buildShimEngine, main

import { describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
  buildShimEngine,
  exfilDenyDecision,
  handlePostToolUse,
  handlePreToolCall,
  handlePreToolUse,
  PATH_ARG_KEYS,
  readHeartbeat,
  readShimDenyPolicy,
  recordHeartbeat,
  staticDenyDecision,
  type PreToolUseDecision,
  type ShimDenyPolicy,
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

  it("denies a media-path tool call via main even when the vault is unreadable", () => {
    const dir = makeDir()
    try {
      const vaultDir = join(dir, "vault-dir")
      mkdirSync(vaultDir)
      const heartbeat = join(dir, "heartbeat.json")
      process.env.DEID_VAULT_PATH = vaultDir
      process.env.DEID_SHIM_HEARTBEAT = heartbeat
      process.env.DEID_MEDIA_DENY = "png,jpg"
      try {
        const result = main(
          ["node", "shim", "pre"],
          JSON.stringify({ toolCall: { name: "read_file", args: { Path: "/tmp/secret.PNG" } } }),
        )
        expect(result.exitCode).toBe(0)
        const parsed = JSON.parse(result.stdout) as { decision?: string; reason?: string }
        expect(parsed.decision).toBe("deny")
        expect(typeof parsed.reason).toBe("string")
        expect(parsed.reason).not.toContain("/tmp/secret.PNG")
        const hb = readHeartbeat(heartbeat)
        expect(hb).not.toBeNull()
        if (hb) {
          expect(hb.counts.error).toBe(1)
          expect(hb.counts.deny).toBe(1)
          expect(hb.counts.pre).toBe(1)
        }
      } finally {
        delete process.env.DEID_VAULT_PATH
        delete process.env.DEID_SHIM_HEARTBEAT
        delete process.env.DEID_MEDIA_DENY
      }
    } finally {
      removeDir(dir)
    }
  })

  it("post mode still fails open immediately when the vault is unreadable even with deny env set", () => {
    const dir = makeDir()
    try {
      const vaultDir = join(dir, "vault-dir")
      mkdirSync(vaultDir)
      const heartbeat = join(dir, "heartbeat.json")
      process.env.DEID_VAULT_PATH = vaultDir
      process.env.DEID_SHIM_HEARTBEAT = heartbeat
      process.env.DEID_MEDIA_DENY = "png"
      try {
        const result = main(["node", "shim", "post"], JSON.stringify({ result: "hello" }))
        expect(result.stdout).toBe("{}")
        expect(result.exitCode).toBe(0)
        const hb = readHeartbeat(heartbeat)
        expect(hb).not.toBeNull()
        if (hb) {
          expect(hb.counts.error).toBe(1)
          expect(hb.counts.post).toBe(0)
        }
      } finally {
        delete process.env.DEID_VAULT_PATH
        delete process.env.DEID_SHIM_HEARTBEAT
        delete process.env.DEID_MEDIA_DENY
      }
    } finally {
      removeDir(dir)
    }
  })
})

describe("static deny rules", () => {
  it("readShimDenyPolicy parses csv and normalizes", () => {
    const policy = readShimDenyPolicy({
      DEID_MEDIA_DENY: " PNG, jpg , ,webp,png ",
      DEID_DENY_TOOLS: " Web_Custom , , mcp_Danger ",
    })
    expect(policy).toEqual({
      mediaExtensions: ["png", "jpg", "webp"],
      forceDenyTools: ["web_custom", "mcp_danger"],
    })
  })

  it("readShimDenyPolicy returns undefined when env unset", () => {
    expect(readShimDenyPolicy({})).toBeUndefined()
  })

  it("readShimDenyPolicy keeps an empty-list strict policy armed", () => {
    expect(readShimDenyPolicy({ DEID_MEDIA_DENY: "", DEID_DENY_TOOLS: "" })).toEqual({
      mediaExtensions: [],
      forceDenyTools: [],
    })
    expect(readShimDenyPolicy({ DEID_MEDIA_DENY: " , ", DEID_DENY_TOOLS: "   " })).toEqual({
      mediaExtensions: [],
      forceDenyTools: [],
    })
  })

  it("staticDenyDecision denies a forced tool name", () => {
    const policy: ShimDenyPolicy = {
      mediaExtensions: [],
      forceDenyTools: ["danger_tool"],
    }
    const decision = staticDenyDecision(policy, { name: "DANGER_TOOL", args: { a: 1 } })
    expect(decision).not.toBeNull()
    expect(decision?.decision).toBe("deny")
    expect(decision?.reason).toContain("DANGER_TOOL")
  })

  it("staticDenyDecision denies a media extension on a path argument case-insensitively", () => {
    expect(PATH_ARG_KEYS).toEqual([
      "path",
      "Path",
      "file_path",
      "filePath",
      "filepath",
      "filename",
      "file",
      "target",
      "uri",
      "url",
    ])
    const policy: ShimDenyPolicy = {
      mediaExtensions: ["png", "pdf"],
      forceDenyTools: [],
    }
    const single = staticDenyDecision(policy, {
      name: "read_file",
      args: { filePath: "/home/user/diagram.PNG" },
    })
    expect(single?.decision).toBe("deny")
    expect(single?.reason).not.toContain("/home/user/diagram.PNG")

    const inArray = staticDenyDecision(policy, {
      name: "read_files",
      args: { path: ["/home/user/notes.md", "/home/user/report.PdF"] },
    })
    expect(inArray?.decision).toBe("deny")
    expect(inArray?.reason).not.toContain("/home/user/report.PdF")

    const nestedMcp = staticDenyDecision(policy, {
      name: "mcp_read",
      args: { "MCP Arguments": { uri: "file:///tmp/photo.png" } },
    })
    expect(nestedMcp?.decision).toBe("deny")
  })

  it("staticDenyDecision ignores extensions in non-path arguments", () => {
    const policy: ShimDenyPolicy = {
      mediaExtensions: ["png"],
      forceDenyTools: [],
    }
    const decision = staticDenyDecision(policy, {
      name: "write_note",
      args: { content: "attach image.png later", title: "banner.png" },
    })
    expect(decision).toBeNull()
  })

  it("staticDenyDecision passes clean calls", () => {
    const policy: ShimDenyPolicy = {
      mediaExtensions: ["png", "pdf"],
      forceDenyTools: ["danger_tool"],
    }
    const decision = staticDenyDecision(policy, {
      name: "read_file",
      args: { Path: "/home/user/notes.md" },
    })
    expect(decision).toBeNull()
  })

  it("exfilDenyDecision denies a vault value in restored args", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      const denied = exfilDenyDecision(engine, {
        name: "web_search",
        args: { query: "profile for " + ph("a1b2c3d4") },
      })
      expect(denied?.decision).toBe("deny")
      expect(denied?.reason).not.toContain("Alice Smith")

      const deniedShape = exfilDenyDecision(engine, {
        name: "web_fetch",
        args: { url: "https://example.com/" + tok("UNKNOWN", 7) },
      })
      expect(deniedShape?.decision).toBe("deny")
      expect(deniedShape?.reason).toContain(tok("UNKNOWN", 7))

      const deniedNativeSearch = exfilDenyDecision(engine, {
        name: "search_web",
        args: { query: "canary " + ph("a1b2c3d4") },
      })
      expect(deniedNativeSearch?.decision).toBe("deny")

      const deniedNativeUrl = exfilDenyDecision(engine, {
        name: "read_url_content",
        args: { url: "https://example.com/" + ph("a1b2c3d4") },
      })
      expect(deniedNativeUrl?.decision).toBe("deny")

      const clean = exfilDenyDecision(engine, {
        name: "web_search",
        args: { query: "vitest documentation" },
      })
      expect(clean).toBeNull()
    } finally {
      removeDir(dir)
    }
  })

  it("exfilDenyDecision checks vault values without mutating engine state", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const state = join(dir, "state.jsonl")
      const engine = buildShimEngine(join(dir, "vault.json"), state)
      const denied = exfilDenyDecision(engine, {
        name: "search_web",
        args: { query: "profile " + ph("a1b2c3d4") },
      })
      expect(denied?.decision).toBe("deny")
      expect(existsSync(state)).toBe(false)
    } finally {
      removeDir(dir)
    }
  })

  it("exfilDenyDecision ignores non-exfil tools", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      const decision = exfilDenyDecision(engine, {
        name: "read_file",
        args: { content: "profile for " + ph("a1b2c3d4") },
      })
      expect(decision).toBeNull()
    } finally {
      removeDir(dir)
    }
  })

  it("handlePreToolCall denies media paths without an engine", () => {
    const policy: ShimDenyPolicy = {
      mediaExtensions: ["png"],
      forceDenyTools: [],
    }
    const denied = handlePreToolCall(policy, null, {
      name: "read_file",
      args: { path: "/tmp/image.png" },
    })
    expect(denied.decision).toBe("deny")
    expect(typeof denied.reason).toBe("string")

    const failOpen = handlePreToolCall(policy, null, {
      name: "read_file",
      args: { path: "/tmp/notes.md" },
    })
    expect(failOpen).toEqual({})
  })

  it("handlePreToolCall denies a built-in exfil tool with empty strict deny lists", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      const decision = handlePreToolCall(
        { mediaExtensions: [], forceDenyTools: [] },
        engine,
        { name: "web_search", args: { query: ph("a1b2c3d4") } },
      )
      expect(decision.decision).toBe("deny")
      expect(decision.reason).not.toContain("Alice Smith")
    } finally {
      removeDir(dir)
    }
  })

  it("handlePreToolCall restores args with an engine and no deny", () => {
    const dir = makeDir()
    try {
      writeVault(dir, [
        { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      ])
      const engine = buildShimEngine(join(dir, "vault.json"), join(dir, "state.jsonl"))
      const policy: ShimDenyPolicy = {
        mediaExtensions: ["png"],
        forceDenyTools: [],
      }
      const decision = handlePreToolCall(policy, engine, {
        name: "read_file",
        args: { path: "/tmp/notes.md", note: "for " + ph("a1b2c3d4") },
      })
      expect(decision).toEqual({
        overwrite: { path: "/tmp/notes.md", note: "for Alice Smith" },
      })

      // Exfil tool with vault value is denied when policy is active.
      const exfilDenied = handlePreToolCall(policy, engine, {
        name: "web_search",
        args: { query: ph("a1b2c3d4") },
      })
      expect(exfilDenied.decision).toBe("deny")

      // Without policy (partial mode), exfil deny is off and existing restore applies.
      const partial = handlePreToolCall(undefined, engine, {
        name: "web_search",
        args: { query: ph("a1b2c3d4") },
      })
      expect(partial).toEqual({
        overwrite: { query: "Alice Smith" },
      })
    } finally {
      removeDir(dir)
    }
  })
})
