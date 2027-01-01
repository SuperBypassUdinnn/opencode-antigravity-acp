// Purpose: Executable agy hook reporter for subagent external-session semantics (option 3b): stdin JSON in, one identity-only JSONL event appended, decision JSON out.
// Data & Logic Flow: argv[2] is pre|post; AGY_SUBAGENT_EVENTS names the events file. Pre records invoke_subagent identity (Role/TypeName/Model, never Prompt). Post records the child conversation id parsed from the invoke_subagent result. Child-side events record conversationId/rootConversationId and, for send_message, the recipient and the final message text (the child report, meant for display). Fail-open: any failure prints {} and exits 0 without writing.
// Key Components: main

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** UUID shape agy uses for conversation ids (probe FINDINGS.md). */
const CONVERSATION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** Events journal cap: trim to the last lines when oversized. */
const MAX_BYTES = 512 * 1024
const TRIM_LINES = 500

export interface SubagentHookEvent {
  v: 1
  at: string
  kind: "pre" | "post"
  toolCallId: string
  toolName: string
  role?: string
  typeName?: string
  model?: string
  childConversationId?: string
  conversationId?: string
  rootConversationId?: string
  recipient?: string
  message?: string
}

interface HookPayload {
  toolCall?: { id?: unknown; name?: unknown; args?: unknown }
  result?: unknown
  conversationId?: unknown
  rootConversationId?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Appends one event synchronously: agy terminates the hook process right
 * after the decision is printed, so an async append would be cut off.
 * Trims the journal to the last TRIM_LINES lines when it exceeds MAX_BYTES.
 */
export function appendEvent(file: string, event: SubagentHookEvent): void {
  let existing = ""
  try {
    existing = readFileSync(file, "utf8")
  } catch {
    // Absent file: start a fresh journal.
  }
  let prefix = existing
  if (Buffer.byteLength(existing, "utf8") > MAX_BYTES) {
    const kept = existing.split("\n").filter((line) => line.length > 0).slice(-TRIM_LINES)
    prefix = kept.length > 0 ? `${kept.join("\n")}\n` : ""
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${prefix}${JSON.stringify(event)}\n`, "utf8")
}

export function main(argv: string[], stdin: string): { stdout: string; exitCode: number } {
  const mode = argv[2]
  const eventsFile = process.env.AGY_SUBAGENT_EVENTS
  if (mode !== "pre" && mode !== "post" || eventsFile === undefined || eventsFile.length === 0) {
    return { stdout: "{}", exitCode: 0 }
  }
  let payload: HookPayload
  try {
    payload = JSON.parse(stdin) as HookPayload
  } catch {
    return { stdout: "{}", exitCode: 0 }
  }
  if (!isRecord(payload)) return { stdout: "{}", exitCode: 0 }

  const toolCall = isRecord(payload.toolCall) ? payload.toolCall : undefined
  const toolCallId = str(toolCall?.id) ?? ""
  const toolName = str(toolCall?.name) ?? ""
  const args = isRecord(toolCall?.args) ? toolCall.args : undefined
  const event: SubagentHookEvent = {
    v: 1,
    at: new Date().toISOString(),
    kind: mode,
    toolCallId,
    toolName,
  }
  if (typeof payload.conversationId === "string" && payload.conversationId.length > 0) {
    event.conversationId = payload.conversationId
  }
  if (typeof payload.rootConversationId === "string" && payload.rootConversationId.length > 0) {
    event.rootConversationId = payload.rootConversationId
  }
  if (mode === "pre" && toolName === "invoke_subagent" && args !== undefined) {
    // Identity only: the prompt text is never recorded.
    const role = str(args.Role)
    const typeName = str(args.TypeName)
    const model = str(args.Model)
    if (role !== undefined) event.role = role
    if (typeName !== undefined) event.typeName = typeName
    if (model !== undefined) event.model = model
  }
  if (mode === "post" && toolName === "invoke_subagent" && typeof payload.result === "string") {
    // The invoke result text embeds the created child conversation id; the
    // full result text (transcript summary) is never recorded.
    const child = CONVERSATION_ID.exec(payload.result)?.[0]
    if (child !== undefined) event.childConversationId = child
  }
  if (toolName === "send_message" && args !== undefined) {
    // Child completion: the message is the child's final report, meant for
    // display in the shadow session.
    const recipient = str(args.Recipient)
    const message = str(args.Message)
    if (recipient !== undefined) event.recipient = recipient
    if (message !== undefined) event.message = message
  }

  try {
    appendEvent(eventsFile, event)
  } catch {
    // Journal failure must not change the decision.
  }
  return { stdout: "{}", exitCode: 0 }
}

if (import.meta.main) {
  const stdin = readFileSync(0, "utf8")
  const result = main(process.argv, stdin)
  process.stdout.write(result.stdout)
  process.exit(result.exitCode)
}
