// Purpose: Tests createOpencodeMcpCatalog: mirroring OpenCode MCP server configurations into the agy ACP MCP server list.
// Data & Logic Flow: entries are filtered by status, disabled servers excluded, then include and exclude, then mapped; skipped servers warn without leaking env values or headers; signature returns mcpSignature.
// Key Components: createOpencodeMcpCatalog, OpencodeMcpConfig mapping, disabled and header skipping, include and exclude precedence.

import { describe, expect, it, vi } from "vitest"
import { mcpSignature, toAcpMcpServers } from "../mcp-mirror"
import { createMcpServerSelection, createOpencodeMcpCatalog, listEnabledMcpServers } from "./opencode-mcp-catalog"

const transformList: readonly [string, unknown][] = [
  ["local", { type: "local", command: ["node", "server.mjs"], environment: { A: "1" } }],
  ["remote", { type: "remote", url: "http://127.0.0.1:4190/mcp/memory" }],
  ["headers", { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } }],
  ["disabled-server", { type: "local", command: "node" }],
]

function makeCatalog(options: { include?: string[]; exclude?: string[] } = {}) {
  const diagnostics: { level: string; message: string }[] = []
  const listStatus = vi.fn().mockResolvedValue({
    data: [{ status: "enabled" }, { status: "enabled" }, { status: "enabled" }, { status: "disabled" }],
  })
  const catalog = createOpencodeMcpCatalog({
    transform: { list: () => transformList },
    list: listStatus,
    include: options.include ?? [],
    exclude: options.exclude ?? [],
    onDiagnostic: (level, message) => diagnostics.push({ level, message }),
  })
  return { catalog, diagnostics, listStatus }
}

function localConfig(): unknown {
  return { type: "local", command: ["node", "server.mjs"], environment: { A: "1" } }
}

describe("createOpencodeMcpCatalog", () => {
  it("returns both enabled servers mapped through toAcpMcpServers", async () => {
    const { catalog } = makeCatalog()
    const servers = await catalog.list()
    const expected = toAcpMcpServers([
      { name: "local", type: "local", command: ["node", "server.mjs"] as unknown as string, environment: { A: "1" } },
      { name: "remote", type: "remote", url: "http://127.0.0.1:4190/mcp/memory" },
    ]).servers
    expect(servers).toEqual(expected)
  })

  it("excludes a disabled server and logs at debug level", async () => {
    const { catalog, diagnostics } = makeCatalog()
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["local", "remote"])
    expect(diagnostics).toContainEqual({
      level: "debug",
      message: 'ACP: skipping disabled MCP server "disabled-server"',
    })
  })

  it("skips a header-bearing remote server and logs the reason", async () => {
    const { catalog, diagnostics } = makeCatalog()
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["local", "remote"])
    expect(diagnostics).toContainEqual({
      level: "warn",
      message: 'ACP: skipping MCP server "headers": unsupported headers',
    })
  })

  it("applies include", async () => {
    const { catalog } = makeCatalog({ include: ["remote"] })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["remote"])
  })

  it("exclude wins over include", async () => {
    const { catalog } = makeCatalog({ include: ["local", "remote"], exclude: ["local"] })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["remote"])
  })

  it("signature returns mcpSignature for the filtered list", async () => {
    const { catalog } = makeCatalog({ include: ["local"] })
    const servers = await catalog.list()
    expect(catalog.signature(servers)).toBe(mcpSignature(servers))
  })

  it("treats every transform entry as enabled when status is unavailable", async () => {
    const diagnostics: { level: string; message: string }[] = []
    const catalog = createOpencodeMcpCatalog({
      transform: { list: () => transformList },
      list: async () => ({ data: undefined as unknown }),
      include: [],
      exclude: [],
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name).sort()).toEqual(["disabled-server", "local", "remote"])
  })

  it("matches OpenCode v2 status entries by name even when order differs", async () => {
    const diagnostics: { level: string; message: string }[] = []
    const catalog = createOpencodeMcpCatalog({
      transform: { list: () => transformList },
      list: async () => ({
        data: [
          { name: "disabled-server", status: { status: "disabled" } },
          { name: "headers", status: { status: "connected" } },
          { name: "remote", status: { status: "connected" } },
          { name: "local", status: { status: "connected" } },
        ],
      }),
      include: [],
      exclude: [],
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["local", "remote"])
    expect(diagnostics).toContainEqual({
      level: "debug",
      message: 'ACP: skipping disabled MCP server "disabled-server"',
    })
  })

  it("excludes a server whose config object sets disabled true even when status is unavailable", async () => {
    const diagnostics: { level: string; message: string }[] = []
    const catalog = createOpencodeMcpCatalog({
      transform: {
        list: () => [
          ["local", localConfig()],
          ["config-off", { type: "local", command: "node", disabled: true }],
        ],
      },
      list: async () => ({ data: undefined }),
      include: [],
      exclude: [],
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["local"])
    expect(diagnostics).toContainEqual({
      level: "debug",
      message: 'ACP: skipping disabled MCP server "config-off"',
    })
  })

  it("keeps legacy flat positional status shapes working", async () => {
    const catalog = createOpencodeMcpCatalog({
      transform: { list: () => [["local", localConfig()], ["remote", { type: "remote", url: "http://127.0.0.1:1/mcp" }]] },
      list: async () => ({ data: [{ status: "disabled" }, { status: "enabled" }] }),
      include: [],
      exclude: [],
    })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["remote"])
  })

  it("does not bleed a named disabled entry onto an omitted server at the same index", async () => {
    const catalog = createOpencodeMcpCatalog({
      transform: {
        list: () => [
          ["local", localConfig()],
          ["disabled-server", { type: "local", command: "node" }],
        ],
      },
      list: async () => ({
        data: [{ name: "disabled-server", status: { status: "disabled" } }],
      }),
      include: [],
      exclude: [],
    })
    const servers = await catalog.list()
    expect(servers.map((s) => s.name)).toEqual(["local"])
  })
})

