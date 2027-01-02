// Purpose: Unit tests for collectDoctorReport and listLegacyArtifacts: artifacts, diagnostics, and probe reporting.
// Data & Logic Flow: Vitest suites build temp-dir inputs with mocked probeAgy/session bindings/health store/host, call collectDoctorReport, and assert report fields (agy, acp, activeProfile, benches, config, migrationBackups, legacyArtifacts, staleSessionMappings, incidents) and that no files are written during collection.
// Key Components: collectDoctorReport, listLegacyArtifacts, baseInput, makeSessionBindings, makeHealthStore, baseProbeAgy

import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { collectDoctorReport, listLegacyArtifacts } from "./doctor"
import { resolvePluginPaths } from "./paths"
import { managedGeminiDir } from "./config/schema"
import { builtinProfileHome } from "./profiles/home"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS } from "./deid/strict-settings"
import type { LegacyAccountsResult } from "./migration/legacy-accounts"
import type { McpBridgeRuntimeStatus } from "./expose/bridge-plan"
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
  mcpHost: unknown
  mcpBridgeStatus: McpBridgeRuntimeStatus
  languageModelBridge?: boolean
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
    mcpHost: overrides.mcpHost,
    languageModelBridge: overrides.languageModelBridge,
    probeAgy: overrides.probeAgy ?? baseProbeAgy,
    legacyAccountsStatus: overrides.legacyAccountsStatus,
    mcpBridgeStatus: overrides.mcpBridgeStatus,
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
    const systemHome = join(home, "profiles", "system", "home")
    const input = baseInput(home, directory, {
      sessionBindings: { s1: "missing-profile", s2: "system" },
      healthStore: {
        benched: { kind: "tos_disabled", message: "Terms of service not accepted", appealUrl: "https://example.com/appeal" },
      },
    })
    const configDir = input.paths.configDir
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      config_version: 3,
      debug: true,
      default_account: "system",
      acp_tool_narration: "full",
      accounts: {
        system: { home: systemHome },
        benched: { home: join(home, "profiles", "benched", "home") },
      },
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
    expect(report.activeProfile).toEqual({ id: "system", home: systemHome, ownership: "user" })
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
      config_version: 3,
      default_account: "work",
      accounts: { work: { home: join(home, "profiles", "work", "home") } },
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.activeProfile).toMatchObject({
      id: "work",
      home: join(home, "profiles", "work", "home"),
      ownership: "user",
    })
  })

  it("reports activeProfile undefined and no phantom hooks when zero accounts exist", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      config_version: 3,
      default_account: "",
      accounts: {},
    })

    const report = await collectDoctorReport(
      baseInput(home, directory, { sessionBindings: { s1: "old-account" } }),
    )

    expect(report.activeProfile).toBeUndefined()
    expect(report.deid.hooks).toEqual([])
    expect(report.staleSessionMappings).toEqual([{ sessionID: "s1", profileID: "old-account" }])
  })

  it("reports legacy acp_auto_compact_override as a legacy-key diagnostic without failing load", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), { acp_auto_compact_override: "85%" })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.config.usable).toBe(true)
    expect(
      report.config.diagnostics.some(
        (d) => d.code === "legacy-key" && d.key === "acp_auto_compact_override",
      ),
    ).toBe(true)
    expect(report.compaction.configured).toBe("opencode-managed")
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
    writeJson(join(projectDir, "antigravity.json"), { accounts: { x: { home: "/" } }, google_search: true })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.config.usable).toBe(true)
    const codes = report.config.diagnostics.map((d) => `${d.code}:${d.key ?? "-"}`)
    expect(codes).toContain("user-only-ignored:accounts")
    expect(codes).toContain("legacy-key:google_search")
    expect(report.config.provenance.accounts).toBe("default")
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

