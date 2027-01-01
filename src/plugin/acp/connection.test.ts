// Purpose: Tests AcpConnection: agy spawn, handshake with version gate, session/prompt/model/config/permission requests over ndjson.
// Data & Logic Flow: agy spawns with profile env and flags; handshake plus version gate; turns drive session/prompt/model/config/permission requests over ndjson frames.
// Key Components: AcpConnection, AcpProcess, createProcessTerminator, SETUP_TIMEOUT_MS, handshake/authenticate/version-gate, fake agy scenarios.

import { afterEach, describe, expect, it, vi } from "vitest"
import { PassThrough } from "node:stream"
import { AcpConnection, createProcessTerminator, type AcpProcess, SETUP_TIMEOUT_MS } from "./connection"
import { createFakeAgy } from "./testing/fake-agy"
import type {
  AcpContentBlock,
  AcpSessionInfo,
  AcpTurnResult,
  AcpUpdate,
} from "./types"

function spawnOpts(overrides: {
  scenario?: Parameters<typeof createFakeAgy>[0]
  version?: string
  minVersion?: string
  sessionCount?: number
  autoApprove?: boolean
  spawnProcess?: Parameters<typeof AcpConnection.spawn>[0]["spawnProcess"]
} = {}): Parameters<typeof AcpConnection.spawn>[0] {
  const scenario = overrides.scenario ?? "catalog"
  return {
    command: "agy",
    minVersion: overrides.minVersion ?? "1.5.22",
    cwd: "/tmp/agy-acp-test",
    sandbox: false,
    autoApprove: overrides.autoApprove ?? false,
    disableTelemetry: false,
    spawnProcess: overrides.spawnProcess
      ?? (() => createFakeAgy(scenario, { version: overrides.version, sessionCount: overrides.sessionCount })),
  }
}

function waitLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    let buf = ""
    stream.on("data", (chunk: unknown) => {
      buf += typeof chunk === "string" ? chunk : String(chunk)
      const idx = buf.indexOf("\n")
      if (idx !== -1) {
        resolve(buf.slice(0, idx))
        stream.removeAllListeners("data")
      }
    })
  })
}

function makeProc(): {
  proc: AcpProcess
  stdin: PassThrough
  stdout: PassThrough
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.setEncoding("utf8")
  stdout.setEncoding("utf8")
  stderr.setEncoding("utf8")
  let exitedResolve!: () => void
  const exited = new Promise<void>((resolve) => {
    exitedResolve = resolve
  })
  const proc: AcpProcess = {
    stdin,
    stdout,
    stderr,
    kill() {
      exitedResolve()
    },
    exited() {
      return exited
    },
    errored() {
      return new Promise<Error>(() => {})
    },
  }
  return { proc, stdin, stdout }
}

