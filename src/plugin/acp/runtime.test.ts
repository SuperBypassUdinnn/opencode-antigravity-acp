// Purpose: Tests AcpRuntime: turn orchestration against one agy child: sessions, permissions, elicitation, config options, record persistence.
// Data & Logic Flow: startTurn resolves mapped sessions, applies thought_level and system prompt, handles permission and elicitation requests, persists records, retries once on exhaustion.
// Key Components: AcpRuntime, startTurn, forgetSession, recordVerifiedWindow, permission and form gateways, verified window store, fake agy scenarios.

import { describe, expect, it, vi, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  AcpMcpServer,
  AcpPermissionDecision,
  AcpPermissionRequest,
  AcpRequestKind,
  AcpSessionKey,
  AcpSessionRecord,
  FormGateway,
  McpCatalog,
  PermissionGateway,
  SessionIdentity,
  SessionStore,
} from "./ports"
import { sessionKeyId } from "./ports"
import type { AcpModelInfo, AcpUpdate } from "./types"
import { contentFingerprint, legacyContentFingerprint, TOOL_CALL_TAG, TOOL_RESULT_TAG, type GeminiContent } from "./session-map"
import type { AcpNotice } from "./dialect"
import { AcpConnection, type SpawnAcpProcess } from "./connection"
import { createFakeAgy, type FakeAgy } from "./testing/fake-agy"
import {
  AcpRuntime,
  DEFAULT_CLAUDE_CACHE_TTL_MS,
  DEFAULT_GEMINI_CACHE_TTL_MS,
  IN_PLACE_NO_TOOLS_NOTE,
  resolveCacheTtlMs,
} from "./runtime"
import type { AcpTransportConfig } from "./transport"
import { mcpSignature } from "./mcp-mirror"
import { createAuxiliaryToolGuard, AUX_PERMISSIONS_DENY } from "./aux-guard"
import type { ProfileInfo } from "../profiles/service"
import { createDeidActivation } from "../deid/activation"
import { createOpencodeSessionStore } from "./host/opencode-session-store"

const key: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_1" }
const modelId = "gemini-4-neon-high"
const contents: GeminiContent[] = [{ role: "user", parts: [{ text: "hello" }] }]

function memoryStore(): SessionStore {
  return {
    load: vi.fn().mockResolvedValue(undefined),
    save: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  }
}

function memoryVerifiedWindowStore(): {
  read: (modelId: string) => Promise<{ used: number; size: number } | undefined>
  write: (modelId: string, window: { used: number; size: number }) => Promise<void>
} {
  const store = new Map<string, { used: number; size: number }>()
  return {
    read: async (modelId: string): Promise<{ used: number; size: number } | undefined> => store.get(modelId),
    write: async (modelId: string, window: { used: number; size: number }): Promise<void> => { store.set(modelId, window) },
  }
}

const identity: SessionIdentity = {
  resolve: () => ({ kind: "primary", openCodeSessionID: "ses_1" }),
}

function engineConfig(): {
  agyPath: string
  minVersion: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
  autoApprove: boolean
  mcpScope: "managed" | "isolated" | "inherit" | "custom"
  geminiDir: string
  disableTelemetry: boolean
  maxConcurrentChildren: number
  spawnEnv: NodeJS.ProcessEnv
} {
  return {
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
    spawnEnv: { HOME: "/state/profiles/alpha/home", PATH: "/usr/bin" },
  }
}

/** Records every agy child spawn and returns a distinct fake per call, so tests
 *  can assert which connection (primary vs auxiliary) spawned which child. */
function spawnRecorder(): {
  spawned: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>
  fakes: FakeAgy[]
  spawnProcess: SpawnAcpProcess
} {
  const spawned: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = []
  const fakes: FakeAgy[] = []
  const spawnProcess: SpawnAcpProcess = (opts) => {
    spawned.push({ command: opts.command, args: [...opts.args], cwd: opts.cwd, env: { ...opts.env } })
    const fake = createFakeAgy("pong", { sessionCount: 8, distinctSessionIds: true })
    fakes.push(fake)
    return fake
  }
  return { spawned, fakes, spawnProcess }
}

function spawnSpy(scenario: Parameters<typeof createFakeAgy>[0], opts: Parameters<typeof createFakeAgy>[1] = {}) {
  const fake = createFakeAgy(scenario, opts)
  const writeSpy = vi.spyOn(fake.stdin, "write")
  const writes = (): string[] => writeSpy.mock.calls.map((call) => String(call[0]))
  const methodCount = (method: string): number =>
    writes().filter((line) => line.includes(`"${method}"`)).length
  return { fake, writeSpy, writes, methodCount }
}

function parseWrittenPermissionAnswers(writes: string[]): Map<string, unknown> {
  const answers = new Map<string, unknown>()
  for (const line of writes) {
    try {
      const msg = JSON.parse(line) as { id?: unknown; method?: unknown; result?: unknown }
      if (typeof msg.id === "string" && msg.method === undefined && msg.result !== undefined) {
        answers.set(msg.id, msg.result)
      }
    } catch {
      // Ignore non-JSON writes in test assertions.
    }
  }
  return answers
}

function emptyCatalog(): McpCatalog {
  return { list: async () => [], signature: () => "" }
}

function userCatalog(servers: AcpMcpServer[]): McpCatalog {
  return { list: async () => [...servers], signature: () => "" }
}

/** The MCP list the fake agy received on session/new for the established
 *  session. Each test drives a single turn on a fresh runtime, so exactly one
 *  session/new carries the resolved list. */
function resolvedFromWrites(writes: string[]): AcpMcpServer[] {
  for (const line of writes) {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    const m = msg as { method?: unknown; params?: unknown }
    if (m.method === "session/new" && m.params !== null && typeof m.params === "object") {
      const mcpServers = (m.params as { mcpServers?: unknown }).mcpServers
      return Array.isArray(mcpServers) ? (mcpServers as AcpMcpServer[]) : []
    }
  }
  return []
}

function bridgeEntry(servers: AcpMcpServer[]): AcpMcpServer | undefined {
  return servers.find((server) => server.name === "opencode-tools")
}

function buildRuntime(
  fake: ReturnType<typeof createFakeAgy>,
  overrides: Partial<{
    onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
    acpThoughtLevel?: string
    store: SessionStore
    identity: SessionIdentity
    spawnProcess: SpawnAcpProcess
    mcp: McpCatalog
    permission: PermissionGateway
    forms: FormGateway
    onNotice?: (notice: AcpNotice) => void
    onAvailableModels?: (models: readonly AcpModelInfo[]) => void
    cacheTtlMs?: number
    onSessionCacheStateChange?: (updates: Array<{ sessionID: string; state: "warm" | "cold" | "unknown"; reason?: string; updatedAt?: number }>) => void
    verifiedWindowStore: { read(modelId: string): Promise<{ used: number; size: number } | undefined>; write(modelId: string, window: { used: number; size: number }): Promise<void> }
    auxiliaryTools?: { prepare(input: { conn: unknown; sessionId: string; profile: unknown }): Promise<void> } | undefined
    auxGeminiDir?: string
    auxCliDirName?: string
    deid?: (systemPrompt: string | undefined, contents: GeminiContent[]) => { systemPrompt: string | undefined; contents: GeminiContent[] }
    deidMaskText?: (text: string) => string
    postTurn?: (sessionId: string, emitUpdate: (update: AcpUpdate) => void) => void
    loadRetryDelayMs?: number
    toolExposure?: {
      enabled: boolean
      allowlist: string[]
      bridgeUrl?: string
      bridgeToken?: string
      resolveBridgeToken?: (openCodeSessionID: string) => string | undefined
      isToolPermitted?: (toolName: string) => boolean
      mcpSurfaces?: ReadonlyArray<"tools" | "resources" | "prompts">
    }
    config?: Partial<AcpTransportConfig>
  }> = {},
): AcpRuntime {
  return new AcpRuntime({
    config: {
      ...engineConfig(),
      ...overrides.config,
      acp_thought_level: overrides.acpThoughtLevel,
      onDiagnostic: overrides.onDiagnostic,
    },
    cwd: "/tmp/agy-acp-runtime-test",
    spawnProcess: overrides.spawnProcess ?? (() => fake),
    store: overrides.store ?? memoryStore(),
    identity: overrides.identity ?? identity,
    mcp: overrides.mcp ?? emptyCatalog(),
    permission: overrides.permission ?? { request: async () => "deny" as const },
    forms: overrides.forms ?? {
      request: async (): Promise<AcpElicitationResult> => ({ action: "cancel" }),
      cancelAll: async (): Promise<void> => undefined,
    },
    onDiagnostic: overrides.onDiagnostic,
    onNotice: overrides.onNotice,
    onAvailableModels: overrides.onAvailableModels,
    cacheTtlMs: overrides.cacheTtlMs,
    onSessionCacheStateChange: overrides.onSessionCacheStateChange,
    verifiedWindowStore: overrides.verifiedWindowStore,
    auxiliaryTools: overrides.auxiliaryTools,
    auxGeminiDir: overrides.auxGeminiDir,
    auxCliDirName: overrides.auxCliDirName,
    deid: overrides.deid,
    deidMaskText: overrides.deidMaskText,
    postTurn: overrides.postTurn,
    loadRetryDelayMs: overrides.loadRetryDelayMs,
    toolExposure: overrides.toolExposure,
  })
}

