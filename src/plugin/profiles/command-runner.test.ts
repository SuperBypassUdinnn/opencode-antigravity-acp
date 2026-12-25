// Purpose: Unit tests for src/plugin/profiles/command-runner.ts covering runCommand success, failure, args-with-spaces, stdin ignoring, timeout kill, no-logging, and spawn failure.
// Data & Logic Flow: vitest suites run runCommand with Node as the command and assert exit codes, stdout/stderr, argument passing, timeout behavior, and that no output is logged.
// Key Components: runCommand, CommandRunInput, CommandResult, input, makeRoot

import { afterEach, describe, expect, it, vi } from "vitest"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtempSync, rmSync } from "node:fs"
import { runCommand, type CommandRunInput } from "./command-runner"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-command-runner-test-"))
  roots.push(root)
  return root
}

function input(overrides: Partial<CommandRunInput> = {}): CommandRunInput {
  return {
    command: process.execPath,
    args: [],
    cwd: makeRoot(),
    env: { ...process.env, HOME: makeRoot() },
    timeoutMs: 5000,
    ...overrides,
  }
}

describe("runCommand", () => {
  it("runs a successful command and returns code 0 with stdout and stderr", async () => {
    const root = makeRoot()
    const result = await runCommand({
      ...input(),
      cwd: root,
      args: ["-e", "process.stdout.write('hello'); process.stderr.write('warn');"],
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("hello")
    expect(result.stderr).toBe("warn")
  })

  it("returns a nonzero exit code and streams for a failing command", async () => {
    const root = makeRoot()
    const result = await runCommand({
      ...input(),
      cwd: root,
      args: ["-e", "process.exit(3)"],
    })
    expect(result.code).toBe(3)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("")
  })

  it("passes arguments containing spaces as a single argument without shell interpretation", async () => {
    const root = makeRoot()
    const result = await runCommand({
      ...input(),
      cwd: root,
      args: ["-e", "process.stdout.write(process.argv.slice(1).join('|'))", "a path with spaces.txt"],
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("a path with spaces.txt")
  })

  it("ignores stdin: a command that echoes stdin produces nothing on stdout", async () => {
    const root = makeRoot()
    const result = await runCommand({
      ...input(),
      cwd: root,
      args: [
        "-e",
        "let d='';process.stdin.on('data',(c)=>{d+=c});process.stdin.on('end',()=>{process.stdout.write(d)})",
      ],
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("")
  })

  it("kills the child and returns a nonzero code when the timeout elapses", async () => {
    const root = makeRoot()
    const result = await runCommand({
      ...input(),
      cwd: root,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 30,
    })
    expect(result.code).not.toBe(0)
  })

  it("never logs command output (no secrets leaked to the console)", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const root = makeRoot()
    try {
      await runCommand({
        ...input(),
        cwd: root,
        args: ["-e", "process.stdout.write('secret-token-abcdef');"],
      })
      expect(logSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      logSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("surfaces a spawn failure as a nonzero result rather than throwing", async () => {
    const root = makeRoot()
    const result = await runCommand({
      ...input(),
      cwd: root,
      command: "/no/such/command-xyz",
      args: [],
    })
    expect(result.code).not.toBe(0)
    expect(typeof result.stderr).toBe("string")
  })
})
