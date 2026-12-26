// Purpose: Map OpenCode MCP server configs to the agy ACP mcpServers shape and compute a stable signature.
// Data & Logic Flow: filterMcpServers applies include/exclude rules; toAcpMcpServers maps servers; mcpSignature hashes the server list.
// Key Components: OpencodeMcpConfig, McpMirrorResult interfaces, filterMcpServers, toAcpMcpServers, mcpSignature.

import { createHash } from "node:crypto"
import type { AcpMcpServer } from "./ports"

/**
 * The shape of one OpenCode MCP server configuration as read from the MCP
 * editor transform snapshot (`ctx.mcp.transform`).
 */
export interface OpencodeMcpConfig {
  name: string
  type: "local" | "remote"
  command?: string
  args?: string[]
  environment?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface McpMirrorResult {
  servers: AcpMcpServer[]
  skipped: { name: string; reason: string }[]
}

/**
 * Keep only servers that pass the include/exclude filter. Exclude always wins
 * over include. An empty include list means every enabled server passes.
 */
export function filterMcpServers(
  servers: OpencodeMcpConfig[],
  include: string[],
  exclude: string[],
): OpencodeMcpConfig[] {
  const excludeSet = new Set(exclude)
  const includeSet = new Set(include)
  return servers.filter((server) => {
    if (excludeSet.has(server.name)) return false
    if (includeSet.size > 0 && !includeSet.has(server.name)) return false
    return true
  })
}

/**
 * Map OpenCode MCP server configurations to the agy ACP `mcpServers` shape.
 *
 * The stdio environment is emitted as `{ name, value }` entries: probe 34
 * confirmed agy passes those entries to the MCP server while the string form
 * `["KEY=VALUE"]` is accepted by `session/new` but silently ignored. Remote
 * servers that carry headers are skipped with the reason `"unsupported
 * headers"` because agy's header shape is not verified; neither headers nor
 * environment values appear in the signature or any persisted record.
 */
export function toAcpMcpServers(servers: OpencodeMcpConfig[]): McpMirrorResult {
  const serversOut: AcpMcpServer[] = []
  const skipped: { name: string; reason: string }[] = []
  for (const server of servers) {
    if (server.type === "remote") {
      if (server.headers && Object.keys(server.headers).length > 0) {
        skipped.push({ name: server.name, reason: "unsupported headers" })
        continue
      }
      serversOut.push({ name: server.name, type: "http", url: server.url })
      continue
    }
    const env: { name: string; value: string }[] = []
    if (server.environment) {
      for (const [name, value] of Object.entries(server.environment)) {
        env.push({ name, value })
      }
    }
    // OpenCode passes the local-server command as an array
    // (`["node", "/path/server.mjs"]`), while agy expects `command` to be a
    // string with the remaining entries in `args`.
    let command = typeof server.command === "string" ? server.command : ""
    let args = Array.isArray(server.args) ? [...server.args] : []
    if (Array.isArray(server.command)) {
      command = server.command[0] ?? ""
      args = [...server.command.slice(1), ...args]
    }
    serversOut.push({ name: server.name, command, args, env })
  }
  return { servers: serversOut, skipped }
}

/**
 * A stable signature over the mirrored server list. Sorting by name makes it
 * independent of ordering. Environment values, headers and URLs are never
 * included, so no secret or address reaches persisted storage.
 */
export function mcpSignature(servers: AcpMcpServer[]): string {
  const stable = [...servers].sort((a, b) => a.name.localeCompare(b.name))
  const payload = stable.map((server) => ({
    name: server.name,
    command: server.command,
    args: server.args,
    type: server.type,
  }))
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex")
}
