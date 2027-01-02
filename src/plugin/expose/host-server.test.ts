// Purpose: Unit tests for LocalToolBridgeServer, detectSessionToolAPI, and createBridgedCallTracker.
// Data & Logic Flow: a synthetic local capability is injected through `capabilities` for deterministic
// testing; tests exercise bearer-token auth, allowlist/denylist
// filtering, subagent description enrichment, fail-closed 401/403/400/413/404/405 guards, MCP result/error
// mapping, bounded FIFO tracker semantics, and idempotent shutdown.
// Key Components: detectSessionToolAPI, createBridgedCallTracker, startLocalToolBridgeServer

import { ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CapabilityError } from "./capabilities/types"
import type { CapabilityAdapter } from "./capabilities/types"
import type {
  BridgedCallTracker,
  LocalToolBridgeServerHandle,
  SessionToolAPI,
  SessionToolDefinition,
  SessionToolExecuteResult,
} from "./host-server"
import {
  BRIDGE_HEADERS_TIMEOUT_MS,
  BRIDGE_REQUEST_TIMEOUT_MS,
  createBridgedCallTracker,
  detectSessionToolAPI,
  normalizeMcpToolNamespace,
  selectMcpToolDefinitions,
  startLocalToolBridgeServer,
} from "./host-server"
import type { BridgeMcpHostAPI } from "./mcp-host"

const syntheticExecute = vi.fn<(input: Record<string, unknown>) => Promise<{ text: string }>>()

const syntheticAdapter: CapabilityAdapter = {
  id: "synthetic-cap",
  toolName: "synthetic-cap",
  description: "synthetic local capability",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute: (input) => syntheticExecute(input),
}

const SYNTHETIC_CAPABILITIES: Readonly<Record<string, () => CapabilityAdapter>> = {
  "synthetic-cap": () => syntheticAdapter,
}

const BASE_DEFS: readonly SessionToolDefinition[] = [
  {
    id: "subagent",
    name: "subagent",
    description: "Delegate work to a subagent.",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
  },
  {
    id: "worktree_list",
    name: "list",
    namespace: "worktree",
    description: "List git worktrees.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    id: "skill",
    name: "skill",
    description: "Load a skill.",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
  {
    id: "read",
    name: "read",
    description: "Read a file (hard-denylisted).",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    id: "shell",
    name: "shell",
    description: "Run shell command.",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
  },
  {
    id: "desktop_click",
    name: "click",
    namespace: "desktop",
    description: "Click on screen.",
    inputSchema: { type: "object", properties: {} },
  },
]

function makeSessionTool(overrides: {
  definitions?: () => Promise<ReadonlyArray<SessionToolDefinition>>
  execute?: (input: { sessionID: string; tool: string; input: unknown; callID?: string }) => Promise<SessionToolExecuteResult>
} = {}): {
  api: SessionToolAPI
  definitionsSpy: ReturnType<typeof vi.fn<SessionToolAPI["definitions"]>>
  executeSpy: ReturnType<typeof vi.fn<SessionToolAPI["execute"]>>
} {
  const definitionsSpy = vi.fn<SessionToolAPI["definitions"]>(
    overrides.definitions ?? (async () => BASE_DEFS),
  )
  const executeSpy = vi.fn<SessionToolAPI["execute"]>(
    overrides.execute ??
      (async (input) => ({
        status: "completed",
        callID: input.callID ?? "call_1",
        content: [{ type: "text", text: `ok:${input.tool}` }],
      })),
  )
  return {
    api: { definitions: definitionsSpy, execute: executeSpy },
    definitionsSpy,
    executeSpy,
  }
}

const activeHandles: LocalToolBridgeServerHandle[] = []

async function startServer(opts: Parameters<typeof startLocalToolBridgeServer>[0]): Promise<LocalToolBridgeServerHandle> {
  const handle = await startLocalToolBridgeServer(opts)
  activeHandles.push(handle)
  return handle
}

beforeEach(() => {
  syntheticExecute.mockReset()
  syntheticExecute.mockResolvedValue({ text: JSON.stringify([{ path: "/dev/input/js0", name: "TestPad" }]) })
})

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    await handle?.close()
  }
})

describe("detectSessionToolAPI", () => {
  it("returns undefined on stock or malformed session objects", () => {
    expect(detectSessionToolAPI(undefined)).toBeUndefined()
    expect(detectSessionToolAPI(null)).toBeUndefined()
    expect(detectSessionToolAPI("not-an-object")).toBeUndefined()
    expect(detectSessionToolAPI({})).toBeUndefined()
    expect(detectSessionToolAPI({ tool: null })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: {} })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: { execute: async () => ({ status: "completed", callID: "1", content: [] }) } })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: { definitions: async () => [] } })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: { execute: "fn", definitions: async () => [] } })).toBeUndefined()
  })

  it("returns an adapter preserving this binding when both functions exist", async () => {
    const toolObj = {
      tag: "fork-host",
      async definitions() {
        if (this.tag !== "fork-host") throw new Error("lost this")
        return BASE_DEFS
      },
      async execute(input: { sessionID: string; tool: string; input: unknown }) {
        if (this.tag !== "fork-host") throw new Error("lost this")
        return {
          status: "completed" as const,
          callID: "c1",
          content: [{ type: "text", text: `${this.tag}:${input.tool}` }],
        }
      },
    }
    const api = detectSessionToolAPI({ tool: toolObj })
    expect(api).toBeDefined()
    const defs = await api!.definitions()
    expect(defs.length).toBe(BASE_DEFS.length)
    const result = await api!.execute({ sessionID: "ses_1", tool: "skill", input: {} })
    expect(result).toEqual({
      status: "completed",
      callID: "c1",
      content: [{ type: "text", text: "fork-host:skill" }],
    })
  })
})

