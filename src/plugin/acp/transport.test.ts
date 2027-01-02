// Purpose: Tests AcpTransport: fetch-level ACP client lifecycle, idle and respawn, gemini-dir scopes, permissions, notices, model variants, SSE and JSON responses.
// Data & Logic Flow: fetch uses lazy ensureConnection spawn with profile env and flags; turns run newSession with meta and mcpServers, set_model, prompt; tosDisabled persists across respawn and rejects later turns.
// Key Components: AcpTransport, composeAcpModelId, resolveAcpMode, resolveAcpThinkingTier, resolveAcpThoughtLevel, synthesizerDisplayMode, validateSystemPromptAppend, child-monitor.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, accessSync, constants } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { AcpConnection } from "./connection"
import type { AcpProcess } from "./connection"
import { createFakeAgy } from "./testing/fake-agy"
import type { AcpPermissionOption } from "./types"
import type { AcpToolCallObservation, EditAttributionBridge, PermissionGateway, SubagentSessionBridge, ToolPartGateway } from "./ports"
import type { SpawnAcpProcess } from "./connection"
import type { AcpToolNarrationMode } from "./dialect"
import type { AcpTurnSink } from "./runtime"
import {
  AcpTransport,
  type AcpTransportConfig,
  type StructuredTurnParams,
  type StructuredTurnSession,
  type TurnLiveConfig,
  composeAcpModelId,
  parseCompactionEpochHeader,
  resolveAcpMode,
  resolveAcpThinkingTier,
  resolveAcpThoughtLevel,
  synthesizerDisplayMode,
  validateSystemPromptAppend,
} from "./transport"
import type { AcpSessionInfo } from "./types"
import { countDescendants } from "./child-monitor"
import type { AcpElicitationRequest, AcpElicitationResult } from "./ports"
import { ChildRegistry } from "./child-registry"
import { managedGeminiDir } from "../config/schema"

vi.mock("./child-monitor", () => ({
  countDescendants: vi.fn(() => 0),
}))

async function post(
  transport: AcpTransport,
  modelId: string,
  body: unknown,
  stream = true,
  headers: Record<string, string> = {},
): Promise<Response> {
  const url = `https://antigravity-provider.invalid/v1beta/models/${modelId}:${
    stream ? "streamGenerateContent" : "generateContent"
  }`
  return transport.fetch(url, { method: "POST", headers, body: JSON.stringify(body) })
}

function contents(text: string): { role: string; parts: Array<{ text: string }> }[] {
  return [{ role: "user", parts: [{ text }] }]
}

function spawnOpts(overrides: {
  scenario?: Parameters<typeof createFakeAgy>[0]
  spawnProcess?: SpawnAcpProcess
  maxConcurrentChildren?: number
  autoApprove?: boolean
} = {}): {
  agyPath: string
  minVersion: string
  cwd: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
  autoApprove: boolean
  mcpScope: "isolated" | "inherit" | "custom"
  geminiDir: string
  disableTelemetry: boolean
  maxConcurrentChildren: number
  spawnProcess: SpawnAcpProcess
} {
  const scenario = overrides.scenario ?? "catalog"
  return {
    agyPath: "agy",
    minVersion: "1.5.22",
    cwd: "/tmp/agy-acp-transport-test",
    sandbox: false,
    idleMs: 50,
    permissionFallback: "deny",
    autoApprove: overrides.autoApprove ?? false,
    mcpScope: "inherit",
    geminiDir: "",
    disableTelemetry: false,
    maxConcurrentChildren: overrides.maxConcurrentChildren ?? 4,
    spawnProcess: overrides.spawnProcess ?? (() => createFakeAgy(scenario)),
  }
}

