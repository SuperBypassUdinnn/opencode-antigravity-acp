#!/usr/bin/env node
import { appendFileSync } from "node:fs"

// Synthetic ACP agent used by script/test-opencode-package.mjs in isolated
// config/data/state directories. It never reads real credentials.

const logPath = process.env.ANTIGRAVITY_FAKE_AGY_LOG
const record = (value) => {
  if (logPath !== undefined) {
    appendFileSync(logPath, `${JSON.stringify(value)}\n`)
  }
}

const args = process.argv.slice(2)
if (args[0] === "--version") {
  process.stdout.write("agy 1.6.0\n")
  process.exit(0)
}
if (args[0] !== "acp") {
  process.stderr.write(`fake agy received unsupported arguments: ${args.join(" ")}\n`)
  process.exit(2)
}

record({
  kind: "spawn",
  args,
  home: process.env.HOME ?? null,
  pin: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
  xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
  xdgDataHome: process.env.XDG_DATA_HOME ?? null,
})

let buffer = ""
let sessionCounter = 0
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const reply = (id, result) => send({ jsonrpc: "2.0", id, result })
const notify = (sessionId, update) => {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  })
}

// Sessions created with both the systemPrompt.append meta and a non-empty
// mirrored MCP list reject their first prompt the way agy 1.6.3 does. The
// plugin must degrade once (drop the append, keep the MCP mirror) and retry.
// Only the primary ACP child (managed gemini dir, not the aux cli dir) exhibits
// the packaged behavior below.
const cliDirIndex = args.indexOf("--cli_dir_name")
const isAuxChild = args.some((arg) => arg.includes("aux-home")) || (cliDirIndex !== -1 && args[cliDirIndex + 1] === "aux")
const primaryChild = args.includes("--gemini-dir") && !isAuxChild
const primarySessions = new Set()
const exhaustSessions = new Set()
const bridgeEnvBySession = new Map()
// Concurrent permission requests issued during the packaged prompt. Both must
// be answered independently before the turn ends.
const pendingPermissions = new Map()
const permissionOption = (optionId, name) => ({
  optionId,
  name,
  kind: optionId === "allow" ? "allow_once" : "reject_once",
})
const permissionParams = (sessionId, callId, command) => ({
  sessionId,
  toolCall: {
    toolCallId: callId,
    kind: "execute",
    title: command,
    rawInput: { CommandLine: command },
  },
  options: [permissionOption("allow", "Allow"), permissionOption("deny", "Deny")],
})
const sessionCatalog = {
  // Advertise the family the packaged round trip selects
  // (antigravity-provider/gemini-helium#high, available on the free account) so the
  // tiered-first set_model path is exercised.
  availableModels: [
    { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
    { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
    { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  ],
  currentModelId: "gemini-helium-high",
}

function handle(message) {
  const { id, method, params } = message
  if (method === undefined && id !== undefined) {
    const resolvePermission = pendingPermissions.get(id)
    if (resolvePermission !== undefined) {
      pendingPermissions.delete(id)
      record({ kind: "permission-answer", id, result: message.result ?? null })
      resolvePermission()
    }
    return
  }
  record({ kind: "rpc", method, params: params ?? null })
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { fork: {}, load: {} },
          promptCapabilities: { image: true, audio: true },
          mcpCapabilities: { http: true },
          auth: { logout: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        agentInfo: { name: "Fake agy ACP", version: "1.6.0" },
        authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
      })
      return
    case "authenticate":
      reply(id, {})
      return
    case "session/new": {
      sessionCounter += 1
      const sessionId = `${isAuxChild ? "fake-aux" : "fake-primary"}-${process.pid}-${sessionCounter}`
      if (primaryChild) {
        primarySessions.add(sessionId)
        const meta = params?._meta?.antigravity?.systemPrompt
        const servers = Array.isArray(params?.mcpServers) ? params.mcpServers : []
        const bridgeServer = servers.find((srv) => srv && srv.name === "opencode-tools")
        if (bridgeServer && Array.isArray(bridgeServer.env)) {
          const envMap = Object.fromEntries(
            bridgeServer.env
              .filter((e) => e && typeof e.name === "string" && typeof e.value === "string")
              .map((e) => [e.name, e.value]),
          )
          if (envMap.ACP_TOOL_BRIDGE_URL && envMap.ACP_TOOL_BRIDGE_TOKEN) {
            bridgeEnvBySession.set(sessionId, {
              url: envMap.ACP_TOOL_BRIDGE_URL,
              token: envMap.ACP_TOOL_BRIDGE_TOKEN,
            })
          }
        }
        if (
          typeof meta?.append === "string"
          && meta.append.length > 0
          && servers.length > 0
          && !bridgeServer
        ) {
          exhaustSessions.add(sessionId)
        }
      }
      reply(id, { sessionId, models: sessionCatalog })
      return
    }
    case "session/set_model":
    case "session/set_config_option":
      reply(id, {})
      return
    case "session/load":
      reply(id, {
        sessionId: params?.sessionId ?? "fake-session-1",
        models: sessionCatalog,
      })
      return
    case "session/fork": {
      sessionCounter += 1
      reply(id, { sessionId: `fake-session-${sessionCounter}`, models: sessionCatalog })
      return
    }
    case "session/prompt": {
      const sessionId = params?.sessionId
      const blocks = Array.isArray(params?.prompt) ? params.prompt : []
      const text = blocks
        .map((block) => (block && typeof block.text === "string" ? block.text : ""))
        .join(" ")
      record({ kind: "prompt", sessionId, text })
      if (primaryChild && exhaustSessions.has(sessionId)) {
        exhaustSessions.delete(sessionId)
        record({ kind: "prompt-error", sessionId, message: "RESOURCE_EXHAUSTED: quota" })
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "RESOURCE_EXHAUSTED: quota" },
        })
        return
      }
      if (primaryChild && text.includes("native tool cards check")) {
        const fileCalls = [
          {
            toolCallId: "tc-write-1",
            name: "write_file",
            title: "File dummy.txt",
            rawInput: { Path: "dummy.txt", Content: "old\n" },
            content: [{ type: "text", text: "Created dummy.txt" }],
          },
          {
            toolCallId: "tc-read-1",
            name: "read_file",
            title: "File dummy.txt",
            rawInput: { Path: "dummy.txt" },
            content: [{ type: "text", text: "old\n" }],
          },
          {
            toolCallId: "tc-edit-1",
            name: "edit_file",
            title: "File dummy.txt",
            rawInput: { Path: "dummy.txt", OldStr: "old", NewStr: "new" },
            content: [{ type: "diff", path: "dummy.txt", oldText: "old", newText: "new" }],
          },
        ]
        for (const fc of fileCalls) {
          notify(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: fc.toolCallId,
            name: fc.name,
            title: fc.title,
            status: "in_progress",
            rawInput: fc.rawInput,
          })
          notify(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: fc.toolCallId,
            status: "completed",
            content: fc.content,
          })
        }
        notify(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "FAKE_AGY_REPLY: NATIVE_TOOLS_OK" },
        })
        reply(id, {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 12, thoughtTokens: 0, cachedReadTokens: 4, cachedWriteTokens: 0, totalTokens: 22 },
        })
        return
      }
      if (primaryChild && text.includes("round-trip bridge check")) {
        const bridge = bridgeEnvBySession.get(sessionId)
        if (!bridge) {
          notify(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "FAKE_AGY_REPLY: MISSING_BRIDGE_ENV" },
          })
          reply(id, { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 10 } })
          return
        }
        void fetch(`${bridge.url}/tools/call`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bridge.token}`,
          },
          body: JSON.stringify({
            name: "shell",
            arguments: { command: "echo ROUND_TRIP_LIVE_OK", description: "round-trip e2e" },
            meta: { "antigravity.google/conversation_id": sessionId },
          }),
        })
          .then(async (res) => {
            const payload = await res.json()
            const joined = JSON.stringify(payload)
            notify(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `FAKE_AGY_REPLY: ROUND_TRIP_OK ${joined}` },
            })
            reply(id, {
              stopReason: "end_turn",
              usage: { inputTokens: 10, outputTokens: 14, thoughtTokens: 0, cachedReadTokens: 4, cachedWriteTokens: 0, totalTokens: 24 },
            })
          })
          .catch((error) => {
            notify(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `FAKE_AGY_REPLY: BRIDGE_ERR ${String(error)}` },
            })
            reply(id, { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 10 } })
          })
        return
      }
      if (primaryChild) {
        // Issue two concurrent permission requests; the turn ends only after
        // the client answers both.
        const permissionCalls = [
          { id: "perm-a", callId: "call_a", command: "echo A" },
          { id: "perm-b", callId: "call_b", command: "echo B" },
        ]
        for (const call of permissionCalls) {
          record({ kind: "permission-request", id: call.id, sessionId })
          send({
            jsonrpc: "2.0",
            id: call.id,
            method: "session/request_permission",
            params: permissionParams(sessionId, call.callId, call.command),
          })
          pendingPermissions.set(call.id, () => {
            if (pendingPermissions.size === 0) {
              notify(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "FAKE_AGY_REPLY: PACKAGED_PLUGIN_OK" },
              })
              reply(id, {
                stopReason: "end_turn",
                usage: {
                  // Non-zero prompt-cache hit: @ai-sdk/google maps
                  // cachedContentTokenCount to cacheRead, so the packaged
                  // harness can assert the sidebar cache percentage input.
                  inputTokens: 3,
                  outputTokens: 4,
                  thoughtTokens: 0,
                  cachedReadTokens: 2,
                  cachedWriteTokens: 0,
                  totalTokens: 7,
                },
              })
            }
          })
        }
        return
      }
      notify(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "FAKE_AGY_REPLY: PACKAGED_PLUGIN_OK" },
      })
      reply(id, {
        stopReason: "end_turn",
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          thoughtTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          totalTokens: 7,
        },
      })
      return
    }
    default:
      if (id !== undefined) {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } })
      }
  }
}

process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf("\n")
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line.length > 0) {
      try {
        handle(JSON.parse(line))
      } catch (error) {
        process.stderr.write(`fake agy failed to handle frame: ${String(error)}\n`)
      }
    }
    newline = buffer.indexOf("\n")
  }
})
process.stdin.on("end", () => process.exit(0))
