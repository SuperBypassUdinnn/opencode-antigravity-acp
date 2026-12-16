import { describe, expect, it, vi } from "vitest"
import type { AcpSessionKey } from "./ports"
import type { AcpUpdate } from "./types"
import type { GeminiContent } from "./session-map"
import { createFakeAgy } from "./testing/fake-agy"
import { AcpRuntime } from "./runtime"

const key: AcpSessionKey = { kind: "primary", openCodeSessionID: "ses_1" }
const modelId = "gemini-4-neon-high"
const contents: GeminiContent[] = [{ role: "user", parts: [{ text: "hello" }] }]

function engineConfig(): {
  agyPath: string
  minVersion: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
  autoApprove: boolean
  mcpScope: "isolated" | "inherit" | "custom"
  geminiDir: string
  disableTelemetry: boolean
  maxConcurrentChildren: number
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
  }
}

function spawnSpy(scenario: Parameters<typeof createFakeAgy>[0], opts: Parameters<typeof createFakeAgy>[1] = {}) {
  const fake = createFakeAgy(scenario, opts)
  const writeSpy = vi.spyOn(fake.stdin, "write")
  const writes = (): string[] => writeSpy.mock.calls.map((call) => String(call[0]))
  const methodCount = (method: string): number =>
    writes().filter((line) => line.includes(`"${method}"`)).length
  return { fake, writeSpy, writes, methodCount }
}

function buildRuntime(
  fake: ReturnType<typeof createFakeAgy>,
  overrides: Partial<{
    onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  }> = {},
): AcpRuntime {
  return new AcpRuntime({
    config: { ...engineConfig(), onDiagnostic: overrides.onDiagnostic },
    cwd: "/tmp/agy-acp-runtime-test",
    spawnProcess: () => fake,
  })
}

describe("AcpRuntime", () => {
  it("runs a turn through the fake agy and reports the session id", async () => {
    const { fake, writeSpy, methodCount } = spawnSpy("pong")
    const runtime = buildRuntime(fake)
    const updates: AcpUpdate[] = []
    const sink = { onUpdate: (update: AcpUpdate): void => { updates.push(update) } }
    try {
      const outcome = await runtime.turn({ key, modelId, contents }, sink)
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
      const first = await runtime.turn({ key, modelId, contents: firstContents }, sink)
      const second = await runtime.turn({ key, modelId, contents: secondContents }, sink)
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
      const outcome = await runtime.turn({ key, modelId, contents }, sink)
      expect(outcome.result).toBeDefined()
      expect(outcome.result!.usage?.totalTokens).toBe(2)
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
      await runtime.turn({ key, modelId, contents }, sink)
      expect(methodCount("session/new")).toBe(1)
      runtime.forgetSession("ses_1")
      await runtime.turn({ key, modelId, contents }, sink)
      expect(methodCount("session/new")).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })
})
