// Purpose: Tests for `RoundTripToolCatalog` and `createRoundTripSessionToolAdapter`:
// catalog normalization of `event.tools` (MCP namespace derivation), model-tool
// refresh, session-scoped vs global snapshot fallbacks, copy semantics, allowlist
// compatibility, and `SessionToolAPI` delegation to the coordinator.

import { describe, expect, it, vi, beforeEach } from "vitest"
import type { AcpTurnHandle, AcpTurnOutcome } from "../runtime"
import type { AcpV3StreamAdapter } from "./stream-adapter"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import { filterExposedTools } from "../../expose/allowlist"
import { RoundTripCoordinator } from "./round-trip-coordinator"
import { RoundTripToolCatalog, createRoundTripSessionToolAdapter } from "./round-trip-adapter"

function toolResultPrompt(calls: Array<{ callID: string; output: LanguageModelV3ToolResultOutput }>): LanguageModelV3Prompt {
  return [
    { role: "user", content: [{ type: "text", text: "resume" }] },
    ...calls.map(({ callID, output }) => ({
      role: "tool" as const,
      content: [{ type: "tool-result" as const, toolCallId: callID, toolName: "shell", output }],
    })),
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("RoundTripToolCatalog", () => {
  it("recordContextTools normalizes event.tools into SessionToolDefinition[] with MCP namespaces", () => {
    const catalog = new RoundTripToolCatalog()
    catalog.recordContextTools("s1", {
      shell: { description: "Run a command", input: { type: "object" } },
      worktree_worktree_status: { description: "status", input: {} },
      "mcp__fs__read": { description: "read file", input: {} },
      skill: { description: "a skill", input: {} },
    })

    expect(catalog.definitions("s1")).toEqual([
      { id: "shell", name: "shell", namespace: undefined, description: "Run a command", inputSchema: { type: "object" } },
      { id: "worktree_worktree_status", name: "worktree_status", namespace: "worktree", description: "status", inputSchema: {} },
      { id: "mcp__fs__read", name: "fs__read", namespace: "mcp", description: "read file", inputSchema: {} },
      { id: "skill", name: "skill", namespace: undefined, description: "a skill", inputSchema: {} },
    ])
  })

  it("recordModelTools refreshes function tools only and upserts by id", () => {
    const catalog = new RoundTripToolCatalog()
    catalog.recordModelTools("s1", [
      { type: "function", name: "read_file", description: "read a file", inputSchema: { type: "object" } },
      { type: "provider", id: "google.something", name: "something", args: {} },
    ])
    expect(catalog.definitions("s1")).toEqual([
      { id: "read_file", name: "read_file", namespace: undefined, description: "read a file", inputSchema: { type: "object" } },
    ])
  })

  it("definitions returns a copy and falls back to the most recent global snapshot", () => {
    const catalog = new RoundTripToolCatalog()
    expect(catalog.definitions("missing")).toEqual([])

    catalog.recordContextTools("s1", { shell: { description: "d", input: {} } })
    const defs = catalog.definitions("s1")
    defs.push({ id: "evil", name: "evil", description: "", inputSchema: {} })
    expect(catalog.definitions("s1")).toHaveLength(1)

    expect(catalog.definitions("other")).toEqual([
      { id: "shell", name: "shell", namespace: undefined, description: "d", inputSchema: {} },
    ])
  })

  it("clearSession drops the session snapshot while keeping the global fallback", () => {
    const catalog = new RoundTripToolCatalog()
    catalog.recordContextTools("s1", { shell: { description: "d", input: {} } })
    catalog.clearSession("s1")
    expect(catalog.definitions("s1")).toEqual([
      { id: "shell", name: "shell", namespace: undefined, description: "d", inputSchema: {} },
    ])
  })
})

describe("filterExposedTools compatibility", () => {
  it("matches shell, subagent, and skill and excludes hard-denylisted tools", () => {
    const catalog = new RoundTripToolCatalog()
    catalog.recordContextTools("s1", {
      shell: { description: "sh", input: {} },
      subagent: { description: "sa", input: {} },
      skill: { description: "sk", input: {} },
      read: { description: "rd", input: {} },
      write: { description: "wr", input: {} },
      execute: { description: "ex", input: {} },
    })

    const exposed = filterExposedTools(catalog.definitions("s1"), ["preset:coding"])
    const ids = exposed.map((tool) => tool.id)
    expect(ids).toContain("shell")
    expect(ids).toContain("subagent")
    expect(ids).toContain("skill")
    expect(ids).not.toContain("read")
    expect(ids).not.toContain("write")
    expect(ids).not.toContain("execute")
  })
})

describe("createRoundTripSessionToolAdapter", () => {
  it("definitions delegates to the catalog", async () => {
    const catalog = new RoundTripToolCatalog()
    catalog.recordContextTools("s1", { shell: { description: "d", input: {} } })
    const coordinator = { suspendCall: vi.fn() } as unknown as RoundTripCoordinator
    const adapter = createRoundTripSessionToolAdapter({ catalog, coordinator })

    await expect(adapter.definitions()).resolves.toEqual([
      { id: "shell", name: "shell", namespace: undefined, description: "d", inputSchema: {} },
    ])
    expect(coordinator.suspendCall).not.toHaveBeenCalled()
  })

  it("execute delegates to coordinator.suspendCall and generates a callID when omitted", async () => {
    const suspendCall = vi.fn().mockResolvedValue({ status: "completed", callID: "generated", content: [], output: undefined })
    const coordinator = { suspendCall } as unknown as RoundTripCoordinator
    const adapter = createRoundTripSessionToolAdapter({
      catalog: ({} as unknown as RoundTripToolCatalog),
      coordinator,
    })

    const result = await adapter.execute({ sessionID: "s1", tool: "shell", input: { command: "x" } })

    expect(suspendCall).toHaveBeenCalledTimes(1)
    expect(suspendCall).toHaveBeenCalledWith("s1", {
      callID: expect.any(String),
      tool: "shell",
      input: { command: "x" },
    })
    expect(typeof suspendCall.mock.calls[0]![1]!.callID).toBe("string")
    expect(result).toEqual({ status: "completed", callID: "generated", content: [], output: undefined })
  })

  it("execute passes a provided callID through unchanged", async () => {
    const suspendCall = vi.fn().mockResolvedValue({ status: "completed", callID: "call-1", content: [], output: undefined })
    const coordinator = { suspendCall } as unknown as RoundTripCoordinator
    const adapter = createRoundTripSessionToolAdapter({
      catalog: ({} as unknown as RoundTripToolCatalog),
      coordinator,
    })

    const result = await adapter.execute({ sessionID: "s1", tool: "shell", input: {}, callID: "call-1" })

    expect(suspendCall).toHaveBeenCalledWith("s1", { callID: "call-1", tool: "shell", input: {} })
    expect(result).toEqual({ status: "completed", callID: "call-1", content: [], output: undefined })
  })

  it("execute returns the suspended result end to end through a registered turn", async () => {
    const coordinator = new RoundTripCoordinator({ coalesceMs: 5 })
    const streamAdapter = {
      emitRoundTripToolCalls: vi.fn(),
      attachNextStream: vi.fn(() => new ReadableStream<LanguageModelV3Prompt[number]>( { start() {} } )),
    } as unknown as AcpV3StreamAdapter
    const handle: AcpTurnHandle = { done: new Promise<AcpTurnOutcome>(() => {}), cancel: vi.fn() }
    coordinator.registerTurn({ sessionID: "s1", adapter: streamAdapter, handle, onDone: handle.done.then(() => undefined) })

    const adapter = createRoundTripSessionToolAdapter({ catalog: new RoundTripToolCatalog(), coordinator })
    const suspended = adapter.execute({ sessionID: "s1", tool: "shell", input: { command: "hi" }, callID: "bridge-1" })

    await new Promise((resolve) => setTimeout(resolve, 30))
    await coordinator.tryResume("s1", toolResultPrompt([{ callID: "bridge-1", output: { type: "text", value: "done" } }]))

    expect(await suspended).toEqual({
      status: "completed",
      callID: "bridge-1",
      content: [{ type: "text", text: "done" }],
      output: "done",
    })
  })
})
