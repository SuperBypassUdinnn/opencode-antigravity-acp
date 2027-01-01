// Purpose: Tests the shadow subagent session bridge: creation on invoke_subagent start, running retention across launch completion, fs.watch correlation and report posting, fallback timer without 90s cap, onParentTurnEnd/dispose finalization, and degradation without hook evidence or host APIs.
// Data & Logic Flow: record() is fire-and-forget; tests use temporary directories, small drain/poll intervals, and settle helpers.
// Key Components: createOpencodeShadowSubagentBridge, detectShadowSessionAPI, readSubagentEvents.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpToolCallObservation } from "../ports"
import {
  createOpencodeShadowSubagentBridge,
  detectShadowSessionAPI,
  readSubagentEvents,
  type ShadowSessionHostAPI,
  type SubagentHookEvent,
} from "./opencode-shadow-subagent"

function invokeObservation(overrides: Partial<AcpToolCallObservation> = {}): AcpToolCallObservation {
  return {
    toolCallId: "call_sub",
    name: "invoke_subagent",
    status: "in_progress",
    rawInput: { Role: "alpha", TypeName: "self", Model: "inherit", Prompt: "secret prompt text" },
    ...overrides,
  }
}

interface SessionRecord {
  id: string
  parentID?: string
  title?: string
  metadata?: Record<string, unknown>
  updates: Array<Record<string, unknown> | undefined>
  synthetics: Array<{ sessionID: string; text: string; metadata?: Record<string, unknown> }>
  callOrder: string[]
}

