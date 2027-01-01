// Purpose: Tests subagent-reporter provisioning: bundle layout, baked hook commands, idempotence, and gemini root resolution semantics.
// Data & Logic Flow: provisionSubagentReporter writes into OS temp roots and asserts exact hooks.json commands and dir modes.
// Key Components: provisionSubagentReporter, resolveSubagentGeminiRoot, subagentReporterPaths, resolveReporterJsPath.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import {
  provisionSubagentReporter,
  resolveReporterJsPath,
  resolveSubagentGeminiRoot,
  subagentReporterPaths,
} from "./subagent-reporter-provision"

describe("resolveSubagentGeminiRoot", () => {
  it("prefers an explicit gemini dir, uses the managed dir for managed scope, and degrades otherwise", () => {
    expect(resolveSubagentGeminiRoot({ explicitGeminiDir: "/explicit/gemini", mcpScope: "inherit" })).toBe("/explicit/gemini")
    const managed = resolveSubagentGeminiRoot({ explicitGeminiDir: "", mcpScope: "managed" })
    expect(managed).toBeDefined()
    expect(managed).not.toBe("")
    expect(resolveSubagentGeminiRoot({ explicitGeminiDir: "", mcpScope: "inherit" })).toBeUndefined()
  })

  it("resolves <profileHome>/.gemini for non-builtin named profiles on inherit scope and returns undefined otherwise", () => {
    expect(
      resolveSubagentGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "/state/profiles/work/home",
        isBuiltin: false,
      }),
    ).toBe(join("/state/profiles/work/home", ".gemini"))
    expect(
      resolveSubagentGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "  /state/profiles/work/home  ",
        isBuiltin: false,
      }),
    ).toBe(join("/state/profiles/work/home", ".gemini"))
    expect(
      resolveSubagentGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "/real/home",
        isBuiltin: true,
      }),
    ).toBeUndefined()
    expect(
      resolveSubagentGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "",
        isBuiltin: false,
      }),
    ).toBeUndefined()
    expect(
      resolveSubagentGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "   ",
        isBuiltin: false,
      }),
    ).toBeUndefined()
    expect(
      resolveSubagentGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "isolated",
        profileHome: "/state/profiles/work/home",
        isBuiltin: false,
      }),
    ).toBeUndefined()
  })
})

describe("resolveReporterJsPath", () => {
  it("finds the compiled reporter entry from a repo path and returns undefined outside it", () => {
    // The dist entry only exists after npm run build; the negative case is
    // environment-independent and always holds.
    const entry = resolveReporterJsPath(import.meta.url)
    if (entry !== undefined) expect(entry).toContain(join("dist", "src", "plugin", "acp", "host"))
    expect(resolveReporterJsPath("file:///nonexistent/deep/path.js")).toBeUndefined()
  })
})

describe("provisionSubagentReporter", () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "subagent-reporter-provision-"))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("writes plugin.json and hooks.json with baked absolute paths and 0700 dirs", () => {
    const reporterJsPath = join(root, "fake-dist", "agy-subagent-reporter.js")
    mkdirSync(dirname(reporterJsPath), { recursive: true })
    writeFileSync(reporterJsPath, "export {}\n")
    const { pluginDir, eventsPath } = provisionSubagentReporter({ geminiRoot: root, reporterJsPath })
    expect(statSync(pluginDir).mode & 0o777).toBe(0o700)
    const pluginJson = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")) as { name: string }
    expect(pluginJson.name).toBe("subagent-reporter")
    const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")) as {
      "subagent-reporter": {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>
        PostToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>
      }
    }
    const pre = hooks["subagent-reporter"]!.PreToolUse[0]!
    expect(pre.matcher).toBe("*")
    expect(pre.hooks[0]!.command).toBe(`AGY_SUBAGENT_EVENTS='${eventsPath}' node '${reporterJsPath}' pre`)
    const post = hooks["subagent-reporter"]!.PostToolUse[0]!
    expect(post.hooks[0]!.command).toBe(`AGY_SUBAGENT_EVENTS='${eventsPath}' node '${reporterJsPath}' post`)
    expect(subagentReporterPaths(root).eventsPath).toBe(eventsPath)
  })

  it("is idempotent: byte-identical re-provisioning does not rewrite", () => {
    const reporterJsPath = join(root, "fake-dist", "agy-subagent-reporter.js")
    mkdirSync(dirname(reporterJsPath), { recursive: true })
    writeFileSync(reporterJsPath, "export {}\n")
    const first = provisionSubagentReporter({ geminiRoot: root, reporterJsPath })
    const hooksPath = join(first.pluginDir, "hooks.json")
    const before = readFileSync(hooksPath, "utf8")
    const mtimeBefore = statSync(hooksPath).mtimeMs
    provisionSubagentReporter({ geminiRoot: root, reporterJsPath })
    expect(readFileSync(hooksPath, "utf8")).toBe(before)
    expect(statSync(hooksPath).mtimeMs).toBe(mtimeBefore)
  })

  it("fails closed with a clear error when the reporter entry is missing", () => {
    expect(() =>
      provisionSubagentReporter({ geminiRoot: root, fromUrl: "file:///nonexistent/deep/path.js" }),
    ).toThrow(/reporter entry missing/)
    // Provisioning via the real dist entry (built by npm run build) succeeds.
  })
})

describe("provisionSubagentReporter with the real dist entry", () => {
  it("provisions from resolveReporterJsPath when the build exists", () => {
    const entry = resolveReporterJsPath(import.meta.url)
    if (entry === undefined) return // dist not built in this environment
    const root = mkdtempSync(join(tmpdir(), "subagent-reporter-dist-"))
    try {
      const { pluginDir, eventsPath } = provisionSubagentReporter({ geminiRoot: root })
      expect(existsSync(join(pluginDir, "hooks.json"))).toBe(true)
      expect(eventsPath).toContain("subagent-reporter")
      chmodSync(pluginDir, 0o700)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
