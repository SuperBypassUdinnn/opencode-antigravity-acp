// Purpose: Probe the agy CLI for ACP model availability and cache results keyed by binary path and mtime.
// Data & Logic Flow: Binary lookup, version parse, minimum comparison, and mtime-keyed caching of the agy presence result.
// Key Components: AgentPresence interface, resetAgentPresenceCache, parseVersion, resolveCommand, defaultSpawnVersion, probeAgentPresence, cache.

import { access, stat } from "node:fs/promises"
import { spawn } from "node:child_process"
import { delimiter, isAbsolute, join } from "node:path"
import { versionGte } from "./connection"

/**
 * Result of probing whether the agy CLI can serve ACP models.
 *
 * `available` is true only when the binary resolves on PATH and reports a
 * version at or above the configured minimum. `reason` explains why it is not
 * available: `not-found` (binary does not resolve), `outdated` (version below
 * minimum), or `unreadable` (version output could not be parsed).
 */
export interface AgentPresence {
  available: boolean
  version: string
  minimum: string
  reason?: "not-found" | "outdated" | "unreadable"
}

/** In-process cache, keyed by resolved binary path plus its mtime so an install
 *  or an upgrade invalidates it. Not-found results are never cached: presence
 *  must be re-checked on every setup so a newly installed `agy` appears on the
 *  next reload. */
const cache = new Map<string, AgentPresence>()

export function resetAgentPresenceCache(): void {
  cache.clear()
}

function parseVersion(output: string): string | undefined {
  const match = output.match(/\d+\.\d+\.\d+/)
  return match ? match[0] : undefined
}

async function resolveCommand(command: string): Promise<string | undefined> {
  if (isAbsolute(command)) {
    try {
      await access(command)
      return command
    } catch {
      return undefined
    }
  }
  // PATH entries are separated by the platform delimiter (":" on POSIX), not by
  // the path separator ("/" on POSIX).
  const pathDirs = (process.env.PATH ?? "").split(delimiter)
  for (const dir of pathDirs) {
    if (!dir) continue
    const candidate = join(dir, command)
    try {
      await access(candidate)
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

function defaultSpawnVersion(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = ""
    const child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", (chunk: unknown) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
    })
    child.on("error", reject)
    child.on("close", (_code: number | null) => {
      resolve(stdout)
    })
  })
}

export async function probeAgentPresence(opts: {
  command: string
  minVersion: string
  spawnVersion?: (command: string) => Promise<string>
}): Promise<AgentPresence> {
  const { command, minVersion, spawnVersion } = opts
  const resolved = await resolveCommand(command)
  if (!resolved) {
    return { available: false, version: "", minimum: minVersion, reason: "not-found" }
  }
  let mtimeMs = 0
  try {
    mtimeMs = (await stat(resolved)).mtimeMs
  } catch {
    // Unreadable binary metadata: probe without mtime invalidation.
  }
  const key = `${resolved}:${mtimeMs}`
  const cached = cache.get(key)
  if (cached) return cached
  let version = ""
  try {
    version = parseVersion(await (spawnVersion ?? defaultSpawnVersion)(resolved)) ?? ""
  } catch {
    version = ""
  }
  const available = version.length > 0 && versionGte(version, minVersion)
  const presence: AgentPresence = { available, version, minimum: minVersion }
  if (!available) {
    presence.reason = version.length === 0 ? "unreadable" : "outdated"
  }
  cache.set(key, presence)
  return presence
}
