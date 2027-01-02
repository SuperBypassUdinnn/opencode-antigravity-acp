// Purpose: Tests selectToolDisplay, mapToolForDisplay, redactInput, normalizeTodoStatus, extractDiffs, toolEventMetadata for the ACP tool display layer.
// Data & Logic Flow: host tool-part capability selects native mode, otherwise narration applies; agy names map to native specs with allowlisted input fields; redacted input and diffs feed host transcript metadata.
// Key Components: selectToolDisplay, mapToolForDisplay, redactInput, normalizeTodoStatus, extractDiffs, toolEventMetadata, NativeToolSpec.

import { describe, expect, it } from "vitest"
import {
  buildDiffMetadata,
  extractDiffs,
  extractTextContent,
  formatStructuredToolFailure,
  formatStructuredToolNarration,
  mapToolForDisplay,
  normalizeTodoStatus,
  redactInput,
  resolveToolNarrationIdentity,
  selectToolDisplay,
  toolEventMetadata,
  type NativeToolSpec,
  type ResolvedToolNarrationIdentity,
  type ToolDisplayMode,
  type ToolPartCapability,
} from "./tool-display"

function gateway(): ToolPartCapability {
  return { start: async () => true, complete: async () => true, fail: async () => true }
}

describe("selectToolDisplay", () => {
  it("returns native mode and forces narration off when the capability exists, even when config says full", () => {
    const mode = selectToolDisplay({
      capability: gateway(),
      gateway: { reflect: async () => true },
      narration: "full",
    })
    expect(mode.kind).toBe("native")
    if (mode.kind === "native") expect(mode.gateway).toBeDefined()
  })

  it("returns narration mode for summary when the capability is absent", () => {
    const mode = selectToolDisplay({ capability: undefined, gateway: { reflect: async () => true }, narration: "summary" })
    expect(mode).toEqual({ kind: "narration", narration: "summary" })
  })

  it("returns narration mode for full and off when the capability is absent", () => {
    for (const narration of ["summary", "full", "off"] as const) {
      const mode = selectToolDisplay({ capability: undefined, gateway: { reflect: async () => true }, narration })
      expect(mode.kind).toBe("narration")
      if (mode.kind === "narration") {
        expect(mode.narration).toBe(narration)
      }
    }
  })
})