describe("AcpTransport", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("does not spawn a process before first ensureConnection", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    expect(spawnCount).toBe(0)
    expect(transport.isAlive()).toBe(false)
    await transport.dispose()
  })

  describe("gemini scope", () => {
    it("isolated passes --gemini-dir to an existing temp dir and removes it on dispose", async () => {
      let capturedDir: string | undefined
      const transport = new AcpTransport({
        config: { ...spawnOpts(), mcpScope: "isolated", geminiDir: "" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: (opts) => {
          capturedDir = opts.args[opts.args.indexOf("--gemini-dir") + 1]
          return createFakeAgy("catalog")
        },
      })
      await transport.ensureConnection()
      expect(capturedDir !== undefined && fsExists(capturedDir)).toBe(true)
      await transport.dispose()
      expect(capturedDir !== undefined && !fsExists(capturedDir)).toBe(true)
    })

    it("isolated removes the directory on close", async () => {
      let capturedDir: string | undefined
      const transport = new AcpTransport({
        config: { ...spawnOpts(), mcpScope: "isolated", geminiDir: "" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: (opts) => {
          capturedDir = opts.args[opts.args.indexOf("--gemini-dir") + 1]
          return createFakeAgy("catalog")
        },
      })
      await transport.ensureConnection()
      expect(capturedDir !== undefined && fsExists(capturedDir)).toBe(true)
      await transport.close()
      expect(capturedDir !== undefined && !fsExists(capturedDir)).toBe(true)
    })

    it("inherit passes no --gemini-dir", async () => {
      let capturedArgs: string[] | undefined
      const transport = new AcpTransport({
        config: { ...spawnOpts(), mcpScope: "inherit", geminiDir: "" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: (opts) => {
          capturedArgs = opts.args
          return createFakeAgy("catalog")
        },
      })
      await transport.ensureConnection()
      expect(capturedArgs).not.toContain("--gemini-dir")
      await transport.dispose()
    })

    it("custom with an existing directory passes that exact path", async () => {
      const dir = mkdtempSync(join(tmpdir(), "agy-acp-custom-existing-XXXXXX"))
      let capturedDir: string | undefined
      const transport = new AcpTransport({
        config: { ...spawnOpts(), mcpScope: "custom", geminiDir: dir },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: (opts) => {
          capturedDir = opts.args[opts.args.indexOf("--gemini-dir") + 1]
          return createFakeAgy("catalog")
        },
      })
      await transport.ensureConnection()
      expect(capturedDir).toBe(dir)
      await transport.dispose()
      rmSync(dir, { recursive: true, force: true })
    })

    it("custom with a missing directory rejects ensureConnection naming the configured path", async () => {
      const dir = join(tmpdir(), `agy-acp-custom-missing-${Date.now()}`)
      const transport = new AcpTransport({
        config: { ...spawnOpts(), mcpScope: "custom", geminiDir: dir },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("catalog"),
      })
      await expect(transport.ensureConnection()).rejects.toThrow(dir)
      await transport.dispose()
    })
  })

  it("spawns agy with --dangerously-skip-permissions when autoApprove is true", async () => {
    let capturedArgs: string[] | undefined
    const transport = new AcpTransport({
      config: { ...spawnOpts({ autoApprove: true }), idleMs: 5000 },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return createFakeAgy("catalog")
      },
    })
    await transport.ensureConnection()
    expect(capturedArgs).toEqual(["acp", "--dangerously-skip-permissions"])
    await transport.dispose()
  })

  it("spawns agy without --dangerously-skip-permissions when autoApprove is false", async () => {
    let capturedArgs: string[] | undefined
    const transport = new AcpTransport({
      config: { ...spawnOpts({ autoApprove: false }), idleMs: 5000 },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: (opts) => {
        capturedArgs = opts.args
        return createFakeAgy("catalog")
      },
    })
    await transport.ensureConnection()
    expect(capturedArgs).toEqual(["acp"])
    expect(capturedArgs).not.toContain("--dangerously-skip-permissions")
    await transport.dispose()
  })

  it("spawns agy with the profile spawnEnv: HOME set, blocked variables removed, auto-update disabled", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const profileHome = "/tmp/agy-profile-transport-home"
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        spawnEnv: { HOME: profileHome, PATH: "/bin" },
      },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: (opts) => {
        capturedEnv = opts.env
        return createFakeAgy("catalog")
      },
    })
    await transport.ensureConnection()
    expect(capturedEnv?.HOME).toBe(profileHome)
    expect(capturedEnv?.PATH).toBe("/bin")
    expect(capturedEnv?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    await transport.dispose()
  })

  it("spawns agy without merging real HOME when spawnEnv is omitted", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000 },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: (opts) => {
        capturedEnv = opts.env
        return createFakeAgy("catalog")
      },
    })
    await transport.ensureConnection()
    expect(capturedEnv?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    await transport.dispose()
  })

  function fsExists(path: string): boolean {
    try {
      accessSync(path, constants.F_OK)
      return true
    } catch {
      return false
    }
  }

  it("spawns exactly one process for two ensureConnection calls", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const c1 = await transport.ensureConnection()
    const c2 = await transport.ensureConnection()
    expect(c1).toBe(c2)
    expect(spawnCount).toBe(1)
    expect(transport.isAlive()).toBe(true)
    await transport.dispose()
  })

  it("memoizes in-flight spawn: concurrent ensureConnection calls spawn one process", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 5000, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const p1 = transport.ensureConnection()
    const p2 = transport.ensureConnection()
    const [c1, c2] = await Promise.all([p1, p2])
    expect(c1).toBe(c2)
    expect(spawnCount).toBe(1)
    expect(transport.isAlive()).toBe(true)
    await transport.dispose()
  })

  it("shuts down idle after idleMs with no activity", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    await transport.ensureConnection()
    expect(transport.isAlive()).toBe(true)
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    expect(spawnCount).toBe(1)
    await transport.dispose()
  })

  it("does not fire idle during an active turn that outlasts idleMs", async () => {
    const proc = createFakeAgy("pong")
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return proc
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const connection = await transport.ensureConnection()
    await connection.newSession("/tmp/agy-acp-transport-test")
    transport.beginActivity()
    const turn = connection.prompt(
      "fake-session-1",
      [{ type: "text", text: "ping" }],
      () => {
        // no-op update handler
      },
    )
    vi.advanceTimersByTime(100)
    expect(transport.isAlive()).toBe(true)
    await turn
    transport.endActivity()
    expect(transport.isAlive()).toBe(true)
    await transport.dispose()
  })

  it("respawns on crash between turns", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("crash-mid-turn")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 5000, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const connection = await transport.ensureConnection()
    await connection.newSession("/tmp/agy-acp-transport-test")
    await expect(
      connection.prompt(
        "fake-session-1",
        [{ type: "text", text: "crash" }],
        () => {},
      ),
    ).rejects.toThrow()
    expect(transport.isAlive()).toBe(false)
    const c2 = await transport.ensureConnection()
    expect(c2).not.toBe(connection)
    expect(spawnCount).toBe(2)
    await transport.dispose()
  })

  it("flags survive respawn", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    const connection = await transport.ensureConnection()
    transport.markFlagged("tosDisabled")
    expect(transport.getFlags().tosDisabled).toBe(true)
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    const c2 = await transport.ensureConnection()
    expect(c2).not.toBe(connection)
    expect(spawnCount).toBe(2)
    expect(transport.getFlags().tosDisabled).toBe(true)
    await transport.dispose()
  })

  it("routes permission requests through the provided permission gateway", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const permission: PermissionGateway = { request: gatewayRequest }
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-allow"),
      permission,
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    expect(gatewayRequest).toHaveBeenCalledTimes(1)
    const request = gatewayRequest.mock.calls[0]![0]!
    expect(request.agySessionID).toBeDefined()
    expect(request.toolName).toBe("run_command")
    expect(request.args?.CommandLine).toBe("echo test")
    await transport.dispose()
  })

  it("dispose is idempotent", async () => {
    let spawnCount = 0
    const opts = spawnOpts({
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    const transport = new AcpTransport({
      config: { ...opts, idleMs: 50, permissionFallback: "deny" },
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
    })
    await transport.ensureConnection()
    await transport.dispose()
    await transport.dispose()
    expect(transport.isAlive()).toBe(false)
  })

  it("PONG turn returns a Response whose body stream yields synthesized frames", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    const text = await res.text()
    expect(text).toContain("PONG")
    await transport.dispose()
  })

  it("returns the response before the turn completes", async () => {
    const fake = createFakeAgy("pong", { holdPrompt: true })
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => fake,
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("text/event-stream")
    // The first body chunk arrives while the fake agy is still working (the
    // turn is held and has not completed). Reading the full body would hang
    // because the stream stays open until the turn ends.
    const reader = res.body!.getReader()
    const { value, done } = await reader.read()
    expect(done).toBe(false)
    expect(new TextDecoder().decode(value!)).toContain("PONG")
    reader.releaseLock()
    // Release the held turn so the stream can close and the test can tear down.
    fake.releasePrompt()
    await transport.dispose()
  })

  it("final SSE frame carries usage from the turn result, not only accumulated deltas", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") })
    expect(res.status).toBe(200)
    const text = await res.text()
    const frames = text.split("\n\n").filter((line) => line.length > 0)
    const last = JSON.parse(frames[frames.length - 1]!.slice(5))
    expect(last.usageMetadata.promptTokenCount).toBe(1)
    expect(last.usageMetadata.cachedContentTokenCount).toBe(0)
    expect(last.usageMetadata.totalTokenCount).toBe(2)
    await transport.dispose()
  })

  it("derives promptTokenCount from the outbound prompt estimate when no occupancy arrives", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    const res = await post(transport, "gemini-4-neon-high", {
      contents: contents("ping"),
      systemInstruction: { parts: [{ text: "abcd" }] },
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    const frames = text.split("\n\n").filter((line) => line.length > 0)
    const last = JSON.parse(frames.at(-1)!.slice(5))
    expect(last.usageMetadata.promptTokenCount).toBe(2)
    expect(last.usageMetadata.cachedContentTokenCount).toBe(0)
    expect(last.usageMetadata.candidatesTokenCount).toBe(1)
    expect(last.usageMetadata.totalTokenCount).toBe(3)
    await transport.dispose()
  })

  it("TOS notice mid-turn is delivered in the stream and sets tosDisabled", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tos-notice"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("hi") })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("Terms of service disabled this account")
    expect(transport.getFlags().tosDisabled).toBe(true)
    await transport.dispose()
  })

  it("TOS-flagged transport rejects before any turn with the stored notice + appeal URL", async () => {
    let spawnCount = 0
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("catalog")
      },
    })
    // Simulate the flag being persisted on a fresh transport instance
    transport.markFlagged("tosDisabled")
    await expect(post(transport, "gemini-4-neon-high", { contents: contents("hi") })).rejects.toThrow()
    expect(spawnCount).toBe(0)
    await transport.dispose()
  })

  it("tool turn with permission gateway returns allow and the tool runs", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const permission: PermissionGateway = { request: gatewayRequest }
    let fake: ReturnType<typeof createFakeAgy> | undefined
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => {
        fake = createFakeAgy("tool-allow")
        return fake
      },
      permission,
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("echo test")
    expect(gatewayRequest).toHaveBeenCalledTimes(1)
    const request = gatewayRequest.mock.calls[0]![0]!
    expect(request.agySessionID).toBeDefined()
    expect(request.toolName).toBe("run_command")
    expect(request.args?.CommandLine).toBe("echo test")
    // The fake agy observed the client's ACP-shape answer: selected allow.
    const results = fake!.permissionResults
    expect(results).toHaveLength(1)
    const observed = results[0]! as { outcome: { outcome: string; optionId: string } }
    expect(observed.outcome.outcome).toBe("selected")
    expect(observed.outcome.optionId).toBe("allow")
    // The turn ended in the allowed outcome, not permission_denied.
    expect(text).not.toContain("permission_denied")
    await transport.dispose()
  })

  it("tool turn without approval handler falls back to deny and turn completes", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-deny"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("passes the configured narration mode to the synthesizer", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const transport = new AcpTransport({
      config: { ...spawnOpts(), toolNarration: "off", idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-allow"),
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    const text = await res.text()
    const toolLines = text.split("\n").filter((line) => line.includes("[tool]"))
    expect(toolLines).toHaveLength(0)
    await transport.dispose()
  })

  it("uses the summary narration by default", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-allow"),
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    const text = await res.text()
    const toolLines = text.split("\n").filter((line) => line.includes("[tool]"))
    expect(toolLines).toHaveLength(1)
    await transport.dispose()
  })

  describe("edit attribution bridge (P-20261227-01)", () => {
    function recordingBridge(): EditAttributionBridge & {
      records: Array<{ observation: AcpToolCallObservation; openCodeSessionID: string }>
    } {
      const records: Array<{ observation: AcpToolCallObservation; openCodeSessionID: string }> = []
      return {
        records,
        record(observation, meta) {
          records.push({ observation, openCodeSessionID: meta.openCodeSessionID })
        },
      }
    }

    it("records tool observations under the turn's session while reflection still runs", async () => {
      const bridge = recordingBridge()
      const reflected: string[] = []
      const toolParts: ToolPartGateway = {
        reflect: async (observation) => {
          reflected.push(observation.toolCallId)
          return true
        },
      }
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", toolParts, editAttribution: bridge },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("tool-allow"),
        permission: { request: vi.fn().mockResolvedValue("allow" as const) } as unknown as PermissionGateway,
      })
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("run echo") },
        true,
        { "x-opencode-session-id": "ses_parent" },
      )
      expect(res.status).toBe(200)
      await res.text()
      expect(bridge.records.length).toBeGreaterThan(0)
      for (const entry of bridge.records) {
        expect(entry.openCodeSessionID).toBe("ses_parent")
      }
      // Reflection still ran for the same observations.
      expect(reflected.length).toBeGreaterThan(0)
      expect(reflected).toEqual(bridge.records.map((entry) => entry.observation.toolCallId))
      await transport.dispose()
    })

    it("records observations in narration mode when no tool-part gateway exists", async () => {
      const bridge = recordingBridge()
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", editAttribution: bridge },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("tool-allow"),
        permission: { request: vi.fn().mockResolvedValue("allow" as const) } as unknown as PermissionGateway,
      })
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("run echo") },
        true,
        { "x-opencode-session-id": "ses_parent" },
      )
      expect(res.status).toBe(200)
      const text = await res.text()
      // Narration fallback is intact: the tool line is still emitted.
      expect(text.split("\n").some((line) => line.includes("[tool]"))).toBe(true)
      expect(bridge.records.length).toBeGreaterThan(0)
      await transport.dispose()
    })

    it("stays silent for turns without a session header", async () => {
      const bridge = recordingBridge()
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", editAttribution: bridge },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("tool-allow"),
        permission: { request: vi.fn().mockResolvedValue("allow" as const) } as unknown as PermissionGateway,
      })
      const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
      expect(res.status).toBe(200)
      await res.text()
      expect(bridge.records).toHaveLength(0)
      await transport.dispose()
    })
  })

  describe("per-session cwd (Phase 2c)", () => {
    it("resolves cwdForSession with the turn's session id and passes the cwd to session/new", async () => {
      const seen: string[] = []
      let fake: ReturnType<typeof createFakeAgy> | undefined
      const transport = new AcpTransport({
        config: {
          ...spawnOpts(),
          idleMs: 5000,
          permissionFallback: "deny",
          cwdForSession: async (sessionID) => {
            seen.push(sessionID)
            return "/sessions/dir"
          },
        },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => {
          fake = createFakeAgy("pong")
          return fake
        },
      })
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("hello") },
        true,
        { "x-opencode-session-id": "ses_cwd" },
      )
      expect(res.status).toBe(200)
      await res.text()
      expect(seen).toEqual(["ses_cwd"])
      // The resolved cwd reaches session/new (spec 8.3).
      expect(fake!.sessionCwds["fake-session-1"]).toBe("/sessions/dir")
      await transport.dispose()
    })

    it("falls back to the runtime cwd when the resolver fails, and still completes the turn", async () => {
      const seen: string[] = []
      let fake: ReturnType<typeof createFakeAgy> | undefined
      const transport = new AcpTransport({
        config: {
          ...spawnOpts(),
          idleMs: 5000,
          permissionFallback: "deny",
          cwdForSession: async (sessionID) => {
            seen.push(sessionID)
            throw new Error("resolver boom")
          },
        },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => {
          fake = createFakeAgy("pong")
          return fake
        },
      })
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("hello") },
        true,
        { "x-opencode-session-id": "ses_fail" },
      )
      expect(res.status).toBe(200)
      await res.text()
      expect(seen).toEqual(["ses_fail"])
      // Fallback: the child cwd reaches session/new.
      expect(fake!.sessionCwds["fake-session-1"]).toBe("/tmp/agy-acp-transport-test")
      await transport.dispose()
    })

    it("never calls cwdForSession without a session header", async () => {
      const cwdForSession = vi.fn().mockResolvedValue("/sessions/dir")
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", cwdForSession },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("pong"),
      })
      const res = await post(transport, "gemini-4-neon-high", { contents: contents("hello") })
      expect(res.status).toBe(200)
      await res.text()
      expect(cwdForSession).not.toHaveBeenCalled()
      await transport.dispose()
    })
  })

  it("revert scenario: diverged history triggers replayFresh (session/new) with zero forkSession calls", async () => {
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("catalog", { sessionCount: 2 }),
    })
    try {
      // First turn establishes the session with two messages
      await post(transport, "gemini-4-neon-high", {
        contents: contents("turn one").concat(contents("reverted answer")),
      }, true, { "x-opencode-session-id": "ses_revert" })
      // Second turn reverts the tail and sends a different follow-up
      const res = await post(transport, "gemini-4-neon-high", {
        contents: contents("turn one").concat(contents("turn two diverged")),
      }, true, { "x-opencode-session-id": "ses_revert" })
      expect(res.status).toBe(200)
      expect(forkSpy).not.toHaveBeenCalled()
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
    } finally {
      forkSpy.mockRestore()
      newSessionSpy.mockRestore()
      await transport.dispose()
    }
  })

  it("regenerate: stored two-turn map then incoming [u1] runs replayFresh, no fork call", async () => {
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("catalog", { sessionCount: 2 }),
    })
    // Populate map with two-turn history
    await post(transport, "gemini-4-neon-high", {
      contents: contents("u1").concat(contents("a1")),
    }, true, { "x-opencode-session-id": "ses_reg" })
    // Regenerate with just [u1] -> replayFresh, no fork
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("u1") }, true, {
      "x-opencode-session-id": "ses_reg",
    })
    expect(res.status).toBe(200)
    expect(forkSpy.mock.calls.length).toBe(0)
    forkSpy.mockRestore()
    await transport.dispose()
  })

  it("auth failure rejects the fetch", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("auth-failure"),
    })
    await expect(post(transport, "gemini-4-neon-high", { contents: contents("hi") })).rejects.toThrow(
      /not logged in/,
    )
    await transport.dispose()
  })

  it("invalidates the mapped session when a prompt fails with an identity-signal error", async () => {
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const fakeOpts: { failPromptWith?: string; sessionCount?: number } = {
      sessionCount: 2,
    }
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", fakeOpts),
    })
    // Turn 1 succeeds and commits the mapping.
    await post(transport, "gemini-4-neon-high", { contents: contents("u1") }, true, {
      "x-opencode-session-id": "ses_inv",
    })
    expect(newSessionSpy.mock.calls.length).toBe(1)
    // Turn 2's prompt fails with an auth failure (identity signal): the
    // failure is delivered inside the stream, so the fetch resolves and no
    // flag is set for an auth failure.
    fakeOpts.failPromptWith = "not logged in: run agy login"
    const res2 = await post(transport, "gemini-4-neon-high", {
      contents: contents("u1").concat(contents("u2")),
    }, true, { "x-opencode-session-id": "ses_inv" })
    expect(res2.status).toBe(200)
    const text2 = await res2.text()
    expect(text2).toContain("not logged in: run agy login")
    expect(transport.getFlags().tosDisabled).toBe(false)
    expect(transport.getFlags().verificationRequired).toBe(false)
    // The stale mapping must be invalidated: turn 3 establishes a fresh
    // session instead of reusing or forking from the failed one.
    fakeOpts.failPromptWith = undefined
    const res3 = await post(transport, "gemini-4-neon-high", {
      contents: contents("u1").concat(contents("u2")).concat(contents("u3")),
    }, true, { "x-opencode-session-id": "ses_inv" })
    expect(res3.status).toBe(200)
    expect(newSessionSpy.mock.calls.length).toBe(2)
    newSessionSpy.mockRestore()
    await transport.dispose()
  })

  it("RESUME after idle shutdown: loadSession then delta on mapped session", async () => {
    vi.useFakeTimers()
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 50, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    // First turn establishes the session
    await post(transport, "gemini-4-neon-high", { contents: contents("ping") }, true, {
      "x-opencode-session-id": "ses_resume",
    })
    expect(transport.isAlive()).toBe(true)
    // Idle shutdown
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    // Second turn: respawn + loadSession + delta
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping again") }, true, {
      "x-opencode-session-id": "ses_resume",
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("PONG")
    vi.useRealTimers()
    await transport.dispose()
  })

  it("mid-turn fs/read_text_file server request answered method-not-found, turn completes", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tool-allow", { sendFsRequest: true }),
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("run echo") })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("non-stream :generateContent returns JSON with collected candidates", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") }, false)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("application/json")
    const body = await res.json()
    expect(body.candidates).toBeDefined()
    expect(body.candidates[0]?.content?.parts?.[0]?.text).toBe("PONG")
    expect(body.candidates[0]?.finishReason).toBe("STOP")
    await transport.dispose()
  })

  it("forgetSession drops the mapping so the next turn starts fresh", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }),
    })
    await post(transport, "gemini-4-neon-high", { contents: contents("first turn") }, true, {
      "x-opencode-session-id": "ses_forget",
    })
    // Mapping exists for the session key
    transport.forgetSession("ses_forget")
    // Next turn starts fresh (new session, not delta)
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("second turn") }, true, {
      "x-opencode-session-id": "ses_forget",
    })
    expect(res.status).toBe(200)
    await transport.dispose()
  })

  it("uses the OpenCode session id as the session key", async () => {
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 1 }),
    })
    // Two requests carrying the same x-opencode-session-id share one agy session.
    await post(
      transport,
      "gemini-4-neon-high",
      { contents: contents("first turn") },
      true,
      { "x-opencode-session-id": "ses_header" },
    )
    await post(
      transport,
      "gemini-4-neon-high",
      { contents: contents("first turn").concat(contents("second turn")) },
      true,
      { "x-opencode-session-id": "ses_header" },
    )
    expect(newSessionSpy.mock.calls.length).toBe(1)
    newSessionSpy.mockRestore()
    await transport.dispose()
  })

  it("tos-notice-mid-stream delivers the error in the stream and sets tosDisabled", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("tos-notice-mid-stream"),
    })
    const res = await post(transport, "gemini-4-neon-high", { contents: contents("hi") })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain("Terms of service disabled this account")
    expect(transport.getFlags().tosDisabled).toBe(true)
    await transport.dispose()
  })

  it("classifies a TOS notice arriving during prefix replay (replayFresh)", async () => {
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      // Prompt call 3 is the replay-prefix prompt of turn 3: turns 1-2 build
      // stored history [u1, u2]; turn 3 resends it identically, which plans
      // replayFresh with prefix [u1] and prompt [u2].
      spawnProcess: () => createFakeAgy("pong", { noticeOnPrompt: 3, sessionCount: 2 }),
    })
    const history = [
      { role: "user", parts: [{ text: "u1" }] },
      { role: "user", parts: [{ text: "u2" }] },
    ]
    await post(transport, "gemini-4-neon-high", { contents: [history[0]] }, true, {
      "x-opencode-session-id": "ses_replay",
    })
    await post(transport, "gemini-4-neon-high", { contents: history }, true, {
      "x-opencode-session-id": "ses_replay",
    })
    // Identical history -> replayFresh with a non-empty prefix.
    await expect(
      post(transport, "gemini-4-neon-high", { contents: history }, true, {
        "x-opencode-session-id": "ses_replay",
      }),
    ).rejects.toThrow(/Terms of Service/)
    expect(transport.getFlags().tosDisabled).toBe(true)
    await transport.dispose()
  })

  it("C1: keys sessions by model + first-user-content fingerprint, not model alone", async () => {
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }),
    })
    // Same model, different first-user content -> different session key ->
    // fresh session each turn (model-alone keying would reuse the mapping).
    await post(transport, "gemini-4-neon-high", { contents: contents("u1") }, true, {
      "x-opencode-session-id": "ses_c1_a",
    })
    await post(transport, "gemini-4-neon-high", { contents: contents("u2") }, true, {
      "x-opencode-session-id": "ses_c1_b",
    })
    expect(newSessionSpy.mock.calls.length).toBe(2)
    newSessionSpy.mockRestore()
    await transport.dispose()
  })

  it("I1: mid-turn auth failure invalidates without a flag; recovery turn succeeds clean", async () => {
    const fakeOpts: { failPromptWith?: string; sessionCount?: number } = {
      sessionCount: 2,
    }
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", fakeOpts),
    })
    await post(transport, "gemini-4-neon-high", { contents: contents("u1") }, true, {
      "x-opencode-session-id": "ses_i1",
    })
    // Mid-turn auth failure on turn 2: delivered inside the stream, so the
    // fetch resolves and no flag is set for an auth failure (I1).
    fakeOpts.failPromptWith = "not logged in: run agy login"
    const res2 = await post(transport, "gemini-4-neon-high", {
      contents: contents("u1").concat(contents("u2")),
    }, true, { "x-opencode-session-id": "ses_i1" })
    expect(res2.status).toBe(200)
    const text2 = await res2.text()
    expect(text2).toContain("not logged in: run agy login")
    // No flag may be set for auth failure (I1).
    expect(transport.getFlags().tosDisabled).toBe(false)
    expect(transport.getFlags().verificationRequired).toBe(false)
    // Recovery turn succeeds on a fresh session.
    fakeOpts.failPromptWith = undefined
    const res = await post(transport, "gemini-4-neon-high", {
      contents: contents("u1").concat(contents("u2")).concat(contents("u3")),
    }, true, { "x-opencode-session-id": "ses_i1" })
    expect(res.status).toBe(200)
    expect(transport.getFlags().tosDisabled).toBe(false)
    expect(transport.getFlags().verificationRequired).toBe(false)
    await transport.dispose()
  })

  it("I2: loadSession replay classifying a TOS notice rejects with appeal + sets tosDisabled", async () => {
    vi.useFakeTimers()
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 50, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () =>
        createFakeAgy("pong", { noticeOnLoad: true, sessionCount: 2 }),
    })
    // Turn 1 establishes the mapping (first user content "ping").
    await post(transport, "gemini-4-neon-high", { contents: contents("ping") }, true, {
      "x-opencode-session-id": "ses_i2",
    })
    expect(transport.isAlive()).toBe(true)
    // Idle shutdown -> respawn.
    vi.advanceTimersByTime(50)
    expect(transport.isAlive()).toBe(false)
    // Turn 2: respawn + loadSession; same session id reuses the mapped session,
    // so loadSession runs and the fake emits a TOS notice.
    await expect(
      post(transport, "gemini-4-neon-high", {
        contents: contents("ping").concat(contents("again")),
      }, true, { "x-opencode-session-id": "ses_i2" }),
    ).rejects.toThrow(/Terms of Service/)
    expect(transport.getFlags().tosDisabled).toBe(true)
    vi.useRealTimers()
    await transport.dispose()
  })

  it("I3: attaches system prompt via session/new meta when append is supported", async () => {
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("catalog"),
    })
    await post(transport, "gemini-4-neon-high", {
      contents: contents("hi"),
      systemInstruction: { parts: [{ text: "You are a helpful assistant" }] },
    })
    expect(newSessionSpy.mock.calls.length).toBe(1)
    const meta = newSessionSpy.mock.calls[0]![1]
    expect(meta).toEqual({
      antigravity: { systemPrompt: { append: "You are a helpful assistant" } },
    })
    newSessionSpy.mockRestore()
    await transport.dispose()
  })

  it("I3: degrades once without meta when session/new rejects the append payload", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("pong", { rejectSessionMeta: true }),
    })
    const res = await post(transport, "gemini-4-neon-high", {
      contents: contents("hi"),
      systemInstruction: { parts: [{ text: "You are a helpful assistant" }] },
    })
    expect(res.status).toBe(200)
    // First newSession attempted with meta, second (degraded retry) without.
    expect(newSessionSpy.mock.calls.length).toBe(2)
    expect(newSessionSpy.mock.calls[0]![1]).toEqual({
      antigravity: { systemPrompt: { append: "You are a helpful assistant" } },
    })
    expect(newSessionSpy.mock.calls[1]![1]).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledWith(
      "ACP: systemPrompt.append rejected by agy; degrading to no-append for this conversation",
    )
    newSessionSpy.mockRestore()
    warnSpy.mockRestore()
    await transport.dispose()
  })

  it("reports a warn diagnostic when the child cannot be closed", async () => {
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const base = createFakeAgy("catalog")
    const proc: AcpProcess = {
      ...base,
      kill(): void {
        throw new Error("gone")
      },
    }
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        idleMs: 5000,
        permissionFallback: "deny",
        onDiagnostic: (level, message, fields) =>
          diagnostics.push({ level, message, fields }),
      },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => proc,
    })
    await transport.ensureConnection()
    await transport.close()
    const warn = diagnostics.find(
      (d) => d.level === "warn" && d.message === "ACP child close failed",
    )
    expect(warn).toBeDefined()
    expect(warn!.fields?.error).toBe("Error: gone")
    await transport.dispose()
  })

  it("reports a warn diagnostic naming the descendant count after session/new", async () => {
    vi.mocked(countDescendants).mockReturnValue(3)
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const base = createFakeAgy("catalog")
    const proc: AcpProcess = { ...base, pid: 1234 }
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        idleMs: 5000,
        permissionFallback: "deny",
        onDiagnostic: (level, message, fields) =>
          diagnostics.push({ level, message, fields }),
      },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => proc,
    })
    const conn = await transport.ensureConnection()
    await conn.newSession("/tmp/agy-acp-transport-test")
    const warn = diagnostics.find(
      (d) =>
        d.level === "warn" &&
        d.message === "agy started child processes while the isolated scope is active",
    )
    expect(warn).toBeDefined()
    expect(warn!.fields?.descendants).toBe(3)
    expect(vi.mocked(countDescendants)).toHaveBeenCalledWith(1234)
    await transport.dispose()
    vi.mocked(countDescendants).mockReset()
  })

  describe("setModel applied on session establishment", () => {
    it("fresh session: set_model issued with the request model id", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => {
          const fake = createFakeAgy("catalog", { setModelCalls: calls })
          return fake
        },
      })
      // catalog's availableModels lists only gemini-4-neon-high, so the
      // requested hydrogen id is not a member: straight to the base id.
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("hi") })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(calls).toEqual(["gemini-4-hydrogen"])
    })

    it("base model id with a variant header: set_model receives the tiered wire id", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () =>
          createFakeAgy("pong", {
            catalog: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
            ],
            setModelCalls: calls,
          }),
      })
      const res = await post(transport, "gemini-4-neon", { contents: contents("hi") }, true, {
        "x-opencode-model-variant": "medium",
      })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(calls).toEqual(["gemini-4-neon-medium"])
    })

    it("base model id with a body-only thinking tier: set_model receives the tiered wire id", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () =>
          createFakeAgy("pong", {
            catalog: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
            ],
            setModelCalls: calls,
          }),
      })
      const res = await post(
        transport,
        "gemini-4-neon",
        {
          contents: contents("hi"),
          providerOptions: { google: { thinkingLevel: "medium" } },
        },
      )
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(calls).toEqual(["gemini-4-neon-medium"])
    })

    it("base model id with a variant absent from agy's catalog falls back to the base id", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("catalog", { setModelCalls: calls }),
      })
      // catalog advertises only gemini-4-neon-high, so the composed hydrogen
      // tier is not a known member and the base id is sent instead.
      const res = await post(transport, "gemini-4-hydrogen", { contents: contents("hi") }, true, {
        "x-opencode-model-variant": "high",
      })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(calls).toEqual(["gemini-4-hydrogen"])
    })

    it("respawn + new session: set_model re-applied with the request model id", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 50, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("pong", { setModelCalls: calls }),
      })
      await post(transport, "gemini-4-hydrogen-high", { contents: contents("ping") })
      await transport.dispose() // closes the connection; the next transport respawns
      const callsBefore = calls.length
      const transport2 = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("pong", { setModelCalls: calls }),
      })
      // transport2 has an empty session map, so its turn establishes a fresh
      // session on a respawned connection and must re-apply set_model.
      const res = await post(transport2, "gemini-4-hydrogen-high", { contents: contents("ping again") })
      expect(res.status).toBe(200)
      await transport2.dispose()
      expect(calls.length).toBeGreaterThan(callsBefore)
    })

    it("replayFresh session: set_model issued on the new session", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("fork", { setModelCalls: calls, sessionCount: 2, distinctSessionIds: true }),
      })
      // Turn 1 stores two fingerprints; turn 2 diverges at the second -> replayFresh.
      await post(transport, "gemini-4-hydrogen-high", {
        contents: contents("turn one").concat(contents("turn two")),
      })
      await post(transport, "gemini-4-hydrogen-high", {
        contents: contents("turn one").concat(contents("turn two diverged")),
      })
      await transport.dispose()
      // fork's availableModels lists only gemini-4-neon-high, so straight to base id,
      // once on the first session and once on the fresh replay session.
      expect(calls).toEqual(["gemini-4-hydrogen", "gemini-4-hydrogen"])
    })

    it("rejected set_model does not fail the turn", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("catalog", { rejectSetModel: true, setModelCalls: calls }),
      })
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("hi") })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(calls.length).toBeGreaterThan(0)
    })

    it("respawn + load session: set_model re-applied after session/load on a mapped session", async () => {
      const calls: string[] = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("pong", { setModelCalls: calls }),
      })
      // Turn 1: fresh session, maps the key (same content reused on turn 2).
      await post(transport, "gemini-4-hydrogen-high", { contents: contents("ping") }, true, {
        "x-opencode-session-id": "ses_sml",
      })
      const callsAfterTurn1 = calls.length
      expect(callsAfterTurn1).toBeGreaterThan(0)

      // Kill the child unexpectedly so the next fetch respawns (wasRespawned).
      const conn = await transport.ensureConnection()
      conn.process.kill()
      await conn.process.exited()
      expect(transport.isAlive()).toBe(false)

      // Turn 2: identical content -> same key -> mapped session -> loadSession
      // path with wasRespawned=true -> set_model re-applied.
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("ping") }, true, {
        "x-opencode-session-id": "ses_sml",
      })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(calls.length).toBeGreaterThan(callsAfterTurn1)
    })

    it("answers a permission request with the ACP outcome shape", async () => {
      let fake: ReturnType<typeof createFakeAgy> | undefined
      const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => {
          fake = createFakeAgy("tool-allow")
          return fake
        },
        permission: { request: gatewayRequest } as unknown as PermissionGateway,
      })
      await transport.ensureConnection()
      const writeSpy = vi.spyOn(fake!.stdin, "write")
      // The tool turn is irrelevant to this assertion; only the permission
      // answer frame matters. The gateway answers allow, so agy answers with
      // the schema-shaped selected outcome (never the flat optionId shape).
      await post(transport, "gemini-4-neon-high", { contents: contents("run echo") }).catch(
        () => undefined,
      )
      const answer = writeSpy.mock.calls
        .map((c) => String(c[0]))
        .find((frame) => frame.includes("result") && frame.includes("outcome"))
      expect(answer).toBeDefined()
      expect(answer!).toContain('"outcome":{"outcome":"selected"')
      expect(answer!).not.toContain('"result":{"optionId"')
      await transport.dispose()
    })

    it("managed creates the gemini dir, passes --gemini-dir, and keeps it on dispose", async () => {
      const root = mkdtempSync(join(tmpdir(), "agy-acp-managed-"))
      const previous = process.env.XDG_DATA_HOME
      process.env.XDG_DATA_HOME = root
      try {
        let capturedDir: string | undefined
        const transport = new AcpTransport({
          config: { ...spawnOpts(), mcpScope: "managed", geminiDir: "" },
          cwd: "/tmp/agy-acp-transport-test",
          spawnProcess: (opts) => {
            capturedDir = opts.args[opts.args.indexOf("--gemini-dir") + 1]
            return createFakeAgy("catalog")
          },
        })
        await transport.ensureConnection()
        const expected = managedGeminiDir()
        expect(capturedDir).toBe(expected)
        expect(fsExists(capturedDir!)).toBe(true)
        await transport.dispose()
        // The managed directory is never deleted on dispose.
        expect(fsExists(capturedDir!)).toBe(true)
      } finally {
        process.env.XDG_DATA_HOME = previous
        rmSync(root, { recursive: true, force: true })
      }
    })

    it("forwards thought_level to every fresh agy session", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", acp_thought_level: "medium" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("catalog", { setConfigOptionCalls: configCalls }),
      })
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("hi") })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(
        configCalls.some((c) => c.configId === "thought_level" && c.value === "medium"),
      ).toBe(true)
    })

    it("forwards the variant header tier as thought_level when the body has no thinking config", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("catalog", { setConfigOptionCalls: configCalls }),
      })
      const res = await post(
        transport,
        "gemini-4-hydrogen-high",
        { contents: contents("hi") },
        true,
        { "x-opencode-model-variant": "low" },
      )
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(
        configCalls.some((c) => c.configId === "thought_level" && c.value === "low"),
      ).toBe(true)
    })

    it("undefined thoughtLevel never sends set_config_option", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () => createFakeAgy("catalog", { setConfigOptionCalls: configCalls }),
      })
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("hi") })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(configCalls.some((c) => c.configId === "thought_level")).toBe(false)
    })

    it("rejected thought_level does not fail the turn", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", acp_thought_level: "medium" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () =>
          createFakeAgy("catalog", { setConfigOptionCalls: configCalls, rejectConfigOption: true }),
      })
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("hi") })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(
        configCalls.some((c) => c.configId === "thought_level" && c.value === "medium"),
      ).toBe(true)
    })

    it("warns through config.onDiagnostic when thought_level is rejected and still returns 200", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const warnings: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
      const config: AcpTransportConfig = {
        ...spawnOpts(),
        idleMs: 5000,
        permissionFallback: "deny",
        acp_thought_level: "medium",
        onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => {
          warnings.push({ level, message, fields })
        },
      }
      const transport = new AcpTransport({
        config,
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () =>
          createFakeAgy("catalog", { setConfigOptionCalls: configCalls, rejectConfigOption: true }),
      })
      const res = await post(transport, "gemini-4-hydrogen-high", { contents: contents("hi") })
      expect(res.status).toBe(200)
      await transport.dispose()
      expect(
        configCalls.some((c) => c.configId === "thought_level" && c.value === "medium"),
      ).toBe(true)
      expect(
        warnings.some((w) => w.level === "warn" && w.message.includes("thought_level")),
      ).toBe(true)
    })

    it("applies thought_level once per session and re-sends only when it changes", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const sessionID = "acy-per-turn-session"
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", acp_thought_level: "medium" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () =>
          createFakeAgy("catalog", { setConfigOptionCalls: configCalls, sessionCount: 3 }),
      })
      try {
        // Turn 1: variant tier wins -> exactly one set_config_option.
        await post(
          transport,
          "gemini-4-hydrogen-high",
          { contents: contents("u1"), providerOptions: { google: { thinkingLevel: "low" } } },
          true,
          { "x-opencode-session-id": sessionID },
        )
        expect(
          configCalls.filter((c) => c.configId === "thought_level").map((c) => c.value),
        ).toEqual(["low"])

        // Turn 2: same body reuses the agy session -> nothing new.
        await post(
          transport,
          "gemini-4-hydrogen-high",
          { contents: contents("u1"), providerOptions: { google: { thinkingLevel: "low" } } },
          true,
          { "x-opencode-session-id": sessionID },
        )
        expect(
          configCalls.filter((c) => c.configId === "thought_level").map((c) => c.value),
        ).toEqual(["low"])

        // Turn 3: tier changes on the reused session -> exactly one new set_config_option.
        await post(
          transport,
          "gemini-4-hydrogen-high",
          { contents: contents("u1"), providerOptions: { google: { thinkingLevel: "xhigh" } } },
          true,
          { "x-opencode-session-id": sessionID },
        )
        expect(
          configCalls.filter((c) => c.configId === "thought_level").map((c) => c.value),
        ).toEqual(["low", "xhigh"])
      } finally {
        await transport.dispose()
      }
    })

    it("retries a rejected config option on the next turn", async () => {
      const configCalls: Array<{ sessionId: string; configId: string; value: string }> = []
      const sessionID = "acy-retry-session"
      const transport = new AcpTransport({
        config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny", acp_thought_level: "medium" },
        cwd: "/tmp/agy-acp-transport-test",
        spawnProcess: () =>
          createFakeAgy("catalog", { setConfigOptionCalls: configCalls, rejectConfigOption: true }),
      })
      try {
        const res = await post(
          transport,
          "gemini-4-hydrogen-high",
          { contents: contents("u1"), providerOptions: { google: { thinkingLevel: "low" } } },
          true,
          { "x-opencode-session-id": sessionID },
        )
        expect(res.status).toBe(200)
        expect(configCalls.some((c) => c.configId === "thought_level" && c.value === "low")).toBe(true)

        // The rejection cleared the tracking entry, so the next delta turn retries.
        await post(
          transport,
          "gemini-4-hydrogen-high",
          { contents: contents("u1").concat(contents("u2")), providerOptions: { google: { thinkingLevel: "low" } } },
          true,
          { "x-opencode-session-id": sessionID },
        )
        const retries = configCalls.filter((c) => c.configId === "thought_level" && c.value === "low")
        expect(retries.length).toBeGreaterThanOrEqual(2)
      } finally {
        await transport.dispose()
      }
    })
  })
})

