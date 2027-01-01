// Purpose: Tests createOpencodeToolPartGateway: agy tool_call notifications reflected to OpenCode tool-part start, complete, fail, with narration fallback.
// Data & Logic Flow: reflect dispatches by status: failures call fail, completed calls start then complete with output, other statuses call start with raw input; host failure resolves false and the caller narrates.
// Key Components: createOpencodeToolPartGateway, AcpToolPartAPI, reflect, FAILURE_STATUSES, outputText, displayName helpers.

import { describe, expect, it } from "vitest"
import { createBridgedCallTracker, type BridgedCallTracker } from "../../expose/host-server"
import { createOpencodeToolPartGateway, type AcpToolPartAPI } from "./opencode-tool-part-gateway"
import type { AcpToolCallObservation } from "../ports"

function recordingAPI(): { api: AcpToolPartAPI; calls: Array<{ method: string; input: unknown }> } {
  const calls: Array<{ method: string; input: unknown }> = []
  return {
    calls,
    api: {
      start: async (input) => {
        calls.push({ method: "start", input })
        return true
      },
      complete: async (input) => {
        calls.push({ method: "complete", input })
        return true
      },
      fail: async (input) => {
        calls.push({ method: "fail", input })
        return true
      },
    },
  }
}

const reflect = (
  observation: AcpToolCallObservation,
  api = recordingAPI(),
  options?: {
    workspaceRoot?: string
    bridgedTools?: { enabled: boolean; tracker?: BridgedCallTracker }
    sessionID?: string
  },
) => {
  const diagnostics: Array<{ level: string; message: string }> = []
  const gateway = createOpencodeToolPartGateway({
    toolPart: api.api,
    onDiagnostic: (level, message) => {
      diagnostics.push({ level, message })
    },
    ...(options?.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options?.bridgedTools !== undefined ? { bridgedTools: options.bridgedTools } : {}),
  })
  return {
    result: gateway.reflect(observation, { openCodeSessionID: options?.sessionID ?? "ses_1" }),
    api,
    diagnostics,
  }
}

