// Purpose: Tests the content-free edit attribution writer: path-only records for write/edit tools, silence for others, fail-open sink errors, journal trimming.
// Data & Logic Flow: record() appends JSONL asynchronously; tests poll the journal file because appends are fire-and-forget.
// Key Components: createOpencodeEditAttributionWriter, editAttributionPaths, isEditAttributionTool.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpToolCallObservation } from "../ports"
import {
  createOpencodeEditAttributionWriter,
  editAttributionPaths,
  isEditAttributionTool,
} from "./opencode-edit-attribution"
import { mapToolForDisplay } from "../tool-display"

function writeObservation(overrides: Partial<AcpToolCallObservation> = {}): AcpToolCallObservation {
  return {
    toolCallId: "call_1",
    name: "write_file",
    status: "completed",
    rawInput: { Path: "/tmp/ws/scratch.txt", Content: "acp-write-ok\n", Overwrite: true },
    ...overrides,
  }
}

/** Waits until the file exists and `predicate` holds; append is fire-and-forget, so poll with real time to survive loaded CI runners. */
async function until(file: string, predicate: (content: string) => boolean): Promise<string> {
  for (let i = 0; i < 2000; i++) {
    if (existsSync(file)) {
      const content = readFileSync(file, "utf8")
      if (predicate(content)) return content
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`edit attribution journal never satisfied the condition: ${file}`)
}

describe("isEditAttributionTool", () => {
  it("accepts the write and edit families and rejects the rest", () => {
    expect(isEditAttributionTool("write_file")).toBe(true)
    expect(isEditAttributionTool("write")).toBe(true)
    expect(isEditAttributionTool("edit_file")).toBe(true)
    expect(isEditAttributionTool("str_replace_editor")).toBe(true)
    expect(isEditAttributionTool("edit")).toBe(true)
    expect(isEditAttributionTool("run_command")).toBe(false)
    expect(isEditAttributionTool("read_file")).toBe(false)
    expect(isEditAttributionTool("grep")).toBe(false)
    expect(isEditAttributionTool("totally_unknown_tool")).toBe(false)
    expect(isEditAttributionTool(undefined)).toBe(false)
  })
})

describe("editAttributionPaths", () => {
  it("collects the allowlisted path input field and content block paths, deduplicated", () => {
    const observation: AcpToolCallObservation = {
      toolCallId: "call_1",
      name: "edit_file",
      rawInput: { Path: "/tmp/ws/a.txt", OldStr: "old", NewStr: "new" },
      content: [
        { type: "diff", path: "/tmp/ws/a.txt", oldText: "old\n", newText: "new\n" },
        { type: "content", content: { type: "diff", path: "/tmp/ws/b.txt", newText: "b\n" } },
        { type: "text", text: "plain text is not a path" },
      ],
    }
    expect(editAttributionPaths(mapToolForDisplay("edit_file"), observation)).toEqual(["/tmp/ws/a.txt", "/tmp/ws/b.txt"])
  })

  it("reads the write spec path alias and ignores content-free fields", () => {
    const observation: AcpToolCallObservation = {
      toolCallId: "call_1",
      name: "write_file",
      rawInput: { Content: "secret text" },
      content: [{ type: "text", text: "secret text" }],
    }
    expect(editAttributionPaths(mapToolForDisplay("write_file"), observation)).toEqual([])
  })

  it("extracts nothing for specs without a path field", () => {
    const observation: AcpToolCallObservation = {
      toolCallId: "call_1",
      name: "run_command",
      rawInput: { CommandLine: "echo hi" },
    }
    expect(editAttributionPaths(mapToolForDisplay("run_command"), observation)).toEqual([])
    expect(editAttributionPaths(mapToolForDisplay("read_file"), observation)).toEqual([])
  })
})

describe("createOpencodeEditAttributionWriter", () => {
  let stateDir: string

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "acp-edit-attribution-"))
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })

  function journalFile(sessionID: string): string {
    return join(stateDir, "edit-attribution", `${sessionID}.jsonl`)
  }

  it("records a content-free write observation with the session and paths", async () => {
    const writer = createOpencodeEditAttributionWriter({ stateDir })
    writer.record(writeObservation(), { openCodeSessionID: "ses_parent" })
    const content = await until(journalFile("ses_parent"), (c) => c.length > 0)
    const line = content.trimEnd().split("\n")[0]!
    const record = JSON.parse(line) as Record<string, unknown>
    expect(record).toMatchObject({
      v: 1,
      sessionID: "ses_parent",
      toolCallId: "call_1",
      tool: "write",
      status: "completed",
      paths: ["/tmp/ws/scratch.txt"],
    })
    // Content-free: neither the input content nor its text ever lands in the journal.
    expect(content).not.toContain("acp-write-ok")
    expect(content).not.toContain("Content")
  })

  it("records per-status lines for repeated updates of one tool call", async () => {
    const writer = createOpencodeEditAttributionWriter({ stateDir })
    writer.record(
      writeObservation({ status: "in_progress", rawInput: { Path: "/tmp/ws/a.txt" } }),
      { openCodeSessionID: "ses_parent" },
    )
    writer.record(
      writeObservation({ status: "completed", rawInput: { Path: "/tmp/ws/a.txt" } }),
      { openCodeSessionID: "ses_parent" },
    )
    const content = await until(journalFile("ses_parent"), (c) => c.trimEnd().split("\n").length >= 2)
    const statuses = content
      .trimEnd()
      .split("\n")
      .map((line) => (JSON.parse(line) as { status: string }).status)
    expect(statuses).toEqual(["in_progress", "completed"])
  })

  it("stays silent for non-edit tools, pathless edits, and unknown sessions", async () => {
    const writer = createOpencodeEditAttributionWriter({ stateDir })
    writer.record(writeObservation({ name: "run_command", rawInput: { CommandLine: "rm -rf /" } }), {
      openCodeSessionID: "ses_parent",
    })
    writer.record(writeObservation({ rawInput: { Content: "no path" } }), {
      openCodeSessionID: "ses_parent",
    })
    writer.record(writeObservation(), { openCodeSessionID: "" })
    writer.record(writeObservation({ name: "mystery_tool", rawInput: { Path: "/tmp/ws/x" } }), {
      openCodeSessionID: "ses_parent",
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(existsSync(journalFile("ses_parent"))).toBe(false)
  })

  it("sanitizes the session id into the file name", async () => {
    const writer = createOpencodeEditAttributionWriter({ stateDir })
    writer.record(writeObservation({ rawInput: { Path: "/tmp/ws/a.txt" } }), {
      openCodeSessionID: "ses_parent::evil",
    })
    const file = join(stateDir, "edit-attribution", "ses_parent__evil.jsonl")
    await until(file, (c) => c.length > 0)
    expect(JSON.parse(readFileSync(file, "utf8").trimEnd()) as { sessionID: string }).toMatchObject({
      sessionID: "ses_parent::evil",
    })
  })

  it("demotes sink errors to diagnostics instead of throwing", () => {
    const onDiagnostic = vi.fn()
    const writer = createOpencodeEditAttributionWriter({ stateDir, onDiagnostic })
    // A directory at the journal path makes both the read and the write fail.
    mkdirSync(journalFile("ses_parent"), { recursive: true })
    expect(() =>
      writer.record(writeObservation(), { openCodeSessionID: "ses_parent" }),
    ).not.toThrow()
  })

  it("trims oversized journals to the configured line budget", async () => {
    const writer = createOpencodeEditAttributionWriter({
      stateDir,
      maxBytes: 64,
      trimLines: 2,
    })
    for (let i = 0; i < 6; i++) {
      writer.record(
        writeObservation({
          toolCallId: `call_${i}`,
          rawInput: { Path: `/tmp/ws/file-${i}.txt` },
        }),
        { openCodeSessionID: "ses_parent" },
      )
    }
    const content = await until(
      journalFile("ses_parent"),
      (c) => c.trimEnd().split("\n").length >= 2 && c.includes("file-5.txt"),
    )
    const lines = content.trimEnd().split("\n")
    expect(lines.length).toBeLessThanOrEqual(3)
    const ids = lines.map((line) => (JSON.parse(line) as { toolCallId: string }).toolCallId)
    expect(ids[ids.length - 1]).toBe("call_5")
  })

  it("disables itself for an empty state dir", async () => {
    const writer = createOpencodeEditAttributionWriter({ stateDir: "" })
    expect(() =>
      writer.record(writeObservation(), { openCodeSessionID: "ses_parent" }),
    ).not.toThrow()
    await new Promise((resolve) => setImmediate(resolve))
    expect(existsSync(join(stateDir, "edit-attribution"))).toBe(false)
  })

  it("creates the journal directory on first write", async () => {
    const nested = join(stateDir, "not-yet-created")
    const writer = createOpencodeEditAttributionWriter({ stateDir: nested })
    writer.record(writeObservation(), { openCodeSessionID: "ses_parent" })
    await until(
      join(nested, "edit-attribution", "ses_parent.jsonl"),
      (c) => c.length > 0,
    )
  })
})
