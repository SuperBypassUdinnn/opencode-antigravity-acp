// Purpose: Tests countDescendants, which counts live descendant processes of a pid by scanning /proc on Linux.
// Data & Logic Flow: spawned roots spawn children; countDescendants walks /proc/*/stat parent pointers and never throws on malformed or vanished entries.
// Key Components: countDescendants, /proc process-tree scanning, spawn/kill helpers, process-group cleanup.

import { afterEach, describe, expect, it, vi } from "vitest"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import { countDescendants } from "./child-monitor"

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    readFileSync: vi.fn(actual.readFileSync),
  } as unknown as typeof import("node:fs")
})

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

/** Spawn a detached node root process (its own process group) running `script`. */
function spawnRoot(script: string): {
  root: { pid: number; kill(signal?: NodeJS.Signals): void }
  ready: Promise<string>
} {
  const root = spawn("node", ["-e", script], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  return {
    root: {
      pid: root.pid!,
      kill(signal?: NodeJS.Signals): void {
        root.kill(signal)
      },
    },
    ready: waitLine(root.stdout!),
  }
}

/** Kill the root's entire process group so no test child outlives the test. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    // group already gone
  }
}

/** Poll until the descendant count reaches `expected` or the timeout elapses. */
async function waitForCount(
  pid: number,
  expected: number,
  timeoutMs = 3000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let count = 0
  while (Date.now() < deadline) {
    count = countDescendants(pid)
    if (count >= expected) return count
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return count
}

describe("countDescendants", () => {
  it("returns 0 for a process id that does not exist", () => {
    expect(countDescendants(999999)).toBe(0)
  })

  it("returns 0 immediately on a non-Linux platform", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    })
    try {
      expect(countDescendants(1)).toBe(0)
    } finally {
      if (original) Object.defineProperty(process, "platform", original)
    }
  })

  it("counts one direct child as one descendant", async () => {
    const script =
      "const { spawn } = require(\"node:child_process\")\n" +
      "spawn(\"sleep\", [\"1000\"], { stdio: \"ignore\" })\n" +
      'process.stdout.write("ready\\n")\n' +
      "process.stdin.resume()\n"
    const { root, ready } = spawnRoot(script)
    await ready
    expect(countDescendants(root.pid)).toBe(1)
    killGroup(root.pid)
  })

  it("counts a child and its grandchild as two descendants", async () => {
    // root -> child(node) -> grandchild(sleep)
    const inner =
      "const { spawn } = require(\"node:child_process\")\n" +
      "spawn(\"sleep\", [\"1000\"], { stdio: \"ignore\" })\n" +
      "process.stdin.resume()\n"
    const script =
      "const { spawn } = require(\"node:child_process\")\n" +
      "const child = spawn(\"node\", [\"-e\", " +
      JSON.stringify(inner) +
      "], { stdio: \"ignore\" })\n" +
      'process.stdout.write("ready\\n")\n' +
      "process.stdin.resume()\n"
    const { root, ready } = spawnRoot(script)
    await ready
    expect(await waitForCount(root.pid, 2)).toBe(2)
    killGroup(root.pid)
  })

  it("never throws on a malformed or vanished /proc entry", () => {
    vi.mocked(fs.readdirSync as unknown as () => string[]).mockReturnValue([
      "1",
      "2",
    ])
    vi.mocked(fs.readFileSync).mockImplementation((path) => {
      const p = String(path)
      if (p.includes("/proc/1/stat")) return "malformed stat without paren"
      throw new Error("no such process")
    })
    // Must not throw and must report zero descendants.
    expect(countDescendants(1)).toBe(0)
  })
})