describe("OpencodeMcpConfig mapping", () => {
  it("maps an array command through toAcpMcpServers", () => {
    const result = toAcpMcpServers([
      { name: "local", type: "local", command: ["node", "server.mjs"] as unknown as string, environment: { A: "1" } },
    ])
    expect(result.servers).toEqual([
      { name: "local", command: "node", args: ["server.mjs"], env: [{ name: "A", value: "1" }] },
    ])
  })
})

describe("listEnabledMcpServers", () => {
  const transformList: readonly [string, unknown][] = [
    ["local", { type: "local", command: ["node", "server.mjs"] as unknown as string }],
    ["remote", { type: "remote", url: "http://127.0.0.1:4190/mcp/memory" }],
    ["headers", { type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } }],
    ["disabled-server", { type: "local", command: "node" }],
  ]

  function makeOptions(overrides: { include?: string[]; exclude?: string[]; listStatus?: unknown } = {}) {
    return {
      transform: { list: () => transformList },
      list: async () => overrides.listStatus ?? { data: [{ status: "enabled" }, { status: "enabled" }, { status: "enabled" }, { status: "disabled" }] },
      include: overrides.include ?? [],
      exclude: overrides.exclude ?? [],
    }
  }

  it("returns enabled transform entries in list order", async () => {
    const configs = await listEnabledMcpServers(makeOptions())
    expect(configs.map((c) => c.name)).toEqual(["local", "remote", "headers"])
  })

  it("excludes disabled servers and logs at debug", async () => {
    const diagnostics: { level: string; message: string }[] = []
    const configs = await listEnabledMcpServers({ ...makeOptions(), onDiagnostic: (level, message) => diagnostics.push({ level, message }) })
    expect(configs.map((c) => c.name)).toEqual(["local", "remote", "headers"])
    expect(diagnostics).toContainEqual({ level: "debug", message: 'ACP: skipping disabled MCP server "disabled-server"' })
  })

  it("applies include", async () => {
    const configs = await listEnabledMcpServers(makeOptions({ include: ["remote"] }))
    expect(configs.map((c) => c.name)).toEqual(["remote"])
  })

  it("exclude wins over include", async () => {
    const configs = await listEnabledMcpServers(makeOptions({ include: ["local", "remote"], exclude: ["local"] }))
    expect(configs.map((c) => c.name)).toEqual(["remote"])
  })

  it("treats every transform entry as enabled when status is unavailable", async () => {
    const configs = await listEnabledMcpServers(makeOptions({ listStatus: { data: undefined as unknown } }))
    expect(configs.map((c) => c.name).sort()).toEqual(["disabled-server", "headers", "local", "remote"])
  })
})

describe("createMcpServerSelection", () => {
  const transformList: readonly [string, unknown][] = [
    ["local", { type: "local", command: ["node", "a.mjs"] as unknown as string }],
    ["remote", { type: "remote", url: "http://127.0.0.1:1/mcp" }],
    ["excluded", { type: "local", command: "node" }],
  ]

  function makeSelection(overrides: { include?: string[]; exclude?: string[] } = {}) {
    return createMcpServerSelection({
      transform: { list: () => transformList },
      list: async () => ({ data: [{ status: "enabled" }, { status: "enabled" }, { status: "disabled" }] }),
      include: overrides.include ?? [],
      exclude: overrides.exclude ?? [],
    })
  }

  it("lists selected servers in deterministic order", async () => {
    const selection = makeSelection()
    const configs = await selection.list()
    expect(configs.map((c) => c.name)).toEqual(["local", "remote"])
  })

  it("names returns selected server names in list order", async () => {
    const selection = makeSelection()
    expect(await selection.names()).toEqual(["local", "remote"])
  })

  it("applies include and exclude with exclude winning", async () => {
    const includeOnly = makeSelection({ include: ["excluded", "local"] })
    expect(await includeOnly.names()).toEqual(["local"])

    const excludeWins = makeSelection({ include: ["local", "remote"], exclude: ["local"] })
    expect(await excludeWins.names()).toEqual(["remote"])
  })

  it("excludes a disabled server even when include lists it", async () => {
    const selection = makeSelection({ include: ["excluded"] })
    expect(await selection.names()).toEqual([])
  })

  it("re-resolves on every call so toggles take effect", async () => {
    let enabled = true
    const selection = createMcpServerSelection({
      transform: { list: () => transformList },
      list: async () => ({ data: [{ status: "enabled" }, { status: "enabled" }, enabled ? { status: "enabled" } : { status: "disabled" }] }),
      include: [],
      exclude: [],
    })
    expect(await selection.names()).toEqual(["local", "remote", "excluded"])
    enabled = false
    expect(await selection.names()).toEqual(["local", "remote"])
  })
})
