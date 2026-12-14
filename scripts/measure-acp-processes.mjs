import { readdirSync } from "node:fs"
import { readFileSync } from "node:fs"
import { basename } from "node:path"

// Measure the ACP process footprint on this host.
//
// Walks /proc, classifies processes by command line, builds the process tree
// from /proc/<pid>/stat (PPID), reads /proc/<pid>/smaps_rollup for PSS, and
// reports the number of agy acp processes, their descendants, and the PSS of
// the opencode serve process tree. Node built-ins only. Always exits 0: it is
// a measurement, not a gate.

const PROC = "/proc"
const KIB_PER_MIB = 1024

function listPids() {
  try {
    return readdirSync(PROC)
      .filter((name) => /^\d+$/.test(name))
      .map((name) => Number.parseInt(name, 10))
  } catch {
    return []
  }
}

function readStatPpid(pid) {
  try {
    const text = readFileSync(`${PROC}/${pid}/stat`, "utf8")
    const close = text.lastIndexOf(")")
    if (close === -1) return null
    // /proc/<pid>/stat: pid (comm) state ppid ... ; comm may contain spaces
    const fields = text.slice(close + 2).trim().split(/\s+/)
    return Number.parseInt(fields[1], 10)
  } catch {
    return null
  }
}

function readCmdline(pid) {
  try {
    const buffer = readFileSync(`${PROC}/${pid}/cmdline`)
    return buffer.toString("utf8").split("\0").filter((arg) => arg.length > 0)
  } catch {
    return null
  }
}

function readPssKb(pid) {
  try {
    const line = readFileSync(`${PROC}/${pid}/smaps_rollup`, "utf8")
      .split("\n")
      .find((line) => line.startsWith("Pss:"))
    if (!line) return null
    const match = line.match(/\d+/)
    return match ? Number.parseInt(match[0], 10) : null
  } catch {
    return null
  }
}

function isAgyAcp(args) {
  if (!args) return false
  return args.some((arg) => basename(arg) === "agy") && args.includes("acp")
}

function isOpencodeServeRoot(args) {
  if (!args || args.length === 0) return false
  return args.some((arg) => basename(arg) === "opencode" || arg.includes("opencode"))
    && args.includes("serve")
}

function buildProcessTree(pids) {
  const children = new Map()
  const parents = new Map()
  for (const pid of pids) {
    children.set(pid, [])
    const ppid = readStatPpid(pid)
    if (ppid !== null) parents.set(pid, ppid)
  }
  for (const [pid, ppid] of parents) {
    if (children.has(ppid)) children.get(ppid).push(pid)
  }
  return children
}

function collectDescendants(rootId, children) {
  const seen = new Set()
  const stack = [...(children.get(rootId) || [])]
  while (stack.length > 0) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    for (const child of children.get(pid) || []) stack.push(child)
  }
  return seen
}

function run() {
  const json = process.argv.includes("--json")
  const pids = listPids()
  const children = buildProcessTree(pids)

  const agyAcpRoots = []
  let serveRoot = null
  for (const pid of pids) {
    const args = readCmdline(pid)
    if (isAgyAcp(args)) {
      agyAcpRoots.push(pid)
    } else if (serveRoot === null && isOpencodeServeRoot(args)) {
      serveRoot = pid
    }
  }

  const agyAcpDescendants = new Set()
  for (const root of agyAcpRoots) {
    for (const pid of collectDescendants(root, children)) agyAcpDescendants.add(pid)
  }

  let serveTreePssKb = null
  let serveTreeProcessCount = 0
  if (serveRoot !== null) {
    const serveTree = collectDescendants(serveRoot, children)
    serveTree.add(serveRoot)
    serveTreeProcessCount = serveTree.size
    for (const pid of serveTree) {
      const pss = readPssKb(pid)
      if (pss !== null) {
        serveTreePssKb = serveTreePssKb === null ? pss : serveTreePssKb + pss
      }
    }
  }

  const output = {
    agyAcpProcesses: agyAcpRoots.length,
    agyAcpDescendants: agyAcpDescendants.size,
    opencodeServeRunning: serveRoot !== null,
    opencodeServeTreePssKb: serveTreePssKb,
    opencodeServeTreePssMb: serveTreePssKb === null ? null : Math.round(serveTreePssKb / KIB_PER_MIB * 10) / 10,
    opencodeServeTreeProcessCount: serveTreeProcessCount,
  }

  if (json) {
    console.log(JSON.stringify(output))
    return
  }

  console.log(`agy acp processes: ${output.agyAcpProcesses}`)
  console.log(`descendants of agy acp processes: ${output.agyAcpDescendants}`)
  if (!output.opencodeServeRunning) {
    console.log("opencode serve tree: not running (no opencode serve process found)")
  } else {
    console.log(`opencode serve tree PSS: ${output.opencodeServeTreePssMb} MB (${output.opencodeServeTreeProcessCount} processes)`)
  }
}

try {
  run()
} catch {
  // Intentionally swallowed: a measurement tool must never fail.
}