describe("mapToolForDisplay", () => {
  it("maps the shell command family to the native shell name and canonical command key", () => {
    expect(mapToolForDisplay("run_command")).toEqual<NativeToolSpec>({
      name: "shell",
      inputFields: [{ key: "command", aliases: ["CommandLine"] }],
    })
    expect(mapToolForDisplay("shell")).toEqual({
      name: "shell",
      inputFields: [{ key: "command", aliases: ["CommandLine"] }],
    })
  })

  it("maps the read family to the native read name with path, offset, and limit keys", () => {
    const expected = {
      name: "read",
      inputFields: [
        { key: "path", aliases: ["Path"] },
        { key: "offset", aliases: ["StartLine"] },
        { key: "limit", aliases: ["EndLine"] },
      ],
    }
    expect(mapToolForDisplay("read_file")).toEqual(expected)
    expect(mapToolForDisplay("read")).toEqual(expected)
    expect(redactInput({ Path: "/a.ts", StartLine: 100, EndLine: 150 }, expected.inputFields)).toEqual({
      path: "/a.ts",
      offset: 100,
      limit: 51,
    })
    expect(redactInput({ Path: "/a.ts", EndLine: 50 }, expected.inputFields)).toEqual({
      path: "/a.ts",
      limit: 50,
    })
    expect(redactInput({ Path: "/a.ts", StartLine: 100 }, expected.inputFields)).toEqual({
      path: "/a.ts",
      offset: 100,
    })
    expect(redactInput({ Path: "/a.ts", StartLine: 200, EndLine: 160 }, expected.inputFields)).toEqual({
      path: "/a.ts",
      offset: 200,
    })
    expect(redactInput({ Path: "/a.ts", offset: 10, limit: 25 }, expected.inputFields)).toEqual({
      path: "/a.ts",
      offset: 10,
      limit: 25,
    })
  })

  it("maps the write family to the native write name and canonical keys", () => {
    expect(mapToolForDisplay("write_file")).toEqual({
      name: "write",
      inputFields: [
        { key: "path", aliases: ["Path"] },
        { key: "content", aliases: ["Content"] },
      ],
    })
    expect(mapToolForDisplay("write")).toEqual({
      name: "write",
      inputFields: [
        { key: "path", aliases: ["Path"] },
        { key: "content", aliases: ["Content"] },
      ],
    })
  })

  it("maps the edit family to the native edit name and marks diff extraction", () => {
    const edit = {
      name: "edit",
      inputFields: [
        { key: "path", aliases: ["Path"] },
        { key: "old_str", aliases: ["OldStr", "oldText"] },
        { key: "new_str", aliases: ["NewStr", "newText"] },
      ],
      diff: true,
    }
    expect(mapToolForDisplay("edit_file")).toEqual(edit)
    expect(mapToolForDisplay("str_replace_editor")).toEqual(edit)
    expect(mapToolForDisplay("edit")).toEqual(edit)
  })

  it("maps the grep and glob families to canonical names and fields", () => {
    expect(mapToolForDisplay("grep")).toEqual({
      name: "grep",
      inputFields: [
        { key: "pattern", aliases: ["Pattern", "Query"] },
        { key: "path", aliases: ["Path"] },
      ],
    })
    expect(mapToolForDisplay("glob")).toEqual({
      name: "glob",
      inputFields: [
        { key: "pattern", aliases: ["Pattern"] },
        { key: "path", aliases: ["Path"] },
      ],
    })
  })

  it("maps the web family to canonical websearch and webfetch names", () => {
    expect(mapToolForDisplay("web_search")).toEqual({
      name: "websearch",
      inputFields: [{ key: "query", aliases: ["Query"] }],
    })
    expect(mapToolForDisplay("websearch")).toEqual({
      name: "websearch",
      inputFields: [{ key: "query", aliases: ["Query"] }],
    })
    expect(mapToolForDisplay("webfetch")).toEqual({
      name: "webfetch",
      inputFields: [{ key: "url", aliases: ["Url", "URL"] }],
    })
    expect(mapToolForDisplay("fetch")).toEqual({
      name: "webfetch",
      inputFields: [{ key: "url", aliases: ["Url", "URL"] }],
    })
    expect(mapToolForDisplay("fetch_page")).toEqual({
      name: "webfetch",
      inputFields: [{ key: "url", aliases: ["Url", "URL"] }],
    })
  })

  it("maps ask_question to the native question card with canonical questions field", () => {
    expect(mapToolForDisplay("ask_question")).toEqual({
      name: "question",
      inputFields: [{ key: "questions", aliases: ["Questions"] }],
    })
  })

  it("maps invoke_subagent to the native subagent card with agy's real fields and keeps manage_subagents named", () => {
    expect(mapToolForDisplay("invoke_subagent")).toEqual({
      name: "subagent",
      inputFields: [
        { key: "description", aliases: ["Description", "Role"] },
        { key: "agent", aliases: ["Agent", "SubagentType", "TypeName"] },
        { key: "model", aliases: ["Model"] },
        { key: "prompt", aliases: ["Prompt"] },
      ],
    })
    expect(mapToolForDisplay("manage_subagents")).toEqual({
      name: "manage_subagents",
      inputFields: [
        { key: "action", aliases: ["Action"] },
        { key: "agent_name", aliases: ["AgentName"] },
        { key: "conversation_ids", aliases: ["ConversationIds"] },
        { key: "prompt", aliases: ["Prompt"] },
      ],
    })
  })

  it("maps additional agy native aliases (search_web, read_url_content, view_file, write_to_file, replace_file_content)", () => {
    expect(mapToolForDisplay("search_web")).toEqual(mapToolForDisplay("web_search"))
    expect(mapToolForDisplay("read_url_content")).toEqual(mapToolForDisplay("webfetch"))
    expect(mapToolForDisplay("view_file")).toEqual(mapToolForDisplay("read_file"))
    expect(mapToolForDisplay("write_to_file")).toEqual(mapToolForDisplay("write_file"))
    expect(mapToolForDisplay("replace_file_content")).toEqual(mapToolForDisplay("edit_file"))
  })

  it("maps multi_replace_file_content to the native edit spec with diff extraction", () => {
    const edit = {
      name: "edit",
      inputFields: [
        { key: "path", aliases: ["Path"] },
        { key: "old_str", aliases: ["OldStr", "oldText"] },
        { key: "new_str", aliases: ["NewStr", "newText"] },
      ],
      diff: true,
    }
    expect(mapToolForDisplay("multi_replace_file_content")).toEqual(edit)
  })

  it("keeps agy-specific tools under their own names with only safe redacted fields", () => {
    expect(mapToolForDisplay("manage_task")).toEqual({
      name: "manage_task",
      inputFields: [
        { key: "action", aliases: ["Action"] },
        { key: "task_id", aliases: ["TaskId"] },
      ],
    })
    expect(redactInput({ Action: "send_input", TaskId: "t1", Input: "secret-stdin" }, mapToolForDisplay("manage_task").inputFields)).toEqual({
      action: "send_input",
      task_id: "t1",
    })

    expect(mapToolForDisplay("schedule")).toEqual({
      name: "schedule",
      inputFields: [
        { key: "duration_seconds", aliases: ["DurationSeconds"] },
        { key: "cron_expression", aliases: ["CronExpression"] },
        { key: "max_iterations", aliases: ["MaxIterations"] },
        { key: "timer_condition", aliases: ["TimerCondition"] },
        { key: "is_daemon", aliases: ["IsDaemon"] },
      ],
    })
    expect(redactInput({ DurationSeconds: 60, Prompt: "secret prompt" }, mapToolForDisplay("schedule").inputFields)).toEqual({
      duration_seconds: 60,
    })

    expect(mapToolForDisplay("define_subagent")).toEqual({
      name: "define_subagent",
      inputFields: [
        { key: "name", aliases: ["Name"] },
        { key: "description", aliases: ["Description"] },
      ],
    })
    expect(redactInput({ Name: "helper", Description: "Helper", SystemPrompt: "hidden" }, mapToolForDisplay("define_subagent").inputFields)).toEqual({
      name: "helper",
      description: "Helper",
    })

    expect(mapToolForDisplay("send_message")).toEqual({
      name: "send_message",
      inputFields: [{ key: "recipient", aliases: ["Recipient"] }],
    })
    expect(redactInput({ Recipient: "ses_1", Message: "private body" }, mapToolForDisplay("send_message").inputFields)).toEqual({
      recipient: "ses_1",
    })

    expect(mapToolForDisplay("list_resources")).toEqual({
      name: "list_resources",
      inputFields: [{ key: "server", aliases: ["ServerName"] }],
    })
    expect(mapToolForDisplay("read_resource")).toEqual({
      name: "read_resource",
      inputFields: [
        { key: "server", aliases: ["ServerName"] },
        { key: "uri", aliases: ["Uri"] },
      ],
    })
    expect(mapToolForDisplay("run_workflow")).toEqual({
      name: "run_workflow",
      inputFields: [
        { key: "description", aliases: ["Description"] },
        { key: "script_path", aliases: ["ScriptPath"] },
        { key: "cwd", aliases: ["Cwd"] },
      ],
    })
    expect(redactInput({ Description: "fan out", Script: "print(1)", Args: { secret: 1 } }, mapToolForDisplay("run_workflow").inputFields)).toEqual({
      description: "fan out",
    })
    expect(mapToolForDisplay("swarm")).toEqual({
      name: "swarm",
      inputFields: [
        { key: "action", aliases: ["Action"] },
        { key: "name", aliases: ["Name"] },
        { key: "model", aliases: ["Model"] },
        { key: "workspace", aliases: ["Workspace"] },
        { key: "title", aliases: ["Title"] },
      ],
    })
    expect(redactInput({ Action: "add", Name: "worker", Brief: "hidden brief" }, mapToolForDisplay("swarm").inputFields)).toEqual({
      action: "add",
      name: "worker",
    })
  })

  it("maps update_steps to the native todowrite card accepting steps and Todos", () => {
    expect(mapToolForDisplay("update_steps")).toEqual({
      name: "todowrite",
      inputFields: [{ key: "todos", aliases: ["steps", "Steps", "Todos"] }],
      todo: true,
    })
  })

  it("maps call_mcp_tool to canonical server, tool, and arguments fields", () => {
    expect(mapToolForDisplay("call_mcp_tool")).toEqual({
      name: "call_mcp_tool",
      inputFields: [
        { key: "server", aliases: ["ServerName"] },
        { key: "tool", aliases: ["ToolName"] },
        { key: "arguments", aliases: ["Arguments"] },
      ],
    })
  })

  it("maps the todo family to the native todowrite name and flags status normalization", () => {
    expect(mapToolForDisplay("todo")).toEqual({
      name: "todowrite",
      inputFields: [{ key: "todos", aliases: ["Todos"] }],
      todo: true,
    })
    expect(mapToolForDisplay("todowrite")).toEqual({
      name: "todowrite",
      inputFields: [{ key: "todos", aliases: ["Todos"] }],
      todo: true,
    })
  })

  it("keeps an unmapped name with all input redacted so it cannot collide with a native tool", () => {
    const spec = mapToolForDisplay("fiddle_sticks")
    expect(spec.name).toBe("fiddle_sticks")
    expect(spec.inputFields).toEqual([])
    expect(spec.diff).toBeUndefined()
    expect(spec.todo).toBeUndefined()
  })

  it("never remaps an unmapped name onto a native name it does not implement", () => {
    const nativeNames = new Set([
      "shell",
      "read",
      "write",
      "edit",
      "grep",
      "glob",
      "webfetch",
      "websearch",
      "subagent",
      "execute",
      "patch",
      "todowrite",
      "question",
      "skill",
    ])
    for (const name of ["fiddle_sticks", "run_command_v2", "my_custom_tool"]) {
      expect(nativeNames.has(mapToolForDisplay(name).name)).toBe(false)
    }
  })

  it("uses the ACP kind as a disambiguating fallback for unrecorded names", () => {
    expect(mapToolForDisplay("run", "shell")).toEqual({
      name: "shell",
      inputFields: [],
    })
    expect(mapToolForDisplay("search", "web_search")).toEqual({
      name: "websearch",
      inputFields: [],
    })
  })
})

