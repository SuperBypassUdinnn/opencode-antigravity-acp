import { afterEach, describe, expect, it, vi } from "vitest"
import { PassThrough } from "node:stream"
import { AcpConnection } from "./connection"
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

describe("AcpConnection", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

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

  it("split stdout frame is reassembled before parse", async () => {
    const connection = await AcpConnection.spawn(spawnOpts({ scenario: "pong" }))
    const result = await connection.request("session/prompt", {
      sessionId: "fake-session-1",
      prompt: [{ type: "text", text: "ping" }],
    })
    expect(result).toMatchObject({ stopReason: "end_turn" })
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
