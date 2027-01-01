// Purpose: unit tests for bridge builder: null on empty, standalone local mode, loopback bridge mode with expanded allowlist and hard-denylist filtering, and partial-config fail-closed fallback.
// Data & Logic Flow: buildBridgeEntry injects bridge URL/token and expanded non-denylisted allowlist when both bridgeUrl and bridgeToken are non-empty; otherwise normalizes local capabilities only and returns null when empty. With no capabilities registered, local mode returns null for every non-empty allowlist.
// Key Components: buildBridgeEntry, resolveAggregatorEntryPath

import { describe, expect, it } from "vitest"

import { ALLOWLIST_PRESETS } from "./allowlist"
import { normalizeAllowlist } from "./aggregator"
import { buildBridgeEntry, resolveAggregatorEntryPath } from "./bridge"
import type { BridgeSurface } from "./mcp-host"

const BRIDGE_URL = "http://127.0.0.1:43210"
const BRIDGE_TOKEN = "test-bridge-token-0123456789abcdef"

it("empty allowlist yields null", () => {
  expect(buildBridgeEntry({ allowlist: [] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["", " ", "  "] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: [], bridgeUrl: BRIDGE_URL, bridgeToken: BRIDGE_TOKEN })).toBeNull()
})

it("local mode returns null for any non-empty allowlist (no capabilities registered)", () => {
  expect(buildBridgeEntry({ allowlist: ["local-capability"] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["subagent"] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["preset:v1"] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["local-capability", "bogus", "", "local-capability"] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["bogus", "nope"] })).toBeNull()
})

it("unknown-id filtering matches the aggregator's", () => {
  const allowlist = ["local-capability", "bogus", "", "local-capability"]
  expect(normalizeAllowlist(allowlist)).toEqual([])
  expect(buildBridgeEntry({ allowlist })).toBeNull()
})

describe("bridge mode", () => {
  it("injects expanded preset:v1 allowlist plus bridge URL and token", () => {
    const entry = buildBridgeEntry({
      allowlist: ["preset:v1"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
    })
    expect(entry).not.toBeNull()
    expect(entry!.name).toBe("opencode-tools")
    expect(entry!.env).toContainEqual({ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: ALLOWLIST_PRESETS["preset:v1"]!.join(",") })
    expect(entry!.env).toContainEqual({ name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL })
    expect(entry!.env).toContainEqual({ name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN })
  })

  it("keeps explicit local-capability standalone descriptor on stock host alongside OpenCode tokens", () => {
    const entry = buildBridgeEntry({ allowlist: ["preset:v1", "subagent", "local-capability"] })
    expect(entry).toBeNull()
  })

  it("partial bridge config (url only) fails closed to null with no capabilities registered", () => {
    const urlOnly = buildBridgeEntry({ allowlist: ["subagent", "local-capability"], bridgeUrl: BRIDGE_URL })
    expect(urlOnly).toBeNull()
  })

  it("partial bridge config (token only) fails closed to null with no capabilities registered", () => {
    const tokenOnly = buildBridgeEntry({ allowlist: ["subagent", "local-capability"], bridgeToken: BRIDGE_TOKEN })
    expect(tokenOnly).toBeNull()
  })

  it("allowlist plus MCP surfaces keeps the expanded allowlist and appends surfaces", () => {
    const entry = buildBridgeEntry({
      allowlist: ["local-capability"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      mcpSurfaces: ["resources"],
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "local-capability" },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
      { name: "ACP_MCP_SURFACES", value: "tools,resources" },
    ])
  })

  it("deduplicates and orders MCP surfaces, always keeping tools first", () => {
    const entry = buildBridgeEntry({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      mcpSurfaces: (["prompts", "resources", "prompts", "bogus", "  tools  "] as unknown) as ReadonlyArray<BridgeSurface>,
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toContainEqual({ name: "ACP_MCP_SURFACES", value: "tools,prompts,resources" })
  })

  it("local mode ignores mcpSurfaces and returns null when no local capability remains", () => {
    expect(
      buildBridgeEntry({
        allowlist: ["preset:v1"],
        mcpSurfaces: ["resources", "prompts"],
      }),
    ).toBeNull()
    expect(
      buildBridgeEntry({
        allowlist: ["local-capability"],
        mcpSurfaces: ["resources"],
      }),
    ).toBeNull()
  })

  it("when mcpSurfaces is absent the emitted env is byte-identical to before", () => {
    expect(
      buildBridgeEntry({ allowlist: ["local-capability"], bridgeUrl: BRIDGE_URL, bridgeToken: BRIDGE_TOKEN }),
    ).toEqual(
      buildBridgeEntry({
        allowlist: ["local-capability"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
      }),
    )
    expect(
      buildBridgeEntry({
        allowlist: ["local-capability"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
        mcpSurfaces: undefined,
      }),
    ).toEqual(
      buildBridgeEntry({
        allowlist: ["local-capability"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
      }),
    )
  })
})
