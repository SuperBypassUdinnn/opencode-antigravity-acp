// Purpose: Unit tests for src/plugin/profiles/quota.ts covering parseAgyUsageJson structured/text parsing and QuotaService caching, TTL, force refetch, invalidate, and no-polling.
// Data & Logic Flow: vitest suites feed structured and text agy usage outputs, assert bucket parsing and source selection, and assert QuotaService caches within TTL and never polls.
// Key Components: parseAgyUsageJson, QuotaService, QuotaBucket, ParsedQuota, QuotaServiceDeps, QUOTA_CACHE_TTL_MS

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { CommandResult, CommandRunInput } from "./command-runner"
import type { ProfileInfo } from "./service"
import { parseAgyUsageJson, type ParsedQuota, type QuotaBucket, QuotaService, type QuotaServiceDeps } from "./quota"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-quota-test-"))
  roots.push(root)
  return root
}

function profile(home: string): ProfileInfo {
  return { id: "alpha", home, builtin: false, ownership: "plugin", currentDefault: false }
}

const structuredOutput = JSON.stringify({
  command: {
    data: {
      groups: [
        {
          buckets: [
            { label: "5-hour", remaining_fraction: 0.6, reset_time: "2026-12-20T14:00:00Z", window: "5h" },
            { label: "weekly", remaining_fraction: 0.8, reset_time: "2026-12-21T00:00:00Z", window: "7d" },
          ],
        },
      ],
    },
  },
})

const textOutput = JSON.stringify({
  response: "5-hour bucket: 60% remaining, resets at 2026-12-20T14:00:00Z\nweekly bucket: 80% remaining, resets at 2026-12-21T00:00:00Z",
})

function makeDeps(overrides: {
  run?: NonNullable<QuotaServiceDeps["run"]>
  now?: () => number
  getProfile?: (profileID: string) => Promise<ProfileInfo>
} = {}): {
  deps: QuotaServiceDeps
  runCalls: Array<{ command: string; args: string[] }>
  now: () => number
} {
  const runCalls: Array<{ command: string; args: string[] }> = []
  const defaultRun: QuotaServiceDeps["run"] = vi.fn(async (input: CommandRunInput): Promise<CommandResult> => {
    runCalls.push({ command: input.command, args: input.args })
    return { code: 0, stdout: structuredOutput, stderr: "" }
  })
  const run = overrides.run ?? defaultRun
  const now = vi.fn(overrides.now ?? (() => 0))
  const deps: QuotaServiceDeps = {
    getProfile: overrides.getProfile ?? (async () => profile(makeRoot())),
    run,
    agyPath: "agy",
    now,
  }
  return { deps, runCalls, now }
}

describe("parseAgyUsageJson", () => {
  it("parses structured command.data.groups[].buckets[] with source structured", () => {
    const result = parseAgyUsageJson(structuredOutput)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("unreachable")
    expect(result.value.source).toBe("structured")
    expect(result.value.buckets).toEqual([
      { label: "5-hour", window: "5h", remainingPercent: 60, resetsAt: "2026-12-20T14:00:00Z" },
      { label: "weekly", window: "7d", remainingPercent: 80, resetsAt: "2026-12-21T00:00:00Z" },
    ])
  })

  it("prefers structured data over the text fallback", () => {
    const result = parseAgyUsageJson(
      JSON.stringify({
        command: { data: { groups: [{ buckets: [{ label: "5-hour", remaining_fraction: 0.3, window: "5h" }] }] } },
        response: "5-hour bucket: 99% remaining",
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("unreachable")
    expect(result.value.source).toBe("structured")
    expect(result.value.buckets).toHaveLength(1)
    expect(result.value.buckets[0]!.remainingPercent).toBe(30)
  })

  it("carries agy model groups into buckets and reads name when label is null", () => {
    const agyOutput = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", label: null, window: "weekly", remaining_fraction: 0.95, reset_time: "2026-12-28T06:29:41Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", label: null, window: "5h", remaining_fraction: 1, reset_time: "2026-12-24T09:44:44Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", label: null, window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-27T01:36:41Z" },
                { id: "3p-5h", name: "Five Hour Limit Remaining", label: null, window: "5h", remaining_fraction: 1, reset_time: null },
              ],
            },
          ],
        },
      },
    })
    const result = parseAgyUsageJson(agyOutput)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("unreachable")
    expect(result.value.source).toBe("structured")
    expect(result.value.buckets).toEqual([
      { label: "Weekly Limit Remaining", group: "Gemini Models", window: "weekly", remainingPercent: 95, resetsAt: "2026-12-28T06:29:41Z" },
      { label: "Five Hour Limit Remaining", group: "Gemini Models", window: "5h", remainingPercent: 100, resetsAt: "2026-12-24T09:44:44Z" },
      { label: "Weekly Limit Remaining", group: "Claude and GPT models", window: "weekly", remainingPercent: 50, resetsAt: "2026-12-27T01:36:41Z" },
      { label: "Five Hour Limit Remaining", group: "Claude and GPT models", window: "5h", remainingPercent: 100 },
    ])
  })

  it("falls back to text parsing when structured data is absent", () => {
    const result = parseAgyUsageJson(textOutput)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("unreachable")
    expect(result.value.source).toBe("text")
    expect(result.value.buckets).toHaveLength(2)
  })

  it("returns an error shape instead of throwing when both structured and text are malformed", () => {
    const result = parseAgyUsageJson("{ not json")
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("unreachable")
    expect(typeof result.error).toBe("string")
    expect(result.error.length).toBeGreaterThan(0)
  })

  it("returns an error shape for well-formed JSON with no usable buckets", () => {
    const result = parseAgyUsageJson(JSON.stringify({ command: { data: { groups: [] } } }))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("unreachable")
    expect(typeof result.error).toBe("string")
  })
})

