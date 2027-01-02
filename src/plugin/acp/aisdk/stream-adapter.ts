// Purpose: Translate ACP turn updates and outcomes into `LanguageModelV3StreamPart` events on a `ReadableStream`.
// Data & Logic Flow: `onUpdate` consumes AcpUpdate notifications (text/thought/tool_call/usage); the adapter emits lazy text/reasoning blocks and native providerExecuted tool parts; `onTurnDone`/`fail` close the stream; `emitRoundTripToolCalls`/`attachNextStream` support the suspended round-trip bridge without resetting turn state.
// Key Components: ACP_TOOL_PROVIDER_METADATA, ZERO_V3_USAGE, AcpV3StreamAdapterOptions, AcpV3StreamAdapter.

import { toolFailureStatus, type AcpToolNarrationMode } from "../dialect"
import type { BridgedCallTracker } from "../../expose/host-server"
import type { AcpToolCallObservation, AcpToolContentBlock } from "../ports"
import type { AcpTurnResult, AcpUpdate, AcpUsageTokens } from "../types"
import type { VerifiedWindow } from "../verified-window"
import { ROUND_TRIP_MAX_BUFFERED_UPDATES } from "./round-trip-coordinator"
import type {
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
  SharedV3ProviderMetadata,
} from "@ai-sdk/provider"
import {
  buildDiffMetadata,
  extractDiffs,
  extractTextContent,
  formatStructuredToolFailure,
  formatStructuredToolNarration,
  formatTodoOutput,
  hasIdentityFields,
  mapToolForDisplay,
  normalizeTodoInput,
  redactInput,
  resolveToolNarrationIdentity,
  type NativeToolSpec,
  type ResolvedToolNarrationIdentity,
} from "../tool-display"
import { acpBaseModelWindow, ACP_FALLBACK_WINDOW } from "../model-windows"
import {
  clampOccupancyPromptTokens,
  diffStepUsage,
  hasUsageAdvanced,
  resolveTurnUsage,
  type ResolvedTurnUsage,
  type TurnOccupancy,
} from "../turn-usage"

/** Provider metadata tag on every plugin-emitted providerExecuted stream part, used by the global #57044 sanitizer. */
export const ACP_TOOL_PROVIDER_METADATA: SharedV3ProviderMetadata = { antigravity: { acpTool: true } }

/** Zero occupancy-derived usage emitted when a step closes with finishReason "tool-calls" for the round-trip bridge. */
export const ZERO_V3_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

/** MCP server name used by the local opencode-tools round-trip bridge. */
const BRIDGED_MCP_SERVER_NAME = "opencode-tools"

/** ACP tool-call statuses that map to a terminal tool result. */
const TERMINAL_STATUSES = new Set(["completed", "failed", "error", "cancelled", "canceled"])

/** ACP tool-call statuses that map to an error result. */
const ERROR_STATUSES = new Set(["failed", "error", "cancelled", "canceled"])

export interface AcpV3StreamAdapterOptions {
  modelId: string
  promptEstimateTokens: number
  displayMode: "native" | "narration"
  toolNarration?: AcpToolNarrationMode
  isCompaction?: boolean
  sessionID?: string
  bridgedCalls?: BridgedCallTracker
  onVerifiedWindow?: (modelId: string, window: VerifiedWindow) => void
  onCancel?: () => void
}

interface ToolCallState {
  name: string
  spec: NativeToolSpec
  inputStarted: boolean
  rawInput?: Record<string, unknown>
  bridgedInnerToolName?: string
}

type TextBlock = { readonly id: string }
type ReasoningBlock = { readonly id: string }

export class AcpV3StreamAdapter {
  private readonly modelId: string
  private readonly promptEstimateTokens: number
  private readonly displayMode: "native" | "narration"
  private readonly toolNarration: AcpToolNarrationMode
  private readonly isCompaction: boolean
  private readonly sessionID: string
  private readonly bridgedCalls: BridgedCallTracker | undefined
  private readonly onVerifiedWindow: ((modelId: string, window: VerifiedWindow) => void) | undefined
  private readonly onCancel: (() => void) | undefined