describe("AcpRuntime", () => {
  it("runs a turn through the fake agy and reports the session id", async () => {
    const { fake, writeSpy, methodCount } = spawnSpy("pong")
    const runtime = buildRuntime(fake)
    const updates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updates.push(update) } }
    try {
      const handle = await runtime.startTurn({ key, modelId, contents }, sink)
      const outcome = await handle.done
      expect(typeof outcome.sessionId).toBe("string")
      expect(outcome.sessionId.length).toBeGreaterThan(0)
      expect(outcome.modelId).toBe(modelId)
      expect(methodCount("session/new")).toBe(1)
      expect(methodCount("session/prompt")).toBe(1)
      expect(
        updates.filter((update) => String(update.update["sessionUpdate"]) === "agent_message_chunk"),
      ).toHaveLength(1)
    } finally {
      await runtime.dispose()
      writeSpy.mockRestore()
    }
  })

  it("reuses one agy session across two turns", async () => {
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 2 })
    const runtime = buildRuntime(fake)
    const updates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updates.push(update) } }
    const firstContents: GeminiContent[] = [{ role: "user", parts: [{ text: "u1" }] }]
    const secondContents: GeminiContent[] = [
      { role: "user", parts: [{ text: "u1" }] },
      { role: "user", parts: [{ text: "u2" }] },
    ]
    try {
      const first = await (await runtime.startTurn({ key, modelId, contents: firstContents }, sink)).done
      const second = await (await runtime.startTurn({ key, modelId, contents: secondContents }, sink)).done
      expect(second.sessionId).toBe(first.sessionId)
      expect(methodCount("session/new")).toBe(1)
      expect(methodCount("session/prompt")).toBe(2)
      expect(updates.filter((update) => String(update.update["sessionUpdate"]) === "agent_message_chunk")).toHaveLength(
        2,
      )
    } finally {
      await runtime.dispose()
    }
  })

  it("returns the turn result usage from the fake agy", async () => {
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake)
    const updatesSink: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updatesSink.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result).toBeDefined()
      expect(outcome.result!.usage?.totalTokens).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("rejects a soft compaction error returned as assistant text and does not synthesize it", async () => {
    const { fake } = spawnSpy("soft-compaction-error")
    const runtime = buildRuntime(fake)
    const updatesSink: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updatesSink.push(update) } }
    try {
      await expect((await runtime.startTurn({ key, modelId, contents }, sink)).done).rejects.toThrow(/soft failure/)
      // No model text delta carrying the soft-error string reached the client.
      expect(updatesSink.filter((u) => String(u.update["sessionUpdate"]) === "agent_message_chunk")).toHaveLength(0)
    } finally {
      await runtime.dispose()
    }
  })

  it("forgetSession removes the session mapping so the next turn starts fresh", async () => {
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 2 })
    const runtime = buildRuntime(fake)
    const updatesSink2: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updatesSink2.push(update) } }
    try {
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(methodCount("session/new")).toBe(1)
      runtime.forgetSession("ses_1")
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(methodCount("session/new")).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("records verified per-model windows under per-model keys and merges peaks", async () => {
    const vwStore = memoryVerifiedWindowStore()
    const runtime = buildRuntime(spawnSpy("pong").fake, { verifiedWindowStore: vwStore })
    try {
      await runtime.recordVerifiedWindow("gemini-4-neon-high", { used: 400_000, size: 1_048_576 })
      await runtime.recordVerifiedWindow("gemini-4-neon-high", { used: 800_000, size: 1_048_576 })
      await runtime.recordVerifiedWindow("claude-opus-5-5", { used: 150_000, size: 200_000 })
      // Peak merge: the second write raises used for the same model.
      expect(await vwStore.read("gemini-4-neon-high")).toEqual({ used: 800_000, size: 1_048_576 })
      // Per-model keys: a different model is independent.
      expect(await vwStore.read("claude-opus-5-5")).toEqual({ used: 150_000, size: 200_000 })
    } finally {
      await runtime.dispose()
    }
  })

  it("restores the agy session with session/load after a respawn", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }) })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const firstContents: GeminiContent[] = [{ role: "user", parts: [{ text: "u1" }] }]
      const secondContents: GeminiContent[] = [
        { role: "user", parts: [{ text: "u1" }] },
        { role: "user", parts: [{ text: "u2" }] },
      ]
      const first = await (await runtime.startTurn({ key, modelId, contents: firstContents }, sink)).done
      expect(typeof first.sessionId).toBe("string")
      expect(newSessionSpy).toHaveBeenCalledTimes(1)

      // Simulate a child respawn: kill the connection and wait for exit.
      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      const second = await (await runtime.startTurn({ key, modelId, contents: secondContents }, sink)).done
      expect(second.sessionId).toBe(first.sessionId)
      // The respawned turn restores through session/load with the first id
      // and the (empty) MCP list from the catalog.
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith(first.sessionId, expect.any(String), expect.any(Function), [])
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      loadSpy.mockRestore()
    }
  })

  it("persists the record after a turn", async () => {
    const saveSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: saveSpy,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(saveSpy).toHaveBeenCalledTimes(1)
      const record = saveSpy.mock.calls[0]![0]!
      expect(record).toMatchObject({
        v: 1,
        keyID: "primary:ses_1",
        openCodeSessionID: "ses_1",
        agySessionID: outcome.sessionId,
        modelID: "gemini-4-neon-high",
        mcpServers: [],
      })
      expect(typeof record.mcpSignature).toBe("string")
      expect(record.mcpSignature.length).toBeGreaterThan(0)
      expect(record.fingerprints).toHaveLength(1)
      expect(typeof record.updatedAt).toBe("string")
      expect(new Date(record.updatedAt).toISOString()).toBe(record.updatedAt)
    } finally {
      await runtime.dispose()
    }
  })

  it("persists only MCP server names", async () => {
    const diagnostics: string[] = []
    const mcp: McpCatalog = {
      list: async () => [
        {
          name: "mcp-server",
          command: "node",
          args: ["server.mjs"],
          env: [{ name: "TOKEN", value: "secret-value" }],
        },
      ],
      signature: mcpSignature,
    }
    const saveSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: saveSpy,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      store,
      mcp,
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(saveSpy).toHaveBeenCalledTimes(1)
      const record = saveSpy.mock.calls[0]![0]!
      expect(record.keyID).toBe("primary:ses_1")
      expect(record.mcpServers).toEqual(["mcp-server"])
      expect(typeof record.mcpSignature).toBe("string")
      expect(record.mcpSignature.length).toBeGreaterThan(0)
      // Environment values must never reach the persisted record.
      expect(JSON.stringify(record)).not.toContain("secret-value")
      expect(diagnostics.every((message) => !message.includes("secret-value"))).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })

  it("catalog-failure warning carries the elapsed time and does not fail the turn", async () => {
    const diagnostics: { level: string; message: string; fields?: Record<string, unknown> }[] = []
    const mcp: McpCatalog = {
      list: async () => {
        throw new Error("catalog down")
      },
      signature: () => "",
    }
    const saveSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: saveSpy,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      store,
      mcp,
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(saveSpy).toHaveBeenCalledTimes(1)
      const warning = diagnostics.find((d) => d.level === "warn" && d.message.includes("failed to resolve MCP servers"))
      expect(warning).toBeDefined()
      expect(typeof warning!.fields!.elapsedMs).toBe("number")
      expect(warning!.fields!.elapsedMs).toBeGreaterThanOrEqual(0)
      expect(warning!.fields!.source).toBe("catalog")
    } finally {
      await runtime.dispose()
    }
  })

  it("system-prompt degradation retry still sends the MCP list", async () => {
    const diagnostics: string[] = []
    const mcp: McpCatalog = {
      list: async () => [
        { name: "mcp-server", command: "node", args: ["server.mjs"], env: [] },
      ],
      signature: mcpSignature,
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong", { rejectSessionMeta: true })
    const runtime = buildRuntime(fake, {
      mcp,
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (
        await runtime.startTurn(
          { key, modelId, contents, systemPrompt: "system instructions" },
          sink,
        )
      ).done
      expect(typeof outcome.sessionId).toBe("string")
      // First call with _meta rejected; the degraded retry must still carry mcpServers.
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      const retry = newSessionSpy.mock.calls[newSessionSpy.mock.calls.length - 1]!
      expect(retry[2]).toEqual([{ name: "mcp-server", command: "node", args: ["server.mjs"], env: [] }])
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
    }
  })

  it("resource exhaustion with append and MCP retries once on a fresh session without the append", async () => {
    const diagnostics: string[] = []
    const removed: string[] = []
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(async (keyID: string) => {
        removed.push(keyID)
      }),
    }
    const mcp: McpCatalog = {
      list: async () => [
        { name: "mcp-server", command: "node", args: ["server.mjs"], env: [] },
      ],
      signature: mcpSignature,
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake, methodCount } = spawnSpy("pong", {
      sessionCount: 2,
      distinctSessionIds: true,
      exhaustWithAppendAndMcp: "rpc-error",
    })
    const runtime = buildRuntime(fake, {
      mcp,
      store,
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    const updates: AcpUpdate[] = []
    try {
      const outcome = await (
        await runtime.startTurn(
          { key, modelId, contents, systemPrompt: "system instructions" },
          { onUpdate: (update) => updates.push(update) },
        )
      ).done
      expect(outcome.sessionId).toBe("fake-session-2")
      expect(methodCount("session/new")).toBe(2)
      const first = newSessionSpy.mock.calls[0]!
      const retry = newSessionSpy.mock.calls[1]!
      expect(first[1]).toBeDefined()
      expect(retry[1]).toBeUndefined()
      expect(retry[2]).toEqual([{ name: "mcp-server", command: "node", args: ["server.mjs"], env: [] }])
      expect(removed).toContain(sessionKeyId(key))
      expect(diagnostics).toContain(
        "ACP: resource exhausted with systemPrompt.append and mirrored MCP servers; retrying once without the append",
      )
      expect(updates.some((u) => JSON.stringify(u.update).includes("PONG"))).toBe(true)
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
    }
  })

  it("resource exhaustion without mirrored MCP servers fails without a retry", async () => {
    const { fake, methodCount } = spawnSpy("pong", {
      sessionCount: 2,
      distinctSessionIds: true,
      failPromptWith: "transport error (ResourceExhausted, HTTP 429)",
    })
    const runtime = buildRuntime(fake)
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents, systemPrompt: "system instructions" },
        { onUpdate: () => {} },
      )
      await expect(handle.done).rejects.toThrow(/ResourceExhausted/)
      expect(methodCount("session/new")).toBe(1)
      expect(methodCount("session/prompt")).toBe(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("resource exhaustion without a system prompt fails without a retry", async () => {
    const mcp: McpCatalog = {
      list: async () => [{ name: "mcp-server", command: "node", args: [], env: [] }],
      signature: mcpSignature,
    }
    const { fake, methodCount } = spawnSpy("pong", {
      sessionCount: 2,
      distinctSessionIds: true,
      failPromptWith: "transport error (ResourceExhausted, HTTP 429)",
    })
    const runtime = buildRuntime(fake, { mcp })
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents },
        { onUpdate: () => {} },
      )
      await expect(handle.done).rejects.toThrow(/ResourceExhausted/)
      expect(methodCount("session/new")).toBe(1)
      expect(methodCount("session/prompt")).toBe(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("resource exhaustion retries at most once when the append-free retry also fails", async () => {
    const mcp: McpCatalog = {
      list: async () => [{ name: "mcp-server", command: "node", args: [], env: [] }],
      signature: mcpSignature,
    }
    const { fake, methodCount } = spawnSpy("pong", {
      sessionCount: 3,
      distinctSessionIds: true,
      failPromptWith: "transport error (ResourceExhausted, HTTP 429)",
    })
    const runtime = buildRuntime(fake, { mcp })
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents, systemPrompt: "system instructions" },
        { onUpdate: () => {} },
      )
      await expect(handle.done).rejects.toThrow(/ResourceExhausted/)
      expect(methodCount("session/new")).toBe(2)
      expect(methodCount("session/prompt")).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("resource exhaustion returned as assistant text with append and MCP also retries once", async () => {
    const mcp: McpCatalog = {
      list: async () => [{ name: "mcp-server", command: "node", args: [], env: [] }],
      signature: mcpSignature,
    }
    const { fake, methodCount } = spawnSpy("pong", {
      sessionCount: 2,
      distinctSessionIds: true,
      exhaustWithAppendAndMcp: "notice",
    })
    const notices: AcpNotice[] = []
    const runtime = buildRuntime(fake, { mcp, onNotice: (notice) => notices.push(notice) })
    try {
      const outcome = await (
        await runtime.startTurn(
          { key, modelId, contents, systemPrompt: "system instructions" },
          { onUpdate: () => {} },
        )
      ).done
      expect(outcome.sessionId).toBe("fake-session-2")
      expect(methodCount("session/new")).toBe(2)
      expect(notices.some((n) => n.kind === "quota_exhausted")).toBe(true)
      expect(runtime.getFlags().tosDisabled).toBe(false)
    } finally {
      await runtime.dispose()
    }
  })

  it("does not retry a resource-exhausted failure after output was already delivered", async () => {
    const diagnostics: string[] = []
    const mcp: McpCatalog = {
      list: async () => [{ name: "mcp-server", command: "node", args: [], env: [] }],
      signature: mcpSignature,
    }
    const { fake, methodCount } = spawnSpy("pong", {
      sessionCount: 2,
      distinctSessionIds: true,
      exhaustWithAppendAndMcp: "notice-after-chunk",
    })
    const runtime = buildRuntime(fake, {
      mcp,
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    const updates: AcpUpdate[] = []
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents, systemPrompt: "system instructions" },
        { onUpdate: (update) => updates.push(update) },
      )
      await expect(handle.done).rejects.toThrow(/RESOURCE_EXHAUSTED/)
      expect(methodCount("session/new")).toBe(1)
      expect(diagnostics).not.toContain(
        "ACP: resource exhausted with systemPrompt.append and mirrored MCP servers; retrying once without the append",
      )
      expect(updates.some((u) => JSON.stringify(u.update).includes("partial output"))).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })

  it("replays the visible transcript when session/load fails", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockRejectedValueOnce(new Error("-32002: Session not found"))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 2 })
    const runtime = buildRuntime(fake, { store, spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }) })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      expect(newSessionSpy).toHaveBeenCalledTimes(1)

      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      promptSpy.mockClear()
      await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done

      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      // The replay prefix carries the visible transcript, including the earlier user text;
      // the final prompt carries only the new content.
      const replayed = promptSpy.mock.calls.some((call) => JSON.stringify(call[1]).includes("u1"))
      const last = JSON.stringify(promptSpy.mock.calls.at(-1)![1])
      expect(replayed).toBe(true)
      expect(last).toContain("u2")
      expect(last).not.toContain("u1")
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("removes the persisted record when the session is forgotten", async () => {
    const removeSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      remove: removeSpy,
    }
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 2 })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      runtime.forgetSession("ses_1")
      // Default scope removes primary plus all three aux keyed records.
      expect(removeSpy).toHaveBeenCalledWith("primary:ses_1")
      expect(removeSpy).toHaveBeenCalledWith("aux:ses_1:title")
      expect(removeSpy).toHaveBeenCalledWith("aux:ses_1:compaction")
      expect(removeSpy).toHaveBeenCalledWith("aux:ses_1:generate")
      expect(removeSpy).toHaveBeenCalledTimes(4)
      // The in-memory mapping is gone too: the next turn starts fresh.
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(methodCount("session/new")).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("forgetSession with a scoped aux kind keeps the primary and the other aux sessions", async () => {
    const removeSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      remove: removeSpy,
    }
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      runtime.forgetSession("ses_1", "title")
      expect(removeSpy).toHaveBeenCalledTimes(1)
      expect(removeSpy).toHaveBeenCalledWith("aux:ses_1:title")
      expect(removeSpy).not.toHaveBeenCalledWith("primary:ses_1")
      expect(removeSpy).not.toHaveBeenCalledWith("aux:ses_1:compaction")
      expect(removeSpy).not.toHaveBeenCalledWith("aux:ses_1:generate")
    } finally {
      await runtime.dispose()
    }
  })

  it("persists an auxiliary request under its own keyed session id", async () => {
    const saveSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: saveSpy,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const auxKey: AcpSessionKey = { kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" }
    try {
      await (await runtime.startTurn({ key: auxKey, modelId, contents }, sink)).done
      expect(saveSpy).toHaveBeenCalledTimes(1)
      const record = saveSpy.mock.calls[0]![0]!
      expect(record.keyID).toBe(sessionKeyId(auxKey))
      expect(record.openCodeSessionID).toBe("ses_1")
      expect(typeof record.agySessionID).toBe("string")
      expect(methodCount("session/new")).toBe(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("serialises two concurrent turns for the same session", async () => {
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 1 })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const firstContents: GeminiContent[] = [{ role: "user", parts: [{ text: "u1" }] }]
    const secondContents: GeminiContent[] = [
      { role: "user", parts: [{ text: "u1" }] },
      { role: "user", parts: [{ text: "u2" }] },
    ]
    try {
      // Start both turns without awaiting the first: they must serialise.
      const firstHandle = await runtime.startTurn({ key, modelId, contents: firstContents }, sink)
      const secondHandle = await runtime.startTurn({ key, modelId, contents: secondContents }, sink)
      const first = await firstHandle.done
      const second = await secondHandle.done
      expect(first.sessionId).toBe(second.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      const blockTexts = promptSpy.mock.calls.map((call) => JSON.stringify(call[1]))
      expect(blockTexts).toHaveLength(2)
      expect(blockTexts[0]).toContain("u1")
      expect(blockTexts[1]).toContain("u2")
      expect(blockTexts[1]).not.toContain("u1")
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("fails the turn when the session record cannot be persisted", async () => {
    const warnings: Array<{ level: string; message: string }> = []
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockRejectedValue(new Error("disk full")),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, onDiagnostic: (level, message) => {
      warnings.push({ level, message })
    } })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      // A persist failure fails the turn: handle.done rejects while startTurn
      // had already resolved, and a warning is logged.
      await expect(
        (await runtime.startTurn({ key, modelId, contents }, sink)).done
      ).rejects.toThrow(/disk full/)
      expect(
        warnings.filter(
          (warning) => warning.level === "warn" && warning.message === "ACP: failed to persist session record",
        ),
      ).toHaveLength(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("answers a permission request for an unknown session with cancelled", async () => {
    const gatewayRequest = vi.fn().mockRejectedValue(new Error("gateway must not be called for an unknown session"))
    const { fake, writes, writeSpy } = spawnSpy("tool-allow", {
      permissionSessionId: "agy-unknown",
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      // An unmapped agy session is answered cancelled without consulting the gateway.
      expect(gatewayRequest).not.toHaveBeenCalled()
      const answer = writes().find((line) => line.includes('"outcome":{"outcome":"cancelled"'))
      expect(answer).toBeDefined()
    } finally {
      await runtime.dispose()
      writeSpy.mockRestore()
    }
  })

  it("cancels a permission request that exceeds the wait bound", async () => {
    const gatewayRequest = vi.fn().mockReturnValue(
      new Promise<AcpPermissionDecision>(() => {
        // never resolves: the wait bound must elapse
      }),
    )
    const { fake, writes, writeSpy } = spawnSpy("tool-allow")
    const config = { ...engineConfig(), permissionWaitMs: 50 }
    const runtime = new AcpRuntime({
      config,
      cwd: "/tmp/agy-acp-runtime-test",
      spawnProcess: () => fake,
      store: memoryStore(),
      identity,
      mcp: emptyCatalog(),
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      onDiagnostic: () => {},
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
      const answer = writes().find((line) => line.includes('"outcome":{"outcome":"cancelled"'))
      expect(answer).toBeDefined()
    } finally {
      await runtime.dispose()
      writeSpy.mockRestore()
    }
  })

  it("times concurrent permission waits out independently", async () => {
    const gatewayRequest = vi.fn().mockReturnValue(
      new Promise<AcpPermissionDecision>(() => {
        // never resolves: both wait bounds must elapse on their own timers
      }),
    )
    const { fake, writes, writeSpy } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              toolCallId: "call_a",
              kind: "execute",
              title: "echo A",
              rawInput: { CommandLine: "echo A" },
            },
          },
        },
        {
          kind: "request_permission",
          id: "perm-b",
          params: {
            toolCall: {
              toolCallId: "call_b",
              kind: "execute",
              title: "echo B",
              rawInput: { CommandLine: "echo B" },
            },
          },
        },
      ],
    })
    const config = { ...engineConfig(), permissionWaitMs: 50 }
    const runtime = new AcpRuntime({
      config,
      cwd: "/tmp/agy-acp-runtime-test",
      spawnProcess: () => fake,
      store: memoryStore(),
      identity,
      mcp: emptyCatalog(),
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      onDiagnostic: () => {},
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      // Both waits must reach their own bound: the first settlement must not
      // cancel the second wait's timer (which would hang the turn).
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(gatewayRequest).toHaveBeenCalledTimes(2)
      const answers = parseWrittenPermissionAnswers(writes())
      expect(answers.get("perm-a")).toEqual({ outcome: { outcome: "cancelled" } })
      expect(answers.get("perm-b")).toEqual({ outcome: { outcome: "cancelled" } })
    } finally {
      await runtime.dispose()
      writeSpy.mockRestore()
    }
  })

  it("never changes the agy session mode", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const { fake, methodCount } = spawnSpy("tool-allow")
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      // The session stays in default mode: the runtime never switches agy mode
      // and, with no thoughtLevel configured, never applies a config option.
      expect(methodCount("session/set_mode")).toBe(0)
      expect(methodCount("session/set_config_option")).toBe(0)
    } finally {
      await runtime.dispose()
    }
  })

  it("applies thought_level once per agy session and resends only on change", async () => {
    const sharedConfigOptionCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      acpThoughtLevel: "medium",
      // Each (re)spawn gets its own fake, mirroring real child restarts; all
      // of them record into the shared call list so assertions span respawns.
      spawnProcess: () =>
        createFakeAgy("pong", {
          setConfigOptionCalls: sharedConfigOptionCalls,
          sessionCount: 3,
          distinctSessionIds: true,
        }),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      // Turn 1: fresh agy session via session/new, configured tier applied.
      const first = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
          thoughtLevel: "medium",
        },
        sink,
      )).done
      expect(typeof first.sessionId).toBe("string")

      // Turn 2: contents diverge from the stored tail -> replayFresh
      // creates a new agy session; the configured tier is applied to the new
      // session id.
      const second = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u3" }] },
          ],
          thoughtLevel: "medium",
        },
        sink,
      )).done
      expect(typeof second.sessionId).toBe("string")
      expect(second.sessionId).not.toBe(first.sessionId)

      let calls = sharedConfigOptionCalls
      expect(calls).toHaveLength(2)
      expect(calls[0]!.sessionId).toBe(first.sessionId)
      expect(calls[1]!.sessionId).toBe(second.sessionId)
      for (const call of calls) {
        expect(call.configId).toBe("thought_level")
        expect(call.value).toBe("medium")
      }

      // Turn 3: reuse the mapped session (delta) with the same tier -> no new
      // config option call.
      await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u3" }] },
            { role: "user", parts: [{ text: "u4" }] },
          ],
          thoughtLevel: "medium",
        },
        sink,
      )).done
      expect(sharedConfigOptionCalls).toHaveLength(2)

      // Turn 4: same reused session but the variant tier switches to "low" ->
      // exactly one new config option call.
      await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u3" }] },
            { role: "user", parts: [{ text: "u4" }] },
            { role: "user", parts: [{ text: "u5" }] },
          ],
          thoughtLevel: "low",
        },
        sink,
      )).done
      calls = sharedConfigOptionCalls
      expect(calls).toHaveLength(3)
      expect(calls[2]!.configId).toBe("thought_level")
      expect(calls[2]!.value).toBe("low")
      expect(typeof calls[2]!.sessionId).toBe("string")
    } finally {
      await runtime.dispose()
    }
  })

  it("resends config after connection respawn clears per-session tracking", async () => {
    const sharedConfigOptionCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      acpThoughtLevel: "medium",
      spawnProcess: () =>
        createFakeAgy("pong", {
          setConfigOptionCalls: sharedConfigOptionCalls,
          sessionCount: 3,
          distinctSessionIds: true,
        }),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      // Turn 1: fresh session, config applied and tracked per agy session id.
      const first = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [{ role: "user", parts: [{ text: "u1" }] }],
          thoughtLevel: "medium",
        },
        sink,
      )).done
      expect(typeof first.sessionId).toBe("string")
      expect(sharedConfigOptionCalls).toHaveLength(1)
      expect(sharedConfigOptionCalls[0]!.sessionId).toBe(first.sessionId)
      expect(sharedConfigOptionCalls[0]!.value).toBe("medium")

      // The child dies: every agy session of this connection dies with it, so
      // the per-session config tracking must be cleared.
      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      // Turn 2: session/load re-establishes the same agy session id on the new
      // connection. With the tracking entry gone, the config must be re-sent
      // instead of skipped as "unchanged".
      const second = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [{ role: "user", parts: [{ text: "u1" }] }],
          thoughtLevel: "medium",
        },
        sink,
      )).done
      expect(typeof second.sessionId).toBe("string")
      expect(sharedConfigOptionCalls).toHaveLength(2)
      expect(sharedConfigOptionCalls[1]!.configId).toBe("thought_level")
      expect(sharedConfigOptionCalls[1]!.value).toBe("medium")
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps the turn alive when the option is rejected and retries next turn", async () => {
    const warns: Array<{ level: string; message: string }> = []
    const { fake, writeSpy, methodCount } = spawnSpy("pong", { rejectConfigOption: true, sessionCount: 2 })
    const runtime = buildRuntime(fake, {
      acpThoughtLevel: "medium",
      onDiagnostic: (level, message) => warns.push({ level, message }),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      // Turn 1: the option is sent, agy rejects it, and the turn still succeeds.
      const outcome = await (await runtime.startTurn({ key, modelId, contents, thoughtLevel: "medium" }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(outcome.result?.stopReason).toBe("end_turn")
      const calls = fake.setConfigOptionCalls
      expect(calls).toHaveLength(1)
      expect(calls[0]!.sessionId).toBe(outcome.sessionId)
      expect(calls[0]!.configId).toBe("thought_level")
      expect(calls[0]!.value).toBe("medium")
      expect(methodCount("session/prompt")).toBe(1)
      const warning = warns.find((w) => w.level === "warn" && w.message.includes("thought_level"))
      expect(warning).toBeDefined()

      // Turn 2: the rejection cleared the tracking entry, so the next turn
      // retries set_config_option for the same session.
      await (await runtime.startTurn({ key, modelId, contents, thoughtLevel: "medium" }, sink)).done
      expect(fake.setConfigOptionCalls).toHaveLength(2)
    } finally {
      await runtime.dispose()
      writeSpy.mockRestore()
    }
  })

  it("routes an accepted elicitation to the form gateway and answers accept", async () => {
    const formRequest = vi.fn().mockResolvedValue({
      action: "accept",
      content: { q1: "a" } as Record<string, unknown>,
    })
    const { fake } = spawnSpy("elicit-accept")
    const runtime = buildRuntime(fake, {
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(formRequest).toHaveBeenCalledTimes(1)
      const [elicitation, meta] = formRequest.mock.calls[0]!
      expect(elicitation.agySessionID).toBe("fake-session-1")
      expect(elicitation.message).toBe("Pick one option")
      expect(elicitation.requestedSchema).toEqual({
        type: "object",
        properties: {
          q1: {
            type: "string",
            oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }],
          },
        },
      })
      expect(meta).toEqual({ openCodeSessionID: "ses_1", headless: false })
      const answers = fake.elicitationResults
      expect(answers).toHaveLength(1)
      expect(answers[0]).toEqual({ action: "accept", content: { q1: "a" } })
    } finally {
      await runtime.dispose()
    }
  })

  it("answers a cancelled elicitation with the cancel action and cancels the agy turn", async () => {
    const formRequest = vi.fn().mockResolvedValue({ action: "cancel" })
    const { fake, writes } = spawnSpy("elicit-accept")
    const runtime = buildRuntime(fake, {
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(formRequest).toHaveBeenCalledTimes(1)
      const results = fake.elicitationResults
      expect(results).toHaveLength(1)
      expect(results[0]).toEqual({ action: "cancel" })
      const parsed = writes()
        .map((line) => {
          try {
            return JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown; result?: unknown }
          } catch {
            return undefined
          }
        })
        .filter((msg): msg is { id?: unknown; method?: unknown; params?: unknown; result?: unknown } => msg !== undefined)
      expect(parsed.some((msg) => msg.id === "elicit-1" && msg.method === undefined && JSON.stringify(msg.result) === JSON.stringify({ action: "cancel" }))).toBe(true)
      const cancelNotifications = parsed.filter((msg) => msg.method === "session/cancel")
      expect(cancelNotifications).toHaveLength(1)
      expect(cancelNotifications[0]).toEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "fake-session-1" },
      })
    } finally {
      await runtime.dispose()
    }
  })

  it("answers an elicitation error with JSON-RPC error and does not send session/cancel", async () => {
    const formRequest = vi.fn().mockResolvedValue({
      action: "error",
      message: "elicitation is not available in this run",
    } as const)
    const { fake, writes } = spawnSpy("elicit-accept")
    const runtime = buildRuntime(fake, {
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(fake.elicitationResults).toHaveLength(1)
      expect(fake.elicitationResults[0]).toEqual({
        action: "error",
        message: "elicitation is not available in this run",
      })
      const cancelNotifications = writes().filter((line) => line.includes('"session/cancel"'))
      expect(cancelNotifications).toHaveLength(0)
    } finally {
      await runtime.dispose()
    }
  })

  it("forwards headless: true to the form gateway for headless turns", async () => {
    const formRequest = vi.fn().mockResolvedValue({ action: "cancel" })
    const { fake } = spawnSpy("elicit-accept")
    const runtime = buildRuntime(fake, {
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents, headless: true }, sink)).done
      expect(formRequest).toHaveBeenCalledTimes(1)
      const [, meta] = formRequest.mock.calls[0]!
      expect(meta).toEqual({ openCodeSessionID: "ses_1", headless: true })
    } finally {
      await runtime.dispose()
    }
  })

  it("delivers the headless question text and ends the turn when elicitation is rejected", async () => {
    // Reproduces agy 1.6.0: ask_question arrives as a tool_call plus an
    // elicitation/create. The headless plugin rejects the elicitation (error),
    // agy falls back to the numbered text question (agent_message_chunk) and
    // ends the turn. The user must receive the question text and the turn must
    // terminate cleanly (no hang).
    const formRequest = vi.fn().mockResolvedValue({
      action: "error",
      message: "elicitation is not available in this run",
    } as const)
    const { fake } = spawnSpy("elicit-headless")
    const runtime = buildRuntime(fake, {
      forms: { request: formRequest, cancelAll: async (): Promise<void> => undefined },
    })
    const updates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents, headless: true }, sink)).done
      expect(formRequest).toHaveBeenCalledTimes(1)
      const [elicitation, meta] = formRequest.mock.calls[0]!
      expect(meta.headless).toBe(true)
      expect(fake.elicitationResults).toHaveLength(1)
      expect(fake.elicitationResults[0]).toEqual({ action: "error", message: "elicitation is not available in this run" })
      // The plugin responded to the ask_question tool call so agy does not hang
      // waiting for a tool result.
      expect(fake.clientToolResults).toHaveLength(1)
      const toolResult = fake.clientToolResults[0] as { update?: { sessionUpdate?: string; toolCallId?: string } }
      expect(toolResult.update?.sessionUpdate).toBe("tool_call_update")
      expect(toolResult.update?.toolCallId).toBe("call_1")
      // The fallback question text is delivered to the user as model text.
      const questionText = updates
        .filter((u) => String(u.update["sessionUpdate"]) === "agent_message_chunk")
        .map((u) => String((u.update as { content?: { text?: unknown } }).content?.text ?? ""))
        .join("")
      expect(questionText).toContain("Should I pick X or Y?")
      // The turn terminates cleanly.
      expect(outcome.result?.stopReason).toBe("end_turn")
    } finally {
      await runtime.dispose()
    }
  })

  it("resolves startTurn before the prompt completes", async () => {
    const { fake } = spawnSpy("pong", { holdPrompt: true })
    const runtime = buildRuntime(fake)
    const updates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updates.push(update) } }
    try {
      const handle = await runtime.startTurn({ key, modelId, contents }, sink)
      // startTurn resolves once the session is established and the prompt is
      // dispatched, not when the turn completes: the fake agy is held and has
      // not finished yet.
      const settled = await Promise.race([
        handle.done.then((): string => "done"),
        new Promise<string>((resolve): void => { setTimeout(() => resolve("pending"), 50) }),
      ])
      expect(settled).toBe("pending")
      // The update dispatched during the prompt reached the sink.
      expect(
        updates.filter((update) => String(update.update["sessionUpdate"]) === "agent_message_chunk"),
      ).toHaveLength(1)
      // Release the held turn so it can complete and the test can tear down.
      fake.releasePrompt()
      await handle.done
    } finally {
      await runtime.dispose()
    }
  })

  it("serialises the next turn on turn completion", async () => {
    const { fake, methodCount } = spawnSpy("pong", { holdPrompt: true, sessionCount: 2 })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const handle1 = await runtime.startTurn({ key, modelId, contents }, sink)
      // Start the second turn for the same session before the first finishes.
      const handle2Promise = runtime.startTurn({ key, modelId, contents }, sink)
      // The second turn must not resolve while the first is held: the
      // per-session queue serialises on turn completion, not on start.
      const settled2 = await Promise.race([
        handle2Promise.then((): string => "done"),
        new Promise<string>((resolve): void => { setTimeout(() => resolve("pending"), 50) }),
      ])
      expect(settled2).toBe("pending")
      // The fake agy has only received the first prompt so far.
      expect(methodCount("session/prompt")).toBe(1)
      // Release the first turn: it completes, then the second is dispatched.
      fake.releasePrompt()
      await handle1.done
      const handle2 = await handle2Promise
      await handle2.done
      // The second prompt was sent only after the first ended.
      expect(methodCount("session/prompt")).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("settles handle.done when commitTurn fails and does not deadlock the queue", async () => {
    let saveCalls = 0
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: async (): Promise<void> => {
        saveCalls += 1
        if (saveCalls === 1) {
          throw new Error("disk full")
        }
      },
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake } = spawnSpy("pong", { sessionCount: 2 })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      // startTurn resolves at dispatch, before commitTurn runs.
      const handle = await runtime.startTurn({ key, modelId, contents }, sink)
      // commitTurn persists after the prompt completes; save throws once, so
      // handle.done rejects while startTurn had already resolved.
      await expect(handle.done).rejects.toThrow(/disk full/)
      // The queue released: the next turn for the same session still proceeds.
      const next = await runtime.startTurn({ key, modelId, contents }, sink)
      await expect(next.done).resolves.toMatchObject({ sessionId: expect.any(String) })
      expect(saveCalls).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps the mapping unchanged after a failed replayFresh establishment so the next turn re-sends the current message", async () => {
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 3, distinctSessionIds: true })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const a1: GeminiContent = { role: "user", parts: [{ text: "a1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    try {
      // Turn 1: [u1, a1] establishes agy-1 and commits [u1, a1] on success.
      await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
      expect(methodCount("session/new")).toBe(1)

      // Turn 2: [u1, u2] diverges -> replayFresh calls session/new, which fails before prompt is sent.
      newSessionSpy.mockRejectedValueOnce(new Error("new session failed"))
      await expect(
        runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink),
      ).rejects.toThrow(/new session failed/)

      // The map is still at [u1, a1]: u2 was never delivered, so the next turn
      // replays fresh again (re-sending u2) with zero forkSession calls.
      const third = await (await runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink)).done
      expect(typeof third.sessionId).toBe("string")
      expect(forkSpy).not.toHaveBeenCalled()
      expect(newSessionSpy).toHaveBeenCalledTimes(3)
    } finally {
      await runtime.dispose()
      forkSpy.mockRestore()
      newSessionSpy.mockRestore()
    }
  })

  it("answers cancelled and drops narration when a pending permission's tool target diverges", async () => {
    const permission = vi.fn().mockResolvedValue("allow" as const)
    const { fake, writes, writeSpy } = spawnSpy("tool-allow", {
      sendPermissionFirst: true,
      // The tool call target (write_file) diverges from the permission target
      // (run_command / echo test).
      toolCallNotification: { name: "write_file", rawInput: { Path: "/tmp/x" } },
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(permission).toHaveBeenCalledTimes(1)
      // The permission is answered cancelled even though the gateway allows it,
      // because the tool call target diverged from the approved target.
      const answer = writes().find((line) => line.includes('"outcome":{"outcome":"cancelled"'))
      expect(answer).toBeDefined()
      // The diverging tool call was never narrated to the sink.
      expect(
        sinkUpdates.some((update) => {
          const kind = String(update.update["sessionUpdate"] ?? "")
          return kind === "tool_call" || kind === "tool_call_update"
        }),
      ).toBe(false)
    } finally {
      await runtime.dispose()
      writeSpy.mockRestore()
    }
  })

  it("answers concurrent permission requests independently", async () => {
    const permission = vi.fn(
      async (request: AcpPermissionRequest): Promise<AcpPermissionDecision> => {
        const command =
          typeof request.args?.["CommandLine"] === "string" ? request.args["CommandLine"] : ""
        return command === "echo A" ? "allow" : "deny"
      },
    )
    const { fake, writes } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              toolCallId: "call_a",
              kind: "execute",
              title: "echo A",
              rawInput: { CommandLine: "echo A" },
            },
          },
        },
        {
          kind: "request_permission",
          id: "perm-b",
          params: {
            toolCall: {
              toolCallId: "call_b",
              kind: "execute",
              title: "echo B",
              rawInput: { CommandLine: "echo B" },
            },
          },
        },
      ],
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(permission).toHaveBeenCalledTimes(2)
      const answers = parseWrittenPermissionAnswers(writes())
      expect(answers.get("perm-a")).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      })
      expect(answers.get("perm-b")).toEqual({
        outcome: { outcome: "selected", optionId: "deny" },
      })
    } finally {
      await runtime.dispose()
    }
  })

  it("does not cancel a pending permission when a sibling tool call is announced", async () => {
    const permission = vi.fn().mockResolvedValue("allow" as const)
    const { fake, writes } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              toolCallId: "call_a",
              kind: "execute",
              title: "echo A",
              rawInput: { CommandLine: "echo A" },
            },
          },
        },
        {
          kind: "tool_call",
          update: {
            toolCallId: "call_b",
            status: "execute",
            kind: "execute",
            title: "echo B",
            rawInput: { CommandLine: "echo B" },
          },
        },
        {
          kind: "request_permission",
          id: "perm-b",
          params: {
            toolCall: {
              toolCallId: "call_b",
              kind: "execute",
              title: "echo B",
              rawInput: { CommandLine: "echo B" },
            },
          },
        },
      ],
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(permission).toHaveBeenCalledTimes(2)
      const answers = parseWrittenPermissionAnswers(writes())
      expect(answers.get("perm-a")).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      })
      expect(answers.get("perm-b")).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      })
      expect(
        sinkUpdates.some((update) => update.update["toolCallId"] === "call_b"),
      ).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })

  it("fails closed when the same tool call's target diverges from its pending permission", async () => {
    const permission = vi.fn().mockResolvedValue("allow" as const)
    const { fake, writes } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              toolCallId: "call_a",
              kind: "execute",
              title: "echo test",
              rawInput: { CommandLine: "echo test" },
            },
          },
        },
        {
          kind: "tool_call_update",
          update: {
            toolCallId: "call_a",
            status: "execute",
            title: "write file",
            name: "write_file",
            rawInput: { Path: "/tmp/x" },
          },
        },
      ],
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      const answers = parseWrittenPermissionAnswers(writes())
      expect(answers.get("perm-a")).toEqual({ outcome: { outcome: "cancelled" } })
      expect(sinkUpdates).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it("fails closed when an untagged update matches none of several pending permissions", async () => {
    const permission = vi.fn().mockReturnValue(
      new Promise<AcpPermissionDecision>(() => {
        // never resolves: the guard, not the gateway, must answer cancelled
      }),
    )
    const { fake, writes } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              kind: "execute",
              title: "echo A",
              rawInput: { CommandLine: "echo A" },
            },
          },
        },
        {
          kind: "request_permission",
          id: "perm-b",
          params: {
            toolCall: {
              kind: "execute",
              title: "echo B",
              rawInput: { CommandLine: "echo B" },
            },
          },
        },
        {
          kind: "tool_call_update",
          update: {
            status: "execute",
            title: "write file",
            name: "write_file",
            rawInput: { Path: "/tmp/x" },
          },
        },
      ],
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      const answers = parseWrittenPermissionAnswers(writes())
      // Without identities the diverging update cannot be attributed to a
      // sibling, so every pending permission fails closed.
      expect(answers.get("perm-a")).toEqual({ outcome: { outcome: "cancelled" } })
      expect(answers.get("perm-b")).toEqual({ outcome: { outcome: "cancelled" } })
      expect(sinkUpdates).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps sibling permissions pending when an untagged update matches one pending target", async () => {
    const permission = vi.fn().mockImplementation(
      () =>
        new Promise<AcpPermissionDecision>((resolve) => {
          setTimeout(() => resolve("allow"), 30)
        }),
    )
    const { fake, writes } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              kind: "execute",
              title: "echo A",
              rawInput: { CommandLine: "echo A" },
            },
          },
        },
        {
          kind: "request_permission",
          id: "perm-b",
          params: {
            toolCall: {
              kind: "execute",
              title: "echo B",
              rawInput: { CommandLine: "echo B" },
            },
          },
        },
        {
          kind: "tool_call",
          update: {
            status: "execute",
            kind: "execute",
            title: "echo A",
            rawInput: { CommandLine: "echo A" },
          },
        },
      ],
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      const answers = parseWrittenPermissionAnswers(writes())
      expect(answers.get("perm-a")).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      })
      expect(answers.get("perm-b")).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      })
      expect(
        sinkUpdates.some((update) => String(update.update["sessionUpdate"]) === "tool_call"),
      ).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })

  it("treats an empty toolCallId as absent when binding a pending permission", async () => {
    const permission = vi.fn().mockResolvedValue("allow" as const)
    const { fake, writes } = spawnSpy("permission-script", {
      permissionEvents: [
        {
          kind: "request_permission",
          id: "perm-a",
          params: {
            toolCall: {
              toolCallId: "",
              kind: "execute",
              title: "echo test",
              rawInput: { CommandLine: "echo test" },
            },
          },
        },
        {
          kind: "tool_call_update",
          update: {
            toolCallId: "call_x",
            status: "execute",
            title: "write file",
            name: "write_file",
            rawInput: { Path: "/tmp/x" },
          },
        },
      ],
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      const answers = parseWrittenPermissionAnswers(writes())
      // An empty id is not an identity: the diverging update matches no
      // pending target and fails closed instead of streaming through.
      expect(answers.get("perm-a")).toEqual({ outcome: { outcome: "cancelled" } })
      expect(sinkUpdates).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it("allows and narrates a tool call whose target matches the pending permission", async () => {
    const permission = vi.fn().mockResolvedValue("allow" as const)
    const { fake, writes } = spawnSpy("tool-allow", {
      sendPermissionFirst: true,
      // Tool call target matches the permission target exactly.
      toolCallNotification: { toolKind: "execute", name: "run_command", rawInput: { CommandLine: "echo test" } },
    })
    const runtime = buildRuntime(fake, {
      permission: { request: permission } as unknown as PermissionGateway,
    })
    const sinkUpdates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { sinkUpdates.push(update) } }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(permission).toHaveBeenCalledTimes(1)
      // The permission is answered selected (single-use), not cancelled.
      const selected = writes().find((line) => line.includes('"outcome":{"outcome":"selected"'))
      expect(selected).toBeDefined()
      // The matching tool call was narrated to the sink.
      expect(
        sinkUpdates.some((update) => String(update.update["sessionUpdate"]) === "tool_call"),
      ).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })
})

describe("AcpRuntime auxiliary session isolation", () => {
  const modelA = "gemini-4-neon-high"
  const modelB = "claude-opus-5-5"
  const profile: ProfileInfo = {
    id: "alpha",
    home: "/state/profiles/alpha/home",
    builtin: false,
    ownership: "plugin",
    currentDefault: false,
  }

  function auxKey(requestKind: "title" | "compaction" | "generate"): AcpSessionKey {
    return { kind: "aux", openCodeSessionID: "ses_multi", requestKind }
  }

  it("gives primary, title, compaction and generate four distinct agy sessions and four persisted records", async () => {
    const saveSpy = vi.fn().mockResolvedValue(undefined)
    const store: SessionStore = {
      load: vi.fn().mockResolvedValue(undefined),
      save: saveSpy,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const keys: AcpSessionKey[] = [
      { kind: "primary", openCodeSessionID: "ses_multi" },
      auxKey("title"),
      auxKey("compaction"),
      auxKey("generate"),
    ]
    const sessionIds: string[] = []
    try {
      for (const k of keys) {
        const outcome = await (await runtime.startTurn({ key: k, modelId: modelA, contents, profile }, sink)).done
        sessionIds.push(outcome.sessionId)
      }
      expect(new Set(sessionIds).size).toBe(4)
      expect(methodCount("session/new")).toBe(4)
      expect(saveSpy).toHaveBeenCalledTimes(4)
      const keyIDs = saveSpy.mock.calls.map((call) => call[0]!.keyID)
      expect(keyIDs).toEqual([
        sessionKeyId({ kind: "primary", openCodeSessionID: "ses_multi" }),
        sessionKeyId({ kind: "aux", openCodeSessionID: "ses_multi", requestKind: "title" }),
        sessionKeyId({ kind: "aux", openCodeSessionID: "ses_multi", requestKind: "compaction" }),
        sessionKeyId({ kind: "aux", openCodeSessionID: "ses_multi", requestKind: "generate" }),
      ])
      for (const call of saveSpy.mock.calls) {
        const record = call[0]!
        expect(record.openCodeSessionID).toBe("ses_multi")
        expect(typeof record.agySessionID).toBe("string")
        expect(typeof record.keyID).toBe("string")
      }
      expect(runtime.resolveSessionContext(sessionIds[0]!)).toEqual({
        openCodeSessionID: "ses_multi",
        isAux: false,
      })
      for (const auxId of sessionIds.slice(1)) {
        expect(runtime.resolveSessionContext(auxId)).toEqual({
          openCodeSessionID: "ses_multi",
          isAux: true,
        })
      }
      expect(runtime.resolveSessionContext("unknown-agy-session")).toBeUndefined()
    } finally {
      await runtime.dispose()
    }
    for (const id of sessionIds) {
      expect(runtime.resolveSessionContext(id)).toBeUndefined()
    }
  })

  it("reuses the same aux function's agy session id across calls", async () => {
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const firstContents: GeminiContent[] = [{ role: "user", parts: [{ text: "u1" }] }]
    const secondContents: GeminiContent[] = [
      { role: "user", parts: [{ text: "u1" }] },
      { role: "user", parts: [{ text: "u2" }] },
    ]
    try {
      const first = await (
        await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents: firstContents, profile }, sink)
      ).done
      const second = await (
        await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents: secondContents, profile }, sink)
      ).done
      expect(second.sessionId).toBe(first.sessionId)
      expect(methodCount("session/new")).toBe(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("serialises concurrent calls for the same aux function while title and generate overlap", async () => {
    const { fake, methodCount } = spawnSpy("pong", { holdPrompt: true, sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const title1 = runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)
      const generate = runtime.startTurn({ key: auxKey("generate"), modelId: modelB, contents, profile }, sink)
      const title2 = runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)

      // title1 is dispatched first and its prompt is held (first prompt of the
      // fake). generate is a different function, so it overlaps and completes.
      const title1Handle = await title1
      const generateHandle = await generate
      const generateOutcome = await generateHandle.done
      expect(typeof generateOutcome.sessionId).toBe("string")
      expect(title1Handle).toBeDefined()
      // Different functions overlap: two prompts dispatched so far.
      expect(methodCount("session/prompt")).toBe(2)
      // Same function serialises: title2 must not start until title1 completes.
      const settled2 = await Promise.race([
        title2.then((): string => "done"),
        new Promise<string>((resolve) => { setTimeout(() => resolve("pending"), 50) }),
      ])
      expect(settled2).toBe("pending")

      fake.releasePrompt()
      await title1Handle.done
      const title2Handle = await title2
      await title2Handle.done
      expect(methodCount("session/prompt")).toBe(3)
    } finally {
      await runtime.dispose()
    }
  })

  it("sends each aux session's own model and variant to setModel", async () => {
    const setModelCalls: string[] = []
    const { fake } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true, setModelCalls })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)).done
      await (await runtime.startTurn({ key: auxKey("generate"), modelId: modelB, contents, profile }, sink)).done
      expect(setModelCalls).toContain(modelA)
      expect(setModelCalls).toContain(modelB)
    } finally {
      await runtime.dispose()
    }
  })

  it("routes auxiliary turns through a dedicated child with its own --gemini-dir", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-"))
    const { spawned, fakes, spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), { spawnProcess, auxGeminiDir })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const profile: ProfileInfo = {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
    try {
      const primary = await (
        await runtime.startTurn({ key, modelId: modelA, contents, profile }, sink)
      ).done
      const aux = await (
        await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)
      ).done
      // Primary and auxiliary turns run on different agy children.
      expect(spawned).toHaveLength(2)
      expect(fakes[0]).not.toBe(fakes[1])
      const auxSpawn = spawned.find((s) => s.args.includes("--gemini-dir"))
      expect(auxSpawn).toBeDefined()
      expect(auxSpawn!.args).toContain(auxGeminiDir)
      expect(auxSpawn!.args).toContain("--cli_dir_name")
      expect(auxSpawn!.args[auxSpawn!.args.indexOf("--cli_dir_name") + 1]).toBe("aux")
      expect(auxSpawn!.env.HOME).toBe(profile.home)
      const primarySpawn = spawned.find((s) => !s.args.includes("--gemini-dir"))
      expect(primarySpawn).toBeDefined()
      expect(primarySpawn!.args).not.toContain("--cli_dir_name")
      expect(primarySpawn!.env.HOME).toBe(profile.home)
      expect(primarySpawn).not.toBe(auxSpawn)
    } finally {
      await runtime.dispose()
      rmSync(auxGeminiDir, { recursive: true, force: true })
    }
  })
})

