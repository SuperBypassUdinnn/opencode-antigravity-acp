// Purpose: Tests mapPermissionRequest and selectPermissionOption: agy tool calls to OpenCode permission targets, choosing single-use options.
// Data & Logic Flow: names and kinds map to shell, read, edit, mcp, websearch, webfetch, or acp targets; selectPermissionOption picks allow_once or reject_once only, never the always variants.
// Key Components: mapPermissionRequest, selectPermissionOption, AcpPermissionDecision, single-use option restriction.

import { describe, expect, it } from "vitest"
import type { AcpPermissionDecision } from "./ports"
import { mapPermissionRequest, selectPermissionOption } from "./permission-map"
import type { AcpPermissionOption } from "./types"

describe("mapPermissionRequest", () => {
  it("maps a command tool to the OpenCode V2 shell action", () => {
    const target = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "run_command",
      toolKind: "execute",
      args: { CommandLine: "ls -la" },
      options: [],
    })
    expect(target.action).toBe("shell")
    expect(target.resource).toContain("ls -la")
  })

  it("maps websearch and webfetch to distinct OpenCode V2 actions", () => {
    const search = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "search_web",
      args: { query: "opencode" },
      options: [],
    })
    expect(search.action).toBe("websearch")
    expect(search.resource).toBe("opencode")

    const fetch = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "webfetch",
      args: { url: "https://example.com" },
      options: [],
    })
    expect(fetch.action).toBe("webfetch")
    expect(fetch.resource).toBe("https://example.com")
  })

  it("maps a file read to the read action", () => {
    const target = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "read_file",
      toolKind: "read",
      args: { Path: "/tmp/x" },
      options: [],
    })
    expect(target.action).toBe("read")
  })

  it("maps an MCP call to the mcp action with server and tool", () => {
    const target = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "call_mcp_tool",
      args: { ServerName: "memory", ToolName: "search" },
      options: [],
    })
    expect(target.action).toBe("mcp")
    expect(target.resource).toBe("memory/search")
  })

  it("falls back to the acp action for an unknown tool", () => {
    const target = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "mystery_tool",
      options: [],
    })
    expect(target.action).toBe("acp")
    expect(target.resource).toBe("mystery_tool")
  })
})

describe("selectPermissionOption", () => {
  const singleUse: AcpPermissionOption[] = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "d", kind: "reject_once" },
  ]

  it("selects only allow_once and reject_once options", () => {
    expect(selectPermissionOption(singleUse, "allow")?.optionId).toBe("a")
    expect(selectPermissionOption(singleUse, "deny")?.optionId).toBe("d")
    expect(selectPermissionOption(singleUse, "cancel")).toBeUndefined()
  })

  it("never selects allow_always or reject_always", () => {
    const always = [
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "reject-always", kind: "reject_always" },
    ]
    expect(selectPermissionOption(always, "allow")).toBeUndefined()
    expect(selectPermissionOption(always, "deny")).toBeUndefined()
    expect(selectPermissionOption(always, "cancel")).toBeUndefined()
  })

  it("ignores always options even when they are the only options", () => {
    const mixed = [
      { optionId: "a", kind: "allow_once" },
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "reject-always", kind: "reject_always" },
    ]
    expect(selectPermissionOption(mixed, "allow")?.optionId).toBe("a")
    expect(selectPermissionOption(mixed, "deny")).toBeUndefined()
  })

  it("returns undefined when no matching single-use option exists", () => {
    expect(selectPermissionOption([], "allow")).toBeUndefined()
    expect(selectPermissionOption([], "deny")).toBeUndefined()
    expect(selectPermissionOption([], "cancel")).toBeUndefined()
  })
})
