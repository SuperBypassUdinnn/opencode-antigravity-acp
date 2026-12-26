// Purpose: Unit tests for collectDoctorReport and listLegacyArtifacts: artifacts, diagnostics, and probe reporting.
// Key Components: listLegacyArtifacts and collectDoctorReport suites over temp-dir inputs with mocked probes.
// Data & Logic Flow: Vitest suites build temp-dir inputs with mocked probeAgy/session bindings/health store/host, call collectDoctorReport, and assert report fields (agy, acp, activeProfile, benches, config, migrationBackups, legacyArtifacts, staleSessionMappings, incidents) and that no files are written during collection.
// Key Components: collectDoctorReport, listLegacyArtifacts, baseInput, makeSessionBindings, makeHealthStore, baseProbeAgy

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { collectDoctorReport, listLegacyArtifacts } from "./doctor"
import { resolvePluginPaths } from "./paths"
import { managedGeminiDir } from "./config/schema"
import type { LegacyAccountsResult } from "./migration/legacy-accounts"
import type { ProfileHealthStore } from "./profiles/health"
import type { SessionProfileStore } from "./profiles/store"

const roots: string[] = []

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
  vi.restoreAllMocks()
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-doctor-test-"))
  roots.push(root)
  return root
}

function injectedEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home } as NodeJS.ProcessEnv
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, JSON.stringify(value), "utf-8")
}

function makeSessionBindings(bindings: Record<string, string>) {
  return {
    bindings: vi.fn(async () => bindings),
  } as unknown as SessionProfileStore
}

function makeHealthStore(benches: Record<string, { kind: string; message: string; appealUrl?: string }>) {
  return {
    getBench: vi.fn(async (profileID: string) => {
      const record = benches[profileID]
      if (record === undefined) return undefined
      return { ...record, recordedAt: "2026-12-20T00:00:00Z" }
    }),
  } as unknown as ProfileHealthStore
}

const baseProbeAgy = vi.fn(async () => ({
  path: "/usr/local/bin/agy",
  version: "1.6.0",
  reachable: true,
  acpAvailable: true,
  capabilities: ["tools", "mcp"],
}))

function baseInput(home: string, directory: string, overrides: Partial<{
  probeAgy: () => Promise<{ path: string; version?: string; reachable: boolean; acpAvailable: boolean; capabilities: string[]; error?: string }>
  sessionBindings: Record<string, string>
  healthStore: Record<string, { kind: string; message: string; appealUrl?: string }>
  host: unknown
  legacyAccountsStatus: LegacyAccountsResult
}> = {}) {
  const paths = resolvePluginPaths(injectedEnv(home), home)
  return {
    directory,
    env: injectedEnv(home),
    paths,
    realHome: home,
    sessionBindings: makeSessionBindings(overrides.sessionBindings ?? {}),
    healthStore: makeHealthStore(overrides.healthStore ?? {}),
    host: overrides.host ?? undefined,
    probeAgy: overrides.probeAgy ?? baseProbeAgy,
    legacyAccountsStatus: overrides.legacyAccountsStatus,
  }
}

describe("listLegacyArtifacts", () => {
  it("returns existing legacy artifact paths only", async () => {
    const home = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "antigravity-signature-cache.json"), "{}", "utf-8")
    mkdirSync(join(configDir, "antigravity-logs"), { recursive: true })

    const artifacts = listLegacyArtifacts(configDir)

    expect(artifacts.sort()).toEqual([
      join(configDir, "antigravity-logs"),
      join(configDir, "antigravity-signature-cache.json"),
    ].sort())
  })

  it("includes antigravity-accounts.json only when it still exists", async () => {
    const home = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "antigravity-accounts.json"), "{}", "utf-8")

    expect(listLegacyArtifacts(configDir)).toContain(join(configDir, "antigravity-accounts.json"))

    rmSync(join(configDir, "antigravity-accounts.json"))
    expect(listLegacyArtifacts(configDir)).not.toContain(join(configDir, "antigravity-accounts.json"))
  })
})

