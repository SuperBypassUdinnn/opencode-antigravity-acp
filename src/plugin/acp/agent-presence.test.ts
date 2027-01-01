// Purpose: Tests probeAgentPresence: PATH resolution of agy, version minimum checks, results cached by binary path plus mtime.
// Data & Logic Flow: mocked fs/promises access/stat per case yields available/outdated/not-found/unreadable verdicts cached by path plus mtime.
// Key Components: probeAgentPresence, resetAgentPresenceCache, PATH splitting, version parsing, mtime cache.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { access, stat } from "node:fs/promises"
import { type Stats } from "node:fs"
import { delimiter } from "node:path"
import { probeAgentPresence, resetAgentPresenceCache } from "./agent-presence"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    access: vi.fn<(path: string) => Promise<void>>(),
    stat: vi.fn<(path: string) => Promise<Stats>>(),
  }
})

const mockedAccess = vi.mocked(access)
const mockedStat = vi.mocked(stat)

beforeEach(() => {
  resetAgentPresenceCache()
  mockedAccess.mockReset()
  mockedStat.mockReset()
})

afterEach(() => {
  resetAgentPresenceCache()
  vi.restoreAllMocks()
})

describe("probeAgentPresence", () => {
  it("resolves a bare command through PATH entries split by the platform delimiter", async () => {
    const originalPath = process.env.PATH
    process.env.PATH = ["/usr/local/bin", "/usr/bin"].join(delimiter)
    const spawnVersion = vi.fn(async () => "1.5.30")
    mockedAccess.mockImplementation(async (candidate: Parameters<typeof access>[0]) => {
      if (candidate === "/usr/bin/agy") return
      throw new Error("ENOENT")
    })
    mockedStat.mockResolvedValue({ mtimeMs: 1000 } as unknown as Stats)
    try {
      const result = await probeAgentPresence({
        command: "agy",
        minVersion: "1.5.22",
        spawnVersion,
      })
      expect(result).toEqual({ available: true, version: "1.5.30", minimum: "1.5.22" })
      expect(spawnVersion).toHaveBeenCalledWith("/usr/bin/agy")
    } finally {
      process.env.PATH = originalPath
    }
  })

  it("does not split PATH entries by the path separator", async () => {
    const originalPath = process.env.PATH
    process.env.PATH = ["/opt/tools", "/usr/bin"].join(delimiter)
    const spawnVersion = vi.fn(async () => "1.5.30")
    const probed: string[] = []
    mockedAccess.mockImplementation(async (candidate: Parameters<typeof access>[0]) => {
      probed.push(String(candidate))
      if (candidate === "/usr/bin/agy") return
      throw new Error("ENOENT")
    })
    mockedStat.mockResolvedValue({ mtimeMs: 1000 } as unknown as Stats)
    try {
      await probeAgentPresence({ command: "agy", minVersion: "1.5.22", spawnVersion })
      // "/usr/agy" would be the result of splitting PATH on "/" instead of ":".
      expect(probed).not.toContain("/usr/agy")
      expect(probed).toContain("/usr/bin/agy")
    } finally {
      process.env.PATH = originalPath
    }
  })

  it("reports not-found without spawning when the command does not resolve on PATH", async () => {
    const spawnVersion = vi.fn(async () => "1.5.30")
    mockedAccess.mockRejectedValue(new Error("ENOENT"))
    const result = await probeAgentPresence({
      command: "nonexistent-agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(result).toEqual({ available: false, version: "", minimum: "1.5.22", reason: "not-found" })
    expect(spawnVersion).not.toHaveBeenCalled()
  })

  it("reports available when the observed version meets the minimum", async () => {
    const spawnVersion = vi.fn(async () => "agy 1.5.30")
    mockedAccess.mockResolvedValue(undefined)
    mockedStat.mockResolvedValue({ mtimeMs: 1000 } as unknown as Stats)
    const result = await probeAgentPresence({
      command: "/usr/bin/agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(result).toEqual({ available: true, version: "1.5.30", minimum: "1.5.22" })
    expect(spawnVersion).toHaveBeenCalledTimes(1)
    expect(spawnVersion).toHaveBeenCalledWith("/usr/bin/agy")
  })

  it("reports outdated when the observed version is below the minimum", async () => {
    const spawnVersion = vi.fn(async () => "1.5.10")
    mockedAccess.mockResolvedValue(undefined)
    mockedStat.mockResolvedValue({ mtimeMs: 1000 } as unknown as Stats)
    const result = await probeAgentPresence({
      command: "/usr/bin/agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(result).toEqual({ available: false, version: "1.5.10", minimum: "1.5.22", reason: "outdated" })
    expect(spawnVersion).toHaveBeenCalledTimes(1)
  })

  it("caches by binary path plus mtime, re-probing after the mtime changes", async () => {
    const spawnVersion = vi.fn(async () => "1.5.30")
    mockedAccess.mockResolvedValue(undefined)
    mockedStat.mockResolvedValue({ mtimeMs: 1000 } as unknown as Stats)
    const first = await probeAgentPresence({
      command: "/usr/bin/agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(first.available).toBe(true)
    expect(spawnVersion).toHaveBeenCalledTimes(1)

    const second = await probeAgentPresence({
      command: "/usr/bin/agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(second).toBe(first)
    expect(spawnVersion).toHaveBeenCalledTimes(1)

    mockedStat.mockResolvedValue({ mtimeMs: 2000 } as unknown as Stats)
    const third = await probeAgentPresence({
      command: "/usr/bin/agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(third.available).toBe(true)
    expect(spawnVersion).toHaveBeenCalledTimes(2)
  })

  it("reports unreadable when the version output cannot be parsed", async () => {
    const spawnVersion = vi.fn(async () => "not a version")
    mockedAccess.mockResolvedValue(undefined)
    mockedStat.mockResolvedValue({ mtimeMs: 1000 } as unknown as Stats)
    const result = await probeAgentPresence({
      command: "/usr/bin/agy",
      minVersion: "1.5.22",
      spawnVersion,
    })
    expect(result).toEqual({ available: false, version: "", minimum: "1.5.22", reason: "unreadable" })
  })
})