describe("AcpTransport admission control", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("waits for a slot while the registry is saturated, then resolves and holds one slot; dispose frees it", async () => {
    const registry = new ChildRegistry(1)
    const holder = await registry.acquire() // saturate the registry

    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-test",
      spawnProcess: () => createFakeAgy("catalog"),
      registry,
    })

    let resolved = false
    const ensurePromise = transport.ensureConnection().then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(false)
    expect(registry.active).toBe(1)
    expect(registry.waiting).toBe(1)

    holder.release() // free the slot -> the waiter is granted
    await vi.advanceTimersByTimeAsync(0)
    await ensurePromise
    expect(resolved).toBe(true)
    expect(registry.active).toBe(1) // transport holds the slot
    expect(registry.waiting).toBe(0)

    await transport.dispose()
    expect(registry.active).toBe(0) // slot freed
    expect(registry.waiting).toBe(0)
  })
})

describe("validateSystemPromptAppend", () => {
  it("reports supported when the initialize capability advertises append", async () => {
    const conn = {
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        authMethods: [],
      },
    }
    const result = await validateSystemPromptAppend(conn)
    expect(result.supported).toBe(true)
    expect(result.shape).toBe("session-new-param")
  })

  it("reports unsupported without the capability", async () => {
    const conn = {
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      },
    }
    const result = await validateSystemPromptAppend(conn)
    expect(result.supported).toBe(false)
    expect(result.shape).toBe("unsupported")
  })
})

