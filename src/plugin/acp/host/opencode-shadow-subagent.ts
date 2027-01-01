// Purpose: Shadow external child sessions for agy subagents (option 3b): correlate invoke_subagent ACP tool calls with the reporter hook journal and mirror them into read-only OpenCode child sessions with standard subagent metadata.
// Data & Logic Flow: record(observation, meta) dispatches by display name and status: a non-terminal invoke_subagent call creates a shadow child session (metadata source subagent, state running); a failed/cancelled launch settles immediately without watching; a completed launch keeps state running and watches dirname(eventsPath) via node:fs watch (with unref() timer fallback on watch error and no 90 s cap) until the child's send_message report lands (posts report to shadow session only, then flips state to completed and closes the watcher) or onParentTurnEnd/dispose finalizes the entry.
// Key Components: ShadowSessionHostAPI, SubagentHookEvent, readSubagentEvents, createOpencodeShadowSubagentBridge.

import { watch, type FSWatcher } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { AcpToolCallObservation, SubagentSessionBridge } from "../ports"
import { mapToolForDisplay } from "../tool-display"

/**
 * Minimal host surface the bridge needs, structurally typed and
 * feature-detected by the caller so the plugin keeps loading on cores without
 * these APIs (mirrors the toolPart/form detection pattern).
 */
export interface ShadowSessionHostAPI {
  create(input: {
    parentID: string
    title?: string
    metadata?: Record<string, unknown>
  }): Promise<{ id: string }>
  update?(input: { sessionID: string; metadata?: Record<string, unknown> }): Promise<unknown>
  synthetic?(input: {
    sessionID: string
    text: string
    description?: string
    metadata?: Record<string, unknown>
    delivery?: string
    resume?: boolean
  }): Promise<unknown>
}

/** One parsed line of the reporter events journal. */
export interface SubagentHookEvent {
  v?: number
  kind?: string
  toolCallId?: string
  toolName?: string
  role?: string
  typeName?: string
  model?: string
  childConversationId?: string
  conversationId?: string
  recipient?: string
  message?: string
}

/** Reads and parses the events journal; tolerates absent files and partial lines. */
export async function readSubagentEvents(file: string | undefined): Promise<SubagentHookEvent[]> {
  if (file === undefined || file.length === 0) return []
  let content = ""
  try {
    content = await readFile(file, "utf8")
  } catch {
    return []
  }
  const events: SubagentHookEvent[] = []
  for (const line of content.split("\n")) {
    if (line.length === 0) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed !== null && typeof parsed === "object") events.push(parsed as SubagentHookEvent)
    } catch {
      // Partial or malformed line: skip.
    }
  }
  return events
}

/** ACP statuses that settle a tool call. */
const TERMINAL_STATUSES = new Set(["completed", "failed", "error", "cancelled", "canceled"])

/**
 * Feature detection: returns the minimal host session surface the bridge
 * needs (`create` mandatory; `update`/`synthetic` optional accelerators),
 * otherwise undefined so the bridge stays disabled on older cores.
 */
export function detectShadowSessionAPI(session: unknown): ShadowSessionHostAPI | undefined {
  if (!session || typeof session !== "object") return undefined
  const candidate = session as {
    create?: unknown
    update?: unknown
    synthetic?: unknown
  }
  if (typeof candidate.create !== "function") return undefined
  const api: ShadowSessionHostAPI = {
    create: candidate.create as ShadowSessionHostAPI["create"],
  }
  if (typeof candidate.update === "function") {
    api.update = candidate.update as NonNullable<ShadowSessionHostAPI["update"]>
  }
  if (typeof candidate.synthetic === "function") {
    api.synthetic = candidate.synthetic as NonNullable<ShadowSessionHostAPI["synthetic"]>
  }
  return api
}

function statusOf(observation: AcpToolCallObservation): string {
  return (observation.status ?? "in_progress").toLowerCase()
}

function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.has(status)
}