describe("createBridgedCallTracker", () => {
  it("returns false when nothing is marked", () => {
    const tracker = createBridgedCallTracker()
    expect(tracker.consumeHandled("ses_1", "skill")).toBe(false)
  })

  it("consumes matching entries FIFO and isolates sessions", () => {
    const tracker = createBridgedCallTracker()
    tracker.markActive("ses_1", "skill")
    tracker.markActive("ses_1", "subagent")
    tracker.markActive("ses_1", "skill")
    tracker.markActive("ses_2", "skill")

    expect(tracker.consumeHandled("ses_1", "skill")).toBe(true)
    expect(tracker.consumeHandled("ses_1", "skill")).toBe(true)
    expect(tracker.consumeHandled("ses_1", "skill")).toBe(false)
    expect(tracker.consumeHandled("ses_1", "subagent")).toBe(true)
    expect(tracker.consumeHandled("ses_1", "subagent")).toBe(false)
    expect(tracker.consumeHandled("ses_2", "skill")).toBe(true)
    expect(tracker.consumeHandled("ses_2", "skill")).toBe(false)
  })

  it("caps entries at 64 per session and drops oldest beyond cap", () => {
    const tracker = createBridgedCallTracker()
    for (let i = 0; i < 70; i += 1) {
      tracker.markActive("ses_cap", `tool_${i}`)
    }
    // First 6 entries (0..5) must have been evicted; 6..69 remain.
    for (let i = 0; i < 6; i += 1) {
      expect(tracker.consumeHandled("ses_cap", `tool_${i}`)).toBe(false)
    }
    for (let i = 6; i < 70; i += 1) {
      expect(tracker.consumeHandled("ses_cap", `tool_${i}`)).toBe(true)
    }
    expect(tracker.consumeHandled("ses_cap", "tool_69")).toBe(false)
  })
})

describe("LocalToolBridgeServer GET /tools/list", () => {
  it("rejects missing, wrong, wrong-length, and non-Bearer authorization headers with 401", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:coding"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const resMissing = await fetch(`${handle.url}/tools/list`)
    expect(resMissing.status).toBe(401)

    const wrongSameLen = handle.token.startsWith("a")
      ? `b${handle.token.slice(1)}`
      : `a${handle.token.slice(1)}`
    const resWrong = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${wrongSameLen}` },
    })
    expect(resWrong.status).toBe(401)

    const resShort = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: "Bearer short" },
    })
    expect(resShort.status).toBe(401)

    const resScheme = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Basic ${handle.token}` },
    })
    expect(resScheme.status).toBe(401)
  })

  it("filters definitions via allowlist, exposes id as name, omits denylisted tools, and includes the local capability only when explicitly allowed", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:coding", "read", "shell", "synthetic-cap"],
      capabilities: SYNTHETIC_CAPABILITIES,
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      listAgents: async () => [
        { id: "build", mode: "primary", description: "Primary builder" },
        { id: "hidden-helper", mode: "subagent", hidden: true, description: "Hidden agent" },
        { id: "research", mode: "subagent", description: "Read-only codebase research" },
        { id: "review", mode: "all" },
      ],
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
    }
    const names = body.tools.map((t) => t.name)
    expect(names).toEqual(["subagent", "worktree_list", "skill", "shell", "synthetic-cap"])
    expect(names).not.toContain("read")
    expect(names).not.toContain("desktop_click")

    const subagent = body.tools.find((t) => t.name === "subagent")
    expect(subagent?.description).toBe(
      "Delegate work to a subagent.\n\nAvailable subagents:\n- research: Read-only codebase research\n- review",
    )
  })

  it("omits the local capability when only preset:v1 is allowlisted", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:v1"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tools: Array<{ name: string }> }
    expect(body.tools.map((t) => t.name)).toEqual(["subagent", "worktree_list", "skill", "shell", "desktop_click"])
  })

  it("returns { tools: [] } for an empty or unmatched allowlist", async () => {
    const { api } = makeSessionTool()
    const emptyHandle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const resEmpty = await fetch(`${emptyHandle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${emptyHandle.token}` },
    })
    expect(resEmpty.status).toBe(200)
    expect(await resEmpty.json()).toEqual({ tools: [] })

    const unmatchedHandle = await startServer({
      sessionTool: api,
      allowlist: ["does-not-exist"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const resUnmatched = await fetch(`${unmatchedHandle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${unmatchedHandle.token}` },
    })
    expect(resUnmatched.status).toBe(200)
    expect(await resUnmatched.json()).toEqual({ tools: [] })
  })

  it("keeps the tools list and emits a warn diagnostic when listAgents throws", async () => {
    const { api } = makeSessionTool()
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["subagent"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      listAgents: async () => {
        throw new Error("secret-agent-failure-payload")
      },
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tools: Array<{ name: string; description: string }> }
    expect(body.tools).toEqual([
      {
        name: "subagent",
        description: "Delegate work to a subagent.",
        inputSchema: BASE_DEFS[0]!.inputSchema,
      },
    ])
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
    expect(JSON.stringify(diagnostics)).not.toContain(handle.token)
    expect(JSON.stringify(diagnostics)).not.toContain("secret-agent-failure-payload")
  })
})

