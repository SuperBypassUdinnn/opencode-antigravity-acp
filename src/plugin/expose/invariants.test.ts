// Purpose: invariant guardrails pinning tool-exposure invariants I1-I6.
// Data & Logic Flow: release-invariants-style source scans plus vitest assertions on registry defaults, AUX_PERMISSIONS_DENY, and a bounded never-responding fixture socket.
// Key Components: invariants.test.ts, registry.ts, aux-guard.ts, runtime.ts, expose/**

import { describe, expect, it, vi } from "vitest"
import { createServer } from "node:net"
import { mkdtempSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { DEFAULT_CONFIG, settingDefinition } from "../config/registry"
import { AUX_PERMISSIONS_DENY } from "../acp/aux-guard"
import { ALLOWLIST_PRESETS, HARD_DENYLIST, filterExposedTools } from "./allowlist"
import { buildBridgeEntry } from "./bridge"
import { startLocalToolBridgeServer } from "./host-server"
import { createAggregator } from "./aggregator"

const srcRoot = join(process.cwd(), "src")
const exposeDir = join(srcRoot, "plugin", "expose")
const readFile = (p: string): string => readFileSync(p, "utf8")

const exposeSourceTexts = (): string[] =>
  (readdirSync(exposeDir, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => readFile(join(exposeDir, f)))

const runtimeText = readFile(join(srcRoot, "plugin", "acp", "runtime.ts"))

const forbiddenSymbols = ["ctx.tool.transform", "tool.execute.before", "ctx.aisdk", "providerStream", "onStreamPart"]

const denyList: readonly string[] = [
  "command(*)",
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
]

describe("I3: registry defaults for tool exposure keys", () => {
  it("acp_tool_expose defaults to false", () => {
    const def = settingDefinition("acp_tool_expose")
    expect(def).toBeDefined()
    expect(def?.defaultValue).toBe(false)
  })

  it("acp_tool_expose_allowlist defaults to []", () => {
    const def = settingDefinition("acp_tool_expose_allowlist")
    expect(def).toBeDefined()
    expect(def?.defaultValue).toEqual([])
  })

  it("DEFAULT_CONFIG carries the false/[] defaults", () => {
    expect(DEFAULT_CONFIG.acp_tool_expose).toBe(false)
    expect(DEFAULT_CONFIG.acp_tool_expose_allowlist).toEqual([])
  })
})

describe("MCP bridge rollout invariant", () => {
  it("acp_mcp_transport defaults to auto with native retained as escape hatch", () => {
    const def = settingDefinition("acp_mcp_transport")
    expect(def).toBeDefined()
    expect(def?.defaultValue).toBe("auto")
    expect(DEFAULT_CONFIG.acp_mcp_transport).toBe("auto")
  })
})

describe("I4: permission gateway is the only permission mechanism", () => {
  it("runtime.ts handles session/request_permission through the permission gateway", () => {
    expect(runtimeText).toContain("session/request_permission")
    expect(runtimeText).toContain("this.permission.request")
    expect(runtimeText).toContain("waitForPermission")
  })

  it("expose/** contains no session/request_permission handling", () => {
    for (const text of exposeSourceTexts()) {
      expect(text).not.toContain("session/request_permission")
    }
  })
})

describe("I1/I2: expose/ has no native inference surface", () => {
  it("expose/** sources register no transform or provider-stream symbols", () => {
    for (const text of exposeSourceTexts()) {
      for (const symbol of forbiddenSymbols) {
        expect(text).not.toContain(symbol)
      }
    }
  })
})

describe("I5: AUX_PERMISSIONS_DENY covers mcp(*)", () => {
  it("the deny list contains mcp(*)", () => {
    expect(AUX_PERMISSIONS_DENY).toContain("mcp(*)")
  })

  it("the deny list shape is unchanged", () => {
    expect(AUX_PERMISSIONS_DENY).toEqual(denyList)
  })

  it("bridge server rejects auxiliary sessions with 403 auxiliary_session", async () => {
    const execute = vi.fn()
    const handle = await startLocalToolBridgeServer({
      sessionTool: {
        execute,
        definitions: async () => [
          {
            id: "subagent",
            name: "subagent",
            description: "Launch a subagent",
            inputSchema: { type: "object" },
          },
        ],
      },
      allowlist: ["preset:v1"],
      resolveSessionContext: (conversationId) =>
        conversationId === "aux-conv" ? { openCodeSessionID: "ses-aux", isAux: true } : undefined,
    })
    try {
      const response = await fetch(`${handle.url}/tools/call`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${handle.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "subagent",
          arguments: {},
          meta: { "antigravity.google/conversation_id": "aux-conv" },
        }),
      })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: "forbidden", reason: "auxiliary_session" })
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await handle.close()
    }
  })

  it("runtime.ts tracks auxiliary agy session ids for resolveSessionContext", () => {
    expect(runtimeText).toContain("auxAgySessionIds")
    expect(runtimeText).toContain("resolveSessionContext(")
  })
})

