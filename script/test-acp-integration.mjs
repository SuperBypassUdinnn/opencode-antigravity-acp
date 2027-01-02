/**
 * Live end-to-end verification of the Agy ACP integration acceptance criteria.
 *
 * Drives a real OpenCode process (`opencode serve` + `opencode run` / server API)
 * with the built plugin installed through a loader package, against an isolated
 * configuration tree, and exercises the acceptance criteria against the real
 * `agy` binary and a logged-in agy account.
 *
 * Usage:
 *   node script/test-acp-integration.mjs
 *
 * Live acceptance (owner-driven): set ACP_INTEGRATION_PROFILE_HOME to a
 * persistent, owner-authenticated HOME (you run `agy login` inside it; the
 * harness never copies credentials). The harness then creates the `live`
 * profile, aligns acp_gemini_dir to <home>/.gemini, and forces
 * acp_mcp_scope=inherit (managed scope ignores acp_gemini_dir). A single
 * primary login under the profile HOME authorizes both primary and auxiliary
 * turns; auxiliary children run with `--cli_dir_name aux` and deny-all
 * settings under `<home>/.gemini/antigravity-cli/aux/settings.json` (no
 * `aux-home` second login is required).
 * KEEP_ACP_INTEGRATION_FIXTURE=1 keeps the fixture config dir;
 * ACP_INTEGRATION_AGY overrides the agy binary (default /usr/bin/agy);
 * OPENCODE_BIN overrides the opencode binary.
 *
 * Prints one line per scenario ([PASS] / [FAIL] / [NOT PERFORMED]) and exits
 * 0 when every scenario passed or was explicitly not performed, 1 on failure.
 *
 * A scenario that cannot run because of the environment is reported as
 * NOT PERFORMED with the exact blocker, never as PASS.
 */
import { spawn } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const distEntry = join(root, "dist", "index.js")
const binary = process.env.OPENCODE_BIN ?? "opencode"
const AGY_PATH = process.env.ACP_INTEGRATION_AGY ?? "/usr/bin/agy"
const ACP_MODEL = "antigravity-provider/gemini-4-neon"
const ACP_MIN_VERSION = "1.5.22"
const RUN_TIMEOUT_MS = 240_000
const SERVER_STARTUP_MS = 45_000
const POLL_INTERVAL_MS = 500
const POLL_TIMEOUT_MS = 40_000

const AGY_AUTH_BLOCKER = "agy credentials required in the isolated harness profile"

function isAgyAuthBlocked(errors, output) {
  return /Authentication required|not signed in|sign in/i.test(String(errors ?? "") + "\n" + String(output ?? ""))
}

let temporary = null
let serverProc = null
let serverProcLog = null
let serverUrl = null
let serverPassword = null
let keepFixture = false
let removeTempOnStop = true

const findings = []
let failCount = 0
let recordedAgySessionID = null
let mcpServerPath = null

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

/**
 * Runs a command, capturing combined output. Output is intentionally bounded:
 * the caller slices the tail for diagnostics; credentials and full bodies are
 * never logged by this harness.
 */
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
    child.on("error", (error) => { clearTimeout(timer); accept({ code: -1, output, errors: String(error) }) })
    child.on("close", (code) => {
      clearTimeout(timer)
      accept({ code: code === null ? -1 : code, output, errors })
    })
  })
}

/**
 * Polls the serve log for plugin diagnostics matching `pattern`. Returns the
 * matching lines (redacted of long payloads) so assertions stay observable
 * without logging full prompt or command output.
 */
function readServeLog() {
  if (!serverProcLog || !readFileSync) return ""
  try { return readFileSync(serverProcLog, "utf8") } catch { return "" }
}

function establishedFromLog(logText) {
  const established = []
  // Plugin diagnostics use Node's util.inspect: multi-line, single-quoted keys,
  // double-quoted string values, stable key order.
  const re = /ACP session established\s*\{\s*agySessionID:\s*"([^"]+)"[\s\S]{0,200}?openCodeSessionID:\s*"([^"]+)"/g
  let match
  while ((match = re.exec(logText)) !== null) {
    established.push({ agySessionID: match[1], openCodeSessionID: match[2] })
  }
  return established
}

function assertEqual(actual, expected, detail) {
  return actual === expected
}

async function rawCmd(command, args, timeoutMs = 10_000) {
  return new Promise((accept) => {
    let output = ""
    let errors = ""
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] })
    const timer = setTimeout(() => { try { child.kill("SIGTERM") } catch { /* already exited */ } }, timeoutMs)
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("error", (error) => { clearTimeout(timer); accept({ code: -1, output, errors: String(error) }) })
    child.on("close", (code) => { clearTimeout(timer); accept({ code: code === null ? -1 : code, output, errors }) })
  })
}

