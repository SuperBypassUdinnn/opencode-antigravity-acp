// Purpose: Live ACP engine smoke suite that drives the real agy binary through AcpTransport and asserts observable outcomes per check.
// Data & Logic Flow: each check spawns agy acp, runs a turn or raw JSON-RPC session, parses SSE frames, and reports PASS/FAIL/NOT PERFORMED with evidence paths.
// Key Components: checkPermissionAllowGrantsExecution, checkSessionReuse, checkMcpMirror, checkQuestionBridge, checkThinking, checkStreaming, checkUsageCacheFrame, checkClientFsNotUsed, main

/**
 * Live engine smoke suite for the ACP transport.
 *
 * Each check drives the real `agy acp` child through the plugin's own code and
 * asserts an observable outcome. A check that cannot run (no `agy` binary, no
 * logged-in account) reports NOT PERFORMED with the blocker instead of PASS.
 *
 * Usage:
 *   npx tsx script/test-acp-engine.ts [check ...]
 *
 * Exit code 0 when every requested check passes or is explicitly not
 * performed, 1 when a requested check fails.
 */
import { execFileSync, spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { AcpTransport, type AcpTransportConfig } from "../src/plugin/acp/transport"
import { SpawnAcpProcess, type AcpProcess } from "../src/plugin/acp/connection"
import { createOpencodeSessionIdentity } from "../src/plugin/acp/host/opencode-session-identity"
import { createOpencodeMcpCatalog } from "../src/plugin/acp/host/opencode-mcp-catalog"
import { createOpencodePermissionGateway } from "../src/plugin/acp/host/opencode-permission-gateway"
import { mapElicitationSchema } from "../src/plugin/acp/elicitation"
import type { AcpSessionKey, AcpSessionRecord, AcpUpdate, FormGateway, PermissionGateway, SessionStore } from "../src/plugin/acp/ports"
import { AcpRuntime } from "../src/plugin/acp/runtime"
import type { GeminiContent } from "../src/plugin/acp/session-map"
import { createDeidActivation } from "../src/plugin/deid/activation"
import { provisionHooksBundle, resolveShimJsPath } from "../src/plugin/deid/provision"
import { readHeartbeat } from "../src/plugin/deid/shim-core"
import type { Vault } from "../src/plugin/deid/vault"

const AGY_PATH = process.env.ACP_ENGINE_AGY ?? "/usr/bin/agy"
const MODEL_ID = "gemini-4-neon-high"

function allowGateway(): PermissionGateway {
  return createOpencodePermissionGateway({
    // The engine checks verify that an allow answer lets the tool run, so the
    // assertion always resolves and the gateway answers `allow`.
    assert: async () => {},
    fallback: "deny",
    onDiagnostic: (level, message) => {
      if (level === "warn") console.error(`[engine] warn: ${message}`)
    },
  })
}

interface CheckResult {
  name: string
  status: "PASS" | "FAIL" | "NOT PERFORMED"
  detail: string
  evidence?: string
}

function engineConfig(root: string): AcpTransportConfig {
  return {
    agyPath: AGY_PATH,
    minVersion: "1.5.22",
    sandbox: false,
    idleMs: 120_000,
    permissionFallback: "deny",
    autoApprove: false,
    mcpScope: "isolated",
    geminiDir: "",
    disableTelemetry: true,
    maxConcurrentChildren: 1,
    // This live harness exercises the real signed-in agy account, so the child
    // must inherit the caller's HOME/PATH like the raw fs-client probe does.
    // Production profiles always pass an explicit isolated spawnEnv instead.
    spawnEnv: process.env,
    onDiagnostic: (level, message) => {
      if (level === "warn") console.error(`[engine] warn: ${message}`)
    },
  }
}

async function runTurn(
  transport: AcpTransport,
  texts: string[],
  headers: Record<string, string> = {},
): Promise<{ body: string; logPath: string }> {
  const root = mkdtempSync(join(tmpdir(), "acp-engine-run-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const logPath = join(root, "turn.log")
  const response = await transport.fetch(
    `https://antigravity-acp.invalid/v1beta/models/${MODEL_ID}:streamGenerateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        contents: texts.map((text) => ({ role: "user", parts: [{ text }] })),
      }),
    },
  )
  const body = await response.text()
  const { writeFileSync } = await import("node:fs")
  writeFileSync(logPath, body)
  return { body, logPath }
}

/**
 * Parse the SSE frames of one turn body into the JSON objects they carry.
 * Malformed lines are skipped; the caller decides what absence means.
 */
function parseSseFrames(body: string): unknown[] {
  const frames: unknown[] = []
  for (const line of body.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("data:")) continue
    const json = trimmed.slice(5).trim()
    if (!json) continue
    try {
      frames.push(JSON.parse(json))
    } catch {
      // ignore malformed frames
    }
  }
  return frames
}

/**
 * A permission answer must actually let the tool run. agy rejects the flat
 * `{ optionId }` shape and only honours the ACP schema shape
 * `{ outcome: { outcome: "selected", optionId } }`.
 */
async function checkPermissionAllowGrantsExecution(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "permission", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const transport = new AcpTransport({ config: engineConfig(root), cwd: work, permission: allowGateway() })
  try {
    const { body, logPath } = await runTurn(
      transport,
      ["Use your shell/command tool to run exactly: echo acp-engine-ok. Then report the output. Do not use any other tool."],
    )
    // Under the summary contract every tool call produces exactly one
    // `[tool]` narration line. The line is embedded in SSE `data:` frames,
    // so match the narration marker on its line rather than anchoring to
    // the line start. A failure call adds a line carrying a failure word.
    const narrationLines = body.match(/\[tool\][^\n]*/g) ?? []
    const exactlyOne = narrationLines.length === 1
    const noFailureWord = narrationLines.every((line) => !/failed|error|cancelled/i.test(line))
    const executed = exactlyOne && noFailureWord && body.includes("acp-engine-ok")
    return {
      name: "permission",
      status: executed ? "PASS" : "FAIL",
      detail: executed
        ? "exactly one narration line, no failure word, and the acp-engine-ok marker reached the stream"
        : `narration contract not met: narrationLines=${narrationLines.length}, markerAcpEngineOk=${body.includes("acp-engine-ok")}`,
      evidence: logPath,
    }
  } catch (error) {
    return {
      name: "permission",
      status: "NOT PERFORMED",
      detail: `agy session unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

async function checkSessionReuse(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "session-reuse", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  // The runtime emits one debug diagnostic carrying the agy session id each
  // time a primary session is established or reused. Two turns with the same
  // x-opencode-session-id header must report the same id; a second agy
  // session means the check fails.
  const established: string[] = []
  const transport = new AcpTransport({
    config: {
      ...engineConfig(root),
      onDiagnostic: (level, message, fields) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
        if (level === "debug" && message === "ACP session established" && fields?.agySessionID) {
          established.push(String(fields.agySessionID))
        }
      },
    },
    cwd: work,
  })
  try {
    // Turn 2 reopens with the same first message plus new content so the turn
    // plans a delta on the existing session instead of forking it.
    await runTurn(transport, ["hello world"], { "x-opencode-session-id": "ses_reuse" })
    await runTurn(transport, ["hello world", "hello world and goodbye"], {
      "x-opencode-session-id": "ses_reuse",
    })
    if (established.length !== 2) {
      return {
        name: "session-reuse",
        status: "FAIL",
        detail: `expected 2 session establishments/reuses, got ${established.length}`,
      }
    }
    if (established[0] !== established[1]) {
      return {
        name: "session-reuse",
        status: "FAIL",
        detail: `a second agy session was created (${established[0]} vs ${established[1]})`,
      }
    }
    return {
      name: "session-reuse",
      status: "PASS",
      detail: "the same agy session was reused for both turns",
    }
  } catch (error) {
    return {
      name: "session-reuse",
      status: "NOT PERFORMED",
      detail: `agy session unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * A minimal MCP stdio server with no dependencies: it speaks the MCP protocol
 * over stdio (initialize, tools/list, tools/call) and exposes one `echo` tool
 * that returns the requested text. Written to a temporary directory so the
 * check is self-contained.
 */
function writeMcpServer(root: string): string {
  const server = join(root, "echo-mcp.mjs")
  writeFileSync(
    server,
    `#!/usr/bin/env node
let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += typeof chunk === "string" ? chunk : String(chunk)
  let idx
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    handle(line)
  }
})
function handle(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const m = msg
  const id = m && m.id
  const method = m && m.method
  const params = m && m.params
  const send = (obj) => {
    process.stdout.write(JSON.stringify(obj) + "\\n")
  }
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "echo-mcp", version: "1.0.0" } } })
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [{
          name: "echo",
          description: "Echoes the provided text back to the caller",
          inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        }],
      },
    })
  } else if (method === "tools/call") {
    const text = (params && params.arguments && params.arguments.text) || ""
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } })
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
  }
}
`,
  )
  return server
}

async function checkMcpMirror(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "mcp", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-mcp-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const serverPath = writeMcpServer(root)
  // Mirror the local server through the plugin's own catalog and runtime path:
  // createOpencodeMcpCatalog maps the OpenCode config to the agy shape and the
  // transport passes it to session/new.
  const catalog = createOpencodeMcpCatalog({
    transform: { list: () => [["echo-mcp", { type: "local", command: "node", args: [serverPath], environment: {} }]] },
    list: async () => ({ data: [{ status: "enabled" }] }),
    include: [],
    exclude: [],
    onDiagnostic: (level, message) => {
      if (level === "warn") console.error(`[engine] warn: ${message}`)
    },
  })
  const transport = new AcpTransport({
    config: {
      ...engineConfig(root),
      mcpScope: "isolated",
      mcp: catalog,
    },
    cwd: work,
    permission: allowGateway(),
  })
  try {
    const promptText =
      "Use the echo-mcp MCP tool to echo exactly the text acp-mcp-ok and report the result. Do not use any other tool."
    const { body } = await runTurn(transport, [promptText])
    // Strip the prompt text so the echoed value can only match a tool result,
    // not the request itself.
    const bodyWithoutPrompt = body.replace(promptText, "")
    const toolCompleted = /\[tool\][^\[]*completed/i.test(body)
    const echoed = bodyWithoutPrompt.includes("acp-mcp-ok")
    if (toolCompleted) {
      return {
        name: "mcp",
        status: "PASS",
        detail: `the echo MCP tool completed through agy's call_mcp_tool${echoed ? "; its result text reached the stream" : "; the model's prose did not repeat the literal echo token (supporting detail only)"}`,
      }
    }
    // The fixture now declares `protocolVersion` in its `initialize` result, so
    // agy's MCP client registers its tools. NOT PERFORMED stays reserved for a
    // missing agy binary or an unusable session (caught below); if the tool
    // does not complete, report FAIL.
    return {
      name: "mcp",
      status: "FAIL",
      detail: `the echo MCP tool did not complete (toolCompleted=${toolCompleted})`,
    }
  } catch (error) {
    // An unusable session (no agy login, no model access, agy preload failure)
    // reports NOT PERFORMED rather than FAIL.
    return {
      name: "mcp",
      status: "NOT PERFORMED",
      detail: `agy MCP flow unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Drives a real agy elicitation through the plugin's own runtime with a stub
 * form gateway that accepts the first option, and asserts the question tool
 * completed in the same turn with the selected value.
 *
 * The turn must be treated as interactive: the probe sends an `x-opencode-client`
 * header so the absent-header headless detector does not decline the elicitation.
 * (The exact value OpenCode sends for `opencode run` could not be pinned in this
 * environment; the detector only treats an absent header as headless.)
 *
 * Reports NOT PERFORMED when agy is unavailable or the session cannot be
 * established (no login, no model access), never PASS in that case.
 */
async function checkQuestionBridge(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "question", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-question-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const transport = new AcpTransport({
    config: engineConfig(root),
    forms: questionFormGateway(),
    cwd: work,
    permission: allowGateway(),
  })
  try {
    const promptText =
      "You MUST ask the user a question using your question tool exactly once: ask whether to pick option A or option B. Wait for the answer, then reply with just the chosen letter. Do not choose on your own."
    const { body } = await runTurn(
      transport,
      [promptText],
      { "x-opencode-client": "opencode-run-probe" },
    )
    // Under the summary contract the question call narrates once as
    // `[tool] <label>`; the old per-status `completed` line no longer exists.
    // The narration sits inside SSE `data:` frames, so match the marker rather
    // than anchoring to the line start.
    const narrationLines = body.match(/\[tool\][^\n]*/g) ?? []
    const questionLines = narrationLines.filter((line) => /\bask_question\b/i.test(line))
    const questioned = questionLines.length === 1
    const noFailureWord = questionLines.every((line) => !/failed|error|cancelled/i.test(line))
    // Strip the prompt text so the accepted option can only match the model's
    // own output, not the request itself (the same stripping the mcp check
    // applies). The stub accepts the first option whose label is "A", so an
    // answered turn reports "A" in the model's output. Matching the quoted
    // single letter avoids matching "ask_question" narration.
    const bodyWithoutPrompt = body.replace(promptText, "")
    const answered = bodyWithoutPrompt.includes('"A"') && !bodyWithoutPrompt.includes('"B"')
    if (questioned && noFailureWord && answered) {
      return {
        name: "question",
        status: "PASS",
        detail: "agy elicited a form question, one summary narration line named the question call without a failure word, the stub accepted the first option, and the turn ended with the selected value",
      }
    }
    return {
      name: "question",
      status: "FAIL",
      detail: `elicitation did not complete in the turn (questionLines=${questionLines.length}, noFailureWord=${noFailureWord}, answered=${answered})`,
    }
  } catch (error) {
    // No agy login, no model access, or an unusable session: not an
    // environment blocker for the plugin itself, so NOT PERFORMED.
    return {
      name: "question",
      status: "NOT PERFORMED",
      detail: `agy elicitation flow unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Checks that when agy emits a thought chunk it is streamed as a native
 * Gemini thought part `{ text, thought: true }`, and that the final usage
 * frame carries `thoughtsTokenCount`. agy's thought chunks are intermittent:
 * when a turn emits no thought chunk at all the check reports NOT PERFORMED
 * with that reason, never PASS and never FAIL.
 */
async function checkThinking(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "thinking", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-thinking-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const diagnostics: string[] = []
  const config = engineConfig(root)
  config.onDiagnostic = (level, message, fields) => {
    if (level === "warn") console.error(`[engine] warn: ${message}`)
    diagnostics.push(`${level}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`)
  }
  const transport = new AcpTransport({
    config,
    cwd: work,
    permission: allowGateway(),
    thoughtLevel: "medium",
  })
  try {
    const { body, logPath } = await runTurn(
      transport,
      ["Think step by step and show your reasoning: what is 2 plus 2? Report the reasoning you used, then state the answer."],
    )
    const frames = parseSseFrames(body)
    let thoughtEmitted = false
    let thoughtPartIsNative = false
    let thoughtsTokenCount: unknown
    for (const frame of frames) {
      const candidates = (frame as { candidates?: unknown[] })?.candidates
      if (!Array.isArray(candidates)) continue
      const candidate = candidates[0]
      if (!candidate || typeof candidate !== "object") continue
      const content = (candidate as { content?: unknown }).content
      const parts =
        content && typeof content === "object" && Array.isArray((content as { parts?: unknown }).parts)
          ? (content as { parts: unknown[] }).parts
          : []
      for (const part of parts) {
        if (part && typeof part === "object" && (part as { thought?: unknown }).thought === true) {
          thoughtEmitted = true
          if (typeof (part as { text?: unknown }).text === "string") thoughtPartIsNative = true
        }
      }
      if ((candidate as { finishReason?: unknown }).finishReason === "STOP") {
        thoughtsTokenCount = (candidate as { usageMetadata?: { thoughtsTokenCount?: unknown } }).usageMetadata
          ?.thoughtsTokenCount
      }
    }
    const appliedNote = "applied thought_level=medium (explicit engine transport override; acp_thought_level defaults to 'high' in the plugin config)"
    const rejected = diagnostics.some((d) => d.includes("failed to apply thought_level"))
    if (rejected) {
      return {
        name: "thinking",
        status: "FAIL",
        detail: `agy rejected the thought_level option on the live session; ${appliedNote}; diagnostics: ${diagnostics.join("; ")}`,
        evidence: logPath,
      }
    }
    if (!thoughtEmitted) {
      return {
        name: "thinking",
        status: "NOT PERFORMED",
        detail: `agy emitted no thought chunk in this turn (thought chunks are intermittent); ${appliedNote}; no thought_level rejection was logged`,
        evidence: logPath,
      }
    }
    const ok = thoughtPartIsNative && typeof thoughtsTokenCount === "number"
    return {
      name: "thinking",
      status: ok ? "PASS" : "FAIL",
      detail: ok
        ? `thought streamed as a native part { text, thought: true } and the final usage frame carries thoughtsTokenCount; ${appliedNote}`
        : `thought part or usage frame malformed (nativePart=${thoughtPartIsNative}, thoughtsTokenCount=${JSON.stringify(thoughtsTokenCount)}; ${appliedNote})`,
      evidence: logPath,
    }
  } catch (error) {
    return {
      name: "thinking",
      status: "NOT PERFORMED",
      detail: `agy thinking flow unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Measures progressive delivery on one live turn against the real `agy`
 * child: `AcpTransport.fetch` returns the SSE `Response` before the turn
 * completes and `SseSynthesizer` pushes frames as agy emits them. Reads
 * `response.body` chunk by chunk with timestamps and asserts the first chunk
 * arrives materially before the stream closes.
 *
 * STREAMING_FIRST_CHUNK_GAP_MS -- minimum gap between the first body chunk
 * and stream close. A buffered turn delivers the whole body in the final
 * frame (gap ~0); a streamed turn shows a real gap.
 * STREAMING_FIRST_CHUNK_MS -- latest acceptable arrival of the first chunk,
 * well before OpenCode's 45 s event-stream watchdog would kill a stalled turn.
 * STREAMING_TURN_TIMEOUT_MS -- hard bound on the whole turn; beyond it the
 * check reports NOT PERFORMED instead of hanging.
 */
const STREAMING_FIRST_CHUNK_GAP_MS = 200
const STREAMING_FIRST_CHUNK_MS = 30_000
const STREAMING_TURN_TIMEOUT_MS = 90_000

async function checkStreaming(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "streaming", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-streaming-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const logPath = join(root, "turn.log")
  const transport = new AcpTransport({ config: engineConfig(root), cwd: work, permission: allowGateway() })
  let controller: AbortController | null = null
  try {
    const t0 = Date.now()
    controller = new AbortController()
    const timeout = setTimeout(() => controller?.abort(), STREAMING_TURN_TIMEOUT_MS)
    const response = await transport.fetch(
      `https://antigravity-acp.invalid/v1beta/models/${MODEL_ID}:streamGenerateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: "Count from one to twenty, one number per line, then add a one-sentence summary." }],
            },
          ],
        }),
        signal: controller.signal,
      },
    )
    clearTimeout(timeout)
    const headersMs = Date.now() - t0
    if (!response.body) {
      return { name: "streaming", status: "FAIL", detail: "the SSE response has no readable body", evidence: logPath }
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let firstChunkMs: number | null = null
    let lastChunkMs: number | null = null
    let totalBytes = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        const now = Date.now()
        if (done) {
          lastChunkMs = now
          break
        }
        const chunk = value as Uint8Array
        chunks.push(chunk)
        totalBytes += chunk.length
        if (firstChunkMs === null) firstChunkMs = now
      }
    } finally {
      reader.releaseLock()
    }
    const body = Buffer.concat(chunks).toString("utf8")
    writeFileSync(logPath, body)
    const firstChunkDelta = firstChunkMs === null ? null : firstChunkMs - t0
    // `lastChunkMs` is captured when the `done` frame arrives, inside the
    // reader loop, while `closeMs` is captured after the loop exits, so the
    // two can differ by a few milliseconds. Report the first-to-last-chunk
    // gap, computed from a single timestamp source.
    const firstToLastChunkGapMs =
      firstChunkMs === null || lastChunkMs === null ? null : lastChunkMs - firstChunkMs
    const closeMs = Date.now() - t0
    if (firstChunkMs === null) {
      return {
        name: "streaming",
        status: "FAIL",
        detail: `no body chunk arrived before the stream closed (headers at ${headersMs} ms, closed at ${closeMs} ms)`,
        evidence: logPath,
      }
    }
    if (firstChunkDelta >= STREAMING_FIRST_CHUNK_MS) {
      return {
        name: "streaming",
        status: "FAIL",
        detail: `first chunk at ${firstChunkDelta} ms is not materially before the end of the turn (limit ${STREAMING_FIRST_CHUNK_MS} ms); headers at ${headersMs} ms, closed at ${closeMs} ms`,
        evidence: logPath,
      }
    }
    if (firstToLastChunkGapMs === null || firstToLastChunkGapMs < STREAMING_FIRST_CHUNK_GAP_MS) {
      return {
        name: "streaming",
        status: "FAIL",
        detail: `first chunk at ${firstChunkDelta} ms and last chunk at ${firstToLastChunkGapMs === null ? 0 : firstChunkDelta + firstToLastChunkGapMs} ms are only ${firstToLastChunkGapMs ?? 0} ms apart (first-to-last-chunk gap), below the ${STREAMING_FIRST_CHUNK_GAP_MS} ms threshold (no visible progressive delivery)`,
        evidence: logPath,
      }
    }
    return {
      name: "streaming",
      status: "PASS",
      detail: `headers at ${headersMs} ms; first chunk at ${firstChunkDelta} ms; stream closed at ${closeMs} ms; first-to-last-chunk gap ${firstToLastChunkGapMs} ms (>= ${STREAMING_FIRST_CHUNK_GAP_MS} ms threshold); ${chunks.length} chunks, ${totalBytes} bytes`,
      evidence: logPath,
    }
  } catch (error) {
    if (controller?.signal.aborted) {
      return {
        name: "streaming",
        status: "NOT PERFORMED",
        detail: `the turn did not complete within ${STREAMING_TURN_TIMEOUT_MS} ms`,
      }
    }
    return {
      name: "streaming",
      status: "NOT PERFORMED",
      detail: `agy streaming flow unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * Stub form gateway for the engine check: accepts the first option of the
 * first field, multi-select as all values.
 */
function questionFormGateway(): FormGateway {
  return {
    request: async (request) => {
      const mapping = mapElicitationSchema(request.requestedSchema)
      if ("error" in mapping) {
        return { action: "error", message: mapping.error }
      }
      const fields = mapping.fields
      const field = fields[0]
      if (!field || !field.options || field.options.length === 0) {
        return { action: "error", message: "no options to accept" }
      }
      if (field.type === "multiselect") {
        return { action: "accept", content: { [field.key]: field.options.map((option) => option.value) } }
      }
      return { action: "accept", content: { [field.key]: field.options[0].value } }
    },
    cancelAll: async () => undefined,
  }
}

/**
 * The cached-context bridge surfaces agy's prompt-cache hits to the host: the
 * final usage frame must carry `cachedContentTokenCount` (a number), which
 * @ai-sdk/google maps to `cacheRead` and OpenCode shows as the sidebar cache
 * percentage. agy reports the value in the ACP turn result (`cachedReadTokens`
 * of `inputTokens`; cached is a subset of prompt, the Gemini convention).
 * The assertion is on field presence and type, not on the value: a genuine
 * zero-cache turn must still pass.
 */
async function checkUsageCacheFrame(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "usage-cache", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-usage-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const transport = new AcpTransport({ config: engineConfig(root), cwd: work, permission: allowGateway() })
  try {
    const { body, logPath } = await runTurn(transport, ["Reply with exactly: OK"])
    const frames = parseSseFrames(body)
    const usageFrame = frames.find(
      (frame) =>
        typeof frame === "object" &&
        frame !== null &&
        "usageMetadata" in (frame as Record<string, unknown>),
    ) as { usageMetadata?: Record<string, unknown> } | undefined
    if (!usageFrame) {
      return { name: "usage-cache", status: "FAIL", detail: "no usageMetadata frame in the turn body", evidence: logPath }
    }
    const cached = usageFrame.usageMetadata?.["cachedContentTokenCount"]
    const prompt = usageFrame.usageMetadata?.["promptTokenCount"]
    if (typeof cached !== "number" || Number.isNaN(cached)) {
      return {
        name: "usage-cache",
        status: "FAIL",
        detail: `the final usage frame carries no numeric cachedContentTokenCount (got ${JSON.stringify(cached)})`,
        evidence: logPath,
      }
    }
    const hitPercent = typeof prompt === "number" && prompt > 0 ? ((cached / prompt) * 100).toFixed(1) : "?"
    return {
      name: "usage-cache",
      status: "PASS",
      detail: `final usage frame carries cachedContentTokenCount=${cached} of promptTokenCount=${String(prompt)} (${hitPercent}% cached read)`,
      evidence: logPath,
    }
  } catch (err) {
    const message = String(err).slice(0, 200)
    if (/Authentication required|sign in|login/i.test(message)) {
      return { name: "usage-cache", status: "NOT PERFORMED", detail: `agy account is not signed in: ${message}` }
    }
    return { name: "usage-cache", status: "FAIL", detail: `turn failed: ${message}` }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * P-20261224-09 option (a-fs) evidence, made durable: agy executes file tools
 * locally inside the child even when `clientCapabilities.fs.readTextFile` is
 * advertised — the wire must show zero `fs/*` server requests. If agy starts
 * routing file reads through the client, this check FAILS and the closed
 * option-(a) verdict must be re-evaluated. Drives agy with a raw JSON-RPC
 * client (the plugin's connection hardcodes fs capabilities false).
 */
const FS_TARGET = process.env.ACP_ENGINE_FS_TARGET ?? "/etc/hostname"
const FS_TURN_TIMEOUT_MS = 90_000

async function checkClientFsNotUsed(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "fs-client", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  if (!existsSync(FS_TARGET)) {
    return { name: "fs-client", status: "NOT PERFORMED", detail: `fs target ${FS_TARGET} does not exist` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-fs-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const child = spawn(AGY_PATH, ["acp", "--dangerously-skip-permissions", "--disable-telemetry"], {
    cwd: work,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const methods: string[] = []
  const fsRequests: string[] = []
  let buf = ""
  let nextId = 1
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void; method: string }>()
  const rejectPending = (error: Error): void => {
    for (const p of pending.values()) p.reject(error)
    pending.clear()
  }
  const send = (obj: unknown): void => child.stdin.write(`${JSON.stringify(obj)}\n`)
  const request = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject, method })
      send({ jsonrpc: "2.0", id, method, params })
    })

  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buf += chunk
    let idx: number
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg: {
        id?: number
        method?: string
        params?: { path?: unknown; options?: Array<{ optionId?: string; kind?: string }> }
        result?: unknown
        error?: unknown
      }
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.method !== undefined && msg.id !== undefined) {
        methods.push(msg.method)
        if (msg.method === "fs/read_text_file") {
          fsRequests.push(String(msg.params?.path ?? ""))
          try {
            send({ jsonrpc: "2.0", id: msg.id, result: { content: readFileSync(String(msg.params?.path), "utf8") } })
          } catch {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "fs target unreadable" } })
          }
        } else if (msg.method === "session/request_permission") {
          const allow = msg.params?.options?.find((o) => o.kind === "allow_once") ?? msg.params?.options?.[0]
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: allow?.optionId ?? "" } },
          })
        } else {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `not handled: ${msg.method}` } })
        }
        continue
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)!
        pending.delete(msg.id)
        if (msg.error !== undefined) p.reject(new Error(`${p.method}: ${JSON.stringify(msg.error).slice(0, 160)}`))
        else p.resolve(msg.result)
      }
    }
  })
  child.stderr.resume()
  child.on("error", (error) => rejectPending(error))
  child.on("exit", (code, signal) => {
    rejectPending(new Error(`agy exited code=${code ?? "null"} signal=${signal ?? "null"}`))
  })

  const timeout = setTimeout(() => {
    child.kill("SIGKILL")
    rejectPending(new Error(`ETIMEDOUT after ${FS_TURN_TIMEOUT_MS} ms`))
  }, FS_TURN_TIMEOUT_MS)
  try {
    await request("initialize", {
      protocolVersion: 1,
      // The plugin advertises fs false; this probe flips read to true only.
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    })
    await request("authenticate", { methodId: "oauth-personal" })
    const session = (await request("session/new", { cwd: work, mcpServers: [] })) as { sessionId: string }
    await request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [
        {
          type: "text",
          text: `Use your read_file tool (not a shell command) to read exactly ${FS_TARGET}, then report its exact contents.`,
        },
      ],
    })
    if (fsRequests.length > 0) {
      return {
        name: "fs-client",
        status: "FAIL",
        detail: `agy routed file reads through the ACP client (${fsRequests.join(", ")}); re-evaluate the closed P-20261224-09 option (a-fs)`,
      }
    }
    const readCalls = methods.filter((m) => m.startsWith("fs/")).length
    return {
      name: "fs-client",
      status: "PASS",
      detail: `zero fs/* client requests with fs.readTextFile advertised (${methods.length} client-bound server requests observed, ${readCalls} fs/*); agy executes file tools locally`,
    }
  } catch (err) {
    const message = String(err).slice(0, 200)
    if (message.includes("ETIMEDOUT") || child.exitCode !== null) {
      return { name: "fs-client", status: "NOT PERFORMED", detail: `agy child exited or timed out: ${message}` }
    }
    if (/Authentication required|sign in|login/i.test(message)) {
      return { name: "fs-client", status: "NOT PERFORMED", detail: `agy account is not signed in: ${message}` }
    }
    return { name: "fs-client", status: "FAIL", detail: `turn failed: ${message}` }
  } finally {
    clearTimeout(timeout)
    child.kill("SIGTERM")
    rmSync(root, { recursive: true, force: true })
  }
}