describe("resolveAcpThinkingTier", () => {
  it("resolves thinkingLevel directly from generationConfig", () => {
    expect(
      resolveAcpThinkingTier({ generationConfig: { thinkingConfig: { thinkingLevel: "low" } } }),
    ).toBe("low")
  })

  it("maps the xhigh budget sentinel to xhigh, never clamping to high", () => {
    expect(
      resolveAcpThinkingTier({
        generationConfig: { thinkingConfig: { thinkingBudget: 65536, includeThoughts: true } },
      }),
    ).toBe("xhigh")
  })

  it("returns undefined for an empty body", () => {
    expect(resolveAcpThinkingTier({})).toBeUndefined()
  })

  it("resolves providerOptions.google.thinkingLevel", () => {
    expect(resolveAcpThinkingTier({ providerOptions: { google: { thinkingLevel: "high" } } })).toBe(
      "high",
    )
  })
})

describe("resolveAcpThoughtLevel", () => {
  it("lets an advertised variant header win outright", () => {
    expect(resolveAcpThoughtLevel("low", {})).toBe("low")
    expect(resolveAcpThoughtLevel("xhigh", {})).toBe("xhigh")
  })

  it("ignores an unknown variant header and falls back to the body", () => {
    expect(resolveAcpThoughtLevel("minimal", {})).toBeUndefined()
    expect(resolveAcpThoughtLevel("", {})).toBeUndefined()
    expect(resolveAcpThoughtLevel("default", {})).toBeUndefined()
  })

  it("falls back to the body thinking config when the header is absent", () => {
    expect(
      resolveAcpThoughtLevel(undefined, {
        generationConfig: { thinkingConfig: { thinkingBudget: 65536 } },
      }),
    ).toBe("xhigh")
  })

  it("lets an advertised header win over a different body tier", () => {
    expect(
      resolveAcpThoughtLevel("medium", {
        generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
      }),
    ).toBe("medium")
  })
})

