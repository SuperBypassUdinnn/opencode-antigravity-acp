// Purpose: Count descendant processes of a root PID by reading /proc, returning 0 on non-Linux platforms and never throwing.
// Data & Logic Flow: countDescendants reads /proc entries, builds a parent map from /proc/<pid>/stat, and counts pids reaching rootPid.
// Key Components: countDescendants, readPpid, isDescendant functions.

import { readdirSync, readFileSync } from "node:fs"

/**
 * Count the processes whose ancestor chain leads to `rootPid` by reading
 * `/proc`. Returns 0 immediately on any non-Linux platform, and never throws:
 * a malformed or vanished `/proc` entry is treated as having no parent.
 *
 * The isolated scope expects zero descendants of the agy child after the first
 * successful `session/new`; any non-zero result is reported as a warning.
 */
export function countDescendants(rootPid: number): number {
  if (process.platform !== "linux") {
    return 0
  }
  let entries: string[]
  try {
    entries = readdirSync("/proc")
  } catch {
    return 0
  }
  const pids = entries
    .filter((name) => /^\d+$/.test(name))
    .map((name) => Number(name))
  const parentMap = new Map<number, number | null>()
  for (const pid of pids) {
    parentMap.set(pid, readPpid(pid))
  }
  let count = 0
  for (const pid of pids) {
    if (pid === rootPid) continue
    if (isDescendant(pid, rootPid, parentMap)) {
      count += 1
    }
  }
  return count
}

function readPpid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const closeParen = stat.lastIndexOf(")")
    if (closeParen === -1) return null
    // Format after the closing paren of comm: " state ppid ..."; fields[0] is
    // the state, fields[1] is the parent pid.
    const fields = stat.slice(closeParen + 1).trimStart().split(/\s+/)
    const ppid = Number(fields[1])
    if (!Number.isFinite(ppid)) return null
    return ppid
  } catch {
    return null
  }
}

function isDescendant(
  pid: number,
  rootPid: number,
  parentMap: Map<number, number | null>,
): boolean {
  const seen = new Set<number>()
  let current: number | null | undefined = pid
  while (current !== null && current !== undefined && current !== rootPid) {
    if (seen.has(current)) {
      return false
    }
    seen.add(current)
    current = parentMap.get(current)
  }
  return current === rootPid
}
