import { spawn } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Runtime packaging check for the OpenCode V2 CLI with the ACP-only plugin. The
// caller (script/verify-package.mjs) resolves the newest published CLI; any V2
// runtime works. It uses a synthetic ACP agent and isolated config/data/state/
// home directories; no real credentials are read or copied.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const binary = process.env.OPENCODE_BIN ?? "opencode"
let runtimeLabel = "OpenCode"
const packagePath = resolve(process.argv[2] ?? root)
const distEntry = join(packagePath, "dist", "index.js")
if (!existsSync(distEntry)) {
  throw new Error(`Built package entrypoint missing at ${distEntry}; run npm run build first`)
}

const temporary = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-provider-package-")))
const config = join(temporary, "config", "opencode")
const workspace = join(temporary, "workspace")
const home = join(temporary, "home")
const logPath = join(temporary, "fake-agy.jsonl")
const loaderPackage = join(temporary, "loader")
const fakeAgy = join(temporary, "fake-agy.mjs")
mkdirSync(config, { recursive: true })
mkdirSync(workspace)
mkdirSync(home)
mkdirSync(loaderPackage)
copyFileSync(join(root, "script", "fixtures", "fake-agy.mjs"), fakeAgy)
chmodSync(fakeAgy, 0o755)
// OpenCode's loader resolves a directory plugin path to its root entrypoint,
// while the installed package keeps its implementation under dist/.
writeFileSync(
  join(loaderPackage, "index.js"),
  `export * from ${JSON.stringify(distEntry)}\nexport { default } from ${JSON.stringify(distEntry)}\n`,
)
writeFileSync(
  join(loaderPackage, "package.json"),
  JSON.stringify({ name: "antigravity-package-runtime-loader", type: "module", main: "index.js" }),
)
writeFileSync(logPath, "")
const builtinHome = join(
  temporary,
  "state",
  "opencode-antigravity-provider",
  "profiles",
  "builtin",
  "home",
)
writeFileSync(
  join(config, "antigravity.json"),
  JSON.stringify({
    config_version: 3,
    accounts: { system: { home: builtinHome } },
    default_account: "system",
    agy_path: fakeAgy,
    acp_min_version: "1.5.22",
    acp_mcp_scope: "managed",
    // Upstream OpenCode releases do not expose fork-only ctx.session.tool, so
    // bridge mode fails closed; explicitly verify the native mirrored MCP
    // server and 429 degrade-retry path here.
    acp_mcp_transport: "native",
    acp_permission_fallback: "deny",
  }),
)
writeFileSync(
  join(config, "opencode.json"),
  JSON.stringify({
    plugins: [loaderPackage],
    update: "disable",
    snapshots: false,
    mcp: {
      // A mirrored MCP server is required to exercise the packaged 429
      // degrade-retry path; the URL is never contacted by the synthetic agent.
      "package-fixture": {
        type: "remote",
        url: "http://127.0.0.1:9/mcp",
      },
    },
  }),
)

const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: join(temporary, "config"),
  XDG_DATA_HOME: join(temporary, "data"),
  XDG_CACHE_HOME: join(temporary, "cache"),
  XDG_STATE_HOME: join(temporary, "state"),
  OPENCODE_CONFIG_DIR: config,
  ANTIGRAVITY_FAKE_AGY_LOG: logPath,
  // Ambient Google keys must never influence the packaged ACP check.
  GOOGLE_API_KEY: "",
  GOOGLE_GENERATIVE_AI_API_KEY: "",
  GEMINI_API_KEY: "",
}

function run(args, timeoutMs = 60_000) {
  return new Promise((accept, reject) => {
    const child = spawn(binary, args, {
      cwd: workspace,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    let output = ""
    let errors = ""
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGTERM")
      } catch {
        // Already exited.
      }
      reject(new Error(`OpenCode timed out. ${errors.slice(-3000)}`))
    }, timeoutMs)
    child.stdout.on("data", (chunk) => {
      output += chunk
    })
    child.stderr.on("data", (chunk) => {
      errors += chunk
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`OpenCode exited ${code}. ${errors.slice(-4000)} ${output.slice(-2000)}`))
      } else {
        accept({ output, errors })
      }
    })
  })
}

function parseJsonLines(text) {
  const trimmed = text.trim()
  return trimmed.length === 0 ? [] : trimmed.split("\n").map((line) => JSON.parse(line))
}

function readJsonLines(path) {
  return parseJsonLines(readFileSync(path, "utf8"))
}