describe("composeAcpModelId", () => {
  it("composes the tiered wire id from a base id and an advertised variant", () => {
    expect(composeAcpModelId("gemini-4-neon", "high")).toBe("gemini-4-neon-high")
    expect(composeAcpModelId("gemini-helium", "medium")).toBe("gemini-helium-medium")
    expect(composeAcpModelId("claude-opus-5-5", "xhigh")).toBe("claude-opus-5-5-xhigh")
  })

  it("leaves an already tiered id unchanged", () => {
    expect(composeAcpModelId("gemini-4-hydrogen-high", "low")).toBe("gemini-4-hydrogen-high")
    expect(composeAcpModelId("gemini-4-neon-high", "high")).toBe("gemini-4-neon-high")
  })

  it("returns the base id when the variant is absent or not an advertised tier", () => {
    expect(composeAcpModelId("gemini-4-neon", undefined)).toBe("gemini-4-neon")
    expect(composeAcpModelId("gemini-4-neon", "minimal")).toBe("gemini-4-neon")
    expect(composeAcpModelId("gemini-4-neon", "default")).toBe("gemini-4-neon")
    expect(composeAcpModelId("gemini-4-neon", "")).toBe("gemini-4-neon")
  })
})

describe("resolveAcpMode", () => {
  it("maps the plan agent on a primary turn to agy's plan mode", () => {
    expect(resolveAcpMode("plan", "primary")).toBe("plan")
  })

  it("sends undefined for the auto agent", () => {
    expect(resolveAcpMode("auto", "primary")).toBeUndefined()
  })

  it("sends undefined for the accept-edits agent", () => {
    expect(resolveAcpMode("accept-edits", "primary")).toBeUndefined()
  })

  it("sends undefined for a build agent", () => {
    expect(resolveAcpMode("build", "primary")).toBeUndefined()
  })

  it("sends undefined when the agent header is missing", () => {
    expect(resolveAcpMode(undefined, "primary")).toBeUndefined()
  })

  it("sends undefined for the plan agent on an aux title turn", () => {
    expect(resolveAcpMode("plan", "title")).toBeUndefined()
  })
})

