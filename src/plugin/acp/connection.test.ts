import { afterEach, describe, expect, it, vi } from "vitest"
import { PassThrough } from "node:stream"
import { AcpConnection, type AcpProcess } from "./connection"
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
  spawnProcess?: Parameters<typeof AcpConnection.spawn>[0]["spawnProcess"]
} = {}): Parameters<typeof AcpConnection.spawn>[0] {
  const scenario = overrides.scenario ?? "catalog"
  return {
    command: "agy",
    minVersion: overrides.minVersion ?? "1.5.22",
    cwd: "/tmp/agy-acp-test",
    sandbox: false,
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

  it("spawn does not forward --gemini-dir when geminiDir is unset", async () => {
    let capturedArgs: string[] | undefined
    const { proc, stdin, stdout } = makeProc()
    const handshake = AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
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

  it("non-JSON stdout line rejects pending requests and marks dead", async () => {
    const fake = createFakeAgy("pong")
    const connection = await AcpConnection.spawn({
      command: "agy",
      minVersion: "1.5.22",
      cwd: "/tmp/agy-acp-test",
      sandbox: false,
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

  describe("session lifecycle", () => {
    it("newSession returns session id and models", async () => {
      const connection = await AcpConnection.spawn(spawnOpts({ scenario: "catalog" }))
      const info = await connection.newSession("/tmp/agy-acp-test")
      expect(info.sessionId).toBe("fake-session-1")
      expect(info.models.availableModels.length).toBeGreaterThan(0)
      expect(info.models.currentModelId).toBe("gemini-4-neon-high")
      await connection.close()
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

      const updates: AcpUpdate[] = []
      const loadPromise = connection.loadSession(
        "fake-session-1",
        "/tmp/agy-acp-test",
        (u) => updates.push(u),
      )

      // Drive replay notifications + the load response on the server side.
      // The session/load request id is 1 (initialize consumed id 0).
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
          id: 1,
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
  })
})