try {
  const version = await run(["--version"])
  if (!/\bv?2\./.test(version.output)) {
    throw new Error(`Expected OpenCode V2, got ${version.output.trim()}`)
  }
  console.log(`Runtime: ${version.output.trim()}`)
  runtimeLabel = version.output.trim()

  const catalog = await run(["models", "--standalone"])
  const modelIDs = catalog.output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  for (const expected of ["antigravity-provider/gemini-4-neon", "antigravity-provider/claude-sonnet-5-5"]) {
    if (!modelIDs.includes(expected)) {
      throw new Error(`ACP model ${expected} is missing from the model picker`)
    }
  }
  if (modelIDs.some((id) => id.startsWith("google/antigravity-"))) {
    throw new Error("Legacy native google Antigravity models must not be registered")
  }
  console.log("PASS ACP model catalog visible through the packaged plugin")

  writeFileSync(logPath, "")
  const sessionId = "ses_packaged_cache_check"
  const prompt = "Run the packaged ACP round-trip check."
  const result = await run([
    "run",
    "--standalone",
    "--auto",
    "--format",
    "json",
    "--model",
    // A model that is also available on the free account (proven live by
    // free-tier sessions), so the packaged round trip exercises a wire id the
    // plugin actually maps for free users.
    "antigravity-provider/gemini-helium#high",
    "--session",
    sessionId,
    prompt,
  ])
  const events = parseJsonLines(result.output)
  if (events.some((event) => event.type === "error")) {
    throw new Error("OpenCode emitted an error event")
  }
  const assistantText = events
    .filter((event) => event.type === "text")
    .map((event) => event.part?.text ?? "")
    .join("")
  if (!assistantText.includes("FAKE_AGY_REPLY: PACKAGED_PLUGIN_OK")) {
    throw new Error(`Missing packaged ACP assistant text: ${result.output.slice(-2000)} ${result.errors.slice(-2000)}`)
  }

  // Cached-context bridge: the synthetic agent reports cachedReadTokens=2 of
  // inputTokens=3 with no occupancy update, so the plugin scales the cache
  // share onto the outbound prompt estimate. The synthesized
  // cachedContentTokenCount must reach OpenCode's stored assistant tokens as a
  // positive finite cache.read; the exact count depends on the host prompt
  // size. Observed on OpenCode 2.1.2: `run --format json` has no step_finish
  // event, so read the persisted message through the CLI's session export.
  const exported = JSON.parse(
    (await run(["session", "export", sessionId, "--standalone"])).output,
  )
  const assistant = [...exported.messages].reverse().find((message) => message.type === "assistant")
  const storedTokens = assistant?.tokens
  const cacheRead = storedTokens?.cache?.read
  if (typeof cacheRead !== "number" || !Number.isFinite(cacheRead) || cacheRead <= 0) {
    throw new Error(
      `Expected packaged assistant tokens.cache.read to be a positive finite number derived from cachedReadTokens=2, got ${JSON.stringify(storedTokens ?? null)}`,
    )
  }
  console.log("PASS packaged assistant tokens carry cached context tokens from agy usage")

  const records = readJsonLines(logPath)
  const spawns = records.filter((record) => record.kind === "spawn")
  if (spawns.length === 0) {
    throw new Error("Packaged plugin did not spawn the synthetic ACP agent")
  }
  for (const spawnRecord of spawns) {
    if (spawnRecord.args?.[0] !== "acp") {
      throw new Error(`Unexpected ACP agent arguments: ${JSON.stringify(spawnRecord.args)}`)
    }
    if (spawnRecord.home !== home) {
      throw new Error(`ACP child did not receive the isolated HOME: ${String(spawnRecord.home)}`)
    }
    if (spawnRecord.pin !== "true") {
      throw new Error("Derived account must pin file token storage on plugin-owned account root")
    }
    if (spawnRecord.xdgConfigHome !== null || spawnRecord.xdgDataHome !== null) {
      throw new Error("ACP child inherited blocked XDG credential/state environment variables")
    }
  }
  const builtinGeminiDir = join(
    temporary,
    "state",
    "opencode-antigravity-provider",
    "profiles",
    "builtin",
    "home",
    ".gemini",
  )
  if (!spawns.some((record) => record.args.includes(builtinGeminiDir))) {
    throw new Error("Primary ACP child did not use the derived built-in gemini directory")
  }

  const rpcs = records.filter((record) => record.kind === "rpc")
  for (const method of [
    "initialize",
    "authenticate",
    "session/new",
    "session/set_model",
    "session/set_config_option",
    "session/prompt",
  ]) {
    if (!rpcs.some((record) => record.method === method)) {
      throw new Error(`Packaged plugin did not send ACP ${method}`)
    }
  }
  const authenticate = rpcs.find((record) => record.method === "authenticate")
  if (authenticate?.params?.methodId !== "oauth-personal") {
    throw new Error("ACP authenticate did not select the oauth-personal method")
  }
  // The host may bind the session's default model (first variant) before the
  // requested variant lands, so assert the requested wire model id was
  // selected at least once instead of inspecting only the first set_model.
  const setModels = rpcs.filter((record) => record.method === "session/set_model")
  if (!setModels.some((record) => record.params?.modelId === "gemini-helium-high")) {
    throw new Error(`ACP model selection never reached gemini-helium-high: ${JSON.stringify(setModels.map((record) => record.params))}`)
  }
  const setConfig = rpcs.find(
    (record) => record.method === "session/set_config_option"
      && record.params?.configId === "thought_level"
      && record.params?.value === "high",
  )
  if (setConfig === undefined) {
    throw new Error("ACP variant was not forwarded as thought_level=high")
  }
  const prompts = records.filter((record) => record.kind === "prompt")
  if (!prompts.some((record) => String(record.text).includes("packaged ACP round-trip check"))) {
    throw new Error("Prompt text did not reach the synthetic ACP agent")
  }

  // Degraded 429 retry: the first prompt on a session created with both the
  // systemPrompt.append meta and a mirrored MCP server fails with
  // RESOURCE_EXHAUSTED; the plugin must retry once on a fresh append-free
  // session and still deliver the answer.
  const promptErrors = records.filter((record) => record.kind === "prompt-error")
  if (promptErrors.length !== 1) {
    throw new Error(`Expected exactly one packaged 429 prompt failure, got ${promptErrors.length}`)
  }
  const sessionNews = rpcs.filter((record) => record.method === "session/new")
  const appendSessionNews = sessionNews.filter(
    (record) =>
      typeof record.params?._meta?.antigravity?.systemPrompt?.append === "string"
      && record.params._meta.antigravity.systemPrompt.append.length > 0
      && Array.isArray(record.params?.mcpServers)
      && record.params.mcpServers.length > 0,
  )
  const appendFreeSessionNews = sessionNews.filter(
    (record) => typeof record.params?._meta?.antigravity?.systemPrompt?.append !== "string",
  )
  if (appendSessionNews.length === 0 || appendFreeSessionNews.length === 0) {
    throw new Error(
      `Expected one append+MCP session and one append-free retry session, got ${JSON.stringify({
        append: appendSessionNews.length,
        appendFree: appendFreeSessionNews.length,
      })}`,
    )
  }

  // Concurrent permissions: the successful prompt issues two permission
  // requests; both must be answered selected/allow before the turn ends.
  const permissionAnswers = records.filter((record) => record.kind === "permission-answer")
  if (permissionAnswers.length !== 2) {
    throw new Error(`Expected two answered packaged permission requests, got ${permissionAnswers.length}`)
  }
  for (const answer of permissionAnswers) {
    const outcome = answer.result?.outcome
    if (outcome?.outcome !== "selected" || outcome?.optionId !== "allow") {
      throw new Error(`Unexpected packaged permission answer: ${JSON.stringify(answer)}`)
    }
  }

  console.log(`PASS packaged plugin loaded by OpenCode ${runtimeLabel} and completed the ACP turn`)

  // v0.2.0 E2E Check 2: Native tool cards on both stock OpenCode 2.7.0+
  // (LanguageModelV3 providerExecuted) and fork (ctx.session.toolPart).
  const nativeSessionId = "ses_packaged_native_tools"
  const nativeResult = await run([
    "run",
    "--standalone",
    "--auto",
    "--format",
    "json",
    "--model",
    "antigravity-provider/gemini-helium#high",
    "--session",
    nativeSessionId,
    "Run native tool cards check",
  ])
  const nativeEvents = parseJsonLines(nativeResult.output)
  if (nativeEvents.some((event) => event.type === "error")) {
    throw new Error(`OpenCode emitted an error on native tool cards check: ${nativeResult.output.slice(-2000)}`)
  }
  const nativeText = nativeEvents
    .filter((event) => event.type === "text")
    .map((event) => event.part?.text ?? "")
    .join("")
  if (!nativeText.includes("FAKE_AGY_REPLY: NATIVE_TOOLS_OK")) {
    throw new Error(`Missing NATIVE_TOOLS_OK text: ${nativeResult.output.slice(-2000)}`)
  }
  if (nativeText.includes("[tool]")) {
    throw new Error(`Expected native tool cards without [tool] narration lines, got: ${nativeText}`)
  }
  const nativeExport = JSON.parse(
    (await run(["session", "export", nativeSessionId, "--standalone"])).output,
  )
  const nativeExportJson = JSON.stringify(nativeExport)
  for (const expectedTool of ['"write"', '"read"', '"edit"']) {
    if (!nativeExportJson.includes(expectedTool)) {
      throw new Error(`Expected persisted native tool part ${expectedTool} in session export, got: ${nativeExportJson.slice(0, 1200)}`)
    }
  }
  if (!nativeExportJson.includes("-old") || !nativeExportJson.includes("+new")) {
    throw new Error(`Expected unified diff (-old / +new) in edit tool part, got: ${nativeExportJson.slice(0, 1200)}`)
  }
  console.log(`PASS native tool cards (write/read/edit + diff) persisted on ${runtimeLabel}`)

  // v0.2.0 E2E Check 3: Escape hatch acp_tool_display="narration" produces
  // distinct action-aware write/read/edit lines instead of identical "File".
  const baseAntigravityConfig = JSON.parse(readFileSync(join(config, "antigravity.json"), "utf8"))
  writeFileSync(
    join(config, "antigravity.json"),
    JSON.stringify({
      ...baseAntigravityConfig,
      acp_tool_display: "narration",
      acp_tool_narration: "summary",
    }),
  )
  const narrationSessionId = "ses_packaged_narration_escape"
  const narrationResult = await run([
    "run",
    "--standalone",
    "--auto",
    "--format",
    "json",
    "--model",
    "antigravity-provider/gemini-helium#high",
    "--session",
    narrationSessionId,
    "Run native tool cards check",
  ])
  const narrationText = parseJsonLines(narrationResult.output)
    .filter((event) => event.type === "text")
    .map((event) => event.part?.text ?? "")
    .join("")
  for (const expectedLine of ["[tool] write dummy.txt", "[tool] read dummy.txt", "[tool] edit dummy.txt"]) {
    if (!narrationText.includes(expectedLine)) {
      throw new Error(`Expected distinct action-aware narration line ${expectedLine}, got: ${narrationText}`)
    }
  }
  if (narrationText.includes("[tool] File dummy.txt")) {
    throw new Error(`Narration regressed to generic [tool] File dummy.txt: ${narrationText}`)
  }
  console.log(`PASS acp_tool_display=narration escape hatch with distinct write/read/edit lines on ${runtimeLabel}`)

  // v0.2.0 E2E Check 4: Host-tool round-trip bridge (shell) completes end-to-end
  // on both stock OpenCode 2.7.0+ (suspended HTTP + finishReason: tool-calls)
  // and fork (direct ctx.session.tool.execute).
  writeFileSync(
    join(config, "antigravity.json"),
    JSON.stringify({
      ...baseAntigravityConfig,
      acp_tool_display: "auto",
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["shell"],
    }),
  )
  const bridgeSessionId = "ses_packaged_round_trip_bridge"
  const bridgeResult = await run([
    "run",
    "--standalone",
    "--auto",
    "--format",
    "json",
    "--model",
    "antigravity-provider/gemini-helium#high",
    "--session",
    bridgeSessionId,
    "Run round-trip bridge check",
  ])
  const bridgeEvents = parseJsonLines(bridgeResult.output)
  if (bridgeEvents.some((event) => event.type === "error")) {
    throw new Error(`OpenCode emitted an error on round-trip bridge check: ${bridgeResult.output.slice(-2000)}`)
  }
  const bridgeText = bridgeEvents
    .filter((event) => event.type === "text")
    .map((event) => event.part?.text ?? "")
    .join("")
  if (!bridgeText.includes("FAKE_AGY_REPLY: ROUND_TRIP_OK") || !bridgeText.includes("ROUND_TRIP_LIVE_OK")) {
    throw new Error(`Expected ROUND_TRIP_OK + ROUND_TRIP_LIVE_OK from host shell bridge, got: ${bridgeText.slice(-2000)} ${bridgeResult.errors.slice(-2000)}`)
  }
  console.log(`PASS host-tool bridge round-trip (shell) completed end-to-end on ${runtimeLabel}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  if (process.env.KEEP_OPENCODE_PACKAGE_FIXTURE) {
    console.log(`Runtime evidence: ${temporary}`)
  } else {
    rmSync(temporary, { recursive: true, force: true })
  }
}
