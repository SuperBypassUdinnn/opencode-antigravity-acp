// Purpose: Executable deid shim entry for the agy hooks adapter: stdin JSON in, decision JSON out.
// Data & Logic Flow: argv[2] is pre|post; all configuration (DEID_VAULT_PATH, DEID_SHIM_STATE,
//   DEID_SHIM_HEARTBEAT) comes from env vars so the shim survives being spawned at any cwd;
//   every failure records a heartbeat error and prints the empty fail-open decision {}; always exits 0.
// Key Components: main

import { readFileSync } from "node:fs"
import { buildShimEngine, handlePostToolUse, handlePreToolUse, isPlainObject, recordHeartbeat } from "./shim-core"
import { vaultPath } from "./vault"

// Fail-open residual documented in the brief: any failure becomes an empty decision,
// agy keeps the original call/result, and the shim still exits 0.
function failOpen(heartbeatFile: string | undefined): { stdout: string; exitCode: number } {
  if (heartbeatFile) {
    try {
      recordHeartbeat(heartbeatFile, "error")
    } catch {
      // Heartbeat failure must not change the fail-open outcome.
    }
  }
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
  let engine
  try {
    engine = buildShimEngine(vaultFile, stateFile)
  } catch {
    return failOpen(heartbeatFile)
  }

  try {
    if (mode === "pre") {
      const call = payload.toolCall
      if (!call || typeof call.name !== "string" || !isPlainObject(call.args)) {
        return failOpen(heartbeatFile)
      }
      const decision = handlePreToolUse(engine, { name: call.name, args: call.args })
      if (heartbeatFile) {
        try {
          recordHeartbeat(heartbeatFile, "pre")
        } catch {
          // Heartbeat failure must not change the decision.
        }
      }
      return { stdout: JSON.stringify(decision), exitCode: 0 }
    }
    const result = payload.result
    if (typeof result !== "string") return failOpen(heartbeatFile)
    const decision = handlePostToolUse(engine, result)
    if (heartbeatFile) {
      try {
        recordHeartbeat(heartbeatFile, "post")
      } catch {
        // Heartbeat failure must not change the decision.
      }
    }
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
