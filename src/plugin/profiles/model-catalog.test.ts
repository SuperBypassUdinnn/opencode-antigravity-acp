// Purpose: Unit tests for src/plugin/profiles/model-catalog.ts covering parseAgyModelsOutput, ProfileModelCatalogService, and pickCompatibleFallbackModel.
// Data & Logic Flow: vitest suites feed realistic agy models outputs, verify caching/deduplication/observe/invalidation/error paths, and assert fallback model and tier selection.
// Key Components: parseAgyModelsOutput, ProfileModelCatalogService, pickCompatibleFallbackModel, MODEL_CATALOG_TTL_MS, MODEL_CATALOG_TIMEOUT_MS

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ACP_STATIC_CATALOG } from "../acp/catalog"
import type { AcpModelInfo } from "../acp/types"
import type { CommandResult, CommandRunInput } from "./command-runner"
import type { ProfileInfo } from "./service"
import {
  MODEL_CATALOG_TIMEOUT_MS,
  MODEL_CATALOG_TTL_MS,
  ProfileModelCatalogService,
  parseAgyModelsOutput,
  pickCompatibleFallbackModel,
  type ProfileModelCatalogServiceDeps,
} from "./model-catalog"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-model-catalog-test-"))
  roots.push(root)
  return root
}

function makeProfile(id: string, home: string, builtin = false): ProfileInfo {
  return { id, home, builtin, ownership: builtin ? "builtin" : "plugin", currentDefault: builtin }
}

