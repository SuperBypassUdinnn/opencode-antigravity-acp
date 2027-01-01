// Purpose: Pin the strict inbound deid scanner: restore-first with protected-span exclusion, vault/pattern/unrestorable-shape masking with the non-placeholder marker, cross-chunk hold-back composition, and fail-open-to-restore-only error handling.
// Data & Logic Flow: vitest suites construct in-memory vaults and custom secret prefixes, run createDeidScanner (standalone and composed with createChunkRestorer), and assert exact outputs and single-shot failure callbacks.
// Key Components: DEID_REDACTION_MARKER, createDeidScanner, createChunkRestorer

import { describe, expect, it, vi } from "vitest"
import { createChunkRestorer } from "./inbound"
import { DEID_REDACTION_MARKER, createDeidScanner } from "./scan"
import { compileSecretPrefixes } from "./secrets"
import { buildEngine, type DeidEngine } from "./transform"
import { buildMaps, type Vault } from "./vault"

const tok = (label: string, n: number): string => "<" + "<" + `${label}_${n}` + ">" + ">"
const looseTok = (label: string): string => "<" + "<" + label + ">" + ">"
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

const tokenShapeRe = /<<[A-Z][A-Z0-9_]*_\d+>>|\u00a7[0-9a-f]+\u00a7/g
const looseShapeRe = /<<[A-Z0-9_]+>>|\u00a7[^\u00a7\r\n]{1,80}\u00a7/g

function makeVault(): Vault {
  return {
    version: 1,
    values: [
      { type: "name", value: "Alice Smith", token: tok("NAME", 1), placeholder: ph("a1b2c3d4") },
      { type: "id", value: "ghp_" + "A".repeat(36), token: tok("ID", 1), placeholder: ph("b2c3d4e5") },
    ],
  }
}

describe("createDeidScanner", () => {
  it("restoreAndScan placeholder text equals engine restore output", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const scanner = createDeidScanner(engine, [])
    const input = `Hello ${ph("a1b2c3d4")} and ${tok("NAME", 1)}`
    expect(scanner.restoreAndScan(input)).toBe(engine.restore(input, true))
  })

  it("restored values are not masked", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const scanner = createDeidScanner(engine, [])
    const ghp = "ghp_" + "A".repeat(36)
    expect(scanner.restoreAndScan(`restored ${ph("b2c3d4e5")} here`)).toBe(`restored ${ghp} here`)
    expect(scanner.restoreAndScan(`restored ${ph("a1b2c3d4")} here`)).toBe("restored Alice Smith here")
  })

  it("raw vault values are masked with the marker", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const scanner = createDeidScanner(engine, [])
    expect(scanner.restoreAndScan("raw alice smith leaked")).toBe(`raw ${DEID_REDACTION_MARKER} leaked`)
    expect(scanner.restoreAndScan("raw Alice Smith leaked")).toBe(`raw ${DEID_REDACTION_MARKER} leaked`)
  })

  it("pattern family matches are masked with the marker", () => {
    const customPrefixes = compileSecretPrefixes(["FAKECANARY-"])
    const engine = buildEngine(buildMaps({ version: 1, values: [] }), [], [], customPrefixes)
    const scanner = createDeidScanner(engine, customPrefixes)
    const awsKey = "AKIA" + "B".repeat(16)
    const customKey = "FAKECANARY-" + "a1b2c3d4e5f6g7h8"
    expect(scanner.restoreAndScan(`key=${awsKey} custom=${customKey}`)).toBe(
      `key=${DEID_REDACTION_MARKER} custom=${DEID_REDACTION_MARKER}`,
    )
  })

  it("a placeholder marker split across two chunks is masked when fed through the chunk restorer", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const scanner = createDeidScanner(engine, [])
    const restorer = createChunkRestorer((t) => scanner.restoreAndScan(t))
    const chunkA = "prefix \u00a7de"
    const chunkB = "ad\u00a7 suffix"
    const out = restorer.push(chunkA) + restorer.push(chunkB) + restorer.flush()
    expect(out).toBe(`prefix ${DEID_REDACTION_MARKER} suffix`)
  })

  it("marker never matches placeholder shapes", () => {
    expect(DEID_REDACTION_MARKER).toBe("[REDACTED:deid]")
    tokenShapeRe.lastIndex = 0
    looseShapeRe.lastIndex = 0
    expect(tokenShapeRe.test(DEID_REDACTION_MARKER)).toBe(false)
    expect(looseShapeRe.test(DEID_REDACTION_MARKER)).toBe(false)
  })

  it("unrestorable loose shapes are masked", () => {
    const engine = buildEngine(buildMaps(makeVault()), [])
    const scanner = createDeidScanner(engine, [])
    const out = scanner.restoreAndScan(`bad ${looseTok("UNKNOWN")} and ${ph("not_hex")} and ${ph("deadbeef")}`)
    expect(out).toBe(
      `bad ${DEID_REDACTION_MARKER} and ${DEID_REDACTION_MARKER} and ${DEID_REDACTION_MARKER}`,
    )
  })

  it("a scanner failure degrades to restore-only and fires onScanFailure once", () => {
    const base = buildEngine(buildMaps(makeVault()), [])
    const failingEngine: DeidEngine = {
      pseudonymize: (s) => base.pseudonymize(s),
      restore: (s, c) => base.restore(s, c),
      restoreShape: (s, c) => base.restoreShape(s, c),
      hasUnknownTokens: (s) => base.hasUnknownTokens(s),
      findValueSpans: () => {
        throw new Error("scan boom")
      },
    }
    const onFailure = vi.fn()
    const scanner = createDeidScanner(failingEngine, [], onFailure)
    const input = `hi ${ph("a1b2c3d4")} raw Alice Smith`
    expect(scanner.restoreAndScan(input)).toBe(base.restore(input, true))
    expect(scanner.restoreAndScan(input)).toBe(base.restore(input, true))
    expect(onFailure).toHaveBeenCalledTimes(1)
  })

  it("protected overlap wins over pattern match", () => {
    const customPrefixes = compileSecretPrefixes(["TOK_"])
    const secretVal = "TOK_" + "1234567890abcdef"
    const vault: Vault = {
      version: 1,
      values: [
        { type: "id", value: secretVal, token: tok("ID", 1), placeholder: ph("c0ffee") },
      ],
    }
    const engine = buildEngine(buildMaps(vault), [], [], customPrefixes)
    const scanner = createDeidScanner(engine, customPrefixes)
    // Assignment-context and custom-prefix patterns match the restored value,
    // which overlaps the protected restored span and must stay readable.
    expect(scanner.restoreAndScan(`token=${ph("c0ffee")}!`)).toBe(`token=${secretVal}!`)
  })
})