describe("AcpRuntime auxiliary tool guard", () => {
  const modelA = "gemini-4-neon-high"
  const profile: ProfileInfo = {
    id: "alpha",
    home: "/state/profiles/alpha/home",
    builtin: false,
    ownership: "plugin",
    currentDefault: false,
  }

  function auxKey(requestKind: "title" | "compaction" | "generate"): AcpSessionKey {
    return { kind: "aux", openCodeSessionID: "ses_guard", requestKind }
  }

  it("prepare runs only for aux keys, after establishment and before prompt", async () => {
    const prepare = vi.fn().mockResolvedValue(undefined)
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { auxiliaryTools: { prepare } })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId: modelA, contents, profile }, sink)).done
      expect(prepare).not.toHaveBeenCalled()

      const auxOutcome = await (
        await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)
      ).done
      expect(prepare).toHaveBeenCalledTimes(1)
      const [input] = prepare.mock.calls[0]!
      expect(input.sessionId).toBe(auxOutcome.sessionId)
      expect(input.profile).toBe(profile)
      expect(input.conn).toBeDefined()
      expect(methodCount("session/prompt")).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })

  it("a failing prepare rejects only that aux turn while the primary continues", async () => {
    const prepare = vi.fn().mockRejectedValue(new Error("guard down"))
    const { fake } = spawnSpy("pong", { sessionCount: 6, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { auxiliaryTools: { prepare } })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const primary = await (await runtime.startTurn({ key, modelId: modelA, contents, profile }, sink)).done
      expect(typeof primary.sessionId).toBe("string")

      await expect(
        runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink),
      ).rejects.toThrow("guard down")

      // The primary turn still runs after the aux failure.
      const again = await (await runtime.startTurn({ key, modelId: modelA, contents, profile }, sink)).done
      expect(typeof again.sessionId).toBe("string")
    } finally {
      await runtime.dispose()
    }
  })

  it("the guard double records the target agy session id and profile id", async () => {
    const prepare = vi.fn().mockResolvedValue(undefined)
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { auxiliaryTools: { prepare } })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: auxKey("compaction"), modelId: modelA, contents, profile }, sink)).done
      expect(prepare).toHaveBeenCalledTimes(1)
      const [input] = prepare.mock.calls[0]!
      expect(typeof input.sessionId).toBe("string")
      expect(input.sessionId.length).toBeGreaterThan(0)
      expect(input.profile).toBe(profile)
    } finally {
      await runtime.dispose()
    }
  })

  it("writes the deny-all settings to the aux cli_dir_name subdir before the aux prompt and re-verifies after tampering", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-"))
    const settingsPath = join(auxGeminiDir, "antigravity-cli", "aux", "settings.json")
    const primarySettingsPath = join(auxGeminiDir, "antigravity-cli", "settings.json")
    mkdirSync(join(auxGeminiDir, "antigravity-cli"), { recursive: true })
    writeFileSync(primarySettingsPath, "{\"primary\":true}\n")
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir })
    const spawns: Array<{ args: string[] }> = []
    const holds: FakeAgy[] = []
    const spawnProcess: SpawnAcpProcess = (opts) => {
      spawns.push({ args: [...opts.args] })
      const hold = createFakeAgy("pong", { holdPrompt: true, sessionCount: 2, distinctSessionIds: true })
      holds.push(hold)
      return hold
    }
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      store: memoryStore(),
      auxiliaryTools: guard,
      auxGeminiDir,
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const profile: ProfileInfo = {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
    try {
      // holdPrompt: the prompt is dispatched but not replied, so this is the
      // window after prepare ran and before/while the prompt is in flight.
      const handle = await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)
      const hold = holds[0]!
      // The aux connection was spawned with --gemini-dir and --cli_dir_name aux
      // pointing at the subdir that the guard seeds.
      const auxSpawn = spawns[spawns.length - 1]!
      expect(auxSpawn.args).toContain("--gemini-dir")
      expect(auxSpawn.args).toContain(auxGeminiDir)
      expect(auxSpawn.args).toContain("--cli_dir_name")
      expect(auxSpawn.args[auxSpawn.args.indexOf("--cli_dir_name") + 1]).toBe("aux")
      // prepare runs before conn.prompt: the deny-all settings file is seeded
      // and the primary settings.json is untouched.
      expect(existsSync(settingsPath)).toBe(true)
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
        permissions: { deny: [...AUX_PERMISSIONS_DENY] },
      })
      expect(readFileSync(primarySettingsPath, "utf8")).toBe("{\"primary\":true}\n")
      // Tampering between prompts is re-corrected on the next aux turn.
      writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["command(*)"] } }))
      hold.releasePrompt()
      await handle.done
      await (await runtime.startTurn({ key: auxKey("compaction"), modelId: modelA, contents, profile }, sink)).done
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
        permissions: { deny: [...AUX_PERMISSIONS_DENY] },
      })
    } finally {
      await runtime.dispose()
      rmSync(auxGeminiDir, { recursive: true, force: true })
    }
  })

  it("forwards a custom auxCliDirName to the auxiliary child spawn", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-custom-"))
    const { spawned, spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      auxGeminiDir,
      auxCliDirName: "aux-custom",
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)).done
      expect(spawned).toHaveLength(1)
      const args = spawned[0]!.args
      expect(args).toContain("--cli_dir_name")
      expect(args[args.indexOf("--cli_dir_name") + 1]).toBe("aux-custom")
    } finally {
      await runtime.dispose()
      rmSync(auxGeminiDir, { recursive: true, force: true })
    }
  })

  it("answers session/request_permission cancelled on the auxiliary connection, never approving on aux", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-"))
    const primaryFake = createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true })
    const auxFake = createFakeAgy("tool-allow", {
      sessionCount: 2,
      distinctSessionIds: true,
      permissionSessionId: "fake-session-1",
    })
    let spawnIndex = 0
    const spawnProcess: SpawnAcpProcess = () => {
      const fake = spawnIndex === 0 ? primaryFake : auxFake
      spawnIndex++
      return fake
    }
    const guard = { prepare: async (): Promise<void> => undefined }
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      store: memoryStore(),
      auxiliaryTools: guard,
      auxGeminiDir,
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const profile: ProfileInfo = {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
    try {
      await (await runtime.startTurn({ key, modelId: modelA, contents, profile }, sink)).done
      const auxHandle = await runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents, profile }, sink)
      await auxHandle.done
      // agy asked for permission on the auxiliary connection; the plugin answered
      // cancelled and never approved a tool on aux.
      expect(auxFake.permissionResults).toEqual([{ outcome: { outcome: "cancelled" } }])
    } finally {
      await runtime.dispose()
      rmSync(auxGeminiDir, { recursive: true, force: true })
    }
  })

  it("rejects an auxiliary turn without a profile with a clear error, primary unaffected", async () => {
    const { fake } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const prepare = vi.fn().mockResolvedValue(undefined)
    const runtime = buildRuntime(fake, { auxiliaryTools: { prepare } })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const profile: ProfileInfo = {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
    try {
      await expect(
        runtime.startTurn({ key: auxKey("title"), modelId: modelA, contents }, sink),
      ).rejects.toThrow("auxiliary turn requires a profile")
      expect(prepare).not.toHaveBeenCalled()
      // Primary turns do not require a profile and are unaffected.
      const primary = await (await runtime.startTurn({ key, modelId: modelA, contents }, sink)).done
      expect(typeof primary.sessionId).toBe("string")
    } finally {
      await runtime.dispose()
    }
  })
})

describe("AcpRuntime notice callback", () => {
  it("invokes onNotice and fails the turn for a TOS notice, then blocks the next turn", async () => {
    const notices: AcpNotice[] = []
    const { fake } = spawnSpy("tos-notice")
    const runtime = buildRuntime(fake, {
      onNotice: (notice: AcpNotice) => notices.push(notice),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const handle = await runtime.startTurn({ key, modelId, contents }, sink)
    await expect(handle.done).rejects.toThrow()
    expect(notices.length).toBeGreaterThanOrEqual(1)
    expect(notices.some((n) => n.kind === "tos_disabled")).toBe(true)
    expect(runtime.getFlags().tosDisabled).toBe(true)
    // The bench flag makes the next turn fail immediately.
    await expect(runtime.startTurn({ key, modelId, contents }, sink)).rejects.toThrow()
    await runtime.dispose()
  })

  it("invokes onNotice and fails the turn for a verification notice, then blocks the next turn", async () => {
    const notices: AcpNotice[] = []
    const { fake } = spawnSpy("verification-notice")
    const runtime = buildRuntime(fake, {
      onNotice: (notice: AcpNotice) => notices.push(notice),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const handle = await runtime.startTurn({ key, modelId, contents }, sink)
    await expect(handle.done).rejects.toThrow()
    expect(notices.length).toBeGreaterThanOrEqual(1)
    expect(notices.some((n) => n.kind === "verification_required")).toBe(true)
    expect(runtime.getFlags().verificationRequired).toBe(true)
    await expect(runtime.startTurn({ key, modelId, contents }, sink)).rejects.toThrow()
    await runtime.dispose()
  })

  it("invokes onNotice and fails the turn for a license notice, then blocks the next turn", async () => {
    const notices: AcpNotice[] = []
    const { fake } = spawnSpy("license-notice")
    const runtime = buildRuntime(fake, {
      onNotice: (notice: AcpNotice) => notices.push(notice),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const handle = await runtime.startTurn({ key, modelId, contents }, sink)
    await expect(handle.done).rejects.toThrow()
    expect(notices.length).toBeGreaterThanOrEqual(1)
    expect(notices.some((n) => n.kind === "license_required")).toBe(true)
    expect(runtime.getFlags().licenseRequired).toBe(true)
    await expect(runtime.startTurn({ key, modelId, contents }, sink)).rejects.toThrow()
    await runtime.dispose()
  })

  it("does not treat assistant text mentioning license_required as a license notice", async () => {
    const notices: AcpNotice[] = []
    const { fake } = spawnSpy("license-mention", { sessionCount: 2 })
    const runtime = buildRuntime(fake, {
      onNotice: (notice: AcpNotice) => notices.push(notice),
    })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
    expect(typeof outcome.sessionId).toBe("string")
    expect(notices.some((n) => n.kind === "license_required")).toBe(false)
    expect(runtime.getFlags().licenseRequired).toBe(false)
    const nextOutcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
    expect(typeof nextOutcome.sessionId).toBe("string")
    await runtime.dispose()
  })

  it("keeps security_warning non-benching: the turn succeeds and no bench flag is set", async () => {
    const { fake } = spawnSpy("security-warning")
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
    expect(typeof outcome.sessionId).toBe("string")
    expect(runtime.getFlags().tosDisabled).toBe(false)
    expect(runtime.getFlags().verificationRequired).toBe(false)
    expect(runtime.getFlags().licenseRequired).toBe(false)
    await runtime.dispose()
  })

  it("keeps quota_exhausted non-benching: no bench flag is set", async () => {
    const { fake } = spawnSpy("quota-notice")
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
    expect(typeof outcome.sessionId).toBe("string")
    expect(runtime.getFlags().tosDisabled).toBe(false)
    expect(runtime.getFlags().verificationRequired).toBe(false)
    expect(runtime.getFlags().licenseRequired).toBe(false)
    await runtime.dispose()
  })

  it("answers auth_failure without setting a bench flag", async () => {
    const { fake } = spawnSpy("auth-failure")
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    await expect(runtime.startTurn({ key, modelId, contents }, sink)).rejects.toThrow()
    // auth_failure invalidates sessions but does not set a persistent bench flag.
    expect(runtime.getFlags().tosDisabled).toBe(false)
    expect(runtime.getFlags().verificationRequired).toBe(false)
    expect(runtime.getFlags().licenseRequired).toBe(false)
    await runtime.dispose()
  })

  it("quota exhaustion fails fast on the first attempt with no retry loop and no bench flag", async () => {
    const notices: AcpNotice[] = []
    const { fake, writeSpy, methodCount } = spawnSpy("catalog", {
      failPromptWith: "quota exhausted for this model",
    })
    const runtime = buildRuntime(fake, { onNotice: (notice: AcpNotice) => notices.push(notice) })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const handle = await runtime.startTurn({ key, modelId, contents }, sink)
    await expect(handle.done).rejects.toThrow()
    // Exactly one prompt attempt: no retry loop on a quota error.
    expect(methodCount("session/prompt")).toBe(1)
    expect(notices.some((n) => n.kind === "quota_exhausted")).toBe(true)
    // Quota is non-benching per Task 8 semantics: no persistent bench flag.
    expect(runtime.getFlags().tosDisabled).toBe(false)
    expect(runtime.getFlags().verificationRequired).toBe(false)
    expect(runtime.getFlags().licenseRequired).toBe(false)
    await runtime.dispose()
    writeSpy.mockRestore()
  })

  it("license required benches on first occurrence and fails once with no retry loop", async () => {
    const notices: AcpNotice[] = []
    const { fake, writeSpy, methodCount } = spawnSpy("license-notice")
    const runtime = buildRuntime(fake, { onNotice: (notice: AcpNotice) => notices.push(notice) })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const handle = await runtime.startTurn({ key, modelId, contents }, sink)
    await expect(handle.done).rejects.toThrow()
    // Exactly one prompt attempt: no retry loop on a license error.
    expect(methodCount("session/prompt")).toBe(1)
    expect(notices.some((n) => n.kind === "license_required")).toBe(true)
    expect(runtime.getFlags().licenseRequired).toBe(true)
    await runtime.dispose()
    writeSpy.mockRestore()
  })
})

describe("Deid outbound wiring", () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots) {
      rmSync(root, { recursive: true, force: true })
    }
    roots.length = 0
    delete process.env.DEID_VAULT_PATH
    delete process.env.XDG_DATA_HOME
  })

  function makeActivation(): { activation: NonNullable<ReturnType<typeof createDeidActivation>> } {
    const root = mkdtempSync(join(tmpdir(), "deid-rt-root-"))
    roots.push(root)
    const shim = join(root, "stub-shim.js")
    writeFileSync(shim, "")
    const vault = join(root, "vault.json")
    writeFileSync(vault, JSON.stringify({ version: 1, values: [{ type: "name", value: "John Doe", token: "masked-john-doe" }] }))
    const xdg = join(root, "xdg")
    mkdirSync(xdg, { recursive: true })
    process.env.DEID_VAULT_PATH = vault
    process.env.XDG_DATA_HOME = xdg
    const activation = createDeidActivation({
      integrationEnabled: true,
      mode: "partial",
      profileHome: "/state/profiles/alpha/home",
      explicitGeminiDir: "",
      mcpScope: "managed",
      shimJsPath: shim,
      hostStateFile: join(root, "deid", "host-secret-state.jsonl"),
    })
    if (activation === null) {
      throw new Error("expected deid activation to succeed")
    }
    return { activation }
  }

  it("prompts agy with masked contents and computes session-map fingerprints from the masked text (canonical)", async () => {
    const { activation } = makeActivation()
    const { fake, writeSpy, methodCount } = spawnSpy("pong")
    const writes = (): string[] => writeSpy.mock.calls.map((call) => String(call[0]))
    const runtime = buildRuntime(fake, { deid: activation.transformOutbound })
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "Call John Doe" }] }] },
        { onUpdate: (update: AcpUpdate): void => undefined },
      )
      const outcome = await handle.done
      expect(outcome.sessionId).toBeDefined()
      const promptLine = writes().find((line) => line.includes('"session/prompt"'))
      expect(promptLine).toBeDefined()
      const prompt = JSON.parse(promptLine!).params as { prompt: { type: string; text: string }[] }
      expect(prompt.prompt[0]!.text).not.toContain("John Doe")
      expect(prompt.prompt[0]!.text).not.toBe("Call John Doe")
      expect(methodCount("session/prompt")).toBe(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("fails the turn with a DeidTurnError when the vault is unreadable, dispatching nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "deid-rt-unreadable-"))
    roots.push(root)
    const shim = join(root, "stub-shim.js")
    writeFileSync(shim, "")
    const vault = join(root, "vault.json")
    writeFileSync(vault, JSON.stringify({ version: 1, values: [] }))
    const xdg = join(root, "xdg")
    mkdirSync(xdg, { recursive: true })
    process.env.DEID_VAULT_PATH = vault
    process.env.XDG_DATA_HOME = xdg
    const activation = createDeidActivation({
      integrationEnabled: true,
      mode: "partial",
      profileHome: "/state/profiles/alpha/home",
      explicitGeminiDir: "",
      mcpScope: "managed",
      shimJsPath: shim,
      hostStateFile: join(root, "deid", "host-secret-state.jsonl"),
    })
    expect(activation).not.toBeNull()
    // Make the vault unreadable after activation so the lazy engine fails on the turn.
    rmSync(vault, { force: true })
    const { fake, methodCount } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { deid: activation!.transformOutbound })
    let error: unknown = null
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "hello" }] }] },
        { onUpdate: (update: AcpUpdate): void => undefined },
      )
      await handle.done
    } catch (err) {
      error = err
    } finally {
      await runtime.dispose()
    }
    expect(error).toBeDefined()
    expect(String(error)).toContain("deid turn error")
    // The turn failed before any prompt was dispatched to agy.
    expect(methodCount("session/prompt")).toBe(0)
  })

  it("masks auxiliary turns through the same path", async () => {
    const { activation } = makeActivation()
    const { fake, writeSpy } = spawnSpy("pong")
    const writes = (): string[] => writeSpy.mock.calls.map((call) => String(call[0]))
    const runtime = buildRuntime(fake, { deid: activation.transformOutbound })
    try {
      const auxKey: AcpSessionKey = { kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" }
      const handle = await runtime.startTurn(
        { key: auxKey, modelId, contents: [{ role: "user", parts: [{ text: "Call John Doe" }] }] },
        { onUpdate: (update: AcpUpdate): void => undefined },
      )
      await handle.done
      const promptLine = writes().find((line) => line.includes('"session/prompt"'))
      expect(promptLine).toBeDefined()
      expect(JSON.parse(promptLine!).params.prompt[0]!.text).not.toContain("John Doe")
      expect(JSON.parse(promptLine!).params.prompt[0]!.text).not.toBe("Call John Doe")
    } finally {
      await runtime.dispose()
    }
  })

  it("invokes postTurn once with the session id and delivers updates emitted from it", async () => {
    const { fake } = spawnSpy("pong")
    const updates: AcpUpdate[] = []
    const postTurn = vi.fn((sessionId: string, emitUpdate: (update: AcpUpdate) => void) => {
      emitUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "flushed tail" },
        },
      })
    })
    const runtime = buildRuntime(fake, { postTurn })
    try {
      const handle = await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "hello" }] }] },
        { onUpdate: (update: AcpUpdate): void => { updates.push(update) } },
      )
      await handle.done
      expect(postTurn).toHaveBeenCalledTimes(1)
      expect(postTurn).toHaveBeenCalledWith("fake-session-1", expect.any(Function))
      expect(
        updates.some(
          (update) =>
            JSON.stringify(update.update) ===
            JSON.stringify({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "flushed tail" },
            }),
        ),
      ).toBe(true)
    } finally {
      await runtime.dispose()
    }
  })
})

