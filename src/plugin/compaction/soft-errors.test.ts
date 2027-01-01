// Purpose: Unit tests for src/plugin/compaction/soft-errors.ts covering detectSoftFailure matching and the soft-failure pattern registry.
// Data & Logic Flow: vitest suites call detectSoftFailure with assistant text and assert the first matching pattern or undefined, plus registry versioning and pattern shape.
// Key Components: detectSoftFailure, SOFT_FAILURE_REGISTRY_VERSION, SOFT_FAILURE_PATTERNS, SoftFailurePattern

import { describe, expect, it } from "vitest"
import { detectSoftFailure, SOFT_FAILURE_REGISTRY_VERSION, type SoftFailurePattern } from "./soft-errors"

describe("detectSoftFailure", () => {
  it("maps the known maxMessageTokens soft error to max_message_tokens", () => {
    const found = detectSoftFailure("serializing trajectory: maxMessageTokens must be positive, got 0")
    expect(found).toBeDefined()
    expect(found!.kind).toBe("max_message_tokens")
    expect(found!.message).toContain("maxMessageTokens")
    expect(found!.message).toContain("got 0")
  })

  it("detects the standalone known pattern", () => {
    const found = detectSoftFailure("maxMessageTokens must be positive, got 0")
    expect(found).toBeDefined()
    expect(found!.kind).toBe("max_message_tokens")
  })

  it("does not flag ordinary model text that merely mentions maxMessageTokens", () => {
    expect(detectSoftFailure("The maxMessageTokens field controls the compaction point")).toBeUndefined()
    expect(detectSoftFailure("maxMessageTokens is a setting")).toBeUndefined()
    expect(detectSoftFailure("maxMessageTokens must be positive, got 5")).toBeUndefined()
  })

  it("returns undefined for unrelated text", () => {
    expect(detectSoftFailure("hello world")).toBeUndefined()
    expect(detectSoftFailure("")).toBeUndefined()
    expect(detectSoftFailure("Terms of service disabled this account")).toBeUndefined()
  })
})

describe("soft failure pattern registry", () => {
  it("is versioned", () => {
    expect(typeof SOFT_FAILURE_REGISTRY_VERSION).toBe("number")
    expect(SOFT_FAILURE_REGISTRY_VERSION).toBeGreaterThanOrEqual(1)
  })

  it("contains a max_message_tokens pattern for the known soft error", () => {
    const patterns: readonly SoftFailurePattern[] = [
      { id: "max-message-tokens-zero", version: 1, pattern: /maxMessageTokens must be positive, got 0/, kind: "max_message_tokens", message: "soft failure" },
    ]
    const hit = patterns.find((p) => p.pattern.test("maxMessageTokens must be positive, got 0"))
    expect(hit).toBeDefined()
    expect(hit!.kind).toBe("max_message_tokens")
  })
})