describe("AcpConnection", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const splitHandshake = async (terminator: "\n" | "\r\n"): Promise<AcpConnection> => {
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: () => proc,
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    const response = JSON.stringify({
      jsonrpc: "2.0",
      id: initId,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
        authMethods: [],
      },
    })
    const mid = Math.floor(response.length / 2)
    stdout.write(response.slice(0, mid))
    stdout.write(response.slice(mid) + terminator)
    return handshake
  }

  it("initialize handshake returns protocolVersion 1 and agent version", async () => {
    const connection = await AcpConnection.spawn(spawnOpts())
    expect(connection.initialize.protocolVersion).toBe(1)
    expect(connection.initialize.agentInfo?.version).toBe("1.5.29")
    await connection.close()
  })

  function spawnWithAuth(authenticateError?: string) {
    const fake = createFakeAgy("catalog", { authenticateError })
    const writeSpy = vi.spyOn(fake.stdin, "write")
    return { fake, writeSpy, spawnProcess: () => fake }
  }

  it("sends authenticate with methodId oauth-personal after initialize", async () => {
    const { writeSpy, spawnProcess } = spawnWithAuth()
    const connection = await AcpConnection.spawn(spawnOpts({ spawnProcess }))
    const frames = writeSpy.mock.calls.map((call) => String(call[0]))
    const initIdx = frames.findIndex((frame) => frame.includes('"initialize"'))
    const authIdx = frames.findIndex((frame) => frame.includes('"authenticate"'))
    expect(authIdx).toBeGreaterThan(initIdx)
    expect(frames[authIdx]).toContain('"methodId":"oauth-personal"')
    expect(connection.initialize.protocolVersion).toBe(1)
    await connection.close()
    writeSpy.mockRestore()
  })

  it("treats an already-authenticated authenticate error as success", async () => {
    const { writeSpy, spawnProcess } = spawnWithAuth("already authenticated: session exists")
    const connection = await AcpConnection.spawn(spawnOpts({ spawnProcess }))
    expect(connection.initialize.protocolVersion).toBe(1)
    await connection.close()
    writeSpy.mockRestore()
  })

  it("authenticate errors do not fail connection establishment", async () => {
    const { writeSpy, spawnProcess } = spawnWithAuth("not signed in: run agy login")
    const connection = await AcpConnection.spawn(spawnOpts({ spawnProcess }))
    expect(connection.initialize.protocolVersion).toBe(1)
    await connection.close()
    writeSpy.mockRestore()
  })

  it("advertises the elicitation capability", async () => {
    const { proc, stdin, stdout } = makeProc()
    const writeSpy = vi.spyOn(proc.stdin, "write")
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: () => proc,
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    const frames = writeSpy.mock.calls.map((call) => String(call[0]))
    const initializeFrame = frames.find((frame) => frame.includes('"initialize"'))
    expect(initializeFrame).toBeDefined()
    expect(initializeFrame!).toContain('"elicitation":{"form":{}}')
    await connection.close()
    writeSpy.mockRestore()
  })

  it("version gate rejects below-min version with observed, required, and URL", async () => {
    await expect(
      AcpConnection.spawn(spawnOpts({ version: "0.9.0" })),
    ).rejects.toThrow(
      /0\.9\.0.*1\.5\.22.*antigravity\.google\/docs\/getting-started/,
    )
  })

  it("version gate fails when agentInfo.version is missing (observed unknown)", async () => {
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: () => proc,
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server" },
          authMethods: [],
        },
      }) + "\n",
    )
    await expect(handshake).rejects.toThrow(
      /unknown.*1\.5\.22.*antigravity\.google\/docs\/getting-started/,
    )
  })

  it("request resolves by id", async () => {
    const connection = await AcpConnection.spawn(spawnOpts({ scenario: "pong" }))
    const result = await connection.request("session/prompt", {
      sessionId: "fake-session-1",
      prompt: [{ type: "text", text: "ping" }],
    })
    expect(result).toMatchObject({ stopReason: "end_turn" })
    await connection.close()
  })

  it("process exit rejects a pending request with 'agy exited'", async () => {
    const connection = await AcpConnection.spawn(spawnOpts({ scenario: "pong" }))
    // session/nonexistent is not handled by the fake, so the request stays pending
    const promise = connection.request("session/nonexistent", {})
    connection.process.kill()
    await connection.process.exited
    await expect(promise).rejects.toThrow(/agy exited/)
    expect(connection.isAlive()).toBe(false)
    await connection.close()
  })

  it("split initialize frame reassembles mid-JSON", async () => {
    const connection = await splitHandshake("\n")
    expect(connection.initialize.protocolVersion).toBe(1)
    expect(connection.initialize.agentInfo?.version).toBe("1.5.29")
    await connection.close()
  })

  it("split frame with CRLF terminator completes handshake", async () => {
    const connection = await splitHandshake("\r\n")
    expect(connection.initialize.protocolVersion).toBe(1)
    expect(connection.initialize.agentInfo?.version).toBe("1.5.29")
    await connection.close()
  })

  it("spawn failure rejects naming agy_path and install docs URL", async () => {
    const spawnProcess = () => {
      throw new Error("ENOENT: no such file or directory, spawn agy")
    }
    await expect(
      AcpConnection.spawn(spawnOpts({ spawnProcess })),
    ).rejects.toThrow(
      /agy_path.*antigravity\.google\/docs\/getting-started/,
    )
  })

  it("spawn forwards --gemini-dir when geminiDir is set", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      geminiDir: "/tmp/agy-isolated",
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual(["acp", "--gemini-dir", "/tmp/agy-isolated"])
    await connection.close()
  })

  it("spawn forwards --disable-telemetry when disableTelemetry is true", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: true,
      geminiDir: "/tmp/agy-isolated",
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual([
      "acp",
      "--gemini-dir",
      "/tmp/agy-isolated",
      "--disable-telemetry",
    ])
    await connection.close()
  })

  it("spawn forwards --cli_dir_name when cliDirName is set", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      geminiDir: "/tmp/agy-isolated",
      cliDirName: "aux",
      disableTelemetry: true,
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual([
      "acp",
      "--gemini-dir",
      "/tmp/agy-isolated",
      "--cli_dir_name",
      "aux",
      "--disable-telemetry",
    ])
    await connection.close()
  })

  it("spawn omits --cli_dir_name when cliDirName is unset or empty", async () => {
    for (const cliDirName of [undefined, ""]) {
      let capturedArgs: string[] | undefined
      const { proc, stdin, stdout } = makeProc()
      const handshake = AcpConnection.spawn({
        command: "agy",
        minVersion: "1.5.22",
        cwd: "/tmp/agy-acp-test",
        sandbox: false,
        autoApprove: false,
        cliDirName,
        disableTelemetry: false,
        spawnProcess: (opts) => {
          capturedArgs = opts.args
          return proc
        },
      })
      const initLine = await waitLine(stdin)
      const initId = JSON.parse(initLine).id
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: initId,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
            authMethods: [],
          },
        }) + "\n",
      )
      const connection = await handshake
      expect(capturedArgs).toEqual(["acp"])
      await connection.close()
    }
  })

  it("spawn does not forward --gemini-dir when geminiDir is unset", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual(["acp"])
    await connection.close()
  })

  it("spawn forwards --dangerously-skip-permissions when autoApprove is true", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: true,
      disableTelemetry: false,
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual(["acp", "--dangerously-skip-permissions"])
    await connection.close()
  })

  it("spawn combines --dangerously-skip-permissions with --sandbox and --gemini-dir in order", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: true,
      autoApprove: true,
      geminiDir: "/tmp/agy-isolated",
      disableTelemetry: true,
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual([
      "acp",
      "--dangerously-skip-permissions",
      "--sandbox",
      "--gemini-dir",
      "/tmp/agy-isolated",
      "--disable-telemetry",
    ])
    await connection.close()
  })

  it("spawn omits --dangerously-skip-permissions when autoApprove is false", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return proc
      },
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    expect(capturedArgs).toEqual(["acp"])
    expect(capturedArgs).not.toContain("--dangerously-skip-permissions")
    await connection.close()
  })

  it("non-JSON stdout line rejects pending requests and marks dead", async () => {
    const fake = createFakeAgy("pong")
    const connection = await AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: () => fake,
    })
    // session/nonexistent is not handled by the fake, so the request stays pending
    const promise = connection.request("session/nonexistent", {})
    const killSpy = vi.spyOn(fake, "kill")
    ;(fake.stdout as PassThrough).write("not json at all\n")
    await expect(promise).rejects.toThrow(/ndjson parse error/)
    expect(killSpy).toHaveBeenCalled()
    expect(connection.isAlive()).toBe(false)
    await connection.close()
  })

  it("ndjson parse error kills the child process instead of orphaning it", async () => {
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: () => proc,
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await handshake
    const killSpy = vi.spyOn(connection.process, "kill")
    ;(connection.process.stdout as PassThrough).write("not json at all\n")
    await expect(connection.process.exited()).resolves.toBeUndefined()
    expect(killSpy).toHaveBeenCalled()
    expect(connection.isAlive()).toBe(false)
    await connection.close()
  })

  it("setup cap kills the child and throws a clear timeout error when initialize hangs", async () => {
    const { proc } = makeProc()
    const killSpy = vi.spyOn(proc, "kill")
    // AbortSignal.timeout is not fake-timer compatible, so stub it to abort
    // after 1 ms instead of waiting the full 60 seconds.
    const originalTimeout = AbortSignal.timeout
    AbortSignal.timeout = ((ms: number): AbortSignal => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 1)
      return controller.signal
    }) as typeof AbortSignal.timeout
    try {
      const promise = AcpConnection.spawn({
        command: "agy",
        minVersion: "1.5.22",
        cwd: "/tmp/agy-acp-test",
        sandbox: false,
        autoApprove: false,
        disableTelemetry: false,
        spawnProcess: () => proc,
      })
      // Never reply to initialize: the handshake hangs until the setup cap.
      await expect(promise).rejects.toThrow(/timed out after 60 seconds/)
      expect(killSpy).toHaveBeenCalled()
    } finally {
      AbortSignal.timeout = originalTimeout
      await proc.exited().catch(() => {})
    }
  })

  it("treats a single ndjson line larger than 16 MB as a fatal protocol violation", async () => {
    const { proc, stdin, stdout } = makeProc()
    const connectionPromise = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      spawnProcess: () => proc,
    })
    const initLine = await waitLine(stdin)
    const initId = JSON.parse(initLine).id
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    const connection = await connectionPromise
    const killSpy = vi.spyOn(connection.process, "kill")
    // A pending request makes the rejection observable.
    const pending = connection.request("session/nonexistent", {})
    // A single line larger than 16 MB.
    const giantLine = "x".repeat(16 * 1024 * 1024 + 1)
    ;(connection.process.stdout as PassThrough).write(giantLine + "\n")
    await expect(pending).rejects.toThrow(/16 MB/)
    expect(killSpy).toHaveBeenCalled()
    expect(connection.isAlive()).toBe(false)
    await connection.close()
  })

  describe("session lifecycle", () => {
    it("newSession returns session id and models", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "catalog" }))
      const info = await connection.newSession("/tmp/agy-acp-test")
      expect(info.sessionId).toBe("fake-session-1")
      expect(info.models.availableModels.length).toBeGreaterThan(0)
      expect(info.models.currentModelId).toBe("gemini-4-neon-high")
      await connection.close()
    })

    it("session/new rejects within the setup cap and kills the child when agy never replies", async () => {
      vi.useFakeTimers()
      const { proc, stdin, stdout } = makeProc()
      const killSpy = vi.spyOn(proc, "kill")
      const handshake = AcpConnection.spawn({
        command: "agy",
        minVersion: "1.5.22",
        cwd: "/tmp/agy-acp-test",
        sandbox: false,
        autoApprove: false,
        disableTelemetry: false,
        spawnProcess: () => proc,
      })
      const initLine = await waitLine(stdin)
      const initId = JSON.parse(initLine).id
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: initId,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
            authMethods: [],
          },
        }) + "\n",
      )
      const connection = await handshake
      // Never reply to session/new: it hangs until the setup cap kills the child.
      const promise = connection.newSession("/tmp/agy-acp-test")
      vi.advanceTimersByTime(SETUP_TIMEOUT_MS + 1)
      await expect(promise).rejects.toThrow(/timed out after 60000ms/)
      expect(killSpy).toHaveBeenCalled()
      vi.useRealTimers()
      await proc.exited().catch(() => {})
    })

    it("sends mcpServers on new, load, and fork", async () => {
      const mcpServers = [
        { name: "mcp", command: "node", args: ["server.mjs"], env: [{ name: "TOKEN", value: "secret" }] },
      ]
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "catalog" }))
      const writeSpy = vi.spyOn(connection.process.stdin, "write")
      const frames = (): string[] => writeSpy.mock.calls.map((call) => String(call[0]))

      await connection.newSession("/tmp/agy-acp-test", undefined, mcpServers)
      await connection.loadSession("fake-session-1", "/tmp/agy-acp-test", undefined, mcpServers)
      await connection.forkSession("fake-session-1", "/tmp/agy-acp-test", mcpServers)

      const newFrame = frames().find((f) => f.includes('"session/new"'))
      const loadFrame = frames().find((f) => f.includes('"session/load"'))
      const forkFrame = frames().find((f) => f.includes('"session/fork"'))
      expect(newFrame).toBeDefined()
      expect(loadFrame).toBeDefined()
      expect(forkFrame).toBeDefined()
      for (const frame of [newFrame, loadFrame, forkFrame]) {
        expect(frame!).toContain('"mcpServers"')
        expect(frame!).toContain('"name":"mcp"')
        expect(frame!).toContain('"command":"node"')
        expect(frame!).toContain('"value":"secret"')
      }
      await connection.close()
      writeSpy.mockRestore()
    })

    it("prompt delivers a text update then resolves end_turn with usage", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "pong" }))
      await connection.newSession("/tmp/agy-acp-test")
      const updates: AcpUpdate[] = []
      const result: AcpTurnResult = await connection.prompt(
        "fake-session-1",
        [{ type: "text", text: "Reply PONG" }],
        (u) => updates.push(u),
      )
      expect(updates).toHaveLength(1)
      expect(updates).toEqual([
        expect.objectContaining({
          sessionId: "fake-session-1",
          update: expect.objectContaining({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PONG" },
          }),
        }),
      ])
      expect(result.stopReason).toBe("end_turn")
      expect(result.usage?.totalTokens).toBe(2)
      await connection.close()
    })

    it("forkSession returns a different session id than the input", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "fork", sessionCount: 2 }))
      const first = await connection.newSession("/tmp/agy-acp-test")
      const forked = await connection.forkSession(first.sessionId, "/tmp/agy-acp-test")
      expect(forked.sessionId).not.toBe(first.sessionId)
      expect(forked.sessionId).toBe("fake-session-forked")
      await connection.close()
    })

    it("concurrent prompts on two sessions resolve independently", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "pong", sessionCount: 2 }))
      const first = await connection.newSession("/tmp/agy-acp-test")
      const forked = await connection.forkSession(first.sessionId, "/tmp/agy-acp-test")
      const updatesA: AcpUpdate[] = []
      const updatesB: AcpUpdate[] = []
      const pA = connection.prompt(first.sessionId, [{ type: "text", text: "a" }], (u) => updatesA.push(u))
      const pB = connection.prompt(forked.sessionId, [{ type: "text", text: "b" }], (u) => updatesB.push(u))
      const [rA, rB] = await Promise.all([pA, pB])
      expect(rA.stopReason).toBe("end_turn")
      expect(rB.stopReason).toBe("end_turn")
      expect(updatesA).toHaveLength(1)
      expect(updatesB).toHaveLength(1)
      expect(updatesA).toEqual([expect.objectContaining({ sessionId: first.sessionId })])
      expect(updatesB).toEqual([expect.objectContaining({ sessionId: forked.sessionId })])
      await connection.close()
    })

    it("loadSession replays history notifications before resolving", async () => {
      const { proc, stdin, stdout } = makeProc()
      const handshake = AcpConnection.spawn({
        command: "agy",
        minVersion: "1.5.22",
        cwd: "/tmp/agy-acp-test",
        sandbox: false,
        autoApprove: false,
        disableTelemetry: false,
        spawnProcess: () => proc,
      })
      const initLine = await waitLine(stdin)
      const initId = JSON.parse(initLine).id
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: initId,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
            authMethods: [],
          },
        }) + "\n",
      )
      // authenticate follows initialize; reply to it so establishment completes.
      const authLine = await waitLine(stdin)
      const authId = JSON.parse(authLine).id
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: authId, result: {} }) + "\n")
      const connection = await handshake

      const updates: AcpUpdate[] = []
      const loadPromise = connection.loadSession(
        "fake-session-1",
        "/tmp/agy-acp-test",
        (u) => updates.push(u),
      )

      // Drive replay notifications + the load response on the server side.
      // initialize consumed id 0, authenticate consumed id 1, so session/load is id 2.
      const notify = (sessionUpdate: string, update: Record<string, unknown> = {}): void => {
        stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "fake-session-1", update: { sessionUpdate, ...update } },
          }) + "\n",
        )
      }
      notify("user_message_chunk", { content: { type: "text", text: "hello" } })
      notify("agent_message_chunk", { content: { type: "text", text: "PONG" } })
      notify("tool_call", { id: "call_1", status: "execute" })
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: { sessionId: "fake-session-1", models: { availableModels: [], currentModelId: "" } },
        }) + "\n",
      )

      const info: AcpSessionInfo = await loadPromise
      expect(info.sessionId).toBe("fake-session-1")
      expect(updates.map((u) => String(u.update["sessionUpdate"]))).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
        "tool_call",
      ])
      await connection.close()
    })

    it("loadSession resolves session id and models", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "load-replay" }))
      const info = await connection.loadSession("fake-session-1", "/tmp/agy-acp-test")
      expect(info.sessionId).toBe("fake-session-1")
      expect(info.models.availableModels.length).toBeGreaterThan(0)
      await connection.close()
    })

    describe("setModel", () => {
      it("issues session/set_model with the given model id", async () => {
        const connection = await AcpConnection.spawn(spawnOpts({ scenario: "catalog" }))
        const info = await connection.newSession("/tmp/agy-acp-test")
        const writeSpy = vi.spyOn(connection.process.stdin, "write")
        await connection.setModel(info.sessionId, "gemini-4-hydrogen-high")
        const calls = writeSpy.mock.calls.map((c) => String(c[0]))
        const setModel = calls.find((c) => c.includes("session/set_model"))
        expect(setModel).toBeDefined()
        expect(setModel!).toContain('"session/set_model"')
        expect(setModel!).toContain('"modelId":"gemini-4-hydrogen-high"')
        expect(setModel!).toContain(`"sessionId":"${info.sessionId}"`)
        await connection.close()
      })

      it("swallows a rejected set_model and never rejects", async () => {
        const connection = await AcpConnection.spawn(
          spawnOpts({
            scenario: "catalog",
            spawnProcess: () => createFakeAgy("catalog", { rejectSetModel: true }),
          }),
        )
        const info = await connection.newSession("/tmp/agy-acp-test")
        await expect(
          connection.setModel(info.sessionId, "gemini-4-hydrogen-high"),
        ).resolves.toBeUndefined()
        await connection.close()
      })

      it("falls back to the base id when the tiered id is rejected", async () => {
        const connection = await AcpConnection.spawn(
          spawnOpts({
            scenario: "catalog",
            spawnProcess: () => createFakeAgy("catalog", { rejectSetModel: true }),
          }),
        )
        const info = await connection.newSession("/tmp/agy-acp-test")
        const writeSpy = vi.spyOn(connection.process.stdin, "write")
        await connection.setModel(info.sessionId, "gemini-4-hydrogen-high")
        const calls = writeSpy.mock.calls.map((c) => String(c[0]))
        const setModelCalls = calls.filter((c) => c.includes("session/set_model"))
        // First attempt uses the full id, second attempt retries with the base id.
        expect(setModelCalls).toHaveLength(2)
        expect(setModelCalls[0]).toContain('"modelId":"gemini-4-hydrogen-high"')
        expect(setModelCalls[1]).toContain('"modelId":"gemini-4-hydrogen"')
        await connection.close()
      })

      it("goes straight to the base id when availableModels lacks the requested id", async () => {
        const connection = await AcpConnection.spawn(
          spawnOpts({
            scenario: "catalog",
            spawnProcess: () => createFakeAgy("catalog", { rejectSetModel: true }),
          }),
        )
        const info = await connection.newSession("/tmp/agy-acp-test")
        // catalog's availableModels only lists gemini-4-neon-high, so the
        // requested hydrogen id is not a member: skip the full id, send base.
        const writeSpy = vi.spyOn(connection.process.stdin, "write")
        await connection.setModel(
          info.sessionId,
          "gemini-4-hydrogen-high",
          info.models.availableModels,
        )
        const calls = writeSpy.mock.calls.map((c) => String(c[0]))
        const setModelCalls = calls.filter((c) => c.includes("session/set_model"))
        expect(setModelCalls).toHaveLength(1)
        expect(setModelCalls[0]).toContain('"modelId":"gemini-4-hydrogen"')
        await connection.close()
      })

      it("sends the full id when availableModels contains the requested id", async () => {
        const connection = await AcpConnection.spawn(
          spawnOpts({
            scenario: "catalog",
            spawnProcess: () => createFakeAgy("catalog", { rejectSetModel: true }),
          }),
        )
        const info = await connection.newSession("/tmp/agy-acp-test")
        // gemini-4-neon-high is the catalog's only member and has a tier
        // suffix: sent full first, then the base id on rejection.
        const writeSpy = vi.spyOn(connection.process.stdin, "write")
        await connection.setModel(
          info.sessionId,
          "gemini-4-neon-high",
          info.models.availableModels,
        )
        const calls = writeSpy.mock.calls.map((c) => String(c[0]))
        const setModelCalls = calls.filter((c) => c.includes("session/set_model"))
        expect(setModelCalls).toHaveLength(2)
        expect(setModelCalls[0]).toContain('"modelId":"gemini-4-neon-high"')
        expect(setModelCalls[1]).toContain('"modelId":"gemini-4-neon"')
        await connection.close()
      })

      it("makes a single attempt when the id has no tier suffix", async () => {
        const connection = await AcpConnection.spawn(
          spawnOpts({
            scenario: "catalog",
            spawnProcess: () => createFakeAgy("catalog", { rejectSetModel: true }),
          }),
        )
        const info = await connection.newSession("/tmp/agy-acp-test")
        // gemini-3-flash has no tier suffix: one attempt only, even when rejected.
        const writeSpy = vi.spyOn(connection.process.stdin, "write")
        await connection.setModel(info.sessionId, "gemini-3-flash")
        const calls = writeSpy.mock.calls.map((c) => String(c[0]))
        const setModelCalls = calls.filter((c) => c.includes("session/set_model"))
        expect(setModelCalls).toHaveLength(1)
        expect(setModelCalls[0]).toContain('"modelId":"gemini-3-flash"')
        await connection.close()
      })
    })

    it("setConfigOption sends session/set_config_option with sessionId, configId, and value", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "catalog" }))
      const writeSpy = vi.spyOn(connection.process.stdin, "write")
      const frames = (): string[] => writeSpy.mock.calls.map((call) => String(call[0]))
      await connection.setConfigOption("fake-session-1", "thought_level", "medium")
      const frame = frames().find((f) => f.includes('"session/set_config_option"'))
      expect(frame).toBeDefined()
      expect(frame!).toContain('"session/set_config_option"')
      expect(frame!).toContain('"sessionId":"fake-session-1"')
      expect(frame!).toContain('"configId":"thought_level"')
      expect(frame!).toContain('"value":"medium"')
      await connection.close()
      writeSpy.mockRestore()
    })

    it("responds to a permission request with the ACP outcome shape", async () => {
      const { proc, stdin, stdout } = makeProc()
      const handshake = AcpConnection.spawn({
        command: "agy",
        minVersion: "1.5.22",
        cwd: "/tmp/agy-acp-test",
        sandbox: false,
        autoApprove: false,
        disableTelemetry: false,
        spawnProcess: () => proc,
      })
      const initLine = await waitLine(stdin)
      const initId = JSON.parse(initLine).id
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: initId,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
            authMethods: [],
          },
        }) + "\n",
      )
      const connection = await handshake
      const writeSpy = vi.spyOn(connection.process.stdin, "write")
      connection.respondPermissionSelected(7, "allow-once")
      const frames = writeSpy.mock.calls.map((c) => String(c[0]))
      expect(frames.join("")).toContain(
        '{"jsonrpc":"2.0","id":7,"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}',
      )
      await connection.close()
    })

    it("responds to a permission request with the cancelled outcome", async () => {
      const { proc, stdin, stdout } = makeProc()
      const handshake = AcpConnection.spawn({
        command: "agy",
        minVersion: "1.5.22",
        cwd: "/tmp/agy-acp-test",
        sandbox: false,
        autoApprove: false,
        disableTelemetry: false,
        spawnProcess: () => proc,
      })
      const initLine = await waitLine(stdin)
      const initId = JSON.parse(initLine).id
      stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: initId,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
            authMethods: [],
          },
        }) + "\n",
      )
      const connection = await handshake
      const writeSpy = vi.spyOn(connection.process.stdin, "write")
      connection.respondPermissionCancelled(8)
      const frames = writeSpy.mock.calls.map((c) => String(c[0]))
      expect(frames.join("")).toContain(
        '{"jsonrpc":"2.0","id":8,"result":{"outcome":{"outcome":"cancelled"}}}',
      )
      await connection.close()
    })
  })
})

