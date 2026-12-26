// Purpose: deid shim core: PreToolUse restore/deny, PostToolUse masking, counter-only heartbeat.
// Data & Logic Flow: engine per invocation from DEID_VAULT_PATH + DEID_SHIM_STATE; restore args, mask results, count events.
// Key Components: buildShimEngine, handlePreToolUse, handlePostToolUse, recordHeartbeat, readHeartbeat

import { closeSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import { buildEngine, type DeidEngine } from "./transform"
import { buildMaps, compileSecretIgnores, type Vault, vaultPath, DeidVaultError, isVault } from "./vault"
import { compileSecretPrefixes } from "./secrets"
import { appendSecretShape, loadSecretShapes, type SecretShapeEntry } from "./secret-state"

// Well-formed token/placeholder shape (strict, mirrors transform.ts tokenShape).
const tokenShapeRe = /<<[A-Z][A-Z0-9_]*_\d+>>|\u00a7[0-9a-f]+\u00a7/g
// Loose / malformed placeholder shape no entry can restore (mirrors the upstream
// deid plugin's looseShape detection, P-20261207-02).
const looseShapeRe = /<<[A-Z0-9_]+>>|\u00a7[^§\r\n]{1,80}\u00a7/g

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
  let raw: string
  try {
    raw = readFileSync(vaultFile, "utf8")
  } catch (err) {
    throw new DeidVaultError(
      `unable to read vault at ${vaultFile}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new DeidVaultError(`vault at ${vaultFile} is not valid JSON`)
  }
  if (!isVault(parsed)) {
    throw new DeidVaultError(
      `invalid vault at ${vaultFile}: expected { version: 1, values: VaultValue[] }`,
    )
  }
  const vault = parsed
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
    out[key] = deepRestore(engine, value[key]!)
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
      const found = findUnrestorableShape(value[key]!, engine)
      if (found !== null) return found
    }
    return null
  }
  return null
}

function scanString(s: string, engine: DeidEngine): string | null {
  // Well-formed unknown token first (covers the engine.hasUnknownTokens contract).
  if (engine.hasUnknownTokens(s)) {
    const re = /<<[A-Z][A-Z0-9_]*_\d+>>|\u00a7[0-9a-f]+\u00a7/g
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(s)) !== null) {
      const shape = match[0]!
      if (engine.restoreShape(shape) === shape) return shape
    }
  }
  // Loose / malformed placeholder shape no entry can restore.
  const loose = /<<[A-Z0-9_]+>>|\u00a7[^§\r\n]{1,80}\u00a7/g
  loose.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = loose.exec(s)) !== null) {
    const shape = match[0]!
    if (engine.restoreShape(shape) === shape) return shape
  }
  return null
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