describe("createOpencodeToolPartGateway", () => {
  it("starts a running part for an in-progress call with canonical name and redacted input", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_1", name: "run_command", title: "echo hi", status: "in_progress", rawInput: { CommandLine: "echo hi" } },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "shell", input: { command: "echo hi" } },
      },
    ])
  })

  it("starts then completes a call whose first observation is already terminal", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      name: "run_command",
      status: "completed",
      content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }],
    }, api)
    expect(await result).toBe(true)
    expect(api.calls.map((call) => call.method)).toEqual(["start", "complete"])
    expect(api.calls[1]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_1",
      output: "line 1\nline 2",
    })
  })

  it("joins text from nested agy content blocks into the completed output", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      name: "read_file",
      status: "completed",
      rawInput: { Path: "/tmp/x" },
      content: [
        { type: "content", content: { type: "text", text: "line 1" } },
        { type: "content", content: { type: "text", text: "line 2" } },
      ],
    }, api)
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "read", input: { path: "/tmp/x" } },
      },
      {
        method: "complete",
        input: { sessionID: "ses_1", id: "call_1", output: "line 1\nline 2" },
      },
    ])
  })

  it("fails a failed call with the content text or a derived message", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      title: "echo hi",
      status: "failed",
      content: [{ type: "text", text: "Command not found" }],
    }, api)
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      { method: "fail", input: { sessionID: "ses_1", id: "call_1", message: "Command not found" } },
    ])

    const derived = recordingAPI()
    const { result: derivedResult } = reflect({ toolCallId: "call_2", title: "echo hi", status: "cancelled" }, derived)
    expect(await derivedResult).toBe(true)
    expect(derived.calls[0]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_2",
      message: "Tool call echo hi cancelled",
    })
  })

  it("refuses observations without an id and never calls the host", async () => {
    const api = recordingAPI()
    const { result, diagnostics } = reflect({ toolCallId: "", status: "completed" }, api)
    expect(await result).toBe(false)
    expect(api.calls).toEqual([])
    expect(diagnostics.some((d) => d.level === "debug")).toBe(true)
  })

  it("resolves false and logs when the host call rejects", async () => {
    const diagnostics: Array<{ level: string; message: string }> = []
    const gateway = createOpencodeToolPartGateway({
      toolPart: {
        start: async () => {
          throw new Error("No active model step in session: ses_1")
        },
        complete: async () => false,
        fail: async () => false,
      },
      onDiagnostic: (level, message) => {
        diagnostics.push({ level, message })
      },
    })
    const applied = await gateway.reflect(
      { toolCallId: "call_1", name: "run_command", status: "in_progress" },
      { openCodeSessionID: "ses_1" },
    )
    expect(applied).toBe(false)
    expect(diagnostics.some((d) => d.message.includes("falling back to narration"))).toBe(true)
  })

  it("normalizes an unknown status to a running part and a missing name to the generic tool", async () => {
    const api = recordingAPI()
    const { result } = reflect({ toolCallId: "call_1", status: "pending" }, api)
    expect(await result).toBe(true)
    expect(api.calls[0]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_1",
      name: "tool",
      input: undefined,
    })
  })

  it("maps an edit-family agy tool to the native edit name and redacts its input", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_1",
        name: "str_replace_editor",
        status: "in_progress",
        rawInput: { Path: "/tmp/x", OldStr: "a", NewStr: "b", Token: "shh" },
      },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_1",
          name: "edit",
          input: { path: "/tmp/x", old_str: "a", new_str: "b" },
        },
      },
    ])
  })

  it("keeps an unmapped agy tool under its own name with no input (collision avoidance)", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      name: "fiddle_sticks",
      status: "completed",
      rawInput: { path: "/tmp/x", secret: "shh" },
    }, api)
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "fiddle_sticks", input: undefined },
      },
      { method: "complete", input: { sessionID: "ses_1", id: "call_1", output: undefined } },
    ])
  })

  it("runs the shell command family through the native shell card", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_1", name: "shell", status: "completed", content: [{ type: "text", text: "ok" }] },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls.map((call) => call.method)).toEqual(["start", "complete"])
    expect(api.calls[0]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_1",
      name: "shell",
      input: undefined,
    })
  })

  it("attaches diff metadata when a completed edit-family call includes diff blocks", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_diff",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      api,
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    const files = (completeInput.metadata as { files: Array<Record<string, unknown>> }).files
    expect(files[0]).toMatchObject({
      type: "update",
      relativePath: "src/a.ts",
      filePath: "src/a.ts",
      additions: 1,
      deletions: 1,
    })
    expect(String(files[0]?.patch)).toContain("@@")
    expect(String(files[0]?.patch)).toContain("+new")
  })

  it("relativizes absolute diff paths against the gateway workspace root", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_diff_abs",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "/repo/src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      api,
      { workspaceRoot: "/repo" },
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    const files = (completeInput.metadata as { files: Array<Record<string, unknown>> }).files
    expect(files[0]).toMatchObject({
      type: "update",
      relativePath: "src/a.ts",
      filePath: "src/a.ts",
    })
    expect(String(files[0]?.patch)).toContain("--- a/src/a.ts")
    expect(String(files[0]?.patch)).not.toContain("/repo")
  })

  it("omits metadata when a completed edit-family call has no diff blocks", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_nodiff", name: "edit_file", status: "completed", content: [{ type: "text", text: "ok" }] },
      api,
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    expect("metadata" in completeInput).toBe(false)
  })

  it("attaches settled question input, metadata.answers, and output when ask_question completes with empty content", async () => {
    const api = recordingAPI()
    const questionState = {
      peekQuestions: () => [{ question: "Pick one" }],
      consumeAnswer: () => ({
        questions: [{ question: "Pick one" }],
        answers: [["Option A"]],
        output: "Q: Pick one\nA: Option A",
      }),
    }
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      questionState,
    })
    const applied = await gateway.reflect(
      { toolCallId: "call_q1", name: "ask_question", status: "completed", content: [] },
      { openCodeSessionID: "ses_1" },
    )
    expect(applied).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_q1",
          name: "question",
          input: { questions: [{ question: "Pick one" }] },
        },
      },
      {
        method: "complete",
        input: {
          sessionID: "ses_1",
          id: "call_q1",
          output: "Q: Pick one\nA: Option A",
          metadata: { answers: [["Option A"]] },
        },
      },
    ])
  })

  it("omits metadata.answers and output when ask_question completes without a settled answer", async () => {
    const api = recordingAPI()
    const questionState = {
      peekQuestions: () => undefined,
      consumeAnswer: () => undefined,
    }
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      questionState,
    })
    const applied = await gateway.reflect(
      { toolCallId: "call_q2", name: "ask_question", status: "completed", content: [] },
      { openCodeSessionID: "ses_1" },
    )
    expect(applied).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    expect("metadata" in completeInput).toBe(false)
    expect(completeInput.output).toBeUndefined()
  })

  it("maps update_steps array and JSON-string steps to native todowrite todos with formatted fallback output", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_steps_1",
        name: "update_steps",
        status: "completed",
        rawInput: {
          steps: JSON.stringify([
            { title: "Fix R1", status: "done" },
            { title: "Fix R2", status: "in_progress" },
            { title: "Skip optional", status: "skipped" },
            { title: "Verify suite", status: "pending" },
          ]),
        },
        content: [],
      },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_steps_1",
          name: "todowrite",
          input: {
            todos: [
              { content: "Fix R1", status: "completed" },
              { content: "Fix R2", status: "in_progress" },
              { content: "Skip optional", status: "cancelled" },
              { content: "Verify suite", status: "pending" },
            ],
          },
        },
      },
      {
        method: "complete",
        input: {
          sessionID: "ses_1",
          id: "call_steps_1",
          output: "[x] Fix R1\n[>] Fix R2\n[-] Skip optional\n[ ] Verify suite",
        },
      },
    ])
  })

  it("omits metadata for non-edit tools even if a diff block is present", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_cmd",
        name: "run_command",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      api,
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    expect("metadata" in completeInput).toBe(false)
  })

  it("renders non-bridged call_mcp_tool calls with server, tool, and arguments", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const { result } = reflect(
      {
        toolCallId: "call_mcp_1",
        name: "call_mcp_tool",
        status: "completed",
        rawInput: {
          ServerName: "codegraph",
          ToolName: "codegraph_explore",
          Arguments: { query: "find foo" },
          Secret: "drop-me",
        },
        content: [{ type: "text", text: "ok" }],
      },
      api,
      { bridgedTools: { enabled: true, tracker } },
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_mcp_1",
          name: "call_mcp_tool",
          input: {
            server: "codegraph",
            tool: "codegraph_explore",
            arguments: { query: "find foo" },
          },
        },
      },
      {
        method: "complete",
        input: {
          sessionID: "ses_1",
          id: "call_mcp_1",
          output: "ok",
        },
      },
    ])
  })

  it("suppresses non-failure bridged opencode-tools call_mcp_tool cards when enabled", async () => {
    const tracker = createBridgedCallTracker()
    for (const status of ["in_progress", "pending", "unknown_status", "completed"]) {
      const api = recordingAPI()
      const { result, diagnostics } = reflect(
        {
          toolCallId: `call_bridge_${status}`,
          name: "call_mcp_tool",
          status,
          rawInput: {
            ServerName: "opencode-tools",
            ToolName: "subagent",
            Arguments: { prompt: "do work" },
          },
        },
        api,
        { bridgedTools: { enabled: true, tracker } },
      )
      expect(await result).toBe(true)
      expect(api.calls).toEqual([])
      expect(diagnostics).toEqual([])
    }

    const canonicalApi = recordingAPI()
    const { result: canonicalResult } = reflect(
      {
        toolCallId: "call_bridge_canonical",
        name: "call_mcp_tool",
        status: "completed",
        rawInput: {
          server: "opencode-tools",
          tool: "subagent",
        },
      },
      canonicalApi,
      { bridgedTools: { enabled: true, tracker } },
    )
    expect(await canonicalResult).toBe(true)
    expect(canonicalApi.calls).toEqual([])
  })

  it("suppresses bridged call_mcp_tool failure when tracker marks it handled", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    tracker.markActive("ses_1", "subagent")
    const { result } = reflect(
      {
        toolCallId: "call_bridge_fail_handled",
        name: "call_mcp_tool",
        status: "failed",
        rawInput: {
          ServerName: "opencode-tools",
          ToolName: "subagent",
        },
        content: [{ type: "text", text: "Tool failed after bridge" }],
      },
      api,
      { bridgedTools: { enabled: true, tracker } },
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([])

    const secondApi = recordingAPI()
    const { result: secondResult } = reflect(
      {
        toolCallId: "call_bridge_fail_unhandled_after_consume",
        name: "call_mcp_tool",
        status: "failed",
        rawInput: {
          ServerName: "opencode-tools",
          ToolName: "subagent",
        },
        content: [{ type: "text", text: "Pre-bridge crash" }],
      },
      secondApi,
      { bridgedTools: { enabled: true, tracker } },
    )
    expect(await secondResult).toBe(true)
    expect(secondApi.calls).toEqual([
      {
        method: "fail",
        input: {
          sessionID: "ses_1",
          id: "call_bridge_fail_unhandled_after_consume",
          message: "Pre-bridge crash",
        },
      },
    ])
  })

  it("surfaces bridged call_mcp_tool failure when tracker does not match, is missing, or tool name is empty", async () => {
    const tracker = createBridgedCallTracker()
    tracker.markActive("ses_other", "subagent")
    tracker.markActive("ses_1", "other_tool")

    const unmatchedApi = recordingAPI()
    const { result: unmatchedResult } = reflect(
      {
        toolCallId: "call_fail_unmatched",
        name: "call_mcp_tool",
        status: "failed",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
        content: [{ type: "text", text: "proxy crashed" }],
      },
      unmatchedApi,
      { bridgedTools: { enabled: true, tracker } },
    )
    expect(await unmatchedResult).toBe(true)
    expect(unmatchedApi.calls).toEqual([
      {
        method: "fail",
        input: { sessionID: "ses_1", id: "call_fail_unmatched", message: "proxy crashed" },
      },
    ])

    const noTrackerApi = recordingAPI()
    const { result: noTrackerResult } = reflect(
      {
        toolCallId: "call_fail_no_tracker",
        name: "call_mcp_tool",
        status: "error",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
        content: [{ type: "text", text: "bridge unavailable" }],
      },
      noTrackerApi,
      { bridgedTools: { enabled: true } },
    )
    expect(await noTrackerResult).toBe(true)
    expect(noTrackerApi.calls).toEqual([
      {
        method: "fail",
        input: { sessionID: "ses_1", id: "call_fail_no_tracker", message: "bridge unavailable" },
      },
    ])

    const emptyToolApi = recordingAPI()
    const markedTracker = createBridgedCallTracker()
    markedTracker.markActive("ses_1", "subagent")
    const { result: emptyToolResult } = reflect(
      {
        toolCallId: "call_fail_empty_tool",
        name: "call_mcp_tool",
        status: "cancelled",
        rawInput: { ServerName: "opencode-tools", ToolName: "" },
        content: [{ type: "text", text: "missing inner tool" }],
      },
      emptyToolApi,
      { bridgedTools: { enabled: true, tracker: markedTracker } },
    )
    expect(await emptyToolResult).toBe(true)
    expect(emptyToolApi.calls).toEqual([
      {
        method: "fail",
        input: { sessionID: "ses_1", id: "call_fail_empty_tool", message: "missing inner tool" },
      },
    ])
  })

  it("suppresses a sparse completed update for a previously tracked bridged call", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      bridgedTools: { enabled: true, tracker },
    })
    const first = await gateway.reflect(
      {
        toolCallId: "call_sparse_1",
        name: "call_mcp_tool",
        status: "in_progress",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent", Arguments: { prompt: "do work" } },
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(first).toBe(true)
    expect(api.calls).toEqual([])

    const second = await gateway.reflect(
      { toolCallId: "call_sparse_1", status: "completed" },
      { openCodeSessionID: "ses_1" },
    )
    expect(second).toBe(true)
    expect(api.calls).toEqual([])
  })

  it("suppresses a sparse failed update when the tracker confirms the inner tool", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    tracker.markActive("ses_1", "subagent")
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      bridgedTools: { enabled: true, tracker },
    })
    await gateway.reflect(
      {
        toolCallId: "call_sparse_fail_1",
        name: "call_mcp_tool",
        status: "in_progress",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(api.calls).toEqual([])

    const result = await gateway.reflect(
      { toolCallId: "call_sparse_fail_1", status: "failed" },
      { openCodeSessionID: "ses_1" },
    )
    expect(result).toBe(true)
    expect(api.calls).toEqual([])
    // consumeHandled consumed the single priming; a repeat consumes nothing.
    expect(tracker.consumeHandled("ses_1", "subagent")).toBe(false)
  })

  it("renders a sparse failed update as toolPart.fail when the tracker does not confirm", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      bridgedTools: { enabled: true, tracker },
    })
    await gateway.reflect(
      {
        toolCallId: "call_sparse_fail_2",
        name: "call_mcp_tool",
        status: "in_progress",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(api.calls).toEqual([])

    const result = await gateway.reflect(
      {
        toolCallId: "call_sparse_fail_2",
        status: "failed",
        content: [{ type: "text", text: "pre-bridge crash" }],
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(result).toBe(true)
    expect(api.calls).toEqual([
      { method: "fail", input: { sessionID: "ses_1", id: "call_sparse_fail_2", message: "pre-bridge crash" } },
    ])
    expect(tracker.consumeHandled("ses_1", "subagent")).toBe(false)
  })

  it("clears a tracked bridged entry on terminal completed so the id renders independently afterwards", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      bridgedTools: { enabled: true, tracker },
    })
    await gateway.reflect(
      {
        toolCallId: "call_cleanup_1",
        name: "call_mcp_tool",
        status: "in_progress",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(api.calls).toEqual([])
    const completed = await gateway.reflect(
      { toolCallId: "call_cleanup_1", status: "completed" },
      { openCodeSessionID: "ses_1" },
    )
    expect(completed).toBe(true)
    expect(api.calls).toEqual([])

    const nonBridged = await gateway.reflect(
      {
        toolCallId: "call_cleanup_1",
        name: "read_file",
        status: "completed",
        content: [{ type: "text", text: "ok" }],
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(nonBridged).toBe(true)
    expect(api.calls).toEqual([
      { method: "start", input: { sessionID: "ses_1", id: "call_cleanup_1", name: "read", input: undefined } },
      { method: "complete", input: { sessionID: "ses_1", id: "call_cleanup_1", output: "ok" } },
    ])
  })

  it("renders opencode-tools call_mcp_tool normally when bridgedTools is disabled or absent", async () => {
    const tracker = createBridgedCallTracker()
    for (const bridgedTools of [undefined, { enabled: false, tracker }]) {
      const api = recordingAPI()
      const { result } = reflect(
        {
          toolCallId: "call_disabled",
          name: "call_mcp_tool",
          status: "in_progress",
          rawInput: {
            ServerName: "opencode-tools",
            ToolName: "subagent",
            Arguments: { description: "helper" },
          },
        },
        api,
        bridgedTools ? { bridgedTools } : undefined,
      )
      expect(await result).toBe(true)
      expect(api.calls).toEqual([
        {
          method: "start",
          input: {
            sessionID: "ses_1",
            id: "call_disabled",
            name: "call_mcp_tool",
            input: {
              server: "opencode-tools",
              tool: "subagent",
              arguments: { description: "helper" },
            },
          },
        },
      ])
    }
  })

  it("renders read_file on opencode-tools MCP JSON schema files as normal read parts", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const { result } = reflect(
      {
        toolCallId: "call_read_schema",
        name: "read_file",
        status: "in_progress",
        rawInput: {
          Path: "/home/user/.gemini/antigravity-cli/mcp/opencode-tools/subagent.json",
        },
      },
      api,
      { bridgedTools: { enabled: true, tracker } },
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_read_schema",
          name: "read",
          input: { path: "/home/user/.gemini/antigravity-cli/mcp/opencode-tools/subagent.json" },
        },
      },
    ])
  })

  it("falls back to rawOutput when completed content chunks are absent and prefers content when present", async () => {
    const api = recordingAPI()
    const { result: stringRes } = reflect(
      {
        toolCallId: "call_task_list",
        name: "manage_task",
        status: "completed",
        rawInput: { Action: "list" },
        rawOutput: "No background tasks are currently running.",
      },
      api,
    )
    expect(await stringRes).toBe(true)

    const { result: objRes } = reflect(
      {
        toolCallId: "call_web",
        name: "search_web",
        status: "completed",
        rawInput: { query: "opencode" },
        rawOutput: { text: "Result summary" },
      },
      api,
    )
    expect(await objRes).toBe(true)

    const { result: jsonRes } = reflect(
      {
        toolCallId: "call_json",
        name: "manage_task",
        status: "completed",
        rawOutput: { tasks: ["t1"] },
      },
      api,
    )
    expect(await jsonRes).toBe(true)

    const { result: contentWins } = reflect(
      {
        toolCallId: "call_both",
        name: "manage_task",
        status: "completed",
        content: [{ type: "text", text: "from content" }],
        rawOutput: "from rawOutput",
      },
      api,
    )
    expect(await contentWins).toBe(true)

    const { result: failRes } = reflect(
      {
        toolCallId: "call_fail_raw",
        name: "manage_task",
        status: "failed",
        rawOutput: "task not found",
      },
      api,
    )
    expect(await failRes).toBe(true)

    const completes = api.calls.filter((c) => c.method === "complete")
    expect(completes.map((c) => (c.input as { output?: string }).output)).toEqual([
      "No background tasks are currently running.",
      "Result summary",
      '{"tasks":["t1"]}',
      "from content",
    ])
    const fails = api.calls.filter((c) => c.method === "fail")
    expect(fails.map((c) => (c.input as { message?: string }).message)).toEqual(["task not found"])
  })

  it("consumes tracker entries on completed bridged calls so later pre-bridge failures surface", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      bridgedTools: { enabled: true, tracker },
    })

    tracker.markActive("ses_1", "subagent")
    await gateway.reflect(
      {
        toolCallId: "call_ok_1",
        name: "call_mcp_tool",
        status: "in_progress",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
      },
      { openCodeSessionID: "ses_1" },
    )
    await gateway.reflect(
      { toolCallId: "call_ok_1", status: "completed" },
      { openCodeSessionID: "ses_1" },
    )
    expect(api.calls).toEqual([])

    const preBridgeFail = await gateway.reflect(
      {
        toolCallId: "call_fail_2",
        name: "call_mcp_tool",
        status: "failed",
        rawInput: { ServerName: "opencode-tools", ToolName: "subagent" },
        content: [{ type: "text", text: "bridge unreachable" }],
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(preBridgeFail).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "fail",
        input: { sessionID: "ses_1", id: "call_fail_2", message: "bridge unreachable" },
      },
    ])
  })

  it("suppresses call_mcp_tool as bridged when no local capabilities are registered", async () => {
    const api = recordingAPI()
    const tracker = createBridgedCallTracker()
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      bridgedTools: { enabled: true, tracker },
    })

    const res = await gateway.reflect(
      {
        toolCallId: "call_cap_1",
        name: "call_mcp_tool",
        status: "completed",
        rawInput: { ServerName: "opencode-tools", ToolName: "local-capability", Arguments: {} },
        content: [{ type: "text", text: "23 devices" }],
      },
      { openCodeSessionID: "ses_1" },
    )
    expect(res).toBe(true)
    expect(api.calls).toEqual([])
  })
})