  private controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | null = null
  private streamInstance: ReadableStream<LanguageModelV3StreamPart> | null = null
  private closed = false
  private closingForRoundTrip = false
  private started = false
  private promptWritten = false
  private finished = false

  private textBlockId: string | null = null
  private reasoningBlockId: string | null = null
  private textCounter = 0
  private reasoningCounter = 0

  private toolCalls = new Map<string, ToolCallState>()
  private narrationIdentities = new Map<string, ResolvedToolNarrationIdentity>()
  private narrationSeenKeys = new Set<string>()
  private narrationFullTransitions = new Set<string>()
  private narrationReportedFailures = new Set<string>()

  private lastCumulativeTurnUsage: AcpUsageTokens | undefined
  private prevCumulativeTurnUsage: AcpUsageTokens | undefined
  private peakOccupancy: TurnOccupancy = { used: 0, size: 0 }

  private bufferedParts: LanguageModelV3StreamPart[] = []

  constructor(options: AcpV3StreamAdapterOptions) {
    this.modelId = options.modelId
    this.promptEstimateTokens = options.promptEstimateTokens
    this.displayMode = options.displayMode
    this.toolNarration = options.toolNarration ?? "summary"
    this.isCompaction = options.isCompaction === true
    this.sessionID = options.sessionID ?? ""
    this.bridgedCalls = options.bridgedCalls
    this.onVerifiedWindow = options.onVerifiedWindow
    this.onCancel = options.onCancel
  }

  start(): void {
    this.started = true
  }

  markPromptWritten(): void {
    this.promptWritten = true
  }