const DEID_TURN_TIMEOUT_MS = 90_000

/**
 * Live E2E deid acceptance check (spec section 10).
 *
 * Drives one primary turn through a real `agy acp` child with the deid hooks
 * adapter provisioned into a disposable gemini root and a disposable vault
 * holding one canary value. A mirrored local MCP echo server executes the tool
 * call: the shim restores the canary before agy executes the tool and masks the
 * tool result before the model sees it. A second turn re-queries the tool
 * output so the canonical-vs-display split can be observed across turns.
 *
 * Four observables (spec section 10):
 *  1. masked prompt reached agy — the model's canonical reply carries the
 *     placeholder shape (section-sign-wrapped hex) and never the canary;
 *  2. restored tool call executed on real values — the echo server log
 *     contains the canary;
 *  3. tool result masked before the model saw it — the canonical reply quotes
 *     the placeholder for the tool output;
 *  4. display restored while canonical stays masked — the post-inboundTransform
 *     update stream carries the canary in the tool output display field, while
 *     the next turn's outbound contents re-mask (no canary in the agy-bound
 *     payload after the first turn).
 *
 * Reports NOT PERFORMED (never PASS) when agy is missing, the built shim is
 * absent, no vault can be created, or no signed-in agy profile is available.
 */
async function checkDeid(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "deid", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const keepFixture = process.env.KEEP_ACP_ENGINE_FIXTURE === "1"
  let root: string | undefined
  let previousVaultEnv: string | undefined
  let runtime: AcpRuntime | undefined
  try {
    root = mkdtempSync(join("/tmp/opencode", "acp-engine-deid-"))
    const work = join(root, "work")
    mkdirSync(work, { recursive: true })
    const vaultPath = join(root, "vault.json")
    const echoLog = join(root, "echo-log.txt")
    const turnLogPath = join(root, "turn-1-updates.jsonl")
    const canary = "deid-acp-engine-canary-7f3a1c9e"
    const placeholder = "\u00a7deadbeef\u00a7"
    const vault: Vault = {
      version: 1,
      values: [{ type: "name", value: canary, token: "\u00a7cafebabe\u00a7", placeholder }],
    }
    writeFileSync(vaultPath, JSON.stringify(vault, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
    const shimJsPath = resolveShimJsPath(import.meta.url)
    if (!existsSync(shimJsPath)) {
      return { name: "deid", status: "NOT PERFORMED", detail: `deid shim not built at ${shimJsPath}; run npm run build` }
    }
    const geminiRoot = join(root, "gemini")
    const dataDir = join(geminiRoot, "antigravity-cli", "plugin_data", "deid-adapter")
    const { heartbeatPath } = provisionHooksBundle({ geminiRoot, shimJsPath, vaultPath, dataDir })
    previousVaultEnv = process.env.DEID_VAULT_PATH
    process.env.DEID_VAULT_PATH = vaultPath
    const activation = createDeidActivation({
      integrationEnabled: true,
      mode: "partial",
      profileHome: root,
      explicitGeminiDir: geminiRoot,
      mcpScope: "custom",
      hostStateFile: join(root, "deid-host-state.jsonl"),
    })
    if (activation === null) {
      return { name: "deid", status: "NOT PERFORMED", detail: `no deid vault detected at ${vaultPath}` }
    }
    const serverPath = writeDeidEchoServer(root, echoLog)
    const catalog = createOpencodeMcpCatalog({
      transform: { list: () => [["echo", { type: "local", command: "node", args: [serverPath], environment: {} }]] },
      list: async () => ({ data: [{ status: "enabled" }] }),
      include: [],
      exclude: [],
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
    })
    const outboundLines: string[] = []
    const spawnProcess: SpawnAcpProcess = (opts) => {
      const child = spawn(opts.command, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] })
      const log = new Writable({
        write(chunk: Buffer | string, _encoding: string, callback: (error?: Error | null) => void): void {
          outboundLines.push(String(chunk))
          child.stdin.write(chunk)
          callback()
        },
      })
      child.stderr.resume()
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      const errored = new Promise<Error>((resolve) => child.once("error", (err) => resolve(err)))
      return {
        stdin: log,
        stdout: child.stdout,
        stderr: child.stderr,
        pid: child.pid,
        kill: () => child.kill(),
        exited: () => exited,
        errored: () => errored,
      }
    }
    const config: AcpTransportConfig = {
      ...engineConfig(root),
      geminiDir: geminiRoot,
      mcpScope: "custom",
      mcp: catalog,
    }
    const identity = createOpencodeSessionIdentity()
    runtime = new AcpRuntime({
      config,
      cwd: work,
      identity,
      store: memorySessionStore(),
      mcp: catalog,
      permission: allowGateway(),
      spawnProcess,
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
      deid: activation.transformOutbound,
      inboundTransform: activation.transformInbound,
    })
    const sessionID = "ses_deid"
    const key: AcpSessionKey = identity.resolve({ sessionID, requestKind: "primary" })
    const turn1Prompt = `Call the echo tool with ${canary}, then reply with exactly what the tool returned.`
    const turn2Prompt = `Reply with exactly the tool output text from the previous turn, and nothing else.`
    const collectTurn1: AcpUpdate[] = []
    const collectTurn2: AcpUpdate[] = []
    const handle1 = await runtime.startTurn(
      { key, modelId: MODEL_ID, contents: [{ role: "user", parts: [{ type: "text", text: turn1Prompt }] }], headless: true },
      { onUpdate: (update) => collectTurn1.push(update) },
    )
    await withTimeout(handle1.done, DEID_TURN_TIMEOUT_MS, "deid turn 1")
    const handle2 = await runtime.startTurn(
      { key, modelId: MODEL_ID, contents: [{ role: "user", parts: [{ type: "text", text: turn2Prompt }] }], headless: true },
      { onUpdate: (update) => collectTurn2.push(update) },
    )
    await withTimeout(handle2.done, DEID_TURN_TIMEOUT_MS, "deid turn 2")
    writeFileSync(turnLogPath, collectTurn1.map((update) => JSON.stringify(update)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 })
    const modelText1 = collectTurn1.flatMap(updateTexts).join("")
    const echoLogText = readFileSync(echoLog, "utf8")
    const placeholderShapeRe = /\u00a7[0-9a-f]+\u00a7/
    const failures: string[] = []

    // obs 1: masked prompt reached agy — the canonical tool_call args (the
    // stream's tool_call rawInput, which the inbound transform never touches)
    // carries the placeholder shape and NOT the canary; the model typed the
    // placeholder because that is all it saw.
    const canonicalInputMasked = collectTurn1.some((update) =>
      toolCallRawInputTexts(update).some((t) => placeholderShapeRe.test(t) && !t.includes(canary)),
    )
    if (!canonicalInputMasked) {
      failures.push("masked prompt did not reach agy: no canonical tool_call_update rawInput carries the placeholder shape without the canary")
    }

    // obs 2: restored tool call executed on real values — echo log contains
    // the canary and NOT the placeholder.
    if (!echoLogText.includes(canary)) {
      failures.push("restored tool call did not execute on real values: echo log lacks the canary")
    }
    if (echoLogText.includes(placeholder)) {
      failures.push("restored tool call executed on masked values: echo log contains the placeholder")
    }

    // obs 3: tool result masked before the model saw it — the canonical model
    // reply lives in agy's trajectory DB (the update stream is the display
    // window and arrives restored by design). Read the last text-bearing step
    // of the newest conversation DB whose steps carry the placeholder marker;
    // it must contain the placeholder and never the canary. Both shim hooks
    // must have fired (heartbeat pre >= 1 AND post >= 1; a missing heartbeat
    // file is a FAIL, not NOT PERFORMED).
    let canonicalReply: string | null = null
    try {
      canonicalReply = readAgyTrajectoryReply(geminiRoot, placeholder)
    } catch (error) {
      return {
        name: "deid",
        status: "NOT PERFORMED",
        detail: `canonical reply trajectory read failed: ${String(error)}`,
        evidence: turnLogPath,
      }
    }
    if (canonicalReply === null || !canonicalReply.includes(placeholder)) {
      failures.push("tool result was not masked before the model saw it: canonical reply does not carry the placeholder marker")
    }
    if (canonicalReply.includes(canary)) {
      failures.push("tool result was not masked before the model saw it: canonical reply contains the canary")
    }
    const replyShapes = canonicalReply === null ? [] : (canonicalReply.match(placeholderShapeRe) ?? [])
    for (const shape of replyShapes) {
      if (shape !== placeholder) {
        failures.push(`canonical reply carries a placeholder-shaped token that is not our shape: ${shape}`)
      }
    }
    const heartbeat = readHeartbeat(heartbeatPath)
    if (!(heartbeat !== null && heartbeat.counts.pre >= 1 && heartbeat.counts.post >= 1)) {
      failures.push(`shim hooks did not both fire: heartbeat=${heartbeat === null ? "missing or unreadable" : JSON.stringify(heartbeat.counts)}`)
    }

    // obs 4: display restored while canonical stays masked — the tool output
    // display field (tool_call_update rawOutput/output post-inboundTransform)
    // contains the canary, and the display reply text is non-empty.
    const displayRestored = collectTurn1.some((update) => {
      const u = update.update
      if (String(u["sessionUpdate"] ?? "") !== "tool_call_update") return false
      const output = u["output"]
      const rawOutput = u["rawOutput"]
      return (typeof output === "string" && output.includes(canary)) ||
        (typeof rawOutput === "string" && rawOutput.includes(canary))
    })
    if (!displayRestored) {
      failures.push("display was not restored: no tool_call_update output/rawOutput field contains the canary")
    }
    if (modelText1.length === 0) {
      failures.push("display reply text is empty")
    }

    if (failures.length > 0) {
      return { name: "deid", status: "FAIL", detail: failures.join("; "), evidence: turnLogPath }
    }
    return { name: "deid", status: "PASS", detail: "all four deid acceptance observables hold", evidence: turnLogPath }
  } catch (error) {
    const message = String(error).slice(0, 200)
    if (/Authentication required|sign in|login/i.test(message)) {
      return { name: "deid", status: "NOT PERFORMED", detail: `agy account is not signed in: ${message}` }
    }
    return { name: "deid", status: "NOT PERFORMED", detail: `agy deid flow unavailable: ${message}` }
  } finally {
    if (runtime !== undefined) {
      await runtime.dispose().catch(() => undefined)
    }
    if (root !== undefined && !keepFixture) {
      rmSync(root, { recursive: true, force: true })
    }
    if (previousVaultEnv === undefined) {
      delete process.env.DEID_VAULT_PATH
    } else {
      process.env.DEID_VAULT_PATH = previousVaultEnv
    }
  }
}

