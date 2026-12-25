// Purpose: Unit tests for src/plugin/compaction/override.ts covering parseCompactionOverride and validateCompactionOverride syntax, ranges, floors, and window bounds.
// Data & Logic Flow: vitest suites feed raw override strings to the parser and validator and assert ParseResult/ValidateResult shapes (ok, value, envValue, reason, code, message).
// Key Components: parseCompactionOverride, validateCompactionOverride, ParsedOverride, ParseResult, ValidateResult

import { describe, expect, it } from "vitest"
import { parseCompactionOverride, validateCompactionOverride, type ParsedOverride } from "./override"

describe("parseCompactionOverride", () => {
  it("accepts an integer percentage from 50% through 95%", () => {
    expect(parseCompactionOverride("50%")).toEqual({ ok: true, value: { kind: "percent", percent: 50 } })
    expect(parseCompactionOverride("85%")).toEqual({ ok: true, value: { kind: "percent", percent: 85 } })
    expect(parseCompactionOverride("95%")).toEqual({ ok: true, value: { kind: "percent", percent: 95 } })
  })

  it("rejects a bare integer without the percent sign as a token count below the floor", () => {
    expect(parseCompactionOverride("85")).toEqual({ ok: false, code: "token-floor", message: expect.any(String) })
  })

  it("rejects percentages below 50 and above 95", () => {
    expect(parseCompactionOverride("49%")).toEqual({ ok: false, code: "percent-range", message: expect.any(String) })
    expect(parseCompactionOverride("10%")).toEqual({ ok: false, code: "percent-range", message: expect.any(String) })
    expect(parseCompactionOverride("96%")).toEqual({ ok: false, code: "percent-range", message: expect.any(String) })
    expect(parseCompactionOverride("100%")).toEqual({ ok: false, code: "percent-range", message: expect.any(String) })
  })

  it("rejects non-integer percentages", () => {
    expect(parseCompactionOverride("85.5%")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
    expect(parseCompactionOverride("85.%")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
  })

  it("rejects non-numeric percentage text", () => {
    expect(parseCompactionOverride("abc%")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
    expect(parseCompactionOverride("%")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
  })

  it("accepts an absolute token count with an optional case-insensitive K or M suffix", () => {
    expect(parseCompactionOverride("131072")).toEqual({ ok: true, value: { kind: "tokens", tokens: 131072 } })
    expect(parseCompactionOverride("128K")).toEqual({ ok: true, value: { kind: "tokens", tokens: 131072 } })
    expect(parseCompactionOverride("128k")).toEqual({ ok: true, value: { kind: "tokens", tokens: 131072 } })
    expect(parseCompactionOverride("1M")).toEqual({ ok: true, value: { kind: "tokens", tokens: 1_048_576 } })
    expect(parseCompactionOverride("1m")).toEqual({ ok: true, value: { kind: "tokens", tokens: 1_048_576 } })
    expect(parseCompactionOverride("200K")).toEqual({ ok: true, value: { kind: "tokens", tokens: 204800 } })
  })

  it("rejects absolute token counts below the 128K floor", () => {
    expect(parseCompactionOverride("1000")).toEqual({ ok: false, code: "token-floor", message: expect.any(String) })
    expect(parseCompactionOverride("16384")).toEqual({ ok: false, code: "token-floor", message: expect.any(String) })
    expect(parseCompactionOverride("127K")).toEqual({ ok: false, code: "token-floor", message: expect.any(String) })
    expect(parseCompactionOverride("0")).toEqual({ ok: false, code: "token-floor", message: expect.any(String) })
  })

  it("rejects decimals and unknown suffixes for absolute token counts", () => {
    expect(parseCompactionOverride("131072.5")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
    expect(parseCompactionOverride("128KX")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
    expect(parseCompactionOverride("128G")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
    expect(parseCompactionOverride("128KB")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
  })

  it("rejects empty input and whitespace-only input", () => {
    expect(parseCompactionOverride("")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
    expect(parseCompactionOverride("  ")).toEqual({ ok: false, code: "syntax", message: expect.any(String) })
  })
})

describe("ParsedOverride shape", () => {
  it("discriminates percent and token variants", () => {
    const pct: ParsedOverride = { kind: "percent", percent: 85 }
    const tokens: ParsedOverride = { kind: "tokens", tokens: 200000 }
    expect(pct.kind).toBe("percent")
    expect(tokens.kind).toBe("tokens")
  })
})

describe("validateCompactionOverride", () => {
  const modelWindow = 1_048_576

  it("accepts a percentage within range and below the window", () => {
    const result = validateCompactionOverride("85%", modelWindow)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.envValue).toBe("85%")
      expect(result.value).toEqual({ kind: "percent", percent: 85 })
    }
  })

  it("accepts an absolute token count below the window", () => {
    const result = validateCompactionOverride("128K", modelWindow)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.envValue).toBe("128K")
      expect(result.value).toEqual({ kind: "tokens", tokens: 131072 })
    }
  })

  it("rejects an absolute override above the model window with above-window", () => {
    const result = validateCompactionOverride("2000000", modelWindow)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe("above-window")
      expect(result.message).toContain("2000000")
      expect(result.message).toContain(String(modelWindow))
    }
  })

  it("rejects a percentage at the boundary equal to the window is impossible; percent is always below window", () => {
    const result = validateCompactionOverride("95%", modelWindow)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.envValue).toBe("95%")
  })

  it("returns invalid for parse failures", () => {
    const result = validateCompactionOverride("99%", modelWindow)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe("invalid")
      expect(result.message).toContain("99%")
    }
  })

  it("returns invalid for token values below the floor", () => {
    const result = validateCompactionOverride("1000", modelWindow)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("invalid")
  })

  it("returns invalid for empty input", () => {
    const result = validateCompactionOverride("", modelWindow)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("invalid")
  })
})
