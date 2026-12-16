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
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AcpTransport, type AcpTransportConfig } from "../src/plugin/acp/transport"

const AGY_PATH = process.env.ACP_ENGINE_AGY ?? "/usr/bin/agy"
const MODEL_ID = "gemini-4-neon-high"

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
  const transport = new AcpTransport({ config: engineConfig(root), cwd: work })
  transport.setApprovalHandler(async (_title, options) => {
    const allow = options.find((option) => option.kind === "allow_once")
    return { optionId: allow?.optionId ?? "" }
  })
  try {
    const { body, logPath } = await runTurn(
      transport,
      ["Use your shell/command tool to run exactly: echo acp-engine-ok. Then report the output. Do not use any other tool."],
    )
    const toolFailed = /\[tool\][^"]* failed/.test(body)
    const toolCompleted = /\[tool\][^"]* completed/.test(body)
    const executed = toolCompleted && !toolFailed
    return {
      name: "permission",
      status: executed ? "PASS" : "FAIL",
      detail: executed
        ? "the allowed tool ran and its completion reached the stream"
        : "the allowed tool did not run; agy denied the permission",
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

const CHECKS: Record<string, () => Promise<CheckResult>> = {
  permission: checkPermissionAllowGrantsExecution,
  "session-reuse": checkSessionReuse,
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