describe("QuotaService", () => {
  it("runs agy usage --json once on first get and caches within the TTL", async () => {
    const home = makeRoot()
    const { deps, runCalls, now } = makeDeps({ getProfile: async () => profile(home), now: () => 0 })
    const service = new QuotaService(deps)
    const first = await service.get("alpha")
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("unreachable")
    expect(runCalls).toEqual([{ command: "agy", args: ["usage", "--json"] }])
    expect(first.fetchedAt).toBe(0)

    const second = await service.get("alpha")
    expect(second.ok).toBe(true)
    // Still within 60_000 ms: cache hit, run not called again.
    expect(runCalls).toHaveLength(1)
  })

  it("refetches at exactly the 60_000 ms TTL boundary", async () => {
    const home = makeRoot()
    let nowValue = 0
    const { deps, runCalls } = makeDeps({
      getProfile: async () => profile(home),
      now: () => nowValue,
    })
    const service = new QuotaService(deps)
    await service.get("alpha")
    expect(runCalls).toHaveLength(1)

    nowValue = 59_999
    await service.get("alpha")
    expect(runCalls).toHaveLength(1) // cache hit

    nowValue = 60_000
    await service.get("alpha")
    expect(runCalls).toHaveLength(2) // TTL elapsed: refetch
  })

  it("force refetches even within the TTL", async () => {
    const home = makeRoot()
    const { deps, runCalls, now } = makeDeps({ getProfile: async () => profile(home), now: () => 100 })
    const service = new QuotaService(deps)
    await service.get("alpha")
    await service.get("alpha", { force: true })
    expect(runCalls).toHaveLength(2)
  })

  it("invalidate clears only the named entry or all entries", async () => {
    const { deps, runCalls, now } = makeDeps({
      getProfile: async (id) => profile(join(makeRoot(), id)),
      now: () => 0,
    })
    const service = new QuotaService(deps)
    await service.get("alpha")
    await service.get("beta")
    expect(runCalls).toHaveLength(2)
    service.invalidate("alpha")
    await service.get("alpha") // refetch alpha only
    await service.get("beta") // cache hit
    expect(runCalls).toHaveLength(3)

    service.invalidate() // all
    await service.get("alpha")
    expect(runCalls).toHaveLength(4)
  })

  it("returns an error shape when agy usage fails, without throwing", async () => {
    const home = makeRoot()
    const run = vi.fn(async (): Promise<CommandResult> => ({ code: 1, stdout: "", stderr: "not signed in" }))
    const { deps } = makeDeps({
      getProfile: async () => profile(home),
      now: () => 0,
      run,
    })
    const service = new QuotaService(deps)
    const result = await service.get("alpha")
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("unreachable")
    expect(result.error).toContain("not signed in")
    expect(result.fetchedAt).toBe(0)
  })

  it("creates no timer or polling function (no setInterval)", () => {
    const { deps, now } = makeDeps({ now: () => 0 })
    const timers: string[] = []
    const origSetInterval = globalThis.setInterval
    const handler = ((...args: unknown[]) => {
      timers.push(String(args[0]))
      return origSetInterval.apply(globalThis, args as unknown as Parameters<typeof setInterval>) as unknown as ReturnType<typeof setInterval>
    })
    vi.spyOn(globalThis, "setInterval").mockImplementation(handler as unknown as typeof setInterval)
    try {
      new QuotaService(deps)
    } finally {
      vi.restoreAllMocks()
      globalThis.setInterval = origSetInterval
    }
    expect(timers).toHaveLength(0)
  })
})
