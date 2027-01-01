// Purpose: Executable deid shim entry for the agy hooks adapter: stdin JSON in, decision JSON out.
// Data & Logic Flow: argv[2] is pre|post; all configuration (DEID_VAULT_PATH, DEID_SHIM_STATE,
//   DEID_SHIM_HEARTBEAT, DEID_MEDIA_DENY, DEID_DENY_TOOLS) comes from env vars so the shim survives
//   being spawned at any cwd; in pre mode an engine-build failure records an error heartbeat and
//   continues with engine = null so static deny rules still apply; post mode and payload failures
//   record a heartbeat error and print the empty fail-open decision {}; always exits 0.
// Key Components: main

import { readFileSync } from "node:fs"
import {
  buildShimEngine,
  handlePostToolUse,
  handlePreToolCall,
  isPlainObject,
  readShimDenyPolicy,
  recordHeartbeat,
} from "./shim-core"
import type { DeidEngine } from "./transform"
import { vaultPath } from "./vault"

function safeRecordHeartbeat(
  heartbeatFile: string | undefined,
  event: "pre" | "post" | "deny" | "error",
): void {
  if (!heartbeatFile) return
  try {
    recordHeartbeat(heartbeatFile, event)
  } catch {
    // Heartbeat failure must not change the decision.
  }
}

// Fail-open residual documented in the brief: any failure becomes an empty decision,
// agy keeps the original call/result, and the shim still exits 0.
function failOpen(heartbeatFile: string | undefined): { stdout: string; exitCode: number } {
  safeRecordHeartbeat(heartbeatFile, "error")
  return { stdout: "{}", exitCode: 0 }
}

export function main(argv: string[], stdin: string): { stdout: string; exitCode: number } {
  const mode = argv[2]
  const heartbeatFile = process.env.DEID_SHIM_HEARTBEAT
  if (mode !== "pre" && mode !== "post") return failOpen(heartbeatFile)

  let payload: { toolCall?: { name?: unknown; args?: unknown }; result?: unknown } | null
  try {
    payload = JSON.parse(stdin)
  } catch {
    return failOpen(heartbeatFile)
  }
  if (payload === null || typeof payload !== "object") return failOpen(heartbeatFile)

  const vaultFile = process.env.DEID_VAULT_PATH ?? vaultPath()
  const stateFile = process.env.DEID_SHIM_STATE
  const policy = readShimDenyPolicy(process.env)
  let engine: DeidEngine | null = null
  try {
    engine = buildShimEngine(vaultFile, stateFile)
  } catch {
    safeRecordHeartbeat(heartbeatFile, "error")
    if (mode === "post") {
      return { stdout: "{}", exitCode: 0 }
    }
  }

  try {
    if (mode === "pre") {
      const call = payload.toolCall
      if (!call || typeof call.name !== "string" || !isPlainObject(call.args)) {
        return failOpen(heartbeatFile)
      }
      const decision = handlePreToolCall(policy, engine, { name: call.name, args: call.args })
      const isDeny = decision.decision === "deny"
      if (engine !== null || isDeny) {
        safeRecordHeartbeat(heartbeatFile, "pre")
      }
      if (isDeny) {
        safeRecordHeartbeat(heartbeatFile, "deny")
      }
      return { stdout: JSON.stringify(decision), exitCode: 0 }
    }
    if (engine === null) {
      return { stdout: "{}", exitCode: 0 }
    }
    const result = payload.result
    if (typeof result !== "string") return failOpen(heartbeatFile)
    const decision = handlePostToolUse(engine, result)
    safeRecordHeartbeat(heartbeatFile, "post")
    return { stdout: JSON.stringify(decision), exitCode: 0 }
  } catch {
    return failOpen(heartbeatFile)
  }
}

if (import.meta.main) {
  const stdin = readFileSync(0, "utf8")
  const result = main(process.argv, stdin)
  process.stdout.write(result.stdout)
  process.exitCode = result.exitCode
}