const FREE_TIER_MODELS: AcpModelInfo[] = [
  { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
  { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
  { modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
]

function toCliOutput(models: readonly AcpModelInfo[], preamble = "Fetching available models...\n"): string {
  return `${preamble}${models.map((m) => `${m.modelId}\t${m.name}`).join("\n")}\n`
}

function makeDeps(overrides: {
  run?: NonNullable<ProfileModelCatalogServiceDeps["run"]>
  now?: () => number
  getProfile?: (profileID: string) => Promise<ProfileInfo>
} = {}): {
  deps: ProfileModelCatalogServiceDeps
  runCalls: CommandRunInput[]
} {
  const runCalls: CommandRunInput[] = []
  const defaultRun: NonNullable<ProfileModelCatalogServiceDeps["run"]> = vi.fn(
    async (input: CommandRunInput): Promise<CommandResult> => {
      runCalls.push(input)
      return { code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" }
    },
  )
  return {
    deps: {
      getProfile: overrides.getProfile ?? (async (id) => makeProfile(id, makeRoot())),
      run: overrides.run ?? defaultRun,
      agyPath: "/usr/bin/agy",
      now: overrides.now ?? (() => 1_000),
    },
    runCalls,
  }
}

describe("parseAgyModelsOutput", () => {
  it("parses the 8-model free-tier stdout and strips preamble and blank lines", () => {
    const stdout = [
      "Fetching available models...",
      "",
      ...FREE_TIER_MODELS.map((m) => `${m.modelId}\t${m.name}`),
      "",
    ].join("\r\n")

    expect(parseAgyModelsOutput(stdout)).toEqual(FREE_TIER_MODELS)
  })

  it("parses the 23-model pro stdout faithfully", () => {
    const parsed = parseAgyModelsOutput(toCliOutput(ACP_STATIC_CATALOG))
    expect(parsed).toHaveLength(23)
    expect(parsed).toEqual(ACP_STATIC_CATALOG)
  })

  it("ignores status, error, and invalid id lines and deduplicates preserving first-seen order", () => {
    const stdout = [
      "Fetching available models...",
      "error: transient warning",
      "not-a-tab-line",
      "   \tMissing ID",
      "bad id with spaces\tInvalid ID",
      "-leading-dash\tInvalid Dash",
      "gemini-helium-high\t   ",
      "gemini-helium-high\tGemini Helium (High)",
      "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
      "gemini-helium-high\tDuplicate Display Name",
      "custom.model_v2\tCustom Model",
    ].join("\n")

    expect(parseAgyModelsOutput(stdout)).toEqual([
      { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
      { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
      { modelId: "custom.model_v2", name: "Custom Model" },
    ])
  })
})

describe("ProfileModelCatalogService", () => {
  it("runs agy models under buildProfileEnvironment and caches for 5 minutes", async () => {
    const home = makeRoot()
    let clock = 10_000
    const { deps, runCalls } = makeDeps({
      getProfile: async () => makeProfile("free-tier", home, false),
      now: () => clock,
    })
    const service = new ProfileModelCatalogService(deps)

    const first = await service.get("free-tier")
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("unreachable")
    expect(first.profileID).toBe("free-tier")
    expect(first.models).toEqual(FREE_TIER_MODELS)
    expect(first.families.map((f) => f.modelId)).toEqual(["gemini-helium", "gemini-4-hydrogen"])
    expect(first.fetchedAt).toBe(10_000)

    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]?.command).toBe("/usr/bin/agy")
    expect(runCalls[0]?.args).toEqual(["models"])
    expect(runCalls[0]?.cwd).toBe(home)
    expect(runCalls[0]?.timeoutMs).toBe(MODEL_CATALOG_TIMEOUT_MS)
    expect(runCalls[0]?.env.HOME).toBe(home)
    expect(runCalls[0]?.env.GEMINI_API_KEY).toBeUndefined()

    clock += MODEL_CATALOG_TTL_MS - 1
    const cached = await service.get("free-tier")
    expect(cached).toEqual(first)
    expect(runCalls).toHaveLength(1)

    clock += 1
    const refreshed = await service.get("free-tier")
    expect(refreshed.ok).toBe(true)
    expect(runCalls).toHaveLength(2)
  })

  it("deduplicates concurrent in-flight calls for the same profile and clones per waiter", async () => {
    const home = makeRoot()
    let resolveRun: ((result: CommandResult) => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const run = vi.fn(
      () =>
        new Promise<CommandResult>((resolve) => {
          resolveRun = resolve
          markStarted?.()
        }),
    )
    const { deps } = makeDeps({ getProfile: async () => makeProfile("alpha", home), run })
    const service = new ProfileModelCatalogService(deps)

    const p1 = service.get("alpha")
    const p2 = service.get("alpha")
    await started
    resolveRun!({ code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(run).toHaveBeenCalledTimes(1)
    expect(r1).toEqual(r2)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    if (!r1.ok || !r2.ok) throw new Error("unreachable")
    r1.models[0]!.name = "Mutated"
    expect(r2.models[0]?.name).toBe("Gemini Helium (Low)")
  })

  it("prevents a stale in-flight probe from resurrecting cache after invalidate", async () => {
    const home = makeRoot()
    const resolvers: Array<(result: CommandResult) => void> = []
    let markFirstStarted: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })
    const run = vi.fn(
      () =>
        new Promise<CommandResult>((resolve) => {
          resolvers.push(resolve)
          if (resolvers.length === 1) markFirstStarted?.()
        }),
    )
    const { deps } = makeDeps({ getProfile: async () => makeProfile("alpha", home), run })
    const service = new ProfileModelCatalogService(deps)

    const p1 = service.get("alpha")
    await firstStarted
    service.invalidate("alpha")
    resolvers[0]!({ code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" })
    await p1

    const p2 = service.get("alpha")
    await vi.waitFor(() => expect(resolvers).toHaveLength(2))
    resolvers[1]!({ code: 0, stdout: toCliOutput(ACP_STATIC_CATALOG), stderr: "" })
    const fresh = await p2
    expect(run).toHaveBeenCalledTimes(2)
    expect(fresh.ok).toBe(true)
    if (!fresh.ok) throw new Error("unreachable")
    expect(fresh.models).toHaveLength(23)
  })

  it("prevents a stale in-flight probe from overwriting a newer observe entry", async () => {
    const home = makeRoot()
    let clock = 100
    let resolveRun: ((result: CommandResult) => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const run = vi.fn(
      () =>
        new Promise<CommandResult>((resolve) => {
          resolveRun = resolve
          markStarted?.()
        }),
    )
    const { deps } = makeDeps({
      getProfile: async () => makeProfile("alpha", home),
      run,
      now: () => clock,
    })
    const service = new ProfileModelCatalogService(deps)

    const p1 = service.get("alpha")
    await started
    clock = 200
    service.observe("alpha", ACP_STATIC_CATALOG)
    clock = 300
    resolveRun!({ code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" })
    await p1

    const cached = await service.get("alpha")
    expect(cached.ok).toBe(true)
    if (!cached.ok) throw new Error("unreachable")
    expect(cached.fetchedAt).toBe(200)
    expect(cached.models).toHaveLength(23)
  })

  it("prevents an older in-flight probe from overwriting a newer force refresh", async () => {
    const home = makeRoot()
    let clock = 100
    const resolvers: Array<(result: CommandResult) => void> = []
    const run = vi.fn(
      () =>
        new Promise<CommandResult>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    const { deps } = makeDeps({
      getProfile: async () => makeProfile("alpha", home),
      run,
      now: () => clock,
    })
    const service = new ProfileModelCatalogService(deps)

    const p1 = service.get("alpha")
    await vi.waitFor(() => expect(resolvers).toHaveLength(1))

    clock = 200
    const p2 = service.get("alpha", { force: true })
    await vi.waitFor(() => expect(resolvers).toHaveLength(2))

    resolvers[1]!({ code: 0, stdout: toCliOutput(ACP_STATIC_CATALOG), stderr: "" })
    const r2 = await p2
    expect(r2.ok).toBe(true)

    clock = 300
    resolvers[0]!({ code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" })
    await p1

    const cached = await service.get("alpha")
    expect(cached.ok).toBe(true)
    if (!cached.ok) throw new Error("unreachable")
    expect(cached.fetchedAt).toBe(200)
    expect(cached.models).toHaveLength(23)
  })

  it("observe warms the cache without spawning and ignores empty arrays", async () => {
    let clock = 500
    const { deps, runCalls } = makeDeps({ now: () => clock })
    const service = new ProfileModelCatalogService(deps)

    service.observe("free-tier", [])
    service.observe("free-tier", FREE_TIER_MODELS)

    const observed = await service.get("free-tier")
    expect(observed.ok).toBe(true)
    if (!observed.ok) throw new Error("unreachable")
    expect(observed.models).toEqual(FREE_TIER_MODELS)
    expect(observed.fetchedAt).toBe(500)
    expect(runCalls).toHaveLength(0)

    // Subsequent empty observation does not wipe or refresh cached entries.
    clock = 999
    service.observe("free-tier", [])
    const stillCached = await service.get("free-tier")
    expect(stillCached.ok).toBe(true)
    if (!stillCached.ok) throw new Error("unreachable")
    expect(stillCached.fetchedAt).toBe(500)
  })

  it("clones arrays and entries passed to observe so external mutations do not corrupt cache", async () => {
    const { deps } = makeDeps()
    const service = new ProfileModelCatalogService(deps)
    const input: AcpModelInfo[] = [{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" }]

    service.observe("alpha", input)
    input[0]!.name = "Mutated"
    input.push({ modelId: "claude-opus-5-5-high", name: "Claude" })

    const result = await service.get("alpha")
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("unreachable")
    expect(result.models).toEqual([{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" }])
  })

  it("returns ok: false on force failure without silently serving stale cache data", async () => {
    const home = makeRoot()
    let clock = 1_000
    let shouldFail = false
    const run = vi.fn(async (): Promise<CommandResult> => {
      if (shouldFail) {
        return { code: 1, stdout: "", stderr: "not logged in" }
      }
      return { code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" }
    })
    const { deps } = makeDeps({ getProfile: async () => makeProfile("alpha", home), now: () => clock, run })
    const service = new ProfileModelCatalogService(deps)

    const okResult = await service.get("alpha")
    expect(okResult.ok).toBe(true)

    shouldFail = true
    clock = 2_000
    const errResult = await service.get("alpha", { force: true })
    expect(errResult.ok).toBe(false)
    if (errResult.ok) throw new Error("unreachable")
    expect(errResult.profileID).toBe("alpha")
    expect(errResult.error).toContain("not logged in")
    expect(errResult.fetchedAt).toBe(2_000)
  })

  it("returns ok: false cleanly on unparseable stdout, thrown run error, and profile lookup error", async () => {
    const unparseable = new ProfileModelCatalogService(
      makeDeps({ run: async () => ({ code: 0, stdout: "Fetching available models...\n", stderr: "" }) }).deps,
    )
    const r1 = await unparseable.get("alpha")
    expect(r1.ok).toBe(false)

    const thrownRun = new ProfileModelCatalogService(
      makeDeps({
        run: async () => {
          throw new Error("spawn ENOENT")
        },
      }).deps,
    )
    const r2 = await thrownRun.get("alpha")
    expect(r2.ok).toBe(false)
    if (r2.ok) throw new Error("unreachable")
    expect(r2.error).toContain("spawn ENOENT")

    const lookupErr = new ProfileModelCatalogService(
      makeDeps({
        getProfile: async () => {
          throw new Error("profile missing")
        },
      }).deps,
    )
    const r3 = await lookupErr.get("missing")
    expect(r3.ok).toBe(false)
    if (r3.ok) throw new Error("unreachable")
    expect(r3.error).toContain("profile missing")
  })

  it("invalidate removes only the targeted profile cache entry", async () => {
    const alphaHome = makeRoot()
    const betaHome = makeRoot()
    const homes: Record<string, string> = { alpha: alphaHome, beta: betaHome }
    const { deps, runCalls } = makeDeps({
      getProfile: async (id) => makeProfile(id, homes[id] ?? makeRoot()),
    })
    const service = new ProfileModelCatalogService(deps)

    await service.get("alpha")
    await service.get("beta")
    expect(runCalls).toHaveLength(2)

    service.invalidate("alpha")
    await service.get("alpha")
    await service.get("beta")
    expect(runCalls).toHaveLength(3)
    expect(runCalls[2]?.cwd).toBe(alphaHome)
  })

  it("pins file-token storage for derived built-in profile and leaves legacyMode unpinned", async () => {
    const derivedHome = makeRoot()
    const legacyHome = makeRoot()
    const envs: NodeJS.ProcessEnv[] = []
    const run = vi.fn(async (input: CommandRunInput): Promise<CommandResult> => {
      envs.push(input.env)
      return { code: 0, stdout: toCliOutput(FREE_TIER_MODELS), stderr: "" }
    })
    const derived = new ProfileModelCatalogService(
      makeDeps({
        getProfile: async () => makeProfile("system", derivedHome, true),
        run,
      }).deps,
    )
    const legacy = new ProfileModelCatalogService(
      makeDeps({
        getProfile: async () => ({ ...makeProfile("system", legacyHome, true), legacyMode: true }),
        run,
      }).deps,
    )
    await derived.get("system")
    await legacy.get("system")
    expect(envs[0]?.HOME).toBe(derivedHome)
    expect(envs[0]?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true")
    expect(envs[1]?.HOME).toBe(legacyHome)
    expect(envs[1]?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
  })

  it("does not register any setInterval polling timers", () => {
    const spy = vi.spyOn(globalThis, "setInterval")
    try {
      new ProfileModelCatalogService(makeDeps().deps)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})

describe("pickCompatibleFallbackModel", () => {
  it("returns compatible: true when model and variant are supported", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-helium",
        currentVariant: "high",
        supportedModels: FREE_TIER_MODELS,
      }),
    ).toEqual({ compatible: true })
  })

  it("returns compatible: true for a tierless supported model regardless of variant", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-pro-orchestrator",
        currentVariant: "high",
        supportedModels: ACP_STATIC_CATALOG,
      }),
    ).toEqual({ compatible: true })
  })

  it("returns compatible: true when currentVariant is undefined and model family exists", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-helium",
        currentVariant: undefined,
        supportedModels: FREE_TIER_MODELS,
      }),
    ).toEqual({ compatible: true })
  })

  it("clamps a supported model's missing variant to the nearest tier, tie-breaking higher", () => {
    const models: AcpModelInfo[] = [
      { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
      { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    ]
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-helium",
        currentVariant: "medium",
        supportedModels: models,
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "high" },
    })

    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-helium",
        currentVariant: "xhigh",
        supportedModels: models,
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "high" },
    })
  })

  it("falls back from unsupported paid models to gemini-helium preserving closest variant", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-4-neon",
        currentVariant: "high",
        supportedModels: FREE_TIER_MODELS,
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "high" },
    })

    expect(
      pickCompatibleFallbackModel({
        currentModelID: "claude-sonnet-5-5",
        currentVariant: "medium",
        supportedModels: FREE_TIER_MODELS,
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "medium" },
    })
  })

  it("falls back from tierless unsupported model to gemini-helium#high", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-pro-orchestrator",
        currentVariant: undefined,
        supportedModels: FREE_TIER_MODELS,
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "high" },
    })
  })

  it("prefers gemini-4-hydrogen when gemini-helium is absent, else first available family", () => {
    const hydrogenOnly = FREE_TIER_MODELS.filter((m) => m.modelId.startsWith("gemini-4-hydrogen"))
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-4-neon",
        currentVariant: "low",
        supportedModels: hydrogenOnly,
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-4-hydrogen", variant: "low" },
    })

    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-4-neon",
        currentVariant: "high",
        supportedModels: [{ modelId: "solo-model", name: "Solo" }],
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "solo-model" },
    })
  })

  it("prefers high then medium then first tier when currentVariant is absent on unsupported model", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-4-neon",
        currentVariant: undefined,
        supportedModels: [
          { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
          { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
        ],
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "medium" },
    })

    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-4-neon",
        currentVariant: undefined,
        supportedModels: [
          { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
          { modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
        ],
      }),
    ).toEqual({
      compatible: false,
      fallback: { modelID: "gemini-helium", variant: "low" },
    })
  })

  it("returns fallback: undefined when supportedModels is empty", () => {
    expect(
      pickCompatibleFallbackModel({
        currentModelID: "gemini-4-neon",
        currentVariant: "high",
        supportedModels: [],
      }),
    ).toEqual({ compatible: false, fallback: undefined })
  })
})