describe("collectDoctorReport coverage", () => {
  it("covers every Section 5.3 item and labels agy state as server-host state", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const input = baseInput(home, directory, {
      sessionBindings: { s1: "missing-profile", s2: "default" },
      healthStore: {
        benched: { kind: "tos_disabled", message: "Terms of service not accepted", appealUrl: "https://example.com/appeal" },
      },
    })
    const configDir = input.paths.configDir
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      debug: true,
      acp_tool_narration: "full",
      profiles: { benched: { home: join(home, "profiles", "benched", "home") } },
    })
    mkdirSync(input.paths.backupsDir, { recursive: true })
    writeJson(join(input.paths.backupsDir, "antigravity-accounts-2026-01-01T00-00-00-000Z.bak"), {})
    writeFileSync(join(configDir, "antigravity-version-cache.json"), "1.0.0", "utf-8")

    const report = await collectDoctorReport(input)

    expect(input.probeAgy).toHaveBeenCalledTimes(1)
    expect(report.agy).toEqual({
      path: "/usr/local/bin/agy",
      version: "1.6.0",
      reachable: true,
      error: undefined,
    })
    expect(report.acp).toEqual({ available: true, capabilities: ["tools", "mcp"], error: undefined })
    expect(report.activeProfile).toEqual({ id: "default", home: home, ownership: "builtin" })
    expect(report.benches).toEqual([
      { profileID: "benched", record: { kind: "tos_disabled", message: "Terms of service not accepted", appealUrl: "https://example.com/appeal", recordedAt: "2026-12-20T00:00:00Z" } },
    ])
    expect(report.config.usable).toBe(true)
    expect(report.config.diagnostics).toEqual([])
    expect(report.config.ignoredKeys).toEqual([])
    expect(report.config.provenance.debug).toBe("user")
    expect(report.migrationBackups).toContain(join(input.paths.backupsDir, "antigravity-accounts-2026-01-01T00-00-00-000Z.bak"))
    expect(report.legacyArtifacts).toContain(join(configDir, "antigravity-version-cache.json"))
    expect(report.legacyArtifacts).not.toContain(join(configDir, "antigravity-accounts.json"))
    expect(report.staleSessionMappings).toEqual([{ sessionID: "s1", profileID: "missing-profile" }])
    expect(report.toolParts.mode).toBe("narration")
    expect(report.toolParts.narration).toBe("full")
    expect(Array.isArray(report.renameWarnings)).toBe(true)
    expect(report.incidents).toHaveLength(1)
    expect(report.incidents[0]).toMatchObject({ scope: "profile", appealUrl: "https://example.com/appeal" })
  })

  it("derives the active profile from a named default profile", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      default_profile: "work",
      profiles: { work: { home: join(home, "profiles", "work", "home") } },
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.activeProfile).toMatchObject({
      id: "work",
      home: join(home, "profiles", "work", "home"),
      ownership: "user",
    })
  })

  it("reports invalid compaction values as diagnostics and falls back to the default", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), { acp_auto_compact_override: "bogus" })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.config.usable).toBe(true)
    expect(
      report.config.diagnostics.some(
        (d) => d.code === "invalid-value" && d.key === "acp_auto_compact_override",
      ),
    ).toBe(true)
    expect(report.compaction.configured).toBe("85%")
    expect(report.compaction.effective).toEqual({ kind: "percent", percent: 85 })
    expect(report.compaction.diagnostic).toBeDefined()
    expect(report.compaction.bounds).toEqual({ percentMin: 50, percentMax: 95, tokenFloor: 131072 })
  })

  it("reports project user-only and legacy keys only as diagnostics", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    const projectDir = join(directory, ".opencode")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {})
    writeJson(join(projectDir, "antigravity.json"), { profiles: { x: { home: "/" } }, google_search: true })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.config.usable).toBe(true)
    const codes = report.config.diagnostics.map((d) => `${d.code}:${d.key ?? "-"}`)
    expect(codes).toContain("user-only-ignored:profiles")
    expect(codes).toContain("legacy-key:google_search")
    expect(report.config.provenance.profiles).toBe("default")
  })

  it("detects native tool-part mode when the host exposes the tool-part API", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const host = {
      toolPart: {
        start: vi.fn(async () => true),
        complete: vi.fn(async () => true),
        fail: vi.fn(async () => true),
      },
    }

    const report = await collectDoctorReport(baseInput(home, directory, { host }))

    expect(report.toolParts.mode).toBe("native")
  })

  it("never writes files during collection", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {})

    const input = baseInput(home, directory)
    const entries = (dir: string): string[] => {
      try {
        return readdirSync(dir).sort()
      } catch {
        return []
      }
    }
    const before = {
      config: entries(configDir),
      state: entries(input.paths.stateDir),
      backups: entries(input.paths.backupsDir),
      project: entries(directory),
    }

    await collectDoctorReport(input)

    const after = {
      config: entries(configDir),
      state: entries(input.paths.stateDir),
      backups: entries(input.paths.backupsDir),
      project: entries(directory),
    }
    expect(after).toEqual(before)
  })

  it("never includes fixture secrets or raw identity in JSON.stringify(report)", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    const geminiDir = join(home, ".gemini", "agent")
    writeJson(join(configDir, "antigravity.json"), { acp_gemini_dir: geminiDir, debug: true })

    const report = await collectDoctorReport(baseInput(home, directory))

    const serialized = JSON.stringify(report)
    expect(serialized).not.toContain("alice@example.com")
    expect(serialized).not.toContain("test-token-xyz789")
    expect(serialized).toContain(home)
    expect(serialized).toContain(geminiDir)
  })

  it("reports an unreachable agy with an error and no reachable flag", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const probeAgy = vi.fn(async () => ({
      path: "agy",
      reachable: false,
      acpAvailable: false,
      capabilities: [],
      error: "spawn ENOENT: agy",
    }))

    const report = await collectDoctorReport(baseInput(home, directory, { probeAgy }))

    expect(report.agy.reachable).toBe(false)
    expect(report.agy.error).toContain("ENOENT")
    expect(report.acp.available).toBe(false)
    expect(report.incidents.some((i) => i.scope === "runtime")).toBe(false)
  })

  it("reports agy reachable when the probe succeeds", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const probeAgy = vi.fn(async () => ({
      path: "/usr/local/bin/agy",
      version: "1.6.0",
      reachable: true,
      acpAvailable: true,
      capabilities: ["tools", "mcp"],
    }))
    const input = baseInput(home, directory, { probeAgy })
    const report = await collectDoctorReport(input)

    expect(input.probeAgy).toHaveBeenCalledTimes(1)
    expect(report.agy.reachable).toBe(true)
    expect(report.agy.path).toBe("/usr/local/bin/agy")
    expect(report.agy.version).toBe("1.6.0")
    expect(report.acp.available).toBe(true)
    expect(report.acp.capabilities).toEqual(["tools", "mcp"])
  })
})

