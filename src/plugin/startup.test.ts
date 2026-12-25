// Purpose: Unit tests for runStartup covering invalid-config cleanup skipping, invalid-json diagnostics, cleanup invocation on valid config, failure preservation, non-blocking probe behavior, rejection reporting, and successful probe doctor report population.
// Data & Logic Flow: Vitest suites mock cleanupLegacyAccounts, drive runStartup with temp dirs and fake probes (never-resolving, rejecting, succeeding), and assert loaded.usable, cleanup call args, onDiagnostic report fields (reachable, version, acp.available, incidents), and that startup resolves before a never-resolving probe times out.
// Key Components: runStartup, baseInput, cleanupLegacyAccounts

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { runStartup } from "./startup"
import { resolvePluginPaths } from "./paths"

vi.mock("./migration/legacy-accounts", () => ({
  cleanupLegacyAccounts: vi.fn(),
}))

import { cleanupLegacyAccounts } from "./migration/legacy-accounts"
import type { LegacyAccountsResult } from "./migration/legacy-accounts"

const roots: string[] = []

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-startup-test-"))
  roots.push(root)
  return root
}

function injectedEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home } as NodeJS.ProcessEnv
}

function writeUserConfig(home: string, content: unknown): void {
  const configDir = join(home, ".config", "opencode")
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, "antigravity.json"), JSON.stringify(content), "utf-8")
}

function baseInput(home: string) {
  return {
    directory: home,
    env: injectedEnv(home),
    paths: resolvePluginPaths(injectedEnv(home), home),
    probe: vi.fn(async () => ({ acpOk: true })),
    onDiagnostic: vi.fn(),
  }
}

describe("runStartup invalid configuration", () => {
  it("skips legacy account cleanup and returns usable:false for invalid user JSON", async () => {
    const home = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "antigravity.json"), "{broken", "utf-8")

    const result = await runStartup(baseInput(home))

    expect(result.loaded.usable).toBe(false)
    expect(cleanupLegacyAccounts).not.toHaveBeenCalled()
    expect(result.legacyAccounts).toEqual({ status: "absent" })
  })

  it("reports an invalid-json diagnostic for the user config", async () => {
    const home = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "antigravity.json"), "{broken", "utf-8")

    const result = await runStartup(baseInput(home))

    expect(
      result.loaded.diagnostics.some(
        (d) => d.code === "invalid-json" && d.source === "user",
      ),
    ).toBe(true)
  })
})

describe("runStartup valid configuration", () => {
  it("runs legacy account cleanup exactly once", async () => {
    const home = makeRoot()
    writeUserConfig(home, {})
    vi.mocked(cleanupLegacyAccounts).mockResolvedValue({
      status: "purged",
      backup: { path: join(home, "backup.bak"), sha256: "abc", size: 2 },
    } as LegacyAccountsResult)

    const result = await runStartup(baseInput(home))

    expect(result.loaded.usable).toBe(true)
    expect(cleanupLegacyAccounts).toHaveBeenCalledTimes(1)
    expect(cleanupLegacyAccounts).toHaveBeenCalledWith({
      configDir: join(home, ".config", "opencode"),
      paths: expect.objectContaining({ configDir: join(home, ".config", "opencode") }),
    })
    expect(result.legacyAccounts.status).toBe("purged")
  })

  it("reports a cleanup failure without throwing", async () => {
    const home = makeRoot()
    writeUserConfig(home, {})
    vi.mocked(cleanupLegacyAccounts).mockResolvedValue({
      status: "preserved",
      reason: "backup directory is not writable",
    } as LegacyAccountsResult)

    const result = await runStartup(baseInput(home))

    expect(result.legacyAccounts).toEqual({
      status: "preserved",
      reason: "backup directory is not writable",
    })
  })
})

describe("runStartup capability probe", () => {
  it("does not block on a never-resolving probe", async () => {
    const home = makeRoot()
    writeUserConfig(home, {})
    const probe = vi.fn(() => new Promise<never>(() => {}))

    const start = Date.now()
    await runStartup({ ...baseInput(home), probe })
    const elapsed = Date.now() - start

    // runStartup must not await the probe, so it resolves well before the
    // vitest test timeout even though the probe never settles.
    expect(elapsed).toBeLessThan(1000)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it("catches a rejecting probe and reports it through onDiagnostic", async () => {
    const home = makeRoot()
    writeUserConfig(home, {})
    const onDiagnostic = vi.fn()
    const probe = vi.fn(async () => {
      throw new Error("agy binary is not reachable")
    })

    await runStartup({ ...baseInput(home), probe, onDiagnostic })
    // Let the fire-and-forget rejection handler schedule.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    const report = onDiagnostic.mock.calls[0]![0]
    expect(report.agy.reachable).toBe(false)
    expect(report.agy.path).toBe("agy")
    expect(report.agy.error).toContain("agy binary is not reachable")
    expect(report.incidents).toHaveLength(1)
    expect(report.incidents[0].scope).toBe("runtime")
  })

  it("populates the doctor report on a successful probe through onDiagnostic", async () => {
    const home = makeRoot()
    writeUserConfig(home, {})
    const onDiagnostic = vi.fn()
    const probe = vi.fn(async () => ({ agyVersion: "1.6.0", acpOk: true }))

    await runStartup({ ...baseInput(home), probe, onDiagnostic })
    // Let the fire-and-forget success handler schedule.
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    const report = onDiagnostic.mock.calls[0]![0]
    expect(report.agy.reachable).toBe(true)
    expect(report.agy.path).toBe("agy")
    expect(report.agy.version).toBe("1.6.0")
    expect(report.acp.available).toBe(true)
  })
})

describe("runStartup result shape", () => {
  it("returns the loaded config and legacy accounts result", async () => {
    const home = makeRoot()
    writeUserConfig(home, { acp_sandbox: true })
    vi.mocked(cleanupLegacyAccounts).mockResolvedValue({ status: "absent" })

    const result = await runStartup(baseInput(home))

    expect(result.loaded.config.acp_sandbox).toBe(true)
    expect(existsSync(result.loaded.sources.user.path)).toBe(true)
    expect(result.legacyAccounts).toEqual({ status: "absent" })
  })
})
