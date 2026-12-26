// Purpose: Pin the outbound deid transform for ACP turns: system prompt and contents masking, reference-equal passthrough, re-masking, idempotency, fail-closed.
// Data & Logic Flow: vitest suites build an in-memory vault with OPENSESH-TEST-VALUE-0001, run buildEngine, and assert transformOutboundSystemPrompt / transformOutboundContents mask values and secrets, return the input reference unchanged when nothing changed, re-mask restored real values, are idempotent on masked text, and throw DeidTurnError when the engine's vault is unreadable.
// Key Components: transformOutboundSystemPrompt, transformOutboundContents, DeidTurnError

import { describe, expect, it } from "vitest"
import { buildEngine } from "./transform"
import { buildMaps, type Vault } from "./vault"
import { createHostEngine, DeidTurnError } from "./engine-host"
import { transformOutboundContents, transformOutboundSystemPrompt } from "./outbound"
import type { GeminiContent } from "../acp/session-map"

const tok = (label: string, n: number): string => `<<${label}_${n}>>`
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

const vaultValue = "OPENSESH-TEST-VALUE-0001"

function makeVault(): Vault {
  return {
    version: 1,
    values: [
      { type: "id", value: vaultValue, token: tok("ID", 1), placeholder: ph("a1b2c3d4") },
    ],
  }
}

function makeEngine() {
  return buildEngine(buildMaps(makeVault()), [])
}

const secret = "ghp_" + "A".repeat(36)

function contents(text: string): GeminiContent[] {
  return [{ role: "user", parts: [{ text }] }]
}

describe("transformOutboundSystemPrompt", () => {
  it("masks vault values and ephemeral secrets in message text and system prompt", () => {
    const engine = makeEngine()
    const masked = transformOutboundSystemPrompt(engine, `system: ${vaultValue}`)
    expect(masked).toContain(ph("a1b2c3d4"))
    expect(masked).not.toContain(vaultValue)
    const out = transformOutboundContents(engine, contents(`key ${secret}`))
    expect(out[0]!.parts[0]!.text).toContain("\u00a7")
    expect(out[0]!.parts[0]!.text).not.toContain(secret)
  })
})

describe("transformOutboundContents", () => {
  it("leaves content without matches reference-equal unchanged", () => {
    const engine = makeEngine()
    const input = contents("hello world")
    expect(transformOutboundContents(engine, input)).toBe(input)
  })

  it("re-masks a restored value: text containing a placeholder's real value comes back placeholder-shaped (spec section 5 re-masking)", () => {
    const engine = makeEngine()
    const input = contents(`value ${vaultValue} here`)
    const out = transformOutboundContents(engine, input)
    expect(out[0]!.parts[0]!.text).toContain(ph("a1b2c3d4"))
    expect(out[0]!.parts[0]!.text).not.toContain(vaultValue)
  })

  it("throws DeidTurnError before returning any content when the engine's vault is unreadable (fail-closed)", () => {
    const host = createHostEngine({
      vaultPath: "/nonexistent/opencode-deid/vault.json",
      hostStateFile: "/nonexistent/opencode-deid/host.jsonl",
      shimStateFiles: [],
    })
    const input = contents("hi")
    expect(() => transformOutboundContents(host.engine(), input)).toThrow(DeidTurnError)
  })

  it("is idempotent: masking already-masked text returns equal text (outbound double-run with the OpenCode plugin, spec section 4.3)", () => {
    const engine = makeEngine()
    const input = contents(`value ${ph("a1b2c3d4")} here`)
    expect(transformOutboundContents(engine, input)).toBe(input)
  })
})
