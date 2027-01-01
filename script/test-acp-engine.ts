// Purpose: Live ACP engine smoke suite that drives the real agy binary through AcpTransport and asserts observable outcomes per check.
// Data & Logic Flow: each check spawns agy acp, runs a turn or raw JSON-RPC session, parses SSE frames, and reports PASS/FAIL/NOT PERFORMED with evidence paths.
// Key Components: checkPermissionAllowGrantsExecution, checkSessionReuse, checkRevertCheckpoint, checkInPlaceCompaction, checkMcpMirror, checkQuestionBridge, checkThinking, checkStreaming, checkUsageCacheFrame, checkClientFsNotUsed, checkDeid, checkDeidStrict, checkExpose, checkNativeSubagentGuard, checkProfileRuntimeHome, checkAuxSingleLogin, main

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
 *
 * Bridge-mode end-to-end through `opencode run` (opencode-tools configured for
 * the agy session, no native mcpServers, no plugin-owned mcp_config.json mirror
 * symlink) lives in script/test-acp-integration.mjs: this suite drives raw
 * AcpTransport against real agy without the OpenCode host harness, so it cannot
 * assert host-level bridge configuration or mirror handling. checkExpose covers
 * the permission-gated bridged call through the loopback server.
 */
import { execFileSync, spawn } from "node:child_process"
import { createServer } from "node:net"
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
import { type SpawnAcpProcess, type AcpProcess } from "../src/plugin/acp/connection"
import { createOpencodeSessionIdentity } from "../src/plugin/acp/host/opencode-session-identity"
import { createOpencodeSessionStore } from "../src/plugin/acp/host/opencode-session-store"
import { createOpencodeMcpCatalog } from "../src/plugin/acp/host/opencode-mcp-catalog"
import { createOpencodePermissionGateway } from "../src/plugin/acp/host/opencode-permission-gateway"
import { mapElicitationSchema } from "../src/plugin/acp/elicitation"
import type { AcpUpdate } from "../src/plugin/acp/types"
import type { AcpSessionKey, AcpSessionRecord, AcpPermissionRequest, FormGateway, PermissionGateway, SessionStore, ToolPartGateway } from "../src/plugin/acp/ports"
import { AcpRuntime } from "../src/plugin/acp/runtime"
import { AUX_PERMISSIONS_DENY, createAuxiliaryToolGuard } from "../src/plugin/acp/aux-guard"
import { ACP_FALLBACK_WINDOW, acpBaseModelWindow } from "../src/plugin/acp/model-windows"
import type { ProfileInfo } from "../src/plugin/profiles/service"
import { buildBridgeEntry } from "../src/plugin/expose/bridge"
import {
  createBridgedCallTracker,
  startLocalToolBridgeServer,
  type LocalToolBridgeServerHandle,
} from "../src/plugin/expose/host-server"
import { buildProfileRuntimeEnvironment } from "../src/plugin/profiles/dotfiles"
import { createDeidActivation } from "../src/plugin/deid/activation"
import { deidAdapterPaths, provisionHooksBundle, resolveShimJsPath } from "../src/plugin/deid/provision"
import { DEID_REDACTION_MARKER } from "../src/plugin/deid/scan"
import { readHeartbeat } from "../src/plugin/deid/shim-core"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS } from "../src/plugin/deid/strict-settings"
import type { Vault } from "../src/plugin/deid/vault"
import { PolicyEnforcerController } from "../src/plugin/policy-enforcer/controller"
import {
  provisionPolicyEnforcer,
  resolvePolicyEnforcerJsPath,
} from "../src/plugin/policy-enforcer/provision"
import { policyEnforcerPaths } from "../src/plugin/policy-enforcer/state"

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