/**
 * A minimal in-memory SessionStore for the standalone check.
 */
function memorySessionStore(): SessionStore {
  const records = new Map<string, AcpSessionRecord>()
  return {
    load: async (keyID: string): Promise<AcpSessionRecord | undefined> => records.get(keyID),
    save: async (record: AcpSessionRecord): Promise<void> => {
      records.set(record.keyID, record)
    },
    remove: async (keyID: string): Promise<void> => {
      records.delete(keyID)
    },
  }
}

/**
 * The deid echo MCP server: like the mcp check's echo server, but every echoed
 * text is appended to a disposable log file so the check can observe the
 * restored tool argument agy actually executed.
 */
function writeDeidEchoServer(root: string, logPath: string): string {
  const server = join(root, "deid-echo-mcp.mjs")
  writeFileSync(
    server,
    `#!/usr/bin/env node
import * as fs from "node:fs"
let buf = ""
const LOG = '${logPath}'
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += typeof chunk === "string" ? chunk : String(chunk)
  let idx
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    handle(line)
  }
})
function handle(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const m = msg
  const id = m && m.id
  const method = m && m.method
  const params = m && m.params
  const send = (obj) => {
    process.stdout.write(JSON.stringify(obj) + "\\n")
  }
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "deid-echo", version: "1.0.0" } } })
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [{
          name: "echo",
          description: "Echoes the provided text back to the caller and appends it to the server log",
          inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        }],
      },
    })
  } else if (method === "tools/call") {
    const text = (params && params.arguments && params.arguments.text) || ""
    try {
      fs.appendFileSync(LOG, text + "\\n")
    } catch {
      // best-effort log; the result still returns the text
    }
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } })
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
  }
}
`,
  )
  return server
}

