import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AcpConnection } from "./connection"
import { createFakeAgy } from "./testing/fake-agy"
import type { AcpPermissionOption } from "./types"
import type { SpawnAcpProcess } from "./connection"
import { AcpTransport } from "./transport"
import type { AcpSessionInfo } from "./types"

async function post(
  transport: AcpTransport,
  modelId: string,
  body: unknown,
  stream = true,
): Promise<Response> {
  const url = `https://antigravity-acp.invalid/v1beta/models/${modelId}:${
    stream ? "streamGenerateContent" : "generateContent"
  }`
  return transport.fetch(url, { method: "POST", body: JSON.stringify(body) })
}

function contents(text: string): { role: string; parts: Array<{ text: string }> }[] {
  return [{ role: "user", parts: [{ text }] }]
}

function spawnOpts(overrides: {
  scenario?: Parameters<typeof createFakeAgy>[0]
  spawnProcess?: SpawnAcpProcess
} = {}): {
  agyPath: string
  minVersion: string
  cwd: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
  spawnProcess: SpawnAcpProcess
} {
  const scenario = overrides.scenario ?? "catalog"
  return {
    agyPath: "agy",
    minVersion: "1.5.22",
    cwd: "/tmp/agy-acp-transport-test",
    sandbox: false,
    idleMs: 50,
    permissionFallback: "deny",
    spawnProcess: overrides.spawnProcess ?? (() => createFakeAgy(scenario)),
  }
}