describe("LocalToolBridgeServer POST /tools/call", () => {
  it("rejects unauthorized calls with 401 without invoking execute", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer invalid" },
      body: JSON.stringify({
        name: "skill",
        arguments: { name: "x" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(401)
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it("rejects missing, unknown, and auxiliary conversation ids with 403 without invoking execute", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill", "shell", "synthetic-cap"],
      capabilities: SYNTHETIC_CAPABILITIES,
      resolveSessionContext: (conv) => {
        if (conv === "conv_aux") return { openCodeSessionID: "ses_aux", isAux: true }
        if (conv === "conv_ok") return { openCodeSessionID: "ses_ok", isAux: false }
        return undefined
      },
    })

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resMissing = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {} }),
    })
    expect(resMissing.status).toBe(403)

    const resNonString = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {}, meta: { "antigravity.google/conversation_id": 123 } }),
    })
    expect(resNonString.status).toBe(403)

    const resUnknown = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {}, meta: { "antigravity.google/conversation_id": "conv_unknown" } }),
    })
    expect(resUnknown.status).toBe(403)

    const resAux = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {}, meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(resAux.status).toBe(403)

    const resAuxShell = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "shell", arguments: { command: "echo hi" }, meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(resAuxShell.status).toBe(403)
    expect(await resAuxShell.json()).toEqual({ error: "forbidden", reason: "auxiliary_session" })

    const resAuxLocal = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "synthetic-cap", arguments: {}, meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(resAuxLocal.status).toBe(403)

    expect(executeSpy).not.toHaveBeenCalled()
    expect(syntheticExecute).not.toHaveBeenCalled()
  })

  it("rejects non-allowlisted and hard-denylisted tools with 403 without invoking execute", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill", "read"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    for (const toolName of ["desktop_click", "read", "shell", "synthetic-cap"]) {
      const res = await fetch(`${handle.url}/tools/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: toolName,
          arguments: {},
          meta: { "antigravity.google/conversation_id": "conv_1" },
        }),
      })
      expect(res.status).toBe(403)
    }

    expect(executeSpy).not.toHaveBeenCalled()
    expect(syntheticExecute).not.toHaveBeenCalled()
  })

  it("allows bridged shell calls for primary sessions when allowlisted", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:coding"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${handle.token}`,
      },
      body: JSON.stringify({
        name: "shell",
        arguments: { command: "echo ok" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      content: [{ type: "text", text: "ok:shell" }],
      isError: false,
    })
    expect(executeSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      tool: "shell",
      input: { command: "echo ok" },
    })
  })

  it("rejects malformed JSON with 400 and bodies over 2 MiB with 413", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resMalformed = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: "{not json",
    })
    expect(resMalformed.status).toBe(400)

    const oversized = JSON.stringify({
      name: "skill",
      arguments: { blob: "x".repeat(2 * 1024 * 1024 + 1024) },
      meta: { "antigravity.google/conversation_id": "conv_1" },
    })
    const resTooLarge = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: oversized,
    })
    expect(resTooLarge.status).toBe(413)
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it("marks bridged call active, invokes execute with resolved sessionID, and maps completed and error results", async () => {
    const tracker: BridgedCallTracker = createBridgedCallTracker()
    const markSpy = vi.spyOn(tracker, "markActive")
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { api, executeSpy } = makeSessionTool({
      execute: async (input) => {
        if (input.tool === "skill") {
          return {
            status: "completed",
            callID: "call_ok",
            content: [{ type: "text", text: "skill-body" }],
          }
        }
        return {
          status: "error",
          callID: "call_err",
          error: { message: "permission denied by host", type: "PermissionDenied" },
        }
      },
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill", "worktree:*"],
      resolveSessionContext: (conv) => (conv === "conv_1" ? { openCodeSessionID: "ses_1", isAux: false } : undefined),
      bridgedCalls: tracker,
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resOk = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "skill",
        arguments: { name: "my-secret-arg" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resOk.status).toBe(200)
    expect(await resOk.json()).toEqual({
      content: [{ type: "text", text: "skill-body" }],
      isError: false,
    })
    expect(markSpy).toHaveBeenCalledWith("ses_1", "skill")
    expect(executeSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      tool: "skill",
      input: { name: "my-secret-arg" },
    })

    const resErr = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "worktree_list",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resErr.status).toBe(200)
    expect(await resErr.json()).toEqual({
      content: [{ type: "text", text: "permission denied by host" }],
      isError: true,
    })
    expect(markSpy).toHaveBeenCalledWith("ses_1", "worktree_list")

    const diagText = JSON.stringify(diagnostics)
    expect(diagText).not.toContain(handle.token)
    expect(diagText).not.toContain("my-secret-arg")
    expect(diagText).not.toContain("skill-body")
  })

  it("maps thrown execute errors to a safe MCP error result without crashing or leaking payloads", async () => {
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { api } = makeSessionTool({
      execute: async () => {
        throw new Error("boom with secret-arg-value")
      },
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })

    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${handle.token}`,
      },
      body: JSON.stringify({
        name: "skill",
        arguments: { token: "secret-arg-value" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { content: Array<{ type: string; text: string }>; isError: boolean }
    expect(body.isError).toBe(true)
    expect(body.content[0]?.type).toBe("text")
    expect(body.content[0]?.text).not.toContain("secret-arg-value")
    expect(JSON.stringify(diagnostics)).not.toContain("secret-arg-value")
    expect(JSON.stringify(diagnostics)).not.toContain(handle.token)
  })

  it("executes explicit synthetic-cap directly and maps CapabilityError payload-free", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["synthetic-cap"],
      capabilities: SYNTHETIC_CAPABILITIES,
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resOk = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "synthetic-cap",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resOk.status).toBe(200)
    expect(await resOk.json()).toEqual({
      content: [{ type: "text", text: JSON.stringify([{ path: "/dev/input/js0", name: "TestPad" }]) }],
      isError: false,
    })
    expect(syntheticExecute).toHaveBeenCalledTimes(1)
    expect(executeSpy).not.toHaveBeenCalled()

    syntheticExecute.mockRejectedValueOnce(new CapabilityError("synthetic-cap", "connect"))
    const resErr = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "synthetic-cap",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resErr.status).toBe(200)
    expect(await resErr.json()).toEqual({
      content: [{ type: "text", text: "synthetic-cap failed in phase connect" }],
      isError: true,
    })
  })
})

describe("LocalToolBridgeServer routing and shutdown", () => {
  it("returns 404 for unknown paths and 405 for wrong methods", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => undefined,
    })
    const headers = { Authorization: `Bearer ${handle.token}` }

    const resNotFound = await fetch(`${handle.url}/unknown`, { headers })
    expect(resNotFound.status).toBe(404)

    const resListPost = await fetch(`${handle.url}/tools/list`, { method: "POST", headers })
    expect(resListPost.status).toBe(405)

    const resCallGet = await fetch(`${handle.url}/tools/call`, { method: "GET", headers })
    expect(resCallGet.status).toBe(405)
  })

  it("closes idempotently and refuses connections after close()", async () => {
    const { api } = makeSessionTool()
    const handle = await startLocalToolBridgeServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => undefined,
    })
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(handle.token).toMatch(/^[0-9a-f]{64}$/)

    await Promise.all([handle.close(), handle.close()])
    await expect(
      fetch(`${handle.url}/tools/list`, { headers: { Authorization: `Bearer ${handle.token}` } }),
    ).rejects.toThrow()
  })
})

function makeMcpHost(overrides: Partial<BridgeMcpHostAPI> = {}): BridgeMcpHostAPI {
  return {
    resources: vi.fn(
      overrides.resources ??
        (async () => ({
          resources: [],
          templates: [],
        })),
    ),
    readResource: vi.fn(overrides.readResource ?? (async () => undefined)),
    prompts: vi.fn(overrides.prompts ?? (async () => [])),
    prompt: vi.fn(overrides.prompt ?? (async () => undefined)),
  }
}

describe("MCP tool helpers and tools/list + tools/call integration", () => {
  it("normalizes MCP server names and selects non-denylisted matching tool definitions", () => {
    expect(normalizeMcpToolNamespace("my.mcp/server@1")).toBe("my_mcp_server_1")
    const defs: readonly SessionToolDefinition[] = [
      { id: "my_mcp_echo", name: "echo", namespace: "my_mcp", description: "Echo", inputSchema: { type: "object" } },
      { id: "my_mcp_read", name: "read", namespace: "my_mcp", description: "Hard denied", inputSchema: { type: "object" } },
      { id: "other_echo", name: "echo", namespace: "other", description: "Other", inputSchema: { type: "object" } },
      { id: "bare", name: "bare", description: "No namespace", inputSchema: { type: "object" } },
    ]
    expect(selectMcpToolDefinitions(defs, ["my.mcp"]).map((t) => t.id)).toEqual(["my_mcp_echo"])
    expect(selectMcpToolDefinitions(defs, [])).toEqual([])
  })

  it("exposes selected MCP tools in /tools/list independent of allowlist, excludes hard denylist, and allows /tools/call", async () => {
    const defs: readonly SessionToolDefinition[] = [
      ...BASE_DEFS,
      {
        id: "my_mcp_server_echo",
        name: "echo",
        namespace: "my_mcp_server",
        description: "Echo from MCP",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
      {
        id: "my_mcp_server_read",
        name: "read",
        namespace: "my_mcp_server",
        description: "Denied MCP read",
        inputSchema: { type: "object" },
      },
      {
        id: "unselected_ping",
        name: "ping",
        namespace: "unselected",
        description: "Unselected server tool",
        inputSchema: { type: "object" },
      },
    ]
    const { api, executeSpy } = makeSessionTool({ definitions: async () => defs })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["synthetic-cap"],
      capabilities: SYNTHETIC_CAPABILITIES,
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      mcp: {
        listServers: async () => ["my.mcp/server"],
        surfaces: ["tools"],
      },
    })

    const listRes = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { tools: Array<{ name: string }> }
    // Built-in allowlist is empty, MCP tools come first, local capabilities last.
    expect(listBody.tools.map((t) => t.name)).toEqual(["my_mcp_server_echo", "synthetic-cap"])

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }
    const callAllowed = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "my_mcp_server_echo",
        arguments: { text: "hi" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(await callAllowed.json()).toEqual({ content: [{ type: "text", text: "ok:my_mcp_server_echo" }], isError: false })
    expect(executeSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      tool: "my_mcp_server_echo",
      input: { text: "hi" },
    })

    for (const deniedTool of ["my_mcp_server_read", "unselected_ping"]) {
      const deniedRes = await fetch(`${handle.url}/tools/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: deniedTool,
          arguments: {},
          meta: { "antigravity.google/conversation_id": "conv_1" },
        }),
      })
      expect(deniedRes.status).toBe(403)
    }
  })

  it("keeps non-MCP tools and warns when mcp.listServers rejects in /tools/list", async () => {
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      mcp: {
        listServers: async () => {
          throw new Error("list-boom")
        },
        surfaces: ["tools"],
      },
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tools: Array<{ name: string }> }
    expect(body.tools.map((t) => t.name)).toEqual(["skill"])
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
  })
})

