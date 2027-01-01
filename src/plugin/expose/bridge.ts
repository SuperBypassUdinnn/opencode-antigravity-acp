// Purpose: bridge entry builder: allowlist (+ optional loopback bridge credentials) -> aggregator stdio descriptor; null when empty.
// Data & Logic Flow: when both bridgeUrl and bridgeToken are non-empty, buildBridgeEntry expands allowlist tokens, strips HARD_DENYLIST entries, and emits ACP_TOOL_EXPOSE_ALLOWLIST/ACP_TOOL_BRIDGE_URL/ACP_TOOL_BRIDGE_TOKEN; otherwise it falls back to local-only normalizeAllowlist and returns null when empty.
// Key Components: buildBridgeEntry, resolveAggregatorEntryPath
//
// Full detail: converts an allowlist (and optional loopback HTTP bridge URL
// and bearer token) into the AcpMcpServer stdio descriptor that launches the
// aggregator. When both bridgeUrl and bridgeToken are non-empty strings after
// trimming, presets expand via expandAllowlistTokens, non-overridable
// HARD_DENYLIST tokens are removed while preserving order, and all three env
// entries are injected. When bridgeUrl or bridgeToken is absent or empty
// (stock host or partial config), it fails closed to local-only
// normalizeAllowlist so OpenCode tool tokens and presets yield null while
// any explicitly registered local capability still builds a standalone
// descriptor. The aggregator path is resolved by walking import.meta.url
// ancestors to the nearest package.json and joining
// dist/src/plugin/expose/aggregator.js.

import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import type { AcpMcpServer } from "../acp/ports"
import type { BridgeSurface } from "./mcp-host"

import { normalizeAllowlist, normalizeSurfaces } from "./aggregator"
import { HARD_DENYLIST, expandAllowlistTokens } from "./allowlist"
import { nonEmptyString } from "./guards"

const BRIDGE_NAME = "opencode-tools"
const AGGREGATOR_REL = join("dist", "src", "plugin", "expose", "aggregator.js")

export function resolveAggregatorEntryPath(fromUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(fromUrl))
  let pkgRoot: string | null = null
  for (;;) {
    if (existsSync(join(dir, "package.json"))) {
      pkgRoot = dir
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const base = pkgRoot ?? dirname(fileURLToPath(import.meta.url))
  return join(base, AGGREGATOR_REL)
}

export function buildBridgeEntry(opts: {
  allowlist: string[]
  bridgeUrl?: string
  bridgeToken?: string
  mcpSurfaces?: ReadonlyArray<BridgeSurface>
}): AcpMcpServer | null {
  const bridgeUrl = nonEmptyString(opts.bridgeUrl)
  const bridgeToken = nonEmptyString(opts.bridgeToken)
  if (bridgeUrl !== undefined && bridgeToken !== undefined) {
    const effective = expandAllowlistTokens(opts.allowlist).filter((token) => !HARD_DENYLIST.has(token))
    let surfaces: BridgeSurface[] | undefined
    if (opts.mcpSurfaces !== undefined) {
      surfaces = normalizeSurfaces(opts.mcpSurfaces)
    }
    if (effective.length === 0 && surfaces === undefined) return null
    return {
      name: BRIDGE_NAME,
      command: "node",
      args: [resolveAggregatorEntryPath()],
      env: [
        { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: effective.join(",") },
        { name: "ACP_TOOL_BRIDGE_URL", value: bridgeUrl },
        { name: "ACP_TOOL_BRIDGE_TOKEN", value: bridgeToken },
        ...(surfaces !== undefined ? [{ name: "ACP_MCP_SURFACES", value: surfaces.join(",") }] : []),
      ],
    }
  }
  const ids = normalizeAllowlist(opts.allowlist)
  if (ids.length === 0) return null
  return {
    name: BRIDGE_NAME,
    command: "node",
    args: [resolveAggregatorEntryPath()],
    env: [{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: ids.join(",") }],
  }
}