describe("createProcessTerminator", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function makeChild(): {
    child: {
      pid: number
      killCount: number
      killed: NodeJS.Signals[]
      kill(signal?: NodeJS.Signals): boolean
      exited(): Promise<void>
    }
    resolveExit: () => void
  } {
    let resolveExit!: () => void
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const child = {
      pid: 1234,
      killCount: 0,
      killed: [] as NodeJS.Signals[],
      kill(signal?: NodeJS.Signals): boolean {
        this.killCount += 1
        if (signal !== undefined) this.killed.push(signal)
        return true
      },
      exited(): Promise<void> {
        return exited
      },
    }
    return { child, resolveExit: () => resolveExit() }
  }

  it("linux: signals the group with SIGTERM then escalates to SIGKILL after 2000 ms", async () => {
    vi.useFakeTimers()
    const groupCalls: Array<[number, NodeJS.Signals]> = []
    const { child, resolveExit } = makeChild()
    const terminator = createProcessTerminator(child, "linux", (pid, signal) => {
      groupCalls.push([pid, signal])
    })

    terminator()
    expect(groupCalls).toEqual([[1234, "SIGTERM"]])

    // Still alive after the grace period: SIGKILL follows.
    vi.advanceTimersByTime(1999)
    expect(groupCalls).toEqual([[1234, "SIGTERM"]])
    vi.advanceTimersByTime(1)
    expect(groupCalls).toEqual([
      [1234, "SIGTERM"],
      [1234, "SIGKILL"],
    ])
    vi.useRealTimers()
    resolveExit()
  })

  it("linux: clears the SIGKILL timer when the child exits before the grace period", async () => {
    vi.useFakeTimers()
    const groupCalls: Array<[number, NodeJS.Signals]> = []
    const { child, resolveExit } = makeChild()
    const terminator = createProcessTerminator(child, "linux", (pid, signal) => {
      groupCalls.push([pid, signal])
    })

    terminator()
    expect(groupCalls).toEqual([[1234, "SIGTERM"]])
    resolveExit()
    await child.exited()
    vi.advanceTimersByTime(5000)
    expect(groupCalls).toEqual([[1234, "SIGTERM"]])
    vi.useRealTimers()
  })

  it("win32: calls child.kill() and never touches the group path", () => {
    const groupCalls: Array<[number, NodeJS.Signals]> = []
    const { child } = makeChild()
    const terminator = createProcessTerminator(child, "win32", (pid, signal) => {
      groupCalls.push([pid, signal])
    })

    terminator()
    expect(child.killCount).toBe(1)
    expect(child.killed).toEqual([])
    expect(groupCalls).toEqual([])
  })
})

