// Purpose: Builds an McpCatalog mirroring OpenCode's enabled MCP servers into the agy ACP shape for a profile location.
// Data & Logic Flow: transform.list entries are filtered by ctx.mcp.list status, disabled servers excluded, then include and exclude, then mapped via toAcpMcpServers; skips warn via onDiagnostic without logging env values, headers, or URLs.
// Key Components: createOpencodeMcpCatalog, filterMcpServers, toAcpMcpServers, mcpSignature, onDiagnostic.

import type { AcpMcpServer, McpCatalog } from "../ports"
import { filterMcpServers, mcpSignature, toAcpMcpServers, type OpencodeMcpConfig } from "../mcp-mirror"

/**
 * Builds an `McpCatalog` that mirrors the OpenCode MCP servers enabled for
 * this location into the agy ACP shape.
 *
 * Server configurations come from a snapshot of the MCP editor transform
 * (`transform.list()` returns `[name, config]` entries) and status comes from
 * `ctx.mcp.list()`. Servers whose status is `"disabled"` (or whose `disabled`
 * flag is set) are excluded, then `include`/`exclude` filtering applies, then
 * `toAcpMcpServers` maps the remainder. Every skipped server is reported once
 * through the injected `onDiagnostic` callback. Environment values, headers
 * and URLs are never logged.
 */
export function createOpencodeMcpCatalog(options: {
  transform: { list(): readonly [string, unknown][] }
  list(): Promise<{ data: { status?: string; disabled?: boolean }[] } | { data?: unknown }>
  include: string[]
  exclude: string[]
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): McpCatalog {
  const { transform, list: listStatus, include, exclude, onDiagnostic = () => {} } = options

  async function list(): Promise<AcpMcpServer[]> {
    const entries = transform.list()
    let statusData: { status?: string; disabled?: boolean }[] = []
    try {
      const result = await listStatus()
      const data = result && typeof result === "object" && "data" in result ? (result as { data?: unknown }).data : undefined
      if (Array.isArray(data)) statusData = data as { status?: string; disabled?: boolean }[]
    } catch {
      // A status read failure must not fail the turn: proceed with every
      // transform entry treated as enabled.
    }

    // Status entries align positionally with the transform entries; fall back
    // to treating an entry as enabled when no status entry exists for it.
    const disabledNames = new Set<string>()
    entries.forEach(([name], index) => {
      const entry = statusData[index]
      if (!entry) return
      if (entry.status === "disabled" || entry.disabled === true) disabledNames.add(name)
    })

    const configs: OpencodeMcpConfig[] = []
    for (const [name, value] of entries) {
      if (disabledNames.has(name)) {
        onDiagnostic("warn", `ACP: skipping disabled MCP server "${name}"`)
        continue
      }
      configs.push({ name, ...(value as Record<string, unknown>) } as OpencodeMcpConfig)
    }

    const filtered = filterMcpServers(configs, include, exclude)
    const result = toAcpMcpServers(filtered)
    for (const { name, reason } of result.skipped) {
      onDiagnostic("warn", `ACP: skipping MCP server "${name}": ${reason}`)
    }
    return result.servers
  }

  return {
    list,
    signature: (servers: AcpMcpServer[]): string => mcpSignature(servers),
  }
}