describe("Tool exposure wiring", () => {
  const userServers: AcpMcpServer[] = [{ name: "user-mcp", command: "node", args: ["user.js"] }]

  it("exposes no bridge entry with default settings (I3)", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { mcp: userCatalog(userServers) })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(servers).toEqual(userServers)
    expect(bridgeEntry(servers)).toBeUndefined()
  })

  it("exposes no bridge entry when the allowlist is empty (I3)", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const diagnostics: string[] = []
    const runtime = buildRuntime(fake, {
      mcp: userCatalog(userServers),
      toolExposure: { enabled: true, allowlist: [] },
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(servers).toEqual(userServers)
    expect(bridgeEntry(servers)).toBeUndefined()
    expect(diagnostics.some((message) => message.includes("bridge"))).toBe(false)
  })

  it("injects no bridge entry when exposure is on but no capabilities are registered", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const diagnostics: string[] = []
    const runtime = buildRuntime(fake, {
      mcp: emptyCatalog(),
      toolExposure: { enabled: true, allowlist: [] },
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(servers).toEqual([])
    expect(diagnostics.some((message) => message.includes("bridge injected"))).toBe(false)
  })

  it("keeps the catalog servers unchanged when the bridge is injected", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      mcp: userCatalog(userServers),
      toolExposure: {
        enabled: true,
        allowlist: ["subagent"],
        bridgeUrl: "http://127.0.0.1:43210",
        bridgeToken: "test-token",
      },
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(servers).toEqual([...userServers, bridgeEntry(servers)!])
    expect(servers.filter((server) => server.name === "user-mcp")).toEqual(userServers)
    expect(servers.filter((server) => server.name === "opencode-tools")).toHaveLength(1)
  })

  it("forwards bridgeUrl and bridgeToken into opencode-tools env without leaking secrets in diagnostics", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const bridgeUrl = "http://127.0.0.1:43210"
    const bridgeToken = "secret-bridge-token-value"
    const diagnostics: Array<{ message: string; fields?: Record<string, unknown> }> = []
    const runtime = buildRuntime(fake, {
      mcp: emptyCatalog(),
      toolExposure: {
        enabled: true,
        allowlist: ["preset:v1", "shell", "read"],
        bridgeUrl,
        bridgeToken,
      },
      onDiagnostic: (_level, message, fields) => diagnostics.push({ message, fields }),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    const bridge = bridgeEntry(servers)
    expect(bridge).toBeDefined()
    const envMap = new Map((bridge!.env ?? []).map((entry) => [entry.name, entry.value]))
    expect(envMap.get("ACP_TOOL_BRIDGE_URL")).toBe(bridgeUrl)
    expect(envMap.get("ACP_TOOL_BRIDGE_TOKEN")).toBe(bridgeToken)
    const allowlistEnv = envMap.get("ACP_TOOL_EXPOSE_ALLOWLIST") ?? ""
    expect(allowlistEnv.split(",")).toContain("subagent")
    expect(allowlistEnv.split(",")).toContain("shell")
    expect(allowlistEnv.split(",")).not.toContain("read")

    const bridgeDiag = diagnostics.find((entry) => entry.message.includes("bridge injected"))
    expect(bridgeDiag).toBeDefined()
    const serialized = JSON.stringify(diagnostics)
    expect(serialized).not.toContain(bridgeToken)
    expect(serialized).not.toContain(bridgeUrl)
    expect(serialized).not.toContain("subagent")
    expect(bridgeDiag!.fields?.capabilityCount).toBe(allowlistEnv.split(",").length)
  })

  it("injects opencode-tools with ACP_MCP_SURFACES in bridge MCP mode even when exposure is off", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const bridgeUrl = "http://127.0.0.1:43210"
    const bridgeToken = "secret-mcp-only-token"
    const diagnostics: string[] = []
    const runtime = buildRuntime(fake, {
      mcp: emptyCatalog(),
      toolExposure: { enabled: false, allowlist: [], bridgeUrl, bridgeToken, mcpSurfaces: ["tools", "resources"] },
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(servers).toHaveLength(1)
    const bridge = bridgeEntry(servers)
    expect(bridge).toBeDefined()
    const envMap = new Map((bridge!.env ?? []).map((entry) => [entry.name, entry.value]))
    expect(envMap.get("ACP_TOOL_EXPOSE_ALLOWLIST")).toBe("")
    expect(envMap.get("ACP_MCP_SURFACES")).toBe("tools,resources")
    expect(envMap.get("ACP_TOOL_BRIDGE_URL")).toBe(bridgeUrl)
    expect(JSON.stringify(diagnostics)).not.toContain(bridgeToken)
    expect(JSON.stringify(diagnostics)).not.toContain(bridgeUrl)
  })

  it("uses per-session bridge token from resolveBridgeToken in MCP mode and never logs it", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const bridgeUrl = "http://127.0.0.1:43210"
    const globalToken = "global-token-should-not-be-used"
    const sessionToken = "per-session-token-for-ses-1"
    const resolveBridgeToken = vi.fn(() => sessionToken)
    const diagnostics: string[] = []
    const runtime = buildRuntime(fake, {
      mcp: emptyCatalog(),
      toolExposure: {
        enabled: false,
        allowlist: [],
        bridgeUrl,
        bridgeToken: globalToken,
        resolveBridgeToken,
        mcpSurfaces: ["tools", "resources", "prompts"],
      },
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    expect(resolveBridgeToken).toHaveBeenCalledWith(key.openCodeSessionID)
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    const bridge = bridgeEntry(servers)
    expect(bridge).toBeDefined()
    const envMap = new Map((bridge!.env ?? []).map((entry) => [entry.name, entry.value]))
    expect(envMap.get("ACP_TOOL_BRIDGE_TOKEN")).toBe(sessionToken)
    expect(JSON.stringify(diagnostics)).not.toContain(sessionToken)
    expect(JSON.stringify(diagnostics)).not.toContain(globalToken)
  })

  it("fails closed without opencode-tools when resolveBridgeToken returns undefined or throws in MCP mode", async () => {
    for (const resolver of [() => undefined, () => { throw new Error("mint boom") }]) {
      const { fake, writeSpy } = spawnSpy("pong")
      const diagnostics: Array<{ level: string; message: string }> = []
      const runtime = buildRuntime(fake, {
        mcp: emptyCatalog(),
        toolExposure: {
          enabled: false,
          allowlist: [],
          bridgeUrl: "http://127.0.0.1:43210",
          bridgeToken: "global-token-must-not-fallback",
          resolveBridgeToken: resolver,
          mcpSurfaces: ["tools", "resources", "prompts"],
        },
        onDiagnostic: (level, message) => diagnostics.push({ level, message }),
      })
      try {
        await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
        await runtime.dispose()
      } catch {
        await runtime.dispose().catch(() => undefined)
      }
      const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
      expect(bridgeEntry(servers)).toBeUndefined()
      expect(diagnostics.some((d) => d.level === "warn" && d.message.includes("omitting opencode-tools"))).toBe(true)
    }
  })

  it("does not inject the bridge in MCP mode with partial credentials", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const bridgeUrl = "http://127.0.0.1:43210"
    const diagnostics: string[] = []
    const runtime = buildRuntime(fake, {
      mcp: emptyCatalog(),
      toolExposure: { enabled: false, allowlist: [], bridgeUrl, mcpSurfaces: ["tools"] },
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(bridgeEntry(servers)).toBeUndefined()
    expect(diagnostics.some((message) => message.includes("bridge injected"))).toBe(false)
  })

  it("does not inject the bridge when exposure is off and mcpSurfaces is absent", async () => {
    const { fake, writeSpy } = spawnSpy("pong")
    const diagnostics: string[] = []
    const runtime = buildRuntime(fake, {
      mcp: emptyCatalog(),
      toolExposure: { enabled: false, allowlist: [] },
      onDiagnostic: (_level, message) => diagnostics.push(message),
    })
    try {
      await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => undefined })
      await runtime.dispose()
    } catch {
      await runtime.dispose().catch(() => undefined)
    }
    const servers = resolvedFromWrites(writeSpy.mock.calls.map((call) => String(call[0])))
    expect(bridgeEntry(servers)).toBeUndefined()
    expect(diagnostics.some((message) => message.includes("bridge"))).toBe(false)
  })
})

describe("Single-gate auto-allow for opencode-tools hop", () => {
  const bridgeUrl = "http://127.0.0.1:43210"
  const bridgeToken = "secret-hop-token"
  const baseOptions = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ]
  const opencodeCallParams = (toolName: string, extra?: Record<string, unknown>) => ({
    toolName: "call_mcp_tool",
    args: { ServerName: "opencode-tools", ToolName: toolName, ...extra },
    options: baseOptions,
  })

  it("auto-allows primary session with active bridge and permitted opencode-tools ToolName without calling permission.request", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const diagnostics: Array<{ message: string; fields?: Record<string, unknown> }> = []
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent", { Arguments: { secretArg: "must-not-log" } }),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["subagent"], bridgeUrl, bridgeToken },
      onDiagnostic: (_level, message, fields) => diagnostics.push({ message, fields }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(gatewayRequest).not.toHaveBeenCalled()
      expect(fake.permissionResults).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }])
      const serialized = JSON.stringify(diagnostics)
      expect(serialized).not.toContain(bridgeToken)
      expect(serialized).not.toContain("must-not-log")
    } finally {
      await runtime.dispose()
    }
  })

  it("auto-allows exact subagent under preset:v1 when no isToolPermitted hook is provided", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["preset:v1"], bridgeUrl, bridgeToken },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(gatewayRequest).not.toHaveBeenCalled()
      expect(fake.permissionResults).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }])
    } finally {
      await runtime.dispose()
    }
  })

  it("routes non-bridge MCP server calls through permission.request", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: {
        toolName: "call_mcp_tool",
        args: { ServerName: "codegraph", ToolName: "codegraph_explore" },
        options: baseOptions,
      },
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["preset:v1"], bridgeUrl, bridgeToken },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
      expect(fake.permissionResults).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }])
    } finally {
      await runtime.dispose()
    }
  })

  it("does not auto-allow hard-denylisted ToolName even if explicitly allowlisted", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("read"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["subagent", "read"], bridgeUrl, bridgeToken },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("does not auto-allow hard-denylisted ToolName even when isToolPermitted returns true", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const isToolPermitted = vi.fn().mockReturnValue(true)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("read"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["preset:v1"], bridgeUrl, bridgeToken, isToolPermitted },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
      expect(isToolPermitted).not.toHaveBeenCalled()
    } finally {
      await runtime.dispose()
    }
  })

  it("routes non-allowlisted opencode-tools ToolName through permission.request", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("skill"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["subagent"], bridgeUrl, bridgeToken },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("respects isToolPermitted hook true/false and fails closed when it throws", async () => {
    const allowGateway = vi.fn().mockResolvedValue("deny" as const)
    const allowHook = vi.fn((toolName: string) => toolName === "worktree_worktree_status")
    const allowCase = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("worktree_worktree_status"),
    })
    const allowRuntime = buildRuntime(allowCase.fake, {
      permission: { request: allowGateway } as unknown as PermissionGateway,
      toolExposure: {
        enabled: true,
        allowlist: ["preset:v1"],
        bridgeUrl,
        bridgeToken,
        isToolPermitted: allowHook,
      },
    })
    try {
      const outcome = await (await allowRuntime.startTurn({ key, modelId, contents }, { onUpdate: () => {} })).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(allowHook).toHaveBeenCalledWith("worktree_worktree_status")
      expect(allowGateway).not.toHaveBeenCalled()
    } finally {
      await allowRuntime.dispose()
    }

    const denyGateway = vi.fn().mockResolvedValue("deny" as const)
    const denyHook = vi.fn().mockReturnValue(false)
    const denyCase = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const denyRuntime = buildRuntime(denyCase.fake, {
      permission: { request: denyGateway } as unknown as PermissionGateway,
      toolExposure: {
        enabled: true,
        allowlist: ["preset:v1"],
        bridgeUrl,
        bridgeToken,
        isToolPermitted: denyHook,
      },
    })
    try {
      const outcome = await (await denyRuntime.startTurn({ key, modelId, contents }, { onUpdate: () => {} })).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(denyHook).toHaveBeenCalledWith("subagent")
      expect(denyGateway).toHaveBeenCalledTimes(1)
    } finally {
      await denyRuntime.dispose()
    }

    const throwGateway = vi.fn().mockResolvedValue("deny" as const)
    const throwHook = vi.fn(() => {
      throw new Error("hook boom")
    })
    const throwCase = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const throwRuntime = buildRuntime(throwCase.fake, {
      permission: { request: throwGateway } as unknown as PermissionGateway,
      toolExposure: {
        enabled: true,
        allowlist: ["preset:v1"],
        bridgeUrl,
        bridgeToken,
        isToolPermitted: throwHook,
      },
    })
    try {
      const outcome = await (await throwRuntime.startTurn({ key, modelId, contents }, { onUpdate: () => {} })).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(throwGateway).toHaveBeenCalledTimes(1)
    } finally {
      await throwRuntime.dispose()
    }
  })

  it("never auto-allows auxiliary sessions even when bridge is active and ToolName is permitted", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-hop-"))
    const primaryFake = createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true })
    const auxFake = createFakeAgy("tool-allow", {
      sessionCount: 2,
      distinctSessionIds: true,
      permissionSessionId: "fake-session-1",
      permissionParams: opencodeCallParams("subagent"),
    })
    let spawnIndex = 0
    const spawnProcess: SpawnAcpProcess = () => {
      const fake = spawnIndex === 0 ? primaryFake : auxFake
      spawnIndex++
      return fake
    }
    const gatewayRequest = vi.fn().mockResolvedValue("allow" as const)
    const profile: ProfileInfo = {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      store: memoryStore(),
      auxiliaryTools: { prepare: async (): Promise<void> => undefined },
      auxGeminiDir,
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["subagent"], bridgeUrl, bridgeToken },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    const auxKey: AcpSessionKey = { kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" }
    try {
      await (await runtime.startTurn({ key, modelId, contents, profile }, sink)).done
      await (await runtime.startTurn({ key: auxKey, modelId, contents, profile }, sink)).done
      expect(auxFake.permissionResults).toEqual([{ outcome: { outcome: "cancelled" } }])
      expect(gatewayRequest).not.toHaveBeenCalled()
    } finally {
      await runtime.dispose()
      rmSync(auxGeminiDir, { recursive: true, force: true })
    }
  })

  it("auto-allows in bridge MCP mode with enabled false when isToolPermitted permits the ToolName", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const isToolPermitted = vi.fn().mockReturnValue(true)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: false, allowlist: [], bridgeUrl, bridgeToken, mcpSurfaces: ["tools"], isToolPermitted },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("end_turn")
      expect(gatewayRequest).not.toHaveBeenCalled()
      expect(isToolPermitted).toHaveBeenCalledWith("subagent")
      expect(fake.permissionResults).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }])
    } finally {
      await runtime.dispose()
    }
  })

  it("routes to permission.request in bridge MCP mode when isToolPermitted returns false", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const isToolPermitted = vi.fn().mockReturnValue(false)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: false, allowlist: [], bridgeUrl, bridgeToken, mcpSurfaces: ["tools"], isToolPermitted },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
      expect(fake.permissionResults).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }])
    } finally {
      await runtime.dispose()
    }
  })

  it("does not auto-allow in bridge MCP mode without the isToolPermitted hook", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: false, allowlist: [], bridgeUrl, bridgeToken, mcpSurfaces: ["tools"] },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, sink)).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
    }
  })

  it.each([
    { label: "enabled with no bridge credentials", toolExposure: { enabled: true, allowlist: ["subagent"] } },
    { label: "disabled with bridge credentials", toolExposure: { enabled: false, allowlist: ["subagent"], bridgeUrl, bridgeToken } },
    { label: "partial credentials (bridgeUrl only)", toolExposure: { enabled: true, allowlist: ["subagent"], bridgeUrl } },
    { label: "partial credentials (bridgeToken only)", toolExposure: { enabled: true, allowlist: ["subagent"], bridgeToken } },
    { label: "empty allowlist with bridge credentials", toolExposure: { enabled: true, allowlist: [], bridgeUrl, bridgeToken } },
  ])("routes to permission.request when bridge is inactive: $label", async ({ toolExposure }) => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: opencodeCallParams("subagent"),
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure,
    })
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => {} })).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("falls through to permission.request when no allow_once option is offered", async () => {
    const gatewayRequest = vi.fn().mockResolvedValue("deny" as const)
    const { fake } = spawnSpy("tool-allow", {
      permissionParams: {
        toolName: "call_mcp_tool",
        args: { ServerName: "opencode-tools", ToolName: "subagent" },
        options: [
          { optionId: "always", name: "Always Allow", kind: "allow_always" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    })
    const runtime = buildRuntime(fake, {
      permission: { request: gatewayRequest } as unknown as PermissionGateway,
      toolExposure: { enabled: true, allowlist: ["subagent"], bridgeUrl, bridgeToken },
    })
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents }, { onUpdate: () => {} })).done
      expect(outcome.result?.stopReason).toBe("permission_denied")
      expect(gatewayRequest).toHaveBeenCalledTimes(1)
      expect(fake.permissionResults).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }])
    } finally {
      await runtime.dispose()
    }
  })
})

describe("Compaction checkpoint reset", () => {
  it("uses a fresh agy session for a new compaction checkpoint and reuses it for continuation", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
    const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    const u3: GeminiContent = { role: "user", parts: [{ text: "u3" }] }
    try {
      const first = await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
      promptSpy.mockClear()
      const after = await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
      expect(after.sessionId).not.toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      expect(forkSpy).not.toHaveBeenCalled()
      expect(promptSpy.mock.calls.at(-1)![1]).toHaveLength(2)
      const checkpointPrompt = JSON.stringify(promptSpy.mock.calls.at(-1)![1])
      expect(checkpointPrompt).toContain("<conversation-checkpoint>")
      expect(checkpointPrompt).toContain("u2")
      expect(stored.get("primary:ses_1")!.agySessionID).toBe(after.sessionId)
      expect(stored.get("primary:ses_1")!.fingerprints).toEqual([contentFingerprint(cp), contentFingerprint(u2)])

      const continuation = await (await runtime.startTurn({ key, modelId, contents: [cp, u2, u3] }, sink)).done
      expect(continuation.sessionId).toBe(after.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      expect(promptSpy.mock.calls.at(-1)![1]).toHaveLength(1)
      expect(JSON.stringify(promptSpy.mock.calls.at(-1)![1])).toContain("u3")
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("keeps the prior mapping when a fresh compaction prompt fails and retries next turn", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
    const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
      const firstRecord = stored.get("primary:ses_1")!
      promptSpy.mockRejectedValueOnce(new Error("compaction prompt failed"))
      const failed = await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)
      await expect(failed.done).rejects.toThrow(/compaction prompt failed/)
      expect(stored.get("primary:ses_1")).toEqual(firstRecord)

      const retried = await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
      expect(retried.sessionId).not.toBe(firstRecord.agySessionID)
      expect(newSessionSpy.mock.calls.length).toBe(3)
      expect(forkSpy).not.toHaveBeenCalled()
      expect(stored.get("primary:ses_1")!.agySessionID).toBe(retried.sessionId)
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("keeps the prior mapping when fresh compaction session establishment fails", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
    const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
      const firstRecord = stored.get("primary:ses_1")!
      newSessionSpy.mockRejectedValueOnce(new Error("session/new failed"))
      await expect(runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).rejects.toThrow(/session\/new failed/)
      expect(stored.get("primary:ses_1")).toEqual(firstRecord)

      const retried = await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
      expect(retried.sessionId).not.toBe(firstRecord.agySessionID)
      expect(newSessionSpy.mock.calls.length).toBe(3)
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
    }
  })

  it("preserves historical Gemini functionCall (with thoughtSignature) and functionResponse on fresh handoff and persists fingerprintVersion 2", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    const history: GeminiContent[] = [
      { role: "user", parts: [{ text: "check file" }] },
      {
        role: "model",
        parts: [
          { text: "internal thought", thought: true, thoughtSignature: "sig-thought" },
          {
            functionCall: { id: "tc_1", name: "read", args: { path: "README.md" } },
            thoughtSignature: "skip_thought_signature_validator",
          },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { id: "tc_1", name: "read", response: { content: "# Title" } } },
        ],
      },
      { role: "user", parts: [{ text: "summarize" }] },
    ]
    try {
      await (await runtime.startTurn({ key, modelId, contents: history }, sink)).done
      const sentBlocks = promptSpy.mock.calls[0]?.[1]
      expect(sentBlocks).toEqual([
        { type: "text", text: "check file" },
        { type: "text", text: `${TOOL_CALL_TAG}{"id":"tc_1","name":"read","args":{"path":"README.md"}}` },
        { type: "text", text: `${TOOL_RESULT_TAG}{"id":"tc_1","name":"read","response":{"content":"# Title"}}` },
        { type: "text", text: "summarize" },
      ])
      const saved = stored.get("primary:ses_1")
      expect(saved?.fingerprintVersion).toBe(2)
      expect(saved?.fingerprints).toHaveLength(4)
    } finally {
      await runtime.dispose()
      promptSpy.mockRestore()
    }
  })

  it("restores a legacy persisted record without fingerprintVersion as v1 without spurious fork", async () => {
    const toolCallMsg: GeminiContent = {
      role: "model",
      parts: [{ functionCall: { id: "tc_1", name: "read", args: { path: "a.ts" } } }],
    }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    const stored = new Map<string, AcpSessionRecord>([
      [
        "primary:ses_1",
        {
          v: 1,
          keyID: "primary:ses_1",
          openCodeSessionID: "ses_1",
          agySessionID: "agy-legacy-1",
          modelID: modelId,
          fingerprints: [u1, toolCallMsg].map(legacyContentFingerprint),
          mcpServers: [],
          mcpSignature: "",
          updatedAt: "2026-12-27T00:00:00.000Z",
        },
      ],
    ])
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1, toolCallMsg, u2] }, sink)).done
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(forkSpy).not.toHaveBeenCalled()
      expect(promptSpy.mock.calls[0]?.[1]).toEqual([{ type: "text", text: "u2" }])
      expect(stored.get("primary:ses_1")?.fingerprintVersion).toBe(1)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })
})