function rawString(rawInput: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = rawInput?.[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

interface ShadowEntry {
  toolCallId: string
  parentSessionID: string
  shadowSessionID: string
  agent: string
  childID?: string
  eventsPath?: string
  launchSettled: boolean
  finished: boolean
  watcher?: FSWatcher
  fallbackTimer?: ReturnType<typeof setInterval>
  scanning: boolean
  rescanRequested: boolean
  childIDReported: boolean
  reportPosted: boolean
}

export interface ShadowSubagentBridgeOptions {
  /** Feature-detected host session API; undefined disables the bridge entirely. */
  sessionApi?: ShadowSessionHostAPI
  /** Master kill switch (acp_subagent_shadow_sessions). */
  enabled?: boolean
  /** Resolves the reporter events journal for the parent OpenCode session. */
  eventsPathFor?: (openCodeSessionID: string) => Promise<string | undefined>
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  /** Low-frequency fallback interval when fs.watch is unavailable (no timeout cap). */
  pollIntervalMs?: number
  /** Short drain window on non-cancelled parent turn end so racing hook writes land. */
  finalDrainMs?: number
}

const DEFAULT_POLL_INTERVAL_MS = 1_000
const DEFAULT_FINAL_DRAIN_MS = 250

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * OpenCode adapter of the `SubagentSessionBridge` port (option 3b).
 *
 * Shadow child sessions are read-only and non-continuable by construction:
 * the bridge never prompts them, and execution stays owned by agy. The
 * bridge is additive to display and narration and never throws.
 */
export function createOpencodeShadowSubagentBridge(
  options: ShadowSubagentBridgeOptions,
): SubagentSessionBridge {
  const {
    sessionApi,
    enabled = true,
    eventsPathFor,
    onDiagnostic = () => {},
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    finalDrainMs = DEFAULT_FINAL_DRAIN_MS,
  } = options
  const diagnostics = (message: string, fields: Record<string, unknown>): void => {
    onDiagnostic("debug", message, fields)
  }
  const shadows = new Map<string, ShadowEntry>()
  const pendingStarts = new Map<string, Promise<ShadowEntry | undefined>>()
  const active = enabled && sessionApi !== undefined
  let disposed = false

  function closeWatcher(entry: ShadowEntry): void {
    const watcher = entry.watcher
    if (watcher === undefined) return
    entry.watcher = undefined
    try {
      watcher.close()
    } catch (error) {
      diagnostics("ACP: shadow subagent watcher close failed", {
        toolCallId: entry.toolCallId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  function stopWatching(entry: ShadowEntry): void {
    closeWatcher(entry)
    if (entry.fallbackTimer !== undefined) {
      clearInterval(entry.fallbackTimer)
      entry.fallbackTimer = undefined
    }
  }

  async function updateMetadata(
    entry: ShadowEntry,
    patch: { state?: string; childID?: string },
  ): Promise<void> {
    if (sessionApi?.update === undefined) return
    const metadata: Record<string, unknown> = {
      source: "subagent",
      external: "agy",
      readOnly: true,
    }
    if (patch.state !== undefined) metadata.state = patch.state
    if (patch.childID !== undefined) metadata.childID = patch.childID
    metadata.agent = entry.agent
    try {
      await sessionApi.update({ sessionID: entry.shadowSessionID, metadata })
    } catch (error) {
      diagnostics("ACP: shadow subagent metadata update failed", {
        shadowSessionID: entry.shadowSessionID,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function postSynthetic(
    sessionID: string,
    text: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    if (sessionApi?.synthetic === undefined) return
    try {
      await sessionApi.synthetic({ sessionID, text, metadata, delivery: "queue", resume: false })
    } catch (error) {
      diagnostics("ACP: shadow subagent notice failed", {
        sessionID,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function runScan(entry: ShadowEntry): Promise<boolean> {
    if (entry.finished || disposed || entry.eventsPath === undefined) return entry.reportPosted
    const events = await readSubagentEvents(entry.eventsPath).catch(() => [])
    if (entry.finished || disposed) return entry.reportPosted

    if (entry.childID === undefined) {
      const post = events.find(
        (event) =>
          event.kind === "post" &&
          event.toolCallId === entry.toolCallId &&
          event.childConversationId !== undefined,
      )
      if (post?.childConversationId !== undefined) {
        entry.childID = post.childConversationId
        if (!entry.childIDReported) {
          entry.childIDReported = true
          // Keep state "running" while the child conversation executes.
          await updateMetadata(entry, { state: "running", childID: entry.childID })
        }
      }
    }

    if (entry.finished || disposed) return entry.reportPosted

    if (entry.childID !== undefined && !entry.reportPosted) {
      const message = events.find(
        (event) =>
          event.toolName === "send_message" &&
          event.conversationId === entry.childID &&
          event.message !== undefined,
      )
      if (message?.message !== undefined) {
        entry.reportPosted = true
        entry.finished = true
        const childID = entry.childID
        stopWatching(entry)
        shadows.delete(entry.toolCallId)
        // Do NOT post a queued synthetic notice into entry.parentSessionID: agy
        // already delivers its own completion notice to the parent session, and
        // OpenCode drains queued inbox items as new parent turns after idle/cancel,
        // causing duplicate turns and unnecessary quota burn.
        await postSynthetic(entry.shadowSessionID, message.message, {
          source: "subagent",
          agent: entry.agent,
          state: "completed",
          childID,
        })
        await updateMetadata(entry, { state: "completed", childID })
        return true
      }
    }

    return false
  }

  function scheduleScan(entry: ShadowEntry): void {
    if (entry.finished || disposed) return
    if (entry.scanning) {
      entry.rescanRequested = true
      return
    }
    entry.scanning = true
    void (async () => {
      try {
        do {
          entry.rescanRequested = false
          await runScan(entry)
        } while (entry.rescanRequested && !entry.finished && !disposed)
      } catch (error) {
        diagnostics("ACP: shadow subagent event scan failed", {
          parentSessionID: entry.parentSessionID,
          toolCallId: entry.toolCallId,
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        entry.scanning = false
      }
    })()
  }

  function startFallbackTimer(entry: ShadowEntry): void {
    if (entry.finished || disposed || entry.fallbackTimer !== undefined) return
    const timer = setInterval(() => {
      scheduleScan(entry)
    }, pollIntervalMs)
    timer.unref?.()
    entry.fallbackTimer = timer
  }

  function attachWatcher(entry: ShadowEntry): void {
    if (entry.finished || disposed || entry.eventsPath === undefined) return
    try {
      // Watch the parent directory (non-recursive, unref'd) because
      // events.jsonl may not exist yet or may be atomically rewritten.
      const watcher = watch(dirname(entry.eventsPath), { persistent: false }, () => {
        scheduleScan(entry)
      })
      watcher.on("error", (error) => {
        diagnostics("ACP: shadow subagent watcher error; falling back to timer", {
          parentSessionID: entry.parentSessionID,
          toolCallId: entry.toolCallId,
          error: error instanceof Error ? error.message : String(error),
        })
        if (entry.watcher === watcher) closeWatcher(entry)
        if (!entry.finished && !disposed) startFallbackTimer(entry)
      })
      entry.watcher = watcher
    } catch (error) {
      diagnostics("ACP: shadow subagent fs.watch unavailable; falling back to timer", {
        parentSessionID: entry.parentSessionID,
        toolCallId: entry.toolCallId,
        error: error instanceof Error ? error.message : String(error),
      })
      startFallbackTimer(entry)
    }
    // Immediate scan after attaching so pre-existing events are never missed.
    scheduleScan(entry)
  }

  async function handleStart(
    toolCallId: string,
    observation: AcpToolCallObservation,
    parentSessionID: string,
  ): Promise<ShadowEntry | undefined> {
    if (disposed) return undefined
    const existing = shadows.get(toolCallId)
    if (existing !== undefined) return existing
    const inFlight = pendingStarts.get(toolCallId)
    if (inFlight !== undefined) return inFlight

    const promise = (async (): Promise<ShadowEntry | undefined> => {
      const typeName = rawString(observation.rawInput, "TypeName") ?? "self"
      const role = rawString(observation.rawInput, "Role")
      const title = clip(role !== undefined ? `${typeName} subagent: ${role}` : `${typeName} subagent`, 80)
      try {
        const created = await sessionApi!.create({
          parentID: parentSessionID,
          title,
          metadata: { source: "subagent", agent: typeName, state: "running", external: "agy", readOnly: true },
        })
        if (disposed) return undefined
        const entry: ShadowEntry = {
          toolCallId,
          parentSessionID,
          shadowSessionID: created.id,
          agent: typeName,
          launchSettled: false,
          finished: false,
          scanning: false,
          rescanRequested: false,
          childIDReported: false,
          reportPosted: false,
        }
        shadows.set(toolCallId, entry)
        return entry
      } catch (error) {
        diagnostics("ACP: shadow subagent session creation failed", {
          parentSessionID,
          toolCallId,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      } finally {
        pendingStarts.delete(toolCallId)
      }
    })()

    pendingStarts.set(toolCallId, promise)
    return promise
  }

  async function handleTerminal(
    toolCallId: string,
    observation: AcpToolCallObservation,
    parentSessionID: string,
    status: string,
  ): Promise<void> {
    if (disposed) return
    const failed = status !== "completed"
    const pending = pendingStarts.get(toolCallId)
    if (pending !== undefined) await pending
    if (disposed) return

    let entry = shadows.get(toolCallId)
    if (entry === undefined) {
      // A first observation can already be terminal; make sure the shadow
      // session exists before settling it (mirrors the tool-part gateway).
      entry = await handleStart(toolCallId, observation, parentSessionID)
      if (entry === undefined || disposed) return
    }
    if (entry.launchSettled || entry.finished) return
    entry.launchSettled = true

    if (failed) {
      entry.finished = true
      stopWatching(entry)
      shadows.delete(toolCallId)
      const state = status === "cancelled" || status === "canceled" ? "cancelled" : "failed"
      await updateMetadata(entry, { state })
      return
    }

    const eventsPath = await eventsPathFor?.(entry.parentSessionID).catch(() => undefined)
    if (entry.finished || disposed) return
    if (eventsPath === undefined) {
      entry.finished = true
      stopWatching(entry)
      shadows.delete(toolCallId)
      await updateMetadata(entry, { state: "completed" })
      return
    }

    // Keep state "running" while watching for child post and send_message events.
    entry.eventsPath = eventsPath
    attachWatcher(entry)
  }

  async function finalizeEntryOnParentTurnEnd(
    entry: ShadowEntry,
    outcome: "completed" | "cancelled" | "failed",
  ): Promise<void> {
    if (entry.finished || disposed) return
    if (entry.eventsPath === undefined && eventsPathFor !== undefined) {
      entry.eventsPath = await eventsPathFor(entry.parentSessionID).catch(() => undefined)
    }
    if (entry.finished || disposed) return

    if (entry.eventsPath !== undefined) {
      const landed = await runScan(entry)
      if (landed || entry.finished || disposed) return
      if (outcome !== "cancelled" && finalDrainMs > 0) {
        await sleep(finalDrainMs)
        if (entry.finished || disposed) return
        const drained = await runScan(entry)
        if (drained || entry.finished || disposed) return
      }
    }

    if (entry.finished || disposed) return
    entry.finished = true
    stopWatching(entry)
    shadows.delete(entry.toolCallId)
    const state = outcome === "cancelled" ? "cancelled" : outcome === "failed" ? "failed" : "completed"
    await updateMetadata(entry, {
      state,
      ...(entry.childID !== undefined ? { childID: entry.childID } : {}),
    })
  }

  return {
    record(observation, meta) {
      if (!active || disposed) return
      const parentSessionID = meta.openCodeSessionID
      if (parentSessionID.length === 0) return
      const name = observation.name ?? observation.title
      const spec = mapToolForDisplay(name ?? "")
      if (spec.name !== "subagent") return
      const toolCallId = observation.toolCallId
      if (toolCallId.length === 0) return
      const status = statusOf(observation)
      if (isTerminal(status)) {
        void handleTerminal(toolCallId, observation, parentSessionID, status).catch((error: unknown) => {
          diagnostics("ACP: shadow subagent settle failed", {
            parentSessionID,
            toolCallId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
        return
      }
      void handleStart(toolCallId, observation, parentSessionID).catch((error: unknown) => {
        diagnostics("ACP: shadow subagent start failed", {
          parentSessionID,
          toolCallId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    },
    onParentTurnEnd({ openCodeSessionID, outcome }) {
      if (!active || disposed || openCodeSessionID.length === 0) return
      const matching = [...shadows.values()].filter(
        (entry) => entry.parentSessionID === openCodeSessionID && !entry.finished,
      )
      for (const entry of matching) {
        void finalizeEntryOnParentTurnEnd(entry, outcome).catch((error: unknown) => {
          diagnostics("ACP: shadow subagent parent-turn-end finalize failed", {
            parentSessionID: openCodeSessionID,
            toolCallId: entry.toolCallId,
            outcome,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of shadows.values()) {
        entry.finished = true
        stopWatching(entry)
      }
      shadows.clear()
      pendingStarts.clear()
    },
  }
}