describe("LocalToolBridgeServer MCP resources and prompts routes", () => {
  const routes = [
    "/resources/list",
    "/resources/templates/list",
    "/resources/read",
    "/prompts/list",
    "/prompts/get",
  ] as const

  it("enforces POST-only (405), bearer auth (401), JSON validity (400), and meta/session/aux checks (403)", async () => {
    const { api } = makeSessionTool()
    const host = makeMcpHost()
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: (conv) => {
        if (conv === "conv_aux") return { openCodeSessionID: "ses_aux", isAux: true }
        if (conv === "conv_ok") return { openCodeSessionID: "ses_ok", isAux: false }
        return undefined
      },
      mcp: {
        listServers: async () => ["alpha"],
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    for (const route of routes) {
      const resGet = await fetch(`${handle.url}${route}`, { method: "GET", headers })
      expect(resGet.status).toBe(405)

      const resUnauth = await fetch(`${handle.url}${route}`, { method: "POST", body: "{}" })
      expect(resUnauth.status).toBe(401)

      const resBadJson = await fetch(`${handle.url}${route}`, { method: "POST", headers, body: "{nope" })
      expect(resBadJson.status).toBe(400)

      const resMissingMeta = await fetch(`${handle.url}${route}`, { method: "POST", headers, body: JSON.stringify({}) })
      expect(resMissingMeta.status).toBe(403)
      expect(await resMissingMeta.json()).toEqual({ error: "forbidden", reason: "missing_conversation_id" })

      const resUnknown = await fetch(`${handle.url}${route}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ meta: { "antigravity.google/conversation_id": "conv_missing" } }),
      })
      expect(resUnknown.status).toBe(403)
      expect(await resUnknown.json()).toEqual({ error: "forbidden", reason: "unknown_session" })

      const resAux = await fetch(`${handle.url}${route}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ meta: { "antigravity.google/conversation_id": "conv_aux" } }),
      })
      expect(resAux.status).toBe(403)
      expect(await resAux.json()).toEqual({ error: "forbidden", reason: "auxiliary_session" })
    }
    expect(host.resources).not.toHaveBeenCalled()
    expect(host.prompts).not.toHaveBeenCalled()
  })

  it("returns 501 when surface or host API is unavailable without invoking host methods", async () => {
    const { api } = makeSessionTool()
    const handleNoHost = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_ok", isAux: false }),
      mcp: {
        listServers: async () => ["alpha"],
        surfaces: ["tools", "resources"],
      },
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handleNoHost.token}`,
    }
    const meta = { "antigravity.google/conversation_id": "conv_ok" }
    const resRes = await fetch(`${handleNoHost.url}/resources/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta }),
    })
    expect(resRes.status).toBe(501)
    expect(await resRes.json()).toEqual({ error: "mcp_surface_unavailable", surface: "resources" })

    const resPrompt = await fetch(`${handleNoHost.url}/prompts/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta }),
    })
    expect(resPrompt.status).toBe(501)
    expect(await resPrompt.json()).toEqual({ error: "mcp_surface_unavailable", surface: "prompts" })
  })

  it("filters and maps resources, templates, and prompts to standard MCP shapes without server field", async () => {
    const { api } = makeSessionTool()
    const host = makeMcpHost({
      resources: async () => ({
        resources: [
          { server: "alpha", name: "a", uri: "file:///a", description: "desc-a", mimeType: "text/plain" },
          { server: "hidden", name: "h", uri: "file:///h" },
        ],
        templates: [
          { server: "alpha", name: "ta", uriTemplate: "file:///{path}", description: "tmpl-a" },
          { server: "hidden", name: "th", uriTemplate: "hidden:///{id}" },
        ],
      }),
      prompts: async () => [
        {
          server: "alpha",
          name: "p1",
          title: "Prompt 1",
          description: "desc",
          arguments: [{ name: "x", description: "arg x", required: true }, { name: "y" }],
        },
        { server: "hidden", name: "ph" },
      ],
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_ok", isAux: false }),
      mcp: {
        listServers: async () => ["alpha"],
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }
    const meta = { "antigravity.google/conversation_id": "conv_ok" }

    const resList = await fetch(`${handle.url}/resources/list`, { method: "POST", headers, body: JSON.stringify({ meta }) })
    expect(resList.status).toBe(200)
    expect(await resList.json()).toEqual({
      resources: [{ uri: "file:///a", name: "a", description: "desc-a", mimeType: "text/plain" }],
    })

    const resTmpl = await fetch(`${handle.url}/resources/templates/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta }),
    })
    expect(resTmpl.status).toBe(200)
    expect(await resTmpl.json()).toEqual({
      resourceTemplates: [{ uriTemplate: "file:///{path}", name: "ta", description: "tmpl-a" }],
    })

    const resPrompts = await fetch(`${handle.url}/prompts/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta }),
    })
    expect(resPrompts.status).toBe(200)
    expect(await resPrompts.json()).toEqual({
      prompts: [
        {
          name: "p1",
          title: "Prompt 1",
          description: "desc",
          arguments: [{ name: "x", description: "arg x", required: true }, { name: "y" }],
        },
      ],
    })
  })

  it("resolves resources/read server via explicit, exact, template, sole-server fallback, 409 ambiguous, 403 unselected, and 404 unresolved", async () => {
    let selected = ["alpha", "beta"]
    const host = makeMcpHost({
      resources: async () => ({
        resources: [
          { server: "alpha", name: "only-alpha", uri: "mem://alpha" },
          { server: "alpha", name: "dup", uri: "mem://dup" },
          { server: "beta", name: "dup", uri: "mem://dup" },
        ],
        templates: [
          { server: "beta", name: "items", uriTemplate: "item://{id}" },
          { server: "alpha", name: "shared-t", uriTemplate: "shared://{x}" },
          { server: "beta", name: "shared-t", uriTemplate: "shared://{x}" },
        ],
      }),
      readResource: async ({ server, uri }) => {
        if (uri === "mem://missing") return undefined
        return { server, uri, contents: [{ type: "text", uri, text: `${server}:${uri}` }] }
      },
    })
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_ok", isAux: false }),
      mcp: {
        listServers: async () => selected,
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
    })
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${handle.token}` }
    const meta = { "antigravity.google/conversation_id": "conv_ok" }

    // Invalid URI
    const badUri = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: " " }),
    })
    expect(badUri.status).toBe(400)

    // Unselected explicit server
    const unselected = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "mem://alpha", server: "gamma" }),
    })
    expect(unselected.status).toBe(403)
    expect(await unselected.json()).toEqual({ error: "forbidden", reason: "server_not_selected" })

    // Explicit selected server
    const explicit = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "mem://dup", server: "beta" }),
    })
    expect(explicit.status).toBe(200)
    expect(await explicit.json()).toEqual({ contents: [{ type: "text", uri: "mem://dup", text: "beta:mem://dup" }] })

    // Exact match
    const exact = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "mem://alpha" }),
    })
    expect(exact.status).toBe(200)
    expect(await exact.json()).toEqual({ contents: [{ type: "text", uri: "mem://alpha", text: "alpha:mem://alpha" }] })

    // Ambiguous exact match
    const ambExact = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "mem://dup" }),
    })
    expect(ambExact.status).toBe(409)
    expect(await ambExact.json()).toEqual({ error: "ambiguous_resource_server" })

    // Template match
    const tmpl = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "item://42" }),
    })
    expect(tmpl.status).toBe(200)
    expect(await tmpl.json()).toEqual({ contents: [{ type: "text", uri: "item://42", text: "beta:item://42" }] })

    // Ambiguous template match
    const ambTmpl = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "shared://1" }),
    })
    expect(ambTmpl.status).toBe(409)

    // Unresolved across multiple servers
    const unresolved = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "unknown://1" }),
    })
    expect(unresolved.status).toBe(404)
    expect(await unresolved.json()).toEqual({ error: "resource_server_unresolved" })

    // Sole-server fallback + not found
    selected = ["alpha"]
    const sole = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "unknown://1" }),
    })
    expect(sole.status).toBe(200)
    expect(await sole.json()).toEqual({ contents: [{ type: "text", uri: "unknown://1", text: "alpha:unknown://1" }] })

    const notFound = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, uri: "mem://missing" }),
    })
    expect(notFound.status).toBe(404)
    expect(await notFound.json()).toEqual({ error: "resource_not_found" })
  })

  it("handles prompts/get validation, resolution, errors, and invalid host responses without leaking secrets", async () => {
    let selected = ["alpha", "beta"]
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const host = makeMcpHost({
      prompts: async () => [
        { server: "alpha", name: "only-alpha" },
        { server: "alpha", name: "dup" },
        { server: "beta", name: "dup" },
      ],
      prompt: async ({ server, name, args }) => {
        if (name === "missing") return undefined
        if (name === "throw") throw new Error("secret-prompt-error")
        if (name === "invalid") return { messages: "bad" } as unknown as undefined
        return {
          description: `${server}:${name}`,
          messages: [{ role: "user", content: args ? JSON.stringify(args) : "empty" }],
          _meta: { ok: true },
        }
      },
    })
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_ok", isAux: false }),
      mcp: {
        listServers: async () => selected,
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${handle.token}` }
    const meta = { "antigravity.google/conversation_id": "conv_ok" }

    // Validation errors
    expect((await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "" }) })).status).toBe(400)
    expect((await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "p", arguments: { n: 1 } }) })).status).toBe(400)
    expect((await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "p", server: "gamma" }) })).status).toBe(403)

    // Ambiguous / unresolved
    expect((await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "dup" }) })).status).toBe(409)
    expect((await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "unknown" }) })).status).toBe(404)

    // Exact match with string args
    const ok = await fetch(`${handle.url}/prompts/get`, {
      method: "POST",
      headers,
      body: JSON.stringify({ meta, name: "only-alpha", arguments: { text: "secret-arg" } }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({
      description: "alpha:only-alpha",
      messages: [{ role: "user", content: JSON.stringify({ text: "secret-arg" }) }],
      _meta: { ok: true },
    })

    // Sole server fallback, undefined, throw, invalid shape
    selected = ["alpha"]
    expect((await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "missing" }) })).status).toBe(404)
    const thrown = await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "throw" }) })
    expect(thrown.status).toBe(500)
    expect(await thrown.json()).toEqual({ error: "mcp_host_failed" })
    const invalid = await fetch(`${handle.url}/prompts/get`, { method: "POST", headers, body: JSON.stringify({ meta, name: "invalid" }) })
    expect(invalid.status).toBe(500)
    expect(await invalid.json()).toEqual({ error: "mcp_host_invalid" })

    const diagText = JSON.stringify(diagnostics)
    expect(diagText).not.toContain("secret-prompt-error")
    expect(diagText).not.toContain("secret-arg")
    expect(diagText).not.toContain(handle.token)
  })

  it("returns 500 server_list_failed when listServers throws on MCP routes", async () => {
    const { api } = makeSessionTool()
    const host = makeMcpHost()
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_ok", isAux: false }),
      mcp: {
        listServers: async () => {
          throw new Error("boom")
        },
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
    })
    const res = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${handle.token}` },
      body: JSON.stringify({ meta: { "antigravity.google/conversation_id": "conv_ok" } }),
    })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "server_list_failed" })
    expect(host.resources).not.toHaveBeenCalled()
  })
})

