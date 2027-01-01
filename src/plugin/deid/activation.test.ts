// Purpose: Pin deid activation gating: integration flag, vault detection,
// strict-mode fail-closed provisioning and scanner-composed inbound transform,
// partial-mode unchanged behavior, and capability reporting.
// Data & Logic Flow: vitest suites mock engine-host and provision so vault
// presence, shim/gemini resolution, and bundle provisioning are controlled
// without touching the real gemini root or filesystem, and also run real
// in-memory engines to verify strict inbound scanning vs partial restore-only.
// Key Components: createDeidActivation, DeidActivation, DeidActivationError

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createDeidActivation, type DeidActivation } from "./activation"
import * as engineHost from "./engine-host"
import * as provision from "./provision"
import { DeidActivationError } from "./engine-host"
import { DEID_REDACTION_MARKER } from "./scan"
import { compileSecretPrefixes } from "./secrets"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS } from "./strict-settings"
import { buildEngine, type DeidEngine } from "./transform"
import { buildMaps, type Vault } from "./vault"
import type { AcpUpdate } from "../acp/types"

const tok = (label: string, n: number): string => "<" + "<" + `${label}_${n}` + ">" + ">"
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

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

function makeMessageChunk(text: string, sessionId = "s1"): AcpUpdate {
  return {
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  }
}