describe("Per-connection session residency and -32002 recovery", () => {
  it("loads every persisted session on a respawned connection, not only the first session", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const keyA: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_a" }
    const keyB: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_b" }
    const { fake } = spawnSpy("pong")
    let spawnIndex = 0
    const runtime = buildRuntime(fake, {
      store,
      spawnProcess: () => {
        spawnIndex += 1
        return createFakeAgy("pong", { sessionCount: 4, distinctSessionIds: true })
      },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const a1 = await (await runtime.startTurn(
        { key: keyA, modelId, contents: [{ role: "user", parts: [{ text: "a1" }] }] },
        sink,
      )).done
      const b1 = await (await runtime.startTurn(
        { key: keyB, modelId, contents: [{ role: "user", parts: [{ text: "b1" }] }] },
        sink,
      )).done
      expect(a1.sessionId).not.toBe(b1.sessionId)

      // Kill and respawn the child connection: neither A nor B is resident anymore.
      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      loadSpy.mockClear()
      const a2 = await (await runtime.startTurn(
        {
          key: keyA,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "a1" }] },
            { role: "user", parts: [{ text: "a2" }] },
          ],
        },
        sink,
      )).done
      const b2 = await (await runtime.startTurn(
        {
          key: keyB,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "b1" }] },
            { role: "user", parts: [{ text: "b2" }] },
          ],
        },
        sink,
      )).done

      expect(spawnIndex).toBe(2)
      expect(a2.sessionId).toBe(a1.sessionId)
      expect(b2.sessionId).toBe(b1.sessionId)
      expect(loadSpy).toHaveBeenCalledTimes(2)
      expect(loadSpy.mock.calls[0]?.[0]).toBe(a1.sessionId)
      expect(loadSpy.mock.calls[1]?.[0]).toBe(b1.sessionId)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
    }
  })

  it("still calls session/load for a persisted session when a brand-new session ran first after respawn", async () => {
    const existingContents: GeminiContent[] = [{ role: "user", parts: [{ text: "e1" }] }]
    const stored = new Map<string, AcpSessionRecord>([
      [
        "primary:ses_existing",
        {
          v: 1,
          keyID: "primary:ses_existing",
          openCodeSessionID: "ses_existing",
          agySessionID: "agy-existing-99",
          modelID: modelId,
          fingerprints: existingContents.map(contentFingerprint),
          fingerprintVersion: 2,
          mcpServers: [],
          mcpSignature: "",
          updatedAt: "2026-12-28T00:00:00.000Z",
        },
      ],
    ])
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const keyExisting: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_existing" }
    const keyFresh: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_fresh" }
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      store,
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 4, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      // A brand-new session runs first on the fresh/respawned connection.
      const fresh = await (await runtime.startTurn(
        { key: keyFresh, modelId, contents: [{ role: "user", parts: [{ text: "f1" }] }] },
        sink,
      )).done
      expect(fresh.sessionId).not.toBe("agy-existing-99")
      expect(loadSpy).not.toHaveBeenCalled()

      // The pre-existing persisted session must still call session/load.
      const resumed = await (await runtime.startTurn(
        {
          key: keyExisting,
          modelId,
          contents: [
            ...existingContents,
            { role: "user", parts: [{ text: "e2" }] },
          ],
        },
        sink,
      )).done
      expect(resumed.sessionId).toBe("agy-existing-99")
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy.mock.calls[0]?.[0]).toBe("agy-existing-99")
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
    }
  })

  it("isolates primary session load and config state from auxiliary connection spawn and exit", async () => {
    const sharedConfigOptionCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      acpThoughtLevel: "medium",
      spawnProcess: () => createFakeAgy("pong", { setConfigOptionCalls: sharedConfigOptionCalls, sessionCount: 4, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const primary1 = await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "p1" }] }], thoughtLevel: "medium" },
        sink,
      )).done
      expect(sharedConfigOptionCalls).toHaveLength(1)

      // Spawn an auxiliary connection and run a title turn, then kill it.
      const auxKey: AcpSessionKey = { kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" }
      await (await runtime.startTurn(
        { key: auxKey, modelId, contents: [{ role: "user", parts: [{ text: "title" }] }] },
        sink,
      )).done
      const auxConn = await runtime.ensureAuxiliaryConnection()
      auxConn.process.kill()
      await auxConn.process.exited()

      loadSpy.mockClear()
      sharedConfigOptionCalls.length = 0
      const primary2 = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "p1" }] },
            { role: "user", parts: [{ text: "p2" }] },
          ],
          thoughtLevel: "medium",
        },
        sink,
      )).done
      expect(primary2.sessionId).toBe(primary1.sessionId)
      expect(loadSpy).not.toHaveBeenCalled()
      expect(sharedConfigOptionCalls).toHaveLength(0)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
    }
  })

  it("removes the namespaced keyID (not bare openCodeSessionID) when session/load fails", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const removeSpy = vi.fn().mockImplementation(async (keyID: string) => { stored.delete(keyID) })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
      remove: removeSpy,
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockRejectedValueOnce(new Error("-32002: Session not found"))
    const { fake } = spawnSpy("pong", { sessionCount: 2 })
    const runtime = buildRuntime(fake, { store, spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }) })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done
      expect(removeSpy).toHaveBeenCalledWith("primary:ses_1")
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
    }
  })

  it("evicts a session from loaded state when session/prompt fails with -32002 so the next turn reloads it", async () => {
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done

      // Simulate agy returning -32002 for an evicted session mid-lifetime.
      promptSpy.mockRejectedValueOnce(new Error(`-32002: Session not found: ${first.sessionId}`))
      await expect(
        (await runtime.startTurn(
          {
            key,
            modelId,
            contents: [
              { role: "user", parts: [{ text: "u1" }] },
              { role: "user", parts: [{ text: "u2" }] },
            ],
          },
          sink,
        )).done,
      ).rejects.toThrow("-32002")

      loadSpy.mockClear()
      const recovered = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done
      expect(recovered.sessionId).toBe(first.sessionId)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy.mock.calls[0]?.[0]).toBe(first.sessionId)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })
})

describe("Dynamic per-turn MCP reload (R8)", () => {
  const serverA: AcpMcpServer = { name: "alpha", command: "node", args: ["alpha.js"], env: [] }
  const serverB: AcpMcpServer = { name: "beta", command: "node", args: ["beta.js"], env: [] }

  it("evaluates mcp.list() live per primary turn and avoids reload when signature is unchanged", async () => {
    const listSpy = vi.fn().mockResolvedValue([serverA])
    const mcp: McpCatalog = { list: listSpy, signature: mcpSignature }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { mcp })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done

      expect(listSpy).toHaveBeenCalledTimes(2)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).not.toHaveBeenCalled()
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      newSessionSpy.mockRestore()
    }
  })

  it("reloads an active delta session via session/load on signature drift and persists the updated list", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const saveSpy = vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
      stored.set(record.keyID, record)
    })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: saveSpy,
      remove: vi.fn().mockResolvedValue(undefined),
    }
    let currentServers: AcpMcpServer[] = [serverA]
    const mcp: McpCatalog = {
      list: vi.fn().mockImplementation(async () => currentServers),
      signature: mcpSignature,
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { mcp, store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      expect(stored.get("primary:ses_1")?.mcpServers).toEqual(["alpha"])

      currentServers = [serverA, serverB]
      const second = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done

      expect(second.sessionId).toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith(
        first.sessionId,
        expect.any(String),
        expect.any(Function),
        [serverA, serverB],
      )
      expect(stored.get("primary:ses_1")?.mcpServers).toEqual(["alpha", "beta"])
      expect(stored.get("primary:ses_1")?.mcpSignature).toBe(mcpSignature([serverA, serverB]))
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      newSessionSpy.mockRestore()
    }
  })

  it("falls back to replayFresh when drift session/load fails with a non-notice error", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const removeSpy = vi.fn().mockImplementation(async (keyID: string) => {
      stored.delete(keyID)
    })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: removeSpy,
    }
    let currentServers: AcpMcpServer[] = [serverA]
    const mcp: McpCatalog = {
      list: vi.fn().mockImplementation(async () => currentServers),
      signature: mcpSignature,
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockRejectedValueOnce(new Error("-32002: Session not found"))
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { mcp, store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      currentServers = [serverA, serverB]
      const second = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done

      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(removeSpy).toHaveBeenCalledWith("primary:ses_1")
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      expect(newSessionSpy.mock.calls[1]?.[2]).toEqual([serverA, serverB])
      expect(second.sessionId).not.toBe(first.sessionId)
      expect(stored.get("primary:ses_1")?.mcpServers).toEqual(["alpha", "beta"])
      expect(stored.get("primary:ses_1")?.mcpSignature).toBe(mcpSignature([serverA, serverB]))
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      newSessionSpy.mockRestore()
    }
  })

  it("passes live MCP servers on cold session/load instead of stripping against stale record.mcpServers", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    let currentServers: AcpMcpServer[] = [serverA]
    const mcp: McpCatalog = {
      list: vi.fn().mockImplementation(async () => currentServers),
      signature: mcpSignature,
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      mcp,
      store,
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2 }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      expect(stored.get("primary:ses_1")?.mcpServers).toEqual(["alpha"])

      // Simulate a restart / child respawn and a newly added server before cold load.
      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()
      currentServers = [serverA, serverB]

      const second = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done

      expect(second.sessionId).toBe(first.sessionId)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith(
        first.sessionId,
        expect.any(String),
        expect.any(Function),
        [serverA, serverB],
      )
      expect(stored.get("primary:ses_1")?.mcpServers).toEqual(["alpha", "beta"])
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
    }
  })

  it("requestMcpRefresh forces session/load on the next primary turn even when the MCP signature is unchanged", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const mcp: McpCatalog = {
      list: vi.fn().mockResolvedValue([serverA]),
      signature: mcpSignature,
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { mcp, store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
        sink,
      )).done
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).not.toHaveBeenCalled()

      runtime.requestMcpRefresh()

      const second = await (await runtime.startTurn(
        {
          key,
          modelId,
          contents: [
            { role: "user", parts: [{ text: "u1" }] },
            { role: "user", parts: [{ text: "u2" }] },
          ],
        },
        sink,
      )).done

      expect(second.sessionId).toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith(
        first.sessionId,
        expect.any(String),
        expect.any(Function),
        [serverA],
      )
      expect(stored.get("primary:ses_1")?.mcpSignature).toBe(mcpSignature([serverA]))
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      newSessionSpy.mockRestore()
    }
  })

  it("stays warm on subsequent turns after recording the refresh generation", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const mcp: McpCatalog = {
      list: vi.fn().mockResolvedValue([serverA]),
      signature: mcpSignature,
    }
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong", { sessionCount: 8 })
    const runtime = buildRuntime(fake, { mcp, store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
      const u3: GeminiContent = { role: "user", parts: [{ text: "u3" }] }
      const first = await (await runtime.startTurn(
        { key, modelId, contents: [u1] },
        sink,
      )).done

      runtime.requestMcpRefresh()
      const second = await (await runtime.startTurn(
        { key, modelId, contents: [u1, u2] },
        sink,
      )).done
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(second.sessionId).toBe(first.sessionId)

      const third = await (await runtime.startTurn(
        { key, modelId, contents: [u1, u2, u3] },
        sink,
      )).done
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(third.sessionId).toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      newSessionSpy.mockRestore()
    }
  })

  it("passes empty MCP servers on auxiliary turns without calling mcp.list() or injecting opencode-tools", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-mcp-"))
    const primaryFake = createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true })
    const auxFake = createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true })
    let spawnIndex = 0
    const spawnProcess: SpawnAcpProcess = () => {
      const fake = spawnIndex === 0 ? primaryFake : auxFake
      spawnIndex++
      return fake
    }
    const listSpy = vi.fn().mockResolvedValue([serverA])
    const mcp: McpCatalog = { list: listSpy, signature: mcpSignature }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const runtime = buildRuntime(primaryFake, {
      spawnProcess,
      mcp,
      auxGeminiDir,
      auxiliaryTools: { prepare: async (): Promise<void> => undefined },
      toolExposure: {
        enabled: true,
        allowlist: ["subagent", "local-capability"],
        bridgeUrl: "http://127.0.0.1:43210",
        bridgeToken: "secret-aux-check-token",
      },
    })
    const profile: ProfileInfo = {
      id: "alpha",
      home: "/state/profiles/alpha/home",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    }
    const auxKey: AcpSessionKey = { kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" }
    try {
      await (await runtime.startTurn(
        { key: auxKey, modelId, contents, profile },
        { onUpdate: () => undefined },
      )).done
      expect(listSpy).not.toHaveBeenCalled()
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(newSessionSpy.mock.calls[0]?.[2]).toEqual([])
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      rmSync(auxGeminiDir, { recursive: true, force: true })
    }
  })
})