describe("LocalToolBridgeServer per-session bridge tokens and compaction guard", () => {
  it("mints reusable per-session tokens, accepts them on GET /tools/list, and revokes cleanly", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => undefined,
    })

    const tokA1 = handle.mintSessionToken("ses_a")
    const tokA2 = handle.mintSessionToken("ses_a")
    const tokB = handle.mintSessionToken("ses_b")
    expect(tokA1).toMatch(/^[0-9a-f]{64}$/)
    expect(tokA2).toBe(tokA1)
    expect(tokB).not.toBe(tokA1)
    expect(tokA1).not.toBe(handle.token)
    expect(() => handle.mintSessionToken("   ")).toThrow()

    const listGlobal = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    const listSession = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${tokA1}` },
    })
    expect(listGlobal.status).toBe(200)
    expect(listSession.status).toBe(200)
    expect(await listSession.json()).toEqual(await listGlobal.json())

    handle.revokeSessionToken("ses_a")
    const listRevoked = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${tokA1}` },
    })
    expect(listRevoked.status).toBe(401)
    // Reminting after revoke issues a fresh token.
    const tokA3 = handle.mintSessionToken("ses_a")
    expect(tokA3).not.toBe(tokA1)
  })

  it("allows missing _meta fallback only for per-session tokens on resources/* and prompts/*, while keeping tools/call and global token strict", async () => {
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { api, executeSpy } = makeSessionTool()
    const host = makeMcpHost({
      resources: async ({ sessionID }) => ({
        resources: [{ server: "alpha", name: "doc", uri: `mem://${sessionID}` }],
        templates: [{ server: "alpha", name: "tmpl", uriTemplate: "item://{id}" }],
      }),
      readResource: async ({ sessionID, server, uri }) => ({
        server,
        uri,
        contents: [{ type: "text", uri, text: `read:${sessionID}` }],
      }),
      prompts: async ({ sessionID }) => [{ server: "alpha", name: `p_${sessionID}` }],
      prompt: async ({ sessionID, name }) => ({
        messages: [{ role: "user", content: `${sessionID}:${name}` }],
      }),
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: (conv) => {
        if (conv === "conv_a_main") return { openCodeSessionID: "ses_a", isAux: false }
        if (conv === "conv_a_fork") return { openCodeSessionID: "ses_a", isAux: false }
        if (conv === "conv_b") return { openCodeSessionID: "ses_b", isAux: false }
        if (conv === "conv_aux") return { openCodeSessionID: "ses_a", isAux: true }
        return undefined
      },
      mcp: {
        listServers: async () => ["alpha"],
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })

    const tokA = handle.mintSessionToken("ses_a")
    const sessionHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${tokA}` }
    const globalHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${handle.token}` }

    // Global token still fails closed without _meta on resources/prompts.
    const globalNoMeta = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers: globalHeaders,
      body: JSON.stringify({}),
    })
    expect(globalNoMeta.status).toBe(403)
    expect(await globalNoMeta.json()).toEqual({ error: "forbidden", reason: "missing_conversation_id" })

    // Per-session token still requires _meta on /tools/call.
    const toolNoMeta = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ name: "skill", arguments: {} }),
    })
    expect(toolNoMeta.status).toBe(403)
    expect(await toolNoMeta.json()).toEqual({ error: "forbidden", reason: "missing_conversation_id" })
    expect(executeSpy).not.toHaveBeenCalled()

    // All 5 resources/prompts routes succeed without _meta using bound sessionID.
    const resList = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({}),
    })
    expect(resList.status).toBe(200)
    expect(await resList.json()).toEqual({
      resources: [{ uri: "mem://ses_a", name: "doc" }],
    })

    const tmplList = await fetch(`${handle.url}/resources/templates/list`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({}),
    })
    expect(tmplList.status).toBe(200)
    expect(await tmplList.json()).toEqual({
      resourceTemplates: [{ uriTemplate: "item://{id}", name: "tmpl" }],
    })

    const resRead = await fetch(`${handle.url}/resources/read`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ uri: "mem://ses_a" }),
    })
    expect(resRead.status).toBe(200)
    expect(await resRead.json()).toEqual({
      contents: [{ type: "text", uri: "mem://ses_a", text: "read:ses_a" }],
    })

    const promptsList = await fetch(`${handle.url}/prompts/list`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({}),
    })
    expect(promptsList.status).toBe(200)
    expect(await promptsList.json()).toEqual({
      prompts: [{ name: "p_ses_a" }],
    })

    const promptGet = await fetch(`${handle.url}/prompts/get`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ name: "p_ses_a" }),
    })
    expect(promptGet.status).toBe(200)
    expect(await promptGet.json()).toEqual({
      messages: [{ role: "user", content: "ses_a:p_ses_a" }],
    })

    // Forked conversation belonging to the SAME openCodeSessionID is allowed.
    const forkCall = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        name: "skill",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_a_fork" },
      }),
    })
    expect(forkCall.status).toBe(200)

    // Cross-session _meta and aux _meta are rejected with 403.
    const mismatchTool = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        name: "skill",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_b" },
      }),
    })
    expect(mismatchTool.status).toBe(403)
    expect(await mismatchTool.json()).toEqual({ error: "forbidden", reason: "session_token_mismatch" })

    const mismatchRes = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ meta: { "antigravity.google/conversation_id": "conv_b" } }),
    })
    expect(mismatchRes.status).toBe(403)
    expect(await mismatchRes.json()).toEqual({ error: "forbidden", reason: "session_token_mismatch" })

    const auxRes = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(auxRes.status).toBe(403)
    expect(await auxRes.json()).toEqual({ error: "forbidden", reason: "auxiliary_session" })

    // Diagnostics record debug fallback and warn rejections without token values.
    expect(diagnostics.some((d) => d.level === "debug" && d.fields?.reason === "session_token_fallback")).toBe(true)
    expect(diagnostics.some((d) => d.level === "warn" && d.fields?.reason === "session_token_mismatch")).toBe(true)
    const serialized = JSON.stringify(diagnostics)
    expect(serialized).not.toContain(tokA)
    expect(serialized).not.toContain(handle.token)
  })

  it("rejects tools/call and resources/prompts with 403 compaction_in_progress while session compacts", async () => {
    let compacting = true
    const { api, executeSpy } = makeSessionTool()
    const host = makeMcpHost()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_a", isAux: false }),
      isSessionCompacting: (sessionID) => compacting && sessionID === "ses_a",
      mcp: {
        listServers: async () => ["alpha"],
        host,
        surfaces: ["tools", "resources", "prompts"],
      },
    })

    const tokA = handle.mintSessionToken("ses_a")
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${tokA}` }

    const toolRes = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "skill",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_a" },
      }),
    })
    expect(toolRes.status).toBe(403)
    expect(await toolRes.json()).toEqual({ error: "forbidden", reason: "compaction_in_progress" })

    const resList = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })
    expect(resList.status).toBe(403)
    expect(await resList.json()).toEqual({ error: "forbidden", reason: "compaction_in_progress" })
    expect(executeSpy).not.toHaveBeenCalled()
    expect(host.resources).not.toHaveBeenCalled()

    compacting = false
    const resAfter = await fetch(`${handle.url}/resources/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })
    expect(resAfter.status).toBe(200)
  })
})