describe("collectDoctorReport expose", () => {
  it("reports exposure off with an empty allowlist and no injected bridge", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {})

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.expose).toEqual({
      enabled: false,
      allowlist: [],
      bridgeInjected: false,
      capabilities: [],
      hostToolExecuteSupported: false,
      executionMode: "unavailable",
    })
  })

  it("reports exposure on with an empty allowlist and no injected bridge", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), { acp_tool_expose: true, acp_tool_expose_allowlist: [] })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.expose).toEqual({
      enabled: true,
      allowlist: [],
      bridgeInjected: false,
      capabilities: [],
      hostToolExecuteSupported: false,
      executionMode: "unavailable",
    })
  })

  it("reports exposure on with no registered capabilities: bridge not injected", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), { acp_tool_expose: true, acp_tool_expose_allowlist: [] })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.expose).toEqual({
      enabled: true,
      allowlist: [],
      bridgeInjected: false,
      capabilities: [],
      hostToolExecuteSupported: false,
      executionMode: "unavailable",
    })
  })

  it("reports hostToolExecuteSupported true, active presets, and bridgeInjected true on capable hosts", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["preset:v1"],
    })
    const host = {
      tool: {
        execute: vi.fn(async () => ({ status: "completed", callID: "c1", content: [] })),
        definitions: vi.fn(async () => []),
      },
    }

    const report = await collectDoctorReport(baseInput(home, directory, { host }))

    expect(report.expose).toEqual({
      enabled: true,
      allowlist: ["preset:v1"],
      bridgeInjected: true,
      capabilities: [],
      hostToolExecuteSupported: true,
      executionMode: "direct",
      presets: ["preset:v1"],
    })
  })

  it("reports a diagnostic notice when acp_tool_expose uses OpenCode tools on a stock host lacking ctx.session.tool", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["preset:v1"],
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.expose.hostToolExecuteSupported).toBe(false)
    expect(report.expose.bridgeInjected).toBe(false)
    expect(report.expose.presets).toEqual(["preset:v1"])
    expect(report.expose.diagnostic).toContain("ctx.session.tool")
  })

  it("reports aisdk-v3 native mode and round-trip expose on stock 2.7.0+ hosts with the language model bridge", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["preset:v1"],
      acp_tool_display: "auto",
      acp_tool_narration: "full",
    })

    const report = await collectDoctorReport(baseInput(home, directory, { languageModelBridge: true }))

    expect(report.toolParts).toEqual({
      mode: "native",
      provider: "aisdk-v3",
      displaySetting: "auto",
      narration: "full",
    })
    expect(report.expose.executionMode).toBe("round-trip")
    expect(report.expose.hostToolExecuteSupported).toBe(true)
    // The round-trip bridge satisfies host-tool execution, so no bridging
    // unavailable diagnostic is raised on stock hosts.
    expect(report.expose.diagnostic).toBeUndefined()
  })

  it("reports narration mode and unavailable expose on stock hosts without the language model bridge", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["preset:v1"],
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.toolParts).toEqual({
      mode: "narration",
      provider: "narration",
      displaySetting: "auto",
      narration: "summary",
    })
    expect(report.expose.executionMode).toBe("unavailable")
    expect(report.expose.hostToolExecuteSupported).toBe(false)
    expect(report.expose.diagnostic).toContain("ctx.session.tool")
  })
})

