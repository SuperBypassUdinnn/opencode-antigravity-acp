// Purpose: Pin the strict-mode shim heartbeat watcher: counter-only diffing for hook errors and silent hooks, silence on deny-only updates and missing files, and single-shot diagnostics per occurrence.
// Data & Logic Flow: vitest suites write synthetic counter-only heartbeat JSON files in temp directories, invoke createStrictWatch().toolCallSeen() / postTurn(), and assert exact diagnostic messages and counts without any payload data.
// Key Components: createStrictWatch

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createStrictWatch } from "./strict-watch"
import type { ShimHeartbeat } from "./shim-core"

const dirs: string[] = []

function makeHeartbeatPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "deid-strict-watch-"))
  dirs.push(dir)
  return join(dir, "heartbeat.jsonl")
}

function writeHeartbeat(
  path: string,
  counts: { pre: number; post: number; deny: number; error: number },
): void {
  const record: ShimHeartbeat = {
    version: 1,
    lastEventAt: new Date().toISOString(),
    counts,
  }
  writeFileSync(path, JSON.stringify(record))
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  dirs.length = 0
})

describe("createStrictWatch", () => {
  it("postTurn diagnoses an error count increase once", () => {
    const heartbeatPath = makeHeartbeatPath()
    writeHeartbeat(heartbeatPath, { pre: 1, post: 1, deny: 0, error: 0 })
    const onDiagnostic = vi.fn()
    const watch = createStrictWatch({ heartbeatPath, onDiagnostic })

    writeHeartbeat(heartbeatPath, { pre: 2, post: 1, deny: 0, error: 2 })
    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith(
      "deid strict: agy shim hook errors increased by 2 this turn",
    )

    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
  })

  it("postTurn diagnoses a silent hook when tool calls were seen but pre did not advance", () => {
    const heartbeatPath = makeHeartbeatPath()
    writeHeartbeat(heartbeatPath, { pre: 2, post: 2, deny: 0, error: 0 })
    const onDiagnostic = vi.fn()
    const watch = createStrictWatch({ heartbeatPath, onDiagnostic })

    watch.toolCallSeen()
    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith(
      "deid strict: agy shim hooks did not run for tool calls this turn (silent hook)",
    )

    // When pre does advance after tool calls, postTurn stays quiet.
    watch.toolCallSeen()
    writeHeartbeat(heartbeatPath, { pre: 3, post: 2, deny: 0, error: 0 })
    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
  })

  it("postTurn is quiet when counters only show denies", () => {
    const heartbeatPath = makeHeartbeatPath()
    writeHeartbeat(heartbeatPath, { pre: 1, post: 1, deny: 0, error: 0 })
    const onDiagnostic = vi.fn()
    const watch = createStrictWatch({ heartbeatPath, onDiagnostic })

    writeHeartbeat(heartbeatPath, { pre: 1, post: 1, deny: 5, error: 0 })
    watch.postTurn()
    expect(onDiagnostic).not.toHaveBeenCalled()

    // Even when a tool call was seen and denied, pre advanced so it stays quiet.
    watch.toolCallSeen()
    writeHeartbeat(heartbeatPath, { pre: 2, post: 1, deny: 6, error: 0 })
    watch.postTurn()
    expect(onDiagnostic).not.toHaveBeenCalled()
  })

  it("postTurn never throws on a missing heartbeat file", () => {
    const heartbeatPath = makeHeartbeatPath()
    const onDiagnostic = vi.fn()
    const watch = createStrictWatch({ heartbeatPath, onDiagnostic })

    expect(() => watch.postTurn()).not.toThrow()
    expect(onDiagnostic).not.toHaveBeenCalled()
  })

  it("each occurrence is diagnosed exactly once", () => {
    const heartbeatPath = makeHeartbeatPath()
    writeHeartbeat(heartbeatPath, { pre: 0, post: 0, deny: 0, error: 0 })
    const onDiagnostic = vi.fn()
    const watch = createStrictWatch({ heartbeatPath, onDiagnostic })

    // First error burst: diagnosed once.
    writeHeartbeat(heartbeatPath, { pre: 1, post: 0, deny: 0, error: 1 })
    watch.postTurn()
    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenNthCalledWith(
      1,
      "deid strict: agy shim hook errors increased by 1 this turn",
    )

    // Silent hook turn: diagnosed once; next idle turn stays quiet.
    watch.toolCallSeen()
    watch.postTurn()
    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(2)
    expect(onDiagnostic).toHaveBeenNthCalledWith(
      2,
      "deid strict: agy shim hooks did not run for tool calls this turn (silent hook)",
    )

    // Second error burst: diagnosed once with the new delta (not cumulative).
    writeHeartbeat(heartbeatPath, { pre: 2, post: 0, deny: 0, error: 4 })
    watch.postTurn()
    watch.postTurn()
    expect(onDiagnostic).toHaveBeenCalledTimes(3)
    expect(onDiagnostic).toHaveBeenNthCalledWith(
      3,
      "deid strict: agy shim hook errors increased by 3 this turn",
    )
  })
})
