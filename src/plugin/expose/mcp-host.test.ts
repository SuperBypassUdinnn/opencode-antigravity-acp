// Purpose: Unit tests for structural detection and Promise adapter of the fork's ctx.mcp host API.
// Data & Logic Flow: detectMcpHostAPI inspects method presence only; when all four methods exist it returns an adapter that preserves this binding and unwraps { location, data } responses, rejecting malformed envelopes.
// Key Components: detectMcpHostAPI, MCP_HOST_METHOD_NAMES, BridgeMcpHostAPI

import { describe, expect, it } from "vitest"

import {
  MCP_HOST_METHOD_NAMES,
  detectMcpHostAPI,
  type McpHostMethodName,
} from "./mcp-host"

const RESOURCE_DATA = {
  resources: [
    { server: "fs", name: "readme", uri: "file:///readme", description: "Readme", mimeType: "text/markdown" },
  ],
  templates: [
    { server: "fs", name: "files", uriTemplate: "file:///{path}", description: "File template", mimeType: "text/plain" },
  ],
}

const PROMPT_DATA = [
  {
    server: "prompts",
    name: "summarize",
    title: "Summarize",
    description: "Summarize text",
    arguments: [{ name: "text", description: "Text to summarize", required: true }],
  },
]

const PROMPT_RESULT = {
  description: "Summarize result",
  messages: [{ role: "user" as const, content: "hello" }],
  _meta: { origin: "host" },
}

describe("MCP_HOST_METHOD_NAMES", () => {
  it("lists the four canonical host API method names in order", () => {
    expect(MCP_HOST_METHOD_NAMES).toEqual(["resources", "readResource", "prompts", "prompt"])
  })
})

