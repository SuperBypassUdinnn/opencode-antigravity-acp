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
import type { AcpUpdate } from "./types"
import type { GeminiContent } from "./session-map"
import type { AcpNotice } from "./dialect"
import { AcpConnection, type SpawnAcpProcess } from "./connection"
import { createFakeAgy, type FakeAgy } from "./testing/fake-agy"
import { AcpRuntime } from "./runtime"
import { mcpSignature } from "./mcp-mirror"
import { createAuxiliaryToolGuard, AUX_PERMISSIONS_DENY } from "./aux-guard"
import type { ProfileInfo } from "../profiles/service"
import { createDeidActivation } from "../deid/activation"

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
    verifiedWindowStore: { read(modelId: string): Promise<{ used: number; size: number } | undefined>; write(modelId: string, window: { used: number; size: number }): Promise<void> }
    auxiliaryTools?: { prepare(input: { conn: unknown; sessionId: string; profile: unknown }): Promise<void> } | undefined
    auxGeminiDir?: string
    deid?: (systemPrompt: string | undefined, contents: GeminiContent[]) => { systemPrompt: string | undefined; contents: GeminiContent[] }
  }> = {},
): AcpRuntime {
  return new AcpRuntime({
    config: { ...engineConfig(), acp_thought_level: overrides.acpThoughtLevel, onDiagnostic: overrides.onDiagnostic },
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
    verifiedWindowStore: overrides.verifiedWindowStore,
    auxiliaryTools: overrides.auxiliaryTools,
    auxGeminiDir: overrides.auxGeminiDir,
    deid: overrides.deid,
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
    const loadSpy = vi.spyOn(AcpConnection.prototype, "loadSession").mockRejectedValueOnce(new Error("session/load failed"))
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
      spawnProcess: () => createFakeAgy("pong", { setConfigOptionCalls: sharedConfigOptionCalls, sessionCount: 3 }),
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

      // Turn 2: contents diverge from the stored tail -> forkAndContinue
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
      spawnProcess: () => createFakeAgy("pong", { setConfigOptionCalls: sharedConfigOptionCalls, sessionCount: 3 }),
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

  it("answers a cancelled elicitation with the cancel action", async () => {
    const formRequest = vi.fn().mockResolvedValue({ action: "cancel" })
    const { fake } = spawnSpy("elicit-accept")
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

  it("keeps the mapping unchanged after a failed fork turn so the next turn re-sends the current message", async () => {
    const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession").mockRejectedValueOnce(new Error("fork failed"))
    const { fake, methodCount } = spawnSpy("pong", { sessionCount: 3 })
    const runtime = buildRuntime(fake)
    const sink = { onUpdate: (update: AcpUpdate): void => {} }
    const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
    const a1: GeminiContent = { role: "user", parts: [{ text: "a1" }] }
    const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
    try {
      // Turn 1: [u1, a1] establishes agy-1 and commits [u1, a1] on success.
      await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
      expect(methodCount("session/new")).toBe(1)

      // Turn 2: [u1, u2] forks at u1, but the fork fails before the prompt is sent.
      // startTurn rejects because establishment throws before a handle exists.
      await expect(
        runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink),
      ).rejects.toThrow(/fork failed/)

      // The map is still at [u1, a1]: u2 was never delivered, so the next turn
      // forks again (re-sending u2) instead of treating u2 as already delivered.
      const third = await (await runtime.startTurn({ key, modelId, contents: [u1, u2] }, sink)).done
      expect(typeof third.sessionId).toBe("string")
      expect(methodCount("session/new")).toBe(1) // no fresh establishment: u2 re-sent via fork
      expect(forkSpy).toHaveBeenCalledTimes(2)
    } finally {
      await runtime.dispose()
      forkSpy.mockRestore()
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
    } finally {
      await runtime.dispose()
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
      expect(auxSpawn!.env.HOME).toBe(profile.home)
      const primarySpawn = spawned.find((s) => !s.args.includes("--gemini-dir"))
      expect(primarySpawn).toBeDefined()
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

  it("writes the deny-all settings to the aux gemini dir before the aux prompt and re-verifies after tampering", async () => {
    const auxGeminiDir = mkdtempSync(join(tmpdir(), "agy-acp-aux-"))
    const settingsPath = join(auxGeminiDir, "antigravity-cli", "settings.json")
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
      // The aux connection was spawned with --gemini-dir pointing at the aux dir
      // that the guard seeds.
      const auxSpawn = spawns[spawns.length - 1]!
      expect(auxSpawn.args).toContain("--gemini-dir")
      expect(auxSpawn.args).toContain(auxGeminiDir)
      // prepare runs before conn.prompt: the deny-all settings file is seeded.
      expect(existsSync(settingsPath)).toBe(true)
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
        permissions: { deny: [...AUX_PERMISSIONS_DENY] },
      })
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
})

