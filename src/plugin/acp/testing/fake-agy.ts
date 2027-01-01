// Purpose: Provides createFakeAgy, an in-process agy test double speaking the ACP ndjson protocol across many scenarios for plugin tests.
// Data & Logic Flow: createFakeAgy handles initialize, authenticate, session/new, session/prompt, session/fork, session/load, session/set_model, session/set_config_option, and session/update, emitting scenario-specific notifications and replies while recording calls for assertions.
// Key Components: createFakeAgy, FakeAgy type, FakeAgyScenario, FakeOpts, releasePrompt, recorded calls and results.

import { PassThrough } from "node:stream"
import type { AcpModelInfo } from "../types"
import type { AcpProcess } from "../connection"

export type FakeAgyScenario =
  | "catalog" | "pong" | "tool-allow" | "tool-deny" | "fork"
  | "load-replay" | "tos-notice" | "tos-notice-mid-stream"
  | "verification-notice" | "license-notice" | "license-mention" | "quota-notice" | "auth-failure"
  | "security-warning" | "crash-mid-turn" | "elicit-accept" | "elicit-headless" | "soft-compaction-error"
  | "permission-script"

/** The in-process agy test double returned by `createFakeAgy`, including the
 *  test-only helpers that real agy processes do not expose. */
export type FakeAgy = AcpProcess & {
  releasePrompt(): void
  readonly setModelCalls: string[]
  readonly setConfigOptionCalls: Array<{ sessionId: string; configId: string; value: string }>
  readonly permissionResults: unknown[]
  readonly elicitationResults: unknown[]
  readonly clientToolResults: unknown[]
  /** The cwd each accepted session/new carried, keyed by session id. */
  readonly sessionCwds: Record<string, string | undefined>
}

interface FakeOpts {
  catalog?: AcpModelInfo[]
  version?: string
  sessionCount?: number
  sendFsRequest?: boolean
  /** When set, session/prompt rejects with this error message (after session/new succeeded). */
  failPromptWith?: string
  /** When set, the first session/prompt is held: notifications are sent but the
   *  end_turn reply is not sent until releasePrompt() is called. Used to observe
   *  start-turn-before-completion and turn serialisation. */
  holdPrompt?: boolean
  /** Emit the probe-exact TOS notice on the Nth session/prompt call (1-based). */
  noticeOnPrompt?: number
  /** When true, session/new returns an incrementing session id per accepted
   *  session instead of always "fake-session-1". Used to assert that distinct
   *  session keys obtain distinct agy session ids. */
  distinctSessionIds?: boolean
  /** When set, session/load emits the probe-exact TOS notice via onUpdate before replying. */
  noticeOnLoad?: boolean
  /** When set, session/new rejects when a `_meta` param is present (systemPrompt.append meta rejection). */
  rejectSessionMeta?: boolean
  /** When set, a session/prompt on a session created with both `_meta`
   *  (systemPrompt.append) and a non-empty mcpServers list fails the way agy
   *  1.6.3 does: "rpc-error" rejects session/prompt with RESOURCE_EXHAUSTED;
   *  "notice" emits the 429 notice as assistant text and ends the turn;
   *  "notice-after-chunk" emits a text chunk first (the sink sees output) and
   *  then the 429 notice. Sessions without both halves behave normally. */
  exhaustWithAppendAndMcp?: "rpc-error" | "notice" | "notice-after-chunk"
  /** When set, session/set_model replies with a JSON-RPC error (to exercise the swallow path). */
  rejectSetModel?: boolean
  /** When set, session/set_config_option replies with a JSON-RPC error (to exercise the swallow path). */
  rejectConfigOption?: boolean
  /** When set, session/authenticate replies with this JSON-RPC error message;
   *  otherwise authenticate replies successfully. A message matching
   *  "already authenticated" is treated as benign by AcpConnection. */
  authenticateError?: string
  /** Records the modelId values received on session/set_model, in call order. */
  setModelCalls?: string[]
  /** Records the { sessionId, configId, value } triples received on session/set_config_option, in call order. */
  setConfigOptionCalls?: Array<{ sessionId: string; configId: string; value: string }>
  /** Session id echoed in the session/request_permission params; defaults to the created agy session id. */
  permissionSessionId?: string
  /** When true, the permission request is sent before the tool_call notification
   *  instead of after it (used to test the approval-target guard with a pending
   *  permission). */
  sendPermissionFirst?: boolean
  /** Extra fields merged into the tool_call notification (tool-allow/tool-deny),
   *  e.g. `{ name: "write_file", rawInput: { Path: "/tmp/x" } }` to make the
   *  call target diverge from the permission request's target. */
  toolCallNotification?: Json
  /** Extra fields merged into the session/request_permission params. */
  permissionParams?: Json
  /** Scripted events emitted in order by the "permission-script" scenario. */
  permissionEvents?: PermissionScriptEvent[]
}