function recordingSessionApi(): { api: ShadowSessionHostAPI; sessions: SessionRecord[] } {
  const sessions: SessionRecord[] = []
  let counter = 0
  return {
    sessions,
    api: {
      create: async (input) => {
        counter += 1
        const id = `ses_shadow_${counter}`
        sessions.push({
          id,
          parentID: input.parentID,
          title: input.title,
          metadata: input.metadata,
          updates: [],
          synthetics: [],
          callOrder: ["create"],
        })
        return { id }
      },
      update: async (input) => {
        const record = sessions.find((candidate) => candidate.id === input.sessionID)
        record?.updates.push(input.metadata)
        record?.callOrder.push(`update:${String(input.metadata?.state ?? "")}`)
        return true
      },
      synthetic: async (input) => {
        const record = sessions.find((candidate) => candidate.id === input.sessionID)
        record?.synthetics.push({ sessionID: input.sessionID, text: input.text, metadata: input.metadata })
        record?.callOrder.push("synthetic")
        return true
      },
    },
  }
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe("detectShadowSessionAPI", () => {
  it("requires create and passes optional update and synthetic through", () => {
    expect(detectShadowSessionAPI(undefined)).toBeUndefined()
    expect(detectShadowSessionAPI({})).toBeUndefined()
    expect(detectShadowSessionAPI({ create: async () => ({ id: "s" }) })).toBeDefined()
    expect(
      detectShadowSessionAPI({
        create: async () => ({ id: "s" }),
        update: async () => true,
        synthetic: async () => true,
      }),
    ).toMatchObject({ update: expect.any(Function), synthetic: expect.any(Function) })
  })
})

describe("readSubagentEvents", () => {
  it("returns an empty array for absent files and skips malformed lines", async () => {
    expect(await readSubagentEvents(undefined)).toEqual([])
    expect(await readSubagentEvents(join(tmpdir(), "does-not-exist-events.jsonl"))).toEqual([])
    const file = join(mkdtempSync(join(tmpdir(), "shadow-events-")), "events.jsonl")
    writeFileSync(file, '{"kind":"post"}\nnot-json\n')
    expect(await readSubagentEvents(file)).toEqual([{ kind: "post" }])
    rmSync(file, { force: true })
  })
})

describe("createOpencodeShadowSubagentBridge", () => {
  let eventsFile: string
  let dir: string
  const activeBridges: Array<{ dispose?: () => void }> = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "shadow-bridge-"))
    eventsFile = join(dir, "events.jsonl")
  })

  afterEach(() => {
    for (const instance of activeBridges.splice(0)) {
      instance.dispose?.()
    }
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  function writeEvents(events: SubagentHookEvent[], file = eventsFile): void {
    writeFileSync(file, events.map((event) => `${JSON.stringify(event)}\n`).join(""))
  }

  function bridge(overrides: {
    sessionApi?: ShadowSessionHostAPI
    enabled?: boolean
    events?: string | undefined
    pollIntervalMs?: number
    finalDrainMs?: number
  } = {}) {
    const recorded = recordingSessionApi()
    const instance = createOpencodeShadowSubagentBridge({
      sessionApi: "sessionApi" in overrides ? overrides.sessionApi : recorded.api,
      enabled: overrides.enabled,
      eventsPathFor: async () => ("events" in overrides ? overrides.events : eventsFile),
      onDiagnostic: () => {},
      pollIntervalMs: overrides.pollIntervalMs ?? 50,
      finalDrainMs: overrides.finalDrainMs ?? 40,
    })
    activeBridges.push(instance)
    return { instance, sessions: recorded.sessions }
  }

  it("creates a shadow child session on start with standard subagent metadata and no prompt text", async () => {
    const { instance, sessions } = bridge()
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.parentID).toBe("ses_parent")
    expect(sessions[0]!.title).toBe("self subagent: alpha")
    expect(sessions[0]!.metadata).toMatchObject({ source: "subagent", agent: "self", state: "running", external: "agy", readOnly: true })
    // Repeat observations are idempotent.
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(sessions).toHaveLength(1)
  })

  it("keeps state running after launch completion when eventsPathFor resolves, attaches childID while running, then posts report and completes on send_message", async () => {
    const { instance, sessions } = bridge({ pollIntervalMs: 5_000 })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(40)

    const shadow = sessions[0]!
    // Must stay running (NOT completed) after launch tool completion.
    expect(shadow.updates.some((metadata) => metadata?.state === "completed")).toBe(false)

    // post event arrives after watch starts: attaches childID while staying running.
    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f" },
    ])
    await settle(80)
    expect(shadow.updates.some((metadata) => metadata?.state === "running" && metadata?.childID === "26a57d9b-f73b-4b0a-9be0-00b19c43996f")).toBe(true)
    expect(shadow.updates.some((metadata) => metadata?.state === "completed")).toBe(false)

    // send_message report arrives via fs.watch (even though pollIntervalMs is 5s).
    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f" },
      { v: 1, kind: "post", toolCallId: "call_other", toolName: "send_message", conversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f", recipient: "root", message: "SUBAGENT_OK report" },
    ])
    await settle(80)

    const report = shadow.synthetics.find((notice) => notice.sessionID === "ses_shadow_1")
    expect(report?.text).toBe("SUBAGENT_OK report")
    expect(report?.metadata).toMatchObject({
      source: "subagent",
      agent: "self",
      state: "completed",
      childID: "26a57d9b-f73b-4b0a-9be0-00b19c43996f",
    })
    // Parent must NOT receive a queued synthetic wakeup.
    expect(shadow.synthetics.find((candidate) => candidate.sessionID === "ses_parent")).toBeUndefined()
    // synthetic must be posted before completed metadata update.
    expect(shadow.callOrder.indexOf("synthetic")).toBeGreaterThan(-1)
    expect(shadow.callOrder.indexOf("update:completed")).toBeGreaterThan(shadow.callOrder.indexOf("synthetic"))

    // Subsequent writes do not re-post or re-update (watcher closed).
    const updatesBefore = shadow.updates.length
    const syntheticsBefore = shadow.synthetics.length
    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f" },
      { v: 1, kind: "post", toolCallId: "call_other", toolName: "send_message", conversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f", recipient: "root", message: "LATE_EXTRA" },
    ])
    await settle(60)
    expect(shadow.updates).toHaveLength(updatesBefore)
    expect(shadow.synthetics).toHaveLength(syntheticsBefore)
  }, 5_000)

  it("falls back to unref timer with no 90s cap when watch throws ENOENT for an uncreated directory", async () => {
    const realSetTimeout = globalThis.setTimeout
    const realSleep = (ms: number) => new Promise<void>((resolve) => {
      realSetTimeout(resolve, ms)
    })
    vi.useFakeTimers()
    const missingDir = join(dir, "not-yet-created")
    const missingEvents = join(missingDir, "events.jsonl")
    const { instance, sessions } = bridge({ events: missingEvents, pollIntervalMs: 1_000 })

    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await vi.advanceTimersByTimeAsync(10)
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await vi.advanceTimersByTimeAsync(10)
    await realSleep(20)

    // Still running well past the old 90s cap.
    await vi.advanceTimersByTimeAsync(120_000)
    await realSleep(20)
    const shadow = sessions[0]!
    expect(shadow.updates.some((metadata) => metadata?.state === "completed")).toBe(false)

    // Now the directory and events file appear: fallback timer picks it up and completes.
    mkdirSync(missingDir, { recursive: true })
    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "child-late" },
      { v: 1, kind: "post", toolCallId: "call_msg", toolName: "send_message", conversationId: "child-late", recipient: "root", message: "LATE_REPORT" },
    ], missingEvents)
    await vi.advanceTimersByTimeAsync(1_050)
    await realSleep(50)

    expect(shadow.synthetics).toHaveLength(1)
    expect(shadow.synthetics[0]?.text).toBe("LATE_REPORT")
    expect(shadow.updates.at(-1)).toMatchObject({ state: "completed", childID: "child-late" })
  })

  it("degrades cleanly to completed without watcher when eventsPathFor returns undefined", async () => {
    const { instance, sessions } = bridge({ events: undefined })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(40)
    const shadow = sessions[0]!
    expect(shadow.updates.some((metadata) => metadata?.state === "completed")).toBe(true)
    expect(shadow.synthetics).toHaveLength(0)
    expect(existsSync(eventsFile)).toBe(false)
  })

  it("marks failed and cancelled launch calls immediately without watching", async () => {
    const { instance, sessions } = bridge()
    instance.record(invokeObservation({ toolCallId: "call_fail" }), { openCodeSessionID: "ses_parent" })
    instance.record(invokeObservation({ toolCallId: "call_cancel" }), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ toolCallId: "call_fail", status: "failed" }), { openCodeSessionID: "ses_parent" })
    instance.record(invokeObservation({ toolCallId: "call_cancel", status: "cancelled" }), { openCodeSessionID: "ses_parent" })
    await settle(50)

    const failedShadow = sessions[0]!
    const cancelledShadow = sessions[1]!
    expect(failedShadow.updates.some((metadata) => metadata?.state === "failed" && metadata?.readOnly === true)).toBe(true)
    expect(cancelledShadow.updates.some((metadata) => metadata?.state === "cancelled" && metadata?.readOnly === true)).toBe(true)
    expect(failedShadow.synthetics).toHaveLength(0)
    expect(cancelledShadow.synthetics).toHaveLength(0)
  })

  it("finalizes running shadow to cancelled on onParentTurnEnd cancelled and closes watcher", async () => {
    const { instance, sessions } = bridge({ pollIntervalMs: 5_000 })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(30)
    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "child-cancel" },
    ])
    await settle(60)

    instance.onParentTurnEnd?.({ openCodeSessionID: "ses_parent", outcome: "cancelled" })
    await settle(40)
    const shadow = sessions[0]!
    expect(shadow.updates.at(-1)).toMatchObject({ state: "cancelled", childID: "child-cancel" })

    // Report written after cancel is ignored (watcher closed).
    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "child-cancel" },
      { v: 1, kind: "post", toolCallId: "call_msg", toolName: "send_message", conversationId: "child-cancel", recipient: "root", message: "AFTER_CANCEL" },
    ])
    await settle(60)
    expect(shadow.synthetics).toHaveLength(0)
  })

  it("finalizes running shadow to completed on onParentTurnEnd completed after final drain scan", async () => {
    const { instance, sessions } = bridge({ pollIntervalMs: 5_000, finalDrainMs: 30 })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(30)

    const shadow = sessions[0]!
    expect(shadow.updates.some((metadata) => metadata?.state === "completed")).toBe(false)

    instance.onParentTurnEnd?.({ openCodeSessionID: "ses_parent", outcome: "completed" })
    await settle(100)
    expect(shadow.updates.at(-1)).toMatchObject({ state: "completed" })
    expect(shadow.synthetics).toHaveLength(0)
  })

  it("posts a report that lands during finalDrainMs on onParentTurnEnd completed", async () => {
    const { instance, sessions } = bridge({ pollIntervalMs: 5_000, finalDrainMs: 120 })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(30)

    instance.onParentTurnEnd?.({ openCodeSessionID: "ses_parent", outcome: "completed" })
    setTimeout(() => {
      writeEvents([
        { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "child-drain" },
        { v: 1, kind: "post", toolCallId: "call_msg", toolName: "send_message", conversationId: "child-drain", recipient: "root", message: "DRAIN_REPORT" },
      ])
    }, 20)
    await settle(220)

    const shadow = sessions[0]!
    expect(shadow.synthetics).toHaveLength(1)
    expect(shadow.synthetics[0]?.text).toBe("DRAIN_REPORT")
    expect(shadow.updates.at(-1)).toMatchObject({ state: "completed", childID: "child-drain" })
  })

  it("creates the shadow session when the first observation is already terminal and stays running until report", async () => {
    const { instance, sessions } = bridge({ pollIntervalMs: 5_000 })
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(40)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.updates.some((metadata) => metadata?.state === "completed")).toBe(false)
    instance.onParentTurnEnd?.({ openCodeSessionID: "ses_parent", outcome: "completed" })
    await settle(100)
    expect(sessions[0]!.updates.at(-1)).toMatchObject({ state: "completed" })
  })

  it("closes all watchers cleanly on dispose without throwing", async () => {
    const { instance, sessions } = bridge({ pollIntervalMs: 5_000 })
    instance.record(invokeObservation({ toolCallId: "call_1" }), { openCodeSessionID: "ses_parent" })
    instance.record(invokeObservation({ toolCallId: "call_2" }), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ toolCallId: "call_1", status: "completed" }), { openCodeSessionID: "ses_parent" })
    instance.record(invokeObservation({ toolCallId: "call_2", status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(40)

    expect(() => instance.dispose?.()).not.toThrow()
    expect(() => instance.dispose?.()).not.toThrow()

    writeEvents([
      { v: 1, kind: "post", toolCallId: "call_1", toolName: "invoke_subagent", childConversationId: "child-1" },
      { v: 1, kind: "post", toolCallId: "call_m1", toolName: "send_message", conversationId: "child-1", recipient: "root", message: "AFTER_DISPOSE" },
    ])
    await settle(60)
    expect(sessions[0]!.synthetics).toHaveLength(0)
    expect(sessions[1]!.synthetics).toHaveLength(0)
  })

  it("ignores non-subagent tools and empty sessions", async () => {
    const { instance, sessions } = bridge()
    instance.record(invokeObservation({ name: "run_command", rawInput: { CommandLine: "echo hi" } }), { openCodeSessionID: "ses_parent" })
    instance.record(invokeObservation(), { openCodeSessionID: "" })
    await settle()
    expect(sessions).toHaveLength(0)
  })

  it("stays silent when disabled or without a session API", async () => {
    const disabled = bridge({ enabled: false })
    disabled.instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(disabled.sessions).toHaveLength(0)

    const noApi = bridge({ sessionApi: undefined })
    noApi.instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(noApi.sessions).toHaveLength(0)
  })

  it("survives host API failures without throwing", async () => {
    const failing: ShadowSessionHostAPI = {
      create: async () => {
        throw new Error("create boom")
      },
    }
    const { instance } = bridge({ sessionApi: failing })
    expect(() => instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })).not.toThrow()
    await settle()
  })

  it("caps the shadow title length", async () => {
    const { instance, sessions } = bridge()
    instance.record(
      invokeObservation({ rawInput: { Role: "r".repeat(200), TypeName: "self" } }),
      { openCodeSessionID: "ses_parent" },
    )
    await settle()
    expect((sessions[0]!.title ?? "").length).toBeLessThanOrEqual(80)
  })
})

describe("shadow bridge with update and synthetic absent", () => {
  it("creates the session and skips metadata and notices without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shadow-minimal-"))
    const eventsFile = join(dir, "events.jsonl")
    const created: Array<string | undefined> = []
    const api: ShadowSessionHostAPI = {
      create: async (input) => {
        created.push(input.parentID)
        return { id: "ses_shadow_min" }
      },
    }
    const instance = createOpencodeShadowSubagentBridge({
      sessionApi: api,
      eventsPathFor: async () => eventsFile,
      pollIntervalMs: 10,
      finalDrainMs: 10,
    })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(40)
    instance.onParentTurnEnd?.({ openCodeSessionID: "ses_parent", outcome: "completed" })
    await settle(40)
    instance.dispose?.()
    expect(created).toEqual(["ses_parent"])
    rmSync(dir, { recursive: true, force: true })
  }, 5_000)
})