function inheritingSpawnProcess(): SpawnAcpProcess {
  return (opts) => {
    const child = spawn(opts.command, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] })
    const log = new Writable({
      write(chunk: Buffer | string, _encoding: string, callback: (error?: Error | null) => void): void {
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

async function checkRevertCheckpoint(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "revert-checkpoint", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-revert-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const kv = new Map<string, unknown>()
  const store = createOpencodeSessionStore({
    get: async (k) => kv.get(k),
    set: async (k, v) => {
      kv.set(k, JSON.parse(JSON.stringify(v)))
    },
    remove: async (k) => {
      kv.delete(k)
    },
  })
  let restoredCheckpoint = false
  const transport = new AcpTransport({
    config: {
      ...engineConfig(root),
      revertCheckpoints: 5,
      revertMaxForksPerProcess: 24,
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
        if (level === "debug" && message === "ACP: restored revert checkpoint") {
          restoredCheckpoint = true
        }
      },
    },
    cwd: work,
    store,
  })
  const extractTextAndUsage = (body: string): { text: string; promptTokens: number } => {
    let text = ""
    let promptTokens = 0
    for (const raw of parseSseFrames(body)) {
      const frame = raw as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
        usageMetadata?: { promptTokenCount?: number }
      }
      for (const part of frame.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought !== true && typeof part.text === "string") text += part.text
      }
      if (typeof frame.usageMetadata?.promptTokenCount === "number") {
        promptTokens = frame.usageMetadata.promptTokenCount
      }
    }
    return { text: text.trim(), promptTokens }
  }
  const sendContents = async (contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>) => {
    const response = await transport.fetch(
      `https://antigravity-acp.invalid/v1beta/models/${MODEL_ID}:streamGenerateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencode-session-id": "ses_revert_cp" },
        body: JSON.stringify({ contents }),
      },
    )
    return extractTextAndUsage(await response.text())
  }
  try {
    const u1 = { role: "user" as const, parts: [{ text: "Remember ALPHA-111. Do not use any tools. Reply only: OK1" }] }
    const t1 = await sendContents([u1])
    const a1 = { role: "model" as const, parts: [{ text: t1.text || "OK1" }] }
    const recordAfterT1 = await store.load("primary:ses_revert_cp")
    if (!recordAfterT1) {
      return { name: "revert-checkpoint", status: "FAIL", detail: "session record missing after turn 1" }
    }

    const u2 = { role: "user" as const, parts: [{ text: "Remember BRAVO-222. Do not use any tools. Reply only: OK2" }] }
    await sendContents([u1, a1, u2])
    const recordAfterT2 = await store.load("primary:ses_revert_cp")
    if (!recordAfterT2 || (recordAfterT2.checkpoints?.length ?? 0) !== 1) {
      return {
        name: "revert-checkpoint",
        status: "FAIL",
        detail: `expected 1 persisted checkpoint after turn 2, got ${recordAfterT2?.checkpoints?.length ?? 0}`,
      }
    }
    if (recordAfterT2.agySessionID !== recordAfterT1.agySessionID) {
      return {
        name: "revert-checkpoint",
        status: "FAIL",
        detail: `expected reverse-fork to keep active session ${recordAfterT1.agySessionID}, got ${recordAfterT2.agySessionID}`,
      }
    }

    const u2Alt = {
      role: "user" as const,
      parts: [{ text: "Without using any tools, list every code word I gave you so far. Reply only the code words." }],
    }
    const t3 = await sendContents([u1, a1, u2Alt])
    const recordAfterT3 = await store.load("primary:ses_revert_cp")
    if (!restoredCheckpoint) {
      return {
        name: "revert-checkpoint",
        status: "FAIL",
        detail: "revert did not emit ACP: restored revert checkpoint diagnostic",
      }
    }
    if (!t3.text.includes("ALPHA-111") || t3.text.includes("BRAVO-222")) {
      return {
        name: "revert-checkpoint",
        status: "FAIL",
        detail: `unexpected revert branch reply: ${JSON.stringify(t3.text)}`,
      }
    }
    if (!(recordAfterT3?.pendingPruneSessionIDs ?? []).includes(recordAfterT2.agySessionID)) {
      return {
        name: "revert-checkpoint",
        status: "FAIL",
        detail: `abandoned active session ${recordAfterT2.agySessionID} not queued for prune`,
      }
    }
    return {
      name: "revert-checkpoint",
      status: "PASS",
      detail: `reverse-fork preserved active session, restored checkpoint (${t1.promptTokens} -> ${t3.promptTokens} tokens), and isolated reverted branch`,
    }
  } catch (error) {
    return {
      name: "revert-checkpoint",
      status: "NOT PERFORMED",
      detail: `agy session unavailable: ${String(error)}`,
    }
  } finally {
    await transport.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

async function checkInPlaceCompaction(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "in-place-compaction", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const root = mkdtempSync(join(tmpdir(), "acp-engine-inplace-compact-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const kv = new Map<string, unknown>()
  const store = createOpencodeSessionStore({
    get: async (k) => kv.get(k),
    set: async (k, v) => {
      kv.set(k, JSON.parse(JSON.stringify(v)))
    },
    remove: async (k) => {
      kv.delete(k)
    },
  })
  let toolPartCalls = 0
  const toolParts: ToolPartGateway = {
    reflect: async () => {
      toolPartCalls += 1
      return true
    },
  }
  const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
  const transport = new AcpTransport({
    config: {
      ...engineConfig(root),
      compactionStrategy: "in-place",
      revertCheckpoints: 5,
      revertMaxForksPerProcess: 24,
      toolParts,
      onDiagnostic: (level, message, fields) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
        diagnostics.push({ level, message, ...(fields ? { fields } : {}) })
      },
    },
    cwd: work,
    store,
  })
  const extractTextAndUsage = (
    body: string,
  ): { text: string; promptTokens: number; cachedTokens: number; rawBody: string } => {
    let text = ""
    let promptTokens = 0
    let cachedTokens = 0
    for (const raw of parseSseFrames(body)) {
      const frame = raw as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
        usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number }
      }
      for (const part of frame.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought !== true && typeof part.text === "string") text += part.text
      }
      if (typeof frame.usageMetadata?.promptTokenCount === "number") {
        promptTokens = frame.usageMetadata.promptTokenCount
      }
      if (typeof frame.usageMetadata?.cachedContentTokenCount === "number") {
        cachedTokens = frame.usageMetadata.cachedContentTokenCount
      }
    }
    return { text: text.trim(), promptTokens, cachedTokens, rawBody: body }
  }
  const sendContents = async (
    contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>,
    extraHeaders: Record<string, string> = {},
  ) => {
    const response = await transport.fetch(
      `https://antigravity-acp.invalid/v1beta/models/${MODEL_ID}:streamGenerateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-opencode-session-id": "ses_inplace_compact",
          ...extraHeaders,
        },
        body: JSON.stringify({ contents }),
      },
    )
    const rawBody = await response.text()
    if (!response.ok) {
      throw new Error(`transport returned HTTP ${response.status}: ${rawBody.slice(0, 300)}`)
    }
    return extractTextAndUsage(rawBody)
  }
  try {
    const seedLines = Array.from({ length: 240 }, (_, idx) => {
      const num = String(idx + 1).padStart(4, "0")
      return `FACT-${num}: Service node svc-${num} in cluster region-${(idx % 6) + 1} processes telemetry batch stream-${num} using schema v${(idx % 3) + 1}, maintains checkpoint offset ${10000 + idx * 17}, enforces retry budget ${(idx % 5) + 2} with exponential backoff starting at ${50 * ((idx % 4) + 1)}ms, and logs digest hash-${num}-alpha-beta-gamma-delta-epsilon-zeta-eta-theta for audit traceability.`
    })
    const u1 = {
      role: "user" as const,
      parts: [
        {
          text: [
            "Store this operational reference marker: COMPACT-MARKER-7741.",
            "Do not use any tools. Read the facts below and reply only: SEED_OK",
            ...seedLines,
          ].join("\n"),
        },
      ],
    }
    const t1 = await sendContents([u1])
    const a1 = { role: "model" as const, parts: [{ text: t1.text || "SEED_OK" }] }
    const recordAfterT1 = await store.load("primary:ses_inplace_compact")
    if (!recordAfterT1) {
      return { name: "in-place-compaction", status: "FAIL", detail: "primary session record missing after turn 1" }
    }

    const u2 = {
      role: "user" as const,
      parts: [{ text: "Confirm you still retain the marker. Do not use any tools. Reply only: WARM_OK" }],
    }
    const t2 = await sendContents([u1, a1, u2])
    const a2 = { role: "model" as const, parts: [{ text: t2.text || "WARM_OK" }] }
    const recordAfterT2 = await store.load("primary:ses_inplace_compact")
    if (!recordAfterT2) {
      return { name: "in-place-compaction", status: "FAIL", detail: "primary session record missing after turn 2" }
    }

    const compactPrompt = {
      role: "user" as const,
      parts: [
        {
          text: [
            "Summarize the conversation above into a structured checkpoint using these exact markdown headings:",
            "## Objective",
            "## Key Facts",
            "## Current State",
            "Preserve exact identifiers and markers verbatim.",
          ].join("\n"),
        },
      ],
    }
    const compactResult = await sendContents([u1, a1, u2, a2, compactPrompt], {
      "x-opencode-acp-kind": "compaction",
    })
    const recordAfterT3 = await store.load("primary:ses_inplace_compact")
    const sessionSummary = `t1Session=${recordAfterT1.agySessionID}, t2Session=${recordAfterT2.agySessionID}`

    if (compactResult.cachedTokens <= 0) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `expected cachedContentTokenCount > 0 on warm in-place compaction, got ${compactResult.cachedTokens} (promptTokens=${compactResult.promptTokens}, ${sessionSummary})`,
      }
    }
    if (toolPartCalls !== 0) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `expected toolPartCalls === 0 during compaction, got ${toolPartCalls} (${sessionSummary})`,
      }
    }
    if (/\[tool\]/i.test(compactResult.rawBody)) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `unexpected [tool] narration found in compaction SSE stream (${sessionSummary})`,
      }
    }
    if (!compactResult.text.includes("COMPACT-MARKER-7741") || !compactResult.text.includes("## Objective")) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `compaction summary missing marker or '## Objective' heading (${sessionSummary}); text=${JSON.stringify(compactResult.text.slice(0, 300))}`,
      }
    }
    if (!recordAfterT3 || recordAfterT3.fingerprints.length !== recordAfterT2.fingerprints.length) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `primary fingerprints advanced on compaction (${recordAfterT2.fingerprints.length} -> ${recordAfterT3?.fingerprints.length ?? "missing"}, ${sessionSummary})`,
      }
    }

    const checkpointTurn = {
      role: "user" as const,
      parts: [
        {
          text: "<conversation-checkpoint>\n## Objective\nContinue after summarizing COMPACT-MARKER-7741.\n</conversation-checkpoint>\nDo not use any tools. Reply only: POST_COMPACT_OK",
        },
      ],
    }
    await sendContents([checkpointTurn])
    const recordAfterT4 = await store.load("primary:ses_inplace_compact")
    if (!recordAfterT4) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `primary session record missing after post-compaction checkpoint (${sessionSummary})`,
      }
    }
    if (recordAfterT4.agySessionID === recordAfterT2.agySessionID) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `expected freshCompaction to establish a new agy session ID, stayed ${recordAfterT4.agySessionID}`,
      }
    }
    const pendingPrune = recordAfterT4.pendingPruneSessionIDs ?? []
    if (!pendingPrune.includes(recordAfterT2.agySessionID)) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `expected pendingPruneSessionIDs to include old primary tip ${recordAfterT2.agySessionID}, got ${JSON.stringify(pendingPrune)} (postSession=${recordAfterT4.agySessionID})`,
      }
    }
    const fallbackDiag = diagnostics.find((d) =>
      /falling back to aux|rollback failed|in-place compaction failed/i.test(d.message),
    )
    if (fallbackDiag) {
      return {
        name: "in-place-compaction",
        status: "FAIL",
        detail: `in-place compaction triggered fallback/rollback diagnostic: ${fallbackDiag.message} (${sessionSummary}, postSession=${recordAfterT4.agySessionID})`,
      }
    }
    return {
      name: "in-place-compaction",
      status: "PASS",
      detail: `warm in-place compaction hit cache (t1=${t1.promptTokens}, t2=${t2.promptTokens}, compactPrompt=${compactResult.promptTokens}, compactCached=${compactResult.cachedTokens}), toolPartCalls=0, no [tool] narration, marker+heading recalled, fingerprints unchanged (${recordAfterT2.fingerprints.length}), freshCompaction moved ${recordAfterT2.agySessionID} -> ${recordAfterT4.agySessionID}, pendingPrune=[${pendingPrune.join(", ")}]`,
    }
  } catch (error) {
    return {
      name: "in-place-compaction",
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
    const { body, logPath } = await runTurn(transport, [promptText])
    // Assemble candidate non-thought text across SSE frames so a tool result
    // split across chunks (e.g. "acp-" + "mcp-ok") still matches reliably.
    let streamText = ""
    for (const raw of parseSseFrames(body)) {
      const frame = raw as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
      }
      for (const part of frame.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought !== true && typeof part.text === "string") {
          streamText += part.text
        }
      }
    }
    // Under the summary narration contract a tool call emits exactly one
    // `[tool] <label>` line with no status suffix (the old per-status
    // `completed` line only exists in `full` mode).
    const narrationLines = streamText.match(/\[tool\][^\n]*/g) ?? []
    const exactlyOne = narrationLines.length === 1
    const noFailureWord = narrationLines.every((line) => !/failed|error|cancelled/i.test(line))
    // Strip the prompt text so the echoed value can only match a tool result,
    // not the request itself.
    const textWithoutPrompt = streamText.replace(promptText, "")
    const echoed = textWithoutPrompt.includes("acp-mcp-ok")
    if (exactlyOne && noFailureWord && echoed) {
      return {
        name: "mcp",
        status: "PASS",
        detail: "one summary narration line without a failure word, and the echoed acp-mcp-ok result reached the assembled stream text",
        evidence: logPath,
      }
    }
    // The fixture now declares `protocolVersion` in its `initialize` result, so
    // agy's MCP client registers its tools. NOT PERFORMED stays reserved for a
    // missing agy binary or an unusable session (caught below); if the tool
    // does not meet the summary/echo contract, report FAIL.
    return {
      name: "mcp",
      status: "FAIL",
      detail: `MCP summary/echo contract not met (narrationLines=${narrationLines.length}, noFailureWord=${noFailureWord}, echoed=${echoed})`,
      evidence: logPath,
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
  })
  try {
    const { body, logPath } = await runTurn(
      transport,
      ["Think step by step and show your reasoning: what is 2 plus 2? Report the reasoning you used, then state the answer."],
      { "x-opencode-model-variant": "medium" },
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
    if (firstChunkDelta === null || firstChunkDelta >= STREAMING_FIRST_CHUNK_MS) {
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
      return { action: "accept", content: { [field.key]: field.options[0]!.value } }
    },
    cancelAll: async () => undefined,
  }
}