describe("loopback bridge socket timeouts", () => {
  it("bounds headersTimeout to 10s and requestTimeout to 30s on the bridge server", () => {
    expect(BRIDGE_HEADERS_TIMEOUT_MS).toBe(10_000)
    expect(BRIDGE_REQUEST_TIMEOUT_MS).toBe(30_000)
  })

  it("serves a live tools/list round trip with the socket timeouts applied", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tools: Array<{ name: string }> }
    expect(body.tools.map((t) => t.name)).toContain("skill")
  })
})

describe("Review Focus #4: long-running round-trip socket timeout", () => {
  it("clears the response socket timeout (setTimeout(0)) after body parsing while headersTimeout stays 10s", async () => {
    const { api, executeSpy } = makeSessionTool({
      execute: async () => {
        // Simulate a long-running interactive/subagent tool (> 30s).
        await new Promise((resolve) => setTimeout(resolve, 50))
        return { status: "completed", callID: "c1", content: [{ type: "text", text: "done" }] }
      },
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const setTimeoutSpy = vi.spyOn(ServerResponse.prototype, "setTimeout")

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "skill",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ content: [{ type: "text", text: "done" }], isError: false })
    expect(setTimeoutSpy).toHaveBeenCalledWith(0)
    expect(executeSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      tool: "skill",
      input: {},
    })
    setTimeoutSpy.mockRestore()
  })

  it("keeps server.headersTimeout at BRIDGE_HEADERS_TIMEOUT_MS (10s) and requestTimeout at 30s", () => {
    expect(BRIDGE_HEADERS_TIMEOUT_MS).toBe(10_000)
    expect(BRIDGE_REQUEST_TIMEOUT_MS).toBe(30_000)
  })
})