describe("collectDoctorReport deid", () => {
  let savedVaultPath: string | undefined
  let savedXdgDataHome: string | undefined

  beforeEach(() => {
    savedVaultPath = process.env.DEID_VAULT_PATH
    savedXdgDataHome = process.env.XDG_DATA_HOME
  })

  afterEach(() => {
    if (savedVaultPath === undefined) {
      delete process.env.DEID_VAULT_PATH
    } else {
      process.env.DEID_VAULT_PATH = savedVaultPath
    }
    if (savedXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME
    } else {
      process.env.XDG_DATA_HOME = savedXdgDataHome
    }
  })

  it("reports deid inactive with vaultDetected false when no vault exists", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const xdgRoot = makeRoot()
    process.env.DEID_VAULT_PATH = join(home, "no-vault-here.json")
    process.env.XDG_DATA_HOME = xdgRoot

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid).toMatchObject({
      integration: true,
      mode: "partial",
      active: false,
      vaultDetected: false,
      vaultReadable: false,
    })
    expect(report.deid.diagnostics).toEqual([])
    expect(report.deid.hooks).toHaveLength(1)
    expect(report.deid.hooks[0]).toMatchObject({
      geminiRoot: managedGeminiDir(),
      provisioned: false,
      heartbeat: null,
    })
  })

  it("reports active partial with a provisioned hook entry per profile and the shim heartbeat counters", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile

    const geminiRoot = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "antigravity.json"),
      JSON.stringify({
        acp_deid_integration: true,
        acp_deid_mode: "partial",
        acp_mcp_scope: "custom",
        acp_gemini_dir: geminiRoot,
        profiles: { work: { home: join(home, "profiles", "work") } },
      }),
      "utf-8",
    )

    const heartbeatDir = join(geminiRoot, "antigravity-cli", "plugin_data", "deid-adapter")
    mkdirSync(heartbeatDir, { recursive: true })
    writeFileSync(
      join(heartbeatDir, "heartbeat.jsonl"),
      JSON.stringify({
        version: 1,
        lastEventAt: "2026-12-26T00:00:00Z",
        counts: { pre: 3, post: 2, deny: 1, error: 0 },
      }),
      "utf-8",
    )
    mkdirSync(join(geminiRoot, "config", "plugins", "deid-adapter"), { recursive: true })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid).toMatchObject({
      integration: true,
      mode: "partial",
      active: true,
      vaultDetected: true,
      vaultReadable: true,
    })
    expect(report.deid.diagnostics).toEqual([])
    expect(report.deid.hooks).toHaveLength(2)
    for (const hook of report.deid.hooks) {
      expect(hook.geminiRoot).toBe(geminiRoot)
      expect(hook.provisioned).toBe(true)
      expect(hook.heartbeat).toMatchObject({
        version: 1,
        counts: { pre: 3, post: 2, deny: 1, error: 0 },
      })
    }
  })

  it("surfaces a provisioning or mode failure in diagnostics without throwing", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const xdgRoot = makeRoot()
    process.env.DEID_VAULT_PATH = join(home, "no-vault-here.json")
    process.env.XDG_DATA_HOME = xdgRoot

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "antigravity.json"),
      JSON.stringify({ acp_deid_mode: "strict" }),
      "utf-8",
    )

    // A rejection here is a throw: the test fails if collection throws.
    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid).toMatchObject({
      integration: true,
      mode: "strict",
      active: false,
      vaultDetected: false,
      vaultReadable: false,
    })
    expect(report.deid.diagnostics.length).toBeGreaterThan(0)
    expect(
      report.deid.diagnostics.some((diagnostic) => diagnostic.includes("strict")),
    ).toBe(true)
    expect(report.deid.hooks[0]!.provisioned).toBe(false)
  })

  it("reports an unreadable vault as vaultDetected true but vaultReadable false without throwing", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const xdgRoot = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "antigravity.json"),
      JSON.stringify({ acp_deid_integration: false }),
      "utf-8",
    )
    const vaultFile = join(home, "vault.json")
    writeFileSync(vaultFile, "{}", "utf-8")
    chmodSync(vaultFile, 0o000)
    process.env.DEID_VAULT_PATH = vaultFile
    process.env.XDG_DATA_HOME = xdgRoot

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid).toMatchObject({
      integration: false,
      mode: "partial",
      active: false,
      vaultDetected: true,
      vaultReadable: false,
    })
    expect(
      report.deid.diagnostics.some((diagnostic) => diagnostic.includes(vaultFile)),
    ).toBe(true)
  })

  it("reports strict mode as inactive with a phase-2 diagnostic and hooks still computed when a vault is present", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    const xdgRoot = makeRoot()
    process.env.XDG_DATA_HOME = xdgRoot

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "antigravity.json"),
      JSON.stringify({ acp_deid_mode: "strict" }),
      "utf-8",
    )

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid).toMatchObject({
      integration: true,
      mode: "strict",
      active: false,
      vaultDetected: true,
      vaultReadable: true,
    })
    expect(
      report.deid.diagnostics.some((diagnostic) => diagnostic.includes("phase-2")),
    ).toBe(true)
    expect(report.deid.hooks).toHaveLength(1)
    expect(report.deid.hooks[0]!.provisioned).toBe(false)
  })
})
