// Purpose: Tests toAcpMcpServers, filterMcpServers, mcpSignature: OpenCode MCP servers mapped to the agy stdio/http ACP shape.
// Data & Logic Flow: local servers map to command, args, env; remotes to http type; header-bearing remotes skip with a reason; include/exclude filter; signature ignores env values.
// Key Components: toAcpMcpServers, filterMcpServers, mcpSignature, skipped-server reasons.

import { describe, expect, it } from "vitest"
import { filterMcpServers, mcpSignature, toAcpMcpServers } from "./mcp-mirror"

describe("toAcpMcpServers", () => {
  it("maps a local server to the agy stdio shape", () => {
    const result = toAcpMcpServers([
      { name: "local", type: "local", command: "node", args: ["server.mjs"], environment: { TOKEN: "secret" } },
    ])
    expect(result.servers).toEqual([
      { name: "local", command: "node", args: ["server.mjs"], env: [{ name: "TOKEN", value: "secret" }] },
    ])
    expect(result.skipped).toEqual([])
  })

  it("maps a remote server to the agy http shape", () => {
    const result = toAcpMcpServers([{ name: "remote", type: "remote", url: "http://127.0.0.1:4190/mcp/memory" }])
    expect(result.servers).toEqual([
      { name: "remote", type: "http", url: "http://127.0.0.1:4190/mcp/memory" },
    ])
    expect(result.skipped).toEqual([])
  })

  it("skips a remote server with headers and reports the reason", () => {
    const result = toAcpMcpServers([
      { name: "remote", type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } },
    ])
    expect(result.servers).toEqual([])
    expect(result.skipped).toEqual([{ name: "remote", reason: "unsupported headers" }])
  })
})

describe("filterMcpServers", () => {
  const servers = [
    { name: "a", type: "local" as const, command: "node" },
    { name: "b", type: "local" as const, command: "node" },
  ]

  it("keeps only included servers when include is set", () => {
    expect(filterMcpServers(servers, ["a"], []).map((s) => s.name)).toEqual(["a"])
  })

  it("excludes win over include", () => {
    expect(filterMcpServers(servers, ["a", "b"], ["a"]).map((s) => s.name)).toEqual(["b"])
  })

  it("empty include keeps every server", () => {
    expect(filterMcpServers(servers, [], []).map((s) => s.name)).toEqual(["a", "b"])
  })
})

describe("mcpSignature", () => {
  it("produces a stable signature that ignores ordering", () => {
    const a = [{ name: "a", command: "node" }, { name: "b", command: "node" }]
    const b = [{ name: "b", command: "node" }, { name: "a", command: "node" }]
    expect(mcpSignature(a)).toBe(mcpSignature(b))
  })

  it("differs when the server set differs", () => {
    const a = [{ name: "a", command: "node" }]
    const b = [{ name: "a", command: "node" }, { name: "b", command: "node" }]
    expect(mcpSignature(a)).not.toBe(mcpSignature(b))
  })

  it("excludes environment values from the signature", () => {
    const secret = [{ name: "a", command: "node", env: [{ name: "TOKEN", value: "secret-value" }] }]
    const plain = [{ name: "a", command: "node" }]
    expect(mcpSignature(secret)).toBe(mcpSignature(plain))
  })
})