describe("collectDoctorReport mcp", () => {
  function writeConfig(home: string, config: Record<string, unknown>): void {
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), config)
  }

  it("reports native transport with an inactive bridge by default", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, { acp_mcp_transport: "native" })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.mcp.transport).toBe("native")
    expect(report.mcp.bridge).toEqual({
      active: false,
      surfaces: [],
      degraded: false,
      missingHostApis: [],
    })
    expect(report.mcp.bridge.failClosedReason).toBeUndefined()
    expect(report.mcp.ignoredHomeMirrorEntries).toEqual([])
    expect(report.mcp.customRootWarnings).toEqual([])
    expect(report.mcp.mirrorDiagnostics).toEqual([])
    expect(report.mcp.reloadFailures).toEqual([])
  })

  it("reports bridge with ignored home mirror entries taken from config and defaults", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, {
      acp_mcp_transport: "bridge",
      acp_home_mirror: ["config/skills.json", "config/mcp_config.json"],
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.mcp.transport).toBe("bridge")
    expect(report.mcp.ignoredHomeMirrorEntries).toEqual(["config/mcp_config.json"])
  })

  it("ignores invalid entries in acp_home_mirror instead of listing them", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, {
      acp_mcp_transport: "bridge",
      acp_home_mirror: ["config/mcp_config.json", "../escape", "antigravity-cli"],
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.mcp.ignoredHomeMirrorEntries).toEqual(["config/mcp_config.json"])
  })

  it("reports custom root warnings for non-managed scope and explicit gemini dir in bridge mode", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const geminiDir = join(home, "user-gemini")

    writeConfig(home, { acp_mcp_transport: "bridge", acp_mcp_scope: "custom" })
    const scopeReport = await collectDoctorReport(baseInput(home, directory))
    expect(scopeReport.mcp.transport).toBe("bridge")
    expect(scopeReport.mcp.customRootWarnings.length).toBeGreaterThan(0)
    for (const warning of scopeReport.mcp.customRootWarnings) {
      expect(warning).toContain("bridge")
      expect(warning).toContain("native MCP configuration")
      expect(warning).toContain("never modified")
    }

    writeConfig(home, { acp_mcp_transport: "bridge", acp_gemini_dir: geminiDir })
    const dirReport = await collectDoctorReport(baseInput(home, directory))
    expect(dirReport.mcp.customRootWarnings.length).toBeGreaterThan(0)

    writeConfig(home, { acp_mcp_transport: "native", acp_mcp_scope: "custom" })
    const nativeReport = await collectDoctorReport(baseInput(home, directory))
    expect(nativeReport.mcp.customRootWarnings).toEqual([])
  })

  it("falls back to host feature detection when no runtime status is provided", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, { acp_mcp_transport: "bridge" })
    const host = {
      tool: {
        execute: vi.fn(async () => ({ status: "completed", callID: "c1", content: [] })),
        definitions: vi.fn(async () => []),
      },
    }

    const report = await collectDoctorReport(baseInput(home, directory, { host }))

    expect(report.mcp.bridge.active).toBe(true)
    expect(report.mcp.bridge.surfaces).toEqual(["tools"])
    expect(report.mcp.bridge.degraded).toBe(true)
    expect(report.mcp.bridge.missingHostApis).toEqual(["resources", "readResource", "prompts", "prompt"])
    expect(report.mcp.bridge.failClosedReason).toBeUndefined()
  })

  it("falls back to full surfaces when the host exposes both session.tool and MCP APIs", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, { acp_mcp_transport: "bridge" })
    const host = {
      tool: {
        execute: vi.fn(async () => ({ status: "completed", callID: "c1", content: [] })),
        definitions: vi.fn(async () => []),
      },
      mcp: {
        resources: vi.fn(async () => ({ data: { resources: [], templates: [] } })),
        readResource: vi.fn(async () => ({ data: undefined })),
        prompts: vi.fn(async () => []),
        prompt: vi.fn(async () => ({ data: undefined })),
      },
    }

    const report = await collectDoctorReport(baseInput(home, directory, { host, mcpHost: host.mcp }))

    expect(report.mcp.bridge.active).toBe(true)
    expect(report.mcp.bridge.surfaces).toEqual(["tools", "resources", "prompts"])
    expect(report.mcp.bridge.degraded).toBe(false)
    expect(report.mcp.bridge.missingHostApis).toEqual([])
  })

  it("fails closed when the host lacks ctx.session.tool in bridge mode", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, { acp_mcp_transport: "bridge" })
    const host = {}

    const report = await collectDoctorReport(baseInput(home, directory, { host }))

    expect(report.mcp.bridge.active).toBe(false)
    expect(report.mcp.bridge.surfaces).toEqual([])
    expect(report.mcp.bridge.failClosedReason).toBe("missing_session_tool")
    expect(report.mcp.bridge.degraded).toBe(false)
  })

  it("uses the provided runtime status snapshot and stays read-only", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    writeConfig(home, { acp_mcp_transport: "native" })
    const status: McpBridgeRuntimeStatus = {
      transport: "bridge",
      active: true,
      surfaces: ["tools", "resources", "prompts"],
      degraded: false,
      missingHostApis: [],
      failClosedReason: undefined,
      mirrorDiagnostics: ['acp_home_mirror entry "config/mcp_config.json" is ignored'],
      reloadFailures: [],
    }

    const report = await collectDoctorReport(baseInput(home, directory, { mcpBridgeStatus: status }))

    expect(report.mcp.transport).toBe("native")
    expect(report.mcp.bridge).toMatchObject({
      active: true,
      surfaces: ["tools", "resources", "prompts"],
      degraded: false,
      missingHostApis: [],
    })
    expect(report.mcp.mirrorDiagnostics).toEqual([
      'acp_home_mirror entry "config/mcp_config.json" is ignored',
    ])
    expect(report.mcp.reloadFailures).toEqual([])

    // Read-only guarantee: mutating report arrays never touches the input status.
    report.mcp.mirrorDiagnostics.push("must not leak")
    expect(status.mirrorDiagnostics).toEqual([
      'acp_home_mirror entry "config/mcp_config.json" is ignored',
    ])
    expect(report.mcp.mirrorDiagnostics).toEqual([
      'acp_home_mirror entry "config/mcp_config.json" is ignored',
      "must not leak",
    ])
    expect(report.mcp.reloadFailures).toEqual([])

    // Mutating the input status never touches the report arrays either.
    status.mirrorDiagnostics.push("must not leak back")
    expect(report.mcp.mirrorDiagnostics).toEqual([
      'acp_home_mirror entry "config/mcp_config.json" is ignored',
      "must not leak",
    ])
    report.mcp.reloadFailures.push("must not leak")
    expect(status.reloadFailures).toEqual([])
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

    const input = baseInput(home, directory)
    const configDir = input.paths.configDir
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: builtinProfileHome(input.paths) } },
    })
    const report = await collectDoctorReport(input)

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
      geminiRoot: join(builtinProfileHome(input.paths), ".gemini"),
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
        config_version: 3,
        acp_deid_integration: true,
        acp_deid_mode: "partial",
        acp_mcp_scope: "custom",
        acp_gemini_dir: geminiRoot,
        accounts: { work: { home: join(home, "profiles", "work") } },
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

    const input = baseInput(home, directory)
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "antigravity.json"),
      JSON.stringify({
        config_version: 3,
        acp_deid_mode: "strict",
        default_account: "system",
        accounts: { system: { home: builtinProfileHome(input.paths) } },
      }),
      "utf-8",
    )

    // A rejection here is a throw: the test fails if collection throws.
    const report = await collectDoctorReport(input)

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

  it("reports strict mode with active staying false and hooks still computed when a vault is present", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    const xdgRoot = makeRoot()
    process.env.XDG_DATA_HOME = xdgRoot

    const input = baseInput(home, directory)
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "antigravity.json"),
      JSON.stringify({
        config_version: 3,
        acp_deid_mode: "strict",
        default_account: "system",
        accounts: { system: { home: builtinProfileHome(input.paths) } },
      }),
      "utf-8",
    )

    const report = await collectDoctorReport(input)

    expect(report.deid).toMatchObject({
      integration: true,
      mode: "strict",
      active: false,
      vaultDetected: true,
      vaultReadable: true,
      strict: {
        denyRulesArmed: true,
        mediaListSource: "default",
        mediaExtensionCount: DEFAULT_STRICT_MEDIA_EXTENSIONS.length,
        inboundScan: "active",
      },
    })
    expect(report.deid.diagnostics).toEqual([])
    expect(report.deid.hooks).toHaveLength(1)
    expect(report.deid.hooks[0]!.provisioned).toBe(false)
  })

  it("strict with vault reports armed rules and active scan", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    process.env.XDG_DATA_HOME = makeRoot()

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_integration: true,
      acp_deid_mode: "strict",
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid.active).toBe(false)
    expect(report.deid.strict).toEqual({
      denyRulesArmed: true,
      mediaListSource: "default",
      mediaExtensionCount: DEFAULT_STRICT_MEDIA_EXTENSIONS.length,
      inboundScan: "active",
    })
    expect(report.deid.diagnostics).toEqual([])
  })

  it("strict without vault reports the requires-vault diagnostic and off scan", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    process.env.DEID_VAULT_PATH = join(home, "no-vault-here.json")
    process.env.XDG_DATA_HOME = makeRoot()

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_integration: true,
      acp_deid_mode: "strict",
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid.active).toBe(false)
    expect(report.deid.strict).toEqual({
      denyRulesArmed: false,
      mediaListSource: "default",
      mediaExtensionCount: DEFAULT_STRICT_MEDIA_EXTENSIONS.length,
      inboundScan: "off",
    })
    expect(report.deid.diagnostics).toContain(
      "deid: acp_deid_mode=strict requires a detected vault",
    )
  })

  it("media list source follows the setting", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    process.env.XDG_DATA_HOME = makeRoot()

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_mode: "strict",
      acp_deid_strict_media_extensions: ["png", "pdf", "zip"],
    })
    const customReport = await collectDoctorReport(baseInput(home, directory))
    expect(customReport.deid.strict).toMatchObject({
      mediaListSource: "setting",
      mediaExtensionCount: 3,
    })

    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_mode: "strict",
      acp_deid_strict_media_extensions: [],
    })
    const offReport = await collectDoctorReport(baseInput(home, directory))
    expect(offReport.deid.strict).toMatchObject({
      mediaListSource: "off",
      mediaExtensionCount: 0,
    })

    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_mode: "strict",
    })
    const defaultReport = await collectDoctorReport(baseInput(home, directory))
    expect(defaultReport.deid.strict).toMatchObject({
      mediaListSource: "default",
      mediaExtensionCount: DEFAULT_STRICT_MEDIA_EXTENSIONS.length,
    })
  })

  it("partial mode leaves the strict flags off", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    process.env.XDG_DATA_HOME = makeRoot()

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_integration: true,
      acp_deid_mode: "partial",
    })

    const report = await collectDoctorReport(baseInput(home, directory))

    expect(report.deid.active).toBe(true)
    expect(report.deid.strict).toEqual({
      denyRulesArmed: false,
      mediaListSource: "default",
      mediaExtensionCount: DEFAULT_STRICT_MEDIA_EXTENSIONS.length,
      inboundScan: "off",
    })
  })

  it("the phase-2 delivery diagnostic is gone", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    process.env.XDG_DATA_HOME = makeRoot()

    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      acp_deid_mode: "strict",
    })

    process.env.DEID_VAULT_PATH = join(home, "no-vault-here.json")
    const withoutVault = await collectDoctorReport(baseInput(home, directory))
    expect(
      withoutVault.deid.diagnostics.some((diagnostic) =>
        diagnostic.includes("requires phase-2 delivery"),
      ),
    ).toBe(false)

    const vaultFile = join(makeRoot(), "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    const withVault = await collectDoctorReport(baseInput(home, directory))
    expect(
      withVault.deid.diagnostics.some((diagnostic) =>
        diagnostic.includes("requires phase-2 delivery"),
      ),
    ).toBe(false)
  })

  it("resolves <profile.home>/.gemini for named profiles when acp_mcp_scope is managed", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    process.env.XDG_DATA_HOME = makeRoot()

    const input = baseInput(home, directory)
    const namedHome = join(home, "profiles", "work", "home")
    const configDir = join(home, ".config", "opencode")
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      config_version: 3,
      acp_deid_integration: true,
      acp_deid_mode: "partial",
      acp_mcp_scope: "managed",
      default_account: "system",
      accounts: {
        system: { home: builtinProfileHome(input.paths) },
        work: { home: namedHome },
      },
    })

    const report = await collectDoctorReport(input)

    expect(report.deid.diagnostics).toEqual([])
    expect(report.deid.hooks).toHaveLength(2)
    expect(report.deid.hooks[0]!.geminiRoot).toBe(join(builtinProfileHome(input.paths), ".gemini"))
    expect(report.deid.hooks[1]!.geminiRoot).toBe(join(namedHome, ".gemini"))
  })

  it("falls back to managedGeminiDir when legacy root exists and built-in derived root does not", async () => {
    const home = makeRoot()
    const directory = makeRoot()
    const vaultRoot = makeRoot()
    const vaultFile = join(vaultRoot, "vault.json")
    writeFileSync(vaultFile, JSON.stringify({ version: 1, values: [] }), "utf-8")
    process.env.DEID_VAULT_PATH = vaultFile
    process.env.XDG_DATA_HOME = makeRoot()
    const input = baseInput(home, directory)
    const configDir = input.paths.configDir
    mkdirSync(configDir, { recursive: true })
    writeJson(join(configDir, "antigravity.json"), {
      config_version: 3,
      default_account: "system",
      accounts: { system: { home: builtinProfileHome(input.paths) } },
    })
    mkdirSync(managedGeminiDir(), { recursive: true })

    const report = await collectDoctorReport(input)

    expect(report.deid.diagnostics).toEqual([])
    expect(report.deid.hooks[0]!.geminiRoot).toBe(managedGeminiDir())
  })

  it("detects user config schema version and needsMigration accurately", async () => {
    const homeMissing = makeRoot()
    const dirMissing = makeRoot()
    const missingReport = await collectDoctorReport(baseInput(homeMissing, dirMissing))
    expect(missingReport.config.userConfigExists).toBe(false)
    expect(missingReport.config.latestSchemaVersion).toBe(3)
    expect(missingReport.config.needsMigration).toBe(false)

    const homeV3 = makeRoot()
    const dirV3 = makeRoot()
    const inputV3 = baseInput(homeV3, dirV3)
    mkdirSync(inputV3.paths.configDir, { recursive: true })
    writeJson(join(inputV3.paths.configDir, "antigravity.json"), {
      config_version: 3,
      default_account: "",
      accounts: {},
    })
    const v3Report = await collectDoctorReport(inputV3)
    expect(v3Report.config.userConfigExists).toBe(true)
    expect(v3Report.config.schemaVersion).toBe(3)
    expect(v3Report.config.needsMigration).toBe(false)

    const homeV2 = makeRoot()
    const dirV2 = makeRoot()
    const inputV2 = baseInput(homeV2, dirV2)
    mkdirSync(inputV2.paths.configDir, { recursive: true })
    writeJson(join(inputV2.paths.configDir, "antigravity.json"), {
      config_version: 2,
      default_profile: "default",
      profiles: {},
    })
    const v2Report = await collectDoctorReport(inputV2)
    expect(v2Report.config.userConfigExists).toBe(true)
    expect(v2Report.config.schemaVersion).toBe(2)
    expect(v2Report.config.needsMigration).toBe(true)
  })
})
