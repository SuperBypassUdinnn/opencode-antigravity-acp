// Purpose: Pure surgical history sanitizer for anomalyco/opencode#57044: on provider switches and auxiliary requests, converts Antigravity-originated `providerExecuted: true` tool parts into bounded `[Previous tool: ...]` text summaries so foreign providers (Anthropic, OpenAI, Google) never receive plugin tool parts they cannot interpret, while foreign native server tools (e.g. Anthropic `web_search`) stay untouched.
// Data & Logic Flow: zero-cost scan for any `providerExecuted === true` part -> index matching tool-call/tool-result parts by call id -> replace sanitized tool-calls with text parts in place -> strip matching tool-results from `role: "tool"` messages and drop emptied ones.
// Key Components: SanitizeHistoryOptions, SanitizeHistoryResult, sanitizeProviderExecutedHistory.

import { mapToolForDisplay, redactInput } from "../tool-display"

export interface SanitizeHistoryOptions {
  readonly targetProviderID: string
  readonly acpProviderID: string
  readonly kind: "primary" | "compaction" | "title" | "generate"
}

export interface SanitizeHistoryResult {
  readonly mutated: boolean
  readonly sanitizedCalls: number
  readonly removedEmptyToolMessages: number
}

/** Canonical ACP tool family names the plugin emits as `providerExecuted` parts: the `mapToolForDisplay` table plus raw agy aliases. */
const ACP_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "shell",
  "grep",
  "glob",
  "websearch",
  "webfetch",
  "subagent",
  "manage_subagents",
  "define_subagent",
  "send_message",
  "manage_task",
  "schedule",
  "run_workflow",
  "swarm",
  "question",
  "todowrite",
  "call_mcp_tool",
  "list_resources",
  "read_resource",
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
  "invoke_subagent",
  "ask_question",
  "update_steps",
  "search_web",
  "web_search",
])

/** Brief redacted input is bounded to this many characters. */
const MAX_BRIEF_CHARS = 120

/** Truncated tool output is bounded to this many characters. */
const MAX_OUTPUT_CHARS = 300

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function getString(part: Record<string, unknown>, key: string): string | undefined {
  const value = part[key]
  return typeof value === "string" ? value : undefined
}

function getCallId(part: Record<string, unknown>): string | undefined {
  const id = part.id
  if (typeof id === "string" && id.length > 0) return id
  const toolCallId = part.toolCallId
  if (typeof toolCallId === "string" && toolCallId.length > 0) return toolCallId
  return undefined
}

function hasAntigravityAcpTool(metadata: unknown): boolean {
  const providerMetadata = isRecord(metadata) ? metadata : undefined
  const antigravity = providerMetadata !== undefined ? providerMetadata.antigravity : undefined
  return isRecord(antigravity) && antigravity.acpTool === true
}

function hasForeignProviderKeys(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false
  for (const key of Object.keys(metadata)) {
    if (key !== "antigravity") return true
  }
  return false
}

/** True only for plugin-originated or canonical untagged ACP tool parts that may be summarised; foreign native server tools are never touched. */
function isSanitizableProviderExecutedPart(part: Record<string, unknown>): boolean {
  if (part.type !== "tool-call" && part.type !== "tool-result") return false
  if (part.providerExecuted !== true) return false
  if (hasAntigravityAcpTool(part.providerMetadata) || hasAntigravityAcpTool(part.native)) return true
  if (hasForeignProviderKeys(part.providerMetadata) || hasForeignProviderKeys(part.native)) return false
  const name = getString(part, "name") ?? getString(part, "toolName")
  return name !== undefined && ACP_TOOL_NAMES.has(name)
}

function boundChars(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

function toJsonString(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return "[unserializable arguments]"
  }
}

function redactedInputBrief(part: Record<string, unknown>): string {
  const name = getString(part, "name") ?? getString(part, "toolName") ?? "tool"
  const spec = mapToolForDisplay(name, typeof part.kind === "string" ? part.kind : undefined)
  const input = isRecord(part.input) ? part.input : undefined
  const redacted = redactInput(input, spec.inputFields)
  return boundChars(toJsonString(redacted ?? {}), MAX_BRIEF_CHARS)
}

interface IndexedToolResult {
  readonly output: string | undefined
  readonly isError: boolean
}

