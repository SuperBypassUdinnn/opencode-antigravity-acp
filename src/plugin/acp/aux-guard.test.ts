// Purpose: Tests createAuxiliaryToolGuard: deny-all agy permission settings written into the auxiliary gemini dir.
// Data & Logic Flow: prepare writes deny-all settings to settings.json under the aux gemini dir; idempotent re-prepare, re-write on tamper, dir derived from profile.home.
// Key Components: createAuxiliaryToolGuard, AUX_PERMISSIONS_DENY, settings.json writes, profile-home dir derivation.

import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpConnection } from "./connection"
import { createAuxiliaryToolGuard } from "./aux-guard"

const profile = {
  id: "alpha",
  home: "/state/profiles/alpha/home",
  builtin: false,
  ownership: "plugin" as const,
  currentDefault: false,
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "aux-guard-test-"))
}

const conn = {} as AcpConnection

describe("AuxiliaryToolGuard (S7 tool-free enforcement)", () => {
  let dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    dirs = []
  })

  it("writes the deny-all permissions settings into the auxiliary gemini dir", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir: dir })
    await guard.prepare({ conn, sessionId: "agy-1", profile })

    const settings = join(dir, "antigravity-cli", "settings.json")
    expect(existsSync(settings)).toBe(true)
    const content = readFileSync(settings, "utf8")
    const parsed = JSON.parse(content)
    expect(parsed).toEqual({
      permissions: {
        deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
      },
    })
  })

  it("is idempotent: re-preparing leaves the settings unchanged", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir: dir })
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const first = readFileSync(join(dir, "antigravity-cli", "settings.json"), "utf8")
    await guard.prepare({ conn, sessionId: "agy-2", profile })
    const second = readFileSync(join(dir, "antigravity-cli", "settings.json"), "utf8")
    expect(second).toBe(first)
  })

  it("re-writes the settings when the gemini dir is recreated or tampered", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir: dir })
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const settingsPath = join(dir, "antigravity-cli", "settings.json")
    writeFileSync(settingsPath, "{ \"permissions\": { \"allow\": [\"command(*)\"] } }")
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"))
    expect(parsed).toEqual({
      permissions: {
        deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
      },
    })
  })

  it("derives the auxiliary gemini dir from the profile home when none is overridden", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined })
    // No auxGeminiDir: the dir is derived from profile.home as
    // <profile.home>/aux-home/.gemini.
    await guard.prepare({ conn, sessionId: "agy-1", profile: { ...profile, home: dir } })
    const settings = join(dir, "aux-home", ".gemini", "antigravity-cli", "settings.json")
    expect(existsSync(settings)).toBe(true)
    const parsed = JSON.parse(readFileSync(settings, "utf8"))
    expect(parsed.permissions.deny).toContain("command(*)")
  })
})