type Json = Record<string, unknown>

type PermissionScriptEvent =
  | { kind: "tool_call" | "tool_call_update"; update: Json }
  | { kind: "request_permission"; id: string; params?: Json }

export function createFakeAgy(
  scenario: FakeAgyScenario,
  opts: FakeOpts = {},
): FakeAgy {
  const version = opts.version ?? "1.5.29"
  const catalog: AcpModelInfo[] = opts.catalog ?? [
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  ]
  const sessionCount = opts.sessionCount ?? 1
  const setModelCalls = opts.setModelCalls ?? []
  const setConfigOptionCalls = opts.setConfigOptionCalls ?? []
  const sendFsRequest = opts.sendFsRequest ?? false
  const permissionResults: unknown[] = []
  const elicitationResults: unknown[] = []
  // Client-to-server `session/update` notifications answering headless
  // `ask_question` tool calls, in arrival order.
  const clientToolResults: unknown[] = []

  const incoming = new PassThrough()
  const outgoing = new PassThrough()
  const stderr = new PassThrough()
  incoming.setEncoding("utf8")

  let buffer = ""
  let closed = false
  let sessionsAccepted = 0
  let promptCalls = 0
  let nextSessionIndex = 1
  // Session shape recorded at session/new for the resource-exhausted scenario:
  // whether the system-prompt append meta was attached and how many MCP
  // servers were mirrored into the session.
  const sessionShapes = new Map<string, { appended: boolean; mcpCount: number }>()
  const sessionCwds: Record<string, string | undefined> = {}
  // Elicit-headless scenario coordination: agy 1.6.0 carries ask_question as a
  // tool_call plus an elicitation/create. The turn only ends once the plugin
  // has both answered the elicitation AND responded to the tool call; leaving
  // the tool call pending is what hangs agy 1.6.0.
  let headlessElicitationAnswered = false
  let headlessToolResultReceived = false
  let headlessPromptId: number | string | undefined = undefined
  let headlessSessionId: string | null = null
  const tryHeadlessEnd = (): void => {
    const promptId = headlessPromptId
    const sessionId = headlessSessionId
    if (
      headlessElicitationAnswered &&
      headlessToolResultReceived &&
      promptId !== undefined &&
      sessionId !== null
    ) {
      notify(sessionId, "agent_message_chunk", {
        content: { type: "text", text: "Should I pick X or Y? [1] X, [2] Y" },
      })
      endTurn(promptId, sessionId, { stopReason: "end_turn", usage: defaultUsage })
    }
  }
  // The held end_turn reply when holdPrompt is set: the first session/prompt is
  // notified but not answered until releasePrompt() is called. Only the first
  // prompt is held; subsequent prompts reply normally.
  let heldPrompt: { id: number | string; sessionId: string; result: unknown } | null = null
  let firstPromptHeld = false
  let exitedResolve!: () => void
  const exited = new Promise<void>((resolve) => {
    exitedResolve = resolve
  })
  const pendingServer = new Map<
    number | string,
    (result: unknown) => void
  >()

  const send = (obj: unknown): void => {
    if (closed) {
      return
    }
    outgoing.write(JSON.stringify(obj) + "\n")
  }

  const end = (): void => {
    closed = true
    try {
      outgoing.end()
    } catch {
      // ignored
    }
    try {
      incoming.end()
    } catch {
      // ignored
    }
    exitedResolve()
  }

  const reply = (id: number | string, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result })
  }

  // Reply with a turn result, holding the first reply when holdPrompt is set so
  // callers can observe a turn that has been dispatched but not yet completed.
  const endTurn = (id: number | string, sessionId: string, result: unknown): void => {
    if (opts.holdPrompt && heldPrompt === null && !firstPromptHeld) {
      firstPromptHeld = true
      heldPrompt = { id, sessionId, result }
      return
    }
    reply(id, result)
  }

  const notify = (
    sessionId: string,
    sessionUpdate: string,
    update: Record<string, unknown> = {},
  ): void => {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate, ...update } },
    })
  }

  const serverRequest = (
    id: number | string,
    method: string,
    params: unknown,
  ): void => {
    send({ jsonrpc: "2.0", id, method, params })
  }

  const defaultUsage = {
    inputTokens: 1,
    outputTokens: 1,
    thoughtTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 2,
  }

  function handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      return
    }
    let msg: unknown
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    const m = msg as Json
    const rawId = m["id"]
    const id: number | string | undefined =
      typeof rawId === "string" || typeof rawId === "number"
        ? rawId
        : undefined
    const method = m["method"]
    const params = m["params"]

    // Response to a server-to-client request we sent. The answer payload is in
    // the JSON-RPC `result` field; elicitation rejections (headless turns,
    // denied questions, unsupported schemas) arrive as a JSON-RPC `error`
    // field instead, so normalize those into an `{ action: "error" }` record.
    if (
      id !== undefined &&
      method === undefined &&
      pendingServer.has(id)
    ) {
      const cont = pendingServer.get(id)!
      pendingServer.delete(id)
      let recorded: unknown = m["result"]
      if (recorded === undefined && m["error"] !== null && m["error"] !== undefined) {
        const err = m["error"] as { message?: unknown } | undefined
        recorded = { action: "error", message: err?.message ?? String(err) }
      }
      cont(recorded)
      return
    }

    switch (method) {
      case "initialize":
        reply(id as number | string, {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { fork: {}, load: {} },
            promptCapabilities: { image: true, audio: true },
            mcpCapabilities: { http: true },
            auth: { logout: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
          agentInfo: { name: "Antigravity ACP Server", version },
          authMethods: [
            {
              id: "oauth-personal",
              name: "Continue with Google",
              description: "Log in with your Google account",
            },
            {
              id: "gemini-api-key",
              name: "Gemini API key",
              description: "Use an API key with Gemini Developer API",
            },
            {
              id: "agent-platform",
              name: "Gemini Enterprise Agent Platform",
              description:
                "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials",
            },
          ],
        })
        break

      case "authenticate": {
        if (opts.authenticateError !== undefined) {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: opts.authenticateError },
          })
        } else {
          reply(id as number | string, {})
        }
        break
      }

      case "session/new": {
        if (scenario === "auth-failure") {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: "not logged in: run agy login" },
          })
          break
        }
        if (opts.rejectSessionMeta && (params as Json | undefined)?._meta !== undefined) {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: "systemPrompt.append not supported" },
          })
          break
        }
        if (sessionsAccepted >= sessionCount) {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: "no sessions available" },
          })
          break
        }
        sessionsAccepted++
        const sessionId = opts.distinctSessionIds ? `fake-session-${nextSessionIndex++}` : "fake-session-1"
        const newParams = params as Json | undefined
        const newMcp = newParams?.mcpServers
        sessionCwds[sessionId] = typeof newParams?.cwd === "string" ? newParams.cwd : undefined
        sessionShapes.set(sessionId, {
          appended: newParams?._meta !== undefined,
          mcpCount: Array.isArray(newMcp) ? newMcp.length : 0,
        })
        reply(id as number | string, {
          sessionId,
          models: {
            availableModels: catalog,
            currentModelId: catalog[0]?.modelId ?? "",
          },
        })
        if (scenario === "security-warning") {
          notify(sessionId, "security.warning", {
            notice: "security warning",
          })
        }
        if (scenario === "quota-notice") {
          notify(sessionId, "quota_notice", {
            notice: "quota exceeded",
          })
        }
        break
      }

      case "session/prompt": {
        const sessionId = (params as Json | undefined)?.sessionId as
          | string
          | undefined
        if (!sessionId) {
          break
        }
        if (scenario === "crash-mid-turn") {
          end()
          break
        }
        const exhaust = opts.exhaustWithAppendAndMcp
        const shape = sessionShapes.get(sessionId)
        if (exhaust !== undefined && shape?.appended === true && shape.mcpCount > 0) {
          const message =
            "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)."
          if (exhaust === "rpc-error") {
            send({
              jsonrpc: "2.0",
              id,
              error: { code: -32603, message },
            })
            break
          }
          if (exhaust === "notice-after-chunk") {
            notify(sessionId, "agent_message_chunk", {
              content: { type: "text", text: "partial output before the failure" },
            })
          }
          notify(sessionId, "agent_message_chunk", {
            content: { type: "text", text: message },
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
          break
        }
        if (opts.failPromptWith !== undefined) {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: opts.failPromptWith },
          })
          break
        }
        promptCalls += 1
        if (opts.noticeOnPrompt === promptCalls) {
          notify(sessionId, "agent_message_chunk", {
            content: {
              type: "text",
              text:
                "This service has been disabled in this account for violation of Terms of Service. " +
                "Please submit an appeal to continue using this product.\n\n" +
                "Submit Appeal: https://antigravity.google.com/appeal",
            },
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn" })
          break
        }
        if (scenario === "tos-notice") {
          notify(sessionId, "tos_disable", {
            notice: "Terms of service disabled this account",
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn" })
          break
        }
        if (scenario === "verification-notice") {
          notify(sessionId, "verification_required", {
            notice: "Please verify your account before continuing.",
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn" })
          break
        }
        if (scenario === "license-notice") {
          notify(sessionId, "agent_message_chunk", {
            content: {
              type: "text",
              text: "This model requires a license acceptance to continue. Please review the license terms.",
            },
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn" })
          break
        }
        if (scenario === "license-mention") {
          notify(sessionId, "agent_message_chunk", {
            content: {
              type: "text",
              text: '=== "license_required") && notice.appealUrl\n```ts\nconst notice = "license_required"\n```',
            },
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
          break
        }
        if (scenario === "pong") {
          notify(sessionId, "agent_message_chunk", {
            content: { type: "text", text: "PONG" },
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
          break
        }
        if (scenario === "soft-compaction-error") {
          // Agy returns the compaction soft error as assistant text; the plugin
          // must reject the turn and must not synthesize the error as model text.
          notify(sessionId, "agent_message_chunk", {
            content: {
              type: "text",
              text: "maxMessageTokens must be positive, got 0",
            },
          })
          endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
          break
        }
        if (scenario === "tool-allow" || scenario === "tool-deny") {
          const toolCallFields = {
            toolCallId: "call_1",
            status: "execute",
            title: "echo test",
            rawInput: {},
            ...opts.toolCallNotification,
          }
          const reqId = "perm-1"
          const agySessionID = opts.permissionSessionId ?? sessionId
          const permissionParams = {
            sessionId: agySessionID,
            toolName: "run_command",
            toolKind: "execute",
            title: "echo test",
            args: { CommandLine: "echo test" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
            ...opts.permissionParams,
          }
          if (opts.sendPermissionFirst) {
            serverRequest(reqId, "session/request_permission", permissionParams)
            notify(sessionId, "tool_call", toolCallFields)
          } else {
            notify(sessionId, "tool_call", toolCallFields)
            serverRequest(reqId, "session/request_permission", permissionParams)
          }
          pendingServer.set(reqId, (result: unknown) => {
            permissionResults.push(result)
            // The client answers with the ACP schema shape:
            // { outcome: { outcome: "selected", optionId } }. Tolerate the
            // legacy flat { optionId } shape only if it costs nothing.
            const outcome = (result as Json | undefined)?.outcome as Json | undefined
            const optionId =
              outcome && outcome.outcome === "selected"
                ? String(outcome.optionId ?? "")
                : (result as Json | undefined)?.optionId ?? ""
            if (scenario === "tool-allow" && optionId === "allow") {
              notify(sessionId, "tool_call_update", {
                toolCallId: "call_1",
                status: "completed",
              })
              endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
            } else {
              reply(id as number | string, { stopReason: "permission_denied" })
            }
          })
          if (sendFsRequest) {
            pendingServer.set("fs-1", () => {
              // fs request answered; nothing further for this scenario
            })
            serverRequest("fs-1", "fs/read_text_file", {
              path: "/tmp/agy-fs-test.txt",
            })
          }
          break
        }
        if (scenario === "permission-script") {
          const events = opts.permissionEvents ?? []
          const requests = events.filter(
            (event): event is Extract<PermissionScriptEvent, { kind: "request_permission" }> =>
              event.kind === "request_permission",
          )
          if (requests.length === 0) {
            endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
            break
          }
          const answered = new Set<string>()
          for (const event of events) {
            if (event.kind === "request_permission") {
              serverRequest(event.id, "session/request_permission", {
                sessionId,
                options: [
                  { optionId: "allow", name: "Allow", kind: "allow_once" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
                ...event.params,
              })
              pendingServer.set(event.id, (result: unknown) => {
                permissionResults.push(result)
                answered.add(event.id)
                if (answered.size === requests.length) {
                  endTurn(id as number | string, sessionId, {
                    stopReason: "end_turn",
                    usage: defaultUsage,
                  })
                }
              })
            } else {
              notify(sessionId, event.kind, event.update)
            }
          }
          break
        }
        if (scenario === "elicit-accept") {
          const reqId = "elicit-1"
          serverRequest(reqId, "elicitation/create", {
            sessionId,
            message: "Pick one option",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }],
                },
              },
            },
          })
          pendingServer.set(reqId, (result) => {
            elicitationResults.push(result)
            // agy completes the question and ends the turn whether the
            // answer was accepted or replaced by an error fallback.
            endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
          })
          break
        }
        if (scenario === "elicit-headless") {
          const reqId = "elicit-1"
          headlessPromptId = id
          headlessSessionId = sessionId
          // agy 1.6.0 carries ask_question as a tool_call plus an
          // elicitation/create. After the client rejects the elicitation
          // (headless) AND responds to the tool call, agy falls back to the
          // numbered text question as an agent_message_chunk and ends the turn.
          notify(sessionId, "tool_call", {
            toolCallId: "call_1",
            status: "execute",
            title: "ask_question",
            name: "ask_question",
            rawInput: {},
          })
          serverRequest(reqId, "elicitation/create", {
            sessionId,
            message: "The agent has a question.",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Should I pick X or Y?",
                  oneOf: [{ const: "1", title: "X" }, { const: "2", title: "Y" }],
                },
              },
            },
          })
          pendingServer.set(reqId, (result) => {
            elicitationResults.push(result)
            headlessElicitationAnswered = true
            tryHeadlessEnd()
          })
          break
        }
        if (scenario === "tos-notice-mid-stream") {
          notify(sessionId, "agent_message_chunk", {
            content: { type: "text", text: "hello" },
          })
          notify(sessionId, "tos_disable", {
            notice: "Terms of service disabled this account",
          })
          reply(id as number | string, { stopReason: "end_turn" })
          break
        }
        // catalog / default: plain turn result
        endTurn(id as number | string, sessionId, { stopReason: "end_turn", usage: defaultUsage })
        break
      }

      case "session/fork":
        reply(id as number | string, {
          sessionId: "fake-session-forked",
          models: {
            availableModels: catalog,
            currentModelId: catalog[0]?.modelId ?? "",
          },
        })
        break

      case "session/load": {
        const sessionId =
          ((params as Json | undefined)?.sessionId ?? "fake-session-1") as string
        if (opts.noticeOnLoad) {
          notify(sessionId, "agent_message_chunk", {
            content: {
              type: "text",
              text:
                "This service has been disabled in this account for violation of Terms of Service. " +
                "Please submit an appeal to continue using this product.\n\n" +
                "Submit Appeal: https://antigravity.google.com/appeal",
            },
          })
        }
        reply(id as number | string, {
          sessionId,
          models: {
            availableModels: catalog,
            currentModelId: catalog[0]?.modelId ?? "",
          },
        })
        break
      }

      case "session/set_model": {
        const modelId = (params as Json | undefined)?.modelId
        if (typeof modelId === "string") {
          setModelCalls.push(modelId)
        }
        if (opts.rejectSetModel) {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: "unknown model id" },
          })
        } else {
          reply(id as number | string, {})
        }
        break
      }

      case "session/set_config_option": {
        const configParams = params as Json | undefined
        if (
          configParams !== null &&
          typeof configParams === "object" &&
          typeof configParams.sessionId === "string" &&
          typeof configParams.configId === "string" &&
          typeof configParams.value === "string"
        ) {
          setConfigOptionCalls.push({
            sessionId: configParams.sessionId,
            configId: configParams.configId,
            value: configParams.value,
          })
        }
        if (opts.rejectConfigOption) {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: "config option not accepted" },
          })
        } else {
          reply(id as number | string, {})
        }
        break
      }

      case "session/update": {
        // Client-to-server tool result answering a headless ask_question tool
        // call. Record it so tests can assert the plugin responded to the tool
        // call instead of leaving it pending (which hangs agy 1.6.0).
        clientToolResults.push(params)
        const upd = (params as { update?: { sessionUpdate?: string; toolCallId?: string; sessionId?: string } } | undefined)
          ?.update
        if (
          upd?.sessionUpdate === "tool_call_update" &&
          upd?.toolCallId === "call_1" &&
          (params as { sessionId?: string })?.sessionId === headlessSessionId
        ) {
          headlessToolResultReceived = true
          tryHeadlessEnd()
        }
        break
      }
    }
  }

  incoming.on("data", (chunk: unknown) => {
    const text =
      typeof chunk === "string"
        ? chunk
        : Buffer.from(chunk as Uint8Array).toString("utf8")
    buffer += text
    let idx: number
    while ((idx = buffer.indexOf("\n")) !== -1) {
      handleLine(buffer.slice(0, idx))
      buffer = buffer.slice(idx + 1)
    }
  })
  incoming.on("end", end)

  return {
    stdin: incoming,
    stdout: outgoing,
    stderr,
    kill() {
      end()
    },
    releasePrompt(): void {
      if (heldPrompt !== null) {
        const { id, sessionId, result } = heldPrompt
        heldPrompt = null
        reply(id, result)
      }
    },
    exited() {
      return exited
    },
    errored() {
      return new Promise<Error>(() => {})
    },
    get setModelCalls() {
      return setModelCalls
    },
    get sessionCwds() {
      return sessionCwds
    },
    get setConfigOptionCalls() {
      return setConfigOptionCalls
    },
    get permissionResults() {
      return permissionResults
    },
    get elicitationResults() {
      return elicitationResults
    },
    get clientToolResults() {
      return clientToolResults
    },
  } as FakeAgy
}