describe("redactInput", () => {
  it("maps allowlisted raw fields to canonical keys and drops everything else", () => {
    expect(
      redactInput({ CommandLine: "echo hi", Secret: "shh", Extra: 1 }, [
        { key: "command", aliases: ["CommandLine"] },
      ]),
    ).toEqual({ command: "echo hi" })
  })

  it("accepts canonical lowercase fields as well as PascalCase aliases", () => {
    expect(
      redactInput(
        { path: "/tmp/x", content: "hello", token: "secret" },
        [
          { key: "path", aliases: ["Path"] },
          { key: "content", aliases: ["Content"] },
        ],
      ),
    ).toEqual({ path: "/tmp/x", content: "hello" })
  })

  it("returns undefined when no allowlisted field is present", () => {
    expect(redactInput({ Secret: "shh" }, [{ key: "command", aliases: ["CommandLine"] }])).toBeUndefined()
  })

  it("returns undefined for undefined input", () => {
    expect(redactInput(undefined, [{ key: "command", aliases: ["CommandLine"] }])).toBeUndefined()
  })

  it("preserves server, tool, and small arguments for call_mcp_tool while redacting unknown fields", () => {
    const spec = mapToolForDisplay("call_mcp_tool")
    expect(
      redactInput(
        {
          ServerName: "codegraph",
          ToolName: "codegraph_explore",
          Arguments: { query: "find foo" },
          Secret: "shh",
          Extra: 42,
        },
        spec.inputFields,
      ),
    ).toEqual({
      server: "codegraph",
      tool: "codegraph_explore",
      arguments: { query: "find foo" },
    })
  })

  it("bounds oversized call_mcp_tool arguments with an ellipsis and handles unserializable values", () => {
    const spec = mapToolForDisplay("call_mcp_tool")
    const large = redactInput(
      {
        ServerName: "codegraph",
        ToolName: "codegraph_explore",
        Arguments: { query: "a".repeat(4000) },
      },
      spec.inputFields,
    )
    expect(large?.server).toBe("codegraph")
    expect(large?.tool).toBe("codegraph_explore")
    expect(typeof large?.arguments).toBe("string")
    const truncated = large?.arguments as string
    expect(truncated.length).toBeLessThanOrEqual(2048)
    expect(truncated.endsWith("…")).toBe(true)

    const circular: Record<string, unknown> = {}
    circular.self = circular
    const circularResult = redactInput(
      {
        ServerName: "codegraph",
        ToolName: "codegraph_explore",
        Arguments: circular,
      },
      spec.inputFields,
    )
    expect(circularResult?.arguments).toBe("[unserializable arguments]")

    const bigintResult = redactInput(
      {
        ServerName: "codegraph",
        ToolName: "codegraph_explore",
        Arguments: { value: BigInt(123) },
      },
      spec.inputFields,
    )
    expect(bigintResult?.arguments).toBe("[unserializable arguments]")
  })
})