describe("AcpRuntime Option A (abort & replay timeout) and Option B (fork checkpoints)", () => {
  const key: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_opt_ab" }
  const modelId = "gemini-4-neon-high"
  const sink = { onUpdate: (_update: AcpUpdate): void => {} }

  function memoryStore(): { store: SessionStore; data: Map<string, AcpSessionRecord> } {
    const data = new Map<string, AcpSessionRecord>()
    return {
      data,
      store: {
        load: vi.fn().mockImplementation(async (id: string) => data.get(id)),
        save: vi.fn().mockImplementation(async (rec: AcpSessionRecord) => {
          data.set(rec.keyID, rec)
        }),
        remove: vi.fn().mockImplementation(async (id: string) => {
          data.delete(id)
        }),
      },
    }
  }

  it("snapshots primary delta turns via reverse-fork to keep active cache warm, restores checkpoints on revert, and queues abandoned ids", async () => {
    const { store, data } = memoryStore()
    const uuid0 = "10000000-0000-4000-8000-000000000000"
    const uuid1 = "10000000-0000-4000-8000-000000000001"
    const uuid2 = "10000000-0000-4000-8000-000000000002"
    let forkIdx = 0
    const forkIds = [uuid1, uuid2]
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuid0,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockImplementation(async () => ({
      sessionId: forkIds[forkIdx++] ?? "10000000-0000-4000-8000-000000000099",
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 5, revertMaxForksPerProcess: 24 } })
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
      const u2Alt: GeminiContent = { role: "user", parts: [{ text: "u2-alt" }] }

      // Turn 1: fresh session (no fork yet).
      const t1 = await (await runtime.startTurn({ key, modelId, contents: [u1] }, sink)).done
      expect(t1.sessionId).toBe(uuid0)
      expect(forkSpy).toHaveBeenCalledTimes(0)
      expect(setModelSpy).toHaveBeenCalledTimes(1)

      // Turn 2: primary delta -> snapshots uuid0 -> uuid1, keeps active turn on uuid0 (cache warm), skips setModel on snapshot.
      const t2 = await (await runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink)).done
      expect(t2.sessionId).toBe(uuid0)
      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(forkSpy.mock.calls[0]?.[0]).toBe(uuid0)
      expect(setModelSpy).toHaveBeenCalledTimes(1)
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.map((c) => c.agySessionID)).toEqual([uuid1])

      // Turn 3: revert to [u1] with new follow-up u2Alt -> restores snapshot uuid1, forks uuid1 -> uuid2, queues uuid0.
      const t3 = await (await runtime.startTurn({ key, modelId, contents: [u1, u2Alt] }, sink)).done
      expect(t3.sessionId).toBe(uuid2)
      expect(forkSpy).toHaveBeenCalledTimes(2)
      expect(forkSpy.mock.calls[1]?.[0]).toBe(uuid1)
      expect(newSpy).toHaveBeenCalledTimes(1)
      expect(data.get("primary:ses_opt_ab")?.pendingPruneSessionIDs).toEqual([uuid0])
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.map((c) => c.agySessionID)).toEqual([uuid1])
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      setModelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("includes prior model replies in checkpoint fingerprints so real multi-turn reverts match", async () => {
    const { store, data } = memoryStore()
    const uuid0 = "11000000-0000-4000-8000-000000000000"
    const uuid1 = "11000000-0000-4000-8000-000000000001"
    const uuid2 = "11000000-0000-4000-8000-000000000002"
    const uuid3 = "11000000-0000-4000-8000-000000000003"
    const uuid4 = "11000000-0000-4000-8000-000000000004"
    let forkIdx = 0
    const forkIds = [uuid1, uuid2, uuid3, uuid4]
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuid0,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockImplementation(async () => ({
      sessionId: forkIds[forkIdx++] ?? "11000000-0000-4000-8000-000000000099",
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 5, revertMaxForksPerProcess: 24 } })
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
      const a2: GeminiContent = { role: "model", parts: [{ text: "a2" }] }
      const u3: GeminiContent = { role: "user", parts: [{ text: "u3" }] }
      const u3Alt: GeminiContent = { role: "user", parts: [{ text: "u3-alt" }] }
      const u2Alt: GeminiContent = { role: "user", parts: [{ text: "u2-alt" }] }

      // Turn 1: [u1] -> uuid0 (agy replies a1 inside uuid0).
      const t1 = await (await runtime.startTurn({ key, modelId, contents: [u1] }, sink)).done
      expect(t1.sessionId).toBe(uuid0)

      // Turn 2: [u1, a1, u2] -> snapshots uuid0 -> uuid1, stays on uuid0, checkpoint[0] covers [u1, a1].
      const t2 = await (await runtime.startTurn({ key, modelId, contents: [u1, a1, u2] }, sink)).done
      expect(t2.sessionId).toBe(uuid0)
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.[0]?.agySessionID).toBe(uuid1)
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.[0]?.fingerprints).toHaveLength(2)

      // Turn 3: [u1, a1, u2, a2, u3] -> snapshots uuid0 -> uuid2, stays on uuid0, checkpoint[1] covers [u1, a1, u2, a2].
      const t3 = await (await runtime.startTurn({ key, modelId, contents: [u1, a1, u2, a2, u3] }, sink)).done
      expect(t3.sessionId).toBe(uuid0)
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.[1]?.agySessionID).toBe(uuid2)
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.[1]?.fingerprints).toHaveLength(4)

      // Turn 4: revert u3 -> [u1, a1, u2, a2, u3Alt] hits checkpoint[1] (uuid2 -> uuid3), zero extra newSession.
      const t4 = await (await runtime.startTurn({ key, modelId, contents: [u1, a1, u2, a2, u3Alt] }, sink)).done
      expect(t4.sessionId).toBe(uuid3)
      expect(forkSpy.mock.calls[2]?.[0]).toBe(uuid2)
      expect(newSpy).toHaveBeenCalledTimes(1)

      // Turn 5: revert u2 -> [u1, a1, u2Alt] hits checkpoint[0] (uuid1 -> uuid4), zero extra newSession.
      const t5 = await (await runtime.startTurn({ key, modelId, contents: [u1, a1, u2Alt] }, sink)).done
      expect(t5.sessionId).toBe(uuid4)
      expect(forkSpy.mock.calls[3]?.[0]).toBe(uuid1)
      expect(newSpy).toHaveBeenCalledTimes(1)
      expect(data.get("primary:ses_opt_ab")?.pendingPruneSessionIDs).toEqual(
        expect.arrayContaining([uuid0, uuid3, uuid2]),
      )
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("stops checkpoint fingerprint extension before any unseen user message in a delta turn", async () => {
    const { store, data } = memoryStore()
    const uuid0 = "12000000-0000-4000-8000-000000000000"
    const uuid1 = "12000000-0000-4000-8000-000000000001"
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuid0,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuid1,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 5 } })
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
      const uExtra: GeminiContent = { role: "user", parts: [{ text: "u-extra" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }

      await (await runtime.startTurn({ key, modelId, contents: [u1] }, sink)).done
      await (await runtime.startTurn({ key, modelId, contents: [u1, a1, uExtra, u2] }, sink)).done
      // Must include [u1, a1] only — never unseen uExtra.
      expect(data.get("primary:ses_opt_ab")?.checkpoints?.[0]?.fingerprints).toHaveLength(2)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("registers agyToOpenCodeSession before runBoundedReplay sends the prefix prompt", async () => {
    const { store } = memoryStore()
    const uuid0 = "13000000-0000-4000-8000-000000000000"
    const uuid1 = "13000000-0000-4000-8000-000000000001"
    let call = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: call++ === 0 ? uuid0 : uuid1,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    let resolvedDuringReplay: { openCodeSessionID: string; isAux: boolean } | undefined
    const runtimeRef: { current?: AcpRuntime } = {}
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid) => {
      if (sid === uuid1 && resolvedDuringReplay === undefined) {
        resolvedDuringReplay = runtimeRef.current?.resolveSessionContext(sid)
      }
      return { stopReason: "end_turn" }
    })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 0 } })
    runtimeRef.current = runtime
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const u1Alt: GeminiContent = { role: "user", parts: [{ text: "u1-alt" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }

      await (await runtime.startTurn({ key, modelId, contents: [u1] }, sink)).done
      await (await runtime.startTurn({ key, modelId, contents: [u1Alt, u2] }, sink)).done
      expect(resolvedDuringReplay).toEqual({ openCodeSessionID: key.openCodeSessionID, isAux: false })
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("fails open when proactive forkSession rejects and continues on active session", async () => {
    const { store } = memoryStore()
    const uuid0 = "20000000-0000-4000-8000-000000000000"
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuid0,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockRejectedValue(new Error("fork boom"))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 5 } })
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
      await (await runtime.startTurn({ key, modelId, contents: [u1] }, sink)).done
      const t2 = await (await runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink)).done
      expect(t2.sessionId).toBe(uuid0)
      expect(forkSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("falls back to replayFresh when restoring a pruned checkpoint returns -32002", async () => {
    const { store, data } = memoryStore()
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    const u2Alt: GeminiContent = { role: "user", parts: [{ text: "u2-alt" }] }
    const prunedId = "30000000-0000-4000-8000-000000000000"
    const tipId = "30000000-0000-4000-8000-000000000001"
    const freshId = "30000000-0000-4000-8000-000000000002"
    data.set("primary:ses_opt_ab", {
      v: 1,
      keyID: "primary:ses_opt_ab",
      openCodeSessionID: "ses_opt_ab",
      agySessionID: tipId,
      modelID: modelId,
      fingerprints: [contentFingerprint(u1), contentFingerprint(u2)],
      fingerprintVersion: 2,
      checkpoints: [
        { agySessionID: prunedId, fingerprints: [contentFingerprint(u1)], fingerprintVersion: 2 },
      ],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockRejectedValueOnce(
      new Error("agy error -32002: Session not found"),
    )
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: freshId,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 5 } })
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents: [u1, u2Alt] }, sink)).done
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(newSpy).toHaveBeenCalledTimes(1)
      expect(outcome.sessionId).toBe(freshId)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      newSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("cancels active prompt on AbortSignal and skips queued turns aborted before dispatch", async () => {
    const cancelSpy = vi.spyOn(AcpConnection.prototype, "cancelSession")
    let resolveFirst!: (val: { stopReason: "end_turn" }) => void
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake)
    try {
      const c1 = new AbortController()
      const h1 = await runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "first" }] }], signal: c1.signal },
        sink,
      )
      const c2 = new AbortController()
      const p2 = runtime.startTurn(
        { key, modelId, contents: [{ role: "user", parts: [{ text: "second" }] }], signal: c2.signal },
        sink,
      )
      c1.abort()
      c2.abort()
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      // Calling handle.cancel() again stays idempotent.
      h1.cancel?.()
      expect(cancelSpy).toHaveBeenCalledTimes(1)
      resolveFirst({ stopReason: "end_turn" })
      await h1.done
      await expect(p2).rejects.toThrow("ACP request aborted")
      expect(promptSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      cancelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("recycles idle primary child at revertMaxForksPerProcess and prunes only expired UUIDs when opt-in is enabled", async () => {
    const geminiDir = mkdtempSync(join(tmpdir(), "agy-prune-optin-"))
    const convDir = join(geminiDir, "antigravity-cli", "conversations")
    mkdirSync(convDir, { recursive: true })
    const expiredId = "40000000-0000-4000-8000-000000000001"
    const activeId = "40000000-0000-4000-8000-000000000002"
    const forkId = "40000000-0000-4000-8000-000000000003"
    const expiredDb = join(convDir, `${expiredId}.db`)
    const expiredWal = `${expiredDb}-wal`
    const activeDb = join(convDir, `${activeId}.db`)
    writeFileSync(expiredDb, "expired")
    writeFileSync(expiredWal, "wal")
    writeFileSync(activeDb, "active")

    const { store, data } = memoryStore()
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    data.set("primary:ses_opt_ab", {
      v: 1,
      keyID: "primary:ses_opt_ab",
      openCodeSessionID: "ses_opt_ab",
      agySessionID: activeId,
      modelID: modelId,
      fingerprints: [contentFingerprint(u1)],
      fingerprintVersion: 2,
      pendingPruneSessionIDs: [expiredId, "../escape-attempt"],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })

    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: activeId,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: forkId,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      store,
      config: {
        mcpScope: "custom",
        geminiDir,
        revertCheckpoints: 5,
        revertMaxForksPerProcess: 1,
        revertPruneOnRecycle: true,
      },
    })
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink)).done
      // Wait one microtask tick for recyclePrimaryConnection() to finish closing and pruning.
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(existsSync(expiredDb)).toBe(false)
      expect(existsSync(expiredWal)).toBe(false)
      expect(existsSync(activeDb)).toBe(true)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
      rmSync(geminiDir, { recursive: true, force: true })
    }
  })

  it("leaves expired checkpoint db files untouched when revertPruneOnRecycle is false", async () => {
    const geminiDir = mkdtempSync(join(tmpdir(), "agy-prune-off-"))
    const convDir = join(geminiDir, "antigravity-cli", "conversations")
    mkdirSync(convDir, { recursive: true })
    const expiredId = "50000000-0000-4000-8000-000000000001"
    const activeId = "50000000-0000-4000-8000-000000000002"
    const forkId = "50000000-0000-4000-8000-000000000003"
    const expiredDb = join(convDir, `${expiredId}.db`)
    writeFileSync(expiredDb, "expired")

    const { store, data } = memoryStore()
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    data.set("primary:ses_opt_ab", {
      v: 1,
      keyID: "primary:ses_opt_ab",
      openCodeSessionID: "ses_opt_ab",
      agySessionID: activeId,
      modelID: modelId,
      fingerprints: [contentFingerprint(u1)],
      fingerprintVersion: 2,
      pendingPruneSessionIDs: [expiredId],
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })

    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: activeId,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: forkId,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, {
      store,
      config: {
        mcpScope: "custom",
        geminiDir,
        revertCheckpoints: 5,
        revertMaxForksPerProcess: 1,
        revertPruneOnRecycle: false,
      },
    })
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink)).done
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(existsSync(expiredDb)).toBe(true)
    } finally {
      await runtime.dispose()
      loadSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
      rmSync(geminiDir, { recursive: true, force: true })
    }
  })

  it("restores checkpoints across createOpencodeSessionStore round-trips instead of dropping them on load", async () => {
    const kv = new Map<string, unknown>()
    const store = createOpencodeSessionStore({
      get: async (k) => kv.get(k),
      set: async (k, v) => {
        kv.set(k, JSON.parse(JSON.stringify(v)))
      },
      remove: async (k) => {
        kv.delete(k)
      },
    })
    const uuid0 = "70000000-0000-4000-8000-000000000000"
    const uuid1 = "70000000-0000-4000-8000-000000000001"
    const uuid2 = "70000000-0000-4000-8000-000000000002"
    let forkIdx = 0
    const forkIds = [uuid1, uuid2]
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuid0,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockImplementation(async () => ({
      sessionId: forkIds[forkIdx++] ?? "70000000-0000-4000-8000-000000000099",
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 5 } })
    try {
      const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
      const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
      const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
      const u2Alt: GeminiContent = { role: "user", parts: [{ text: "u2-alt" }] }

      await (await runtime.startTurn({ key, modelId, contents: [u1] }, sink)).done
      const t2 = await (await runtime.startTurn({ key, modelId, contents: [u1, a1, u2] }, sink)).done
      expect(t2.sessionId).toBe(uuid0)
      const persistedAfterT2 = await store.load("primary:ses_opt_ab")
      expect(persistedAfterT2?.checkpoints?.map((c) => c.agySessionID)).toEqual([uuid1])

      // Turn 3 reverts after store.load() decodes the persisted JSON record.
      const t3 = await (await runtime.startTurn({ key, modelId, contents: [u1, a1, u2Alt] }, sink)).done
      expect(t3.sessionId).toBe(uuid2)
      expect(newSpy).toHaveBeenCalledTimes(1)
      expect(forkSpy).toHaveBeenCalledTimes(2)
      expect(forkSpy.mock.calls[1]?.[0]).toBe(uuid1)
      const persistedAfterT3 = await store.load("primary:ses_opt_ab")
      expect(persistedAfterT3?.pendingPruneSessionIDs).toEqual([uuid0])
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("aborts and cancels a stalled replayFresh prefix prompt when signal aborts", async () => {
    const { store, data } = memoryStore()
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    const u2Alt: GeminiContent = { role: "user", parts: [{ text: "u2-alt" }] }
    data.set("primary:ses_opt_ab", {
      v: 1,
      keyID: "primary:ses_opt_ab",
      openCodeSessionID: "ses_opt_ab",
      agySessionID: "60000000-0000-4000-8000-000000000001",
      modelID: modelId,
      fingerprints: [contentFingerprint(u1), contentFingerprint(u2)],
      fingerprintVersion: 2,
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: "60000000-0000-4000-8000-000000000002",
      models: { currentModelId: modelId, availableModels: [] },
    })
    const cancelSpy = vi.spyOn(AcpConnection.prototype, "cancelSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(
      () => new Promise(() => {}),
    )
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 0 } })
    try {
      const controller = new AbortController()
      const turnPromise = runtime.startTurn(
        { key, modelId, contents: [u1, u2Alt], signal: controller.signal },
        sink,
      )
      await new Promise((resolve) => setTimeout(resolve, 15))
      controller.abort()
      await expect(turnPromise).rejects.toThrow("ACP replay aborted")
      expect(cancelSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      cancelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("times out and cancels a stalled replayFresh prefix prompt at REPLAY_TIMEOUT_MS", async () => {
    vi.useFakeTimers()
    const { store, data } = memoryStore()
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    const u2Alt: GeminiContent = { role: "user", parts: [{ text: "u2-alt" }] }
    data.set("primary:ses_opt_ab", {
      v: 1,
      keyID: "primary:ses_opt_ab",
      openCodeSessionID: "ses_opt_ab",
      agySessionID: "61000000-0000-4000-8000-000000000001",
      modelID: modelId,
      fingerprints: [contentFingerprint(u1), contentFingerprint(u2)],
      fingerprintVersion: 2,
      mcpServers: [],
      mcpSignature: "",
      updatedAt: new Date().toISOString(),
    })
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: "61000000-0000-4000-8000-000000000002",
      models: { currentModelId: modelId, availableModels: [] },
    })
    const cancelSpy = vi.spyOn(AcpConnection.prototype, "cancelSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(
      () => new Promise(() => {}),
    )
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store, config: { revertCheckpoints: 0 } })
    try {
      const turnPromise = runtime.startTurn(
        { key, modelId, contents: [u1, u2Alt] },
        sink,
      )
      const assertion = expect(turnPromise).rejects.toThrow("ACP replay timed out after 60000ms")
      await vi.advanceTimersByTimeAsync(60_000)
      await assertion
      expect(cancelSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      cancelSpy.mockRestore()
      promptSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it("delivers all contents untrimmed and emits a debug diagnostic on unmapped primary turn (delta and freshCompaction)", async () => {
    const largeChunk = "MARKER_START-" + "x".repeat(40_000) + "-MARKER_END"
    const deltaContents: GeminiContent[] = [
      { role: "user", parts: [{ text: largeChunk }] },
      { role: "model", parts: [{ text: "acknowledged" }] },
      { role: "user", parts: [{ text: "repeat the marker" }] },
    ]
    const checkpointContents: GeminiContent[] = [
      { role: "user", parts: [{ text: "<conversation-checkpoint>\n" + largeChunk }] },
      { role: "user", parts: [{ text: "continue" }] },
    ]
    for (const [label, turnContents, expectedPlanKind, expectedHasCheckpoint] of [
      ["delta", deltaContents, "delta", false],
      ["freshCompaction", checkpointContents, "freshCompaction", true],
    ] as const) {
      const diagnostics: Array<{ level: "warn" | "debug"; message: string; fields?: Record<string, unknown> }> = []
      const sentBlocks: unknown[] = []
      const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (_sid, blocks) => {
        sentBlocks.push(...blocks)
        return { stopReason: "end_turn" }
      })
      const { fake } = spawnSpy("pong")
      const runtime = buildRuntime(fake, {
        onDiagnostic: (level, message, fields) => {
          diagnostics.push({ level, message, ...(fields !== undefined ? { fields } : {}) })
        },
      })
      try {
        const outcome = await (
          await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: `ses_unmapped_${label}` }, modelId, contents: turnContents }, { onUpdate: () => {} })
        ).done
        expect(typeof outcome.sessionId).toBe("string")
        const combinedText = sentBlocks
          .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: string }).type === "text")
          .map((b) => b.text)
          .join("\n")
        expect(combinedText).toContain("MARKER_START-")
        expect(combinedText).toContain("-MARKER_END")
        expect(combinedText.length).toBeGreaterThan(40_000)

        const diag = diagnostics.find((d) => d.message === "ACP: establishing primary session on unmapped profile")
        expect(diag).toBeDefined()
        expect(diag?.level).toBe("debug")
        expect(diag?.fields?.planKind).toBe(expectedPlanKind)
        expect(diag?.fields?.contentsCount).toBe(turnContents.length)
        expect(diag?.fields?.hasCheckpoint).toBe(expectedHasCheckpoint)
        expect(typeof diag?.fields?.promptEstimateTokens).toBe("number")
        expect((diag?.fields?.promptEstimateTokens as number) > 10_000).toBe(true)
        // Must remain content-free.
        expect(JSON.stringify(diag?.fields)).not.toContain("MARKER_START")
      } finally {
        await runtime.dispose()
        promptSpy.mockRestore()
      }
    }
  })
})

describe("AcpRuntime warm in-place compaction", () => {
  const openCodeSessionID = "ses_inplace_1"
  const primaryKey: AcpSessionKey = { kind: "primary", openCodeSessionID }
  const compactionKey: AcpSessionKey = { kind: "aux", openCodeSessionID, requestKind: "compaction" }
  const primaryKeyID = sessionKeyId(primaryKey)
  const sink = { onUpdate: (_update: AcpUpdate): void => {} }

  function mapStore(): { store: SessionStore; data: Map<string, AcpSessionRecord> } {
    const data = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (id: string) => data.get(id)),
      save: vi.fn().mockImplementation(async (rec: AcpSessionRecord) => { data.set(rec.keyID, rec) }),
      remove: vi.fn().mockImplementation(async (id: string) => { data.delete(id) }),
    }
    return { store, data }
  }

  function makeHarness(overrides: Parameters<typeof buildRuntime>[1] = {}) {
    const { spawned, fakes, spawnProcess } = spawnRecorder()
    const { store, data } = mapStore()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      store,
      ...overrides,
      config: {
        revertCheckpoints: 0,
        compactionStrategy: "in-place",
        ...overrides.config,
      },
    })
    return { runtime, spawned, fakes, store: overrides.store ?? store, data }
  }

  const u1: GeminiContent = { role: "user", parts: [{ text: "hello project" }] }
  const a1: GeminiContent = { role: "model", parts: [{ text: "working on it" }] }
  const u2: GeminiContent = { role: "user", parts: [{ text: "next step" }] }
  const compactPrompt: GeminiContent = { role: "user", parts: [{ text: "Summarize the conversation above." }] }
  const nudgePrompt: GeminiContent = { role: "user", parts: [{ text: "Output only the checkpoint sections." }] }
  const checkpointMsg: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\nSummary\n</conversation-checkpoint>" }] }

  it("executes eligible warm compaction in-place with NO_TOOLS_NOTE, unchanged fingerprints, active deid, and real usage", async () => {
    const uuidPrimary = "80000000-0000-4000-8000-000000000001"
    const uuidSnap = "80000000-0000-4000-8000-000000000002"
    const deidCalls: string[][] = []
    const deid = vi.fn((systemPrompt: string | undefined, items: GeminiContent[]) => {
      deidCalls.push(items.map((c) => c.parts.map((p) => p.text ?? "").join("")))
      return {
        systemPrompt,
        contents: items.map((c) => ({
          ...c,
          parts: c.parts.map((p) => (p.text !== undefined ? { ...p, text: p.text.replaceAll("project", "MASKED") } : p)),
        })),
      }
    })
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks, onUpdate) => {
      if (sid === uuidPrimary && blocks.some((b) => b.type === "text" && b.text === IN_PLACE_NO_TOOLS_NOTE)) {
        onUpdate({
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<conversation-checkpoint>ok</conversation-checkpoint>" } },
        })
        return {
          stopReason: "end_turn",
          usage: {
            inputTokens: 2100,
            outputTokens: 320,
            cachedReadTokens: 48000,
            cachedWriteTokens: 0,
            thoughtTokens: 40,
            totalTokens: 50460,
          },
        }
      }
      return { stopReason: "end_turn" }
    })

    const { runtime, spawned, data } = makeHarness({ deid })
    const updates: AcpUpdate[] = []
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const savedBefore = structuredClone(data.get(primaryKeyID))
      expect(savedBefore?.fingerprints).toHaveLength(1)

      const compactOutcome = await (await runtime.startTurn(
        { key: compactionKey, modelId, contents: [u1, a1, compactPrompt] },
        { onUpdate: (u) => { updates.push(u) } },
      )).done

      // Ran on the warm primary connection only — auxiliary child never spawned.
      expect(spawned).toHaveLength(1)
      expect(compactOutcome.sessionId).toBe(uuidPrimary)
      expect(compactOutcome.result?.usage?.cachedReadTokens).toBe(48000)
      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(forkSpy.mock.calls[0]?.[0]).toBe(uuidPrimary)

      const compactCall = promptSpy.mock.calls[1]
      expect(compactCall?.[0]).toBe(uuidPrimary)
      expect(compactCall?.[1]).toEqual([
        { type: "text", text: "Summarize the conversation above." },
        { type: "text", text: IN_PLACE_NO_TOOLS_NOTE },
      ])
      expect(deid).toHaveBeenCalledTimes(2)
      expect(deidCalls[1]?.[0]).toBe("hello project")
      expect(data.get(primaryKeyID)).toEqual(savedBefore)
      expect(updates).toHaveLength(1)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("denies permission requests (including auto-allowed opencode-tools) and fails elicitation without session/cancel during in-place compaction", async () => {
    const uuidPrimary = "81000000-0000-4000-8000-000000000001"
    const uuidSnap = "81000000-0000-4000-8000-000000000002"
    const permissionSpy = vi.fn().mockResolvedValue("allow" as const)
    const formSpy = vi.fn().mockResolvedValue({ action: "accept", content: { ok: true } } as const)
    const diagnostics: Array<{ level: string; message: string }> = []
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const cancelSpy = vi.spyOn(AcpConnection.prototype, "cancelSession")
    const respondCancelledSpy = vi.spyOn(AcpConnection.prototype, "respondPermissionCancelled")
    const respondSelectedSpy = vi.spyOn(AcpConnection.prototype, "respondPermissionSelected")
    const failServerRequestSpy = vi.spyOn(AcpConnection.prototype, "failServerRequest")

    const { runtime } = makeHarness({
      permission: { request: permissionSpy },
      forms: { request: formSpy, cancelAll: async () => undefined },
      onDiagnostic: (level, message) => { diagnostics.push({ level, message }) },
      toolExposure: {
        enabled: true,
        allowlist: ["session-files_session_files_status"],
        bridgeUrl: "http://127.0.0.1:43210",
        bridgeToken: "bridge-token-123",
        isToolPermitted: () => true,
      },
    })

    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks) => {
      if (sid === uuidPrimary && blocks.some((b) => b.type === "text" && b.text === IN_PLACE_NO_TOOLS_NOTE)) {
        const handler = (runtime as unknown as {
          handleServerRequest: (req: { id: string; method: string; params: Record<string, unknown> }) => Promise<void>
        }).handleServerRequest.bind(runtime)
        await handler({
          id: "perm-bridge-1",
          method: "session/request_permission",
          params: {
            sessionId: uuidPrimary,
            toolCall: {
              name: "call_mcp_tool",
              args: { ServerName: "opencode-tools", ToolName: "session-files_session_files_status" },
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        })
        await handler({
          id: "elicit-1",
          method: "elicitation/create",
          params: {
            sessionId: uuidPrimary,
            message: "Pick an option",
            requestedSchema: {},
          },
        })
      }
      return { stopReason: "end_turn" }
    })

    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      await (await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)).done

      expect(permissionSpy).not.toHaveBeenCalled()
      expect(respondSelectedSpy).not.toHaveBeenCalled()
      expect(respondCancelledSpy).toHaveBeenCalledWith("perm-bridge-1")
      expect(formSpy).not.toHaveBeenCalled()
      expect(failServerRequestSpy).toHaveBeenCalledWith("elicit-1", "elicitation is not available during compaction")
      expect(cancelSpy).not.toHaveBeenCalled()
      expect(diagnostics.some((d) => d.level === "debug" && d.message.toLowerCase().includes("compaction"))).toBe(true)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      cancelSpy.mockRestore()
      respondCancelledSpy.mockRestore()
      respondSelectedSpy.mockRestore()
      failServerRequestSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("aborts on tool_call tripwire, cancels session, rolls back primary to preSnapshotID, and falls back to aux", async () => {
    const uuidPrimary = "82000000-0000-4000-8000-000000000001"
    const uuidSnap = "82000000-0000-4000-8000-000000000002"
    const uuidAux = "82000000-0000-4000-8000-000000000003"
    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidAux,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const cancelSpy = vi.spyOn(AcpConnection.prototype, "cancelSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, _blocks, onUpdate) => {
      if (sid === uuidPrimary && newCount === 1 && _blocks.some((b) => b.type === "text" && b.text === IN_PLACE_NO_TOOLS_NOTE)) {
        onUpdate({ sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "run_command" } })
        return { stopReason: "end_turn" }
      }
      if (sid === uuidAux) {
        onUpdate({ sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "aux summary" } } })
      }
      return { stopReason: "end_turn" }
    })

    const { runtime, data } = makeHarness()
    const updates: AcpUpdate[] = []
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const outcome = await (await runtime.startTurn(
        { key: compactionKey, modelId, contents: [u1, a1, compactPrompt] },
        { onUpdate: (u) => { updates.push(u) } },
      )).done

      expect(cancelSpy).toHaveBeenCalledWith(uuidPrimary)
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(outcome.sessionId).toBe(uuidAux)
      expect(updates.some((u) => String(u.update["sessionUpdate"]) === "tool_call")).toBe(false)
      expect(data.get(primaryKeyID)?.agySessionID).toBe(uuidSnap)
      expect(data.get(primaryKeyID)?.pendingPruneSessionIDs).toContain(uuidPrimary)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      cancelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("reuses the same warm primary session on NUDGE retry without issuing a second forkSession", async () => {
    const uuidPrimary = "83000000-0000-4000-8000-000000000001"
    const uuidSnap = "83000000-0000-4000-8000-000000000002"
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { runtime, spawned } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const first = await (await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)).done
      const nudge = await (await runtime.startTurn({ key: compactionKey, modelId, contents: [nudgePrompt] }, sink)).done

      expect(first.sessionId).toBe(uuidPrimary)
      expect(nudge.sessionId).toBe(uuidPrimary)
      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(spawned).toHaveLength(1)
      expect(promptSpy.mock.calls[2]?.[1]).toEqual([
        { type: "text", text: "Output only the checkpoint sections." },
        { type: "text", text: IN_PLACE_NO_TOOLS_NOTE },
      ])
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("rolls back to the original preSnapshotID and falls back to aux when a NUDGE retry fails", async () => {
    const uuidPrimary = "83100000-0000-4000-8000-000000000001"
    const uuidSnap = "83100000-0000-4000-8000-000000000002"
    const uuidAux = "83100000-0000-4000-8000-000000000003"
    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidAux,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks) => {
      if (sid === uuidPrimary && blocks.some((b) => b.type === "text" && b.text === "Output only the checkpoint sections.")) {
        throw new Error("nudge backend error")
      }
      return { stopReason: "end_turn" }
    })
    const { runtime, data } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      await (await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)).done
      const nudgeOutcome = await (await runtime.startTurn({ key: compactionKey, modelId, contents: [nudgePrompt] }, sink)).done

      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(nudgeOutcome.sessionId).toBe(uuidAux)
      expect(data.get(primaryKeyID)?.agySessionID).toBe(uuidSnap)
      expect(data.get(primaryKeyID)?.pendingPruneSessionIDs).toContain(uuidPrimary)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("rolls back and falls back to aux on soft failure, and invalidates primary when rollback load fails", async () => {
    const uuidPrimary = "84000000-0000-4000-8000-000000000001"
    const uuidSnap = "84000000-0000-4000-8000-000000000002"
    const uuidAux = "84000000-0000-4000-8000-000000000003"
    const uuidFreshPrimary = "84000000-0000-4000-8000-000000000004"
    let primaryNewCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => {
      primaryNewCount += 1
      if (primaryNewCount === 1) return { sessionId: uuidPrimary, models: { currentModelId: modelId, availableModels: [] } }
      if (primaryNewCount === 2) return { sessionId: uuidAux, models: { currentModelId: modelId, availableModels: [] } }
      return { sessionId: uuidFreshPrimary, models: { currentModelId: modelId, availableModels: [] } }
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockRejectedValue(new Error("snapshot corrupt"))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks, onUpdate) => {
      if (sid === uuidPrimary && blocks.some((b) => b.type === "text" && b.text === IN_PLACE_NO_TOOLS_NOTE)) {
        onUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "maxMessageTokens must be positive, got 0" },
          },
        })
      }
      return { stopReason: "end_turn" }
    })
    const { runtime, store, data } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const compactOutcome = await (await runtime.startTurn(
        { key: compactionKey, modelId, contents: [u1, a1, compactPrompt] },
        sink,
      )).done

      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(store.remove).toHaveBeenCalledWith(primaryKeyID)
      expect(data.has(primaryKeyID)).toBe(false)
      expect(compactOutcome.sessionId).toBe(uuidAux)

      const nextPrimary = await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1, a1, u2] }, sink)).done
      expect(nextPrimary.sessionId).toBe(uuidFreshPrimary)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("rolls back primary and does NOT retry on aux when caller aborts", async () => {
    const uuidPrimary = "85000000-0000-4000-8000-000000000001"
    const uuidSnap = "85000000-0000-4000-8000-000000000002"
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const controller = new AbortController()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks) => {
      if (sid === uuidPrimary && blocks.some((b) => b.type === "text" && b.text === IN_PLACE_NO_TOOLS_NOTE)) {
        controller.abort()
        const err = new Error("aborted")
        err.name = "AbortError"
        throw err
      }
      return { stopReason: "end_turn" }
    })
    const { runtime, spawned, data } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const handle = await runtime.startTurn(
        { key: compactionKey, modelId, contents: [u1, a1, compactPrompt], signal: controller.signal },
        sink,
      )
      await expect(handle.done).rejects.toThrow()
      expect(spawned).toHaveLength(1)
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(data.get(primaryKeyID)?.agySessionID).toBe(uuidSnap)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("rolls back primary and does NOT retry on aux on benching notice", async () => {
    const uuidPrimary = "86000000-0000-4000-8000-000000000001"
    const uuidSnap = "86000000-0000-4000-8000-000000000002"
    const notices: AcpNotice[] = []
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks, onUpdate) => {
      if (sid === uuidPrimary && blocks.some((b) => b.type === "text" && b.text === IN_PLACE_NO_TOOLS_NOTE)) {
        onUpdate({
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Please verify your account to continue." } },
        })
      }
      return { stopReason: "end_turn" }
    })
    const { runtime, spawned, data } = makeHarness({ onNotice: (n) => { notices.push(n) } })
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const handle = await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)
      await expect(handle.done).rejects.toThrow(/verify your account/i)
      expect(spawned).toHaveLength(1)
      expect(notices.some((n) => n.kind === "verification_required")).toBe(true)
      expect(runtime.getFlags().verificationRequired).toBe(true)
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(data.get(primaryKeyID)?.agySessionID).toBe(uuidSnap)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("routes ineligible compaction requests directly to aux", async () => {
    const scenarios: Array<{
      name: string
      seedPrimary: boolean
      compactionModel: string
      compactionContents: GeminiContent[]
      compactionStrategy?: "in-place" | "aux"
    }> = [
      { name: "cold/unloaded primary", seedPrimary: false, compactionModel: modelId, compactionContents: [u1, a1, compactPrompt] },
      { name: "single-message transcript", seedPrimary: true, compactionModel: modelId, compactionContents: [compactPrompt] },
      { name: "mismatched leading message", seedPrimary: true, compactionModel: modelId, compactionContents: [{ role: "user", parts: [{ text: "different" }] }, compactPrompt] },
      { name: "compactionStrategy aux", seedPrimary: true, compactionModel: modelId, compactionContents: [u1, a1, compactPrompt], compactionStrategy: "aux" },
    ]

    for (const scenario of scenarios) {
      const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
      const { runtime, spawned } = makeHarness({
        config: { compactionStrategy: scenario.compactionStrategy ?? "in-place" },
      })
      try {
        if (scenario.seedPrimary) {
          await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
        }
        await (await runtime.startTurn(
          { key: compactionKey, modelId: scenario.compactionModel, contents: scenario.compactionContents },
          sink,
        )).done
        expect(forkSpy, scenario.name).not.toHaveBeenCalled()
        expect(spawned, scenario.name).toHaveLength(scenario.seedPrimary ? 2 : 1)
      } finally {
        await runtime.dispose()
        forkSpy.mockRestore()
      }
    }
  })

  it("rolls back uncommitted pending compaction when next normal primary turn lacks a checkpoint, and prunes preSnapshotID on freshCompaction", async () => {
    const uuidPrimary = "87000000-0000-4000-8000-000000000001"
    const uuidSnap = "87000000-0000-4000-8000-000000000002"
    const uuidFresh = "87000000-0000-4000-8000-000000000003"
    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidFresh,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })

    const { runtime, data } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      await (await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)).done

      // Case 1: next primary turn has no <conversation-checkpoint> -> rolls back to uuidSnap.
      const nextNormal = await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1, a1, u2] }, sink)).done
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(nextNormal.sessionId).toBe(uuidSnap)
      expect(data.get(primaryKeyID)?.agySessionID).toBe(uuidSnap)
      expect(data.get(primaryKeyID)?.pendingPruneSessionIDs).toContain(uuidPrimary)

      // Case 2: fresh in-place compaction followed by freshCompaction -> queues preSnapshotID without rollback loadSession.
      const uuidSnap2 = "87000000-0000-4000-8000-000000000004"
      forkSpy.mockResolvedValueOnce({ sessionId: uuidSnap2, models: { currentModelId: modelId, availableModels: [] } })
      loadSpy.mockClear()
      await (await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, u2, compactPrompt] }, sink)).done
      const postCompact = await (await runtime.startTurn({ key: primaryKey, modelId, contents: [checkpointMsg, u2] }, sink)).done
      expect(loadSpy).not.toHaveBeenCalled()
      expect(postCompact.sessionId).toBe(uuidFresh)
      expect(data.get(primaryKeyID)?.pendingPruneSessionIDs).toEqual(expect.arrayContaining([uuidSnap2, uuidSnap]))
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("leaves primary untouched and falls back directly to aux when forkSession fails", async () => {
    const uuidPrimary = "88000000-0000-4000-8000-000000000001"
    const uuidAux = "88000000-0000-4000-8000-000000000002"
    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidAux,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockRejectedValue(new Error("fork unavailable"))
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const diagnostics: Array<{ level: string; message: string }> = []
    const { runtime, spawned, data } = makeHarness({
      onDiagnostic: (level, message) => { diagnostics.push({ level, message }) },
    })
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      const savedBefore = structuredClone(data.get(primaryKeyID))
      const compactOutcome = await (await runtime.startTurn(
        { key: compactionKey, modelId, contents: [u1, a1, compactPrompt] },
        sink,
      )).done

      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).not.toHaveBeenCalled()
      expect(spawned).toHaveLength(2)
      expect(compactOutcome.sessionId).toBe(uuidAux)
      expect(data.get(primaryKeyID)).toEqual(savedBefore)
      expect(diagnostics.some((d) => d.level === "warn" && d.message.toLowerCase().includes("fork"))).toBe(true)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("clears pending in-place compaction state on forgetSession and close", async () => {
    const uuidPrimary = "89000000-0000-4000-8000-000000000001"
    const uuidSnap = "89000000-0000-4000-8000-000000000002"
    const uuidAux = "89000000-0000-4000-8000-000000000003"
    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidAux,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { runtime } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      await (await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)).done
      runtime.forgetSession(openCodeSessionID, "primary")

      // After forgetSession, a single-message nudge must NOT reuse the cleared pending state.
      const afterForget = await (await runtime.startTurn({ key: compactionKey, modelId, contents: [nudgePrompt] }, sink)).done
      expect(afterForget.sessionId).not.toBe(uuidPrimary)
      expect(loadSpy).not.toHaveBeenCalled()

      await runtime.close()
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("persists requested non-default modelId (not pre-setModel currentModelId) so warm in-place compaction succeeds", async () => {
    const uuidPrimary = "8a000000-0000-4000-8000-000000000001"
    const uuidSnap = "8a000000-0000-4000-8000-000000000002"
    const nonDefaultModel = "gemini-helium-high"
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      // Simulate agy returning its default model before session/set_model is applied.
      models: { currentModelId: "gemini-4-neon-high", availableModels: [] },
    })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: "gemini-4-neon-high", availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { runtime, spawned, data } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId: nonDefaultModel, contents: [u1] }, sink)).done
      expect(setModelSpy).toHaveBeenCalledWith(uuidPrimary, nonDefaultModel, [])
      expect(data.get(primaryKeyID)?.modelID).toBe(nonDefaultModel)

      const compactOutcome = await (
        await runtime.startTurn({ key: compactionKey, modelId: nonDefaultModel, contents: [u1, a1, compactPrompt] }, sink)
      ).done
      expect(spawned).toHaveLength(1)
      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(compactOutcome.sessionId).toBe(uuidPrimary)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      setModelSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("re-applies setModel and updates mapped modelId on alreadyLoaded delta when user switches models", async () => {
    const uuidPrimary = "8b000000-0000-4000-8000-000000000001"
    const uuidSnap = "8b000000-0000-4000-8000-000000000002"
    const switchedModel = "gemini-helium-high"
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: uuidPrimary,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const { runtime, spawned, data } = makeHarness()
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      expect(data.get(primaryKeyID)?.modelID).toBe(modelId)

      await (await runtime.startTurn({ key: primaryKey, modelId: switchedModel, contents: [u1, a1, u2] }, sink)).done
      expect(setModelSpy).toHaveBeenCalledWith(uuidPrimary, switchedModel)
      expect(data.get(primaryKeyID)?.modelID).toBe(switchedModel)

      const compactOutcome = await (
        await runtime.startTurn({ key: compactionKey, modelId: switchedModel, contents: [u1, a1, u2, a1, compactPrompt] }, sink)
      ).done
      expect(spawned).toHaveLength(1)
      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(compactOutcome.sessionId).toBe(uuidPrimary)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      setModelSpy.mockRestore()
      forkSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("emits a content-free debug diagnostic explaining why in-place compaction fell back to aux", async () => {
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { runtime } = makeHarness({
      onDiagnostic: (level, message, fields) => {
        diagnostics.push({ level, message, ...(fields !== undefined ? { fields } : {}) })
      },
    })
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId, contents: [u1] }, sink)).done
      await (
        await runtime.startTurn({ key: compactionKey, modelId, contents: [compactPrompt] }, sink)
      ).done
      const fallback = diagnostics.find((d) => d.message === "ACP: in-place compaction ineligible; falling back to aux")
      expect(fallback).toBeDefined()
      expect(fallback?.level).toBe("debug")
      expect(fallback?.fields?.reason).toBe("transcript_too_short")
      expect(fallback?.fields?.contentsCount).toBe(1)
      expect(JSON.stringify(fallback?.fields)).not.toContain("hello project")
    } finally {
      await runtime.dispose()
    }
  })

  it("chunks oversized cold aux compaction transcripts below agy per-prompt ceiling and isolates the final instruction", async () => {
    const chunkTextA = "OLD_PART_A-" + "a".repeat(90_000)
    const chunkTextB = "MID_PART_B-" + "b".repeat(90_000)
    const chunkTextC = "RECENT_PART_C-" + "c".repeat(60_000)
    const instruction = "FINAL_COMPACTION_INSTRUCTION: Update the checkpoint."
    const oversizedWithCheckpoint: GeminiContent[] = [
      { role: "user", parts: [{ text: "<conversation-checkpoint>\nOLD_SUMMARY\n" + chunkTextA }] },
      { role: "model", parts: [{ text: chunkTextB }] },
      { role: "user", parts: [{ text: chunkTextC }] },
      { role: "user", parts: [{ text: instruction }] },
    ]
    const oversizedWithoutCheckpoint: GeminiContent[] = [
      { role: "user", parts: [{ text: chunkTextA }] },
      { role: "model", parts: [{ text: chunkTextB }] },
      { role: "user", parts: [{ text: chunkTextC }] },
      { role: "user", parts: [{ text: instruction }] },
    ]

    for (const [label, contents] of [
      ["freshCompaction", oversizedWithCheckpoint],
      ["unmapped delta", oversizedWithoutCheckpoint],
    ] as const) {
      const promptCalls: Array<{ text: string; bytes: number }> = []
      const emittedUpdates: AcpUpdate[] = []
      const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockImplementation(async (sid, blocks, onUpdate) => {
        const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join("")
        promptCalls.push({ text, bytes: new TextEncoder().encode(text).length })
        const isFinal = text === instruction
        onUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: isFinal ? "SUMMARY_OK" : "ACK" },
          },
        })
        return { stopReason: "end_turn" }
      })
      const { runtime, spawned } = makeHarness({ config: { compactionStrategy: "aux" } })
      try {
        await (
          await runtime.startTurn(
            { key: { kind: "aux", openCodeSessionID: `ses_chunk_${label}`, requestKind: "compaction" }, modelId, contents },
            { onUpdate: (u) => { emittedUpdates.push(u) } },
          )
        ).done
        expect(spawned, label).toHaveLength(1)
        expect(promptCalls.length, label).toBeGreaterThanOrEqual(3)
        for (const call of promptCalls) {
          expect(call.bytes, label).toBeLessThanOrEqual(120_000)
        }
        expect(promptCalls[promptCalls.length - 1]?.text, label).toBe(instruction)
        const historyText = promptCalls.slice(0, -1).map((c) => c.text).join("")
        expect(historyText, label).toContain("OLD_PART_A-")
        expect(historyText, label).toContain("MID_PART_B-")
        expect(historyText, label).toContain("RECENT_PART_C-")
        // Chunk ACK replies must never leak into the streamed compaction summary.
        const streamedText = emittedUpdates
          .map((u) => ((u.update["content"] as { text?: string } | undefined)?.text ?? ""))
          .join("")
        expect(streamedText, label).toBe("SUMMARY_OK")
      } finally {
        await runtime.dispose()
        promptSpy.mockRestore()
      }
    }
  })
})