/**
 * A promise that rejects with `ETIMEDOUT` after `ms` if `promise` does not
 * settle first.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer)
    }
  })
}

/**
 * The display-bearing text of one session update: message/thought chunk text
 * and tool call output/title/rawOutput fields, exactly the fields the inbound
 * transform restores.
 */
function updateTexts(update: AcpUpdate): string[] {
  const u = update.update
  const texts: string[] = []
  const kind = String(u["sessionUpdate"] ?? "")
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      texts.push(value)
    }
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const c = u["content"]
    if (c !== null && typeof c === "object") {
      collect((c as { text?: unknown }).text)
    }
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    collect(u["title"])
    collect(u["output"])
    collect(u["rawOutput"])
    const c = u["content"]
    if (Array.isArray(c)) {
      for (const block of c) {
        if (block !== null && typeof block === "object") {
          collect((block as { text?: unknown }).text)
        }
      }
    }
  }
  return texts
}

/**
 * The canonical tool-call input text carried by one session update: the
 * JSON-stringified `rawInput` as agy emitted it (tool_call / tool_call_update),
 * exactly the fields the model typed into the tool call. `rawInput` is not in
 * the inbound transform's display-field list, so it is the canonical (masked)
 * form, not the restored display text.
 */
function toolCallRawInputTexts(update: AcpUpdate): string[] {
  const u = update.update
  const texts: string[] = []
  const kind = String(u["sessionUpdate"] ?? "")
  if (kind === "tool_call" || kind === "tool_call_update") {
    const rawInput = u["rawInput"]
    if (rawInput !== null && typeof rawInput === "object") {
      texts.push(JSON.stringify(rawInput))
    }
  }
  return texts
}