  stream(): ReadableStream<LanguageModelV3StreamPart> {
    if (this.streamInstance !== null) return this.streamInstance
    this.streamInstance = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        const ctrl = controller as ReadableStreamDefaultController<LanguageModelV3StreamPart>
        this.controller = ctrl
        for (const part of this.bufferedParts) {
          ctrl.enqueue(part)
        }
        this.bufferedParts = []
      },
      cancel: () => this.cancel(),
    })
    return this.streamInstance
  }

  /** Enqueues a part into the current controller, or buffers it while no controller is attached (round-trip suspension). */
  private emit(part: LanguageModelV3StreamPart): void {
    if (this.closed && !this.closingForRoundTrip) return
    const controller = this.controller
    if (controller !== null) {
      controller.enqueue(part)
    } else {
      // Bounded FIFO cap for updates emitted while the step stream is suspended
      // (round-trip bridge): drop the oldest buffered part when full.
      if (this.bufferedParts.length >= ROUND_TRIP_MAX_BUFFERED_UPDATES) {
        this.bufferedParts.shift()
      }
      this.bufferedParts.push(part)
    }
  }

  private closeStream(): void {
    if (this.controller === null) return
    this.closed = true
    const controller = this.controller
    this.controller = null
    controller.close()
  }

  private closeOpenBlocks(): void {
    if (this.textBlockId !== null) {
      const id = this.textBlockId
      this.textBlockId = null
      this.emit({ type: "text-end", id })
    }
    if (this.reasoningBlockId !== null) {
      const id = this.reasoningBlockId
      this.reasoningBlockId = null
      this.emit({ type: "reasoning-end", id })
    }
  }

  private writeTextDelta(text: string): void {
    if (this.reasoningBlockId !== null) {
      const id = this.reasoningBlockId
      this.reasoningBlockId = null
      this.emit({ type: "reasoning-end", id })
    }
    if (this.textBlockId === null) {
      this.textBlockId = `text-${this.textCounter}`
      this.textCounter += 1
      this.emit({ type: "text-start", id: this.textBlockId })
    }
    this.emit({ type: "text-delta", id: this.textBlockId, delta: text })
  }

  private writeReasoningDelta(text: string): void {
    if (this.textBlockId !== null) {
      const id = this.textBlockId
      this.textBlockId = null
      this.emit({ type: "text-end", id })
    }
    if (this.reasoningBlockId === null) {
      this.reasoningBlockId = `reasoning-${this.reasoningCounter}`
      this.reasoningCounter += 1
      this.emit({ type: "reasoning-start", id: this.reasoningBlockId })
    }
    this.emit({ type: "reasoning-delta", id: this.reasoningBlockId, delta: text })
  }

  onUpdate(u: AcpUpdate): void {
    if (this.closed && !this.closingForRoundTrip) return
    const kind = String(u.update["sessionUpdate"] ?? "")
    switch (kind) {
      case "agent_message_chunk": {
        const block = asTextBlock(u.update["content"])
        if (block !== undefined) this.writeTextDelta(block.text)
        return
      }
      case "agent_thought_chunk": {
        const block = asTextBlock(u.update["content"])
        if (block !== undefined) this.writeReasoningDelta(block.text)
        return
      }
      case "tool_call":
      case "tool_call_update": {
        this.handleToolObservation(buildObservation(u.update))
        return
      }
      case "usage_update": {
        this.handleUsageUpdate(u.update)
        return
      }
      default:
        return
    }
  }

  private handleUsageUpdate(update: Record<string, unknown>): void {
    const metaUsage = extractMetaUsage(update)
    if (metaUsage !== undefined) {
      if (
        this.lastCumulativeTurnUsage === undefined ||
        hasUsageAdvanced(metaUsage, this.lastCumulativeTurnUsage)
      ) {
        this.prevCumulativeTurnUsage = this.lastCumulativeTurnUsage
        this.lastCumulativeTurnUsage = metaUsage
      }
    }
    const used = asNumber(update["used"])
    const size = asNumber(update["size"])
    if (used !== undefined) this.peakOccupancy.used = Math.max(this.peakOccupancy.used, used)
    if (size !== undefined) this.peakOccupancy.size = Math.max(this.peakOccupancy.size, size)
  }

  private handleToolObservation(observation: AcpToolCallObservation): void {
    const callId = observation.toolCallId
    if (callId.length === 0) return

    const native = !this.isCompaction && this.displayMode === "native"
    if (!native) {
      this.handleToolNarration(observation)
      return
    }

    // Review Focus #1: on first observation resolve + lock the canonical tool
    // name so sparse/mutated updates never change toolName mid-call.
    let state = this.toolCalls.get(callId)
    let name: string
    let spec: NativeToolSpec
    if (state === undefined) {
      spec = mapToolForDisplay(observation.name ?? "tool", observation.kind)
      name = spec.name
      state = { name, spec, inputStarted: false }
      this.toolCalls.set(callId, state)
    } else {
      name = state.name
      spec = state.spec
    }

    if (observation.rawInput !== undefined) {
      state.rawInput = observation.rawInput
    }
    const effectiveRawInput = observation.rawInput ?? state.rawInput

    const status = (observation.status ?? "in_progress").toLowerCase()
    const isTerminal = TERMINAL_STATUSES.has(status)

    const frameBridged = this.isBridgedCall(observation)
    if (frameBridged) {
      const parsedInner = readStringField(observation.rawInput, "ToolName", "tool")
      if (parsedInner.length > 0) state.bridgedInnerToolName = parsedInner
    }
    const bridged = frameBridged || state.bridgedInnerToolName !== undefined
    const innerToolName = state.bridgedInnerToolName ?? ""

    // Bridged opencode-tools calls are rendered as native cards by the host
    // bridge; suppress the wrapper card unless this is a pre-bridge terminal
    // failure the bridge never handled. Non-terminal bridged frames suppress
    // the card entirely.
    if (bridged) {
      if (isTerminal) {
        const handled =
          innerToolName.length > 0 &&
          this.bridgedCalls !== undefined &&
          this.bridgedCalls.consumeHandled(this.sessionID, innerToolName) === true
        if (handled) {
          this.toolCalls.delete(callId)
          return
        }
        // Pre-bridge failure: surface normally below.
      } else {
        return
      }
    }

    this.closeOpenBlocks()

    if (!state.inputStarted) {
      this.emit({
        type: "tool-input-start",
        id: callId,
        toolName: name,
        providerExecuted: true,
        providerMetadata: ACP_TOOL_PROVIDER_METADATA,
      })
      state.inputStarted = true
    }

    if (isTerminal) {
      this.emit({ type: "tool-input-end", id: callId })
      const redacted = redactInput(effectiveRawInput, spec.inputFields)
      this.emit({
        type: "tool-call",
        toolCallId: callId,
        toolName: name,
        input: JSON.stringify(redacted ?? {}),
        providerExecuted: true,
        providerMetadata: ACP_TOOL_PROVIDER_METADATA,
      })
      const effectiveObs: AcpToolCallObservation =
        effectiveRawInput !== undefined && observation.rawInput === undefined
          ? { ...observation, rawInput: effectiveRawInput }
          : observation
      const { result, isError } = this.formatToolResult(effectiveObs, spec)
      this.emit({
        type: "tool-result",
        toolCallId: callId,
        toolName: name,
        result,
        isError,
        providerMetadata: ACP_TOOL_PROVIDER_METADATA,
      })
      this.toolCalls.delete(callId)
    }
  }

  private formatToolResult(observation: AcpToolCallObservation, spec: NativeToolSpec): {
    result: string
    isError: boolean
  } {
    const isError = ERROR_STATUSES.has((observation.status ?? "").toLowerCase())
    if (spec.diff === true) {
      const diffMetadata = buildDiffMetadata(observation)
      if (diffMetadata !== undefined && diffMetadata.files.length > 0) {
        return { result: diffMetadata.files.map((file) => file.patch).join("\n\n"), isError }
      }
      const diffs = extractDiffs(observation.content)
      if (diffs !== undefined && diffs.length > 0) {
        return { result: diffs.join("\n\n"), isError }
      }
    }
    if (spec.todo === true) {
      const redacted = redactInput(observation.rawInput, spec.inputFields)
      const normalized = normalizeTodoInput(redacted)
      if (normalized !== undefined) {
        return { result: formatTodoOutput(normalized.todos), isError }
      }
    }
    const texts = extractTextContent(observation.content)
    if (texts.length > 0) {
      return { result: texts.join("\n"), isError }
    }
    const status = observation.status ?? ""
    const title = observation.title ?? ""
    return { result: title.length > 0 ? title : (status.length > 0 ? status : "ok"), isError }
  }

  private handleToolNarration(observation: AcpToolCallObservation): void {
    if (this.isCompaction || this.toolNarration === "off") return
    const callId = observation.toolCallId
    if (callId.length === 0) return

    const prior = this.narrationIdentities.get(callId)
    const resolved = prior && !hasIdentityFields(observation) ? prior : resolveToolNarrationIdentity(observation)
    this.narrationIdentities.set(callId, resolved)

    const statusStr = observation.status ?? ""
    const isFailure = toolFailureStatus(statusStr)

    if (this.toolNarration === "full") {
      // Dedup strictly per (call, status) so two distinct calls sharing a
      // title are never dropped (Review Focus #1).
      const transitionKey = `${callId}\0${statusStr}`
      if (this.narrationFullTransitions.has(transitionKey)) return
      this.narrationFullTransitions.add(transitionKey)
      const line = formatStructuredToolNarration(observation, "full", resolved)
      if (line !== undefined) this.writeTextDelta(`${line}\n`)
      return
    }

    // summary mode: one narration line per tool call, plus a failure line on
    // terminal failure if not yet reported.
    if (this.narrationSeenKeys.has(callId)) {
      if (isFailure && !this.narrationReportedFailures.has(callId)) {
        this.narrationReportedFailures.add(callId)
        const failure = formatStructuredToolFailure(observation, resolved)
        if (failure) this.writeTextDelta(`${failure}\n`)
      }
      return
    }
    this.narrationSeenKeys.add(callId)
    if (isFailure) {
      this.narrationReportedFailures.add(callId)
      const failure = formatStructuredToolFailure(observation, resolved)
      if (failure) this.writeTextDelta(`${failure}\n`)
    } else {
      const line = formatStructuredToolNarration(observation, "summary", resolved)
      if (line) this.writeTextDelta(`${line}\n`)
    }
  }

  private isBridgedCall(observation: AcpToolCallObservation): boolean {
    if (observation.name !== "call_mcp_tool") return false
    return readStringField(observation.rawInput, "ServerName", "server") === BRIDGED_MCP_SERVER_NAME
  }

  emitRoundTripToolCalls(calls: ReadonlyArray<{ toolCallId: string; toolName: string; input: unknown }>): void {
    if (this.finished || this.closed) return
    this.closeOpenBlocks()
    for (const call of calls) {
      this.emit({
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: JSON.stringify(call.input ?? {}),
        providerExecuted: false,
      })
    }
    this.closingForRoundTrip = true
    this.emit({
      type: "finish",
      usage: ZERO_V3_USAGE,
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
    })
    this.closeStream()
    // Turn state is kept alive for resumption via attachNextStream().
  }

  attachNextStream(): ReadableStream<LanguageModelV3StreamPart> {
    this.closingForRoundTrip = false
    this.closed = false
    this.controller = null
    this.streamInstance = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        const ctrl = controller as ReadableStreamDefaultController<LanguageModelV3StreamPart>
        this.controller = ctrl
        for (const part of this.bufferedParts) {
          ctrl.enqueue(part)
        }
        this.bufferedParts = []
      },
      cancel: () => this.cancel(),
    })
    return this.streamInstance
  }

  onTurnDone(result: AcpTurnResult): void {
    if (this.finished) return

    // Auto-close any still-open tool-input-start with a synthetic terminal
    // tool-call/tool-result (isError: true when cancelled or incomplete).
    for (const [callId, state] of this.toolCalls) {
      if (state.inputStarted) {
        this.emit({ type: "tool-input-end", id: callId })
      }
      this.emit({
        type: "tool-call",
        toolCallId: callId,
        toolName: state.name,
        input: JSON.stringify({}),
        providerExecuted: true,
        providerMetadata: ACP_TOOL_PROVIDER_METADATA,
      })
      this.emit({
        type: "tool-result",
        toolCallId: callId,
        toolName: state.name,
        result: "ok",
        isError: true,
        providerMetadata: ACP_TOOL_PROVIDER_METADATA,
      })
    }
    this.toolCalls.clear()

    this.closeOpenBlocks()

    let lastStepUsage: AcpUsageTokens | undefined
    const lastCumulative = this.lastCumulativeTurnUsage
    if (lastCumulative !== undefined) {
      const prevCumulative = this.prevCumulativeTurnUsage
      if (
        prevCumulative !== undefined &&
        hasUsageAdvanced(lastCumulative, prevCumulative)
      ) {
        lastStepUsage = diffStepUsage(lastCumulative, prevCumulative)
      } else {
        lastStepUsage = lastCumulative
      }
    }
    const resolved = resolveTurnUsage({
      modelId: this.modelId,
      usage: result.usage ?? this.lastCumulativeTurnUsage,
      occupancy: this.peakOccupancy,
      promptEstimateTokens: this.promptEstimateTokens,
      lastStepUsage,
    })
    const usage: LanguageModelV3Usage = {
      inputTokens: {
        total: resolved.promptTokens,
        noCache: resolved.promptTokens - resolved.cachedContentTokens,
        cacheRead: resolved.cachedContentTokens,
        cacheWrite: 0,
      },
      outputTokens: {
        total: resolved.outputTokens + resolved.thoughtTokens,
        text: resolved.outputTokens,
        reasoning: resolved.thoughtTokens,
      },
    }

    const finishReason: LanguageModelV3FinishReason = {
      unified: toUnifiedFinishReason(result.stopReason),
      raw: result.stopReason,
    }

    if (!this.isCompaction && this.onVerifiedWindow !== undefined) {
      const windowSize = acpBaseModelWindow(this.modelId)?.context ?? ACP_FALLBACK_WINDOW.context
      this.onVerifiedWindow(this.modelId, { used: this.peakOccupancy.used, size: windowSize })
    }

    this.emit({ type: "finish", usage, finishReason })
    this.finished = true
    this.closeStream()
  }

  fail(error: unknown): void {
    if (this.finished || (this.closed && !this.closingForRoundTrip)) return
    this.closeOpenBlocks()
    this.emit({ type: "error", error })
    this.finished = true
    this.closeStream()
  }

  cancel(): void {
    if (this.closed) return
    if (!this.closingForRoundTrip) {
      this.onCancel?.()
    }
    this.closed = true
    this.controller = null
  }
}

