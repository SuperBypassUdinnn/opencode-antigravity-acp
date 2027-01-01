// Purpose: Builds an McpCatalog mirroring OpenCode's enabled MCP servers into the agy ACP shape, plus a
// reusable selection helper for the bridge transport.
// Data & Logic Flow: transform entries are filtered by ctx.mcp.list status, disabled servers excluded,
// then include and exclude, then mapped via toAcpMcpServers; `listEnabledMcpServers` returns the selected
// configs and `createMcpServerSelection` exposes `list()`/`names()` over them; other skips warn via
// onDiagnostic without logging env values, headers, or URLs.
// Key Components: createOpencodeMcpCatalog, listEnabledMcpServers, createMcpServerSelection, filterMcpServers, toAcpMcpServers, mcpSignature, onDiagnostic.

import type { AcpMcpServer, McpCatalog } from "../ports"
import { filterMcpServers, mcpSignature, toAcpMcpServers, type OpencodeMcpConfig } from "../mcp-mirror"

interface McpStatusEntry {
  name?: unknown
  status?: unknown
  disabled?: unknown
}

function isStatusEntryDisabled(entry: McpStatusEntry | undefined): boolean {
  if (entry === undefined) return false
  if (entry.disabled === true) return true
  const status = entry.status
  if (typeof status === "string") return status === "disabled"
  if (status !== null && typeof status === "object" && !Array.isArray(status)) {
    return (status as { status?: unknown }).status === "disabled"
  }
  return false
}

interface McpServerSelectionOptions {
  transform: { list(): readonly [string, unknown][] }
  list(): Promise<unknown>
  include: string[]
  exclude: string[]
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

/**
 * Resolve the enabled MCP server configurations for this location: transform
 * entries filtered by status (disabled config/status excluded), with status
 * read failures falling back to every transform entry, then include/exclude
 * (exclude wins). Disabled servers are logged at debug. The result preserves
 * transform list order and is deterministic across calls.
 */
export async function listEnabledMcpServers(options: McpServerSelectionOptions): Promise<OpencodeMcpConfig[]> {
  const { transform, list: listStatus, include, exclude, onDiagnostic = () => {} } = options
  const entries = transform.list()
  let statusEntries: McpStatusEntry[] = []
  try {
    const result = await listStatus()
    const data =
      result !== null && typeof result === "object" && "data" in result
        ? (result as { data?: unknown }).data
        : undefined
    if (Array.isArray(data)) {
      statusEntries = data.filter(
        (item): item is McpStatusEntry =>
          item !== null && typeof item === "object" && !Array.isArray(item),
      )
    }
  } catch {
    // A status read failure must not fail the turn: proceed with every
    // transform entry treated as enabled unless its config disables it.
  }

  const statusByName = new Map<string, McpStatusEntry>()
  for (const entry of statusEntries) {
    if (typeof entry.name === "string" && entry.name.length > 0) {
      statusByName.set(entry.name, entry)
    }
  }

  const disabledNames = new Set<string>()
  entries.forEach(([name, value], index) => {
    const config =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
    const positionalEntry = statusEntries[index]
    const positionalHasName =
      typeof positionalEntry?.name === "string" && positionalEntry.name.length > 0
    const statusEntry = statusByName.get(name) ?? (positionalHasName ? undefined : positionalEntry)
    if (config?.disabled === true || isStatusEntryDisabled(statusEntry)) {
      disabledNames.add(name)
    }
  })

  const configs: OpencodeMcpConfig[] = []
  for (const [name, value] of entries) {
    if (disabledNames.has(name)) {
      onDiagnostic("debug", `ACP: skipping disabled MCP server "${name}"`)
      continue
    }
    configs.push({ name, ...(value as Record<string, unknown>) } as OpencodeMcpConfig)
  }

  return filterMcpServers(configs, include, exclude)
}

/**
 * Factory for a reusable MCP server selection over a transform/subscription
 * surface. `list()` returns the selected `OpencodeMcpConfig[]`; `names()`
 * returns their names in deterministic list order. Each call re-resolves the
 * transform and status so server toggles take effect on the next resolution.
 */
export function createMcpServerSelection(options: McpServerSelectionOptions): {
  list(): Promise<OpencodeMcpConfig[]>
  names(): Promise<string[]>
} {
  return {
    list: () => listEnabledMcpServers(options),
    names: async () => (await listEnabledMcpServers(options)).map((config) => config.name),
  }
}

/**
 * Builds an `McpCatalog` that mirrors the OpenCode MCP servers enabled for
 * this location into the agy ACP shape.
 *
 * Server configurations come from a snapshot of the MCP editor transform
 * (`transform.list()` returns `[name, config]` entries) and status comes from
 * `ctx.mcp.list()`. OpenCode v2 returns status entries keyed by `name` with a
 * nested `{ status: { status } }` shape; legacy flat positional shapes are
 * still accepted. Servers whose status is `"disabled"` (or whose config
 * `disabled` flag is true) are excluded, then `include`/`exclude` filtering
 * applies, then `toAcpMcpServers` maps the remainder. Every skipped server is
 * reported once through the injected `onDiagnostic` callback. Environment
 * values, headers and URLs are never logged.
 */
export function createOpencodeMcpCatalog(options: McpServerSelectionOptions): McpCatalog {
  const { onDiagnostic = () => {} } = options
  const selection = createMcpServerSelection(options)

  async function list(): Promise<AcpMcpServer[]> {
    const configs = await selection.list()
    const result = toAcpMcpServers(configs)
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