describe("AcpConnection spawn environment", () => {
  const profileHome = "/tmp/agy-profile-acp-home"
  const realHome = process.env.HOME ?? "/real/home"

  function spawnWithEnv(env: NodeJS.ProcessEnv): {
    handshake: Promise<AcpConnection>
    stdin: PassThrough
    stdout: PassThrough
    capturedEnv: NodeJS.ProcessEnv | undefined
  } {
    const { proc, stdin, stdout } = makeProc()
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
      autoApprove: false,
      disableTelemetry: false,
      env,
      spawnProcess: (opts) => {
        capturedEnv = opts.env
        return proc
      },
    })
    return { handshake, stdin, stdout, capturedEnv }
  }

  async function completeHandshake(handshake: Promise<AcpConnection>, stdin: PassThrough, stdout: PassThrough): Promise<AcpConnection> {
    // The initialize request is written client -> server on proc.stdin.
    const initLine = await waitLine(stdin as unknown as NodeJS.ReadableStream)
    const initId = JSON.parse(initLine).id
    // The initialize response is written server -> client on proc.stdout.
    stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.29" },
          authMethods: [],
        },
      }) + "\n",
    )
    return handshake
  }

  it("uses the supplied env with HOME set to the profile home", async () => {
    const { handshake, stdin, stdout, capturedEnv } = spawnWithEnv({ HOME: profileHome, PATH: "/bin" })
    await completeHandshake(handshake, stdin, stdout)
    const connection = await handshake
    expect(capturedEnv?.HOME).toBe(profileHome)
    expect(capturedEnv?.PATH).toBe("/bin")
    await connection.close()
  })

  it("adds AGY_CLI_DISABLE_AUTO_UPDATE=true to the supplied env", async () => {
    const { handshake, stdin, stdout, capturedEnv } = spawnWithEnv({ HOME: profileHome })
    await completeHandshake(handshake, stdin, stdout)
    const connection = await handshake
    expect(capturedEnv?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    await connection.close()
  })

  it("does not merge the real HOME back into the supplied env", async () => {
    const { handshake, stdin, stdout, capturedEnv } = spawnWithEnv({ HOME: profileHome })
    await completeHandshake(handshake, stdin, stdout)
    const connection = await handshake
    expect(capturedEnv?.HOME).toBe(profileHome)
    expect(capturedEnv?.HOME).not.toBe(realHome)
    await connection.close()
  })

  it("passes the supplied env through unchanged (plus the auto-update flag)", async () => {
    const { handshake, stdin, stdout, capturedEnv } = spawnWithEnv({ HOME: profileHome, PATH: "/bin", CUSTOM_VAR: "retained" })
    await completeHandshake(handshake, stdin, stdout)
    const connection = await handshake
    expect(capturedEnv?.HOME).toBe(profileHome)
    expect(capturedEnv?.HOME).not.toBe(realHome)
    expect(capturedEnv?.PATH).toBe("/bin")
    expect(capturedEnv?.CUSTOM_VAR).toBe("retained")
    expect(capturedEnv?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    await connection.close()
  })
})