function indexToolResult(part: Record<string, unknown>): IndexedToolResult {
  const result = part.result
  if (isRecord(result)) {
    const type = result.type
    const value = result.value
    if (type === "text") {
      return { output: typeof value === "string" ? value : toJsonString(value), isError: false }
    }
    if (type === "json") {
      return { output: toJsonString(value), isError: false }
    }
    if (type === "error") {
      return { output: typeof value === "string" ? value : toJsonString(value), isError: true }
    }
    if (type === "content" && Array.isArray(value)) {
      const texts: string[] = []
      for (const chunk of value) {
        if (isRecord(chunk) && chunk.type === "text" && typeof chunk.text === "string") {
          texts.push(chunk.text)
        }
      }
      if (texts.length > 0) {
        return { output: texts.join("\n"), isError: false }
      }
    }
  }
  if (part.isError === true) {
    const output = part.output
    return { output: typeof output === "string" ? output : toJsonString(output), isError: true }
  }
  const output = part.output
  if (typeof output === "string") {
    return { output, isError: false }
  }
  if (isRecord(output) || Array.isArray(output)) {
    return { output: toJsonString(output), isError: false }
  }
  return { output: undefined, isError: false }
}

function buildSummary(part: Record<string, unknown>, indexed: IndexedToolResult | undefined): string {
  const name = getString(part, "name") ?? getString(part, "toolName") ?? "tool"
  const canonical = mapToolForDisplay(name, typeof part.kind === "string" ? part.kind : undefined).name
  const brief = redactedInputBrief(part)
  if (indexed === undefined || indexed.output === undefined) {
    return `[Previous tool: ${canonical}(${brief}) -> completed]`
  }
  const status = indexed.isError === true ? "error" : "completed"
  return `[Previous tool: ${canonical}(${brief}) -> ${status}: ${boundChars(indexed.output, MAX_OUTPUT_CHARS)}]`
}

export function sanitizeProviderExecutedHistory(
  messages: Array<Record<string, unknown>>,
  opts: SanitizeHistoryOptions,
): SanitizeHistoryResult {
  // Antigravity-to-Antigravity primary turns keep their own providerExecuted parts: nothing to sanitise.
  if (opts.kind === "primary" && opts.targetProviderID === opts.acpProviderID) {
    return { mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 }
  }

  // Zero-cost fast path: no `providerExecuted === true` part anywhere -> zero allocations, zero mutations.
  let hasProviderExecuted = false
  for (const message of messages) {
    const content = message.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (isRecord(part) && part.providerExecuted === true) {
        hasProviderExecuted = true
        break
      }
    }
    if (hasProviderExecuted) break
  }
  if (!hasProviderExecuted) {
    return { mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 }
  }

  // Index matching tool-result parts by call id, and collect sanitized tool-call ids.
  const resultIndex = new Map<string, IndexedToolResult>()
  const sanitizedCallIds = new Set<string>()
  const sanitizedResultIds = new Set<string>()

  for (const message of messages) {
    const content = message.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!isRecord(part) || part.providerExecuted !== true || !isSanitizableProviderExecutedPart(part)) continue
      const callId = getCallId(part)
      if (callId === undefined) continue
      if (part.type === "tool-result") {
        sanitizedResultIds.add(callId)
        if (!resultIndex.has(callId)) {
          resultIndex.set(callId, indexToolResult(part))
        }
      } else if (part.type === "tool-call") {
        sanitizedCallIds.add(callId)
      }
    }
  }

  const removalSet = new Set<string>([...sanitizedResultIds, ...sanitizedCallIds])

  let mutated = false
  let sanitizedCalls = 0
  let removedEmptyToolMessages = 0

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (!isRecord(message)) continue
    const role = getString(message, "role")
    const content = message.content
    if (!Array.isArray(content)) continue

    if (role === "assistant") {
      const newContent: unknown[] = []
      let changed = false
      for (const part of content) {
        if (!isRecord(part)) {
          newContent.push(part)
          continue
        }
        if (part.type === "tool-call" && isSanitizableProviderExecutedPart(part)) {
          const callId = getCallId(part)
          if (callId !== undefined && sanitizedCallIds.has(callId)) {
            newContent.push({ type: "text", text: buildSummary(part, resultIndex.get(callId)) })
            changed = true
            sanitizedCalls += 1
            continue
          }
        }
        if (part.type === "tool-result") {
          const callId = getCallId(part)
          if (callId !== undefined && removalSet.has(callId)) {
            changed = true
            continue
          }
        }
        newContent.push(part)
      }
      if (changed) {
        messages[i] = { ...message, content: newContent }
        mutated = true
      }
    } else if (role === "tool") {
      const newContent: unknown[] = []
      let changed = false
      for (const part of content) {
        if (!isRecord(part)) {
          newContent.push(part)
          continue
        }
        if (part.type === "tool-result") {
          const callId = getCallId(part)
          if (callId !== undefined && removalSet.has(callId)) {
            changed = true
            continue
          }
        }
        newContent.push(part)
      }
      if (changed) {
        if (newContent.length === 0) {
          messages.splice(i, 1)
          i -= 1
          removedEmptyToolMessages += 1
        } else {
          messages[i] = { ...message, content: newContent }
        }
        mutated = true
      }
    }
  }

  return { mutated, sanitizedCalls, removedEmptyToolMessages }
}