describe("normalizeTodoStatus", () => {
  it.each([
    ["completed", "completed"],
    ["done", "completed"],
    ["finished", "completed"],
    ["in_progress", "in_progress"],
    ["in-progress", "in_progress"],
    ["started", "in_progress"],
    ["running", "in_progress"],
    ["queued", "pending"],
    ["unknown", "pending"],
    ["skipped", "cancelled"],
    ["failed", "cancelled"],
    ["cancelled", "cancelled"],
    ["canceled", "cancelled"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeTodoStatus(input)).toBe(expected)
  })

  it("returns undefined for undefined status", () => {
    expect(normalizeTodoStatus(undefined)).toBeUndefined()
  })
})

describe("extractTextContent", () => {
  it("extracts text from both flat and nested content chunks", () => {
    expect(
      extractTextContent([
        { type: "content", content: { type: "text", text: "line 1" } },
        { type: "text", text: "line 2" },
        { type: "content", content: { type: "image", text: "ignored" } },
      ]),
    ).toEqual(["line 1", "line 2"])
  })

  it("returns an empty list when there is no content", () => {
    expect(extractTextContent(undefined)).toEqual([])
    expect(extractTextContent([])).toEqual([])
  })
})

describe("extractDiffs", () => {
  it("extracts text diff blocks from flat and nested content", () => {
    expect(extractDiffs([{ type: "text", text: "- old\n+ new" }])).toEqual(["- old\n+ new"])
    expect(
      extractDiffs([{ type: "content", content: { type: "text", text: "- old\n+ new" } }]),
    ).toEqual(["- old\n+ new"])
  })

  it("returns undefined when there is no content", () => {
    expect(extractDiffs(undefined)).toBeUndefined()
    expect(extractDiffs([])).toBeUndefined()
  })
})

describe("toolEventMetadata", () => {
  it("carries only the mapped name, status, and canonical redacted input", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_1",
      name: "write_file",
      title: "write config",
      status: "completed",
      rawInput: { Path: "/tmp/x", Content: "hello", Token: "secret" },
    })
    expect(spec).toEqual({
      name: "write",
      status: "completed",
      input: { path: "/tmp/x", content: "hello" },
    })
  })

  it("omits raw input for unmapped tools (collision avoidance)", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_1",
      name: "fiddle_sticks",
      status: "completed",
      rawInput: { path: "/tmp/x", secret: "shh" },
    })
    expect(spec).toEqual({ name: "fiddle_sticks", status: "completed" })
  })

  it("includes extracted diffs for edit-family tools", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_1",
      name: "edit_file",
      status: "in_progress",
      rawInput: { Path: "/tmp/x" },
      content: [{ type: "content", content: { type: "text", text: "- old\n+ new" } }],
    })
    expect(spec.diffs).toEqual(["- old\n+ new"])
  })

  it("maps an invoke_subagent call's agy Role/TypeName/Model/Prompt input to the subagent card", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_sub",
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: { Model: "inherit", Prompt: "Reply with exactly ALPHA", Role: "alpha", TypeName: "self" },
    })
    expect(spec).toEqual({
      name: "subagent",
      status: "in_progress",
      input: {
        description: "alpha",
        agent: "self",
        model: "inherit",
        prompt: "Reply with exactly ALPHA",
      },
    })
  })

  it("defaults the status to in_progress and the name to tool", () => {
    expect(toolEventMetadata({ toolCallId: "call_1" })).toEqual({ name: "tool", status: "in_progress" })
  })
})

