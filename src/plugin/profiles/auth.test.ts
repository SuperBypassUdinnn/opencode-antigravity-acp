// Purpose: Unit tests for src/plugin/profiles/auth.ts covering AgyAuthService status and login behavior with mocked command execution.
// Data & Logic Flow: vitest suites call createAgyAuthService with stubbed run/getProfile and assert signed-in state, manual command output, env HOME, and file-token-storage pinning.
// Key Components: createAgyAuthService, AgyAuthService, makeDeps, profile

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { CommandResult, CommandRunInput } from "./command-runner"
import type { ProfileInfo } from "./service"
import { createAgyAuthService, parseSignedInEmail, type AgyAuthService } from "./auth"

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
  now?: () => number
  statusCacheTtlMs?: number
  onEmailObserved?: (accountID: string, email: string) => void | Promise<void>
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
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.statusCacheTtlMs !== undefined ? { statusCacheTtlMs: overrides.statusCacheTtlMs } : {}),
    ...(overrides.onEmailObserved ? { onEmailObserved: overrides.onEmailObserved } : {}),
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

  it("parses Signed in as email into accountEmail without logging it", async () => {
    const home = makeRoot()
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const run = vi.fn(async (): Promise<CommandResult> => ({
        code: 0,
        stdout: "Signed in as user@example.com (Google OAuth).\n",
        stderr: "",
      }))
      const { deps } = makeDeps({ getProfile: async () => profile(home), run })
      const service: AgyAuthService = createAgyAuthService(deps)
      const result = await service.status("alpha")
      expect(result).toEqual({
        signedIn: true,
        message: "signed in",
        accountEmail: "user@example.com",
      })
      for (const spy of [logSpy, infoSpy, warnSpy, errorSpy]) {
        const flattened = spy.mock.calls.flat().map(String).join(" ")
        expect(flattened).not.toContain("user@example.com")
      }
    } finally {
      logSpy.mockRestore()
      infoSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it("omits accountEmail when signed out or status output is unrecognized", async () => {
    const home = makeRoot()
    const signedOutRun = vi.fn(async (): Promise<CommandResult> => ({
      code: 1,
      stdout: "Signed in as user@example.com (Google OAuth).",
      stderr: "",
    }))
    const unrecognizedRun = vi.fn(async (): Promise<CommandResult> => ({
      code: 0,
      stdout: "authenticated ok",
      stderr: "",
    }))
    const signedOut = createAgyAuthService(makeDeps({ getProfile: async () => profile(home), run: signedOutRun }).deps)
    const unrecognized = createAgyAuthService(makeDeps({ getProfile: async () => profile(home), run: unrecognizedRun }).deps)

    const outResult = await signedOut.status("alpha")
    expect(outResult.signedIn).toBe(false)
    expect(outResult.accountEmail).toBeUndefined()
    expect("accountEmail" in outResult).toBe(false)

    const unknownResult = await unrecognized.status("alpha")
    expect(unknownResult.signedIn).toBe(true)
    expect(unknownResult.accountEmail).toBeUndefined()
    expect("accountEmail" in unknownResult).toBe(false)
  })

  it("returns cached status within 30s without re-spawning agy login --status", async () => {
    const home = makeRoot()
    let clock = 1_000
    const run = vi.fn(async (): Promise<CommandResult> => ({
      code: 0,
      stdout: "Signed in as cached@example.com (Google OAuth).",
      stderr: "",
    }))
    const { deps, runCalls } = makeDeps({
      getProfile: async () => profile(home),
      run,
      now: () => clock,
    })
    const service = createAgyAuthService(deps)

    const first = await service.status("alpha")
    clock += 29_999
    const second = await service.status("alpha")

    expect(first).toEqual(second)
    expect(runCalls).toHaveLength(1)
  })

  it("bypasses cache on force, after TTL expires, and after invalidate", async () => {
    const home = makeRoot()
    let clock = 1_000
    let callNum = 0
    const run = vi.fn(async (): Promise<CommandResult> => {
      callNum += 1
      return {
        code: 0,
        stdout: `Signed in as user${callNum}@example.com (Google OAuth).`,
        stderr: "",
      }
    })
    const { deps, runCalls } = makeDeps({
      getProfile: async () => profile(home),
      run,
      now: () => clock,
      statusCacheTtlMs: 30_000,
    })
    const service = createAgyAuthService(deps)

    expect((await service.status("alpha")).accountEmail).toBe("user1@example.com")
    expect(runCalls).toHaveLength(1)

    // force bypasses cache
    expect((await service.status("alpha", { force: true })).accountEmail).toBe("user2@example.com")
    expect(runCalls).toHaveLength(2)

    // TTL expiry refreshes cache
    clock += 30_000
    expect((await service.status("alpha")).accountEmail).toBe("user3@example.com")
    expect(runCalls).toHaveLength(3)

    // invalidate(profileID) clears just that profile
    service.invalidate("alpha")
    expect((await service.status("alpha")).accountEmail).toBe("user4@example.com")
    expect(runCalls).toHaveLength(4)

    // invalidate() with no args clears all cached profiles
    service.invalidate()
    expect((await service.status("alpha")).accountEmail).toBe("user5@example.com")
    expect(runCalls).toHaveLength(5)
  })

  it("invokes onEmailObserved when status parses an email on a signed-in result and skips cache hits", async () => {
    const home = makeRoot()
    const observed: Array<[string, string]> = []
    const run = vi.fn(async (): Promise<CommandResult> => ({
      code: 0,
      stdout: "Signed in as observed@example.com (Google OAuth).",
      stderr: "",
    }))
    const { deps } = makeDeps({
      getProfile: async () => profile(home),
      run,
      onEmailObserved: (accountID, email) => {
        observed.push([accountID, email])
      },
    })
    const service = createAgyAuthService(deps)

    expect(await service.status("alpha")).toEqual({
      signedIn: true,
      message: "signed in",
      accountEmail: "observed@example.com",
    })
    expect(observed).toEqual([["alpha", "observed@example.com"]])

    // Cache hit should not re-invoke onEmailObserved.
    await service.status("alpha")
    expect(observed).toHaveLength(1)

    // Forced refresh parses again and invokes onEmailObserved.
    await service.status("alpha", { force: true })
    expect(observed).toHaveLength(2)
  })

  it("does not invoke onEmailObserved when signed out or email is unreadable", async () => {
    const home = makeRoot()
    const observed: Array<[string, string]> = []
    const onEmailObserved = (accountID: string, email: string) => {
      observed.push([accountID, email])
    }
    const signedOut = createAgyAuthService(
      makeDeps({
        getProfile: async () => profile(home),
        run: async () => ({ code: 1, stdout: "Signed in as out@example.com", stderr: "" }),
        onEmailObserved,
      }).deps,
    )
    const unreadable = createAgyAuthService(
      makeDeps({
        getProfile: async () => profile(home),
        run: async () => ({ code: 0, stdout: "authenticated ok", stderr: "" }),
        onEmailObserved,
      }).deps,
    )

    await signedOut.status("alpha")
    await unreadable.status("alpha")
    expect(observed).toEqual([])
  })

  it("swallows synchronous throws and async rejections from onEmailObserved without failing status or logging email", async () => {
    const home = makeRoot()
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const run = vi.fn(async (): Promise<CommandResult> => ({
        code: 0,
        stdout: "Signed in as resilient@example.com (Google OAuth).",
        stderr: "",
      }))
      const syncThrow = createAgyAuthService(
        makeDeps({
          getProfile: async () => profile(home),
          run,
          onEmailObserved: () => {
            throw new Error("sync boom")
          },
        }).deps,
      )
      const asyncReject = createAgyAuthService(
        makeDeps({
          getProfile: async () => profile(home),
          run,
          onEmailObserved: async () => {
            throw new Error("async boom")
          },
        }).deps,
      )

      await expect(syncThrow.status("alpha")).resolves.toEqual({
        signedIn: true,
        message: "signed in",
        accountEmail: "resilient@example.com",
      })
      await expect(asyncReject.status("alpha")).resolves.toEqual({
        signedIn: true,
        message: "signed in",
        accountEmail: "resilient@example.com",
      })
      for (const spy of [warnSpy, errorSpy]) {
        const flattened = spy.mock.calls.flat().map(String).join(" ")
        expect(flattened).not.toContain("resilient@example.com")
      }
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})

describe("parseSignedInEmail", () => {
  it("extracts email from Signed in as output and ignores unrecognized text", () => {
    expect(parseSignedInEmail("Signed in as user@example.com (Google OAuth).")).toBe("user@example.com")
    expect(parseSignedInEmail("Signed in as alice+dev@corp.org.")).toBe("alice+dev@corp.org")
    expect(parseSignedInEmail("Not signed in")).toBeUndefined()
    expect(parseSignedInEmail("Signed in as not-an-email")).toBeUndefined()
    expect(parseSignedInEmail("")).toBeUndefined()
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

  it("applies the profile credential-storage pin for named and derived built-in profiles, not legacy built-in", async () => {
    const namedHome = makeRoot()
    const derivedBuiltinHome = makeRoot()
    const legacyBuiltinHome = makeRoot()
    const runFail = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "" }))
    const { deps: namedDeps, runCalls: namedRunCalls } = makeDeps({ getProfile: async () => profile(namedHome, false), run: runFail })
    const { deps: derivedDeps, runCalls: derivedRunCalls } = makeDeps({ getProfile: async () => profile(derivedBuiltinHome, true), run: runFail })
    const { deps: legacyDeps, runCalls: legacyRunCalls } = makeDeps({
      getProfile: async () => ({ ...profile(legacyBuiltinHome, true), legacyMode: true }),
      run: runFail,
    })
    await createAgyAuthService(namedDeps).login("alpha")
    await createAgyAuthService(derivedDeps).login("default")
    await createAgyAuthService(legacyDeps).login("default")
    expect(namedRunCalls[0]!.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(derivedRunCalls[0]!.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(legacyRunCalls[0]!.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
  })

  it("invalidates cached status in finally even if a concurrent status check cached signedIn false mid-login", async () => {
    const home = makeRoot()
    let releaseLogin: (() => void) | undefined
    let statusCalls = 0
    const run = vi.fn(async (input: CommandRunInput): Promise<CommandResult> => {
      if (input.args[0] === "login" && input.args.length === 1) {
        await new Promise<void>((resolve) => {
          releaseLogin = resolve
        })
        return { code: 0, stdout: "", stderr: "" }
      }
      statusCalls += 1
      if (statusCalls === 1) {
        return { code: 1, stdout: "", stderr: "not signed in" }
      }
      return { code: 0, stdout: "Signed in as fresh@example.com (Google OAuth).", stderr: "" }
    })
    const { deps } = makeDeps({ getProfile: async () => profile(home), run })
    const service = createAgyAuthService(deps)

    const loginPromise = service.login("alpha")
    await Promise.resolve()
    // Simulate a concurrent status() probe caching { signedIn: false } while login is in flight.
    const midLoginStatus = await service.status("alpha")
    expect(midLoginStatus.signedIn).toBe(false)

    releaseLogin?.()
    const loginResult = await loginPromise
    expect(loginResult.ok).toBe(true)

    // The finally block must have cleared the stale signedIn: false cache entry.
    const afterLogin = await service.status("alpha")
    expect(afterLogin).toEqual({
      signedIn: true,
      message: "signed in",
      accountEmail: "fresh@example.com",
    })
    expect(statusCalls).toBe(3)
  })
})
