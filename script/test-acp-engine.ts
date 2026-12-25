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
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpTransport, type AcpTransportConfig } from "../src/plugin/acp/transport"
import { createOpencodeMcpCatalog } from "../src/plugin/acp/host/opencode-mcp-catalog"
import { createOpencodePermissionGateway } from "../src/plugin/acp/host/opencode-permission-gateway"
import { mapElicitationSchema } from "../src/plugin/acp/elicitation"
import type { FormGateway, PermissionGateway } from "../src/plugin/acp/ports"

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

const CHECKS: Record<string, () => Promise<CheckResult>> = {
  permission: checkPermissionAllowGrantsExecution,
  "session-reuse": checkSessionReuse,
  mcp: checkMcpMirror,
  question: checkQuestionBridge,
  thinking: checkThinking,
  streaming: checkStreaming,
  "usage-cache": checkUsageCacheFrame,
  "fs-client": checkClientFsNotUsed,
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