describe("buildDiffMetadata", () => {
  it("builds a minimal update patch with true counts for a modified file", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_1",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/a.ts", oldText: "alpha\nbeta\n", newText: "alpha\ngamma\ndelta\n" }],
    })
    expect(meta).toEqual({
      files: [
        {
          type: "update",
          relativePath: "src/a.ts",
          filePath: "src/a.ts",
          patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n alpha\n-beta\n+gamma\n+delta",
          additions: 2,
          deletions: 1,
        },
      ],
    })
  })

  it("emits separate minimal hunks with context for distant changes", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `l${i + 1}`)
    const oldText = lines.join("\n") + "\n"
    const newText = oldText.replace("l2", "CHANGED-2").replace("l25", "CHANGED-25")
    const meta = buildDiffMetadata({
      toolCallId: "call_h",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/h.ts", oldText, newText }],
    })
    const patch = meta?.files[0]?.patch ?? ""
    expect(patch).toContain("@@ -1,5 +1,5 @@")
    expect(patch).toContain("@@ -22,7 +22,7 @@")
    expect(patch).toContain("-l2")
    expect(patch).toContain("+CHANGED-2")
    expect(patch).toContain("-l25")
    expect(patch).toContain("+CHANGED-25")
    expect(meta?.files[0]?.additions).toBe(2)
    expect(meta?.files[0]?.deletions).toBe(2)
  })

  it("renders a zero-count new-side header for an emptied file", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_del",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/gone.ts", oldText: "one\ntwo\n", newText: "" }],
    })
    expect(meta?.files[0]).toEqual({
      type: "update",
      relativePath: "src/gone.ts",
      filePath: "src/gone.ts",
      patch: "--- a/src/gone.ts\n+++ b/src/gone.ts\n@@ -1,2 +0,0 @@\n-one\n-two",
      additions: 0,
      deletions: 2,
    })
  })

  it("merges nearby changes into one hunk like git diff -U3", () => {
    const oldText = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9", "l10"].join("\n") + "\n"
    const newText = oldText.replace("l2", "CHANGED-2").replace("l9", "CHANGED-9")
    const meta = buildDiffMetadata({
      toolCallId: "call_merge",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/m.ts", oldText, newText }],
    })
    const patch = meta?.files[0]?.patch ?? ""
    expect(patch).toContain("@@ -1,10 +1,10 @@")
    expect(patch).toContain("-l2")
    expect(patch).toContain("+CHANGED-9")
    expect(meta?.files[0]?.additions).toBe(2)
    expect(meta?.files[0]?.deletions).toBe(2)
  })

  it("renders a minimal context-bounded hunk for a 1-line edit in a 2,100-line file", () => {
    const big = Array.from({ length: 2100 }, (_, i) => `line-${i}`).join("\n") + "\n"
    const newText = big.replace("line-0", "CHANGED")
    const meta = buildDiffMetadata({
      toolCallId: "call_big",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/big.ts", oldText: big, newText }],
    })
    const patch = meta?.files[0]?.patch ?? ""
    expect(patch).toContain("@@ -1,4 +1,4 @@")
    expect(patch).toContain("-line-0")
    expect(patch).toContain("+CHANGED")
    expect(patch).not.toContain("@@ -1,2100 +1,2100 @@")
    expect(meta?.files[0]?.additions).toBe(1)
    expect(meta?.files[0]?.deletions).toBe(1)
  })

  it("renders two separate minimal hunks for two distant edits in a 5,000-line file", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line-${i}`)
    const oldText = lines.join("\n") + "\n"
    let newText = oldText.replace("line-9", "CHANGED-10")
    newText = newText.replace("line-4989", "CHANGED-4990")
    const meta = buildDiffMetadata({
      toolCallId: "call_distant",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/distant.ts", oldText, newText }],
    })
    const patch = meta?.files[0]?.patch ?? ""
    expect(patch).toContain("@@ -7,7 +7,7 @@")
    expect(patch).toContain("@@ -4987,7 +4987,7 @@")
    expect(patch).toContain("-line-9")
    expect(patch).toContain("+CHANGED-10")
    expect(patch).toContain("-line-4989")
    expect(patch).toContain("+CHANGED-4990")
    expect(meta?.files[0]?.additions).toBe(2)
    expect(meta?.files[0]?.deletions).toBe(2)
  })

  it("does not rewrite unchanged shifted lines when inserting a block near the top of a large file", () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `line-${i}`)
    const oldText = lines.join("\n") + "\n"
    const newText = [`line-0`, `line-1`, `INSERTED-A`, `INSERTED-B`, ...lines.slice(2)].join("\n") + "\n"
    const meta = buildDiffMetadata({
      toolCallId: "call_shift",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/shift.ts", oldText, newText }],
    })
    const patch = meta?.files[0]?.patch ?? ""
    expect(patch).toContain("@@ -1,5 +1,7 @@")
    expect(patch).toContain("+INSERTED-A")
    expect(patch).toContain("+INSERTED-B")
    expect(patch).not.toContain("-line-2")
    expect(patch).not.toContain(" line-2499")
    expect(meta?.files[0]?.additions).toBe(2)
    expect(meta?.files[0]?.deletions).toBe(0)
  })

  it("falls back to a bounded whole-file single hunk when the edit distance exceeds MYERS_MAX_EDIT_DISTANCE", () => {
    const oldLines = Array.from({ length: 3000 }, (_, i) => `line-${i}`)
    const newLines = Array.from({ length: 3000 }, (_, i) => `other-${i}`)
    const meta = buildDiffMetadata({
      toolCallId: "call_massive",
      name: "edit_file",
      status: "completed",
      content: [
        { type: "diff", path: "src/massive.ts", oldText: oldLines.join("\n") + "\n", newText: newLines.join("\n") + "\n" },
      ],
    })
    const patch = meta?.files[0]?.patch ?? ""
    expect(meta).toBeDefined()
    expect(patch).toContain("@@ -1,3000 +1,3000 @@")
    expect(patch).toContain("-line-0")
    expect(patch).toContain("+other-0")
    expect(patch).not.toContain("@@ -1,6000 +1,6000 @@")
    expect(meta?.files[0]?.additions).toBe(3000)
    expect(meta?.files[0]?.deletions).toBe(3000)
  })

  it("returns undefined for identical texts even above the line bound", () => {
    const big = Array.from({ length: 2100 }, (_, i) => `line-${i}`).join("\n") + "\n"
    expect(
      buildDiffMetadata({
        toolCallId: "call_bigsame",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/same-big.ts", oldText: big, newText: big }],
      }),
    ).toBeUndefined()
  })

  it("returns undefined for identical texts", () => {
    expect(
      buildDiffMetadata({
        toolCallId: "call_same",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/same.ts", oldText: "a\nb\n", newText: "a\nb\n" }],
      }),
    ).toBeUndefined()
  })

  it("builds an add unified patch when oldText is absent", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_2",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/b.ts", newText: "one\n" }],
    })
    expect(meta).toEqual({
      files: [
        {
          type: "add",
          relativePath: "src/b.ts",
          filePath: "src/b.ts",
          patch: "--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1,1 @@\n+one",
          additions: 1,
          deletions: 0,
        },
      ],
    })
  })

  it("returns undefined when there are no diff blocks or no path", () => {
    expect(buildDiffMetadata({ toolCallId: "call_3", name: "edit_file", status: "completed" })).toBeUndefined()
    expect(
      buildDiffMetadata({
        toolCallId: "call_4",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", oldText: "a\n", newText: "b\n" }],
      }),
    ).toBeUndefined()
    expect(
      buildDiffMetadata({
        toolCallId: "call_5",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/c.ts" }],
      }),
    ).toBeUndefined()
  })

  it("falls back to the raw input path when the diff block has none", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_7",
      name: "edit_file",
      status: "completed",
      rawInput: { path: "src/from-input.ts", old_str: "a", new_str: "b" },
      content: [{ type: "diff", oldText: "a\n", newText: "b\n" }],
    })
    expect(meta?.files[0]).toMatchObject({
      type: "update",
      relativePath: "src/from-input.ts",
      additions: 1,
      deletions: 1,
    })
  })

  it("relativizes an absolute diff path against the workspace root", () => {
    const meta = buildDiffMetadata(
      {
        toolCallId: "call_abs",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "/repo/src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      { workspaceRoot: "/repo" },
    )
    expect(meta?.files[0]).toMatchObject({
      type: "update",
      relativePath: "src/a.ts",
      filePath: "src/a.ts",
    })
    expect(String(meta?.files[0]?.patch)).toContain("--- a/src/a.ts")
    expect(String(meta?.files[0]?.patch)).not.toContain("/repo")
  })

  it("keeps a path outside the workspace root absolute", () => {
    const meta = buildDiffMetadata(
      {
        toolCallId: "call_outside",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "/elsewhere/src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      { workspaceRoot: "/repo" },
    )
    expect(meta?.files[0]).toMatchObject({
      type: "update",
      relativePath: "/elsewhere/src/a.ts",
      filePath: "/elsewhere/src/a.ts",
    })
  })

  it("falls back to agy's PascalCase raw input Path when the diff block has none", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_7b",
      name: "edit_file",
      status: "completed",
      rawInput: { Path: "src/from-agy.ts" },
      content: [{ type: "diff", oldText: "a\n", newText: "b\n" }],
    })
    expect(meta?.files[0]).toMatchObject({
      type: "update",
      relativePath: "src/from-agy.ts",
      additions: 1,
      deletions: 1,
    })
  })

  it("uses zero-start hunk ranges when a diff side is empty", () => {
    const emptied = buildDiffMetadata({
      toolCallId: "call_8",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/c.ts", oldText: "a\n" }],
    })
    expect(emptied?.files[0]?.patch).toContain("@@ -1,1 +0,0 @@")
    expect(emptied?.files[0]).toMatchObject({ type: "update", additions: 0, deletions: 1 })
    const emptyAdd = buildDiffMetadata({
      toolCallId: "call_9",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/d.ts", newText: "" }],
    })
    expect(emptyAdd?.files[0]?.patch).toContain("@@ -0,0 +0,0 @@")
    expect(emptyAdd?.files[0]).toMatchObject({ type: "add", additions: 0, deletions: 0 })
  })

  it("preserves content order for multiple diff blocks", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_6",
      name: "edit_file",
      status: "completed",
      content: [
        { type: "diff", path: "src/first.ts", oldText: "a", newText: "b" },
        { type: "diff", path: "src/second.ts", newText: "c" },
      ],
    })
    expect(meta?.files.map((f) => [f.relativePath, f.type])).toEqual([
      ["src/first.ts", "update"],
      ["src/second.ts", "add"],
    ])
  })
})

describe("resolveToolNarrationIdentity", () => {
  function identity(observation: Parameters<typeof resolveToolNarrationIdentity>[0]): ResolvedToolNarrationIdentity {
    return resolveToolNarrationIdentity(observation)
  }

  it("resolves write_file sharing the generic File title to a distinct write target", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "write_file",
      title: "File ../../tmp/dummy.txt",
      status: "completed",
      rawInput: { Path: "../../tmp/dummy.txt", Content: "hello" },
    })
    expect(resolved.canonicalName).toBe("write")
    expect(resolved.target).toBe("../../tmp/dummy.txt")
    expect(resolved.spec.name).toBe("write")
  })

  it("resolves read_file with offset and limit to a ranged line target", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "read_file",
      title: "File ../../tmp/dummy.txt",
      rawInput: { Path: "../../tmp/dummy.txt", StartLine: 1, EndLine: 20 },
    })
    expect(resolved.canonicalName).toBe("read")
    expect(resolved.target).toBe("../../tmp/dummy.txt (L1-20)")
  })

  it("resolves read_file with offset only to an open-ended line target", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "read_file",
      title: "File ../../tmp/dummy.txt",
      rawInput: { Path: "../../tmp/dummy.txt", StartLine: 100 },
    })
    expect(resolved.target).toBe("../../tmp/dummy.txt (L100+)")
  })

  it("derives the path from the cleaned title when raw input has no path", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "read_file",
      title: "File ../../tmp/dummy.txt",
    })
    expect(resolved.canonicalName).toBe("read")
    expect(resolved.target).toBe("../../tmp/dummy.txt")
  })

  it("resolves edit_file to a distinct edit target", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "edit_file",
      title: "File ../../tmp/dummy.txt",
      rawInput: { Path: "../../tmp/dummy.txt", OldStr: "a", NewStr: "b" },
    })
    expect(resolved.canonicalName).toBe("edit")
    expect(resolved.target).toBe("../../tmp/dummy.txt")
    expect(resolved.spec.diff).toBe(true)
  })

  it("resolves shell to toolSummary, then command, then title", () => {
    expect(
      identity({ toolCallId: "c1", name: "shell", rawInput: { CommandLine: "echo hi", toolSummary: "run echo" } }),
    ).toMatchObject({ canonicalName: "shell", target: "run echo" })
    expect(identity({ toolCallId: "c1", name: "shell", rawInput: { CommandLine: "echo hi" } }).target).toBe("echo hi")
    expect(identity({ toolCallId: "c1", name: "shell", title: "my shell" }).target).toBe("my shell")
  })

  it("resolves grep and glob with pattern and optional path", () => {
    expect(
      identity({ toolCallId: "c1", name: "grep", rawInput: { Pattern: "foo", Path: "/src" } }).target,
    ).toBe(`"foo" in /src`)
    expect(identity({ toolCallId: "c1", name: "grep", rawInput: { Pattern: "foo" } }).target).toBe(`"foo"`)
    expect(identity({ toolCallId: "c1", name: "glob", rawInput: { Pattern: "*.ts" } }).target).toBe(`"*.ts"`)
  })

  it("resolves websearch and webfetch", () => {
    expect(identity({ toolCallId: "c1", name: "websearch", rawInput: { Query: "hello" } }).target).toBe(`"hello"`)
    expect(
      identity({ toolCallId: "c1", name: "webfetch", rawInput: { Url: "https://example.com" } }).target,
    ).toBe("https://example.com")
  })

  it("resolves subagent as (agent) description with fallbacks", () => {
    expect(
      identity({
        toolCallId: "c1",
        name: "invoke_subagent",
        rawInput: { Description: "desc", Agent: "agent" },
      }).target,
    ).toBe("(agent) desc")
    expect(
      identity({ toolCallId: "c1", name: "invoke_subagent", rawInput: { Description: "desc" } }).target,
    ).toBe("desc")
    expect(identity({ toolCallId: "c1", name: "invoke_subagent", rawInput: { Agent: "agent" } }).target).toBe("agent")
  })

  it("resolves call_mcp_tool as server/tool", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "call_mcp_tool",
      rawInput: { ServerName: "echo-mcp", ToolName: "echo" },
    })
    expect(resolved.canonicalName).toBe("call_mcp_tool")
    expect(resolved.target).toBe("echo-mcp/echo")
  })

  it("resolves list_resources and read_resource", () => {
    expect(identity({ toolCallId: "c1", name: "list_resources", rawInput: { ServerName: "s" } }).target).toBe("s")
    expect(
      identity({
        toolCallId: "c1",
        name: "read_resource",
        rawInput: { ServerName: "s", Uri: "u" },
      }).target,
    ).toBe("s u")
  })

  it("resolves todowrite as a bounded item count", () => {
    const resolved = identity({
      toolCallId: "c1",
      name: "todowrite",
      rawInput: { Todos: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] },
    })
    expect(resolved.canonicalName).toBe("todowrite")
    expect(resolved.target).toBe("(2 items)")
    expect(resolved.spec.todo).toBe(true)
  })

  it("resolves question as a question count", () => {
    expect(
      identity({ toolCallId: "c1", name: "ask_question", rawInput: { Questions: ["q1", "q2", "q3"] } }).target,
    ).toBe("(3 questions)")
    expect(identity({ toolCallId: "c1", name: "ask_question" }).target).toBe("")
  })

  it("resolves manage_subagents, manage_task, and swarm with action plus name", () => {
    expect(
      identity({ toolCallId: "c1", name: "manage_subagents", rawInput: { Action: "add", AgentName: "worker" } }).target,
    ).toBe("add worker")
    expect(
      identity({ toolCallId: "c1", name: "manage_task", rawInput: { Action: "send_input", TaskId: "t1" } }).target,
    ).toBe("send_input t1")
    expect(
      identity({ toolCallId: "c1", name: "swarm", rawInput: { Action: "add", Name: "worker" } }).target,
    ).toBe("add worker")
  })

  it("resolves schedule, define_subagent, send_message, and run_workflow primary args", () => {
    expect(identity({ toolCallId: "c1", name: "schedule", rawInput: { CronExpression: "0 * * * *" } }).target).toBe(
      "0 * * * *",
    )
    expect(identity({ toolCallId: "c1", name: "schedule", rawInput: { DurationSeconds: 60 } }).target).toBe("60")
    expect(identity({ toolCallId: "c1", name: "define_subagent", rawInput: { Name: "helper" } }).target).toBe("helper")
    expect(identity({ toolCallId: "c1", name: "send_message", rawInput: { Recipient: "ses_1" } }).target).toBe("ses_1")
    expect(
      identity({ toolCallId: "c1", name: "run_workflow", rawInput: { Description: "fan out", ScriptPath: "p" } }).target,
    ).toBe("fan out")
    expect(identity({ toolCallId: "c1", name: "run_workflow", rawInput: { ScriptPath: "p" } }).target).toBe("p")
  })

  it("uses the kind fallback for unrecorded names", () => {
    expect(identity({ toolCallId: "c1", name: "run", kind: "shell" })).toMatchObject({
      canonicalName: "shell",
      target: "",
    })
  })

  it("keeps unmapped tools under their raw name with a clean title or toolSummary target", () => {
    expect(identity({ toolCallId: "c1", name: "fiddle_sticks", title: "fiddle_sticks" })).toMatchObject({
      canonicalName: "fiddle_sticks",
      target: "",
    })
    expect(
      identity({
        toolCallId: "c1",
        name: "fiddle_sticks",
        title: "fiddle_sticks",
        rawInput: { toolSummary: "do the thing" },
      }).target,
    ).toBe("do the thing")
  })

  it("falls back to the title when neither name nor kind is present", () => {
    const resolved = identity({ toolCallId: "c1", title: "echo hi" })
    expect(resolved.canonicalName).toBe("echo hi")
    expect(resolved.target).toBe("")
  })
})

describe("formatStructuredToolNarration", () => {
  it("returns undefined in off mode", () => {
    expect(
      formatStructuredToolNarration({ toolCallId: "c1", name: "write_file", title: "File x.txt" }, "off"),
    ).toBeUndefined()
  })

  it("formats summary mode as action-aware line without a trailing space", () => {
    expect(
      formatStructuredToolNarration(
        { toolCallId: "c1", name: "write_file", title: "File ../../tmp/dummy.txt", rawInput: { Path: "../../tmp/dummy.txt" } },
        "summary",
      ),
    ).toBe("[tool] write ../../tmp/dummy.txt")
    expect(
      formatStructuredToolNarration(
        { toolCallId: "c1", name: "read_file", title: "File x.ts", rawInput: { Path: "x.ts", StartLine: 1, EndLine: 20 } },
        "summary",
      ),
    ).toBe("[tool] read x.ts (L1-20)")
    expect(
      formatStructuredToolNarration({ toolCallId: "c1", name: "edit_file", title: "File x.ts", rawInput: { Path: "x.ts" } }, "summary"),
    ).toBe("[tool] edit x.ts")
    expect(
      formatStructuredToolNarration({ toolCallId: "c1", name: "shell", rawInput: { CommandLine: "echo hi" } }, "summary"),
    ).toBe("[tool] shell echo hi")
    expect(
      formatStructuredToolNarration(
        { toolCallId: "c1", name: "websearch", rawInput: { Query: "hello" } },
        "summary",
      ),
    ).toBe('[tool] websearch "hello"')
    expect(
      formatStructuredToolNarration(
        { toolCallId: "c1", name: "call_mcp_tool", rawInput: { ServerName: "s", ToolName: "t" } },
        "summary",
      ),
    ).toBe("[tool] mcp s/t")
  })

  it("title-only frames render as [tool] <title> in summary mode", () => {
    expect(formatStructuredToolNarration({ toolCallId: "c1", title: "echo hi" }, "summary")).toBe("[tool] echo hi")
    expect(formatStructuredToolNarration({ toolCallId: "c1", title: "echo hi" }, "full")).toBe("[tool] echo hi")
  })

  it("formats full mode with status and no trailing space when target is empty", () => {
    expect(formatStructuredToolNarration({ toolCallId: "c1", title: "echo hi", status: "execute" }, "full")).toBe(
      "[tool] echo hi (execute)",
    )
    expect(
      formatStructuredToolNarration({ toolCallId: "c1", title: "echo hi", status: "completed" }, "full"),
    ).toBe("[tool] echo hi (completed)")
  })

  it("formats call_mcp_tool full mode with mcp action and content excerpt", () => {
    const line = formatStructuredToolNarration(
      {
        toolCallId: "c1",
        name: "call_mcp_tool",
        status: "completed",
        rawInput: { ServerName: "s", ToolName: "t" },
        content: [{ type: "text", text: "ok" }],
      },
      "full",
    )
    expect(line).toBe("[tool] mcp s/t (completed) — ok")
  })

  it("appends diff counts for edit on terminal status in full mode", () => {
    const line = formatStructuredToolNarration(
      {
        toolCallId: "c1",
        name: "edit_file",
        status: "completed",
        content: [{ type: "text", text: "- old\n+ new\n+ another" }],
      },
      "full",
    )
    expect(line).toBe("[tool] edit (completed) — +2/-1")
  })

  it("appends a todowrite checklist preview in full mode", () => {
    const line = formatStructuredToolNarration(
      {
        toolCallId: "c1",
        name: "todowrite",
        status: "completed",
        rawInput: { Todos: [{ content: "a", status: "completed" }, { content: "b", status: "pending" }] },
      },
      "full",
    )
    expect(line).toBe("[tool] todowrite (2 items) (completed) — [x] a | [ ] b")
  })

  it("appends a bounded content excerpt for shell on terminal status", () => {
    const long = "a".repeat(300)
    const line = formatStructuredToolNarration(
      {
        toolCallId: "c1",
        name: "shell",
        status: "failed",
        rawInput: { CommandLine: "cmd" },
        content: [{ type: "text", text: long }],
      },
      "full",
    )
    expect(line).toBe(`[tool] shell cmd (failed) — ${long.slice(0, 197)}...`)
    expect(line!.length).toBeLessThanOrEqual(240)
  })

  it("omits the status in full mode when status is undefined", () => {
    expect(formatStructuredToolNarration({ toolCallId: "c1", name: "write_file", rawInput: { Path: "x.ts" } }, "full")).toBe(
      "[tool] write x.ts",
    )
  })

  it("truncates summary lines longer than 100 characters", () => {
    const long = "a".repeat(200)
    const line = formatStructuredToolNarration(
      { toolCallId: "c1", name: "write_file", title: "File " + long, rawInput: { Path: long } },
      "summary",
    )
    expect(line!.length).toBe(100)
    expect(line!.endsWith("...")).toBe(true)
    expect(line!.startsWith("[tool] write ")).toBe(true)
  })

  it("retains prior identity on a sparse tool_call_update (Review Focus #1)", () => {
    const prior: ResolvedToolNarrationIdentity = {
      canonicalName: "edit",
      target: "x.ts",
      spec: mapToolForDisplay("edit_file"),
    }
    const sparse = { toolCallId: "c1", status: "completed" }
    expect(formatStructuredToolNarration(sparse, "summary", prior)).toBe("[tool] edit x.ts")
    expect(formatStructuredToolNarration(sparse, "full", prior)).toBe("[tool] edit x.ts (completed)")
  })

  it("re-resolves when the observation carries new identity fields", () => {
    const prior: ResolvedToolNarrationIdentity = {
      canonicalName: "edit",
      target: "x.ts",
      spec: mapToolForDisplay("edit_file"),
    }
    const updated = {
      toolCallId: "c1",
      name: "write_file",
      title: "File y.ts",
      rawInput: { Path: "y.ts" },
    }
    expect(formatStructuredToolNarration(updated, "summary", prior)).toBe("[tool] write y.ts")
  })
})

describe("formatStructuredToolFailure", () => {
  it("formats action-aware failure with bounded content detail", () => {
    expect(
      formatStructuredToolFailure({
        toolCallId: "c1",
        name: "write_file",
        status: "failed",
        rawInput: { Path: "x.ts" },
        content: [{ type: "text", text: "permission denied" }],
      }),
    ).toBe("[tool] write x.ts (failed) — permission denied")
  })

  it("uses mcp as the display action for call_mcp_tool failures", () => {
    expect(
      formatStructuredToolFailure({
        toolCallId: "c1",
        name: "call_mcp_tool",
        status: "failed",
        rawInput: { ServerName: "s", ToolName: "t" },
      }),
    ).toBe("[tool] mcp s/t (failed)")
  })

  it("retains prior identity on a sparse failure update", () => {
    const prior: ResolvedToolNarrationIdentity = {
      canonicalName: "edit",
      target: "x.ts",
      spec: mapToolForDisplay("edit_file"),
    }
    expect(formatStructuredToolFailure({ toolCallId: "c1", status: "failed" }, prior)).toBe("[tool] edit x.ts (failed)")
  })

  it("omits the status when undefined", () => {
    expect(
      formatStructuredToolFailure({
        toolCallId: "c1",
        name: "write_file",
        rawInput: { Path: "x.ts" },
      }),
    ).toBe("[tool] write x.ts")
  })
})
