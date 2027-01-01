// Purpose: Pin the vendored DeidEngine read-path behavior: case-insensitive pseudonymization, idempotency on its own output, variant-preferring restore, ephemeral secret shapes via onNewShape with first-entry-wins seeding, and unknown-token detection.
// Data & Logic Flow: vitest suites build in-memory vaults through buildMaps, run buildEngine, and assert pseudonymize/restore/restoreShape/hasUnknownTokens outputs plus hook firing and shape stability across calls.
// Key Components: buildEngine, buildMaps, placeholderFor, EphemeralShapeHook, DeidEngine

import { describe, expect, it } from "vitest"
import { buildEngine } from "./transform"
import { buildMaps, type Vault } from "./vault"

const tok = (label: string, n: number): string => `<<${label}_${n}>>`
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

function makeVault(): Vault {
  return {
    version: 1,
    values: [
      // placeholder wins as the model-facing shape since it is defined.
      { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      { type: "email", value: "alice@example.com", token: ph("91d2fd06ddb686d4c4bf2") },
      { type: "user", value: "alice", token: tok("USER", 1) },
      { type: "host", value: "devhost", token: tok("HOST", 1) },
    ],
  }
}

describe("pseudonymize", () => {
  it("pseudonymizes vault values case-insensitively and is idempotent on its own output", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const once = engine.pseudonymize("alice smith wrote to ALICE SMITH")
    expect(once).toBe(ph("a1b2c3d4") + " wrote to " + ph("a1b2c3d4"))
    // Shapes produced by the engine pass through untouched on a second run.
    expect(engine.pseudonymize(once)).toBe(once)
  })

  it("restores placeholders and tokens, preferring recorded variants unless canonical", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const masked = engine.pseudonymize("alice smith wrote to ALICE SMITH")
    // Execution-side restore prefers the recorded variant (last occurrence wins).
    expect(engine.restore(masked)).toBe("ALICE SMITH wrote to ALICE SMITH")
    // Canonical restore always shows the vault's stored case.
    expect(engine.restore(masked, true)).toBe("Alice Smith wrote to Alice Smith")
    // Token restore has no recorded variant: the vault value wins either way.
    expect(engine.restoreShape(tok("NAME", 1))).toBe("Alice Smith")
    expect(engine.restoreShape(tok("NAME", 1), true)).toBe("Alice Smith")
    // Placeholder restore prefers the recorded variant (last occurrence wins).
    expect(engine.restoreShape(ph("a1b2c3d4"))).toBe("ALICE SMITH")
    expect(engine.restoreShape(ph("a1b2c3d4"), true)).toBe("Alice Smith")
    // An unknown shape is returned as-is.
    expect(engine.restoreShape(tok("NAME", 9))).toBe(tok("NAME", 9))
  })

  it("allocates stable ephemeral shapes for detected secrets via onNewShape and seeds initial entries first-entry-wins", () => {
    const secret = "ghp_" + "A".repeat(36)
    const news: Array<{ shape: string; value: string }> = []
    const engine = buildEngine(
      buildMaps({ version: 1, values: [] }),
      [],
      [],
      [],
      {
        initial: [{ shape: ph("seed1234"), value: secret, created: "2026-01-01T00:00:00.000Z" }],
        onNewShape: (entry) => news.push(entry),
      },
    )
    const first = engine.pseudonymize(`token ${secret} end`)
    expect(first).toBe(`token ${ph("seed1234")} end`)
    // Pre-seeded entries are cache hits: no hook fire, stable shape.
    expect(news).toHaveLength(0)
    expect(engine.pseudonymize(`token ${secret} end`)).toBe(first)

    // Fresh engine without pre-seed: a new shape is allocated once and reused.
    const freshNews: Array<{ shape: string; value: string }> = []
    const fresh = buildEngine(buildMaps({ version: 1, values: [] }), [], [], [], {
      onNewShape: (entry) => freshNews.push(entry),
    })
    const a = fresh.pseudonymize(`token ${secret} end`)
    const b = fresh.pseudonymize(`token ${secret} end`)
    expect(a).toBe(b)
    expect(a).toMatch(new RegExp("^token " + ph("[0-9a-f]+") + " end$"))
    expect(freshNews).toHaveLength(1)
    expect(freshNews[0]!.value).toBe(secret)
  })

  it("hasUnknownTokens is false for known shapes and true for unknown well-formed shapes", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    expect(engine.hasUnknownTokens(tok("NAME", 1) + " and " + ph("91d2fd06ddb686d4c4bf2"))).toBe(false)
    expect(engine.hasUnknownTokens("nothing here")).toBe(false)
    expect(engine.hasUnknownTokens(tok("NAME", 99))).toBe(true)
    expect(engine.hasUnknownTokens(ph("deadbeef"))).toBe(true)
  })
})

describe("buildMaps", () => {
  it("carries each input value's token on its byValue entry", () => {
    const vault: Vault = {
      version: 1,
      values: [{ type: "name", value: "Alice Smith", token: tok("NAME", 1) }],
    }
    const { byValue } = buildMaps(vault)
    const entry = byValue.get("alice smith")
    expect(entry!.token).toBe(tok("NAME", 1))
  })
})

describe("findValueSpans", () => {
  it("findValueSpans locates a single occurrence", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    expect(engine.findValueSpans("hello Alice Smith!")).toEqual([{ index: 6, length: 11 }])
  })

  it("findValueSpans locates case-insensitive occurrences", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    expect(engine.findValueSpans("alice smith and ALICE SMITH")).toEqual([
      { index: 0, length: 11 },
      { index: 16, length: 11 },
    ])
  })

  it("findValueSpans returns empty when absent", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    expect(engine.findValueSpans("nothing sensitive here")).toEqual([])
    expect(engine.findValueSpans("")).toEqual([])
    const emptyEngine = buildEngine(buildMaps({ version: 1, values: [] }), [])
    expect(emptyEngine.findValueSpans("Alice Smith")).toEqual([])
  })

  it("findValueSpans prefers the longest value at overlapping positions", () => {
    const vault: Vault = {
      version: 1,
      values: [
        { type: "name", value: "Alice", token: tok("NAME", 1) },
        { type: "name", value: "Alice Smith", token: tok("NAME", 2) },
      ],
    }
    const engine = buildEngine(buildMaps(vault), [])
    expect(engine.findValueSpans("Alice Smith")).toEqual([{ index: 0, length: 11 }])
    expect(engine.findValueSpans("Alice Smith and Alice")).toEqual([
      { index: 0, length: 11 },
      { index: 16, length: 5 },
    ])
  })

  it("findValueSpans finds multiple non-overlapping occurrences sorted by index", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const text = "devhost: alice sent to alice@example.com for Alice Smith"
    expect(engine.findValueSpans(text)).toEqual([
      { index: 0, length: 7 },
      { index: 9, length: 5 },
      { index: 23, length: 17 },
      { index: 45, length: 11 },
    ])
  })
})