describe("Deid inbound wiring", () => {
  it("routes every emitted session update through inboundTransform, including synthetic tool_call_update", async () => {
    const transform = vi.fn((update: AcpUpdate) => ({
      ...update,
      update: { ...update.update, sessionUpdate: `xform:${String(update.update["sessionUpdate"])}` },
    }))
    const fake = createFakeAgy("catalog")
    const connection = await AcpConnection.spawn({
      ...spawnOpts({ spawnProcess: () => fake }),
      inboundTransform: transform,
    })
    const updates: AcpUpdate[] = []
    connection.subscribeUpdate("s1", (u) => updates.push(u))
    const out = fake.stdout as unknown as NodeJS.WritableStream
    const notify = (sessionUpdate: string, update: Record<string, unknown> = {}): void => {
      out.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate, ...update } },
        }) + "\n",
      )
    }
    notify("agent_message_chunk", { content: { type: "text", text: "hello" } })
    notify("tool_call_update", { toolCallId: "call_1", status: "completed" })
    expect(updates).toHaveLength(2)
    expect(updates[0]!.update["sessionUpdate"]).toBe("xform:agent_message_chunk")
    expect(updates[1]!.update["sessionUpdate"]).toBe("xform:tool_call_update")
    expect(transform).toHaveBeenCalledTimes(2)
    await connection.close()
  })

  it("emits the original update and a diagnostic when inboundTransform throws", async () => {
    const diagnostics: string[] = []
    const transform = vi.fn(() => {
      throw new Error("transform failed")
    })
    const fake = createFakeAgy("catalog")
    const connection = await AcpConnection.spawn({
      ...spawnOpts({ spawnProcess: () => fake }),
      inboundTransform: transform,
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    const updates: AcpUpdate[] = []
    connection.subscribeUpdate("s1", (u) => updates.push(u))
    const out = fake.stdout as unknown as NodeJS.WritableStream
    out.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } },
      }) + "\n",
    )
    expect(updates).toHaveLength(1)
    // The original (masked) update is emitted, not the transformed one.
    expect(updates[0]!.update["sessionUpdate"]).toBe("agent_message_chunk")
    expect(transform).toHaveBeenCalledTimes(1)
    expect(diagnostics.some((m) => m.includes("deid inbound transform failed"))).toBe(true)
    await connection.close()
  })
})

