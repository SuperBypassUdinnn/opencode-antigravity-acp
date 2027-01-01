// Purpose: Pin the vendored append-only secret shape store: append, load, shape dedup, invalid-line skipping, expiry pruning, and missing-file tolerance.
// Data & Logic Flow: vitest suites write JSONL shape files in temp directories, call appendSecretShape/loadSecretShapes, and assert entries, pruning flags, and path resolution next to the vault file.
// Key Components: appendSecretShape, loadSecretShapes, secretStatePath, SecretShapeEntry

import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { appendSecretShape, loadSecretShapes, secretStatePath, type SecretShapeEntry } from "./secret-state"

const ph = (hex: string): string => "\u00a7" + hex + "\u00a7"

const roots: string[] = []
afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "deid-secret-state-"))
  roots.push(dir)
  return dir
}

function entry(shape: string, value: string, created: string): SecretShapeEntry {
  return { shape, value, created }
}

describe("secretStatePath", () => {
  it("resolves secret-shapes.jsonl next to the vault file", () => {
    expect(secretStatePath("/tmp/x/vault.json")).toBe(join("/tmp/x", "secret-shapes.jsonl"))
  })
})

describe("appendSecretShape + loadSecretShapes", () => {
  it("loads appended entries and tolerates a missing file", () => {
    const file = join(root(), "secret-shapes.jsonl")
    const now = new Date("2026-01-05T00:00:00.000Z")
    expect(loadSecretShapes(file, { now })).toEqual({ entries: [], pruned: false })
    appendSecretShape(file, entry(ph("abc"), "s3cr3t", "2026-01-01T00:00:00.000Z"))
    appendSecretShape(file, entry(ph("def"), "another", "2026-01-02T00:00:00.000Z"))
    const loaded = loadSecretShapes(file, { now })
    expect(loaded.entries).toEqual([
      entry(ph("abc"), "s3cr3t", "2026-01-01T00:00:00.000Z"),
      entry(ph("def"), "another", "2026-01-02T00:00:00.000Z"),
    ])
    expect(loaded.pruned).toBe(false)
  })

  it("keeps the first entry per shape and skips invalid lines", () => {
    const file = join(root(), "secret-shapes.jsonl")
    const now = new Date("2026-01-05T00:00:00.000Z")
    writeFileSync(file, "not json\n{}\n", "utf-8")
    appendSecretShape(file, entry(ph("abc"), "v", "2026-01-01T00:00:00.000Z"))
    appendSecretShape(file, entry(ph("abc"), "v2", "2026-01-02T00:00:00.000Z"))
    const loaded = loadSecretShapes(file, { now })
    expect(loaded.entries).toEqual([entry(ph("abc"), "v", "2026-01-01T00:00:00.000Z")])
    expect(loaded.pruned).toBe(false)
  })

  it("prunes entries older than maxAgeDays and rewrites the file", () => {
    const file = join(root(), "secret-shapes.jsonl")
    const now = new Date("2026-01-03T00:00:00.000Z")
    appendSecretShape(file, entry(ph("old"), "old-value", "2026-01-01T00:00:00.000Z"))
    appendSecretShape(file, entry(ph("new"), "new-value", "2026-01-03T00:00:00.000Z"))
    const loaded = loadSecretShapes(file, { now, maxAgeDays: 1 })
    expect(loaded.entries).toEqual([entry(ph("new"), "new-value", "2026-01-03T00:00:00.000Z")])
    expect(loaded.pruned).toBe(true)
    // The file was rewritten: a reload with the same clock keeps only the survivor.
    expect(loadSecretShapes(file, { now }).entries).toEqual([
      entry(ph("new"), "new-value", "2026-01-03T00:00:00.000Z"),
    ])
  })
})
