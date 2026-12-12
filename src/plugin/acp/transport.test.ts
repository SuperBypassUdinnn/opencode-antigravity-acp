import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AcpConnection } from "./connection"
import { createFakeAgy } from "./testing/fake-agy"
import type { AcpPermissionOption } from "./types"
import type { SpawnAcpProcess } from "./connection"
import { AcpTransport } from "./transport"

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
})
