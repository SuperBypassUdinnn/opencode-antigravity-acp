// Purpose: Pin the inbound deid display restore for ACP session updates: canonical restore of agent_message_chunk/agent_thought_chunk text and tool_call/tool_call_update display strings (title, content text blocks, output/rawOutput, rawInput), no input mutation, reference-equal passthrough when nothing changed, fail-closed on restore errors, and the cross-chunk placeholder restorer.
// Data & Logic Flow: vitest suites build an in-memory vault, run buildEngine, and assert transformInboundUpdate restores masked shapes in display fields only with canonical=true, returns the input reference unchanged when nothing matched, degrades to the original masked update when restore throws, ignores updates without a sessionUpdate payload, and that createChunkRestorer restores a placeholder split across two pushes after flush.
// Key Components: transformInboundUpdate, createChunkRestorer

import { describe, expect, it } from "vitest"
import type { DeidEngine } from "./transform"
import { buildEngine } from "./transform"
import { buildMaps, type Vault } from "./vault"
import { createChunkRestorer, transformInboundUpdate } from "./inbound"
import type { AcpUpdate } from "../acp/types"

const tok = (label: string, n: number): string => `<` + `<` + `${label}_${n}` + `>` + `>`
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

const vaultValue = "REAL-DISPLAY-VALUE-0001"
const splitValue = "SPLIT-RESTORED-VALUE-0002"

function makeVault(): Vault {
  return {
    version: 1,
    values: [
      { type: "id", value: vaultValue, token: tok("ID", 1), placeholder: ph("a1b2c3d4") },
      { type: "id", value: splitValue, token: tok("SPLIT", 2), placeholder: ph("abc123") },
    ],
  }
}

function makeEngine(): DeidEngine {
  return buildEngine(buildMaps(makeVault()), [])
}

function messageChunk(text: string): AcpUpdate {
  return {
    sessionId: "s1",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  }
}

function thoughtChunk(text: string): AcpUpdate {
  return {
    sessionId: "s1",
    update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
  }
}

describe("transformInboundUpdate", () => {
  it("restores placeholders in agent_message_chunk and agent_thought_chunk text (canonical case)", () => {
    const engine = makeEngine()
    const out = transformInboundUpdate(engine, messageChunk(`see ${tok("ID", 1)} here`))
    expect(out).not.toBe(messageChunk(`see ${tok("ID", 1)} here`))
    expect(out.update.content).toEqual({ type: "text", text: `see ${vaultValue} here` })
    const thought = transformInboundUpdate(engine, thoughtChunk(`say ${ph("a1b2c3d4")} now`))
    expect(thought.update.content).toEqual({ type: "text", text: `say ${vaultValue} now` })
  })

  it("restores tool_call title and tool_call_update rawOutput display text", () => {
    const engine = makeEngine()
    const call = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        title: `run ${tok("ID", 1)}`,
        content: [{ type: "text", text: `log ${ph("a1b2c3d4")}` }],
        output: `done ${tok("ID", 1)}`,
      },
    }
    const out = transformInboundUpdate(engine, call)
    expect(out.update.title).toBe(`run ${vaultValue}`)
    expect(out.update.content).toEqual([{ type: "text", text: `log ${vaultValue}` }])
    expect(out.update.output).toBe(`done ${vaultValue}`)

    const update = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        rawOutput: `stream ${ph("a1b2c3d4")} end`,
      },
    }
    const out2 = transformInboundUpdate(engine, update)
    expect(out2.update.rawOutput).toBe(`stream ${vaultValue} end`)
  })

  it("restores masked paths and strings in tool_call rawInput without mutating the input", () => {
    const engine = makeEngine()
    const call = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        rawInput: {
          Path: `/home/x/${ph("a1b2c3d4")}/file.txt`,
          Content: `body ${tok("ID", 1)}`,
          Flags: { Target: ph("abc123"), Count: 3 },
          Items: [`one ${tok("ID", 1)}`, 42],
        },
      },
    }
    const out = transformInboundUpdate(engine, call)
    const rawInput = out.update.rawInput as Record<string, unknown>
    expect(rawInput.Path).toBe(`/home/x/${vaultValue}/file.txt`)
    expect(rawInput.Content).toBe(`body ${vaultValue}`)
    expect(rawInput.Flags).toEqual({ Target: splitValue, Count: 3 })
    expect(rawInput.Items).toEqual([`one ${vaultValue}`, 42])
    // No input mutation: the original still carries the masked shapes.
    const original = call.update.rawInput as Record<string, unknown>
    expect(original.Path).toBe(`/home/x/${ph("a1b2c3d4")}/file.txt`)
    expect(original.Content).toBe(`body ${tok("ID", 1)}`)
    expect((original.Flags as Record<string, unknown>).Target).toBe(ph("abc123"))
  })

  it("returns the tool_call reference unchanged when rawInput has no masked shapes", () => {
    const engine = makeEngine()
    const call = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        rawInput: { CommandLine: "echo hi" },
      },
    }
    expect(transformInboundUpdate(engine, call)).toBe(call)
  })

  it("never touches non-display fields and returns the same reference when nothing matched", () => {
    const engine = makeEngine()
    const untouched = {
      sessionId: "s1",
      update: { sessionUpdate: "usage_update", used: 10, size: 100 },
    }
    expect(transformInboundUpdate(engine, untouched)).toBe(untouched)

    const clean = {
      sessionId: "s1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "plain text, no shapes" },
        status: "streaming",
      },
    }
    expect(transformInboundUpdate(engine, clean)).toBe(clean)
    expect(transformInboundUpdate(engine, clean).update.content).toBe(clean.update.content)
  })

  it("returns the masked (original) update when restore throws (degrade, never fabricate)", () => {
    const boom: DeidEngine = {
      pseudonymize: (_s: string): string => _s,
      restore: (_s: string): string => { throw new Error("restore down") },
      restoreShape: (_s: string): string => _s,
      hasUnknownTokens: (_s: string): boolean => false,
      findValueSpans: () => [],
    }
    const original = messageChunk(`see ${tok("ID", 1)} here`)
    const out = transformInboundUpdate(boom, original)
    expect(out).toBe(original)
    expect(out.update.content).toEqual({ type: "text", text: `see ${tok("ID", 1)} here` })
  })

  it("leaves permission-shaped server requests alone: only sessionUpdate payloads pass through", () => {
    const engine = makeEngine()
    const request = {
      sessionId: "s1",
      update: { jsonrpc: "2.0", method: "server.request", params: { tool: "echo" } },
    }
    expect(transformInboundUpdate(engine, request)).toBe(request)
  })
})

describe("createChunkRestorer", () => {
  it("buffers a placeholder split across two chunks: 'see \u00a7ab' + 'c123\u00a7 now' restores fully after flush", () => {
    const engine = makeEngine()
    const restoreText = (s: string): string => engine.restore(s, true)
    const restorer = createChunkRestorer(restoreText)
    const first = restorer.push("see \u00a7ab")
    const second = restorer.push("c123\u00a7 now")
    const tail = restorer.flush()
    expect(first + second + tail).toBe(`see ${splitValue} now`)
  })
})