describe("AcpTransport headless determination (opencode run)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("treats an opencode run turn as headless and delivers the question text", async () => {
    // opencode run sends x-opencode-client (it is an OpenCode client) but runs
    // without an interactive form client, so it must be headless for
    // elicitation purposes. `formsAvailable: false` models the missing form-
    // capable client surface; with it the turn is headless even though the
    // client header is present.
    const formRequest = vi.fn(
      async (
        _elicitation: unknown,
        meta: { openCodeSessionID: string; headless: boolean },
      ): Promise<AcpElicitationResult> => ({
        action: "error",
        message: "elicitation is not available in this run",
      }),
    )
    const fake = createFakeAgy("elicit-headless")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), formsAvailable: false },
      cwd: "/tmp/agy-acp-transport-headless-test",
      spawnProcess: () => fake,
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    try {
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("ping") },
        true,
        {
          "x-opencode-session-id": "ses_run",
          "x-opencode-acp-kind": "primary",
          "x-opencode-client": "opencode",
        },
      )
      expect(res.status).toBe(200)
      const text = await res.text()
      // agy falls back to the numbered text question and ends the turn.
      expect(text).toContain("Should I pick X or Y? [1] X, [2] Y")
      expect(text).toContain('"finishReason":"STOP"')
      // The headless flag was forwarded to the form gateway (elicitation declined).
      expect(formRequest).toHaveBeenCalledTimes(1)
      const [, meta] = formRequest.mock.calls[0]!
      expect(meta).toEqual({ openCodeSessionID: "ses_run", headless: true })
      expect(fake.elicitationResults).toHaveLength(1)
      expect(fake.elicitationResults[0]).toEqual({
        action: "error",
        message: "elicitation is not available in this run",
      })
      // The pending ask_question tool call was answered so agy does not hang.
      expect(fake.clientToolResults).toHaveLength(1)
      const toolResult = fake.clientToolResults[0] as {
        update?: { sessionUpdate?: string; toolCallId?: string }
        sessionId?: string
      }
      expect(toolResult.update?.sessionUpdate).toBe("tool_call_update")
      expect(toolResult.update?.toolCallId).toBe("call_1")
      expect(toolResult.sessionId).toBe("fake-session-1")
    } finally {
      await transport.dispose()
    }
  })

  it("keeps the interactive (TUI) turn non-headless so a form is created", async () => {
    const calls: Array<{ openCodeSessionID: string; headless: boolean }> = []
    const formRequest = vi.fn(
      async (
        _elicitation: unknown,
        meta: { openCodeSessionID: string; headless: boolean },
      ): Promise<AcpElicitationResult> => {
        calls.push(meta)
        // Non-headless: the gateway proceeds to create a form instead of declining.
        return { action: "accept", content: { q1: "a" } }
      },
    )
    const fake = createFakeAgy("elicit-accept")
    const transport = new AcpTransport({
      config: { ...spawnOpts(), formsAvailable: true },
      cwd: "/tmp/agy-acp-transport-interactive-test",
      spawnProcess: () => fake,
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    try {
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("ping") },
        true,
        {
          "x-opencode-session-id": "ses_ui",
          "x-opencode-acp-kind": "primary",
          "x-opencode-client": "opencode-tui",
        },
      )
      expect(res.status).toBe(200)
      await res.text()
      // Interactive elicitation is untouched: the form gateway is invoked with
      // headless: false, so it proceeds to create a form rather than declining.
      expect(formRequest).toHaveBeenCalledTimes(1)
      expect(calls).toEqual([{ openCodeSessionID: "ses_ui", headless: false }])
      // The accept answer completes the elicitation and ends the turn.
      expect(fake.elicitationResults).toHaveLength(1)
      expect(fake.elicitationResults[0]).toEqual({ action: "accept", content: { q1: "a" } })
    } finally {
      await transport.dispose()
    }
  })
})

describe("synthesizerDisplayMode", () => {
  it("is narration mode when no tool-part capability is detected", () => {
    expect(synthesizerDisplayMode(undefined)).toBe("narration")
  })

  it("is native display mode when the tool-part capability is present", () => {
    const toolParts = { reflect: async () => true } as unknown as ToolPartGateway
    expect(synthesizerDisplayMode(toolParts)).toBe("native")
  })
})

describe("AcpTransport auxRequests skip", () => {
  it("rejects each aux kind locally with zero spawns while a primary request still runs", async () => {
    let spawnCount = 0
    const transport = new AcpTransport({
      config: { ...spawnOpts(), auxRequests: "skip", idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-skip-test",
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("pong")
      },
    })
    try {
      for (const kind of ["title", "compaction", "generate"] as const) {
        await expect(
          post(transport, "gemini-4-neon-high", { contents: contents("x") }, true, {
            "x-opencode-acp-kind": kind,
          }),
        ).rejects.toThrow(`auxiliary ${kind} requests are disabled`)
      }
      // No agy child was spawned for any aux request.
      expect(spawnCount).toBe(0)
      // A primary request is unaffected and spawns normally.
      const res = await post(transport, "gemini-4-neon-high", { contents: contents("ping") }, false, {
        "x-opencode-session-id": "ses_skip",
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.candidates?.[0]?.content?.parts?.[0]?.text).toBe("PONG")
      expect(spawnCount).toBe(1)
    } finally {
      await transport.dispose()
    }
  })

  it("rejects compaction locally when auxRequests is skip even with compactionStrategy in-place", async () => {
    let spawnCount = 0
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        auxRequests: "skip",
        compactionStrategy: "in-place",
        idleMs: 5000,
        permissionFallback: "deny",
      },
      cwd: "/tmp/agy-acp-transport-skip-inplace-test",
      spawnProcess: () => {
        spawnCount += 1
        return createFakeAgy("pong")
      },
    })
    try {
      await expect(
        post(transport, "gemini-4-neon-high", { contents: contents("compact") }, true, {
          "x-opencode-session-id": "ses_skip_inplace",
          "x-opencode-acp-kind": "compaction",
        }),
      ).rejects.toThrow("auxiliary compaction requests are disabled")
      expect(spawnCount).toBe(0)
    } finally {
      await transport.dispose()
    }
  })
})

describe("AcpTransport compaction side-effect suppression", () => {
  function createFakeRuntimeWithToolAndUsage() {
    let resolveDone!: (value: { result: { stopReason: string } }) => void
    const done = new Promise<{ result: { stopReason: string } }>((resolve) => {
      resolveDone = resolve
    })
    const recordVerifiedWindow = vi.fn().mockResolvedValue(undefined)
    const startTurn = vi.fn(
      async (
        _input: unknown,
        hooks: { onUpdate: (update: { sessionId: string; update: Record<string, unknown> }) => void },
      ) => {
        setTimeout(() => {
          hooks.onUpdate({
            sessionId: "agy-sess-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_1",
              title: "echo hi",
              status: "completed",
            },
          })
          hooks.onUpdate({
            sessionId: "agy-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "summary body" },
            },
          })
          hooks.onUpdate({
            sessionId: "agy-sess-1",
            update: {
              sessionUpdate: "usage_update",
              used: 12000,
              size: 100000,
            },
          })
          resolveDone({ result: { stopReason: "end_turn" } })
        }, 0)
        return { done, cancel: vi.fn() }
      },
    )
    return {
      startTurn,
      recordVerifiedWindow,
      dispose: vi.fn().mockResolvedValue(undefined),
    }
  }

  it("suppresses tool observations, narration, and verifiedWindow on compaction turns while keeping text and usage", async () => {
    const toolParts: ToolPartGateway = {
      reflect: vi.fn().mockResolvedValue(true),
    }
    const editAttribution: EditAttributionBridge = {
      record: vi.fn(),
    }
    const subagentSessions: SubagentSessionBridge = {
      record: vi.fn(),
    }
    const fakeRuntime = createFakeRuntimeWithToolAndUsage()
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        idleMs: 5000,
        permissionFallback: "deny",
        toolNarration: "full",
        toolParts,
        editAttribution,
        subagentSessions,
      },
      cwd: "/tmp/agy-acp-transport-compaction-test",
      runtime: fakeRuntime as unknown as import("./runtime").AcpRuntime,
    })
    try {
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("summarize above") },
        true,
        {
          "x-opencode-session-id": "ses_compact",
          "x-opencode-acp-kind": "compaction",
        },
      )
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toContain("summary body")
      expect(body).toContain('"promptTokenCount":12000')
      expect(body.split("\n").some((line) => line.includes("[tool]"))).toBe(false)
      expect(toolParts.reflect).not.toHaveBeenCalled()
      expect(editAttribution.record).not.toHaveBeenCalled()
      expect(subagentSessions.record).not.toHaveBeenCalled()
      expect(fakeRuntime.recordVerifiedWindow).not.toHaveBeenCalled()
    } finally {
      await transport.dispose()
    }
  })

  it("suppresses [tool] narration on compaction turns even without toolParts", async () => {
    const fakeRuntime = createFakeRuntimeWithToolAndUsage()
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        idleMs: 5000,
        permissionFallback: "deny",
        toolNarration: "summary",
      },
      cwd: "/tmp/agy-acp-transport-compaction-narration-test",
      runtime: fakeRuntime as unknown as import("./runtime").AcpRuntime,
    })
    try {
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("summarize above") },
        true,
        {
          "x-opencode-session-id": "ses_compact_narration",
          "x-opencode-acp-kind": "compaction",
        },
      )
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toContain("summary body")
      expect(body.split("\n").some((line) => line.includes("[tool]"))).toBe(false)
      expect(fakeRuntime.recordVerifiedWindow).not.toHaveBeenCalled()
    } finally {
      await transport.dispose()
    }
  })

  it("keeps tool observation and verifiedWindow active on primary turns", async () => {
    const toolParts: ToolPartGateway = {
      reflect: vi.fn().mockResolvedValue(true),
    }
    const editAttribution: EditAttributionBridge = {
      record: vi.fn(),
    }
    const subagentSessions: SubagentSessionBridge = {
      record: vi.fn(),
    }
    const fakeRuntime = createFakeRuntimeWithToolAndUsage()
    const transport = new AcpTransport({
      config: {
        ...spawnOpts(),
        idleMs: 5000,
        permissionFallback: "deny",
        toolNarration: "summary",
        toolParts,
        editAttribution,
        subagentSessions,
      },
      cwd: "/tmp/agy-acp-transport-primary-test",
      runtime: fakeRuntime as unknown as import("./runtime").AcpRuntime,
    })
    try {
      const res = await post(
        transport,
        "gemini-4-neon-high",
        { contents: contents("run echo") },
        true,
        {
          "x-opencode-session-id": "ses_primary",
          "x-opencode-acp-kind": "primary",
        },
      )
      expect(res.status).toBe(200)
      await res.text()
      expect(toolParts.reflect).toHaveBeenCalledTimes(1)
      expect(editAttribution.record).toHaveBeenCalledTimes(1)
      expect(subagentSessions.record).toHaveBeenCalledTimes(1)
      expect(fakeRuntime.recordVerifiedWindow).toHaveBeenCalledWith("gemini-4-neon-high", {
        used: 12000,
        size: 100000,
      })
    } finally {
      await transport.dispose()
    }
  })

  it("calls subagentSessions.onParentTurnEnd once on primary completion, cancel, and failure and never on compaction or aux turns", async () => {
    const cases: Array<{
      name: string
      kind: "primary" | "compaction" | "title" | "generate"
      stream: boolean
      settle: (
        resolve: (value: { result: { stopReason: string } }) => void,
        reject: (err: unknown) => void,
      ) => void
      expectedOutcome?: "completed" | "cancelled" | "failed"
    }> = [
      {
        name: "primary completed (stream)",
        kind: "primary",
        stream: true,
        settle: (resolve) => resolve({ result: { stopReason: "end_turn" } }),
        expectedOutcome: "completed",
      },
      {
        name: "primary completed (non-stream)",
        kind: "primary",
        stream: false,
        settle: (resolve) => resolve({ result: { stopReason: "end_turn" } }),
        expectedOutcome: "completed",
      },
      {
        name: "primary cancelled stopReason",
        kind: "primary",
        stream: true,
        settle: (resolve) => resolve({ result: { stopReason: "cancelled" } }),
        expectedOutcome: "cancelled",
      },
      {
        name: "primary AbortError rejection",
        kind: "primary",
        stream: true,
        settle: (_resolve, reject) => {
          const err = new Error("ACP request aborted")
          err.name = "AbortError"
          reject(err)
        },
        expectedOutcome: "cancelled",
      },
      {
        name: "primary non-cancel failure",
        kind: "primary",
        stream: true,
        settle: (_resolve, reject) => reject(new Error("boom")),
        expectedOutcome: "failed",
      },
      {
        name: "compaction turn ignored",
        kind: "compaction",
        stream: true,
        settle: (resolve) => resolve({ result: { stopReason: "end_turn" } }),
      },
      {
        name: "title aux turn ignored",
        kind: "title",
        stream: true,
        settle: (resolve) => resolve({ result: { stopReason: "end_turn" } }),
      },
      {
        name: "generate aux turn ignored",
        kind: "generate",
        stream: true,
        settle: (resolve) => resolve({ result: { stopReason: "end_turn" } }),
      },
    ]

    for (const tc of cases) {
      let resolveDone!: (value: { result: { stopReason: string } }) => void
      let rejectDone!: (err: unknown) => void
      const done = new Promise<{ result: { stopReason: string } }>((resolve, reject) => {
        resolveDone = resolve
        rejectDone = reject
      })
      const fakeRuntime = {
        startTurn: vi.fn(async () => {
          setTimeout(() => tc.settle(resolveDone, rejectDone), 0)
          return { done, cancel: vi.fn() }
        }),
        recordVerifiedWindow: vi.fn().mockResolvedValue(undefined),
        dispose: vi.fn().mockResolvedValue(undefined),
      }
      const onParentTurnEnd = vi.fn()
      const subagentSessions: SubagentSessionBridge = {
        record: vi.fn(),
        onParentTurnEnd,
      }
      const transport = new AcpTransport({
        config: {
          ...spawnOpts(),
          idleMs: 5000,
          permissionFallback: "deny",
          subagentSessions,
        },
        cwd: "/tmp/agy-acp-transport-subagent-end-test",
        runtime: fakeRuntime as unknown as import("./runtime").AcpRuntime,
      })
      try {
        const res = await post(
          transport,
          "gemini-4-neon-high",
          { contents: contents(tc.name) },
          tc.stream,
          {
            "x-opencode-session-id": "ses_sub_end",
            "x-opencode-acp-kind": tc.kind,
          },
        )
        await res.text()
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (tc.expectedOutcome !== undefined) {
          expect(onParentTurnEnd, tc.name).toHaveBeenCalledTimes(1)
          expect(onParentTurnEnd, tc.name).toHaveBeenCalledWith({
            openCodeSessionID: "ses_sub_end",
            outcome: tc.expectedOutcome,
          })
        } else {
          expect(onParentTurnEnd, tc.name).not.toHaveBeenCalled()
        }
      } finally {
        await transport.dispose()
      }
    }
  })
})

