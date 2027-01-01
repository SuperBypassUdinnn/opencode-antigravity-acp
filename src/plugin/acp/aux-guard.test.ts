// Purpose: Tests createAuxiliaryToolGuard: deny-all agy permission settings written into the auxiliary gemini dir.
// Data & Logic Flow: prepare writes deny-all settings to settings.json under the aux gemini dir; idempotent re-prepare, re-write on tamper, dir derived from profile.home.
// Key Components: createAuxiliaryToolGuard, AUX_PERMISSIONS_DENY, settings.json writes, profile-home dir derivation.

import { afterEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpConnection } from "./connection"
import { AUX_PERMISSIONS_DENY, createAuxiliaryToolGuard } from "./aux-guard"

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

  it("writes the deny-all permissions settings (mode 0600) into antigravity-cli/aux/settings.json", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const primaryDir = join(dir, "antigravity-cli")
    mkdirSync(primaryDir, { recursive: true })
    const primarySettings = join(primaryDir, "settings.json")
    const primaryContent = JSON.stringify({ permissions: { allow: ["command(*)"] } }) + "\n"
    writeFileSync(primarySettings, primaryContent)

    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir: dir })
    await guard.prepare({ conn, sessionId: "agy-1", profile })

    const settings = join(dir, "antigravity-cli", "aux", "settings.json")
    expect(existsSync(settings)).toBe(true)
    expect(statSync(settings).mode & 0o777).toBe(0o600)
    const parsed = JSON.parse(readFileSync(settings, "utf8"))
    expect(AUX_PERMISSIONS_DENY).toContain("mcp(*)")
    expect(parsed).toEqual({
      permissions: {
        deny: [...AUX_PERMISSIONS_DENY],
      },
    })
    expect(readFileSync(primarySettings, "utf8")).toBe(primaryContent)
  })

  it("is idempotent: re-preparing leaves the settings unchanged", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir: dir })
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const settings = join(dir, "antigravity-cli", "aux", "settings.json")
    const first = readFileSync(settings, "utf8")
    await guard.prepare({ conn, sessionId: "agy-2", profile })
    const second = readFileSync(settings, "utf8")
    expect(second).toBe(first)
  })

  it("re-writes the settings when the aux settings dir is recreated or tampered", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined, auxGeminiDir: dir })
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const settingsPath = join(dir, "antigravity-cli", "aux", "settings.json")
    writeFileSync(settingsPath, "{ \"permissions\": { \"allow\": [\"command(*)\"] } }")
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"))
    expect(parsed).toEqual({
      permissions: {
        deny: [...AUX_PERMISSIONS_DENY],
      },
    })
  })

  it("supports overriding auxCliDirName", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const guard = createAuxiliaryToolGuard({
      onDiagnostic: () => undefined,
      auxGeminiDir: dir,
      auxCliDirName: "aux-custom",
    })
    await guard.prepare({ conn, sessionId: "agy-1", profile })
    const settings = join(dir, "antigravity-cli", "aux-custom", "settings.json")
    expect(existsSync(settings)).toBe(true)
    expect(existsSync(join(dir, "antigravity-cli", "aux", "settings.json"))).toBe(false)
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      permissions: { deny: [...AUX_PERMISSIONS_DENY] },
    })
  })

  it("derives the auxiliary gemini dir from <profile.home>/.gemini when none is overridden", async () => {
    const dir = tempDir()
    dirs.push(dir)
    const primaryDir = join(dir, ".gemini", "antigravity-cli")
    mkdirSync(primaryDir, { recursive: true })
    const primarySettings = join(primaryDir, "settings.json")
    writeFileSync(primarySettings, "{\"primary\":true}\n")

    const guard = createAuxiliaryToolGuard({ onDiagnostic: () => undefined })
    await guard.prepare({ conn, sessionId: "agy-1", profile: { ...profile, home: dir } })
    const settings = join(dir, ".gemini", "antigravity-cli", "aux", "settings.json")
    expect(existsSync(settings)).toBe(true)
    expect(existsSync(join(dir, "aux-home"))).toBe(false)
    expect(readFileSync(primarySettings, "utf8")).toBe("{\"primary\":true}\n")
    const parsed = JSON.parse(readFileSync(settings, "utf8"))
    expect(parsed.permissions.deny).toContain("command(*)")
    expect(parsed.permissions.deny).toContain("mcp(*)")
  })
})
