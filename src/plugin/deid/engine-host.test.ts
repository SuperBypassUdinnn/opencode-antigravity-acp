// Purpose: Pin the host deid engine lifecycle: vault detection, shim state merge, engine creation, fail-closed errors.
// Data & Logic Flow: vitest suites write temp vault/shim files under the OS temp dir, build a host engine, and assert detectVault, first-entry-wins shim merge, DeidTurnError on a corrupt vault, and mergeShimStates registering late shim shapes.
// Key Components: detectVault, createHostEngine, DeidHostEngine, DeidTurnError

import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { detectVault, createHostEngine, DeidTurnError } from "./engine-host"
import { appendSecretShape } from "./secret-state"

const tok = (label: string, n: number): string => `<<${label}_${n}>>`
const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

const now = () => new Date().toISOString()

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "opencode-deid-task3-"))
}

function writeVault(
  dir: string,
  values: Array<{ type: string; value: string; token?: string; placeholder?: string }>,
  secretPrefixes?: string[],
): string {
  const file = join(dir, "vault.json")
  const payload: Record<string, unknown> = { version: 1, values }
  if (secretPrefixes !== undefined) {
    payload.secret_prefixes = secretPrefixes
  }
  writeFileSync(file, JSON.stringify(payload))
  return file
}

describe("detectVault", () => {
  it("detectVault returns null when no vault file exists and the path when it does", () => {
    const dir = tempDir()
    const missing = join(dir, "missing-vault.json")
    expect(detectVault(missing)).toBe(null)
    const present = join(dir, "present-vault.json")
    writeFileSync(present, JSON.stringify({ version: 1, values: [] }))
    expect(detectVault(present)).toBe(present)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("createHostEngine", () => {
  it("createHostEngine merges shim state entries first-entry-wins into the engine", () => {
    const dir = tempDir()
    const vaultFile = writeVault(dir, [{ type: "id", value: "OPENSESH-TEST-VALUE-0001", token: tok("ID", 1) }])
    const shimFile = join(dir, "shim-shapes.jsonl")
    const hostStateFile = join(dir, "host-shapes.jsonl")
    appendSecretShape(shimFile, { shape: ph("deadbeef"), value: "shim-secret-one", created: now() })
    // Duplicate shape: first entry wins.
    appendSecretShape(shimFile, { shape: ph("deadbeef"), value: "shim-secret-one-dup", created: now() })
    const host = createHostEngine({ vaultPath: vaultFile, hostStateFile, shimStateFiles: [shimFile] })
    const engine = host.engine()
    expect(host.vaultPath).toBe(vaultFile)
    // First entry wins for the duplicate shape.
    expect(engine.restoreShape(ph("deadbeef"))).toBe("shim-secret-one")
    // A detected secret is masked to a stable ephemeral shape and persisted to hostStateFile.
    const secret = "ghp_" + "A".repeat(36)
    const masked = engine.pseudonymize(`token ${secret} end`)
    expect(masked).toMatch(/^token \u00a7[0-9a-f]+\u00a7 end$/)
    expect(engine.pseudonymize(`token ${secret} end`)).toBe(masked)
    rmSync(dir, { recursive: true, force: true })
  })

  it("engine() throws DeidTurnError naming the vault when the vault file is corrupt", () => {
    const dir = tempDir()
    const corrupt = join(dir, "corrupt-vault.json")
    writeFileSync(corrupt, "{ not valid json")
    const host = createHostEngine({ vaultPath: corrupt, hostStateFile: join(dir, "host-shapes.jsonl"), shimStateFiles: [] })
    let err: unknown = null
    try {
      host.engine()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(DeidTurnError)
    expect((err as DeidTurnError).vaultPath).toBe(corrupt)
    rmSync(dir, { recursive: true, force: true })
  })

  it("mergeShimStates registers a shape appended by a shim after construction (display restore works next turn)", () => {
    const dir = tempDir()
    const vaultFile = writeVault(dir, [{ type: "id", value: "OPENSESH-TEST-VALUE-0001", token: tok("ID", 1) }])
    const shimFile = join(dir, "shim-shapes.jsonl")
    const hostStateFile = join(dir, "host-shapes.jsonl")
    appendSecretShape(shimFile, { shape: ph("cafebabe"), value: "shim-secret-two", created: now() })
    const host = createHostEngine({ vaultPath: vaultFile, hostStateFile, shimStateFiles: [shimFile] })
    host.engine()
    // A shim appends a new shape after construction.
    appendSecretShape(shimFile, { shape: ph("feedface"), value: "shim-secret-three", created: now() })
    host.mergeShimStates()
    const next = host.engine()
    expect(next.restoreShape(ph("feedface"))).toBe("shim-secret-three")
    // The earlier shape is still registered (first-entry-wins preserved).
    expect(next.restoreShape(ph("cafebabe"))).toBe("shim-secret-two")
    rmSync(dir, { recursive: true, force: true })
  })

  it("exposes customPrefixes() compiled from vault.secret_prefixes", () => {
    const dir = tempDir()
    const vaultFile = writeVault(dir, [], ["FAKECANARY-"])
    const host = createHostEngine({
      vaultPath: vaultFile,
      hostStateFile: join(dir, "host-shapes.jsonl"),
      shimStateFiles: [],
    })
    const prefixes = host.customPrefixes()
    expect(prefixes).toHaveLength(1)
    expect(prefixes[0]?.prefixLength).toBe("FAKECANARY-".length)
    rmSync(dir, { recursive: true, force: true })
  })
})