describe("detectMcpHostAPI", () => {
  it("reports all methods missing for absent or non-record hosts and stock objects", () => {
    for (const candidate of [undefined, null, "not-an-object", 42, [], {}]) {
      const result = detectMcpHostAPI(candidate)
      expect(result.available).toBe(false)
      expect(result.missing).toEqual(["resources", "readResource", "prompts", "prompt"])
      expect(result.api).toBeUndefined()
    }

    const stock = {
      list: async () => [],
      transform: async () => [],
      reload: async () => undefined,
    }
    const result = detectMcpHostAPI(stock)
    expect(result.available).toBe(false)
    expect(result.missing).toEqual(["resources", "readResource", "prompts", "prompt"])
    expect(result.api).toBeUndefined()
  })

  it("reports only missing method names in canonical order for partial APIs", () => {
    const partial = {
      resources: async () => undefined,
      readResource: async () => undefined,
      prompts: "not-a-function",
    }
    const result = detectMcpHostAPI(partial)
    expect(result.available).toBe(false)
    expect(result.missing).toEqual(["prompts", "prompt"])
    expect(result.api).toBeUndefined()
  })

  it("returns an API only when all four methods are functions", () => {
    const host = {
      resources: async () => ({ location: {}, data: RESOURCE_DATA }),
      readResource: async () => ({ location: {}, data: undefined }),
      prompts: async () => ({ location: {}, data: PROMPT_DATA }),
      prompt: async () => ({ location: {}, data: PROMPT_RESULT }),
    }
    const result = detectMcpHostAPI(host)
    expect(result.available).toBe(true)
    expect(result.missing).toEqual([])
    expect(result.api).toBeDefined()
  })

  it("preserves the host object as this binding for every method", async () => {
    const host = {
      tag: "fork-host",
      async resources() {
        if (this.tag !== "fork-host") throw new Error("lost this binding: resources")
        return { location: {}, data: RESOURCE_DATA }
      },
      async readResource() {
        if (this.tag !== "fork-host") throw new Error("lost this binding: readResource")
        return {
          location: {},
          data: { server: "fs", uri: "file:///readme", contents: [{ type: "text", uri: "file:///readme", text: "hi" }] },
        }
      },
      async prompts() {
        if (this.tag !== "fork-host") throw new Error("lost this binding: prompts")
        return { location: {}, data: PROMPT_DATA }
      },
      async prompt() {
        if (this.tag !== "fork-host") throw new Error("lost this binding: prompt")
        return { location: {}, data: PROMPT_RESULT }
      },
    }
    const adapter = detectMcpHostAPI(host).api
    if (adapter === undefined) throw new Error("missing api adapter")

    await expect(adapter.resources({ sessionID: "ses_1" })).resolves.toEqual(RESOURCE_DATA)
    await expect(adapter.readResource({ sessionID: "ses_1", server: "fs", uri: "file:///readme" })).resolves.toEqual({
      server: "fs",
      uri: "file:///readme",
      contents: [{ type: "text", uri: "file:///readme", text: "hi" }],
    })
    await expect(adapter.prompts({ sessionID: "ses_1" })).resolves.toEqual(PROMPT_DATA)
    await expect(adapter.prompt({ sessionID: "ses_1", server: "prompts", name: "summarize" })).resolves.toEqual(
      PROMPT_RESULT,
    )
  })

  it("forwards inputs and unwraps { location, data } for all four methods", async () => {
    const calls: Array<{ method: McpHostMethodName; input: unknown }> = []
    const host = {
      async resources(input: unknown) {
        calls.push({ method: "resources", input })
        return { location: { provider: "mcp" }, data: RESOURCE_DATA }
      },
      async readResource(input: unknown) {
        calls.push({ method: "readResource", input })
        return { location: { provider: "mcp" }, data: undefined }
      },
      async prompts(input: unknown) {
        calls.push({ method: "prompts", input })
        return { location: { provider: "mcp" }, data: PROMPT_DATA }
      },
      async prompt(input: unknown) {
        calls.push({ method: "prompt", input })
        return { location: { provider: "mcp" }, data: PROMPT_RESULT }
      },
    }
    const adapter = detectMcpHostAPI(host).api
    if (adapter === undefined) throw new Error("missing api adapter")
    const resourcesInput = { sessionID: "ses_1", server: "fs" }
    const readInput = { sessionID: "ses_1", server: "fs", uri: "file:///readme" }
    const promptsInput = { sessionID: "ses_1" }
    const promptInput = { sessionID: "ses_1", server: "prompts", name: "summarize", args: { text: "hi" } }

    await expect(adapter.resources(resourcesInput)).resolves.toEqual(RESOURCE_DATA)
    await expect(adapter.readResource(readInput)).resolves.toBeUndefined()
    await expect(adapter.prompts(promptsInput)).resolves.toEqual(PROMPT_DATA)
    await expect(adapter.prompt(promptInput)).resolves.toEqual(PROMPT_RESULT)
    expect(calls).toEqual([
      { method: "resources", input: resourcesInput },
      { method: "readResource", input: readInput },
      { method: "prompts", input: promptsInput },
      { method: "prompt", input: promptInput },
    ])
  })

  it("rejects malformed host responses without a record data envelope", async () => {
    const malformedValues: unknown[] = [null, "text", 7, [], { location: {} }]
    for (const value of malformedValues) {
      const host = {
        resources: async () => value,
        readResource: async () => value,
        prompts: async () => value,
        prompt: async () => value,
      }
      const adapter = detectMcpHostAPI(host).api
      if (adapter === undefined) throw new Error("missing api adapter")
      await expect(adapter.resources({ sessionID: "ses_1" })).rejects.toThrow(/malformed response/i)
      await expect(adapter.readResource({ sessionID: "ses_1", server: "fs", uri: "file:///x" })).rejects.toThrow(
        /malformed response/i,
      )
      await expect(adapter.prompts({ sessionID: "ses_1" })).rejects.toThrow(/malformed response/i)
      await expect(adapter.prompt({ sessionID: "ses_1", server: "prompts", name: "x" })).rejects.toThrow(
        /malformed response/i,
      )
    }
  })

  it("propagates host rejections unchanged", async () => {
    const failure = new Error("host permission denied")
    const host = {
      resources: async () => {
        throw failure
      },
      readResource: async () => ({ location: {}, data: undefined }),
      prompts: async () => ({ location: {}, data: [] }),
      prompt: async () => ({ location: {}, data: undefined }),
    }
    const adapter = detectMcpHostAPI(host).api
    if (adapter === undefined) throw new Error("missing api adapter")
    await expect(adapter.resources({ sessionID: "ses_1" })).rejects.toBe(failure)
  })
})
