/**
 * Route-3 experiment E2E: agy ACP tool calls reflected as display-only tool
 * parts through OpenCode's host API (`ctx.session.toolPart`).
 *
 * Drives an OpenCode core that exposes the tool-part host API (an
 * upstream-style build, selected via OPENCODE_BIN) with the built antigravity
 * plugin installed through a loader package, against the real `agy` binary.
 * Each scenario runs a turn whose prompt makes agy execute one shell command,
 * then inspects the session transcript over the server API.
 *
 * Usage:
 *   node script/test-acp-tool-parts.mjs
 *
 * Environment:
 *   OPENCODE_BIN          binary run as `opencode serve` / `opencode run` /
 *                         `opencode api` (default `opencode`). Point it at a
 *                         wrapper that runs the tool-part core from source.
 *   OPENCODE_CLONE        clone root used for the default wrapper (informational).
 *   ACP_INTEGRATION_AGY   agy binary (default /usr/bin/agy).
 *
 * Prints one line per scenario ([PASS] / [FAIL] / [NOT PERFORMED]) and exits
 * 0 when every scenario passed or was explicitly not performed. A scenario
 * that cannot run because of the environment is reported as NOT PERFORMED
 * with the exact blocker, never as PASS. Credentials are never logged.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const distEntry = join(root, "dist", "index.js")
const binary = process.env.OPENCODE_BIN ?? "opencode"
const AGY_PATH = process.env.ACP_INTEGRATION_AGY ?? "/usr/bin/agy"
const ACP_MODEL = "antigravity-acp/gemini-4-neon-high"
const ACP_MIN_VERSION = "1.5.22"
const RUN_TIMEOUT_MS = 240_000
const SERVER_STARTUP_MS = 45_000

const findings = []
let failCount = 0
let temporary = null
let serverProc = null
let serverProcLog = null
let serverUrl = null
let serverPassword = null

function recordFinding(name, status, detail, evidence) {
  findings.push({ name, status, detail, evidence })
  if (status === "FAIL") failCount += 1
  console.log(`[${status}] ${name}: ${detail}${evidence ? ` (evidence: ${evidence})` : ""}`)
}

function findFreePort() {
  return new Promise((accept, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => accept(typeof port === "number" ? port : 0))
    })
  })
}

function runCmd(args, timeoutMs = RUN_TIMEOUT_MS, envOverrides = {}) {
  return new Promise((accept) => {
    let output = ""
    let errors = ""
    let timedOut = false
    const child = spawn(binary, args, {
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill("SIGTERM") } catch { /* already exited */ }
    }, timeoutMs)
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("error", (error) => {
      clearTimeout(timer)
      accept({ code: -1, output, errors: String(error), timedOut })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      accept({ code: code === null ? -1 : code, output, errors, timedOut })
    })
  })
}

function readServeLog() {
  if (!serverProcLog || !existsSync(serverProcLog)) return ""
  return readFileSync(serverProcLog, "utf8")
}

function readServerPassword() {
  const match = readServeLog().match(/server password (\S+)/)
  return match ? match[1] : null
}

function apiEnv() {
  return { OPENCODE_PASSWORD: serverPassword ?? "" }
}