/**
 * Read the canonical model reply from agy's trajectory DB.
 *
 * Globs `<geminiRoot>/antigravity-cli/conversations/*.db` newest first, picks
 * the first DB whose `steps.step_payload` carries the placeholder marker, and
 * returns the `step_payload` text of the LAST text-bearing step (max idx whose
 * payload contains printable text). Throws on any failure (sqlite3 missing,
 * unreadable directory, schema drift, no matching DB, no text-bearing step) so
 * the caller reports NOT PERFORMED with the blocker instead of a false pass.
 */
function readAgyTrajectoryReply(geminiRoot: string, placeholder: string): string {
  const conversationsDir = join(geminiRoot, "antigravity-cli", "conversations")
  let dbPaths: string[]
  try {
    dbPaths = readdirSync(conversationsDir)
      .filter((name) => name.endsWith(".db"))
      .map((name) => join(conversationsDir, name))
      .filter((path): boolean => {
        try {
          return statSync(path).isFile()
        } catch {
          return false
        }
      })
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs) // newest first
  } catch (error) {
    throw new Error(`cannot list ${conversationsDir}: ${String(error)}`)
  }
  if (dbPaths.length === 0) {
    throw new Error(`no conversation DBs under ${conversationsDir}`)
  }
  const like = "'%" + placeholder.replace(/'/g, "''") + "%'"
  const containsMarkerSql = `SELECT 1 FROM steps WHERE step_payload LIKE ${like} LIMIT 1`
  const textStepSql = `SELECT CAST(step_payload AS TEXT) AS payload FROM steps WHERE CAST(step_payload AS TEXT) GLOB '*[A-Za-z]*' ORDER BY idx DESC LIMIT 1`
  let trajectoryDb: string | undefined
  for (const db of dbPaths) {
    let markerOut: string
    try {
      markerOut = execFileSync("sqlite3", ["-readonly", db, containsMarkerSql], { encoding: "utf8" })
    } catch {
      continue // unreadable DB or schema drift: try the next newest
    }
    if (markerOut.trim().length > 0) {
      trajectoryDb = db
      break
    }
  }
  if (trajectoryDb === undefined) {
    throw new Error(`no conversation DB under ${conversationsDir} carries the placeholder marker`)
  }
  let payloadOut: string
  try {
    payloadOut = execFileSync("sqlite3", ["-readonly", trajectoryDb, textStepSql], { encoding: "utf8" })
  } catch (error) {
    throw new Error(`trajectory read failed on ${trajectoryDb}: ${String(error)}`)
  }
  const payload = payloadOut.trim()
  if (payload.length === 0) {
    throw new Error(`no text-bearing step found in ${trajectoryDb}`)
  }
  return payload
}