describe("AcpTransport abort propagation (Option A)", () => {
  it("forwards stream cancellation to runtime handle.cancel exactly once", async () => {
    const cancelSpy = vi.fn()
    const fakeRuntime = {
      startTurn: vi.fn().mockResolvedValue({
        done: new Promise(() => {}),
        cancel: cancelSpy,
      }),
      recordVerifiedWindow: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    }
    const transport = new AcpTransport({
      config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
      cwd: "/tmp/agy-acp-transport-abort-test",
      runtime: fakeRuntime as unknown as import("./runtime").AcpRuntime,
    })
    const controller = new AbortController()
    const res = await transport.fetch(
      "https://antigravity-provider.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencode-session-id": "ses_abort",
        },
        body: JSON.stringify({ contents: contents("hello") }),
        signal: controller.signal,
      },
    )
    expect(fakeRuntime.startTurn.mock.calls[0]?.[0]?.signal).toBe(controller.signal)
    await res.body?.cancel()
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    await transport.dispose()
  })
})

describe("parseCompactionEpochHeader", () => {
  it("treats an absent header as non-authoritative stock OpenCode fallback", () => {
    expect(parseCompactionEpochHeader(null)).toEqual({ authoritative: false })
  })

  it("normalizes an empty trimmed value to authoritative pre-compaction history", () => {
    expect(parseCompactionEpochHeader("")).toEqual({ authoritative: true, epoch: undefined })
    expect(parseCompactionEpochHeader("   ")).toEqual({ authoritative: true, epoch: undefined })
  })

  it("normalizes none (any case) to authoritative pre-compaction history", () => {
    expect(parseCompactionEpochHeader("none")).toEqual({ authoritative: true, epoch: undefined })
    expect(parseCompactionEpochHeader("  none  ")).toEqual({ authoritative: true, epoch: undefined })
    expect(parseCompactionEpochHeader("NONE")).toEqual({ authoritative: true, epoch: undefined })
  })

  it("treats a non-empty trimmed id as an authoritative compaction epoch", () => {
    expect(parseCompactionEpochHeader("msg_cmp_1")).toEqual({
      authoritative: true,
      epoch: "msg_cmp_1",
    })
    expect(parseCompactionEpochHeader("  msg_cmp_2  ")).toEqual({
      authoritative: true,
      epoch: "msg_cmp_2",
    })
  })
})