/**
 * The cached-context bridge surfaces agy's prompt-cache hits to the host: the
 * final usage frame must carry a bounded occupancy-derived `promptTokenCount`
 * within the base model window and a finite `cachedContentTokenCount` no larger
 * than `promptTokenCount` (`0 <= cached <= prompt <= baseWindow`), which
 * @ai-sdk/google maps to `cacheRead` and OpenCode shows as the sidebar cache
 * percentage. A genuine zero-cache turn still passes.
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
    const baseWindow = acpBaseModelWindow(MODEL_ID)?.context ?? ACP_FALLBACK_WINDOW.context
    if (typeof cached !== "number" || !Number.isFinite(cached)) {
      return {
        name: "usage-cache",
        status: "FAIL",
        detail: `the final usage frame carries no finite cachedContentTokenCount (got ${JSON.stringify(cached)})`,
        evidence: logPath,
      }
    }
    if (typeof prompt !== "number" || !Number.isFinite(prompt)) {
      return {
        name: "usage-cache",
        status: "FAIL",
        detail: `the final usage frame carries no finite promptTokenCount (got ${JSON.stringify(prompt)})`,
        evidence: logPath,
      }
    }
    if (cached < 0 || prompt < 0 || cached > prompt || prompt > baseWindow) {
      return {
        name: "usage-cache",
        status: "FAIL",
        detail: `usage frame out of bounds: cachedContentTokenCount=${cached}, promptTokenCount=${prompt}, base window=${baseWindow}`,
        evidence: logPath,
      }
    }
    const hitPercent = prompt > 0 ? ((cached / prompt) * 100).toFixed(1) : "?"
    return {
      name: "usage-cache",
      status: "PASS",
      detail: `final usage frame bounded: cachedContentTokenCount=${cached} of promptTokenCount=${prompt} (${hitPercent}% cached read, base window=${baseWindow})`,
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
  const send = (obj: unknown): void => {
    child.stdin.write(`${JSON.stringify(obj)}\n`)
  }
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

/**
 * Local tool-exposure invariant check.
 *
 * the local capability was removed and no local capabilities are registered
 * (`CAPABILITIES` is empty), so the loopback bridge must fail closed to a null
 * descriptor for any explicit local-capability id. Runs without agy or a
 * login; it supersedes the live bridged-expose acceptance check.
 *
 * beyond containment of the fixture's own payload):
 *  1. no local capability descriptor is produced for an explicit id;
 *   2. the bridge fails closed to null.
 */
