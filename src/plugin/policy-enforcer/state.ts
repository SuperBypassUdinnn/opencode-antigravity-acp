// Purpose: Policy-enforcer filesystem contract: per-gemini-root bundle/data paths, atomic state writes (mode 0600, temp + fsync + rename), and a synchronous size-capped policy log.
// Data & Logic Flow: policyEnforcerPaths derives config/plugins/policy-enforcer and antigravity-cli/plugin_data/policy-enforcer paths; writePolicyEnforcerStateAtomic writes state.json through a unique temp file with fsync and rename; appendPolicyEnforcerLog writes one JSON line synchronously and trims oversized logs.
// Key Components: policyEnforcerPaths, policyEnforcerLogPathForState, createPolicyEnforcerState, writePolicyEnforcerStateAtomic, appendPolicyEnforcerLog, POLICY_LOG_MAX_BYTES.

import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import {
  POLICY_ENFORCER_PLUGIN_NAME,
  POLICY_ENFORCER_STATE_VERSION,
  type PolicyConversationState,
  type PolicyEnforcerState,
} from "./contract"

const PLUGIN_DIR_NAME = POLICY_ENFORCER_PLUGIN_NAME
const PLUGIN_DATA_SUBDIR = join("antigravity-cli", "plugin_data", PLUGIN_DIR_NAME)

export const POLICY_LOG_MAX_BYTES = 256 * 1024
const POLICY_LOG_TRIM_LINES = 200

export interface PolicyEnforcerPaths {
  readonly pluginDir: string
  readonly dataDir: string
  readonly statePath: string
  readonly logPath: string
}

/** Bundle and data paths under one gemini root; no writes. */
export function policyEnforcerPaths(geminiRoot: string): PolicyEnforcerPaths {
  const dataDir = join(geminiRoot, PLUGIN_DATA_SUBDIR)
  return {
    pluginDir: join(geminiRoot, "config", "plugins", PLUGIN_DIR_NAME),
    dataDir,
    statePath: join(dataDir, "state.json"),
    logPath: join(dataDir, "policy.log"),
  }
}

/** The hook derives policy.log next to the baked state.json path. */
export function policyEnforcerLogPathForState(statePath: string): string {
  return join(dirname(statePath), "policy.log")
}

/** Build a complete state object with the current timestamp. */
export function createPolicyEnforcerState(input: {
  subagentBridged: boolean
  guardEnabled: boolean
  shellBridged?: boolean
  shellGuardEnabled?: boolean
  externalRulesPath?: string
  conversations?: Readonly<Record<string, PolicyConversationState>>
}): PolicyEnforcerState {
  return {
    v: POLICY_ENFORCER_STATE_VERSION,
    updatedAt: new Date().toISOString(),
    subagentBridged: input.subagentBridged,
    guardEnabled: input.guardEnabled,
    shellBridged: input.shellBridged,
    shellGuardEnabled: input.shellGuardEnabled,
    ...(input.externalRulesPath !== undefined ? { externalRulesPath: input.externalRulesPath } : {}),
    conversations: input.conversations ?? {},
  }
}

/**
 * Atomically replace the per-gemini-root policy state: write a unique temp
 * file under the same directory with mode 0600, fsync it, then rename over
 * state.json. A failed write cleans up the temp file and rethrows.
 */
export function writePolicyEnforcerStateAtomic(
  statePath: string,
  state: PolicyEnforcerState,
): void {
  const dataDir = dirname(statePath)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dataDir, 0o700)
  } catch {
    // Directory mode tightening is best-effort; the state file mode is enforced below.
  }
  const tempPath = join(
    dataDir,
    `.state.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  )
  const payload = `${JSON.stringify(state, null, 2)}\n`
  let fd: number | undefined
  try {
    fd = openSync(tempPath, "w", 0o600)
    writeSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, statePath)
    try {
      chmodSync(statePath, 0o600)
    } catch {
      // Rename preserves the 0600 temp file mode on POSIX; chmod is belt-and-suspenders.
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Best-effort close on the failure path.
      }
    }
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath)
      } catch {
        // Best-effort temp cleanup; the original write error is rethrown.
      }
    }
    throw error
  }
}

export interface PolicyLogEntry {
  readonly event: string
  readonly error?: string
  readonly conversationId?: string
  readonly toolName?: string
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/**
 * Append one JSON line to policy.log synchronously. The hook process exits
 * immediately after printing its decision, so an async append would be cut
 * off. Oversized logs are trimmed to the last POLICY_LOG_TRIM_LINES lines
 * before appending. Logging never throws.
 */
export function appendPolicyEnforcerLog(logPath: string, entry: PolicyLogEntry): void {
  try {
    let existing = ""
    try {
      existing = readFileSync(logPath, "utf8")
    } catch {
      // Absent log: start fresh.
    }
    let trimmed = false
    if (Buffer.byteLength(existing, "utf8") > POLICY_LOG_MAX_BYTES) {
      const allLines = existing.split("\n").filter((line) => line.length > 0)
      const kept: string[] = []
      let keptBytes = 0
      const budget = Math.max(0, POLICY_LOG_MAX_BYTES - 1024)
      for (let i = allLines.length - 1; i >= 0 && kept.length < POLICY_LOG_TRIM_LINES; i--) {
        const line = allLines[i]!
        const lineBytes = Buffer.byteLength(line, "utf8") + 1
        if (keptBytes + lineBytes > budget && kept.length > 0) break
        if (lineBytes > budget) continue
        kept.push(line)
        keptBytes += lineBytes
      }
      kept.reverse()
      existing = kept.length > 0 ? `${kept.join("\n")}\n` : ""
      trimmed = true
    }
    const line: Record<string, string> = {
      at: new Date().toISOString(),
      event: clip(entry.event, 120),
    }
    if (entry.error !== undefined) line.error = clip(entry.error, 500)
    if (entry.conversationId !== undefined) line.conversationId = clip(entry.conversationId, 200)
    if (entry.toolName !== undefined) line.toolName = clip(entry.toolName, 200)
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
    const nextLine = `${JSON.stringify(line)}\n`
    if (trimmed) {
      writeFileSync(logPath, `${existing}${nextLine}`, {
        encoding: "utf8",
        mode: 0o600,
      })
    } else {
      appendFileSync(logPath, nextLine, {
        encoding: "utf8",
        mode: 0o600,
      })
    }
  } catch {
    // Logging must never change the hook decision.
  }
}