describe("AcpTransport.startStructuredTurn", () => {
  function makeTransport(configOverrides: Partial<AcpTransportConfig> = {}): {
    transport: AcpTransport
    runtime: { recordVerifiedWindow: ReturnType<typeof vi.fn>; startTurn: ReturnType<typeof vi.fn> }
    startTurnCalls: Array<{ input: unknown; sink: AcpTurnSink }>
    setResolveTurnConfig: (fn: (() => TurnLiveConfig) | undefined) => void
  } {
    const config: AcpTransportConfig = {
      agyPath: "agy",
      minVersion: "1.5.22",
      sandbox: false,
      idleMs: 5000,
      permissionFallback: "deny",
      autoApprove: false,
      mcpScope: "inherit",
      geminiDir: "",
      disableTelemetry: false,
      maxConcurrentChildren: 4,
      ...configOverrides,
    }
    const startTurnCalls: Array<{ input: unknown; sink: AcpTurnSink }> = []
    const recordVerifiedWindow = vi.fn().mockResolvedValue(undefined)
    const runtime = {
      startTurn: vi.fn(async (_input: unknown, _sink: AcpTurnSink) => {
        startTurnCalls.push({ input: _input, sink: _sink })
        return { done: Promise.resolve({ result: { stopReason: "end_turn" } }), cancel: vi.fn() }
      }),
      recordVerifiedWindow,
      dispose: vi.fn().mockResolvedValue(undefined),
    }
    const transport = new AcpTransport({
      config,
      cwd: "/tmp/agy-acp-transport-struct-test",
      runtime: runtime as unknown as import("./runtime").AcpRuntime,
      spawnProcess: () => createFakeAgy("catalog"),
    })
    return {
      transport,
      runtime,
      startTurnCalls,
      setResolveTurnConfig: (fn: (() => TurnLiveConfig) | undefined) => {
        config.resolveTurnConfig = fn
      },
    }
  }

  function turnContents(): StructuredTurnParams["contents"] {
    return [{ role: "user", parts: [{ text: "hi" }] }]
  }

  it("resolves session key, composed model id, and thought level and starts the runtime turn", async () => {
    const { transport, startTurnCalls } = makeTransport()
    const session = await transport.startStructuredTurn(
      {
        modelId: "gemini-4-neon",
        contents: turnContents(),
        headers: new Headers({ "x-opencode-session-id": "ses_struct" }),
        body: {},
      },
      { onUpdate: vi.fn() },
    )
    expect(startTurnCalls).toHaveLength(1)
    const input = startTurnCalls[0]!.input as {
      key: { kind: string; openCodeSessionID?: string }
      modelId: string
      thoughtLevel: string | undefined
      headless: boolean
    }
    expect(input.key).toEqual({ kind: "primary", openCodeSessionID: "ses_struct" })
    expect(input.modelId).toBe("gemini-4-neon")
    expect(input.headless).toBe(true)
    expect(session.key).toEqual({ kind: "primary", openCodeSessionID: "ses_struct" })
    expect(session.sessionID).toBe("ses_struct")
    expect(session.requestKind).toBe("primary")
    expect(session.isCompaction).toBe(false)
    expect(session.modelId).toBe("gemini-4-neon")
    expect(session.toolDisplay).toBe("auto")
    expect(session.toolNarration).toBe("summary")
    expect(session.handle.done).toBeDefined()
    expect(typeof session.handle.cancel).toBe("function")
    await transport.dispose()
  })

  it("composes the tiered wire model id from the variant header", async () => {
    const { transport, startTurnCalls } = makeTransport()
    await transport.startStructuredTurn(
      {
        modelId: "gemini-4-neon",
        contents: turnContents(),
        headers: new Headers({ "x-opencode-model-variant": "high" }),
        body: {},
      },
      { onUpdate: vi.fn() },
    )
    const input = startTurnCalls[0]!.input as { modelId: string }
    expect(input.modelId).toBe("gemini-4-neon-high")
    await transport.dispose()
  })

  it("falls back to live thoughtLevel when neither header nor body specifies a tier", async () => {
    const { transport, setResolveTurnConfig, startTurnCalls } = makeTransport({ acp_thought_level: "low" })
    setResolveTurnConfig(() => ({ thoughtLevel: "medium" }))
    await transport.startStructuredTurn(
      { modelId: "gemini-4-neon", contents: turnContents(), headers: new Headers(), body: {} },
      { onUpdate: vi.fn() },
    )
    const input = startTurnCalls[0]!.input as { thoughtLevel: string | undefined; modelId: string }
    expect(input.thoughtLevel).toBe("medium")
    expect(input.modelId).toBe("gemini-4-neon-medium")
    await transport.dispose()
  })

  it("uses the static acp_thought_level when resolveTurnConfig is absent", async () => {
    const { transport, startTurnCalls } = makeTransport({ acp_thought_level: "xhigh" })
    await transport.startStructuredTurn(
      { modelId: "gemini-4-neon", contents: turnContents(), headers: new Headers(), body: {} },
      { onUpdate: vi.fn() },
    )
    const input = startTurnCalls[0]!.input as { thoughtLevel: string | undefined; modelId: string }
    expect(input.thoughtLevel).toBe("xhigh")
    expect(input.modelId).toBe("gemini-4-neon-xhigh")
    await transport.dispose()
  })

  it("enforces auxRequests skip for non-primary turns before starting the runtime", async () => {
    const { transport, setResolveTurnConfig, startTurnCalls } = makeTransport()
    setResolveTurnConfig(() => ({ auxRequests: "skip" }))
    for (const kind of ["title", "compaction", "generate"] as const) {
      await expect(
        transport.startStructuredTurn(
          {
            modelId: "gemini-4-neon",
            contents: turnContents(),
            headers: new Headers({ "x-opencode-acp-kind": kind }),
            body: {},
          },
          { onUpdate: vi.fn() },
        ),
      ).rejects.toThrow(`auxiliary ${kind} requests are disabled: acp_aux_requests is set to "skip"`)
    }
    // No agy session was started for any rejected aux request.
    expect(startTurnCalls).toHaveLength(0)
    // A primary request is unaffected.
    await transport.startStructuredTurn(
      { modelId: "gemini-4-neon", contents: turnContents(), headers: new Headers(), body: {} },
      { onUpdate: vi.fn() },
    )
    expect(startTurnCalls).toHaveLength(1)
    await transport.dispose()
  })

  it("applies live Tier 1 config changes between turns without recreating the transport", async () => {
    const { transport, setResolveTurnConfig, startTurnCalls } = makeTransport()
    setResolveTurnConfig(() => ({ toolNarration: "summary", auxRequests: "agy", toolDisplay: "auto" }))
    const session1 = await transport.startStructuredTurn(
      { modelId: "gemini-4-neon", contents: turnContents(), headers: new Headers(), body: {} },
      { onUpdate: vi.fn() },
    )
    expect(session1.toolNarration).toBe("summary")
    expect(session1.toolDisplay).toBe("auto")

    // Change live config between turns; the same transport instance picks it up.
    setResolveTurnConfig(() => ({ toolNarration: "full", auxRequests: "skip", toolDisplay: "narration" }))
    const session2 = await transport.startStructuredTurn(
      { modelId: "gemini-4-neon", contents: turnContents(), headers: new Headers(), body: {} },
      { onUpdate: vi.fn() },
    )
    expect(session2.toolNarration).toBe("full")
    expect(session2.toolDisplay).toBe("narration")
    // startTurn was invoked twice on the same transport/runtime (no respawn).
    expect(startTurnCalls).toHaveLength(2)
    await transport.dispose()
  })

  it("makes recordVerifiedWindow a no-op on compaction turns", async () => {
    const { transport, startTurnCalls } = makeTransport()
    const session = await transport.startStructuredTurn(
      {
        modelId: "gemini-4-neon",
        contents: turnContents(),
        headers: new Headers({ "x-opencode-acp-kind": "compaction" }),
        body: {},
      },
      { onUpdate: vi.fn() },
    )
    expect(session.isCompaction).toBe(true)
    expect(session.recordVerifiedWindow).toBeDefined()
    session.recordVerifiedWindow("gemini-4-neon", { used: 1, size: 2 })
    const input = startTurnCalls[0]!.input as { key: { kind: string } }
    expect(input.key.kind).toBe("aux")
    await transport.dispose()
  })

  it("forwards recordVerifiedWindow to the runtime on primary turns", async () => {
    const { transport, runtime } = makeTransport()
    const session = await transport.startStructuredTurn(
      { modelId: "gemini-4-neon", contents: turnContents(), headers: new Headers(), body: {} },
      { onUpdate: vi.fn() },
    )
    session.recordVerifiedWindow("gemini-4-neon", { used: 10, size: 100 })
    expect(runtime.recordVerifiedWindow).toHaveBeenCalledWith("gemini-4-neon", { used: 10, size: 100 })
    await transport.dispose()
  })

  it("notifyParentTurnEnd is idempotent and guards subagent shadow sessions", async () => {
    const onParentTurnEnd = vi.fn()
    const subagentSessions: SubagentSessionBridge = { record: vi.fn(), onParentTurnEnd }
    const { transport } = makeTransport({ subagentSessions })
    const session = await transport.startStructuredTurn(
      {
        modelId: "gemini-4-neon",
        contents: turnContents(),
        headers: new Headers({ "x-opencode-session-id": "ses_parent" }),
        body: {},
      },
      { onUpdate: vi.fn() },
    )
    session.notifyParentTurnEnd("completed")
    session.notifyParentTurnEnd("completed")
    expect(onParentTurnEnd).toHaveBeenCalledTimes(1)
    expect(onParentTurnEnd).toHaveBeenCalledWith({ openCodeSessionID: "ses_parent", outcome: "completed" })
    await transport.dispose()
  })

  it("notifyParentTurnEnd skips compaction and aux turns", async () => {
    const onParentTurnEnd = vi.fn()
    const subagentSessions: SubagentSessionBridge = { record: vi.fn(), onParentTurnEnd }
    const { transport } = makeTransport({ subagentSessions })
    for (const kind of ["compaction", "title", "generate"] as const) {
      const session = await transport.startStructuredTurn(
        {
          modelId: "gemini-4-neon",
          contents: turnContents(),
          headers: new Headers({ "x-opencode-session-id": "ses_aux", "x-opencode-acp-kind": kind }),
          body: {},
        },
        { onUpdate: vi.fn() },
      )
      session.notifyParentTurnEnd("completed")
    }
    expect(onParentTurnEnd).not.toHaveBeenCalled()
    await transport.dispose()
  })

  it("notifyParentTurnEnd is skipped when live subagentShadowSessions is false", async () => {
    const onParentTurnEnd = vi.fn()
    const subagentSessions: SubagentSessionBridge = { record: vi.fn(), onParentTurnEnd }
    const { transport, setResolveTurnConfig } = makeTransport({ subagentSessions })
    setResolveTurnConfig(() => ({ subagentShadowSessions: false }))
    const session = await transport.startStructuredTurn(
      {
        modelId: "gemini-4-neon",
        contents: turnContents(),
        headers: new Headers({ "x-opencode-session-id": "ses_shadow" }),
        body: {},
      },
      { onUpdate: vi.fn() },
    )
    session.notifyParentTurnEnd("completed")
    expect(onParentTurnEnd).not.toHaveBeenCalled()
    await transport.dispose()
  })

  it("fetch applies live toolNarration from resolveTurnConfig on every turn", async () => {
    const { transport, setResolveTurnConfig } = makeTransport()
    setResolveTurnConfig(() => ({ toolNarration: "off" }))
    const res = await transport.fetch(
      "https://antigravity-provider.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencode-session-id": "ses_live_narration" },
        body: JSON.stringify({ contents: turnContents() }),
      },
    )
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text.split("\n").filter((line) => line.includes("[tool]"))).toHaveLength(0)
    await transport.dispose()
  })

  it("fetch applies changed live toolNarration on the second turn without respawning", async () => {
    let currentNarration: AcpToolNarrationMode = "summary"
    const config: AcpTransportConfig = {
      agyPath: "agy",
      minVersion: "1.5.22",
      sandbox: false,
      idleMs: 5000,
      permissionFallback: "deny",
      autoApprove: false,
      mcpScope: "inherit",
      geminiDir: "",
      disableTelemetry: false,
      maxConcurrentChildren: 4,
      resolveTurnConfig: () => ({ toolNarration: currentNarration }),
    }
    const transport = new AcpTransport({
      config,
      cwd: "/tmp/agy-acp-transport-live-change-test",
      spawnProcess: () => createFakeAgy("tool-allow", { sessionCount: 100 }),
      permission: { request: vi.fn().mockResolvedValue("allow" as const) } as unknown as PermissionGateway,
    })
    try {
      const res1 = await transport.fetch(
        "https://antigravity-provider.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-opencode-session-id": "ses_live_change" },
          body: JSON.stringify({ contents: turnContents() }),
        },
      )
      expect(res1.status).toBe(200)
      const text1 = await res1.text()
      expect(text1).toContain("[tool]")

      currentNarration = "off"
      const res2 = await transport.fetch(
        "https://antigravity-provider.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-opencode-session-id": "ses_live_change" },
          body: JSON.stringify({ contents: turnContents() }),
        },
      )
      expect(res2.status).toBe(200)
      const text2 = await res2.text()
      expect(text2.split("\n").filter((line) => line.includes("[tool]"))).toHaveLength(0)
    } finally {
      await transport.dispose()
    }
  })

  it("fetch honors toolDisplay narration by suppressing native tool-part display", async () => {
    const toolParts: ToolPartGateway = { reflect: async () => true }
    const config: AcpTransportConfig = {
      agyPath: "agy",
      minVersion: "1.5.22",
      sandbox: false,
      idleMs: 5000,
      permissionFallback: "deny",
      autoApprove: false,
      mcpScope: "inherit",
      geminiDir: "",
      disableTelemetry: false,
      maxConcurrentChildren: 4,
      toolParts,
      resolveTurnConfig: () => ({ toolDisplay: "narration" }),
    }
    const transport = new AcpTransport({
      config,
      cwd: "/tmp/agy-acp-transport-fetch-display-test",
      spawnProcess: () => createFakeAgy("tool-allow"),
    })
    try {
      const res = await transport.fetch(
        "https://antigravity-provider.invalid/v1beta/models/gemini-4-neon-high:streamGenerateContent",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-session-id": "ses_display_narration",
          },
          body: JSON.stringify({ contents: turnContents() }),
        },
      )
      expect(res.status).toBe(200)
      const text = await res.text()
      // Narration mode forced by toolDisplay: the [tool] line is still emitted
      // even though a tool-part gateway is present (native display suppressed).
      expect(text.split("\n").some((line) => line.includes("[tool]"))).toBe(true)
    } finally {
      await transport.dispose()
    }
  })
})