describe("AcpRuntime workspace AGENTS.md deduplication", () => {
  it("strips the matching sessionCwd AGENTS.md block before deid runs", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const dir = mkdtempSync(join(tmpdir(), "acp-dedupe-rules-"))
    const agentsContent = "# Repo Rules\n- unique-rule-7741\n"
    writeFileSync(join(dir, "AGENTS.md"), agentsContent, "utf8")
    const receivedSystemPrompts: Array<string | undefined> = []
    const deid = vi.fn((sp: string | undefined, items: GeminiContent[]) => {
      receivedSystemPrompts.push(sp)
      return { systemPrompt: sp, contents: items }
    })
    const { spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      deid,
      config: { revertCheckpoints: 0 },
    })
    try {
      const systemPrompt = [
        "Instructions from: /home/u/.config/opencode/AGENTS.md\n# Global\n- keep-me",
        `Instructions from: ${join(dir, "AGENTS.md")}\n${agentsContent}`,
        "Today's date: Wed Dec 30 2026",
      ].join("\n\n")
      await (
        await runtime.startTurn(
          {
            key: { kind: "primary", openCodeSessionID: "ses_dedupe_agents" },
            modelId,
            cwd: dir,
            systemPrompt,
            contents: [{ role: "user", parts: [{ text: "hello" }] }],
          },
          { onUpdate: () => {} },
        )
      ).done
      expect(deid).toHaveBeenCalledTimes(1)
      expect(receivedSystemPrompts[0]).not.toContain("unique-rule-7741")
      expect(receivedSystemPrompts[0]).toContain("# Global\n- keep-me")
      expect(receivedSystemPrompts[0]).toContain("Today's date: Wed Dec 30 2026")
    } finally {
      await runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("strips a pseudonymized sessionCwd AGENTS.md block using deidMaskText without unmasking", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const s = "\u00a7"
    const dir = mkdtempSync(join(tmpdir(), "acp-dedupe-masked-"))
    const agentsPath = join(dir, "AGENTS.md")
    const agentsContent = "# Repo Rules\n- owner secret-user-991\n- unique-masked-4412\n"
    writeFileSync(agentsPath, agentsContent, "utf8")
    const maskText = (text: string): string =>
      text
        .replaceAll(dir, `/masked/${s}dir1${s}`)
        .replaceAll("secret-user-991", `${s}user1${s}`)
    const receivedSystemPrompts: Array<string | undefined> = []
    const deid = vi.fn((sp: string | undefined, items: GeminiContent[]) => {
      receivedSystemPrompts.push(sp)
      return { systemPrompt: sp, contents: items }
    })
    const { spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess,
      deid,
      deidMaskText: maskText,
      config: { revertCheckpoints: 0 },
    })
    try {
      const systemPrompt = [
        `Instructions from: /home/${s}home1${s}/.config/opencode/AGENTS.md\n# Global\n- keep-me`,
        `Instructions from: ${maskText(agentsPath)}\n${maskText(agentsContent)}`,
        "Today's date: Wed Dec 30 2026",
      ].join("\n\n")
      await (
        await runtime.startTurn(
          {
            key: { kind: "primary", openCodeSessionID: "ses_dedupe_masked" },
            modelId,
            cwd: dir,
            systemPrompt,
            contents: [{ role: "user", parts: [{ text: "hello" }] }],
          },
          { onUpdate: () => {} },
        )
      ).done
      expect(deid).toHaveBeenCalledTimes(1)
      expect(receivedSystemPrompts[0]).not.toContain("unique-masked-4412")
      expect(receivedSystemPrompts[0]).not.toContain("secret-user-991")
      expect(receivedSystemPrompts[0]).toContain("# Global\n- keep-me")
      expect(receivedSystemPrompts[0]).toContain("Today's date: Wed Dec 30 2026")
    } finally {
      await runtime.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("AcpRuntime compaction epoch (R14)", () => {
  const epochOne = { authoritative: true, epoch: "msg_cmp_1" }
  const epochTwo = { authoritative: true, epoch: "msg_cmp_2" }
  const authNone = { authoritative: true, epoch: undefined }
  const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
  const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }

  function recordingStore(): { store: SessionStore; stored: Map<string, AcpSessionRecord> } {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord): Promise<void> => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    return { store, stored }
  }

  it("cold start authoritative epoch -> freshCompaction and persists compactionEpoch", async () => {
    const { store, stored } = recordingStore()
    const { fake, methodCount } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      const outcome = await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect(typeof outcome.sessionId).toBe("string")
      expect(methodCount("session/new")).toBe(1)
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")
    } finally {
      await runtime.dispose()
    }
  })

  it("epoch change msg_cmp_1 -> msg_cmp_2 -> freshCompaction and commits compactionEpoch on success", async () => {
    const { store, stored } = recordingStore()
    const { fake } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")

      await (await runtime.startTurn({ key, modelId, contents: [u1, u2], compactionEpoch: epochTwo }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_2")
    } finally {
      await runtime.dispose()
    }
  })

  it("revert msg_cmp_1 -> none -> replayFresh and clears compactionEpoch", async () => {
    const { store, stored } = recordingStore()
    const { fake } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")

      await (await runtime.startTurn({ key, modelId, contents: [u1, u2], compactionEpoch: authNone }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBeUndefined()
    } finally {
      await runtime.dispose()
    }
  })

  it("header absent (null) preserves legacy checkpoint fallback", async () => {
    const { store, stored } = recordingStore()
    const { fake } = spawnSpy("pong")
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
      // Leading checkpoint tag with no mapping -> freshCompaction (legacy path); compactionEpoch stays undefined.
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBeUndefined()
    } finally {
      await runtime.dispose()
    }
  })

  it("failed turn preserves previous compactionEpoch (commit only on success)", async () => {
    const { store, stored } = recordingStore()
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")

      // Turn 2: epoch change to msg_cmp_2 plans freshCompaction but the prompt fails ->
      // commitTurn is not reached, so compactionEpoch stays msg_cmp_1.
      promptSpy.mockRejectedValueOnce(new Error("compaction prompt failed"))
      const failed = await runtime.startTurn({ key, modelId, contents: [u1, u2], compactionEpoch: epochTwo }, sink)
      await expect(failed.done).rejects.toThrow(/compaction prompt failed/)
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")

      // Turn 3: back to msg_cmp_1, matching the preserved mapping -> normal delta path
      // (not freshCompaction), proving the previous epoch was preserved across the failure.
      await (await runtime.startTurn({ key, modelId, contents: [u1, u2], compactionEpoch: epochOne }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")
      // Two fresh sessions were established (turn 1 + turn 2 before it failed); turn 3 reused.
      expect(newSessionSpy.mock.calls.length).toBe(2)
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("auxiliary compaction turn leaves primary compactionEpoch intact and subsequent primary new epoch resets cleanly", async () => {
    const { store, stored } = recordingStore()
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store, config: { compactionStrategy: "aux" } })
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const auxCompactionKey = { kind: "aux" as const, openCodeSessionID: "ses_1", requestKind: "compaction" as const }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")

      // Auxiliary compaction runs without epoch header and must not disturb primary compactionEpoch.
      await (await runtime.startTurn({ key: auxCompactionKey, modelId, contents: [u1, u2] }, sink)).done
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_1")

      // Next primary turn arrives with msg_cmp_2 -> establishes a fresh primary session and persists msg_cmp_2.
      const beforeNew = newSessionSpy.mock.calls.length
      await (await runtime.startTurn({ key, modelId, contents: [u2], compactionEpoch: epochTwo }, sink)).done
      expect(newSessionSpy.mock.calls.length).toBe(beforeNew + 1)
      expect(stored.get("primary:ses_1")!.compactionEpoch).toBe("msg_cmp_2")
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
    }
  })

  it("reuses the primary session across createOpencodeSessionStore round-trips with the same compactionEpoch", async () => {
    const kv = new Map<string, unknown>()
    const store = createOpencodeSessionStore({
      get: async (k) => kv.get(k),
      set: async (k, v) => {
        kv.set(k, JSON.parse(JSON.stringify(v)))
      },
      remove: async (k) => {
        kv.delete(k)
      },
    })
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 4, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
    try {
      const t1 = await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect((await store.load("primary:ses_1"))?.compactionEpoch).toBe("msg_cmp_1")

      // Same compactionEpoch on turn 2 must decode from store and reuse the agy session instead of freshCompaction.
      const t2 = await (
        await runtime.startTurn({ key, modelId, contents: [u1, a1, u2], compactionEpoch: epochOne }, sink)
      ).done
      expect(t2.sessionId).toBe(t1.sessionId)
      expect(methodCount("session/new")).toBe(1)
      expect((await store.load("primary:ses_1"))?.compactionEpoch).toBe("msg_cmp_1")
    } finally {
      await runtime.dispose()
    }
  })

  it("preserves compactionEpoch across in-place compaction rollback when primary was loaded from store", async () => {
    const uuidPrimary = "93000000-0000-4000-8000-000000000001"
    const uuidSnap = "93000000-0000-4000-8000-000000000002"
    const uuidAux = "93000000-0000-4000-8000-000000000003"
    const primaryKeyID = "primary:ses_1"
    const compactionKey = { kind: "aux" as const, openCodeSessionID: "ses_1", requestKind: "compaction" as const }
    const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
    const compactPrompt: GeminiContent = { role: "user", parts: [{ text: "summarize" }] }

    let newIdx = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: [uuidPrimary, uuidAux][newIdx++] ?? uuidAux,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: modelId, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })

    const kv = new Map<string, unknown>()
    const store = createOpencodeSessionStore({
      get: async (k) => kv.get(k),
      set: async (k, v) => {
        kv.set(k, JSON.parse(JSON.stringify(v)))
      },
      remove: async (k) => {
        kv.delete(k)
      },
    })
    const runtime = buildRuntime(createFakeAgy("pong"), {
      store,
      config: { compactionStrategy: "in-place" },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key, modelId, contents: [u1], compactionEpoch: epochOne }, sink)).done
      expect((await store.load(primaryKeyID))?.compactionEpoch).toBe("msg_cmp_1")

      // Drop only the in-memory sessionMap entry while keeping the primary session loaded on the connection
      // so startInPlaceCompaction hits the store.load() fallback path.
      const internal = runtime as unknown as { sessionMap: { delete: (k: string) => void } }
      internal.sessionMap.delete(primaryKeyID)

      // Fail the in-place compaction prompt so rollbackInPlaceCompaction restores the session and persists it.
      promptSpy.mockRejectedValueOnce(new Error("compaction boom"))
      const outcome = await (
        await runtime.startTurn({ key: compactionKey, modelId, contents: [u1, a1, compactPrompt] }, sink)
      ).done
      expect(outcome.sessionId).toBe(uuidAux)
      expect((await store.load(primaryKeyID))?.agySessionID).toBe(uuidSnap)
      expect((await store.load(primaryKeyID))?.compactionEpoch).toBe("msg_cmp_1")

      // Next primary turn with the same epoch must stay on the rolled-back snapshot instead of freshCompaction.
      const afterRollback = await (
        await runtime.startTurn({ key, modelId, contents: [u1, a1, u2], compactionEpoch: epochOne }, sink)
      ).done
      expect(afterRollback.sessionId).toBe(uuidSnap)
      expect(newSpy).toHaveBeenCalledTimes(2)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })
})

