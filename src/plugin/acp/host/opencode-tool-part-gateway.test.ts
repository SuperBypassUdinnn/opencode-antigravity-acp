// Purpose: Tests createOpencodeToolPartGateway: agy tool_call notifications reflected to OpenCode tool-part start, complete, fail, with narration fallback.
// Data & Logic Flow: reflect dispatches by status: failures call fail, completed calls start then complete with output, other statuses call start with raw input; host failure resolves false and the caller narrates.
// Key Components: createOpencodeToolPartGateway, AcpToolPartAPI, reflect, FAILURE_STATUSES, outputText, displayName helpers.

import { describe, expect, it } from "vitest"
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
) => {
  const diagnostics: Array<{ level: string; message: string }> = []
  const gateway = createOpencodeToolPartGateway({
    toolPart: api.api,
    onDiagnostic: (level, message) => {
      diagnostics.push({ level, message })
    },
  })
  return { result: gateway.reflect(observation, { openCodeSessionID: "ses_1" }), api, diagnostics }
}

describe("createOpencodeToolPartGateway", () => {
  it("starts a running part for an in-progress call with the raw input", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_1", name: "run_command", title: "echo hi", status: "in_progress", rawInput: { CommandLine: "echo hi" } },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "run_command", input: { CommandLine: "echo hi" } },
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

  it("maps an edit-family agy tool to the native edit_file name and redacts its input", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_1",
        name: "str_replace_editor",
        status: "in_progress",
        rawInput: { path: "/tmp/x", old_str: "a", new_str: "b", secret: "shh" },
      },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "edit_file", input: { path: "/tmp/x", old_str: "a", new_str: "b" } },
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

  it("runs the shell command family through run_command", async () => {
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
      name: "run_command",
      input: undefined,
    })
  })
})