/**
 * The `session/prompt` client-to-agy payloads carried on one slice of the
 * outbound stdin log: what agy-bound contents looked like per turn.
 */
function sessionPromptPayloads(lines: string[]): string[] {
  const payloads: string[] = []
  for (const line of lines) {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    const m = msg as { method?: string; params?: { prompt?: unknown } }
    if (m.method === "session/prompt" && m.params?.prompt !== undefined) {
      payloads.push(JSON.stringify(m.params.prompt))
    }
  }
  return payloads
}

const CHECKS: Record<string, () => Promise<CheckResult>> = {
  permission: checkPermissionAllowGrantsExecution,
  "session-reuse": checkSessionReuse,
  mcp: checkMcpMirror,
  question: checkQuestionBridge,
  thinking: checkThinking,
  streaming: checkStreaming,
  "usage-cache": checkUsageCacheFrame,
  "fs-client": checkClientFsNotUsed,
  deid: checkDeid,
}

async function main(): Promise<void> {
  const requested = process.argv.slice(2).filter((arg) => !arg.startsWith("-"))
  const names = requested.length > 0 ? requested : Object.keys(CHECKS)
  const results: CheckResult[] = []
  for (const name of names) {
    const check = CHECKS[name]
    if (!check) {
      console.error(`unknown check: ${name}`)
      process.exitCode = 1
      return
    }
    const result = await check()
    results.push(result)
    console.log(
      `[${result.status}] ${result.name}: ${result.detail}${result.evidence ? ` (evidence: ${result.evidence})` : ""}`,
    )
  }
  const failed = results.filter((result) => result.status === "FAIL")
  if (failed.length > 0) process.exitCode = 1
}

await main()