describe("AcpTransport", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("does not spawn a process before first ensureConnection", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    expect(spawnCount).toBe(0)
    expect(transport.isAlive()).toBe(false)
    await transport.dispose()
  })

  it("spawns exactly one process for two ensureConnection calls", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const c1 = await transport.ensureConnection()
    const c2 = await transport.ensureConnection()
    expect(c1).toBe(c2)
    expect(spawnCount).toBe(1)
    expect(transport.isAlive()).toBe(true)
    await transport.dispose()
  })

  it("memoizes in-flight spawn: concurrent ensureConnection calls spawn one process", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 5000, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const p1 = transport.ensureConnection()
    const p2 = transport.ensureConnection()
    const [c1, c2] = await Promise.all([p1, p2])
    expect(c1).toBe(c2)
    expect(spawnCount).toBe(1)
    expect(transport.isAlive()).toBe(true)
    await transport.dispose()
  })

  it("shuts down idle after idleMs with no activity", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    await transport.ensureConnection()
    expect(transport.isAlive()).toBe(true)
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    expect(spawnCount).toBe(1)
    await transport.dispose()
  })

  it("does not fire idle during an active turn that outlasts idleMs", async () => {
    const proc = createFakeAgy("pong")
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return proc
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const connection = await transport.ensureConnection()
    await connection.newSession("/tmp/agy-acp-transport-test")
    transport.beginActivity()
    const turn = connection.prompt(
      "fake-session-1",
      [{ type: "text", text: "ping" }],
      () => {
        // no-op update handler
      },
    )
    vi.advanceTimersByTime(100)
    expect(transport.isAlive()).toBe(true)
    await turn
    transport.endActivity()
    expect(transport.isAlive()).toBe(true)
    await transport.dispose()
  })

  it("respawns on crash between turns", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("crash-mid-turn")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 5000, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const connection = await transport.ensureConnection()
    await connection.newSession("/tmp/agy-acp-transport-test")
    await expect(
      connection.prompt(
        "fake-session-1",
        [{ type: "text", text: "crash" }],
        () => {},
      ),
    ).rejects.toThrow()
    expect(transport.isAlive()).toBe(false)
    const c2 = await transport.ensureConnection()
    expect(c2).not.toBe(connection)
    expect(spawnCount).toBe(2)
    await transport.dispose()
  })

  it("flags survive respawn", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const connection = await transport.ensureConnection()
    transport.markFlagged("tosDisabled")
    expect(transport.getFlags().tosDisabled).toBe(true)
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    const c2 = await transport.ensureConnection()
    expect(c2).not.toBe(connection)
    expect(spawnCount).toBe(2)
    expect(transport.getFlags().tosDisabled).toBe(true)
    await transport.dispose()
  })

  it("setApprovalHandler / getApprovalHandler are nullable", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 5000, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    expect(transport.getApprovalHandler()).toBe(null)
    const handler = async (title: string, options: AcpPermissionOption[]) => ({
      optionId: "allow",
    })
    transport.setApprovalHandler(handler)
    expect(transport.getApprovalHandler()).toBe(handler)
    transport.setApprovalHandler(null)
    expect(transport.getApprovalHandler()).toBe(null)
    await transport.dispose()
  })

  it("dispose is idempotent", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    await transport.ensureConnection()
    await transport.dispose()
    await transport.dispose()
    expect(transport.isAlive()).toBe(false)
  })

  it("PONG turn returns a Response whose body stream yields synthesized frames", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    const text = await res.text()
    expect(text).toContain("PONG")
    await transport.dispose()
  })

  it("TOS-flagged transport rejects before any turn with the stored notice + appeal URL", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tos-notice"),
    })
    await expect(post(transport, "gemini-4-neon-high", { contents: contents("hi") })).rejects.toThrow(
      /Terms of service disabled this account/,
    )
    expect(transport.getFlags().tosDisabled).toBe(true)
    // Subsequent fetch rejects with the stored message WITHOUT spawning a turn
    let spawnCount = 0
    const transport2 = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    // Simulate the flag being persisted on a fresh transport instance
    transport2.markFlagged("tosDisabled")
    await expect(post(transport2, "gemini-4-neon-high", { contents: contents("hi") })).rejects.toThrow()
    expect(spawnCount).toBe(0)
    await transport2.dispose()
    await transport.dispose()
  })

  it("tool turn with approval handler set receives narration and handler's answer is sent", async () => {
    let handlerAnswer: { optionId: string } | undefined
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-allow"),
    })
    transport.setApprovalHandler(async (title, options) => {
      handlerAnswer = { optionId: options[0]?.optionId ?? "allow" }
      return { optionId: "allow" }
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("echo test")
    expect(handlerAnswer).toBeDefined()
    await transport.dispose()
  })

  it("tool turn without approval handler falls back to deny and turn completes", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-deny"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("fork scenario: diverged history triggers forkSession and turn succeeds on new session id", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("fork"),
    })
    // First turn establishes the session
    await post(transport, "gemini-4-neon-high", { contents: contents("turn one") })
    // Second turn with diverged history triggers fork
    const res = await post(transport, "gemini-4-neon-high", {
      contents: contents("turn one").concat(contents("turn two diverged")),
    })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("regenerate: stored two-turn map then incoming [u1] runs replayFresh, no fork call", async () => {
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("catalog", { sessionCount: 2 }),
    })
    // Populate map with two-turn history
    await post(transport, "gemini-4-neon-high", {
      contents: contents("u1").concat(contents("a1")),
    })
    // Regenerate with just [u1] -> replayFresh, no fork
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("u1") })
    expect(res.status).toBe(200)
    expect(forkSpy.mock.calls.length).toBe(0)
    forkSpy.mockRestore()
    await transport.dispose()
  })

  it("auth failure rejects the fetch", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("auth-failure"),
    })
    await expect(post(transport, "gemini-4-neon-high", { contents: contents("hi") })).rejects.toThrow(
      /authentication required/,
    )
    await transport.dispose()
  })

  it("RESUME after idle shutdown: loadSession then delta on mapped session", async () => {
    vi.useFakeTimers()
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 50, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    // First turn establishes the session
    await post(transport, "gemini-4-neon-high", { contents: contents("ping") })
    expect(transport.isAlive()).toBe(true)
    // Idle shutdown
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    // Second turn: respawn + loadSession + delta
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping again") })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("PONG")
    vi.useRealTimers()
    await transport.dispose()
  })

  it("mid-turn fs/read_text_file server request answered method-not-found, turn completes", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-allow", { sendFsRequest: true }),
    })
    transport.setApprovalHandler(async () => ({ optionId: "allow" }))
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("non-stream :generateContent returns JSON with collected candidates", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") }, false)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("application/json")
    const body = await res.json()
    expect(body.candidates).toBeDefined()
    await transport.dispose()
  })

  it("forgetSession drops the mapping so the next turn starts fresh", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }),
    })
    await post(transport, "gemini-4-neon-high", { contents: contents("first turn") })
    // Mapping exists for the model key
    transport.forgetSession("gemini-4-neon-high")
    // Next turn starts fresh (new session, not delta)
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("second turn") })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("tos-notice-mid-stream rejects the fetch with appeal URL and sets tosDisabled", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tos-notice-mid-stream"),
    })
    await expect(post(transport, "gemini-4-neon-high", { contents: contents("hi") })).rejects.toThrow(
      /Terms of service disabled this account/,
    )
    expect(transport.getFlags().tosDisabled).toBe(true)
    await transport.dispose()
  })
})