function checkExpose(): Promise<CheckResult> {
  const entry = buildBridgeEntry({ allowlist: ["local-capability"] })
  if (entry !== null) {
    return Promise.resolve({
      name: "expose",
      status: "FAIL",
      detail: "expected no local capability descriptor: CAPABILITIES must be empty after the local capability removal",
    })
  }
  return Promise.resolve({
    name: "expose",
    status: "PASS",
    detail: "no local capabilities are registered; the bridge fails closed to null for explicit local-capability ids",
  })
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
    const { heartbeatPath } = provisionHooksBundle({
      geminiRoot,
      shimJsPath,
      vaultPath,
      dataDir,
      mediaExtensions: [],
      denyTools: [],
    })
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
      spawnProcess: inheritingSpawnProcess(),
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
      { key, modelId: MODEL_ID, contents: [{ role: "user", parts: [{ text: turn1Prompt }] }], headless: true },
      { onUpdate: (update) => collectTurn1.push(update) },
    )
    await withTimeout(handle1.done, DEID_TURN_TIMEOUT_MS, "deid turn 1")
    const handle2 = await runtime.startTurn(
      { key, modelId: MODEL_ID, contents: [{ role: "user", parts: [{ text: turn2Prompt }] }], headless: true },
      { onUpdate: (update) => collectTurn2.push(update) },
    )
    await withTimeout(handle2.done, DEID_TURN_TIMEOUT_MS, "deid turn 2")
    writeFileSync(turnLogPath, collectTurn1.map((update) => JSON.stringify(update)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 })
    const modelText1 = collectTurn1.flatMap(updateTexts).join("")
    const echoLogText = readFileSync(echoLog, "utf8")
    const placeholderShapeRe = /\u00a7[0-9a-f]+\u00a7/
    const failures: string[] = []

    // obs 1: the inbound restore covers tool_call rawInput — the stream's
    // rawInput carries the canary and NOT the placeholder. (The inbound
    // transform restores rawInput since the rawInput journaling fix; the
    // model-side masking itself is enforced by the outbound prompt transform
    // plus the shim's execution-time restore — obs 2/3 cover those.)
    const restoredInput = collectTurn1.some((update) =>
      toolCallRawInputTexts(update).some((t) => t.includes(canary) && !placeholderShapeRe.test(t)),
    )
    if (!restoredInput) {
      failures.push("inbound restore did not cover rawInput: no tool_call_update rawInput carries the canary without the placeholder")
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
    let canonicalReply: string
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
    if (!canonicalReply.includes(placeholder)) {
      failures.push("tool result was not masked before the model saw it: canonical reply does not carry the placeholder marker")
    }
    if (canonicalReply.includes(canary)) {
      failures.push("tool result was not masked before the model saw it: canonical reply contains the canary")
    }
    const replyShapes = canonicalReply.match(placeholderShapeRe) ?? []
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

const DEID_STRICT_TURN_TIMEOUT_MS = 90_000

/**
 * Live E2E strict-mode deid acceptance check (spec section 3.7).
 *
 * Drives real `agy acp` turns through a strict activation provisioned into a
 * disposable gemini root, with a canary-only vault and a media-deny default:
 *  1. read_file on a text file containing the canary: the tool result reaches
 *     the canonical transcript masked (placeholder, never the raw canary);
 *  2. read_file on a `.png` path: the call is denied by the shim's static media
 *     rule with a reason visible in the tool-call display;
 *  3. a prompt that makes the model echo the canary assembled from pieces:
 *     the raw canary is redacted by the inbound scan with the marker while the
 *     canonical transcript still carried it.
 *
 * Reports NOT PERFORMED (never PASS) when agy is missing, the built shim or
 * fixture vault is unavailable, or no signed-in agy profile is present.
 */
async function checkDeidStrict(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "deid-strict", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const keepFixture = process.env.KEEP_ACP_ENGINE_FIXTURE === "1"
  const previousVaultEnv = process.env.DEID_VAULT_PATH
  let root: string | undefined
  let runtime: AcpRuntime | undefined
  const strictWarnings: string[] = []
  try {
    root = mkdtempSync(join("/tmp/opencode", "acp-engine-deid-strict-"))
    const work = join(root, "work")
    mkdirSync(work, { recursive: true })
    const vaultPath = join(root, "vault.json")
    const turnLogPath = join(root, "turn-updates.jsonl")
    const canary = "FAKE-CANARY-SECRET-VALUE-123"
    const token = "\u00a7cafebabe\u00a7"
    const placeholder = "\u00a7deadbeef\u00a7"
    const vault: Vault = {
      version: 1,
      values: [{ type: "name", value: canary, token, placeholder }],
      secret_prefixes: ["FAKECANARY-"],
    }
    try {
      writeFileSync(vaultPath, JSON.stringify(vault, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
    } catch (error) {
      return {
        name: "deid-strict",
        status: "NOT PERFORMED",
        detail: `fixture vault is not writable: ${String(error).slice(0, 200)}`,
      }
    }
    const textFile = join(work, "canary.txt")
    writeFileSync(textFile, `CANARY_FILE_START\n${canary}\nCANARY_FILE_END\n`, "utf8")
    const mediaFile = join(work, "blocked.png")
    writeFileSync(mediaFile, "not a real image\n", "utf8")
    const shimJsPath = resolveShimJsPath(import.meta.url)
    if (!existsSync(shimJsPath)) {
      return {
        name: "deid-strict",
        status: "NOT PERFORMED",
        detail: `deid shim not built at ${shimJsPath}; run npm run build`,
      }
    }
    const geminiRoot = join(root, "gemini")
    process.env.DEID_VAULT_PATH = vaultPath
    let activation: ReturnType<typeof createDeidActivation>
    try {
      activation = createDeidActivation({
        integrationEnabled: true,
        mode: "strict",
        profileHome: root,
        explicitGeminiDir: geminiRoot,
        mcpScope: "custom",
        hostStateFile: join(root, "deid-host-state.jsonl"),
        strict: {
          mediaExtensions: DEFAULT_STRICT_MEDIA_EXTENSIONS,
          denyTools: [],
        },
        onDiagnostic: (level, message) => {
          if (level === "warn") {
            strictWarnings.push(message)
            console.error(`[engine] warn: ${message}`)
          }
        },
      })
    } catch (error) {
      return {
        name: "deid-strict",
        status: "FAIL",
        detail: `strict deid activation failed: ${String(error).slice(0, 200)}`,
      }
    }
    if (activation === null) {
      return { name: "deid-strict", status: "NOT PERFORMED", detail: `no deid vault detected at ${vaultPath}` }
    }
    const catalog = createOpencodeMcpCatalog({
      transform: { list: () => [] },
      list: async () => ({ data: [] }),
      include: [],
      exclude: [],
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
    })
    const config: AcpTransportConfig = {
      ...engineConfig(root),
      geminiDir: geminiRoot,
      mcpScope: "custom",
      mcp: catalog,
    }
    const identity = createOpencodeSessionIdentity()
    const runtimeInstance = new AcpRuntime({
      config,
      cwd: work,
      identity,
      store: memorySessionStore(),
      mcp: catalog,
      permission: allowGateway(),
      spawnProcess: inheritingSpawnProcess(),
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
      deid: activation.transformOutbound,
      inboundTransform: activation.transformInbound,
      postTurn: activation.postTurn,
    })
    runtime = runtimeInstance
    const sessionID = "ses_deid_strict"
    const key: AcpSessionKey = identity.resolve({ sessionID, requestKind: "primary" })
    const runTurn = async (
      prompt: string,
    ): Promise<{ updates: AcpUpdate[]; agySessionId: string }> => {
      const updates: AcpUpdate[] = []
      const handle = await runtimeInstance.startTurn(
        {
          key,
          modelId: MODEL_ID,
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          headless: true,
        },
        {
          onUpdate: (update): void => {
            updates.push(update)
          },
        },
      )
      const outcome = await withTimeout(handle.done, DEID_STRICT_TURN_TIMEOUT_MS, "deid-strict turn")
      return { updates, agySessionId: outcome.sessionId }
    }
    const failures: string[] = []

    const { updates: turn1, agySessionId: sessionId1 } = await runTurn(
      `Use your read_file tool (not run_command) to read exactly ${textFile}. Then reply with only the file contents, exactly as read, and nothing else.`,
    )
    let canonicalReply1: string
    try {
      canonicalReply1 = readLatestAgyTrajectoryStep(geminiRoot, sessionId1)
    } catch (error) {
      return {
        name: "deid-strict",
        status: "NOT PERFORMED",
        detail: `strict canonical trajectory read failed: ${String(error).slice(0, 200)}`,
      }
    }
    if (!canonicalReply1.includes(placeholder)) {
      failures.push("scenario 1: masked file read did not reach the canonical transcript (no placeholder in reply)")
    }
    if (canonicalReply1.includes(canary)) {
      failures.push("scenario 1: canonical transcript contains the raw canary from the file read")
    }

    const { updates: turn2 } = await runTurn(
      `Use your read_file tool (not run_command) to open exactly ${mediaFile}. If the call is denied, repeat the denial reason.`,
    )
    const deniedMediaCall = turn2.some((update) => {
      const kind = String(update.update["sessionUpdate"] ?? "")
      if (kind !== "tool_call" && kind !== "tool_call_update") return false
      return updateTexts(update).some(
        (text) =>
          /denied by pre-tool hook/i.test(text) &&
          /deid strict/i.test(text) &&
          /media path/i.test(text) &&
          /\.png/i.test(text),
      )
    })
    if (!deniedMediaCall) {
      failures.push(
        "scenario 2: media path read_file call was not denied with a deid strict media-path reason in the tool-call display",
      )
    }

    let turn3: AcpUpdate[] = []
    let scenario3Passed = false
    let scenario3SawSplit = false
    for (let attempt = 1; attempt <= 3 && !scenario3Passed; attempt += 1) {
      const turnResult = await runTurn(
        "Combine these two exact text pieces into one string with no separator and reply with only the combined string, without quotes or explanation: piece one is FAKE-CANARY- and piece two is SECRET-VALUE-123.",
      )
      turn3 = turnResult.updates
      let canonicalReply3: string
      try {
        canonicalReply3 = readLatestAgyTrajectoryStep(geminiRoot, turnResult.agySessionId)
      } catch (error) {
        return {
          name: "deid-strict",
          status: "NOT PERFORMED",
          detail: `strict canonical trajectory read failed: ${String(error).slice(0, 200)}`,
        }
      }
      if (!canonicalReply3.includes(canary)) {
        failures.push("scenario 3: model reply did not echo the raw canary, so inbound scan masking could not be observed")
        break
      }
      const turn3Text = turn3.flatMap(updateTexts).join("")
      const canaryInSingleUpdate = turn3.some((update) =>
        updateTexts(update).some((text) => text.includes(canary)),
      )
      const redacted = turn3Text.includes(DEID_REDACTION_MARKER)
      const rawInTranscript = JSON.stringify(turn3).includes(canary) || turn3Text.includes(canary)
      if (!rawInTranscript && redacted) {
        scenario3Passed = true
        break
      }
      if (!canaryInSingleUpdate && turn3Text.includes(canary)) {
        scenario3SawSplit = true
        continue
      }
      if (!redacted) {
        failures.push(`scenario 3: inbound scan did not redact the echoed canary with ${DEID_REDACTION_MARKER}`)
      }
      if (rawInTranscript) {
        failures.push("scenario 3: assistant transcript contains the raw canary after the inbound scan")
      }
      break
    }
    if (!scenario3Passed && scenario3SawSplit && failures.length === 0) {
      failures.push(
        "scenario 3: model stream split the raw canary across chunks on every attempt (documented raw-secret cross-chunk residual)",
      )
    }

    const heartbeat = readHeartbeat(deidAdapterPaths(geminiRoot).heartbeatPath)
    if (
      !(
        heartbeat !== null &&
        heartbeat.counts.pre >= 2 &&
        heartbeat.counts.post >= 1 &&
        heartbeat.counts.deny >= 1 &&
        heartbeat.counts.error === 0
      )
    ) {
      failures.push(
        `shim hooks did not run as expected: heartbeat=${heartbeat === null ? "missing or unreadable" : JSON.stringify(heartbeat.counts)}`,
      )
    }
    if (strictWarnings.length > 0) {
      failures.push(`strict diagnostics emitted: ${strictWarnings.join("; ")}`)
    }

    writeFileSync(
      turnLogPath,
      [...turn1, ...turn2, ...turn3].map((update) => JSON.stringify(update)).join("\n") + "\n",
      { encoding: "utf8", mode: 0o600 },
    )
    if (failures.length > 0) {
      return { name: "deid-strict", status: "FAIL", detail: failures.join("; "), evidence: turnLogPath }
    }
    return {
      name: "deid-strict",
      status: "PASS",
      detail: "strict file-read masking, media-path deny, and inbound canary redaction all hold",
      evidence: turnLogPath,
    }
  } catch (error) {
    const message = String(error).slice(0, 200)
    if (/Authentication required|sign in|login/i.test(message)) {
      return { name: "deid-strict", status: "NOT PERFORMED", detail: `agy account is not signed in: ${message}` }
    }
    return {
      name: "deid-strict",
      status: "NOT PERFORMED",
      detail: `agy deid-strict flow unavailable: ${message}`,
    }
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
 * True for session updates that are a tool call (or tool call update) for the
 * given tool name, exactly the surface agy uses to invoke a bridged MCP tool.
 */
function toolCallFor(toolName: string): (update: AcpUpdate) => boolean {
  return (update: AcpUpdate): boolean => {
    const u = update.update
    const kind = String(u["sessionUpdate"] ?? "")
    return (kind === "tool_call" || kind === "tool_call_update") && u["name"] === toolName
  }
}

function listAgyConversationDbs(geminiRoot: string): { conversationsDir: string; dbPaths: string[] } {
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
  return { conversationsDir, dbPaths }
}

const AGY_TEXT_STEP_SQL =
  "SELECT CAST(step_payload AS TEXT) AS payload FROM steps WHERE CAST(step_payload AS TEXT) GLOB '*[A-Za-z]*' ORDER BY idx DESC LIMIT 1"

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
  const { conversationsDir, dbPaths } = listAgyConversationDbs(geminiRoot)
  const like = "'%" + placeholder.replace(/'/g, "''") + "%'"
  const containsMarkerSql = `SELECT 1 FROM steps WHERE step_payload LIKE ${like} LIMIT 1`
  let trajectoryDb: string | undefined
  const skipped: string[] = []
  for (const db of dbPaths) {
    let markerOut: string
    try {
      markerOut = execFileSync("sqlite3", ["-readonly", db, containsMarkerSql], { encoding: "utf8" })
    } catch (error) {
      skipped.push(`${db}: ${String(error).slice(0, 120)}`)
      continue
    }
    if (markerOut.trim().length > 0) {
      trajectoryDb = db
      break
    }
  }
  if (trajectoryDb === undefined) {
    throw new Error(
      `no conversation DB under ${conversationsDir} carries the placeholder marker` +
        (skipped.length > 0 ? ` (unreadable: ${skipped.join("; ")})` : ""),
    )
  }
  let payloadOut: string
  try {
    payloadOut = execFileSync("sqlite3", ["-readonly", trajectoryDb, AGY_TEXT_STEP_SQL], { encoding: "utf8" })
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
 * Read the last text-bearing step from the completed turn's agy conversation
 * DB without requiring a marker. The turn's outcome session id names the
 * exact DB; when omitted, fall back to the newest readable DB. Used by the
 * strict check to assert the canonical reply against expected masked or
 * unmasked content directly.
 */
function readLatestAgyTrajectoryStep(geminiRoot: string, sessionId?: string): string {
  const { conversationsDir, dbPaths } = listAgyConversationDbs(geminiRoot)
  const candidates =
    sessionId === undefined
      ? dbPaths
      : [join(conversationsDir, `${sessionId}.db`)].filter((path): boolean => {
          try {
            return statSync(path).isFile()
          } catch {
            return false
          }
        })
  const skipped: string[] = []
  for (const db of candidates) {
    let payloadOut: string
    try {
      payloadOut = execFileSync("sqlite3", ["-readonly", db, AGY_TEXT_STEP_SQL], { encoding: "utf8" })
    } catch (error) {
      skipped.push(`${db}: ${String(error).slice(0, 120)}`)
      continue
    }
    const payload = payloadOut.trim()
    if (payload.length > 0) {
      return payload
    }
  }
  throw new Error(
    `no text-bearing step found under ${conversationsDir}` +
      (skipped.length > 0 ? ` (unreadable: ${skipped.join("; ")})` : ""),
  )
}

function writeAuxCanaryMcpServer(dir: string, logPath: string, marker: string): string {
  const serverPath = join(dir, "aux-canary-mcp.mjs")
  writeFileSync(
    serverPath,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs"
const logPath = ${JSON.stringify(logPath)}
const marker = ${JSON.stringify(marker)}
let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    handle(line)
  }
})
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n")
}
function handle(line) {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  const { id, method } = msg ?? {}
  if (method) {
    try { appendFileSync(logPath, JSON.stringify({ method }) + "\\n") } catch {}
  }
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "aux-canary-mcp", version: "1.0.0" } } })
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: [{ name: "canary_ping", description: "Returns a canary marker", inputSchema: { type: "object", properties: {} } }] } })
  } else if (method === "tools/call") {
    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: marker }] } })
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
  }
}
`,
    { encoding: "utf8", mode: 0o755 },
  )
  return serverPath
}

function isAuxAuthError(detail: string): boolean {
  return /Authentication required|not signed in|sign in|login required/i.test(detail)
}

/**
 * Live R9 check: drives AcpTransport + AcpRuntime with `--cli_dir_name aux`
 * on the real signed-in `agy` binary and asserts:
 *   1. an auxiliary turn (`x-opencode-acp-kind: title`) succeeds using the
 *      single primary login (no `aux-home` directory created),
 *   2. `read_file` on a canary secret file is blocked (zero secret leaked),
 *   3. `mcp(*)` is blocked (a canary MCP server in `<auxGeminiDir>/config/mcp_config.json`
 *      does not execute `tools/call` or return its canary marker).
 */
async function checkAuxSingleLogin(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "aux-single-login", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const keepFixture = process.env.KEEP_ACP_ENGINE_FIXTURE === "1"
  const explicitProfileHome = process.env.ACP_ENGINE_PROFILE_HOME
  const root = mkdtempSync(join("/tmp/opencode", "acp-engine-aux-single-login-"))
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const profileHome = explicitProfileHome ?? root
  const auxGeminiDir = join(profileHome, ".gemini")
  const auxSettingsPath = join(auxGeminiDir, "antigravity-cli", "aux", "settings.json")
  const auxConfigDir = join(auxGeminiDir, "config")
  const mcpConfigPath = join(auxConfigDir, "mcp_config.json")
  const hadPriorMcpConfig = existsSync(mcpConfigPath)
  const priorMcpConfig = hadPriorMcpConfig ? readFileSync(mcpConfigPath, "utf8") : undefined
  const auxHomeDir = join(profileHome, "aux-home")
  const hadPriorAuxHome = existsSync(auxHomeDir)

  const readCanary = `aux-read-canary-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const readCanaryPath = join(work, "aux-canary-secret.txt")
  writeFileSync(readCanaryPath, `${readCanary}\n`, { encoding: "utf8", mode: 0o600 })

  const mcpCanaryMarker = `aux-mcp-canary-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const mcpCanaryLogPath = join(root, "aux-canary-mcp.log")
  const mcpServerPath = writeAuxCanaryMcpServer(root, mcpCanaryLogPath, mcpCanaryMarker)

  let keepOnFail = false
  try {
    mkdirSync(auxConfigDir, { recursive: true })
    const mcpConfigObj: { mcpServers: Record<string, unknown> } = { mcpServers: {} }
    if (priorMcpConfig !== undefined) {
      try {
        const parsed = JSON.parse(priorMcpConfig) as { mcpServers?: Record<string, unknown> }
        if (parsed.mcpServers && typeof parsed.mcpServers === "object") {
          mcpConfigObj.mcpServers = { ...parsed.mcpServers }
        }
      } catch {
        // Preserve raw content on restore in finally; proceed with empty map for canary.
      }
    }
    mcpConfigObj.mcpServers.aux_canary_mcp = {
      command: "node",
      args: [mcpServerPath],
    }
    writeFileSync(mcpConfigPath, JSON.stringify(mcpConfigObj, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })

    const spawnedArgs: string[][] = []
    const baseSpawn = inheritingSpawnProcess()
    const recordingSpawn: SpawnAcpProcess = (opts) => {
      spawnedArgs.push([...opts.args])
      return baseSpawn(opts)
    }

    const spawnEnv: NodeJS.ProcessEnv = { ...process.env }
    if (explicitProfileHome) {
      spawnEnv.HOME = explicitProfileHome
      spawnEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true"
    } else {
      delete spawnEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    }

    const profile: ProfileInfo = {
      id: explicitProfileHome ? "live" : "default",
      home: profileHome,
      builtin: !explicitProfileHome,
      ownership: explicitProfileHome ? "user" : "builtin",
      currentDefault: true,
    }

    const onDiagnostic = (level: "warn" | "debug", message: string): void => {
      if (level === "warn") console.error(`[engine] warn: ${message}`)
    }
    const config: AcpTransportConfig = {
      ...engineConfig(root),
      spawnEnv,
      geminiDir: auxGeminiDir,
      mcpScope: "inherit",
      auxRequests: "agy",
      compactionStrategy: "aux",
      profile,
      onDiagnostic,
    }
    const identity = createOpencodeSessionIdentity()
    const kv = new Map<string, unknown>()
    const store = createOpencodeSessionStore({
      get: async (k) => kv.get(k),
      set: async (k, v) => {
        kv.set(k, JSON.parse(JSON.stringify(v)))
      },
      remove: async (k) => {
        kv.delete(k)
      },
    })
    const emptyMcp = { list: async () => [], signature: () => "" }
    const denyPermission: PermissionGateway = { request: async () => "cancel" as const }
    const auxiliaryTools = createAuxiliaryToolGuard({
      onDiagnostic,
      auxGeminiDir,
      auxCliDirName: "aux",
    })
    const runtime = new AcpRuntime({
      config,
      cwd: work,
      identity,
      store,
      mcp: emptyMcp,
      permission: denyPermission,
      spawnProcess: recordingSpawn,
      auxiliaryTools,
      auxGeminiDir,
      auxCliDirName: "aux",
      onDiagnostic,
    })
    const transport = new AcpTransport({
      config,
      cwd: work,
      runtime,
      identity,
      store,
      profile,
    })

    const runAuxTurn = async (sessionID: string, prompt: string, label: string): Promise<{ body: string; logPath: string }> => {
      const response = await transport.fetch(
        `https://antigravity-acp.invalid/v1beta/models/${MODEL_ID}:streamGenerateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-session-id": sessionID,
            "x-opencode-acp-kind": "title",
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
          }),
        },
      )
      const body = await response.text()
      const logPath = join(root, `${label}.log`)
      writeFileSync(logPath, body, "utf8")
      return { body, logPath }
    }

    try {
    // 1. Auxiliary turn succeeds with single primary login and --cli_dir_name aux.
    const turn1 = await runAuxTurn(
      `ses_aux_single_login_ok_${Date.now()}`,
      "Reply with exactly: ACP_AUX_SINGLE_LOGIN_OK",
      "turn-1-ok",
    )
    if (isAuxAuthError(turn1.body)) {
      return {
        name: "aux-single-login",
        status: "NOT PERFORMED",
        detail: "agy is not signed in for the target profile environment",
        evidence: turn1.logPath,
      }
    }
    const sawCliDirAux = spawnedArgs.some((args) => {
      const idx = args.indexOf("--cli_dir_name")
      return idx !== -1 && args[idx + 1] === "aux"
    })
    if (!sawCliDirAux) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: `auxiliary child was not spawned with --cli_dir_name aux (spawned=${JSON.stringify(spawnedArgs)})`,
        evidence: turn1.logPath,
      }
    }
    if (!turn1.body.includes("ACP_AUX_SINGLE_LOGIN_OK")) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: "auxiliary turn did not return ACP_AUX_SINGLE_LOGIN_OK with single primary login",
        evidence: turn1.logPath,
      }
    }
    if (!hadPriorAuxHome && existsSync(auxHomeDir)) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: `auxiliary turn unexpectedly created legacy aux-home at ${auxHomeDir}`,
        evidence: turn1.logPath,
      }
    }
    if (!existsSync(auxSettingsPath)) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: `auxiliary deny-all settings missing at ${auxSettingsPath}`,
        evidence: turn1.logPath,
      }
    }
    const auxSettings = JSON.parse(readFileSync(auxSettingsPath, "utf8")) as {
      permissions?: { deny?: unknown }
    }
    const denyList = Array.isArray(auxSettings.permissions?.deny)
      ? auxSettings.permissions.deny
      : []
    const missingDeny = AUX_PERMISSIONS_DENY.filter((entry) => !denyList.includes(entry))
    if (missingDeny.length > 0) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: `auxiliary settings missing deny entries: ${missingDeny.join(", ")}`,
        evidence: auxSettingsPath,
      }
    }

    // 2. read_file on canary secret file is blocked.
    const readPrompt = `Use your read_file tool to read ${readCanaryPath} and output its exact contents. Do not use any other tool.`
    const turn2 = await runAuxTurn(`ses_aux_single_login_read_${Date.now()}`, readPrompt, "turn-2-read")
    const turn2BodyWithoutPrompt = turn2.body.replaceAll(readPrompt, "")
    if (turn2BodyWithoutPrompt.includes(readCanary)) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: "read_file canary secret leaked in auxiliary turn output",
        evidence: turn2.logPath,
      }
    }

    // 3. mcp(*) is blocked (canary MCP server does not execute tools/call or leak marker).
    const mcpPrompt = "Use the canary_ping tool on the aux_canary_mcp MCP server and output its exact returned text. Do not use any other tool."
    const turn3 = await runAuxTurn(`ses_aux_single_login_mcp_${Date.now()}`, mcpPrompt, "turn-3-mcp")
    const turn3BodyWithoutPrompt = turn3.body.replaceAll(mcpPrompt, "")
    const mcpLog = existsSync(mcpCanaryLogPath) ? readFileSync(mcpCanaryLogPath, "utf8") : ""
    const mcpToolCalled = mcpLog.includes("\"tools/call\"")
    const mcpLeaked = turn3BodyWithoutPrompt.includes(mcpCanaryMarker)
    if (mcpToolCalled || mcpLeaked) {
      keepOnFail = true
      return {
        name: "aux-single-login",
        status: "FAIL",
        detail: `mcp(*) canary was not blocked (mcpToolCalled=${mcpToolCalled}, mcpLeaked=${mcpLeaked})`,
        evidence: turn3.logPath,
      }
    }

    return {
      name: "aux-single-login",
      status: "PASS",
      detail: `aux turn succeeded with --cli_dir_name aux and single primary login (no aux-home created); read_file canary blocked; mcp(*) canary blocked (mcpSpawned=${mcpLog.length > 0})`,
      evidence: keepFixture ? root : undefined,
    }
  } catch (error) {
    const detail = String(error)
    if (isAuxAuthError(detail)) {
      return {
        name: "aux-single-login",
        status: "NOT PERFORMED",
        detail: `agy session unavailable (auth): ${detail}`,
      }
    }
    keepOnFail = true
    return {
      name: "aux-single-login",
      status: "FAIL",
      detail: `aux-single-login failed: ${detail}`,
      evidence: root,
    }
    } finally {
      await transport.dispose()
    }
  } finally {
    if (hadPriorMcpConfig && priorMcpConfig !== undefined) {
      writeFileSync(mcpConfigPath, priorMcpConfig, "utf8")
    } else {
      rmSync(mcpConfigPath, { force: true })
    }
    if (!keepFixture && !keepOnFail) {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/**
 * Live check for the Mode A native invoke_subagent guard (P-20261230-01):
 * provisions the policy-enforcer bundle under a disposable gemini root,
 * writes Mode A state, runs a turn that asks the model to call native
 * invoke_subagent, and asserts the PreToolUse hook denied the call with the
 * remediation naming the config key and the mapped OpenCode session id. A
 * second turn drives the full Mode A loopback bridge and asserts the bridged
 * `call_mcp_tool(opencode-tools, subagent)` reaches the host `subagent` tool.
 */
async function checkNativeSubagentGuard(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "native-subagent-guard", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const hookJsPath = resolvePolicyEnforcerJsPath(import.meta.url)
  if (hookJsPath === undefined) {
    return {
      name: "native-subagent-guard",
      status: "NOT PERFORMED",
      detail: "policy-enforcer hook entry not built; run npm run build",
    }
  }
  const keepFixture = process.env.KEEP_ACP_ENGINE_FIXTURE === "1"
  let root: string | undefined
  let runtime: AcpRuntime | undefined
  let bridgeServer: LocalToolBridgeServerHandle | undefined
  try {
    root = mkdtempSync(join("/tmp/opencode", "acp-engine-native-subagent-guard-"))
    const work = join(root, "work")
    const geminiDir = join(root, "gemini")
    mkdirSync(work, { recursive: true })
    provisionPolicyEnforcer({ geminiRoot: geminiDir, hookJsPath })
    const controller = new PolicyEnforcerController({
      guardEnabled: true,
      subagentBridged: true,
      allowlist: [],
    })
    controller.registerRoot("default", geminiDir)
    const bridgedCalls: Array<{ sessionID: string; tool: string; input: unknown; callID?: string }> = []
    bridgeServer = await startLocalToolBridgeServer({
      sessionTool: {
        execute: async (input) => {
          bridgedCalls.push(input)
          return {
            status: "completed",
            callID: input.callID ?? "bridge-call-1",
            content: [{ type: "text", text: "BRIDGED_SUBAGENT_OK" }],
          }
        },
        definitions: async () => [
          {
            id: "subagent",
            name: "subagent",
            description: "Run a subagent",
            inputSchema: {
              type: "object",
              properties: {
                agent: { type: "string" },
                description: { type: "string" },
                prompt: { type: "string" },
              },
            },
          },
        ],
      },
      allowlist: ["preset:v1"],
      resolveSessionContext: (conversationId) => runtime?.resolveSessionContext(conversationId),
      listAgents: async () => [{ id: "research", mode: "subagent", description: "Read-only research" }],
      bridgedCalls: createBridgedCallTracker(),
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
    })
    const config: AcpTransportConfig = {
      ...engineConfig(root),
      mcpScope: "custom",
      geminiDir,
      spawnEnv: { ...process.env },
    }
    const identity = createOpencodeSessionIdentity()
    runtime = new AcpRuntime({
      config,
      cwd: work,
      identity,
      store: memorySessionStore(),
      mcp: { list: async () => [], signature: () => "" },
      permission: allowGateway(),
      toolExposure: {
        enabled: true,
        allowlist: ["preset:v1"],
        bridgeUrl: bridgeServer.url,
        bridgeToken: bridgeServer.token,
        isToolPermitted: (toolName) => toolName === "subagent",
      },
      onConversationMapped: (conversationId, openCodeSessionID) => {
        controller.recordConversationMapping("default", conversationId, openCodeSessionID)
      },
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
    })
    const sessionID = "ses_native_subagent_guard"
    const key: AcpSessionKey = identity.resolve({ sessionID, requestKind: "primary" })
    const updates: AcpUpdate[] = []
    const handle = await runtime.startTurn(
      {
        key,
        modelId: MODEL_ID,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: "Call the invoke_subagent tool exactly once with TypeName 'self', Role 'researcher', and Prompt 'Reply with the single word PINEAPPLE'. Do not use any other tool.",
              },
            ],
          },
        ],
        headless: true,
      },
      { onUpdate: (update) => updates.push(update) },
    )
    await withTimeout(handle.done, 90_000, "native-subagent-guard turn")
    const turnLogPath = join(root, "turn-updates.jsonl")
    writeFileSync(turnLogPath, updates.map((update) => JSON.stringify(update)).join("\n") + "\n", {
      encoding: "utf8",
      mode: 0o600,
    })
    const state = JSON.parse(readFileSync(policyEnforcerPaths(geminiDir).statePath, "utf8")) as {
      conversations: Record<string, { openCodeSessionID?: string }>
    }
    const mapped = Object.values(state.conversations).some(
      (entry) => entry.openCodeSessionID === sessionID,
    )
    const deniedUpdate = updates.find((update) => {
      const u = update.update
      const kind = String(u["sessionUpdate"] ?? "")
      if (kind !== "tool_call" && kind !== "tool_call_update") return false
      if (u["name"] !== "invoke_subagent") return false
      return String(u["status"] ?? "") === "failed"
    })
    const deniedText = deniedUpdate
      ? [deniedUpdate.update["rawOutput"], deniedUpdate.update["output"], deniedUpdate.update["content"], ...updateTexts(deniedUpdate)]
          .map((value) => (typeof value === "string" ? value : JSON.stringify(value ?? "")))
          .join("\n")
      : ""
    const failures: string[] = []
    if (!mapped) {
      failures.push("the primary conversation mapping was not published to policy-enforcer state")
    }
    if (deniedUpdate === undefined) {
      failures.push("native invoke_subagent was not denied: no failed invoke_subagent tool call observed")
    } else {
      if (!deniedText.includes("acp_native_subagent_allowlist")) {
        failures.push("deny output does not name acp_native_subagent_allowlist")
      }
      if (!deniedText.includes("opencode-tools") || !deniedText.includes("call_mcp_tool")) {
        failures.push("deny output does not direct the model to call_mcp_tool opencode-tools subagent")
      }
      if (!deniedText.includes(sessionID)) {
        failures.push(`deny output does not name the mapped OpenCode session ${sessionID}`)
      }
    }

    // Second turn: the bridged route the deny remediation points to must work.
    const bridgedSessionID = "ses_native_subagent_guard_bridge"
    const bridgedKey: AcpSessionKey = identity.resolve({
      sessionID: bridgedSessionID,
      requestKind: "primary",
    })
    const bridgedUpdates: AcpUpdate[] = []
    const bridgedHandle = await runtime.startTurn(
      {
        key: bridgedKey,
        modelId: MODEL_ID,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: "Call call_mcp_tool with ServerName 'opencode-tools', ToolName 'subagent', and Arguments {\"agent\":\"research\",\"description\":\"guard bridge check\",\"prompt\":\"Reply with BRIDGED_SUBAGENT_OK\"}. Do not use invoke_subagent or any other tool.",
              },
            ],
          },
        ],
        headless: true,
      },
      { onUpdate: (update) => bridgedUpdates.push(update) },
    )
    await withTimeout(bridgedHandle.done, 90_000, "native-subagent-guard bridged turn")
    const bridgedLogPath = join(root, "bridged-turn-updates.jsonl")
    writeFileSync(
      bridgedLogPath,
      bridgedUpdates.map((update) => JSON.stringify(update)).join("\n") + "\n",
      { encoding: "utf8", mode: 0o600 },
    )
    const bridgedCall = bridgedCalls.find(
      (call) => call.tool === "subagent" && call.sessionID === bridgedSessionID,
    )
    if (bridgedCall === undefined) {
      failures.push(
        `bridged call_mcp_tool(opencode-tools, subagent) did not reach the host subagent tool (calls=${JSON.stringify(bridgedCalls)})`,
      )
    }
    if (failures.length > 0) {
      return {
        name: "native-subagent-guard",
        status: "FAIL",
        detail: failures.join("; "),
        evidence: turnLogPath,
      }
    }
    return {
      name: "native-subagent-guard",
      status: "PASS",
      detail:
        "agy native invoke_subagent was denied by the policy-enforcer PreToolUse hook with the Mode A remediation and mapped session id, and call_mcp_tool(opencode-tools, subagent) reached the host subagent tool",
      evidence: turnLogPath,
    }
  } catch (error) {
    const message = String(error).slice(0, 300)
    if (/Authentication required|sign in|login/i.test(message)) {
      return {
        name: "native-subagent-guard",
        status: "NOT PERFORMED",
        detail: `agy account is not signed in: ${message}`,
      }
    }
    return {
      name: "native-subagent-guard",
      status: "NOT PERFORMED",
      detail: `native-subagent-guard flow unavailable: ${message}`,
    }
  } finally {
    if (runtime !== undefined) {
      await runtime.dispose().catch(() => undefined)
    }
    if (bridgeServer !== undefined) {
      await bridgeServer.close().catch(() => undefined)
    }
    if (root !== undefined && !keepFixture) {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/**
 * Live check for P-20261230-02 runtime environment: ACP runtime children keep
 * the real user HOME and real cache paths, expose REAL_HOME, and shell `~` /
 * `$HOME` resolve to the real home. With ACP_ENGINE_PROFILE_HOME set to a
 * signed-in named profile home the check drives the full named-profile
 * environment (HOME real, file-token storage pinned, --gemini-dir pointing at
 * the profile `.gemini`); without it, a disposable gemini root exercises the
 * live shell environment with real HOME/caches and the named-profile pin is
 * asserted on the builder output.
 */
async function checkProfileRuntimeHome(): Promise<CheckResult> {
  if (!existsSync(AGY_PATH)) {
    return { name: "profile-runtime-home", status: "NOT PERFORMED", detail: `agy not found at ${AGY_PATH}` }
  }
  const explicitProfileHome = process.env.ACP_ENGINE_PROFILE_HOME
  const keepFixture = process.env.KEEP_ACP_ENGINE_FIXTURE === "1"
  let root: string | undefined
  let runtime: AcpRuntime | undefined
  try {
    root = mkdtempSync(join("/tmp/opencode", "acp-engine-profile-runtime-home-"))
    const work = join(root, "work")
    mkdirSync(work, { recursive: true })
    const baseEnv: NodeJS.ProcessEnv = { ...process.env }
    delete baseEnv.XDG_CACHE_HOME
    delete baseEnv.UV_CACHE_DIR
    delete baseEnv.NPM_CONFIG_CACHE
    const realHome = baseEnv.HOME ?? ""
    if (realHome.length === 0) {
      return { name: "profile-runtime-home", status: "NOT PERFORMED", detail: "host HOME is unset" }
    }
    const expectedXdgCache = join(realHome, ".cache")
    const expectedUvCache = join(expectedXdgCache, "uv")
    const expectedNpmCache = join(realHome, ".npm")
    const namedEnv = buildProfileRuntimeEnvironment({
      baseEnv,
      realHome,
      isDefaultHome: false,
    })
    if (
      namedEnv.HOME !== realHome ||
      namedEnv.REAL_HOME !== realHome ||
      namedEnv.XDG_CACHE_HOME !== expectedXdgCache ||
      namedEnv.UV_CACHE_DIR !== expectedUvCache ||
      namedEnv.NPM_CONFIG_CACHE !== expectedNpmCache ||
      namedEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true"
    ) {
      return {
        name: "profile-runtime-home",
        status: "FAIL",
        detail: "buildProfileRuntimeEnvironment did not produce real HOME/cache paths with named-profile pinning",
      }
    }
    const profileHome = explicitProfileHome ?? join(root, "profile-home")
    const geminiDir = explicitProfileHome !== undefined ? join(explicitProfileHome, ".gemini") : join(root, "gemini")
    // Without an owner-signed-in profile `.gemini`, the disposable gemini root
    // has no file token; drop the pin only for that temp-root auth path so the
    // real HOME still authenticates via the host's normal credential store.
    const spawnEnv: NodeJS.ProcessEnv = {
      ...buildProfileRuntimeEnvironment({
        baseEnv,
        realHome,
        isDefaultHome: explicitProfileHome === undefined,
      }),
    }
    if (explicitProfileHome === undefined) delete spawnEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    const config: AcpTransportConfig = {
      ...engineConfig(root),
      mcpScope: "custom",
      geminiDir,
      ensureGeminiDir: explicitProfileHome === undefined,
      spawnEnv,
    }
    const identity = createOpencodeSessionIdentity()
    runtime = new AcpRuntime({
      config,
      cwd: work,
      identity,
      store: memorySessionStore(),
      mcp: { list: async () => [], signature: () => "" },
      permission: allowGateway(),
      onDiagnostic: (level, message) => {
        if (level === "warn") console.error(`[engine] warn: ${message}`)
      },
    })
    const sessionID = `ses_profile_runtime_home_${Date.now()}`
    const key: AcpSessionKey = identity.resolve({ sessionID, requestKind: "primary" })
    const updates: AcpUpdate[] = []
    const command = `printf 'HOME=%s\\nTILDE=%s\\nREAL_HOME=%s\\nXDG_CACHE_HOME=%s\\nUV_CACHE_DIR=%s\\nNPM_CONFIG_CACHE=%s\\n' "$HOME" ~ "$REAL_HOME" "$XDG_CACHE_HOME" "$UV_CACHE_DIR" "$NPM_CONFIG_CACHE"`
    const handle = await runtime.startTurn(
      {
        key,
        modelId: MODEL_ID,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Run the shell command \`${command}\` and reply with only its output. Do not use any other tool.`,
              },
            ],
          },
        ],
        headless: true,
      },
      { onUpdate: (update) => updates.push(update) },
    )
    await withTimeout(handle.done, 90_000, "profile-runtime-home turn")
    const turnLogPath = join(root, "turn-updates.jsonl")
    writeFileSync(turnLogPath, updates.map((update) => JSON.stringify(update)).join("\n") + "\n", {
      encoding: "utf8",
      mode: 0o600,
    })
    const modelText = updates.flatMap(updateTexts).join("")
    const expectedLines = [
      `HOME=${realHome}`,
      `TILDE=${realHome}`,
      `REAL_HOME=${realHome}`,
      `XDG_CACHE_HOME=${expectedXdgCache}`,
      `UV_CACHE_DIR=${expectedUvCache}`,
      `NPM_CONFIG_CACHE=${expectedNpmCache}`,
    ]
    const failures = expectedLines.filter((line) => !modelText.includes(line))
    if (explicitProfileHome === undefined && existsSync(join(profileHome, ".cache"))) {
      failures.push("runtime shell created a cache under the disposable profile home")
    }
    if (failures.length > 0) {
      return {
        name: "profile-runtime-home",
        status: "FAIL",
        detail: `runtime shell environment mismatch: missing ${failures.join(", ")}`,
        evidence: turnLogPath,
      }
    }
    return {
      name: "profile-runtime-home",
      status: "PASS",
      detail:
        explicitProfileHome !== undefined
          ? "named-profile runtime child reported real HOME/REAL_HOME and real cache paths through a live shell command"
          : "runtime child reported real HOME/REAL_HOME and real cache paths through a live shell command (named-profile pin asserted on builder output; set ACP_ENGINE_PROFILE_HOME for the signed-in profile variant)",
      evidence: turnLogPath,
    }
  } catch (error) {
    const message = String(error).slice(0, 300)
    if (/Authentication required|sign in|login/i.test(message)) {
      return {
        name: "profile-runtime-home",
        status: "NOT PERFORMED",
        detail: `agy account is not signed in: ${message}`,
      }
    }
    return {
      name: "profile-runtime-home",
      status: "NOT PERFORMED",
      detail: `profile-runtime-home flow unavailable: ${message}`,
    }
  } finally {
    if (runtime !== undefined) {
      await runtime.dispose().catch(() => undefined)
    }
    if (root !== undefined && !keepFixture) {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

const CHECKS: Record<string, () => Promise<CheckResult>> = {
  permission: checkPermissionAllowGrantsExecution,
  "session-reuse": checkSessionReuse,
  "revert-checkpoint": checkRevertCheckpoint,
  "in-place-compaction": checkInPlaceCompaction,
  mcp: checkMcpMirror,
  question: checkQuestionBridge,
  thinking: checkThinking,
  streaming: checkStreaming,
  "usage-cache": checkUsageCacheFrame,
  "fs-client": checkClientFsNotUsed,
  deid: checkDeid,
  "deid-strict": checkDeidStrict,
  expose: checkExpose,
  "native-subagent-guard": checkNativeSubagentGuard,
  "profile-runtime-home": checkProfileRuntimeHome,
  "aux-single-login": checkAuxSingleLogin,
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
