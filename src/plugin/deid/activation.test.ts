// Purpose: Pin deid activation gating: integration flag, vault detection,
// strict-mode phase-2 diagnostic, fail-closed provisioning, and the partial
// capability set.
// Data & Logic Flow: vitest suites mock engine-host and provision so vault
// presence, shim/gemini resolution, and bundle provisioning are controlled
// without touching the real gemini root or filesystem; assert createDeidActivation
// returns null / throws / returns an activation with the partial capability set.
// Key Components: createDeidActivation, DeidActivation, DeidActivationError

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createDeidActivation, type DeidActivation } from "./activation"
import * as engineHost from "./engine-host"
import * as provision from "./provision"
import { DeidActivationError } from "./engine-host"

vi.mock("./engine-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./engine-host")>()
  return {
    ...actual,
    detectVault: vi.fn(actual.detectVault),
    createHostEngine: vi.fn(actual.createHostEngine),
  }
})
vi.mock("./provision", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provision")>()
  return {
    ...actual,
    resolveShimJsPath: vi.fn(actual.resolveShimJsPath),
    resolveGeminiRoot: vi.fn(actual.resolveGeminiRoot),
    provisionHooksBundle: vi.fn(actual.provisionHooksBundle),
  }
})

const baseOpts = {
  integrationEnabled: true,
  mode: "partial" as const,
  profileHome: "/state/profiles/alpha/home",
  explicitGeminiDir: "",
  mcpScope: "managed" as const,
  hostStateFile: "/state/profiles/alpha/home/deid/host-secret-state.jsonl",
}

function mockEngineHost(): void {
  const fakeEngine: { pseudonymize: (s: string) => string; restore: (s: string) => string; restoreShape: (s: string) => string; hasUnknownTokens: (s: string) => boolean } = {
    pseudonymize: (s: string) => s,
    restore: (s: string) => s,
    restoreShape: (s: string) => s,
    hasUnknownTokens: () => false,
  }
  vi.mocked(engineHost.detectVault).mockReset()
  vi.mocked(engineHost.createHostEngine).mockReset()
  vi.mocked(engineHost.createHostEngine).mockReturnValue({
    engine: vi.fn(() => fakeEngine),
    vaultPath: "/vault.json",
    mergeShimStates: vi.fn(),
  })
}

function mockProvision(): void {
  vi.mocked(provision.resolveShimJsPath).mockReset().mockReturnValue("/dist/shim.js")
  vi.mocked(provision.resolveGeminiRoot).mockReset().mockReturnValue("/gemini")
  vi.mocked(provision.provisionHooksBundle).mockReset().mockReturnValue({
    pluginDir: "/gemini/config/plugins/deid-adapter",
    heartbeatPath: "/data/heartbeat.jsonl",
  })
}

beforeEach(() => {
  mockEngineHost()
  mockProvision()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("createDeidActivation", () => {
  it("returns null when integration is disabled or no vault is detected (no bundle written)", () => {
    const provisionSpy = vi.mocked(provision.provisionHooksBundle)
    const detectSpy = vi.mocked(engineHost.detectVault)

    expect(createDeidActivation({ ...baseOpts, integrationEnabled: false })).toBe(null)
    expect(detectSpy).not.toHaveBeenCalled()
    expect(provisionSpy).not.toHaveBeenCalled()

    detectSpy.mockReturnValue(null)
    expect(createDeidActivation(baseOpts)).toBe(null)
    expect(detectSpy).toHaveBeenCalledTimes(1)
    expect(provisionSpy).not.toHaveBeenCalled()
    expect(vi.mocked(engineHost.createHostEngine)).not.toHaveBeenCalled()
  })

  it("throws the phase-2 diagnostic when mode is strict", () => {
    const detectSpy = vi.mocked(engineHost.detectVault)
    const provisionSpy = vi.mocked(provision.provisionHooksBundle)

    expect(() => createDeidActivation({ ...baseOpts, mode: "strict" })).toThrow(DeidActivationError)
    // Strict fails before any provisioning: vault detection is not reached.
    expect(detectSpy).not.toHaveBeenCalled()
    expect(provisionSpy).not.toHaveBeenCalled()
    expect(vi.mocked(engineHost.createHostEngine)).not.toHaveBeenCalled()
  })

  it("throws DeidActivationError when shim resolution or provisioning fails, and writes no partial bundle state that later reads as active", () => {
    const detectSpy = vi.mocked(engineHost.detectVault)
    const provisionSpy = vi.mocked(provision.provisionHooksBundle)
    detectSpy.mockReturnValue("/vault.json")

    vi.mocked(provision.resolveShimJsPath).mockImplementation(() => {
      throw new DeidActivationError("deid activation failed: shim not found")
    })
    expect(() => createDeidActivation(baseOpts)).toThrow(DeidActivationError)
    expect(provisionSpy).not.toHaveBeenCalled()

    vi.mocked(provision.resolveShimJsPath).mockReturnValue("/dist/shim.js")
    vi.mocked(provision.provisionHooksBundle).mockImplementation(() => {
      throw new DeidActivationError("deid activation failed: provisioning failed")
    })
    expect(() => createDeidActivation(baseOpts)).toThrow(DeidActivationError)
    expect(provisionSpy).toHaveBeenCalledTimes(1)

    // After the failure clears, a fresh activation provisions normally: no
    // partial bundle state left behind that reads as active.
    mockProvision()
    const activation = createDeidActivation(baseOpts)
    expect(activation).not.toBe(null)
    expect(provisionSpy).toHaveBeenCalledTimes(1)
  })

  it("returns an activation whose capabilities are outboundMask+inboundDisplay+toolArgRestore+toolResultMask true (partial set)", () => {
    const root = mkdtempSync(join(tmpdir(), "deid-act-cap-"))
    const shimJsPath = join(root, "stub-shim.js")
    writeFileSync(shimJsPath, "")
    // Hermetic vault: detectVault reads DEID_VAULT_PATH; a clean runner has no
    // ambient vault, so the fixture pins one (valid schema per vault.ts).
    const vaultPath = join(root, "vault.json")
    writeFileSync(
      vaultPath,
      JSON.stringify({ version: 1, values: [{ type: "name", value: "CANARY-VALUE" }] }),
    )
    const savedVaultEnv = process.env.DEID_VAULT_PATH
    process.env.DEID_VAULT_PATH = vaultPath
    try {
      const activation = createDeidActivation({ ...baseOpts, shimJsPath })
      expect(activation).not.toBe(null)
      const a = activation as DeidActivation
      expect(typeof a.transformOutbound).toBe("function")
      expect(typeof a.transformInbound).toBe("function")
      expect(typeof a.capabilities).toBe("function")
      expect(a.capabilities()).toEqual({
        outboundMask: true,
        inboundDisplay: true,
        toolArgRestore: true,
        toolResultMask: true,
      })
      expect(vi.mocked(provision.provisionHooksBundle)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(engineHost.createHostEngine)).toHaveBeenCalledTimes(1)
    } finally {
      if (savedVaultEnv === undefined) delete process.env.DEID_VAULT_PATH
      else process.env.DEID_VAULT_PATH = savedVaultEnv
      rmSync(root, { recursive: true, force: true })
    }
  })
})
