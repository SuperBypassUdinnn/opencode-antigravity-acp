// Purpose: unit tests for stdio aggregator in local capability mode and loopback HTTP proxy mode.
// Data & Logic Flow: createAggregator routes initialize/tools/list/tools/call either to local CAPABILITIES
// adapters (now empty after gamepad-list removal) or to mocked HTTP fetch calls when bridgeUrl and
// bridgeToken are both present; runAggregator reads env and exits 0 on stdin end.
// Key Components: createAggregator, runAggregator, normalizeAllowlist

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"

import type { CapabilityAdapter } from "./capabilities/types"
import { CapabilityError } from "./capabilities/types"
import { createAggregator, normalizeAllowlist, runAggregator } from "./aggregator"

const BRIDGE_URL = "http://127.0.0.1:43210"
const BRIDGE_TOKEN = "super-secret-bearer-token-value-123456"

function stubCapabilityAdapter(text: string, shouldFail = false): CapabilityAdapter {
  return {
    id: "synthetic-cap",
    toolName: "synthetic-cap",
    description: "stub adapter",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      if (shouldFail) throw new CapabilityError("synthetic-cap", "call")
      return { text }
    },
  }
}

async function handle(router: ReturnType<typeof createAggregator>, line: string): Promise<unknown> {
  const response = await router.handle(line)
  return response === null ? null : JSON.parse(response)
}

function captureStdinListeners(): () => void {
  const beforeData = new Set(process.stdin.listeners("data"))
  const beforeEnd = new Set(process.stdin.listeners("end"))
  return () => {
    for (const listener of process.stdin.listeners("data")) {
      if (!beforeData.has(listener)) {
        process.stdin.removeListener("data", listener as (chunk: Buffer | string) => void)
      }
    }
    for (const listener of process.stdin.listeners("end")) {
      if (!beforeEnd.has(listener)) {
        process.stdin.removeListener("end", listener as () => void)
      }
    }
  }
}

describe("aggregator local mode (no capabilities registered)", () => {
  it("registers no local capabilities: tools/list is empty", async () => {
    const router = createAggregator({ allowlist: ["synthetic-cap"] })
    const response = (await handle(router, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }
    }
    expect(response.result.tools).toEqual([])
  })

  it("initializes with the MCP handshake result", async () => {
    const router = createAggregator({ allowlist: ["synthetic-cap"] })
    const response = (await handle(router, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" }))) as {
      result: { protocolVersion: string; serverInfo: { name: string } }
    }
    expect(response.result.protocolVersion).toBe("2025-11-25")
    expect(response.result.serverInfo.name).toBe("opencode-tools")
  })

  it("tools/call for any name yields a protocol error (no adapters registered)", async () => {
    const router = createAggregator({ allowlist: ["synthetic-cap"] })
    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "synthetic-cap", arguments: {} } }),
    )) as { error: { code: number; message: string } }
    expect(response.error.code).toBe(-32601)
    expect(response.error.message).toBe("method not found")
  })

  it("normalizeAllowlist drops unknown ids, blanks, and duplicates", () => {
    expect(normalizeAllowlist(["bogus", "", " ", "bogus"])).toEqual([])
    expect(normalizeAllowlist([])).toEqual([])
    expect(normalizeAllowlist(["synthetic-cap"])).toEqual([])
  })

  it("runAggregator exits 0 on stdin end without hanging", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    const cleanupListeners = captureStdinListeners()

    try {
      void runAggregator()
      expect(exitSpy).not.toHaveBeenCalled()

      process.stdin.emit("end")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      cleanupListeners()
      exitSpy.mockRestore()
      writeSpy.mockRestore()
    }
  })

  it("does not start automatically on module import", () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
    expect(exitSpy).not.toHaveBeenCalled()
    exitSpy.mockRestore()
  })
})

