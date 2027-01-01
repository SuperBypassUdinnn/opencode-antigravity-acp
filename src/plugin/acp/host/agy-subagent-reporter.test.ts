// Purpose: Tests the agy subagent hook reporter: identity-only events for invoke_subagent, child conversation id extraction, send_message report capture, fail-open behavior, and journal trimming.
// Data & Logic Flow: main(argv, stdin) appends synchronously before the decision is printed.
// Key Components: main, appendEvent.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { appendEvent, main } from "./agy-subagent-reporter"

describe("agy-subagent-reporter main", () => {
  let dir: string
  let eventsFile: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagent-reporter-"))
    eventsFile = join(dir, "events.jsonl")
    process.env.AGY_SUBAGENT_EVENTS = eventsFile
  })

  afterEach(() => {
    delete process.env.AGY_SUBAGENT_EVENTS
    rmSync(dir, { recursive: true, force: true })
  })

  it("records invoke_subagent identity on pre and never the prompt text", async () => {
    const payload = JSON.stringify({
      toolCall: { id: "call_1", name: "invoke_subagent", args: { Role: "alpha", TypeName: "self", Model: "inherit", Prompt: "secret prompt" } },
    })
    const result = main(["node", "agy-subagent-reporter.js", "pre"], payload)
    expect(result).toEqual({ stdout: "{}", exitCode: 0 })
    expect(existsSync(eventsFile)).toBe(true)
    const line = readFileSync(eventsFile, "utf8").trimEnd()
    const event = JSON.parse(line) as Record<string, unknown>
    expect(event).toMatchObject({ v: 1, kind: "pre", toolCallId: "call_1", toolName: "invoke_subagent", role: "alpha", typeName: "self", model: "inherit" })
    expect(line).not.toContain("secret prompt")
  })

  it("parses the child conversation id from the invoke_subagent result on post", async () => {
    const payload = JSON.stringify({
      toolCall: { id: "call_1", name: "invoke_subagent", args: {} },
      result: "child conversation 26a57d9b-f73b-4b0a-9be0-00b19c43996f created; transcript at /tmp/x; done",
    })
    main(["node", "agy-subagent-reporter.js", "post"], payload)
    expect(existsSync(eventsFile)).toBe(true)
    const event = JSON.parse(readFileSync(eventsFile, "utf8").trimEnd()) as Record<string, unknown>
    expect(event.childConversationId).toBe("26a57d9b-f73b-4b0a-9be0-00b19c43996f")
    // The full result text is never recorded.
    expect(readFileSync(eventsFile, "utf8")).not.toContain("transcript at /tmp/x")
  })

  it("records child send_message reports with recipient and message", async () => {
    const payload = JSON.stringify({
      toolCall: { id: "call_2", name: "send_message", args: { Recipient: "root-id", Message: "SUBAGENT_OK report" } },
      conversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f",
      rootConversationId: "11111111-2222-3333-4444-555555555555",
    })
    main(["node", "agy-subagent-reporter.js", "post"], payload)
    expect(existsSync(eventsFile)).toBe(true)
    const event = JSON.parse(readFileSync(eventsFile, "utf8").trimEnd()) as Record<string, unknown>
    expect(event).toMatchObject({
      toolName: "send_message",
      conversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f",
      rootConversationId: "11111111-2222-3333-4444-555555555555",
      recipient: "root-id",
      message: "SUBAGENT_OK report",
    })
  })

  it("fails open without env, on bad argv, and on malformed stdin", () => {
    delete process.env.AGY_SUBAGENT_EVENTS
    expect(main(["node", "reporter.js", "pre"], "{}")).toEqual({ stdout: "{}", exitCode: 0 })
    process.env.AGY_SUBAGENT_EVENTS = eventsFile
    expect(main(["node", "reporter.js"], "{}")).toEqual({ stdout: "{}", exitCode: 0 })
    expect(main(["node", "reporter.js", "pre"], "not json")).toEqual({ stdout: "{}", exitCode: 0 })
    expect(existsSync(eventsFile)).toBe(false)
  })
})

describe("appendEvent trimming", () => {
  it("rewrites the journal to the last lines when oversized", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "reporter-trim-")), "events.jsonl")
    // 600 x ~1KB lines exceed the 512KB trim threshold.
    const filler = "x".repeat(1000)
    const long = Array.from({ length: 600 }, (_, i) => `${JSON.stringify({ v: 1, i, filler })}`).join("\n") + "\n"
    writeFileSync(file, long)
    appendEvent(file, { v: 1, at: "now", kind: "pre", toolCallId: "c", toolName: "invoke_subagent" })
    const lines = readFileSync(file, "utf8").trimEnd().split("\n")
    expect(lines.length).toBeLessThanOrEqual(501)
    expect(lines[lines.length - 1]!).toContain("invoke_subagent")
    rmSync(file, { force: true })
  })
})
