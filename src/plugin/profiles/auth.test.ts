// Purpose: Unit tests for src/plugin/profiles/auth.ts covering AgyAuthService status and login behavior with mocked command execution.
// Data & Logic Flow: vitest suites call createAgyAuthService with stubbed run/getProfile and assert signed-in state, manual command output, env HOME, and file-token-storage pinning.
// Key Components: createAgyAuthService, AgyAuthService, makeDeps, profile

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { CommandResult, CommandRunInput } from "./command-runner"
import type { ProfileInfo } from "./service"
import { createAgyAuthService, type AgyAuthService } from "./auth"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-auth-test-"))
  roots.push(root)
  return root
}

function profile(home: string, builtin = false): ProfileInfo {
  return { id: builtin ? "default" : "alpha", home, builtin, ownership: builtin ? "builtin" : "plugin", currentDefault: builtin }
}

function makeDeps(overrides: {
  run?: NonNullable<Parameters<typeof createAgyAuthService>[0]["run"]>
  getProfile?: (profileID: string) => Promise<ProfileInfo>
} = {}): { deps: Parameters<typeof createAgyAuthService>[0]; runCalls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> } {
  const runCalls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = []
  const defaultRun: Parameters<typeof createAgyAuthService>[0]["run"] = async (input: CommandRunInput): Promise<CommandResult> => {
    return { code: 0, stdout: "", stderr: "" }
  }
  const run: Parameters<typeof createAgyAuthService>[0]["run"] = vi.fn(async (input: CommandRunInput): Promise<CommandResult> => {
    runCalls.push({ command: input.command, args: input.args, env: input.env })
    return (overrides.run ?? defaultRun)(input)
  })
  const deps: Parameters<typeof createAgyAuthService>[0] = {
    getProfile: overrides.getProfile ?? (async () => profile(makeRoot())),
    run,
    agyPath: "agy",
  }
  return { deps, runCalls }
}

describe("AgyAuthService.status", () => {
  it("reports signed-in when agy login --status exits 0", async () => {
    const home = makeRoot()
    const run = vi.fn(async (): Promise<CommandResult> => ({ code: 0, stdout: "signed in: user@example.com", stderr: "" }))
    const { deps, runCalls } = makeDeps({ getProfile: async () => profile(home), run })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.status("alpha")
    expect(result.signedIn).toBe(true)
    expect(result.message).toBeTruthy()
    // Raw identity (the stdout email) is never returned.
    expect(result.message).not.toContain("user@example.com")
    expect(result).not.toHaveProperty("stdout")
    expect(runCalls).toEqual([{ command: "agy", args: ["login", "--status"], env: expect.anything() }])
  })

  it("reports not signed in when agy login --status exits 1", async () => {
    const home = makeRoot()
    const run = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "not signed in" }))
    const { deps } = makeDeps({ getProfile: async () => profile(home), run })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.status("alpha")
    expect(result.signedIn).toBe(false)
    expect(result.message).toBeTruthy()
  })

  it("never returns the raw identity stream", async () => {
    const home = makeRoot()
    const run = vi.fn(async (): Promise<CommandResult> => ({ code: 0, stdout: "token=abc-123-secret", stderr: "" }))
    const { deps } = makeDeps({ getProfile: async () => profile(home), run })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.status("alpha")
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain("abc-123-secret")
    expect(serialized).not.toContain("token=")
  })
})

describe("AgyAuthService.login", () => {
  it("runs agy login with the profile HOME and rechecks status on success", async () => {
    const home = makeRoot()
    const statusRun = vi.fn(async (input: CommandRunInput): Promise<CommandResult> => {
      if (input.args.includes("--status")) return { code: 0, stdout: "", stderr: "" }
      return { code: 0, stdout: "", stderr: "" }
    })
    const { deps, runCalls } = makeDeps({ getProfile: async () => profile(home), run: statusRun })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.login("alpha")
    expect(result.ok).toBe(true)
    // agy login then agy login --status
    expect(runCalls.map((c) => c.args)).toEqual([["login"], ["login", "--status"]])
    expect(runCalls[0]!.env.HOME).toBe(home)
  })

  it("returns the manual HOME-quoted command on failure", async () => {
    const home = makeRoot()
    const run = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "browser not available" }))
    const { deps, runCalls } = makeDeps({ getProfile: async () => profile(home), run })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.login("alpha")
    expect(result.ok).toBe(false)
    expect(result.message).toContain("manual")
    expect(result.manualCommand).toBe(`HOME="${home}" agy login --no-browser`)
    expect(runCalls).toEqual([{ command: "agy", args: ["login"], env: expect.anything() }])
  })

  it("quotes profile paths that contain spaces in the manual command", async () => {
    const home = makeRoot()
    const spaced = join(home, "my profile")
    const run = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "" }))
    const { deps } = makeDeps({ getProfile: async () => profile(spaced), run })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.login("alpha")
    expect(result.ok).toBe(false)
    expect(result.manualCommand).toBe(`HOME="${spaced}" agy login --no-browser`)
  })

  it("treats a timeout as a failure and returns the manual command", async () => {
    const home = makeRoot()
    const run = vi.fn(async () => {
      throw new Error("command timed out")
    })
    const { deps } = makeDeps({ getProfile: async () => profile(home), run })
    const service: AgyAuthService = createAgyAuthService(deps)
    const result = await service.login("alpha")
    expect(result.ok).toBe(false)
    expect(result.manualCommand).toBe(`HOME="${home}" agy login --no-browser`)
  })

  it("applies the profile credential-storage pin for named profiles and not for default", async () => {
    const namedHome = makeRoot()
    const defaultHome = makeRoot()
    const namedRun = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "" }))
    const defaultRun = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "" }))
    const { deps: namedDeps, runCalls: namedRunCalls } = makeDeps({ getProfile: async () => profile(namedHome, false), run: namedRun })
    const { deps: defaultDeps, runCalls: defaultRunCalls } = makeDeps({ getProfile: async () => profile(defaultHome, true), run: defaultRun })
    const namedService: AgyAuthService = createAgyAuthService(namedDeps)
    const defaultService: AgyAuthService = createAgyAuthService(defaultDeps)
    await namedService.login("alpha")
    await defaultService.login("default")
    const namedEnv = namedRunCalls[0]!.env
    const defaultEnv = defaultRunCalls[0]!.env
    expect(namedEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(defaultEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
  })
})