describe("preset:v1 exposure invariants", () => {
  it("empty allowlist yields null bridge entry with or without bridge credentials", () => {
    expect(buildBridgeEntry({ allowlist: [] })).toBeNull()
    expect(
      buildBridgeEntry({
        allowlist: [],
        bridgeUrl: "http://127.0.0.1:43210",
        bridgeToken: "token",
      }),
    ).toBeNull()
  })

  it("denylisted tools are never exposed under preset:v1 or explicit allowlist while shell is bridged", () => {
    expect(HARD_DENYLIST.has("shell")).toBe(false)
    expect(HARD_DENYLIST.size).toBe(11)
    expect(ALLOWLIST_PRESETS["preset:coding"]).toContain("shell")
    expect(ALLOWLIST_PRESETS["preset:v1"]).toContain("shell")

    const definitions = [
      ...[...HARD_DENYLIST].map((name) => ({ id: name, name })),
      { id: "shell", name: "shell" },
      { id: "subagent", name: "subagent" },
      { id: "worktree_status", name: "worktree_status", namespace: "worktree" },
    ]
    const exposed = filterExposedTools(definitions, ["preset:v1", ...HARD_DENYLIST])
    expect(exposed.map((tool) => tool.id)).toEqual(["shell", "subagent", "worktree_status"])
    for (const denied of HARD_DENYLIST) {
      expect(exposed.some((tool) => tool.id === denied || tool.name === denied)).toBe(false)
    }

    const entry = buildBridgeEntry({
      allowlist: ["preset:v1", ...HARD_DENYLIST],
      bridgeUrl: "http://127.0.0.1:43210",
      bridgeToken: "token",
    })
    expect(entry).not.toBeNull()
    const envAllowlist = entry!.env?.find((item) => item.name === "ACP_TOOL_EXPOSE_ALLOWLIST")?.value ?? ""
    const tokens = envAllowlist.split(",")
    expect(tokens).toContain("shell")
    for (const denied of HARD_DENYLIST) {
      expect(tokens).not.toContain(denied)
    }
  })

  it("stock host without bridgeUrl exposes zero OpenCode tools", () => {
    expect(buildBridgeEntry({ allowlist: ["preset:v1"] })).toBeNull()
    expect(buildBridgeEntry({ allowlist: ["subagent", "worktree:*"] })).toBeNull()

    const localOnly = buildBridgeEntry({ allowlist: ["preset:v1", "local-capability"] })
    expect(localOnly).toBeNull()
  })
})

const dirs: string[] = []
const servers: Array<ReturnType<typeof createServer>> = []

function startNeverRespondingSocket(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "expose-invariant-"))
  dirs.push(dir)
  const socketPath = join(dir, "fixture.sock")
  const server = createServer((socket) => {
    socket.unref()
    socket.on("data", () => {
      // deliberately never responds: the adapter call timeout must fire
    })
  })
  servers.push(server)
  return new Promise<string>((resolve) => {
    server.listen(socketPath, 0, () => resolve(socketPath))
  })
}

describe("I6: aggregator error path never hangs", () => {
  it("tools/call for an unregistered tool returns -32601 without hanging", async () => {
    const router = createAggregator({ allowlist: [] })
    const response = await router.handle(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "anything", arguments: {} } }),
    )
    const parsed = response === null ? null : JSON.parse(response)
    expect((parsed as { error: { code: number } } | null)?.error.code).toBe(-32601)
  })
})