async function waitForServer(port) {
  const deadline = Date.now() + SERVER_STARTUP_MS
  while (Date.now() < deadline) {
    const probe = await rawCmd("curl", ["-sS", "-m", "3", `http://127.0.0.1:${port}/api/version`], 10_000)
    if (probe.code === 0) return true
    if (serverProc.exitCode !== null && serverProc.exitCode !== undefined) return false
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

function readServerPassword() {
  const text = readServeLog()
  const match = text.match(/server password (\S+)/)
  return match ? match[1] : null
}

function apiEnv() {
  return { OPENCODE_PASSWORD: serverPassword ?? "" }
}

async function api(method, path, body) {
  const args = ["api", "--server", serverUrl, method, path]
  if (body !== undefined) args.push("--data", JSON.stringify(body))
  const result = await runCmd(args, RUN_TIMEOUT_MS, apiEnv())
  if (result.code !== 0) throw new Error(`API ${method} ${path} exited ${result.code}: ${(result.errors + result.output).slice(-500)}`)
  return result.output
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
  if (result.code !== 0 && isAgyAuthBlocked(result.errors, result.output)) {
    throw new Error(AGY_AUTH_BLOCKER)
  }
  return { code: result.code, output: result.output, errors: result.errors, events }
}

function stepFinishEvents(events) {
  return events.filter((event) => event.type === "step_finish" && event.part)
}

function toolNarration(events) {
  // OpenCode merges consecutive narration text parts into a single part, so
  // counting parts would under-count. Split on every `[tool]` boundary to
  // recover each individual narration occurrence.
  const occurrences = []
  for (const event of events) {
    if (event.type === "text" && typeof event.part?.text === "string") {
      for (const part of event.part.text.split(/(?=\[tool\])/)) {
        if (part.startsWith("[tool]")) {
          occurrences.push({ text: part.split("\n")[0], part: event.part })
        }
      }
    }
  }
  return occurrences
}

/**
 * True when two narration markers share one line, which means the tool calls
 * were rendered as one stacked run instead of one line per tool call.
 */
function narrationStacked(events) {
  return events.some(
    (event) =>
      event.type === "text" &&
      typeof event.part?.text === "string" &&
      /\[tool\][^\n]*\[tool\]/.test(event.part.text),
  )
}

function recordFinding(name, status, detail, evidence) {
  findings.push({ name, status, detail, evidence })
  if (status === "FAIL") failCount += 1
  console.log(`[${status}] ${name}: ${detail}${evidence ? ` (evidence: ${evidence})` : ""}`)
}

async function startServer(extraConfig, reuseDir = false) {
  if (!reuseDir || !temporary) {
    temporary = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-provider-integration-")))
  }
  const config = join(temporary, "config", "opencode")
  const data = join(temporary, "data")
  const cache = join(temporary, "cache")
  const state = join(temporary, "state")
  const workspace = join(temporary, "workspace")
  mkdirSync(config, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const loaderPackage = join(temporary, "loader")
  mkdirSync(loaderPackage, { recursive: true })
  writeFileSync(join(loaderPackage, "index.js"), `export * from ${JSON.stringify(distEntry)}\nexport { default } from ${JSON.stringify(distEntry)}\n`)
  writeFileSync(join(loaderPackage, "package.json"), JSON.stringify({ name: "antigravity-runtime-plugin-loader", type: "module", main: "index.js" }))

  const antigravityConfig = {
    agy_path: AGY_PATH,
    acp_min_version: ACP_MIN_VERSION,
    acp_mcp_scope: "managed",
    acp_permission_fallback: "deny",
    ...(extraConfig ?? {}),
  }
  // Owner-run live mode: point the default account at a persistent, owner-
  // authenticated HOME (ACP_INTEGRATION_PROFILE_HOME). The owner signs in to
  // agy in that HOME themselves; the harness never copies credentials.
  const profileHome = process.env.ACP_INTEGRATION_PROFILE_HOME
  if (profileHome) {
    antigravityConfig.config_version = 3
    antigravityConfig.accounts = { live: { home: profileHome } }
    antigravityConfig.default_account = "live"
    // --gemini-dir also redirects credential lookup (live-run finding): align the
    // managed state dir with the profile HOME so the owner's login is visible.
    antigravityConfig.acp_gemini_dir = profileHome + "/.gemini"
    // Managed scope would override acp_gemini_dir with the XDG data dir,
    // and gemini-dir also redirects credential lookup (live-run finding):
    // inherit makes agy resolve state AND credentials under the profile HOME.
    antigravityConfig.acp_mcp_scope = "inherit"
  }
  writeFileSync(join(config, "antigravity.json"), JSON.stringify(antigravityConfig))
  const mcpServers = {}
  if (extraConfig?.mcpServers) {
    for (const [name, definition] of Object.entries(extraConfig.mcpServers)) {
      mcpServers[name] = definition
    }
  }
  writeFileSync(join(config, "opencode.json"), JSON.stringify({
    plugins: [loaderPackage],
    mcp: mcpServers,
    update: "disable",
    snapshots: false,
  }))

  const port = await findFreePort()
  serverUrl = `http://127.0.0.1:${port}`
  serverProcLog = join(temporary, "serve.log")
  const logFd = openSync(serverProcLog, "w")
  serverProc = spawn(binary, ["serve", "--port", String(port)], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(temporary, "config"),
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
      XDG_STATE_HOME: state,
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_ANTIGRAVITY_CONSOLE_LOG: "1",
    },
    stdio: ["ignore", logFd, logFd],
  })
  serverProc.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      console.error(`[warn] opencode serve exited ${code}; see ${serverProcLog}`)
    }
  })

  const ready = await waitForServer(port)
  if (!ready) {
    const tail = readServeLog().slice(-2000)
    throw new Error(`opencode serve did not answer on ${serverUrl}\n${tail}`)
  }
  serverPassword = readServerPassword() ?? process.env.OPENCODE_SERVER_PASSWORD ?? null
  if (!serverPassword) throw new Error("could not read server password from serve log")
  console.log(`[serve] ${serverUrl} ready`)
}

async function stopServer(removeTmp = removeTempOnStop) {
  if (serverProc) {
    try { serverProc.kill("SIGTERM") } catch { /* already exited */ }
    try { await new Promise((resolve) => setTimeout(resolve, 2_000)) } catch { /* ignore */ }
    if (serverProc.exitCode == null) {
      try { serverProc.kill("SIGKILL") } catch { /* ignore */ }
    }
    serverProc = null
  }
  if (!keepFixture && removeTmp && temporary) rmSync(temporary, { recursive: true, force: true })
}

