// Purpose: Tests createOpencodePermissionGateway: agy permission requests through OpenCode ctx.permission.assert, returning ACP decisions.
// Data & Logic Flow: asserted targets resolve allow; denial-marker errors yield deny; other failures apply the configured fallback with a diagnostic; no options means cancel; secrets are never logged.
// Key Components: createOpencodePermissionGateway, DENIAL_MARKERS, acp_permission_fallback, mapPermissionRequest.

import { describe, expect, it, vi } from "vitest"
import type { AcpPermissionDecision } from "../ports"
import type { AcpPermissionOption } from "../types"
import { createOpencodePermissionGateway } from "./opencode-permission-gateway"

function makeGateway(overrides: {
  assert?: (input: {
    sessionID: string
    action: string
    resources: string[]
    metadata?: Record<string, unknown>
  }) => Promise<void>
  fallback?: "allow" | "deny"
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
} = {}): {
  gateway: ReturnType<typeof createOpencodePermissionGateway>
  assert: ReturnType<typeof vi.fn>
  diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }>
} {
  const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
  const assert = vi.fn(overrides.assert ?? (async () => {}))
  const onDiagnostic = overrides.onDiagnostic ?? ((level, message, fields) => {
    diagnostics.push({ level, message, fields })
  })
  const gateway = createOpencodePermissionGateway({
    assert,
    fallback: overrides.fallback ?? "deny",
    onDiagnostic,
  })
  return { gateway, assert, diagnostics }
}

function permissionRequest(overrides: {
  agySessionID?: string
  openCodeSessionID?: string
  toolName?: string
  toolKind?: string
  args?: Record<string, unknown>
  options?: AcpPermissionOption[]
} = {}): Parameters<ReturnType<typeof createOpencodePermissionGateway>["request"]>[0] {
  return {
    agySessionID: overrides.agySessionID ?? "agy-1",
    openCodeSessionID: overrides.openCodeSessionID ?? "ses-1",
    toolName: overrides.toolName ?? "run_command",
    toolKind: overrides.toolKind,
    args: overrides.args,
    options: overrides.options ?? [{ optionId: "allow", kind: "allow_once" }],
  }
}

describe("createOpencodePermissionGateway", () => {
  it("allows when the assertion resolves", async () => {
    const { gateway, assert } = makeGateway()
    const decision = await gateway.request(
      permissionRequest({ toolName: "run_command", args: { CommandLine: "ls -la" } }),
    )
    expect(decision).toBe("allow")
    expect(assert).toHaveBeenCalledTimes(1)
    const input = assert.mock.calls[0]![0]!
    expect(input.sessionID).toBe("ses-1")
    expect(input.action).toBe("shell")
    expect(input.resources).toContain("ls -la")
  })

  it("denies when the assertion rejects with a user rejection", async () => {
    const { gateway, assert } = makeGateway({
      assert: async () => {
        throw new Error("permission denied by user")
      },
    })
    const decision = await gateway.request(permissionRequest())
    expect(decision).toBe("deny")
  })

  it("applies the configured fallback when the assertion fails for another reason", async () => {
    const { gateway, assert, diagnostics } = makeGateway({
      assert: async () => {
        throw new Error("storage unavailable")
      },
    })
    const decision = await gateway.request(permissionRequest())
    expect(decision).toBe("deny")
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]!.level).toBe("warn")
  })

  it("applies the allow fallback when configured", async () => {
    const { gateway, assert } = makeGateway({
      fallback: "allow",
      assert: async () => {
        throw new Error("storage unavailable")
      },
    })
    const decision = await gateway.request(permissionRequest())
    expect(decision).toBe("allow")
  })

  it("cancels when the request has no options", async () => {
    const { gateway, assert } = makeGateway()
    const decision = await gateway.request(permissionRequest({ options: [] }))
    expect(decision).toBe("cancel")
    expect(assert).not.toHaveBeenCalled()
  })

  it("never logs prompt bodies or command arguments", async () => {
    const { gateway, assert, diagnostics } = makeGateway({
      assert: async () => {
        throw new Error("backend unavailable")
      },
    })
    const decision = await gateway.request(
      permissionRequest({
        toolName: "read_file",
        args: { Path: "/tmp/secret-file", content: "sensitive prompt body" },
      }),
    )
    expect(decision).toBe("deny")
    const logged = JSON.stringify(diagnostics)
    expect(logged).not.toContain("/tmp/secret-file")
    expect(logged).not.toContain("sensitive prompt body")
  })
})