describe("Batch A Task 4: cold-start loadSession retry, driftResync commit, and cross-model in-place compaction", () => {
  it("retries cold-start loadSession once on transient error and reuses the same agySessionId on success", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const removeSpy = vi.fn().mockImplementation(async (keyID: string) => {
      stored.delete(keyID)
    })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: removeSpy,
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, {
      store,
      loadRetryDelayMs: 0,
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (
        await runtime.startTurn(
          { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
          sink,
        )
      ).done
      expect(newSessionSpy).toHaveBeenCalledTimes(1)

      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      loadSpy.mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"))
      const second = await (
        await runtime.startTurn(
          {
            key,
            modelId,
            contents: [
              { role: "user", parts: [{ text: "u1" }] },
              { role: "user", parts: [{ text: "u2" }] },
            ],
          },
          sink,
        )
      ).done

      expect(loadSpy).toHaveBeenCalledTimes(2)
      expect(second.sessionId).toBe(first.sessionId)
      expect(removeSpy).not.toHaveBeenCalled()
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      loadSpy.mockRestore()
    }
  })

  it("preserves the session mapping and rejects explicitly when cold-start loadSession fails twice with transient errors", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const removeSpy = vi.fn().mockImplementation(async (keyID: string) => {
      stored.delete(keyID)
    })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: removeSpy,
    }
    const diagnostics: Array<{ level: string; message: string }> = []
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession")
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, {
      store,
      loadRetryDelayMs: 0,
      onDiagnostic: (level, message) => {
        diagnostics.push({ level, message })
      },
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (
        await runtime.startTurn(
          { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
          sink,
        )
      ).done

      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      loadSpy
        .mockRejectedValueOnce(new Error("request timed out"))
        .mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"))

      await expect(
        runtime.startTurn(
          {
            key,
            modelId,
            contents: [
              { role: "user", parts: [{ text: "u1" }] },
              { role: "user", parts: [{ text: "u2" }] },
            ],
          },
          sink,
        ),
      ).rejects.toThrow(
        `ACP: failed to load existing agy session ${first.sessionId} after retry (SQLITE_BUSY: database is locked); session mapping preserved so context is not lost. Retry the turn.`,
      )

      expect(loadSpy).toHaveBeenCalledTimes(2)
      expect(removeSpy).not.toHaveBeenCalled()
      expect(stored.get("primary:ses_1")?.agySessionID).toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(
        diagnostics.some(
          (d) =>
            d.level === "warn" &&
            d.message === "ACP: loadSession failed after retry; preserving session mapping to prevent context loss",
        ),
      ).toBe(true)

      // Next turn still attempts loadSession on the preserved agySessionId and succeeds.
      loadSpy.mockClear()
      const third = await (
        await runtime.startTurn(
          {
            key,
            modelId,
            contents: [
              { role: "user", parts: [{ text: "u1" }] },
              { role: "user", parts: [{ text: "u2" }] },
            ],
          },
          sink,
        )
      ).done
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy.mock.calls[0]?.[0]).toBe(first.sessionId)
      expect(third.sessionId).toBe(first.sessionId)
      expect(removeSpy).not.toHaveBeenCalled()
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      loadSpy.mockRestore()
    }
  })

  it("recovers with chunked replay (>16 KB preserved) and warns when cold-start loadSession reports permanent missing (-32002)", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const removeSpy = vi.fn().mockImplementation(async (keyID: string) => {
      stored.delete(keyID)
    })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: removeSpy,
    }
    const diagnostics: Array<{ level: string; message: string }> = []
    let nextSession = 0
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: `session-perm-${++nextSession}`,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const loadSpy = vi
      .spyOn(AcpConnection.prototype, "loadSession")
      .mockRejectedValueOnce(new Error("-32002: Session not found"))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, {
      store,
      loadRetryDelayMs: 0,
      onDiagnostic: (level, message) => {
        diagnostics.push({ level, message })
      },
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    const largeHistory = `HEAD_MARKER_${"A".repeat(24_000)}_TAIL_MARKER`
    try {
      const first = await (
        await runtime.startTurn(
          { key, modelId, contents: [{ role: "user", parts: [{ text: largeHistory }] }] },
          sink,
        )
      ).done

      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      promptSpy.mockClear()
      const second = await (
        await runtime.startTurn(
          {
            key,
            modelId,
            contents: [
              { role: "user", parts: [{ text: largeHistory }] },
              { role: "user", parts: [{ text: "u2" }] },
            ],
          },
          sink,
        )
      ).done

      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(removeSpy).toHaveBeenCalledWith("primary:ses_1")
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      expect(second.sessionId).not.toBe(first.sessionId)
      expect(
        diagnostics.some(
          (d) =>
            d.level === "warn" &&
            d.message === "ACP: persisted agy session missing; recovering with chunked replay",
        ),
      ).toBe(true)

      const replayText = JSON.stringify(promptSpy.mock.calls[0]?.[1])
      expect(replayText).toContain("HEAD_MARKER_")
      expect(replayText).toContain("_TAIL_MARKER")
      expect(replayText.length).toBeGreaterThan(20_000)
      expect(JSON.stringify(promptSpy.mock.calls.at(-1)?.[1])).toContain("u2")
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("treats a generic cold-start loadSession error as permanent missing when the persistent geminiRoot db file is absent", async () => {
    const geminiDir = mkdtempSync(join(tmpdir(), "agy-perm-missing-"))
    const convDir = join(geminiDir, "antigravity-cli", "conversations")
    mkdirSync(convDir, { recursive: true })
    const stored = new Map<string, AcpSessionRecord>()
    const removeSpy = vi.fn().mockImplementation(async (keyID: string) => {
      stored.delete(keyID)
    })
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: removeSpy,
    }
    const diagnostics: Array<{ level: string; message: string }> = []
    let nextSession = 0
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: `session-missing-${++nextSession}`,
      models: { currentModelId: modelId, availableModels: [] },
    }))
    const loadSpy = vi
      .spyOn(AcpConnection.prototype, "loadSession")
      .mockRejectedValueOnce(new Error("internal error loading conversation"))
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, {
      store,
      loadRetryDelayMs: 0,
      config: { mcpScope: "custom", geminiDir },
      onDiagnostic: (level, message) => {
        diagnostics.push({ level, message })
      },
      spawnProcess: () => createFakeAgy("pong", { sessionCount: 2, distinctSessionIds: true }),
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      const first = await (
        await runtime.startTurn(
          { key, modelId, contents: [{ role: "user", parts: [{ text: "u1" }] }] },
          sink,
        )
      ).done

      const conn = await runtime.ensureConnection()
      conn.process.kill()
      await conn.process.exited()

      promptSpy.mockClear()
      // No <geminiDir>/antigravity-cli/conversations/<first.sessionId>.db exists on disk.
      const second = await (
        await runtime.startTurn(
          {
            key,
            modelId,
            contents: [
              { role: "user", parts: [{ text: "u1" }] },
              { role: "user", parts: [{ text: "u2" }] },
            ],
          },
          sink,
        )
      ).done

      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(removeSpy).toHaveBeenCalledWith("primary:ses_1")
      expect(newSessionSpy).toHaveBeenCalledTimes(2)
      expect(second.sessionId).not.toBe(first.sessionId)
      expect(
        diagnostics.some(
          (d) =>
            d.level === "warn" &&
            d.message === "ACP: persisted agy session missing; recovering with chunked replay",
        ),
      ).toBe(true)
      expect(JSON.stringify(promptSpy.mock.calls[0]?.[1])).toContain("u1")
      expect(JSON.stringify(promptSpy.mock.calls.at(-1)?.[1])).toContain("u2")
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
      rmSync(geminiDir, { recursive: true, force: true })
    }
  })

  it("commits resynced fingerprints on driftResync forward turns so the next turn hits exact LCP", async () => {
    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockResolvedValue(undefined),
    }
    const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
    const { fake } = spawnSpy("pong", { sessionCount: 2, distinctSessionIds: true })
    const runtime = buildRuntime(fake, { store })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const m1Orig: GeminiContent = { role: "model", parts: [{ text: "assistant original" }] }
    const m1Drifted: GeminiContent = { role: "model", parts: [{ text: "assistant drifted" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    const m2: GeminiContent = { role: "model", parts: [{ text: "assistant two" }] }
    const u3: GeminiContent = { role: "user", parts: [{ text: "u3" }] }
    try {
      const first = await (
        await runtime.startTurn({ key, modelId, contents: [u1, m1Orig] }, sink)
      ).done
      expect(stored.get("primary:ses_1")?.fingerprints).toEqual([
        contentFingerprint(u1),
        contentFingerprint(m1Orig),
      ])

      promptSpy.mockClear()
      // Forward turn with non-user drift in m1 -> stays on delta with driftResync.
      const second = await (
        await runtime.startTurn({ key, modelId, contents: [u1, m1Drifted, u2] }, sink)
      ).done
      expect(second.sessionId).toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(promptSpy).toHaveBeenCalledTimes(1)
      expect(promptSpy.mock.calls[0]?.[1]).toEqual([{ type: "text", text: "u2" }])
      expect(stored.get("primary:ses_1")?.fingerprints).toEqual([
        contentFingerprint(u1),
        contentFingerprint(m1Drifted),
        contentFingerprint(u2),
      ])

      promptSpy.mockClear()
      // Subsequent turn sends the drifted m1 and hits exact LCP without driftResync or newSession.
      const third = await (
        await runtime.startTurn({ key, modelId, contents: [u1, m1Drifted, u2, m2, u3] }, sink)
      ).done
      expect(third.sessionId).toBe(first.sessionId)
      expect(newSessionSpy).toHaveBeenCalledTimes(1)
      expect(promptSpy).toHaveBeenCalledTimes(1)
      expect(promptSpy.mock.calls[0]?.[1]).toEqual([
        { type: "text", text: "assistant two" },
        { type: "text", text: "u3" },
      ])
    } finally {
      await runtime.dispose()
      newSessionSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("allows cross-model in-place compaction by calling setModel after preSnapshotID and rolls back cleanly on failure", async () => {
    const uuidPrimary = "91000000-0000-4000-8000-000000000001"
    const uuidSnap = "91000000-0000-4000-8000-000000000002"
    const uuidAux = "91000000-0000-4000-8000-000000000003"
    const primaryModel = "gemini-4-neon-high"
    const compactionModel = "gemini-helium-high"
    const primaryKey: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_cross" }
    const compactionKey: AcpSessionKey = {
      kind: "aux",
      openCodeSessionID: "ses_cross",
      requestKind: "compaction",
    }
    const primaryKeyID = sessionKeyId(primaryKey)
    const u1: GeminiContent = { role: "user", parts: [{ text: "hello project" }] }
    const a1: GeminiContent = { role: "model", parts: [{ text: "hi" }] }
    const compactPrompt: GeminiContent = { role: "user", parts: [{ text: "Summarize the conversation." }] }

    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidAux,
      models: { currentModelId: primaryModel, availableModels: [] },
    }))
    const order: string[] = []
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockImplementation(async () => {
      order.push("fork")
      return { sessionId: uuidSnap, models: { currentModelId: primaryModel, availableModels: [] } }
    })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockImplementation(async (sid, mid) => {
      order.push(`setModel:${sid}:${mid}`)
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: primaryModel, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })

    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockImplementation(async (keyID: string) => {
        stored.delete(keyID)
      }),
    }
    const { spawned, spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      store,
      spawnProcess,
      config: { compactionStrategy: "in-place" },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId: primaryModel, contents: [u1] }, sink)).done
      order.length = 0
      const compactOutcome = await (
        await runtime.startTurn(
          { key: compactionKey, modelId: compactionModel, contents: [u1, a1, compactPrompt] },
          sink,
        )
      ).done

      expect(spawned).toHaveLength(1)
      expect(compactOutcome.sessionId).toBe(uuidPrimary)
      expect(order).toEqual(["fork", `setModel:${uuidPrimary}:${compactionModel}`])
      expect(forkSpy).toHaveBeenCalledTimes(1)

      // Reset pending state by rolling back the first uncommitted compaction via a normal turn.
      await (await runtime.startTurn({ key: primaryKey, modelId: primaryModel, contents: [u1, a1, { role: "user", parts: [{ text: "u2" }] }] }, sink)).done
      loadSpy.mockClear()
      setModelSpy.mockClear()
      // Now simulate failure on a cross-model compaction prompt -> rolls back to preSnapshotID & primaryModel.
      const uuidSnap2 = "91000000-0000-4000-8000-000000000004"
      forkSpy.mockResolvedValueOnce({
        sessionId: uuidSnap2,
        models: { currentModelId: primaryModel, availableModels: [] },
      })
      loadSpy.mockResolvedValueOnce({
        sessionId: uuidSnap2,
        models: { currentModelId: primaryModel, availableModels: [] },
      })
      promptSpy.mockRejectedValueOnce(new Error("compaction prompt boom"))

      const failedCompact = await (
        await runtime.startTurn(
          { key: compactionKey, modelId: compactionModel, contents: [u1, a1, compactPrompt] },
          sink,
        )
      ).done
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap2, expect.any(String), expect.any(Function), expect.any(Array))
      expect(setModelSpy).toHaveBeenCalledWith(uuidSnap, compactionModel)
      expect(failedCompact.sessionId).toBe(uuidAux)
      expect(stored.get(primaryKeyID)?.agySessionID).toBe(uuidSnap2)
      expect(stored.get(primaryKeyID)?.modelID).toBe(primaryModel)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      setModelSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("rolls back cleanly to preSnapshotID and mapped modelId when setModel fails during cross-model in-place compaction", async () => {
    const uuidPrimary = "92000000-0000-4000-8000-000000000001"
    const uuidSnap = "92000000-0000-4000-8000-000000000002"
    const uuidAux = "92000000-0000-4000-8000-000000000003"
    const primaryModel = "gemini-4-neon-high"
    const compactionModel = "gemini-helium-high"
    const primaryKey: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_cross_setmodel" }
    const compactionKey: AcpSessionKey = {
      kind: "aux",
      openCodeSessionID: "ses_cross_setmodel",
      requestKind: "compaction",
    }
    const primaryKeyID = sessionKeyId(primaryKey)
    const u1: GeminiContent = { role: "user", parts: [{ text: "hello project" }] }
    const a1: GeminiContent = { role: "model", parts: [{ text: "hi" }] }
    const compactPrompt: GeminiContent = { role: "user", parts: [{ text: "Summarize the conversation." }] }

    let newCount = 0
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockImplementation(async () => ({
      sessionId: newCount++ === 0 ? uuidPrimary : uuidAux,
      models: { currentModelId: primaryModel, availableModels: [] },
    }))
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: primaryModel, availableModels: [] },
    })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: uuidSnap,
      models: { currentModelId: primaryModel, availableModels: [] },
    })
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })

    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockImplementation(async (keyID: string) => {
        stored.delete(keyID)
      }),
    }
    const { spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      store,
      spawnProcess,
      config: { compactionStrategy: "in-place" },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: primaryKey, modelId: primaryModel, contents: [u1] }, sink)).done
      setModelSpy.mockRejectedValueOnce(new Error("setModel failed"))
      const outcome = await (
        await runtime.startTurn(
          { key: compactionKey, modelId: compactionModel, contents: [u1, a1, compactPrompt] },
          sink,
        )
      ).done

      expect(forkSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith(uuidSnap, expect.any(String), expect.any(Function), expect.any(Array))
      expect(outcome.sessionId).toBe(uuidAux)
      expect(stored.get(primaryKeyID)?.agySessionID).toBe(uuidSnap)
      expect(stored.get(primaryKeyID)?.modelID).toBe(primaryModel)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      forkSpy.mockRestore()
      setModelSpy.mockRestore()
      loadSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })
})

describe("AcpRuntime onAvailableModels (Batch B Task 2)", () => {
  it("invokes onAvailableModels for non-empty availableModels on session/new, session/load, and session/fork", async () => {
    const observed: Array<readonly AcpModelInfo[]> = []
    const modelsNew: AcpModelInfo[] = [{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" }]
    const modelsLoad: AcpModelInfo[] = [{ modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" }]
    const modelsFork: AcpModelInfo[] = [{ modelId: "gemini-helium-low", name: "Gemini Helium (Low)" }]

    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession").mockResolvedValue({
      sessionId: "00000000-0000-0000-0000-000000000101",
      models: { currentModelId: "gemini-helium-high", availableModels: modelsNew },
    })
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockResolvedValue({
      sessionId: "00000000-0000-0000-0000-000000000101",
      models: { currentModelId: "gemini-4-hydrogen-medium", availableModels: modelsLoad },
    })
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockResolvedValue({
      sessionId: "00000000-0000-0000-0000-000000000102",
      models: { currentModelId: "gemini-helium-low", availableModels: modelsFork },
    })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })

    const stored = new Map<string, AcpSessionRecord>()
    const store: SessionStore = {
      load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
      save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => {
        stored.set(record.keyID, record)
      }),
      remove: vi.fn().mockImplementation(async (keyID: string) => {
        stored.delete(keyID)
      }),
    }
    const { spawnProcess } = spawnRecorder()
    const runtime = buildRuntime(createFakeAgy("pong"), {
      store,
      spawnProcess,
      config: { revertCheckpoints: 2 },
      onAvailableModels: (models) => {
        observed.push(models)
      },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      // session/new
      await (await runtime.startTurn({ key, modelId: "gemini-helium-high", contents }, sink)).done
      expect(observed).toEqual([modelsNew])

      // session/fork (proactive checkpoint fork on turn 2)
      const secondContents: GeminiContent[] = [
        ...contents,
        { role: "model", parts: [{ text: "reply" }] },
        { role: "user", parts: [{ text: "follow-up" }] },
      ]
      await (await runtime.startTurn({ key, modelId: "gemini-helium-high", contents: secondContents }, sink)).done
      expect(observed).toEqual([modelsNew, modelsFork])

      // session/load on a fresh runtime backed by the same store
      const runtime2 = buildRuntime(createFakeAgy("pong"), {
        store,
        spawnProcess: spawnRecorder().spawnProcess,
        config: { revertCheckpoints: 2 },
        onAvailableModels: (models) => {
          observed.push(models)
        },
      })
      try {
        await (await runtime2.startTurn({ key, modelId: "gemini-helium-high", contents: secondContents }, sink)).done
      } finally {
        await runtime2.dispose()
      }
      expect(observed).toEqual([modelsNew, modelsFork, modelsLoad, modelsFork])
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      loadSpy.mockRestore()
      forkSpy.mockRestore()
      setModelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("ignores empty availableModels and treats onAvailableModels errors as fail-open", async () => {
    const onAvailableModels = vi.fn(() => {
      throw new Error("catalog hook boom")
    })
    const newSpy = vi.spyOn(AcpConnection.prototype, "newSession")
      .mockResolvedValueOnce({
        sessionId: "00000000-0000-0000-0000-000000000201",
        models: { currentModelId: modelId, availableModels: [] },
      })
      .mockResolvedValueOnce({
        sessionId: "00000000-0000-0000-0000-000000000202",
        models: {
          currentModelId: modelId,
          availableModels: [{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" }],
        },
      })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const runtime = buildRuntime(createFakeAgy("pong"), { onAvailableModels })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_empty" }, modelId, contents }, sink)).done
      expect(onAvailableModels).not.toHaveBeenCalled()

      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_throw" }, modelId, contents }, sink)).done
      expect(onAvailableModels).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      setModelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("tracks session cache state through warm, ttl expiry, close, reset, account, and dispose", async () => {
    const events: Array<Array<{ sessionID: string; state: string; reason?: string }>> = []
    const newSpy = vi
      .spyOn(AcpConnection.prototype, "newSession")
      .mockReset()
      .mockResolvedValue({
        sessionId: "00000000-0000-0000-0000-000000000301",
        models: { currentModelId: modelId, availableModels: [] },
      })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess: () => createFakeAgy("pong"),
      config: { mcpScope: "isolated" },
      cacheTtlMs: 40,
      onSessionCacheStateChange: (updates) => {
        events.push(updates.map(({ sessionID, state, reason }) => ({ sessionID, state, reason })))
      },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_c1" }, modelId, contents }, sink)).done
      expect(runtime.getSessionCacheState("ses_c1")?.state).toBe("warm")
      expect(events.at(-1)).toEqual([{ sessionID: "ses_c1", state: "warm", reason: undefined }])

      // Wait for local 5-minute TTL (shortened to 40ms in test) to mark cold/ttl.
      await new Promise((resolve) => setTimeout(resolve, 75))
      expect(runtime.getSessionCacheState("ses_c1")).toMatchObject({ state: "cold", reason: "ttl" })

      // Next turn re-warms; close("idle") marks cold/idle in a single batch.
      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_c1" }, modelId, contents }, sink)).done
      expect(runtime.getSessionCacheState("ses_c1")?.state).toBe("warm")
      await runtime.close("idle")
      expect(runtime.getSessionCacheState("ses_c1")).toMatchObject({ state: "cold", reason: "idle" })

      // Account switch marks cold/account and forgetSession marks cold/reset.
      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_c1" }, modelId, contents }, sink)).done
      runtime.markSessionCold("ses_c1", "account")
      expect(runtime.getSessionCacheState("ses_c1")).toMatchObject({ state: "cold", reason: "account" })
      runtime.forgetSession("ses_c1", "primary")
      expect(runtime.getSessionCacheState("ses_c1")).toMatchObject({ state: "cold", reason: "reset" })
    } finally {
      await runtime.dispose()
      newSpy.mockRestore()
      setModelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("emits cold/closed for warm sessions on dispose", async () => {
    const events: Array<Array<{ sessionID: string; state: string; reason?: string }>> = []
    const newSpy = vi
      .spyOn(AcpConnection.prototype, "newSession")
      .mockReset()
      .mockResolvedValue({
        sessionId: "00000000-0000-0000-0000-000000000302",
        models: { currentModelId: modelId, availableModels: [] },
      })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const runtime = buildRuntime(createFakeAgy("pong"), {
      cacheTtlMs: 0,
      onSessionCacheStateChange: (updates) => {
        events.push(updates.map(({ sessionID, state, reason }) => ({ sessionID, state, reason })))
      },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_d1" }, modelId, contents }, sink)).done
      await runtime.dispose()
      expect(runtime.getSessionCacheState("ses_d1")).toMatchObject({ state: "cold", reason: "closed" })
      expect(events.at(-1)).toEqual([{ sessionID: "ses_d1", state: "cold", reason: "closed" }])
    } finally {
      newSpy.mockRestore()
      setModelSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it("uses model-aware cache TTL (60m Gemini, 5m Claude) and preserves warm state on persistent-root idle recycle", async () => {
    expect(resolveCacheTtlMs("gemini-4-neon")).toBe(DEFAULT_GEMINI_CACHE_TTL_MS)
    expect(resolveCacheTtlMs("gemini-helium-high")).toBe(DEFAULT_GEMINI_CACHE_TTL_MS)
    expect(resolveCacheTtlMs(undefined)).toBe(DEFAULT_GEMINI_CACHE_TTL_MS)
    expect(resolveCacheTtlMs("claude-sonnet-5-5")).toBe(DEFAULT_CLAUDE_CACHE_TTL_MS)
    expect(resolveCacheTtlMs("claude-opus-4-6-thinking")).toBe(DEFAULT_CLAUDE_CACHE_TTL_MS)
    expect(resolveCacheTtlMs("gemini-4-neon", 40)).toBe(40)
    expect(resolveCacheTtlMs("claude-sonnet-5-5", 0)).toBe(0)

    const persistentRoot = mkdtempSync(join(tmpdir(), "agy-cache-persistent-"))
    const events: Array<Array<{ sessionID: string; state: string; reason?: string }>> = []
    const newSpy = vi
      .spyOn(AcpConnection.prototype, "newSession")
      .mockReset()
      .mockResolvedValue({
        sessionId: "00000000-0000-0000-0000-000000000303",
        models: { currentModelId: modelId, availableModels: [] },
      })
    const setModelSpy = vi.spyOn(AcpConnection.prototype, "setModel").mockResolvedValue()
    const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({ stopReason: "end_turn" })
    const runtime = buildRuntime(createFakeAgy("pong"), {
      spawnProcess: () => createFakeAgy("pong"),
      config: { mcpScope: "custom", geminiDir: persistentRoot },
      onSessionCacheStateChange: (updates) => {
        events.push(updates.map(({ sessionID, state, reason }) => ({ sessionID, state, reason })))
      },
    })
    const sink = { onUpdate: (_update: AcpUpdate): void => {} }
    try {
      await (await runtime.startTurn({ key: { kind: "primary", openCodeSessionID: "ses_p1" }, modelId, contents }, sink)).done
      expect(runtime.getSessionCacheState("ses_p1")?.state).toBe("warm")

      // Idle child recycle on a persistent root keeps server-side cache warm
      // (session/load resumes cleanly without marking cold/idle or cold/closed).
      await runtime.close("idle")
      await Promise.resolve()
      await Promise.resolve()
      expect(runtime.getSessionCacheState("ses_p1")?.state).toBe("warm")
      expect(events).toEqual([[{ sessionID: "ses_p1", state: "warm", reason: undefined }]])

      // Explicit dispose still marks cold/closed.
      await runtime.dispose()
      expect(runtime.getSessionCacheState("ses_p1")).toMatchObject({ state: "cold", reason: "closed" })
    } finally {
      newSpy.mockRestore()
      setModelSpy.mockRestore()
      promptSpy.mockRestore()
      rmSync(persistentRoot, { recursive: true, force: true })
    }
  })
})

