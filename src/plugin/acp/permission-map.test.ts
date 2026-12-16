import { describe, expect, it } from "vitest"
import type { AcpPermissionDecision } from "./ports"
import { mapPermissionRequest, selectPermissionOption } from "./permission-map"
import type { AcpPermissionOption } from "./types"

describe("mapPermissionRequest", () => {
  it("maps a command tool to the bash action", () => {
    const target = mapPermissionRequest({
      agySessionID: "agy-1",
      openCodeSessionID: "ses-1",
      toolName: "run_command",
      toolKind: "execute",
      args: { CommandLine: "ls -la" },
      options: [],
    })
    expect(target.action).toBe("bash")
    expect(target.resource).toContain("ls -la")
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
  const options: AcpPermissionOption[] = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "d", kind: "reject_once" },
  ]

  it("prefers allow_once and reject_once options", () => {
    expect(selectPermissionOption(options, "allow")?.optionId).toBe("a")
    expect(selectPermissionOption(options, "deny")?.optionId).toBe("d")
    expect(selectPermissionOption(options, "cancel")).toBeUndefined()
  })

  it("falls back to allow_always and reject_always", () => {
    const always = [
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "reject-always", kind: "reject_always" },
    ]
    expect(selectPermissionOption(always, "allow")?.optionId).toBe("allow-always")
    expect(selectPermissionOption(always, "deny")?.optionId).toBe("reject-always")
  })

  it("returns undefined when no matching option exists", () => {
    expect(selectPermissionOption([], "allow")).toBeUndefined()
    expect(selectPermissionOption([], "deny")).toBeUndefined()
    expect(selectPermissionOption([], "cancel")).toBeUndefined()
  })
})