describe("proxy mode", () => {
  it("forwards tools/list via GET with bearer auth and normalizes trailing slash", async () => {
    const mockTools = [
      {
        name: "subagent",
        description: "Launch a subagent",
        inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
      },
    ]
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ tools: mockTools }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const diagnostics: string[] = []
    const router = createAggregator({
      allowlist: ["preset:v1"],
      bridgeUrl: `${BRIDGE_URL}///`,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
    )) as { result: { tools: typeof mockTools } }

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${BRIDGE_URL}/tools/list`)
    expect(init?.method).toBe("GET")
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${BRIDGE_TOKEN}`)
    expect(response.result).toEqual({ tools: mockTools })
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_TOKEN)
  })

  it("returns empty tools list on HTTP error, network throw, or invalid JSON without leaking token", async () => {
    const diagnostics: string[] = []
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: `denied ${BRIDGE_TOKEN}` }), { status: 403 }))
      .mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${BRIDGE_URL} ${BRIDGE_TOKEN}`))
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ tools: "not-an-array" }), { status: 200 }))

    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    for (let i = 1; i <= 4; i++) {
      const response = (await handle(
        router,
        JSON.stringify({ jsonrpc: "2.0", id: 100 + i, method: "tools/list" }),
      )) as { result: { tools: unknown[] } }
      expect(response.result).toEqual({ tools: [] })
      expect(JSON.stringify(response)).not.toContain(BRIDGE_TOKEN)
    }
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_TOKEN)
  })

  it("forwards tools/call with name, arguments, and params._meta via POST and returns MCP result", async () => {
    const mcpResult = { content: [{ type: "text", text: "ok" }], isError: false }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(mcpResult), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: `${BRIDGE_URL}/`,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    const meta = { "antigravity.google/conversation_id": "conv-abc-123" }
    const args = { prompt: "sensitive-arg-payload", agent: "research" }
    const response = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "subagent", arguments: args, _meta: meta },
      }),
    )) as { result: typeof mcpResult }

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${BRIDGE_URL}/tools/call`)
    expect(init?.method).toBe("POST")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe(`Bearer ${BRIDGE_TOKEN}`)
    expect(headers.get("content-type")).toBe(`application/json`)
    expect(JSON.parse(String(init?.body))).toEqual({
      name: "subagent",
      arguments: args,
      meta,
    })
    expect(response.result).toEqual(mcpResult)
  })

  it("omits meta when params._meta is absent", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ content: [{ type: "text", text: "done" }], isError: false }), { status: 200 }),
    )
    const router = createAggregator({
      allowlist: ["skill"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "skill", arguments: { id: "x" } } }),
    )
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).toEqual({ name: "skill", arguments: { id: "x" } })
    expect(Object.hasOwn(body, "meta")).toBe(false)
  })

  it("returns structured isError: true on HTTP error, network throw, or invalid response without leaking token or payload", async () => {
    const secretPayload = "do-not-leak-this-argument-payload"
    const diagnostics: string[] = []
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: `forbidden ${BRIDGE_TOKEN}` }), { status: 403 }))
      .mockRejectedValueOnce(new Error(`fetch failed ${BRIDGE_TOKEN} ${secretPayload}`))
      .mockResolvedValueOnce(new Response("bad-json", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ content: "wrong-type" }), { status: 200 }))

    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    for (let i = 1; i <= 4; i++) {
      const response = (await handle(
        router,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 200 + i,
          method: "tools/call",
          params: { name: "subagent", arguments: { secret: secretPayload } },
        }),
      )) as { result: { content: Array<{ type: string; text: string }>; isError: boolean }; error?: unknown }
      expect(response.error).toBeUndefined()
      expect(response.result.isError).toBe(true)
      expect(response.result.content[0]?.type).toBe("text")
      const serialized = JSON.stringify(response)
      expect(serialized).not.toContain(BRIDGE_TOKEN)
      expect(serialized).not.toContain(secretPayload)
    }
    const diagText = diagnostics.join("\n")
    expect(diagText).not.toContain(BRIDGE_TOKEN)
    expect(diagText).not.toContain(secretPayload)
  })

  it("fails closed with isError: true when tools/call name is missing or empty", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "", arguments: {} } }),
    )) as { result: { content: Array<{ type: string; text: string }>; isError: boolean } }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(response.result.isError).toBe(true)
  })

  it("answers server/discover with -32601 and initialize with 2025-11-25 in proxy mode", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const router = createAggregator({
      allowlist: ["preset:v1"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    const discover = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 30, method: "server/discover" }),
    )) as { error: { code: number; message: string } }
    expect(discover.error).toEqual({ code: -32601, message: "method not found" })

    const init = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 31, method: "initialize" }),
    )) as { result: { protocolVersion: string; serverInfo: { name: string } } }
    expect(init.result.protocolVersion).toBe("2025-11-25")
    expect(init.result.serverInfo.name).toBe("opencode-tools")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("falls back to local mode when only one of bridgeUrl or bridgeToken is set", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const diagnostics: string[] = []
    const router = createAggregator({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/list" }),
    )) as { result: { tools: Array<{ name: string }> } }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(response.result.tools.map((tool) => tool.name)).toEqual([])
    expect(diagnostics.some((message) => message.includes("partial bridge config"))).toBe(true)
    expect(diagnostics.some((message) => message.includes("registered=0"))).toBe(true)
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_URL)
  })

  it("runAggregator wires ACP_TOOL_BRIDGE_URL and ACP_TOOL_BRIDGE_TOKEN into proxy mode", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ tools: [{ name: "subagent", description: "d", inputSchema: { type: "object" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
    const writes: string[] = []
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk))
      return true
    })
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const cleanupListeners = captureStdinListeners()

    process.env.ACP_TOOL_EXPOSE_ALLOWLIST = "preset:v1"
    process.env.ACP_TOOL_BRIDGE_URL = BRIDGE_URL
    process.env.ACP_TOOL_BRIDGE_TOKEN = BRIDGE_TOKEN

    try {
      void runAggregator()
      process.stdin.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/list" })}\n`)
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${BRIDGE_URL}/tools/list`)
      expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${BRIDGE_TOKEN}`)
      expect(writes).toHaveLength(1)
      const parsed = JSON.parse(writes[0]!) as { result: { tools: Array<{ name: string }> } }
      expect(parsed.result.tools.map((tool) => tool.name)).toEqual(["subagent"])

      process.stdin.emit("end")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      cleanupListeners()
      stderrSpy.mockRestore()
      writeSpy.mockRestore()
      exitSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  it("advertises only tools capability in local mode and defaults to tools in proxy mode", async () => {
    const localRouter = createAggregator({
      allowlist: [],
      surfaces: ["tools", "resources", "prompts"],
    })
    const localInit = (await handle(
      localRouter,
      JSON.stringify({ jsonrpc: "2.0", id: 60, method: "initialize" }),
    )) as { result: { capabilities: Record<string, unknown> } }
    expect(localInit.result.capabilities).toEqual({ tools: {} })

    const localResources = (await handle(
      localRouter,
      JSON.stringify({ jsonrpc: "2.0", id: 61, method: "resources/list" }),
    )) as { error: { code: number } }
    expect(localResources.error.code).toBe(-32601)

    const localPrompts = (await handle(
      localRouter,
      JSON.stringify({ jsonrpc: "2.0", id: 62, method: "prompts/list" }),
    )) as { error: { code: number } }
    expect(localPrompts.error.code).toBe(-32601)

    const proxyDefault = createAggregator({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: vi.fn<typeof fetch>(),
    })
    const proxyInit = (await handle(
      proxyDefault,
      JSON.stringify({ jsonrpc: "2.0", id: 63, method: "initialize" }),
    )) as { result: { capabilities: Record<string, unknown> } }
    expect(proxyInit.result.capabilities).toEqual({ tools: {} })

    const disabledResources = (await handle(
      proxyDefault,
      JSON.stringify({ jsonrpc: "2.0", id: 64, method: "resources/list" }),
    )) as { error: { code: number } }
    expect(disabledResources.error.code).toBe(-32601)

    const disabledPrompts = (await handle(
      proxyDefault,
      JSON.stringify({ jsonrpc: "2.0", id: 65, method: "prompts/get", params: { name: "p" } }),
    )) as { error: { code: number } }
    expect(disabledPrompts.error.code).toBe(-32601)
  })

  it("advertises enabled MCP surfaces and proxies resources/templates/prompts methods", async () => {
    const meta = { "antigravity.google/conversation_id": "conv-mcp-1" }
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ resources: [{ uri: "file:///a", name: "a" }], nextCursor: "c1" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ resourceTemplates: [{ uriTemplate: "file:///{p}", name: "t" }], nextCursor: "c2" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ contents: [{ type: "text", uri: "file:///a", text: "secret-content" }] }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ prompts: [{ name: "summarize" }], nextCursor: "c3" }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            description: "Summary prompt",
            messages: [{ role: "user", content: { type: "text", text: "hi" } }],
            _meta: { source: "host" },
          }),
          { status: 200 },
        ),
      )

    const router = createAggregator({
      allowlist: [],
      bridgeUrl: `${BRIDGE_URL}/`,
      bridgeToken: BRIDGE_TOKEN,
      surfaces: ["resources", "prompts", "resources"],
      fetchImpl: fetchMock,
    })

    const init = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 70, method: "initialize" }),
    )) as { result: { capabilities: Record<string, unknown> } }
    expect(init.result.capabilities).toEqual({ tools: {}, resources: {}, prompts: {} })

    const resList = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 71,
        method: "resources/list",
        params: { _meta: meta, cursor: "cur0", ignored: true },
      }),
    )) as { result: Record<string, unknown> }
    expect(resList.result).toEqual({ resources: [{ uri: "file:///a", name: "a" }], nextCursor: "c1" })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${BRIDGE_URL}/resources/list`)
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ meta, cursor: "cur0" })

    const tmplList = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 72,
        method: "resources/templates/list",
        params: { _meta: meta, cursor: "tcur" },
      }),
    )) as { result: Record<string, unknown> }
    expect(tmplList.result).toEqual({ resourceTemplates: [{ uriTemplate: "file:///{p}", name: "t" }], nextCursor: "c2" })
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`${BRIDGE_URL}/resources/templates/list`)
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ meta, cursor: "tcur" })

    const resRead = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 73,
        method: "resources/read",
        params: { uri: "file:///a", server: "fs", _meta: meta, extra: "drop" },
      }),
    )) as { result: Record<string, unknown> }
    expect(resRead.result).toEqual({ contents: [{ type: "text", uri: "file:///a", text: "secret-content" }] })
    expect(fetchMock.mock.calls[2]?.[0]).toBe(`${BRIDGE_URL}/resources/read`)
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ uri: "file:///a", server: "fs", meta })

    const promptsList = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 74,
        method: "prompts/list",
        params: { _meta: meta, cursor: "pcur" },
      }),
    )) as { result: Record<string, unknown> }
    expect(promptsList.result).toEqual({ prompts: [{ name: "summarize" }], nextCursor: "c3" })
    expect(fetchMock.mock.calls[3]?.[0]).toBe(`${BRIDGE_URL}/prompts/list`)
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({ meta, cursor: "pcur" })

    const promptGet = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 75,
        method: "prompts/get",
        params: { name: "summarize", arguments: { text: "body" }, server: "notes", _meta: meta, extra: 1 },
      }),
    )) as { result: Record<string, unknown> }
    expect(promptGet.result).toEqual({
      description: "Summary prompt",
      messages: [{ role: "user", content: { type: "text", text: "hi" } }],
      _meta: { source: "host" },
    })
    expect(fetchMock.mock.calls[4]?.[0]).toBe(`${BRIDGE_URL}/prompts/get`)
    expect(JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body))).toEqual({
      name: "summarize",
      arguments: { text: "body" },
      server: "notes",
      meta,
    })
  })

  it("returns -32602 for invalid params and -32603 for upstream errors without leaking secrets", async () => {
    const diagnostics: string[] = []
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: BRIDGE_TOKEN }), { status: 403 }))
      .mockRejectedValueOnce(new Error(`boom ${BRIDGE_TOKEN}`))
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ contents: "bad" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: "bad" }), { status: 200 }))

    const router = createAggregator({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      surfaces: ["tools", "resources", "prompts"],
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    const badRead = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 80, method: "resources/read", params: { uri: "   " } }),
    )) as { error: { code: number } }
    expect(badRead.error.code).toBe(-32602)

    const badPromptName = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 81, method: "prompts/get", params: { name: "" } }),
    )) as { error: { code: number } }
    expect(badPromptName.error.code).toBe(-32602)

    const badPromptArgs = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 82, method: "prompts/get", params: { name: "p", arguments: ["bad"] } }),
    )) as { error: { code: number } }
    expect(badPromptArgs.error.code).toBe(-32602)
    expect(fetchMock).not.toHaveBeenCalled()

    const requests = [
      { jsonrpc: "2.0", id: 83, method: "resources/list", params: {} },
      { jsonrpc: "2.0", id: 84, method: "resources/templates/list", params: {} },
      { jsonrpc: "2.0", id: 85, method: "prompts/list", params: {} },
      { jsonrpc: "2.0", id: 86, method: "resources/read", params: { uri: "file:///a" } },
      { jsonrpc: "2.0", id: 87, method: "prompts/get", params: { name: "p" } },
    ]
    for (const req of requests) {
      const response = (await handle(router, JSON.stringify(req))) as { error: { code: number; message: string } }
      expect(response.error.code).toBe(-32603)
      expect(JSON.stringify(response)).not.toContain(BRIDGE_TOKEN)
    }
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_TOKEN)
  })

  it("runAggregator parses ACP_MCP_SURFACES, ignores unknown entries, and always keeps tools", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
    const writes: string[] = []
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk))
      return true
    })
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const cleanupListeners = captureStdinListeners()

    process.env.ACP_TOOL_EXPOSE_ALLOWLIST = ""
    process.env.ACP_TOOL_BRIDGE_URL = BRIDGE_URL
    process.env.ACP_TOOL_BRIDGE_TOKEN = BRIDGE_TOKEN
    process.env.ACP_MCP_SURFACES = "resources, unknown, prompts, resources"

    try {
      void runAggregator()
      process.stdin.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 90, method: "initialize" })}\n`)
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(writes).toHaveLength(1)
      const parsed = JSON.parse(writes[0]!) as { result: { capabilities: Record<string, unknown> } }
      expect(parsed.result.capabilities).toEqual({ tools: {}, resources: {}, prompts: {} })

      process.stdin.emit("end")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      cleanupListeners()
      stderrSpy.mockRestore()
      writeSpy.mockRestore()
      exitSpy.mockRestore()
    }
  })
})
