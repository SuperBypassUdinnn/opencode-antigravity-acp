import { afterEach, describe, expect, it, vi } from "vitest"
import { PassThrough } from "node:stream"
import { AcpConnection, type AcpProcess } from "./connection"
import { createFakeAgy } from "./testing/fake-agy"

function spawnOpts(overrides: {
  scenario?: Parameters<typeof createFakeAgy>[0]
  version?: string
  minVersion?: string
  spawnProcess?: Parameters<typeof AcpConnection.spawn>[0]["spawnProcess"]
} = {}): Parameters<typeof AcpConnection.spawn>[0] {
  const scenario = overrides.scenario ?? "catalog"
  return {
    command: "agy",
    minVersion: overrides.minVersion ?? "1.5.22",
    cwd: "/tmp/agy-acp-test",
    sandbox: false,
    spawnProcess: overrides.spawnProcess
      ?? (() => createFakeAgy(scenario, { version: overrides.version })),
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
    ;(fake.stdout as PassThrough).write("not json at all\n")
    await expect(promise).rejects.toThrow(/ndjson parse error/)
    expect(connection.isAlive()).toBe(false)
    await connection.close()
  })
})
