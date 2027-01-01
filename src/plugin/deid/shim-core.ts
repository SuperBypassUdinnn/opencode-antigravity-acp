// Purpose: deid shim core: PreToolUse static deny/restore/deny, PostToolUse masking, counter-only heartbeat.
// Data & Logic Flow: engine per invocation from DEID_VAULT_PATH + DEID_SHIM_STATE; optional deny policy from DEID_MEDIA_DENY/DEID_DENY_TOOLS; deny static matches even without an engine, restore args, deny exfil leaks, mask results, count events.
// Key Components: buildShimEngine, readShimDenyPolicy, PATH_ARG_KEYS, staticDenyDecision, exfilDenyDecision, handlePreToolCall, handlePreToolUse, handlePostToolUse, recordHeartbeat, readHeartbeat

import { closeSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import { BUILTIN_EXFIL_TOOL_NAMES, normalizeStringList } from "./strict-settings"
import { looseShapeRegex, wellFormedShapeRegex } from "./shape-patterns"
import { buildEngine, type DeidEngine } from "./transform"
import { buildMaps, compileSecretIgnores, DeidVaultError, loadVaultFrom } from "./vault"
import { compileSecretPrefixes } from "./secrets"
import { appendSecretShape, loadSecretShapes, type SecretShapeEntry } from "./secret-state"

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export type PreToolUseDecision =
  | { overwrite: Record<string, unknown> }
  | { decision: "deny"; reason: string }

export interface ShimHeartbeat {
  version: 1
  lastEventAt: string
  counts: { pre: number; post: number; deny: number; error: number }
}

export function buildShimEngine(vaultFile: string, stateFile?: string): DeidEngine {
  const vault = loadVaultFrom(vaultFile)
  if (!vault) {
    throw new DeidVaultError(`unable to read vault at ${vaultFile}: ENOENT`)
  }
  let maps: ReturnType<typeof buildMaps>
  try {
    maps = buildMaps(vault)
  } catch (err) {
    throw new DeidVaultError(`invalid vault at ${vaultFile}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const entries: SecretShapeEntry[] = stateFile ? loadSecretShapes(stateFile).entries : []
  const secretIgnores = compileSecretIgnores(vault.secret_ignores)
  const secretPrefixes = compileSecretPrefixes(vault.secret_prefixes)
  return buildEngine(
    maps,
    vault.extra_patterns ?? [],
    secretIgnores,
    secretPrefixes,
    {
      initial: entries,
      onNewShape: (entry: SecretShapeEntry): void => {
        if (stateFile) {
          try {
            appendSecretShape(stateFile, entry)
          } catch {
            // Persistence failure must not break masking.
          }
        }
      },
    },
  )
}

// Deep-restores every string in a value, returning a full copy.
// deepRestoreObject is typed on the object shape so handlePreToolUse can return
// overwrite without a cast; deepRestore handles strings, arrays, and primitives.
function deepRestoreObject(engine: DeidEngine, value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    out[key] = deepRestore(engine, value[key])
  }
  return out
}

function deepRestore(engine: DeidEngine, value: unknown): unknown {
  if (typeof value === "string") return engine.restore(value)
  if (Array.isArray(value)) return value.map((item) => deepRestore(engine, item))
  if (isPlainObject(value)) return deepRestoreObject(engine, value)
  return value
}

// First restored string still holding a shape no entry can restore, else null.
function findUnrestorableShape(value: unknown, engine: DeidEngine): string | null {
  if (typeof value === "string") return scanString(value, engine)
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUnrestorableShape(item, engine)
      if (found !== null) return found
    }
    return null
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      const found = findUnrestorableShape(value[key], engine)
      if (found !== null) return found
    }
    return null
  }
  return null
}

function scanString(s: string, engine: DeidEngine): string | null {
  // Well-formed unknown token first (covers the engine.hasUnknownTokens contract).
  if (engine.hasUnknownTokens(s)) {
    const re = wellFormedShapeRegex()
    let match: RegExpExecArray | null
    while ((match = re.exec(s)) !== null) {
      const shape = match[0]
      if (shape !== undefined && engine.restoreShape(shape) === shape) return shape
    }
  }
  // Loose / malformed placeholder shape no entry can restore.
  const loose = looseShapeRegex()
  let match: RegExpExecArray | null
  while ((match = loose.exec(s)) !== null) {
    const shape = match[0]
    if (shape !== undefined && engine.restoreShape(shape) === shape) return shape
  }
  return null
}

export interface ShimDenyPolicy {
  mediaExtensions: readonly string[]
  forceDenyTools: readonly string[]
}

export const PATH_ARG_KEYS: readonly string[] = [
  "path",
  "Path",
  "file_path",
  "filePath",
  "filepath",
  "filename",
  "file",
  "target",
  "uri",
  "url",
]

const PATH_ARG_KEY_SET: ReadonlySet<string> = new Set(PATH_ARG_KEYS)
const EXFIL_TOOL_NAME_SET: ReadonlySet<string> = new Set(
  BUILTIN_EXFIL_TOOL_NAMES.map((name) => name.toLowerCase()),
)

function parseCsvList(raw: string | undefined): string[] {
  if (raw === undefined || raw.length === 0) return []
  return normalizeStringList(raw.split(","))
}

export function readShimDenyPolicy(env: NodeJS.ProcessEnv): ShimDenyPolicy | undefined {
  // Presence of either key distinguishes an armed strict-mode policy (even with
  // both lists empty, so built-in exfil deny still runs) from partial mode,
  // where provisioning omits both keys and the deny layer stays off.
  if (env["DEID_MEDIA_DENY"] === undefined && env["DEID_DENY_TOOLS"] === undefined) {
    return undefined
  }
  return {
    mediaExtensions: parseCsvList(env.DEID_MEDIA_DENY),
    forceDenyTools: parseCsvList(env.DEID_DENY_TOOLS),
  }
}

function matchMediaExtension(candidate: string, extensions: readonly string[]): string | null {
  const lower = candidate.toLowerCase()
  for (const ext of extensions) {
    if (ext.length === 0) continue
    const normalized = ext.toLowerCase()
    if (lower.endsWith("." + normalized)) {
      return normalized
    }
  }
  return null
}

function findMediaExtensionInArgs(
  args: Record<string, unknown>,
  extensions: readonly string[],
): string | null {
  for (const key of Object.keys(args)) {
    const value = args[key]
    if (PATH_ARG_KEY_SET.has(key)) {
      if (typeof value === "string") {
        const hit = matchMediaExtension(value, extensions)
        if (hit !== null) return hit
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string") {
            const hit = matchMediaExtension(item, extensions)
            if (hit !== null) return hit
          }
        }
      }
    }
    if (isPlainObject(value)) {
      const hit = findMediaExtensionInArgs(value, extensions)
      if (hit !== null) return hit
    }
  }
  return null
}

export function staticDenyDecision(
  policy: ShimDenyPolicy,
  call: { name: string; args: Record<string, unknown> },
): { decision: "deny"; reason: string } | null {
  const lowerName = call.name.toLowerCase()
  for (const denied of policy.forceDenyTools) {
    if (denied.toLowerCase() === lowerName) {
      return {
        decision: "deny",
        reason: `deid strict: deny tool ${call.name} (force-deny policy)`,
      }
    }
  }
  if (policy.mediaExtensions.length > 0) {
    const ext = findMediaExtensionInArgs(call.args, policy.mediaExtensions)
    if (ext !== null) {
      return {
        decision: "deny",
        reason: `deid strict: deny tool ${call.name}: media path (.${ext}); use a text-based alternative`,
      }
    }
  }
  return null
}

function hasVaultValue(value: unknown, engine: DeidEngine): boolean {
  if (typeof value === "string") return engine.findValueSpans(value).length > 0
  if (Array.isArray(value)) return value.some((item) => hasVaultValue(item, engine))
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (hasVaultValue(value[key], engine)) return true
    }
  }
  return false
}

export function exfilDenyDecision(
  engine: DeidEngine,
  call: { name: string; args: Record<string, unknown> },
): { decision: "deny"; reason: string } | null {
  if (!EXFIL_TOOL_NAME_SET.has(call.name.toLowerCase())) {
    return null
  }
  const restored = deepRestoreObject(engine, call.args)
  const unrestorable = findUnrestorableShape(restored, engine)
  if (unrestorable !== null) {
    return {
      decision: "deny",
      reason: `deid strict: deny tool ${call.name}: unmatched shape ${unrestorable}`,
    }
  }
  if (hasVaultValue(restored, engine)) {
    return {
      decision: "deny",
      reason: `deid strict: deny tool ${call.name}: vault value in exfil tool arguments`,
    }
  }
  return null
}

export function handlePreToolCall(
  policy: ShimDenyPolicy | undefined,
  engine: DeidEngine | null,
  call: { name: string; args: Record<string, unknown> },
): Record<string, unknown> {
  if (policy !== undefined) {
    const denied = staticDenyDecision(policy, call)
    if (denied !== null) {
      return denied
    }
  }
  if (engine === null) {
    return {}
  }
  if (policy !== undefined) {
    const exfilDenied = exfilDenyDecision(engine, call)
    if (exfilDenied !== null) {
      return exfilDenied
    }
  }
  return handlePreToolUse(engine, call)
}

export function handlePreToolUse(
  engine: DeidEngine,
  call: { name: string; args: Record<string, unknown> },
): PreToolUseDecision {
  const restored = deepRestoreObject(engine, call.args)
  const unrestorable = findUnrestorableShape(restored, engine)
  if (unrestorable !== null) {
    return { decision: "deny", reason: `deid: deny tool ${call.name}: unmatched shape ${unrestorable}` }
  }
  return { overwrite: restored }
}

export function handlePostToolUse(engine: DeidEngine, result: string): { overwriteResult: string } {
  return { overwriteResult: engine.pseudonymize(result) }
}

function isShimHeartbeat(value: unknown): value is ShimHeartbeat {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  if (!isPlainObject(value)) return false
  if (value.version !== 1) return false
  if (typeof value.lastEventAt !== "string") return false
  const counts = value.counts
  if (typeof counts !== "object" || counts === null || Array.isArray(counts)) return false
  if (!isPlainObject(counts)) return false
  return ["pre", "post", "deny", "error"].every((key) => typeof counts[key] === "number")
}

function writeHeartbeat(file: string, record: ShimHeartbeat): void {
  const tmp = file + ".tmp"
  const fd = openSync(tmp, "w", 0o600)
  try {
    writeSync(fd, JSON.stringify(record))
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
}

export function readHeartbeat(file: string): ShimHeartbeat | null {
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isShimHeartbeat(parsed)) return null
  return parsed
}

export function recordHeartbeat(
  file: string,
  event: "pre" | "post" | "deny" | "error",
): void {
  const prev = readHeartbeat(file)
  const counts = { pre: 0, post: 0, deny: 0, error: 0 }
  if (prev !== null) {
    counts.pre = prev.counts.pre
    counts.post = prev.counts.post
    counts.deny = prev.counts.deny
    counts.error = prev.counts.error
  }
  counts[event] += 1
  writeHeartbeat(file, { version: 1, lastEventAt: new Date().toISOString(), counts })
}