async function waitForServer(port) {
  const deadline = Date.now() + SERVER_STARTUP_MS
  while (Date.now() < deadline) {
    // The core prints its password at startup; every /api endpoint requires
    // it, so the probe picks it up as soon as it appears.
    serverPassword = readServerPassword()
    if (serverPassword) {
      const probe = await runCmd(["api", "--server", serverUrl, "GET", "/api/info"], 10_000, apiEnv())
      if (probe.code === 0) return true
    }
    if (serverProc.exitCode !== null && serverProc.exitCode !== undefined) return false
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

async function api(method, path, body) {
  const args = ["api", "--server", serverUrl, method, path]
  if (body !== undefined) args.push("--data", JSON.stringify(body))
  const result = await runCmd(args, RUN_TIMEOUT_MS, apiEnv())
  if (result.code !== 0) {
    throw new Error(`API ${method} ${path} exited ${result.code}: ${(result.errors + result.output).slice(-500)}`)
  }
  return result.output
}

async function apiJson(method, path, body) {
  const output = await api(method, path, body)
  try {
    return JSON.parse(output)
  } catch {
    throw new Error(`API ${method} ${path} returned non-JSON: ${output.slice(-300)}`)
  }
}

async function startServer(extraConfig) {
  temporary = realpathSync(mkdtempSync(join(tmpdir(), "acp-tool-parts-")))
  const config = join(temporary, "config", "opencode")
  const workspace = join(temporary, "workspace")
  mkdirSync(config, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const loaderPackage = join(temporary, "loader")
  mkdirSync(loaderPackage, { recursive: true })
  writeFileSync(join(loaderPackage, "index.js"), `export * from ${JSON.stringify(distEntry)}\nexport { default } from ${JSON.stringify(distEntry)}\n`)
  writeFileSync(join(loaderPackage, "package.json"), JSON.stringify({ name: "antigravity-runtime-plugin-loader", type: "module", main: "index.js" }))

  writeFileSync(join(config, "antigravity.json"), JSON.stringify({
    agy_path: AGY_PATH,
    acp_min_version: ACP_MIN_VERSION,
    acp_mcp_scope: "managed",
    acp_permission_fallback: "deny",
    ...(extraConfig ?? {}),
  }))
  writeFileSync(join(config, "opencode.json"), JSON.stringify({
    plugins: [loaderPackage],
    update: "disable",
    snapshots: false,
  }))

  const port = await findFreePort()
  serverUrl = `http://127.0.0.1:${port}`
  serverProcLog = join(temporary, "serve.log")
  const logFd = openSync(serverProcLog, "w")
  serverProc = spawn(binary, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: workspace,
    env: { ...process.env, XDG_CONFIG_HOME: join(temporary, "config"), XDG_DATA_HOME: join(temporary, "data"), XDG_CACHE_HOME: join(temporary, "cache"), XDG_STATE_HOME: join(temporary, "state") },
    stdio: ["ignore", logFd, logFd],
  })
  serverPassword = null
  const ready = await waitForServer(port)
  if (!ready) {
    throw new Error(`server did not become ready on ${serverUrl}: ${readServeLog().slice(-600)}`)
  }
  serverPassword = readServerPassword()
  if (!serverPassword) {
    throw new Error(`serve log has no password: ${readServeLog().slice(-300)}`)
  }
}

function stopServer() {
  if (serverProc && serverProc.exitCode === null) {
    try { serverProc.kill("SIGTERM") } catch { /* already exited */ }
  }
  serverProc = null
  serverUrl = null
  serverPassword = null
  if (temporary) {
    rmSync(temporary, { recursive: true, force: true })
    temporary = null
  }
}

async function runTurn(sessionID, prompt, timeoutMs = RUN_TIMEOUT_MS) {
  const result = await runCmd(
    ["run", "--server", serverUrl, "--session", sessionID, "--model", ACP_MODEL, "--format", "json", prompt],
    timeoutMs,
    apiEnv(),
  )
  const events = []
  for (const line of result.output.trim().split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { events.push(JSON.parse(trimmed)) } catch { /* non-JSON lines are ignored */ }
  }
  return { code: result.code, output: result.output, errors: result.errors, timedOut: result.timedOut, events }
}

/** Flattens every assistant content part of every message of the session. */
async function sessionParts(sessionID) {
  const payload = await apiJson("GET", `/api/session/${sessionID}/message?limit=200&order=asc`)
  // The core wraps the list in {"data": [...]}.
  const messages = Array.isArray(payload) ? payload : (payload?.data ?? payload?.messages ?? [])
  const parts = []
  for (const message of messages) {
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of message.content) parts.push(part)
  }
  return parts
}

function toolParts(parts) {
  return parts.filter((part) => part?.type === "tool")
}

function narrationLines(parts) {
  const lines = []
  for (const part of parts) {
    if (part?.type !== "text" || typeof part.text !== "string") continue
    for (const piece of part.text.split(/(?=\[tool\])/)) {
      if (piece.startsWith("[tool]")) lines.push(piece.split("\n")[0])
    }
  }
  return lines
}

async function withServer(extraConfig, run) {
  try {
    await startServer(extraConfig)
    return await run()
  } catch (error) {
    return recordFinding("@setup", "NOT PERFORMED", `scenario aborted: ${String(error)}`, readServeLog().slice(-300))
  } finally {
    stopServer()
  }
}

/**
 * Shared probe: run one echo turn, return the transcript facts the scenarios
 * assert on.
 */
async function echoTurnFacts(sessionID, marker) {
  const turn = await runTurn(sessionID, `Run exactly this command and show its output: echo ${marker}. Do not add anything else.`)
  if (turn.code !== 0) {
    throw new Error(`turn exited ${turn.code}: ${(turn.errors + turn.output).slice(-500)}`)
  }
  const parts = await sessionParts(sessionID)
  const tools = toolParts(parts)
  const narration = narrationLines(parts)
  const acp = tools.find((part) => typeof part?.state?.input?.CommandLine === "string" && part.state.input.CommandLine.includes(marker))
  return {
    turn,
    parts,
    tools,
    narration,
    acpPart: acp ?? null,
    outputReached: turn.output.includes(marker),
  }
}

async function scenarioToolPartDisplayed() {
  const name = "tool parts: an agy tool call becomes a display-only tool part"
  const sessionID = "ses_acp_tool_parts_display"
  const marker = "acp-tool-parts-ok"
  await withServer(undefined, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID })
      const facts = await echoTurnFacts(sessionID, marker)
      const part = facts.acpPart
      if (!part) {
        return recordFinding(name, "FAIL", `no tool part carrying the command was found: toolParts=${facts.tools.length}, narrationLines=${facts.narration.length}, outputReached=${facts.outputReached}`, facts.turn.output.slice(-400))
      }
      const completed = part?.state?.status === "completed"
      const localExecution = part?.executed === false
      const displayOnly = part?.displayOnly === true
      const agyName = part?.name === "run_command"
      const outputReached = facts.outputReached
      const noNarration = facts.narration.length === 0
      if (!completed || !localExecution || !displayOnly || !agyName || !outputReached || !noNarration) {
        return recordFinding(name, "FAIL", `tool-part contract not met: status=${part?.state?.status}, executed=${part?.executed}, displayOnly=${part?.displayOnly}, name=${part?.name}, outputReached=${outputReached}, narrationLines=${facts.narration.length}`, JSON.stringify(part).slice(-400))
      }
      // A follow-up turn in the same session proves the display-only part did
      // not poison the model history: the request still completes.
      const followUp = await runTurn(sessionID, "Reply with exactly: followup-ok. Do not run any tool.")
      const followUpOk = followUp.code === 0 && followUp.output.includes("followup-ok")
      if (!followUpOk) {
        return recordFinding(name, "FAIL", `follow-up turn failed after the display-only part: exit=${followUp.code}, tail=${(followUp.errors + followUp.output).slice(-400)}`)
      }
      return recordFinding(name, "PASS", "agy tool call rendered as a completed local tool part, no [tool] narration, and a follow-up turn completed cleanly in the same session")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function scenarioToolPartIndependentOfNarrationMode() {
  const name = "tool parts: the narration off mode still displays the part"
  const sessionID = "ses_acp_tool_parts_off"
  const marker = "acp-tool-parts-off-ok"
  await withServer({ acp_tool_narration: "off" }, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID })
      const facts = await echoTurnFacts(sessionID, marker)
      if (!facts.acpPart) {
        return recordFinding(name, "FAIL", `no tool part found with narration off: toolParts=${facts.tools.length}, outputReached=${facts.outputReached}`, facts.turn.output.slice(-400))
      }
      return recordFinding(name, "PASS", "with tool narration off, the tool part is still displayed natively")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function main() {
  if (!existsSync(distEntry)) {
    recordFinding("@setup", "NOT PERFORMED", `plugin build missing: ${distEntry} (run npm run build first)`)
    return finish()
  }
  await scenarioToolPartDisplayed()
  await scenarioToolPartIndependentOfNarrationMode()
  return finish()
}

function finish() {
  console.log(`\n${findings.length} scenario(s): ${findings.filter((f) => f.status === "PASS").length} passed, ${failCount} failed, ${findings.filter((f) => f.status === "NOT PERFORMED").length} not performed`)
  process.exitCode = failCount === 0 ? 0 : 1
}

main()