function mockEngineHost(): void {
  const fakeEngine: {
    pseudonymize: (s: string) => string
    restore: (s: string) => string
    restoreShape: (s: string) => string
    hasUnknownTokens: (s: string) => boolean
    findValueSpans: (s: string) => Array<{ index: number; length: number }>
  } = {
    pseudonymize: (s: string) => s,
    restore: (s: string) => s,
    restoreShape: (s: string) => s,
    hasUnknownTokens: () => false,
    findValueSpans: () => [],
  }
  vi.mocked(engineHost.detectVault).mockReset()
  vi.mocked(engineHost.createHostEngine).mockReset()
  vi.mocked(engineHost.createHostEngine).mockReturnValue({
    engine: vi.fn(() => fakeEngine),
    vaultPath: "/vault.json",
    customPrefixes: () => [],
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

function makeRealVaultEngine(secretPrefixes: string[] = []): {
  engine: DeidEngine
  customPrefixes: ReturnType<typeof compileSecretPrefixes>
  restoredValue: string
} {
  const restoredValue = "Alice Smith"
  const vault: Vault = {
    version: 1,
    values: [
      { type: "name", value: restoredValue, token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
    ],
    ...(secretPrefixes.length > 0 ? { secret_prefixes: secretPrefixes } : {}),
  }
  const customPrefixes = compileSecretPrefixes(secretPrefixes)
  const engine = buildEngine(buildMaps(vault), [], [], customPrefixes)
  return { engine, customPrefixes, restoredValue }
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

  it("strict activates without throwing when provisioning succeeds", () => {
    const detectSpy = vi.mocked(engineHost.detectVault)
    const provisionSpy = vi.mocked(provision.provisionHooksBundle)
    detectSpy.mockReturnValue("/vault.json")

    const activation = createDeidActivation({
      ...baseOpts,
      mode: "strict",
      strict: {
        mediaExtensions: ["png", "pdf"],
        denyTools: ["custom_tool"],
      },
    })
    expect(activation).not.toBe(null)
    expect(detectSpy).toHaveBeenCalledTimes(1)
    expect(provisionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaExtensions: ["png", "pdf"],
        denyTools: ["custom_tool"],
      }),
    )
    expect(vi.mocked(engineHost.createHostEngine)).toHaveBeenCalledTimes(1)
    expect(activation?.maskText("plain text")).toBe("plain text")
  })

  it("maskText merges shim states before acquiring the engine", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const callOrder: string[] = []
    const mergeShimStates = vi.fn(() => {
      callOrder.push("merge")
    })
    const fakeEngine = {
      pseudonymize: (s: string) => `masked:${s}`,
      restore: (s: string) => s,
      restoreShape: (s: string) => s,
      hasUnknownTokens: () => false,
      findValueSpans: () => [],
    }
    const engine = vi.fn(() => {
      callOrder.push("engine")
      return fakeEngine
    })
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine,
      vaultPath: "/vault.json",
      customPrefixes: () => [],
      mergeShimStates,
    })

    const activation = createDeidActivation(baseOpts)
    expect(activation).not.toBe(null)
    expect(activation!.maskText("sample")).toBe("masked:sample")
    expect(mergeShimStates).toHaveBeenCalledTimes(1)
    expect(engine).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(["merge", "engine"])
  })

  it("strict activation failure throws DeidActivationError", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    vi.mocked(provision.provisionHooksBundle).mockImplementation(() => {
      throw new DeidActivationError("deid activation failed: provisioning failed")
    })
    expect(() => createDeidActivation({ ...baseOpts, mode: "strict" })).toThrow(DeidActivationError)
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

  it("strict capabilities report the armed set with mode strict", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const activation = createDeidActivation({ ...baseOpts, mode: "strict" })
    expect(activation).not.toBe(null)
    expect(activation!.capabilities()).toEqual({
      outboundMask: true,
      inboundDisplay: true,
      toolArgRestore: true,
      toolResultMask: true,
      mode: "strict",
      denyRulesArmed: true,
      inboundScanActive: true,
    })
    expect(vi.mocked(provision.provisionHooksBundle)).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaExtensions: DEFAULT_STRICT_MEDIA_EXTENSIONS,
        denyTools: [],
      }),
    )
  })

  it("partial capabilities are unchanged except mode partial and false strict flags", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const activation = createDeidActivation(baseOpts)
    expect(activation).not.toBe(null)
    expect(activation!.capabilities()).toEqual({
      outboundMask: true,
      inboundDisplay: true,
      toolArgRestore: true,
      toolResultMask: true,
      mode: "partial",
      denyRulesArmed: false,
      inboundScanActive: false,
    })
  })

  it("strict transformInbound masks a pattern leak in an agent_message_chunk", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const { engine, customPrefixes } = makeRealVaultEngine(["FAKECANARY-"])
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine: () => engine,
      vaultPath: "/vault.json",
      customPrefixes: () => customPrefixes,
      mergeShimStates: vi.fn(),
    })

    const activation = createDeidActivation({ ...baseOpts, mode: "strict" })
    expect(activation).not.toBe(null)
    const awsKey = "AKIA" + "B".repeat(16)
    const out = activation!.transformInbound(makeMessageChunk(`leaked ${awsKey} and Alice Smith`))
    expect(out.update.content).toEqual({
      type: "text",
      text: `leaked ${DEID_REDACTION_MARKER} and ${DEID_REDACTION_MARKER}`,
    })
  })

  it("strict transformInbound keeps a restored value readable", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const { engine, customPrefixes, restoredValue } = makeRealVaultEngine()
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine: () => engine,
      vaultPath: "/vault.json",
      customPrefixes: () => customPrefixes,
      mergeShimStates: vi.fn(),
    })

    const activation = createDeidActivation({ ...baseOpts, mode: "strict" })
    expect(activation).not.toBe(null)
    const out = activation!.transformInbound(makeMessageChunk(`hello ${ph("a1b2c3d4")}!`))
    expect(out.update.content).toEqual({
      type: "text",
      text: `hello ${restoredValue}!`,
    })
  })

  it("partial transformInbound never masks raw values", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const { engine, customPrefixes } = makeRealVaultEngine(["FAKECANARY-"])
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine: () => engine,
      vaultPath: "/vault.json",
      customPrefixes: () => customPrefixes,
      mergeShimStates: vi.fn(),
    })

    const activation = createDeidActivation(baseOpts)
    expect(activation).not.toBe(null)
    const awsKey = "AKIA" + "B".repeat(16)
    const text = `raw Alice Smith and ${awsKey}`
    const out = activation!.transformInbound(makeMessageChunk(text))
    expect(out.update.content).toEqual({ type: "text", text })
  })

  it("a scanner failure degrades to restore-only once per session", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const { engine: base, customPrefixes, restoredValue } = makeRealVaultEngine()
    const failingEngine: DeidEngine = {
      pseudonymize: (s) => base.pseudonymize(s),
      restore: (s, c) => base.restore(s, c),
      restoreShape: (s, c) => base.restoreShape(s, c),
      hasUnknownTokens: (s) => base.hasUnknownTokens(s),
      findValueSpans: () => {
        throw new Error("scan boom")
      },
    }
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine: () => failingEngine,
      vaultPath: "/vault.json",
      customPrefixes: () => customPrefixes,
      mergeShimStates: vi.fn(),
    })
    const onDiagnostic = vi.fn()
    const activation = createDeidActivation({ ...baseOpts, mode: "strict", onDiagnostic })
    expect(activation).not.toBe(null)
    const input = makeMessageChunk(`hi ${ph("a1b2c3d4")} raw Alice Smith`)
    const first = activation!.transformInbound(input)
    const second = activation!.transformInbound(input)
    expect(first.update.content).toEqual({
      type: "text",
      text: `hi ${restoredValue} raw Alice Smith`,
    })
    expect(second.update.content).toEqual({
      type: "text",
      text: `hi ${restoredValue} raw Alice Smith`,
    })
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith("warn", expect.stringContaining("scanner"))
  })

  it("strict transformInbound reports once and returns the original update when host.engine fails", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine: () => {
        throw new Error("vault unavailable")
      },
      vaultPath: "/vault.json",
      customPrefixes: () => [],
      mergeShimStates: vi.fn(),
    })
    const onDiagnostic = vi.fn()
    const activation = createDeidActivation({ ...baseOpts, mode: "strict", onDiagnostic })
    expect(activation).not.toBe(null)
    const update = makeMessageChunk("raw Alice Smith")
    expect(activation!.transformInbound(update)).toEqual(update)
    expect(activation!.transformInbound(update)).toEqual(update)
    expect(onDiagnostic).toHaveBeenCalledTimes(1)
    expect(onDiagnostic).toHaveBeenCalledWith("warn", expect.stringContaining("scanner"))
  })

  it("passes the provisioned shim-state path to the host engine", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const activation = createDeidActivation({ ...baseOpts, mode: "strict" })
    expect(activation).not.toBe(null)
    expect(vi.mocked(engineHost.createHostEngine)).toHaveBeenCalledWith(
      expect.objectContaining({
        shimStateFiles: ["/gemini/antigravity-cli/plugin_data/deid-adapter/shim-state.jsonl"],
      }),
    )
  })

  it("strict mode watches heartbeat on postTurn after tool_call updates and partial postTurn is a no-op", () => {
    const dir = mkdtempSync(join(tmpdir(), "deid-act-watch-"))
    const heartbeatPath = join(dir, "heartbeat.jsonl")
    writeFileSync(
      heartbeatPath,
      JSON.stringify({ version: 1, lastEventAt: new Date().toISOString(), counts: { pre: 0, post: 0, deny: 0, error: 0 } }),
    )
    try {
      vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
      vi.mocked(provision.provisionHooksBundle).mockReturnValue({
        pluginDir: "/gemini/config/plugins/deid-adapter",
        heartbeatPath,
      })

      const onDiagnostic = vi.fn()
      const strictAct = createDeidActivation({ ...baseOpts, mode: "strict", onDiagnostic })
      expect(strictAct).not.toBe(null)
      strictAct!.transformInbound({
        sessionId: "s1",
        update: { sessionUpdate: "tool_call", title: "run" },
      })
      strictAct!.postTurn("s1", () => {})
      expect(onDiagnostic).toHaveBeenCalledTimes(1)
      expect(onDiagnostic).toHaveBeenCalledWith(
        "warn",
        "deid strict: agy shim hooks did not run for tool calls this turn (silent hook)",
      )

      const partialDiag = vi.fn()
      const partialAct = createDeidActivation({ ...baseOpts, mode: "partial", onDiagnostic: partialDiag })
      expect(partialAct).not.toBe(null)
      partialAct!.transformInbound({
        sessionId: "s1",
        update: { sessionUpdate: "tool_call", title: "run" },
      })
      partialAct!.postTurn("s1", () => {})
      expect(partialDiag).not.toHaveBeenCalled()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("strict postTurn scopes chunk buffers to the completed session and flushes buffered tails", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const { engine, customPrefixes, restoredValue } = makeRealVaultEngine()
    vi.mocked(engineHost.createHostEngine).mockReturnValue({
      engine: () => engine,
      vaultPath: "/vault.json",
      customPrefixes: () => customPrefixes,
      mergeShimStates: vi.fn(),
    })
    const activation = createDeidActivation({ ...baseOpts, mode: "strict" })
    expect(activation).not.toBe(null)

    // Session A starts with a split placeholder; session B also has a held tail.
    const aFirst = activation!.transformInbound(makeMessageChunk("hi \u00a7a1b2", "a"))
    expect(aFirst.update.content).toEqual({ type: "text", text: "hi " })
    const bFirst = activation!.transformInbound(makeMessageChunk("tail <<", "b"))
    expect(bFirst.update.content).toEqual({ type: "text", text: "tail " })

    // Completing session B must not clear session A's buffered marker prefix,
    // and must flush B's held tail as a synthetic update instead of dropping it.
    const flushedB: AcpUpdate[] = []
    activation!.postTurn("b", (update) => flushedB.push(update))
    expect(flushedB).toEqual([
      {
        sessionId: "b",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "<<" },
        },
      },
    ])

    const aSecond = activation!.transformInbound(
      makeMessageChunk("c3d4\u00a7 end", "a"),
    )
    expect(aSecond.update.content).toEqual({ type: "text", text: restoredValue + " end" })
  })

  it("partial mode postTurn is a no-op", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const activation = createDeidActivation({ ...baseOpts, mode: "partial" })
    expect(activation).not.toBe(null)
    const emitted: AcpUpdate[] = []
    activation!.postTurn("s1", (update) => emitted.push(update))
    expect(emitted).toEqual([])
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
        mode: "partial",
        denyRulesArmed: false,
        inboundScanActive: false,
      })
      expect(vi.mocked(provision.provisionHooksBundle)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(engineHost.createHostEngine)).toHaveBeenCalledTimes(1)
    } finally {
      if (savedVaultEnv === undefined) delete process.env.DEID_VAULT_PATH
      else process.env.DEID_VAULT_PATH = savedVaultEnv
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("forwards profileHome and isBuiltin to resolveGeminiRoot", () => {
    vi.mocked(engineHost.detectVault).mockReturnValue("/vault.json")
    const resolveSpy = vi.mocked(provision.resolveGeminiRoot)
    resolveSpy.mockClear()

    createDeidActivation({
      ...baseOpts,
      mcpScope: "inherit",
      profileHome: "/state/profiles/work/home",
      isBuiltin: false,
    })

    expect(resolveSpy).toHaveBeenCalledWith({
      explicitGeminiDir: "",
      mcpScope: "inherit",
      profileHome: "/state/profiles/work/home",
      isBuiltin: false,
    })
  })
})