function asTextBlock(value: unknown): { text: string } | undefined {
  if (value === null || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  if (typeof record.text === "string") return { text: record.text }
  return undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function readStringField(input: Record<string, unknown> | undefined, ...keys: readonly string[]): string {
  if (!input) return ""
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue
    const value = input[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return ""
}

function buildObservation(update: Record<string, unknown>): AcpToolCallObservation {
  const observation: AcpToolCallObservation = { toolCallId: "" }
  const toolCallId = update["toolCallId"]
  const id = update["id"]
  const toolCallIdStr =
    typeof toolCallId === "string" && toolCallId.length > 0
      ? toolCallId
      : typeof id === "string" && id.length > 0
        ? id
        : ""
  observation.toolCallId = toolCallIdStr
  const name = update["name"]
  if (typeof name === "string") observation.name = name
  const kind = update["kind"]
  if (typeof kind === "string") observation.kind = kind
  const title = update["title"]
  if (typeof title === "string") observation.title = title
  const status = update["status"]
  if (typeof status === "string") observation.status = status
  const rawInput = update["rawInput"]
  if (rawInput !== null && typeof rawInput === "object") {
    observation.rawInput = rawInput as Record<string, unknown>
  }
  const content = update["content"]
  if (Array.isArray(content)) {
    const chunks: AcpToolCallObservation["content"] = []
    for (const chunk of content) {
      const mapped = mapToolContentBlock(chunk)
      if (mapped === undefined) continue
      const nested = mapToolContentBlock((chunk as { content?: unknown }).content)
      chunks.push(nested === undefined ? mapped : { ...mapped, content: nested })
    }
    observation.content = chunks
  }
  const rawOutput = update["rawOutput"] !== undefined ? update["rawOutput"] : update["output"]
  if (rawOutput !== undefined) observation.rawOutput = rawOutput
  return observation
}

function mapToolContentBlock(value: unknown): AcpToolContentBlock | undefined {
  if (value === null || typeof value !== "object") return undefined
  const raw = value as Record<string, unknown>
  const type = typeof raw.type === "string" ? raw.type : ""
  if (type === "text" && typeof raw.text === "string") return { type: "text", text: raw.text }
  if (type === "diff") {
    const block: { type: string; text?: string; path?: string; oldText?: string; newText?: string } = { type: "diff" }
    if (typeof raw.path === "string") block.path = raw.path
    if (typeof raw.oldText === "string") block.oldText = raw.oldText
    if (typeof raw.newText === "string") block.newText = raw.newText
    return block
  }
  return undefined
}

function extractMetaUsage(update: Record<string, unknown>): AcpUsageTokens | undefined {
  const meta = update["_meta"]
  if (meta === null || typeof meta !== "object") return undefined
  const antigravity = (meta as Record<string, unknown>)["antigravity"]
  if (antigravity === null || typeof antigravity !== "object") return undefined
  const raw = (antigravity as Record<string, unknown>)["turnUsage"]
  if (raw === null || typeof raw !== "object") return undefined
  const record = raw as Record<string, unknown>
  const asNum = (key: string): number | undefined => {
    const value = record[key]
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
  }
  const inputTokens = asNum("inputTokens")
  const outputTokens = asNum("outputTokens")
  const thoughtTokens = asNum("thoughtTokens")
  const cachedReadTokens = asNum("cachedReadTokens")
  const cachedWriteTokens = asNum("cachedWriteTokens")
  const totalTokens = asNum("totalTokens")
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    thoughtTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    thoughtTokens: thoughtTokens ?? 0,
    cachedReadTokens: cachedReadTokens ?? 0,
    cachedWriteTokens: cachedWriteTokens ?? 0,
    totalTokens: totalTokens ?? 0,
  }
}

function toUnifiedFinishReason(stopReason: string): LanguageModelV3FinishReason["unified"] {
  const s = stopReason.toLowerCase()
  if (s === "tool_calls" || s.includes("tool-call") || s.includes("tool_call")) return "tool-calls"
  if (s === "error" || s.includes("error") || s.includes("failed") || s.includes("failure")) return "error"
  if (s === "length" || s.includes("length")) return "length"
  if (s === "content-filter" || s.includes("content-filter")) return "content-filter"
  return "stop"
}