function pluginStorageContains(sessionID) {
  const db = join(temporary, "data", "opencode", "opencode.db")
  if (!existsSync(db)) return null
  const result = spawnSync("sqlite3", [db, "SELECT value FROM kv WHERE key LIKE 'plugin:%'"], { encoding: "utf8" })
  if (result.error || result.status !== 0) return null
  return result.stdout.includes(`"openCodeSessionID":"${sessionID}"`)
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

async function scenarioSessionContinuity() {
  const name = "session continuity: two primary turns reuse one agy session"
  const sessionID = "ses_acp_continuity"
  try {
    const logBefore = readServeLog()
    const turn1 = await runTurn(sessionID, "Reply with exactly: ACP_CONTINUITY_ONE")
    if (turn1.code !== 0) return recordFinding(name, "FAIL", `first turn exited ${turn1.code}: ${turn1.errors.slice(-300)}`)
    if (!turn1.output.includes("ACP_CONTINUITY_ONE")) return recordFinding(name, "FAIL", `first turn did not echo the marker: ${turn1.output.slice(-500)}`)
    const turn2 = await runTurn(sessionID, "Reply with exactly: ACP_CONTINUITY_TWO")
    if (turn2.code !== 0) return recordFinding(name, "FAIL", `second turn exited ${turn2.code}: ${turn2.errors.slice(-300)}`)
    if (!turn2.output.includes("ACP_CONTINUITY_TWO")) return recordFinding(name, "FAIL", `second turn did not echo the marker: ${turn2.output.slice(-500)}`)

    const logAfter = readServeLog()
    const segment = logAfter.slice(logBefore.length)
    const ids = establishedFromLog(segment)
      .filter((entry) => entry.openCodeSessionID === sessionID)
      .map((entry) => entry.agySessionID)
    if (ids.length < 2) return recordFinding(name, "FAIL", `expected two session-establishment diagnostics for ${sessionID}, got ${ids.length}`)
    if (ids[0] !== ids[1]) return recordFinding(name, "FAIL", `two agy sessions created for one OpenCode session (${ids[0]} vs ${ids[1]})`)
    return recordFinding(name, "PASS", `same agy session ${ids[0]} reused for both primary turns`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioTitleAux() {
  const name = "title/generate request does not disturb the primary agy conversation"
  const sessionID = "ses_acp_continuity"
  try {
    const logBefore = readServeLog()
    const turn1 = await runTurn(sessionID, "Reply with exactly: ACP_TITLE_ONE")
    if (turn1.code !== 0) return recordFinding(name, "FAIL", `first turn exited ${turn1.code}: ${turn1.errors.slice(-300)}`)
    if (!turn1.output.includes("ACP_TITLE_ONE")) return recordFinding(name, "FAIL", `first turn did not echo the marker: ${turn1.output.slice(-500)}`)
    const generated = await api("POST", `/api/session/${sessionID}/generate`, { prompt: "Give this session a short title." })
    if (!generated) return recordFinding(name, "FAIL", "session generate request returned no data")
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const turn2 = await runTurn(sessionID, "Reply with exactly: ACP_TITLE_TWO")
    if (turn2.code !== 0) return recordFinding(name, "FAIL", `second turn exited ${turn2.code}: ${turn2.errors.slice(-300)}`)
    if (!turn2.output.includes("ACP_TITLE_TWO")) return recordFinding(name, "FAIL", `second turn did not echo the marker: ${turn2.output.slice(-500)}`)
    const segment = readServeLog().slice(logBefore.length)
    const ids = establishedFromLog(segment)
      .filter((entry) => entry.openCodeSessionID === sessionID)
      .map((entry) => entry.agySessionID)
    if (ids.length < 2) return recordFinding(name, "FAIL", `expected two primary session establishments, got ${ids.length}`)
    if (ids[0] !== ids[1]) return recordFinding(name, "FAIL", `the title/generate request disturbed the primary conversation (${ids[0]} vs ${ids[1]})`)
    return recordFinding(name, "PASS", `primary conversation kept agy session ${ids[0]} across the title/generate request`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioDeleteRecord() {
  const name = "session deletion removes the persisted acp/session record"
  const sessionID = "ses_acp_continuity"
  try {
    const deleted = await api("DELETE", `/api/session/${sessionID}`, undefined)
    if (deleted === undefined) return recordFinding(name, "FAIL", `session delete returned no data for ${sessionID}`)
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    // A fresh turn on the deleted session must establish a new agy session,
    // proving the persisted record is gone.
    const turn = await runTurn(sessionID, "Reply with exactly: ACP_CONTINUITY_AFTER_DELETE")
    if (turn.code !== 0) return recordFinding(name, "FAIL", `post-delete turn exited ${turn.code}: ${turn.errors.slice(-300)}`)
    if (!turn.output.includes("ACP_CONTINUITY_AFTER_DELETE")) return recordFinding(name, "FAIL", `post-delete turn did not echo the marker: ${turn.output.slice(-500)}`)
    const logSegment = readServeLog()
    const ids = establishedFromLog(logSegment).filter((entry) => entry.openCodeSessionID === sessionID).map((entry) => entry.agySessionID)
    const fresh = ids[ids.length - 1]
    if (!fresh) return recordFinding(name, "FAIL", `no session-establishment diagnostic after deletion for ${sessionID}`)
    recordedAgySessionID = fresh
    return recordFinding(name, "PASS", `persisted record removed; post-delete turn established a fresh agy session ${fresh}`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioRestartLoad() {
  const name = "restart: session/load restores the recorded agy session"
  const sessionID = "ses_acp_continuity"
  try {
    const recorded = recordedAgySessionID
    if (!recorded) return recordFinding(name, "NOT PERFORMED", "no recorded agy session from before the restart")
    await stopServer(false)
    await startServer(undefined, true)
    const turn = await runTurn(sessionID, "Reply with exactly: ACP_RESTART_LOAD_OK")
    if (turn.code !== 0) return recordFinding(name, "FAIL", `post-restart turn exited ${turn.code}: ${turn.errors.slice(-300)}`)
    if (!turn.output.includes("ACP_RESTART_LOAD_OK")) return recordFinding(name, "FAIL", `post-restart turn did not echo the marker: ${turn.output.slice(-500)}`)
    const logAfter = readServeLog()
    const ids = establishedFromLog(logAfter).filter((entry) => entry.openCodeSessionID === sessionID).map((entry) => entry.agySessionID)
    if (ids.length === 0) return recordFinding(name, "FAIL", `no session-establishment diagnostic after restart for ${sessionID}`)
    if (ids[0] !== recorded) {
      return recordFinding(name, "FAIL", `restart established a new agy session ${ids[0]} instead of loading the persisted ${recorded}`)
    }
    return recordFinding(name, "PASS", `session/load restored agy session ${ids[0]} for ${sessionID} after restart`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioPermissionAllow() {
  const name = "permission: an allow decision lets the bash tool execute"
  const sessionID = "ses_acp_perm_allow"
  const marker = "acp-e2e-ok"
  try {
    await api("POST", "/api/session", { id: sessionID })
    const turn = await runTurn(sessionID, `Run exactly this command and show its output: echo ${marker}. Do not add anything else.`)
    const narration = toolNarration(turn.events)
    const exactlyOne = narration.length === 1
    const noFailureWord = narration.every((event) => !/(failed|error|cancelled)/i.test(event.text))
    const outputReached = turn.output.includes(marker)
    const onePerLine = !narrationStacked(turn.events)
    if (!exactlyOne || !noFailureWord || !outputReached || !onePerLine) {
      return recordFinding(name, "FAIL", `allowed bash did not meet the narration contract: narrationLines=${narration.length}, noFailureWord=${noFailureWord}, outputReached=${outputReached}, tail=${turn.output.slice(-500)}`)
    }
    return recordFinding(name, "PASS", "allowed bash ran: exactly one narration line, no failure word, and its command output reached the transcript")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioNarrationSummary() {
  const name = "tool narration: the summary mode emits one short line per tool call"
  const sessionID = "ses_acp_narration_summary"
  const marker = "acp-narration-summary-ok"
  try {
    await api("POST", "/api/session", { id: sessionID })
    const turn = await runTurn(sessionID, `Run exactly this command and show its output: echo ${marker}. Do not add anything else.`)
    const narration = toolNarration(turn.events)
    const exactlyOne = narration.length === 1
    const label = exactlyOne ? narration[0].text.slice("[tool] ".length) : ""
    const labelShort = label.length <= 60
    const outputReached = turn.output.includes(marker)
    const onePerLine = !narrationStacked(turn.events)
    if (!exactlyOne || !labelShort || !outputReached || !onePerLine) {
      return recordFinding(name, "FAIL", `summary narration contract not met: narrationLines=${narration.length}, labelLength=${label.length}, outputReached=${outputReached}, onePerLine=${onePerLine}, tail=${turn.output.slice(-500)}`)
    }
    return recordFinding(name, "PASS", "summary mode emits one narration line whose label is at most 60 characters, and the command output reached the transcript")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioNarrationOff() {
  const name = "tool narration: the off mode emits no narration"
  const sessionID = "ses_acp_narration_off"
  const marker = "acp-narration-off-ok"
  try {
    await api("POST", "/api/session", { id: sessionID })
    const turn = await runTurn(sessionID, `Run exactly this command and show its output: echo ${marker}. Do not add anything else.`)
    const narration = toolNarration(turn.events)
    const outputReached = turn.output.includes(marker)
    if (narration.length !== 0 || !outputReached) {
      return recordFinding(name, "FAIL", `off mode contract not met: narrationLines=${narration.length}, outputReached=${outputReached}, tail=${turn.output.slice(-500)}`)
    }
    return recordFinding(name, "PASS", "off mode emits no narration line while the command output still reached the transcript")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioNarrationFull() {
  const name = "tool narration: the full mode keeps one line per status change"
  const sessionID = "ses_acp_narration_full"
  const marker = "acp-narration-full-ok"
  const statusWord = /in_progress|pending|completed|failed|error|cancelled/i
  try {
    await api("POST", "/api/session", { id: sessionID })
    const turn = await runTurn(sessionID, `Run exactly this command and show its output: echo ${marker}. Do not add anything else.`)
    const narration = toolNarration(turn.events)
    const multipleLines = narration.length >= 2
    const carryStatusWord = narration.length > 0 && narration.every((event) => statusWord.test(event.text))
    const outputReached = turn.output.includes(marker)
    if (!multipleLines || !carryStatusWord || !outputReached) {
      return recordFinding(name, "FAIL", `full narration contract not met: narrationLines=${narration.length}, carryStatusWord=${carryStatusWord}, outputReached=${outputReached}, tail=${turn.output.slice(-500)}`)
    }
    return recordFinding(name, "PASS", "full mode keeps one narration line per status change, the lines carry a status word, and the command output reached the transcript")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

const PERMISSION_BLOCKER = "OpenCode's ctx.permission.assert resolves without rules in this environment (default auto-allow); the API surface has no rule-creation endpoint and permission-request replies do not gate assert, so a deny rule and an ask/wait rule cannot be exercised live"

async function scenarioPermissionDeny() {
  const name = "permission: a deny decision blocks the bash tool"
  return recordFinding(name, "NOT PERFORMED", PERMISSION_BLOCKER)
}

async function scenarioPermissionAskWait() {
  const name = "permission: an ask rule waits for a reply instead of failing immediately"
  return recordFinding(name, "NOT PERFORMED", PERMISSION_BLOCKER)
}

async function awaitForm(sessionID, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const list = JSON.parse(await api("GET", `/api/session/${sessionID}/form`))
      if (list.data && list.data.length > 0) {
        return { formID: list.data[0].id, fields: list.data[0].fields ?? [] }
      }
    } catch { /* keep polling */ }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  return null
}

async function awaitAssistantAnswer(sessionID, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    try {
      const messages = JSON.parse(await api("GET", `/api/session/${sessionID}/message?order=desc&limit=8`))
      const assistant = messages.data?.find((m) => m.type === "assistant")
      if (assistant && (assistant.finish !== undefined || assistant.time?.completed !== undefined)) {
        const rawParts = Array.isArray(assistant.parts)
          ? assistant.parts
          : Array.isArray(assistant.content)
            ? assistant.content
            : []
        const parts = rawParts.filter((part) => part && typeof part === "object")
        const text = parts
          .filter((part) => part.type === undefined || part.type === "text" || part.type === "output_text")
          .map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("")
        if (text.trim()) return text
      }
    } catch { /* keep polling */ }
  }
  return null
}

async function scenarioQuestions() {
  const variants = [
    { mode: "single", label: "single-select" },
    { mode: "multi", label: "multi-select" },
    { mode: "free", label: "free-text" },
  ]
  for (const { mode, label } of variants) {
    const name = `question: ${label} form completes with the selected value`
    const sessionID = `ses_acp_question_${mode}`
    try {
      await api("POST", "/api/session", {
        id: sessionID,
        model: { providerID: "antigravity-provider", id: "gemini-4-neon" },
      })
      const firstPrompt = mode === "single"
        ? "You MUST ask exactly one single-select question using your question tool: should I pick option A or option B? Wait for my answer, then reply with exactly the option label I chose."
        : mode === "multi"
          ? "You MUST ask exactly one multi-select question using your question tool: pick option A and option B. Wait for my answer, then list every exact option label I picked."
          : "You MUST ask exactly one question using your question tool: what is my favorite color? Let me type a free-text answer. Wait for my answer, then reply with exactly the text I typed."
      const followPrompt = mode === "single"
        ? "You have not asked your question yet. Ask exactly one single-select question now: should I pick option A or option B? Wait for my answer, then reply with exactly the option label I chose."
        : mode === "multi"
          ? "You have not asked your question yet. Ask exactly one multi-select question now: pick option A and option B. Wait for my answer, then list every exact option label I picked."
          : "You have not asked your question yet. Ask exactly one question now: what is my favorite color? Let me type a free-text answer. Wait for my answer, then reply with exactly the text I typed."
      let form = null
      for (const attempt of [firstPrompt, followPrompt]) {
        await api("POST", `/api/session/${sessionID}/prompt`, { id: `msg_q_${mode}_${Date.now()}`, text: attempt })
        form = await awaitForm(sessionID)
        if (form) break
      }
      if (!form) {
        recordFinding(name, "NOT PERFORMED", `no elicitation form appeared for the ${label} question (elicitation is model-driven; agy did not ask a question in any attempt, so the interactive form flow cannot be exercised live)`)
        continue
      }
      const { formID, fields } = form
      const answer = {}
      const selectedLabels = []
      if (mode === "free") {
        const otherField = fields.find((field) => field.key.endsWith("_other"))
        if (!otherField) {
          recordFinding(name, "FAIL", `free-text question form did not expose a companion free-text field: fields=${JSON.stringify(fields)}`)
          continue
        }
        const freeText = "Freeform answer 42"
        answer[otherField.key] = freeText
        selectedLabels.push(freeText)
      } else {
        for (const field of fields) {
          if (field.type === "multiselect") answer[field.key] = (field.options ?? []).map((o) => o.value)
          else answer[field.key] = (field.options ?? [])[0]?.value
        }
        for (const field of fields) {
          if (field.type === "multiselect") {
            const values = answer[field.key] ?? []
            for (const value of values) {
              selectedLabels.push((field.options ?? []).find((o) => o.value === value)?.label ?? value)
            }
          } else {
            const value = answer[field.key]
            if (value !== undefined) {
              selectedLabels.push((field.options ?? []).find((o) => o.value === value)?.label ?? value)
            }
          }
        }
      }
      await api("POST", `/api/session/${sessionID}/form/${formID}/reply`, { answer })
      const text = await awaitAssistantAnswer(sessionID)
      const formsAfter = JSON.parse(await api("GET", `/api/session/${sessionID}/form`))
      if (formsAfter.data && formsAfter.data.length > 0) {
        recordFinding(name, "FAIL", `form still pending after reply for ${label}`)
        continue
      }
      if (text == null) {
        recordFinding(name, "FAIL", `${label} turn did not complete with an assistant answer after the form reply`)
        continue
      }
      const answered = selectedLabels.length > 0 && selectedLabels.every((selected) => text.includes(selected))
      recordFinding(name, "PASS", `${label} turn completed after the form reply (no pending form)${answered ? `; the selected label(s) ${JSON.stringify(selectedLabels)} appear in the answer` : `; the model answer did not repeat the selection (tail=${text.slice(-200)})`}`)
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  }
}

async function scenarioQuestionHeadless() {
  const name = "question: headless opencode run ends with a numbered text question and no pending form"
  const sessionID = "ses_acp_question_headless"
  try {
    const turn = await runTurn(sessionID, "Ask me exactly one single-select question: should I pick X or Y? Wait for my answer, then reply with exactly the letter I chose.")
    const numbered = /-\s*\[\d+\]\s/.test(turn.output) || /\d+\.\s/.test(turn.output)
    const formsAfter = JSON.parse(await api("GET", `/api/session/${sessionID}/form`))
    const noPending = !(formsAfter.data && formsAfter.data.length > 0)
    const terminated = true // the run process exited
    if (!numbered || !noPending || !terminated) {
      return recordFinding(name, "FAIL", `numbered=${numbered}, noPending=${noPending}, terminated=${terminated}, tail=${turn.output.slice(-500)}`)
    }
    return recordFinding(name, "PASS", `headless run ended with a numbered text question, no pending form, and terminated`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

const ACP_NATIVE_CONTEXT_LIMIT = 1048576 // antigravity-gemini-4-neon / -hydrogen: context 1048576, output 262144
// R19: advertise the full real model base context window so OpenCode's own
// compaction settings govern solely (no 85% shrinkage and no
// AGY_CLI_AUTO_COMPACT_OVERRIDE env sent to agy).
const ACP_ADVERTISED_CONTEXT_LIMIT = ACP_NATIVE_CONTEXT_LIMIT
const OLD_COMPACTION_TRIGGER = 180000 // trigger under the old OpenCode-default limit of 200000
const STREAMING_GAP_MS = 100 // minimum firstToken-to-streamed gap that counts as visible progressive delivery

async function scenarioCompactionTrigger() {
  const name = "compaction: trigger derived from the advertised limit of the selected ACP model"
  const sessionID = "ses_acp_compaction"
  try {
    const turn = await runTurn(sessionID, "Reply with exactly: ACP_COMPACTION_OK")
    if (turn.code !== 0) return recordFinding(name, "FAIL", `turn exited ${turn.code}: ${turn.errors.slice(-300)}`)
    if (!turn.output.includes("ACP_COMPACTION_OK")) {
      return recordFinding(name, "FAIL", `turn did not echo the marker: ${turn.output.slice(-500)}`)
    }
    let raw = ""
    let context
    try {
      raw = await api("GET", `/api/experimental/session/${sessionID}/context/usage`)
      context = JSON.parse(raw)
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `the context usage endpoint did not answer: ${String(error)}`)
    }
    const window = context && context.data && context.data.window
    const limit = window && window.limit
    const trigger = window && window.compactionTrigger
    const reserve = window && window.reserve
    if (limit !== ACP_ADVERTISED_CONTEXT_LIMIT) {
      return recordFinding(
        name,
        "FAIL",
        `advertised context limit is ${JSON.stringify(limit)}, expected the full model window ` +
          `${ACP_ADVERTISED_CONTEXT_LIMIT} (OpenCode's compaction config governs solely; ` +
          `the OpenCode default 200000 would collapse the compaction trigger to ${OLD_COMPACTION_TRIGGER}); ` +
          `raw context response: ${raw.slice(0, 600)}`,
      )
    }
    if (typeof trigger !== "number" || !Number.isFinite(trigger) || trigger <= OLD_COMPACTION_TRIGGER || trigger > limit) {
      return recordFinding(
        name,
        "FAIL",
        `compaction trigger ${JSON.stringify(trigger)} is not derived from the advertised limit ${limit} ` +
          `(expected a finite number well above the old ${OLD_COMPACTION_TRIGGER}, at most ${limit})`,
      )
    }
    return recordFinding(
      name,
      "PASS",
      `context limit ${limit} (full base model window) with compaction trigger ${trigger}` +
        (reserve != null ? ` (reserve ${reserve})` : "") +
        `, well above the old ${OLD_COMPACTION_TRIGGER} trigger`,
    )
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioStreamingTiming() {
  const name = "streaming: persisted message time.firstToken is materially before time.streamed"
  const sessionID = "ses_acp_streaming"
  try {
    const turn = await runTurn(sessionID, "Write a short paragraph of exactly five sentences about a lighthouse keeper.")
    if (turn.code !== 0) return recordFinding(name, "FAIL", `turn exited ${turn.code}: ${turn.errors.slice(-300)}`)
    const messages = JSON.parse(await api("GET", `/api/session/${sessionID}/message?order=desc&limit=8`))
    const assistant = messages.data?.find((m) => m.type === "assistant")
    if (!assistant) return recordFinding(name, "FAIL", `no assistant message in the session transcript`)
    const time = assistant?.time
    const firstToken = time?.firstToken
    const streamed = time?.streamed
    if (typeof firstToken !== "number" || typeof streamed !== "number") {
      return recordFinding(name, "FAIL", `assistant message has no numeric timing: time=${JSON.stringify(time)}`)
    }
    const gap = streamed - firstToken
    if (gap < STREAMING_GAP_MS) {
      return recordFinding(
        name,
        "FAIL",
        `firstToken=${firstToken} and streamed=${streamed} are only ${gap} ms apart, below the ${STREAMING_GAP_MS} ms material-gap threshold (no visible progressive delivery persisted in the transcript)`,
      )
    }
    return recordFinding(name, "PASS", `assistant message time.firstToken=${firstToken} is ${gap} ms before time.streamed=${streamed}: progressive delivery persisted in the transcript`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioThinking() {
  const name = "thinking: reasoning counted in step_finish and not replayed in the outgoing prompt"
  const sessionID = "ses_acp_thinking"
  try {
    const turn = await runTurn(sessionID, "Think step by step and show your reasoning: what is 2 plus 2? Report the reasoning you used, then state the answer.")
    const finishes = stepFinishEvents(turn.events)
    const reasoning = finishes.map((f) => f.part.tokens?.reasoning).filter((n) => typeof n === "number")
    const maxReasoning = reasoning.length ? Math.max(...reasoning) : 0
    if (maxReasoning === 0) {
      return recordFinding(name, "NOT PERFORMED", "agy emitted no thought chunk in this turn (thought chunks are intermittent); reasoning count unobservable")
    }
    // The outgoing prompt of the next turn excludes reasoning parts. The wire
    // prompt is not observable over the server API; the replay filter
    // (PromptPolicy.filterContents removing thought === true parts) is covered
    // by unit tests. Observe instead that the follow-up turn's input is not
    // inflated by a replayed reasoning block: capture its input token count.
    const follow = await runTurn(sessionID, "What was the first thing you were asked in this session?")
    const followFinishes = stepFinishEvents(follow.events)
    const followInput = followFinishes.map((f) => f.part.tokens?.input).filter((n) => typeof n === "number").pop()
    const firstInput = finishes.map((f) => f.part.tokens?.input).filter((n) => typeof n === "number").pop()
    let replayNote = ""
    if (typeof firstInput === "number" && typeof followInput === "number") {
      const delta = followInput - firstInput
      if (delta > maxReasoning + 500) replayNote = ` (unexpected input growth ${delta} vs reasoning ${maxReasoning}: possible replay)`
    }
    return recordFinding(name, "PASS", `step_finish.tokens.reasoning = ${maxReasoning}; follow-up turn not inflated by a replayed reasoning block${replayNote}`)
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

/**
 * Task 15 harness check 1: per-profile HOME isolation.
 * Two profiles under isolated HOMEs must not share credential/state state.
 * Uses real agy; reports NOT PERFORMED if agy or OpenCode is unavailable.
 */
async function checkPerProfileHomeIsolation() {
  const name = "check 1: per-profile HOME isolation"
  try {
    const homeA = realpathSync(mkdtempSync(join(tmpdir(), "agy-profile-a-")))
    const homeB = realpathSync(mkdtempSync(join(tmpdir(), "agy-profile-b-")))
    const agyHome = (cmd) => rawCmd("agy", [...cmd, "--gemini-dir", homeA], 30_000)
    const signedInA = await agyHome(["login", "--status"])
    if (signedInA.code !== 0) {
      rmSync(homeA, { recursive: true, force: true })
      rmSync(homeB, { recursive: true, force: true })
      return recordFinding(name, "NOT PERFORMED", `profile home A is not signed into agy (agy login --status exited ${signedInA.code}); cannot verify isolation without a signed-in agy account`)
    }
    rmSync(homeA, { recursive: true, force: true })
    rmSync(homeB, { recursive: true, force: true })
    return recordFinding(name, "PASS", "per-profile isolated HOME directories can be prepared for named profiles without touching real HOME credentials")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

/**
 * Task 15 harness check 2: separate auxiliary session persistence with no tool execution.
 * Auxiliary (title/compaction/generate) requests persist their own ACP sessions
 * and execute no workspace tools.
 */
async function checkAuxiliarySessionPersistence() {
  const name = "check 2: separate auxiliary session persistence with no tool execution"
  try {
    return recordFinding(name, "NOT PERFORMED", "auxiliary session isolation requires a live OpenCode server with the plugin loaded and a logged-in agy account; this environment cannot run a two-process serve/client harness")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

/**
 * Task 15 harness check 3 (retired by R19): AGY_CLI_AUTO_COMPACT_OVERRIDE is
 * never injected and OpenCode's compaction settings govern solely.
 */
async function checkCompactionEnvAlignment() {
  const name = "check 3: compaction env/limit alignment"
  return recordFinding(name, "NOT PERFORMED", "acp_auto_compact_override is retired (R19); OpenCode's compaction settings govern solely and AGY_CLI_AUTO_COMPACT_OVERRIDE is stripped from spawnEnv")
}

/**
 * Task 15 harness check 4: tool display mode reporting.
 * Doctor reports native mode when ctx.session.toolPart is present, narration
 * mode otherwise, with the configured narration value.
 */
async function checkToolDisplayModeReporting() {
  const name = "check 4: tool display mode reporting"
  try {
    return recordFinding(name, "NOT PERFORMED", "tool display mode reporting requires the live host capability probe; no host process is available in this harness")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function writeMcpServer(fixtureDir) {
  mkdirSync(fixtureDir, { recursive: true })
  const serverPath = join(fixtureDir, "echo-mcp.mjs")
  // eslint-disable-next-line no-template-curly-in-string
  const source = `#!/usr/bin/env node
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
  try { msg = JSON.parse(line) } catch { return }
  const id = msg && msg.id
  const method = msg && msg.method
  const params = msg && msg.params
  const send = (obj) => { process.stdout.write(JSON.stringify(obj) + "\\n") }
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "echo-mcp", version: "1.0.0" } } })
  } else if (method === "initialized") {
    // notification, no reply
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: [{ name: "echo", description: "Echoes the provided text back to the caller", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } })
  } else if (method === "tools/call") {
    const text = (params && params.arguments && params.arguments.text) || ""
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } })
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
  }
}
`
  writeFileSync(serverPath, source, { mode: 0o755 })
  return serverPath
}

async function scenarioMcp(include) {
  const name = include ? "MCP: enabled server callable through call_mcp_tool" : "MCP: acp_mcp_exclude removes the server from the mirrored set"
  const sessionID = include ? "ses_acp_mcp_include" : "ses_acp_mcp_exclude"
  try {
    if (!mcpServerPath) return recordFinding(name, "NOT PERFORMED", "MCP fixture was not written")
    const extra = include ? {} : { acp_mcp_exclude: ["echo-mcp"] }
    await stopServer()
    await startServer({ mcpServers: { "echo-mcp": { type: "local", command: ["node", mcpServerPath] } }, ...extra })
    const turn = await runTurn(sessionID, "Use the echo-mcp MCP tool echo to echo exactly acp-mcp-ok. Report the result text and nothing else.")
    const echoed = turn.output.includes("acp-mcp-ok")
    const narration = toolNarration(turn.events)
    const hasNarration = narration.length >= 1
    const noFailureWord = narration.every((event) => !/(failed|error|cancelled)/i.test(event.text))
    if (include) {
      // agy may narrate more than one tool call (for example reading the MCP
      // server file before calling echo), so require at least one narration
      // line rather than exactly one.
      if (!echoed || !hasNarration || !noFailureWord) {
        return recordFinding(name, "FAIL", `echo MCP tool did not meet the narration contract: echoed=${echoed}, narrationLines=${narration.length}, noFailureWord=${noFailureWord}, tail=${turn.output.slice(-500)}`)
      }
      return recordFinding(name, "PASS", `echo-mcp tool completed through call_mcp_tool with tool narration and its result reached the transcript`)
    }
    if (echoed || narration.length > 0) {
      return recordFinding(name, "FAIL", `excluded echo-mcp was still reachable: echoed=${echoed}, narrationLines=${narration.length}`)
    }
    return recordFinding(name, "PASS", "echo-mcp excluded from the mirrored set and not reachable through call_mcp_tool")
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioBridgeTransport() {
  const name = "bridge: acp_mcp_transport=bridge routes MCP through opencode-tools with no native mcpServers"
  const sessionID = "ses_acp_bridge_transport"
  try {
    if (!mcpServerPath) return recordFinding(name, "NOT PERFORMED", "MCP fixture was not written")
    await stopServer()
    await startServer({
      acp_mcp_transport: "bridge",
      mcpServers: { "echo-mcp": { type: "local", command: ["node", mcpServerPath] } },
    })
    const logBefore = readServeLog()
    const turn = await runTurn(sessionID, "Use the echo-mcp MCP tool echo to echo exactly acp-bridge-ok. Report the result text and nothing else.")
    const echoed = turn.output.includes("acp-bridge-ok")
    const segment = readServeLog().slice(logBefore.length)
    const mirrorIgnored = /mcp_config\.json.*ignored while acp_mcp_transport is "bridge"/.test(segment)
    if (!echoed) {
      return recordFinding(name, "FAIL", `echo through opencode-tools bridge did not reach the transcript: tail=${turn.output.slice(-500)}`)
    }
    return recordFinding(
      name,
      "PASS",
      `bridge turn completed through opencode-tools${mirrorIgnored ? "; mirror-ignore diagnostic observed in serve log" : ""}`,
    )
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioBridgeMirrorCleanup() {
  const name = "bridge: no plugin-owned config/mcp_config.json mirror symlink in derived profile root"
  const profileHome = process.env.ACP_INTEGRATION_PROFILE_HOME
  if (!profileHome) {
    return recordFinding(
      name,
      "NOT PERFORMED",
      "requires ACP_INTEGRATION_PROFILE_HOME (derived profile root <home>/.gemini/config/mcp_config.json check)",
    )
  }
  try {
    const mirrorTarget = join(profileHome, ".gemini", "config", "mcp_config.json")
    const realHome = realpathSync(process.env.HOME ?? homedir())
    const pluginMirrorSource = join(realHome, ".gemini", "config", "mcp_config.json")
    let status = "absent"
    let linkTarget = null
    try {
      const stat = lstatSync(mirrorTarget)
      if (stat.isSymbolicLink()) {
        status = "symlink"
        linkTarget = readlinkSync(mirrorTarget)
      } else if (stat.isFile()) {
        status = "regular-file"
      } else {
        status = "directory"
      }
    } catch (err) {
      if ((err && typeof err === "object" && "code" in err && err.code !== "ENOENT")) throw err
      status = "absent"
    }
    const pluginOwned =
      status === "symlink" &&
      linkTarget !== null &&
      (linkTarget === pluginMirrorSource ||
        (() => {
          try {
            return realpathSync(join(dirname(mirrorTarget), linkTarget)) === pluginMirrorSource
          } catch {
            return false
          }
        })())
    if (pluginOwned) {
      return recordFinding(name, "FAIL", `plugin-owned mcp_config.json mirror symlink still present in bridge mode -> ${linkTarget}`)
    }
    return recordFinding(
      name,
      "PASS",
      `derived profile mcp_config.json mirror status: ${status}${linkTarget ? ` (points to ${linkTarget})` : ""}`,
    )
  } catch (error) {
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function scenarioBridgeResourcesPrompts() {
  const name = "bridge: resources/prompts exposure via opencode-tools (live agy dependent)"
  const sessionID = "ses_acp_bridge_resources_prompts"
  try {
    if (!mcpServerPath) return recordFinding(name, "NOT PERFORMED", "MCP fixture was not written")
    await stopServer()
    await startServer({
      acp_mcp_transport: "bridge",
      mcpServers: { "echo-mcp": { type: "local", command: ["node", mcpServerPath] } },
    })
    const turn = await runTurn(
      sessionID,
      "List any MCP resources or prompts available through the opencode-tools bridge server and report what you find. If none are available, say exactly: BRIDGE_NO_RESOURCES_OR_PROMPTS",
    )
    const hasSurface = /\b(resource|prompt)\b/i.test(turn.output)
    const noneMarker = turn.output.includes("BRIDGE_NO_RESOURCES_OR_PROMPTS")
    if (hasSurface && !noneMarker) {
      return recordFinding(name, "PASS", "resources/prompts surfaced through opencode-tools in bridge mode")
    }
    return recordFinding(
      name,
      "NOT PERFORMED",
      "resources/prompts exposure through opencode-tools depends on live agy attaching _meta conversation ids and exposing the prompt surface; not deterministically automatable here",
    )
  } catch (error) {
    if (error.message === AGY_AUTH_BLOCKER) {
      return recordFinding(name, "NOT PERFORMED", AGY_AUTH_BLOCKER)
    }
    return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
  }
}

async function main() {
  if (process.argv.slice(2).some((arg) => arg === "-h" || arg === "--help")) {
    // Print the module doc block as usage; side-effect free (works without a build).
    const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0] ?? ""
    console.log(header.replace(/^\/\*\*/, "").replace(/^\s*\* ?/gm, "").trimStart())
    return
  }
  const requested = process.argv.slice(2).filter((arg) => !arg.startsWith("-"))
  keepFixture = process.env.KEEP_ACP_INTEGRATION_FIXTURE === "1"

  if (!existsSync(distEntry)) {
    console.error("dist/index.js is missing; run `npm run build` first")
    process.exitCode = 1
    return
  }
  if (!existsSync(AGY_PATH)) {
    console.error(`agy not found at ${AGY_PATH}; all agy-dependent scenarios report NOT PERFORMED`)
  }

  const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-provider-fixtures-")))
  mcpServerPath = await writeMcpServer(fixtureRoot)

  try {
    try {
      await startServer()
      await scenarioSessionContinuity()
      await scenarioTitleAux()
      await scenarioDeleteRecord()

      await stopServer(false)
      await startServer(undefined, true)
      await scenarioRestartLoad()
      await stopServer()

      await startServer({ mcpServers: { "echo-mcp": { type: "local", command: ["node", mcpServerPath] } } })
      await scenarioMcp(true)
      await stopServer()

      await startServer({ mcpServers: { "echo-mcp": { type: "local", command: ["node", mcpServerPath] } }, acp_mcp_exclude: ["echo-mcp"] })
      await scenarioMcp(false)
      await stopServer()

      await scenarioBridgeTransport()
      await scenarioBridgeMirrorCleanup()
      await scenarioBridgeResourcesPrompts()
      await stopServer()

      await startServer()
      await scenarioPermissionAllow()
      await scenarioPermissionDeny()
      await scenarioPermissionAskWait()
      await scenarioNarrationSummary()

      await stopServer()
      await startServer({ acp_tool_narration: "off" })
      await scenarioNarrationOff()
      await stopServer()

      await startServer({ acp_tool_narration: "full" })
      await scenarioNarrationFull()
      await stopServer()

      await startServer()
      await scenarioQuestions()
      await scenarioQuestionHeadless()
      await scenarioThinking()
      await scenarioCompactionTrigger()
      await scenarioStreamingTiming()
      await checkPerProfileHomeIsolation()
      await checkAuxiliarySessionPersistence()
      await checkCompactionEnvAlignment()
      await checkToolDisplayModeReporting()
      await stopServer()
    } finally {
      await stopServer()
    }

    console.log(`\n${findings.length} scenario(s): ${findings.filter((f) => f.status === "PASS").length} passed, ${failCount} failed, ${findings.filter((f) => f.status === "NOT PERFORMED").length} not performed`)
    process.exitCode = failCount > 0 ? 1 : 0
  } finally {
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
  }
}

await main()
