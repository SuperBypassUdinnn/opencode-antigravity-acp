// Purpose: Unit tests for src/plugin/profiles/home-mirror.ts covering validation, deny list, all symlink-mirror cases, atomic-rewrite repair, and live edit visibility.
// Data & Logic Flow: Vitest suites construct temp user and profile gemini roots, call validateMirrorEntry and ensureHomeMirror, and assert symlink states, backup paths, diagnostics, and live edits.
// Key Components: DEFAULT_HOME_MIRROR_ENTRIES, validateMirrorEntry, ensureHomeMirror

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  DEFAULT_HOME_MIRROR_ENTRIES,
  MCP_CONFIG_MIRROR_ENTRY,
  cleanupBridgeMcpMirrorLink,
  ensureHomeMirror,
  isMcpConfigMirrorEntry,
  validateMirrorEntry,
} from "./home-mirror"

const roots: string[] = []

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-home-mirror-test-"))
  roots.push(root)
  return root
}

describe("validateMirrorEntry", () => {
  it("accepts default and safe relative entries", () => {
    for (const entry of DEFAULT_HOME_MIRROR_ENTRIES) {
      expect(validateMirrorEntry(entry)).toEqual({ ok: true, normalized: entry })
    }
    expect(validateMirrorEntry("config/hooks")).toEqual({ ok: true, normalized: "config/hooks" })
  })

  it.each([
    "",
    "   ",
    "/etc/passwd",
    "../secret",
    "config/../state.json",
    "config//skills.json",
    "config/",
    "./config/skills.json",
    "config\\skills.json",
    "antigravity-cli",
    "antigravity-cli/auth.json",
    "antigravity-oauth-token",
    "antigravity-oauth-token.json",
    "nested/antigravity-oauth-token-bak",
    "google_accounts.json",
    "state.json",
    "installation_id",
    "trustedFolders.json",
    "config/config.json",
    "config/projects",
    "config/projects/foo",
  ])("rejects invalid or deny-listed entry: %s", (entry) => {
    expect(validateMirrorEntry(entry).ok).toBe(false)
  })
})

describe("ensureHomeMirror", () => {
  it("links absent files and directories and is idempotent on repeat calls", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    mkdirSync(join(userGemini, "config", "custom-dir"), { recursive: true })
    writeFileSync(join(userGemini, "config", "skills.json"), "{\"skills\":[]}", "utf8")
    writeFileSync(join(userGemini, "config", "custom-dir", "item.txt"), "ok", "utf8")

    const first = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json", "config/custom-dir"],
    })
    expect(first.entries.map((e) => e.status)).toEqual(["linked", "linked"])
    expect(lstatSync(join(profileGemini, "config", "skills.json")).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(profileGemini, "config", "custom-dir")).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(profileGemini, "config", "skills.json"), "utf8")).toBe("{\"skills\":[]}")

    const second = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json", "config/custom-dir"],
    })
    expect(second.entries.map((e) => e.status)).toEqual(["already-linked", "already-linked"])
  })

  it("creates a dangling symlink for a missing source and recognizes it as already-linked", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    mkdirSync(userGemini, { recursive: true })

    const first = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json"],
    })
    expect(first.entries[0]?.status).toBe("linked")
    const target = join(profileGemini, "config", "skills.json")
    expect(lstatSync(target).isSymbolicLink()).toBe(true)
    expect(readlinkSync(target)).toBe(join(userGemini, "config", "skills.json"))

    const second = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json"],
    })
    expect(second.entries[0]?.status).toBe("already-linked")

    // Creating the source later makes it visible immediately through the link.
    mkdirSync(join(userGemini, "config"), { recursive: true })
    writeFileSync(join(userGemini, "config", "skills.json"), "{\"added\":true}", "utf8")
    expect(readFileSync(target, "utf8")).toBe("{\"added\":true}")
  })

  it("leaves a foreign symlink untouched and emits a warning", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    const foreign = join(root, "foreign.json")
    writeFileSync(foreign, "foreign", "utf8")
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    const target = join(profileGemini, "config", "skills.json")
    symlinkSync(foreign, target, "file")
    const diagnostics: Array<{ level: string; message: string }> = []

    const result = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json"],
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    expect(result.entries[0]?.status).toBe("foreign-symlink")
    expect(readlinkSync(target)).toBe(foreign)
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
  })

  it("replaces an empty regular file with a mirror symlink", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    writeFileSync(join(userGemini, "config", "mcp_config.json"), "{\"mcp\":true}", "utf8")
    writeFileSync(join(profileGemini, "config", "mcp_config.json"), "", "utf8")

    const result = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/mcp_config.json"],
    })
    expect(result.entries[0]?.status).toBe("replaced-empty")
    expect(readFileSync(join(profileGemini, "config", "mcp_config.json"), "utf8")).toBe("{\"mcp\":true}")
  })

  it("backs up non-empty regular files and directories with collision suffixes and repairs atomic rewrites", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    mkdirSync(join(profileGemini, "config", "custom-dir"), { recursive: true })
    writeFileSync(join(userGemini, "config", "skills.json"), "live", "utf8")
    const targetFile = join(profileGemini, "config", "skills.json")
    writeFileSync(targetFile, "old-1", "utf8")
    writeFileSync(join(profileGemini, "config", "skills.json.pre-mirror-backup"), "existing-backup", "utf8")
    writeFileSync(join(profileGemini, "config", "custom-dir", "data.txt"), "dir-old", "utf8")
    const diagnostics: Array<{ level: string; message: string }> = []

    const first = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json", "config/custom-dir"],
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    expect(first.entries[0]?.status).toBe("backed-up-and-linked")
    expect(first.entries[0]?.backupPath).toBe(`${targetFile}.pre-mirror-backup-1`)
    expect(readFileSync(`${targetFile}.pre-mirror-backup-1`, "utf8")).toBe("old-1")
    expect(first.entries[1]?.status).toBe("backed-up-and-linked")
    expect(readFileSync(join(first.entries[1]!.backupPath!, "data.txt"), "utf8")).toBe("dir-old")
    expect(diagnostics.filter((d) => d.level === "warn").length).toBe(2)

    // Simulate an atomic rewrite replacing the symlink with a non-empty file.
    unlinkSync(targetFile)
    writeFileSync(targetFile, "rewritten", "utf8")
    const repaired = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json"],
    })
    expect(repaired.entries[0]?.status).toBe("backed-up-and-linked")
    expect(repaired.entries[0]?.backupPath).toBe(`${targetFile}.pre-mirror-backup-2`)
    expect(readFileSync(targetFile, "utf8")).toBe("live")
  })

  it("reflects in-place and atomic temp-rename edits on the source immediately", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    const src = join(userGemini, "config", "skills.json")
    const dst = join(profileGemini, "config", "skills.json")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    writeFileSync(src, "v1", "utf8")

    ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json"],
    })
    expect(readFileSync(dst, "utf8")).toBe("v1")

    writeFileSync(src, "v2", "utf8")
    expect(readFileSync(dst, "utf8")).toBe("v2")

    const tmp = `${src}.tmp`
    writeFileSync(tmp, "v3", "utf8")
    renameSync(tmp, src)
    expect(readFileSync(dst, "utf8")).toBe("v3")
  })

  it("rejects deny-listed entries without creating links or mutating files", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    mkdirSync(join(userGemini, "antigravity-cli"), { recursive: true })
    writeFileSync(join(userGemini, "antigravity-cli", "auth.json"), "secret", "utf8")

    const result = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["antigravity-cli/auth.json", "../escape"],
    })
    expect(result.entries.map((e) => e.status)).toEqual(["rejected", "rejected"])
    expect(() => lstatSync(join(profileGemini, "antigravity-cli", "auth.json"))).toThrow()
    expect(readFileSync(join(userGemini, "antigravity-cli", "auth.json"), "utf8")).toBe("secret")
  })

  it("treats a relative symlink resolving to source as already-linked without warning", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    const src = join(userGemini, "config", "skills.json")
    const targetDir = join(profileGemini, "config")
    const target = join(targetDir, "skills.json")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(src, "{\"skills\":[]}", "utf8")
    const rel = relative(targetDir, src)
    symlinkSync(rel, target, "file")
    const diagnostics: Array<{ level: string; message: string }> = []

    const result = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json"],
      onDiagnostic: (level, message) => diagnostics.push({ level, message }),
    })
    expect(result.entries[0]?.status).toBe("already-linked")
    expect(diagnostics.some((d) => d.level === "warn")).toBe(false)
    expect(readlinkSync(target)).toBe(rel)
  })

  it("never follows a foreign symlink to mutate or back up external targets", () => {
    const root = makeRoot()
    const userGemini = join(root, "user-gemini")
    const profileGemini = join(root, "profile-gemini")
    const externalDir = join(root, "external-dir")
    const externalFile = join(externalDir, "secret.json")
    mkdirSync(externalDir, { recursive: true })
    mkdirSync(join(userGemini, "config"), { recursive: true })
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    writeFileSync(externalFile, "external-data", "utf8")
    writeFileSync(join(userGemini, "config", "skills.json"), "source-data", "utf8")

    const fileLink = join(profileGemini, "config", "skills.json")
    const dirLink = join(profileGemini, "config", "custom-dir")
    symlinkSync(externalFile, fileLink, "file")
    symlinkSync(externalDir, dirLink, "dir")

    const result = ensureHomeMirror({
      geminiRoot: profileGemini,
      userGeminiRoot: userGemini,
      entries: ["config/skills.json", "config/custom-dir"],
    })
    expect(result.entries.map((e) => e.status)).toEqual(["foreign-symlink", "foreign-symlink"])
    expect(readlinkSync(fileLink)).toBe(externalFile)
    expect(readlinkSync(dirLink)).toBe(externalDir)
    expect(readFileSync(externalFile, "utf8")).toBe("external-data")
    expect(() => lstatSync(`${fileLink}.pre-mirror-backup`)).toThrow()
    expect(() => lstatSync(`${dirLink}.pre-mirror-backup`)).toThrow()
  })
})

describe("MCP_CONFIG_MIRROR_ENTRY and isMcpConfigMirrorEntry", () => {
  it("exports the config/mcp_config.json mirror entry constant", () => {
    expect(MCP_CONFIG_MIRROR_ENTRY).toBe("config/mcp_config.json")
  })

  it("accepts the default mcp_config entry and rejects everything else", () => {
    expect(isMcpConfigMirrorEntry("config/mcp_config.json")).toBe(true)
    expect(isMcpConfigMirrorEntry("config/skills.json")).toBe(false)
    expect(isMcpConfigMirrorEntry("config/./mcp_config.json")).toBe(false)
    expect(isMcpConfigMirrorEntry("../escape")).toBe(false)
    expect(isMcpConfigMirrorEntry("")).toBe(false)
  })
})

describe("cleanupBridgeMcpMirrorLink", () => {
  const mirrorInput = (geminiRoot: string, userGeminiRoot: string) => ({
    geminiRoot,
    userGeminiRoot,
    onDiagnostic: (level: string, message: string) => diagnostics.push({ level, message }),
  })
  let diagnostics: Array<{ level: string; message: string }> = []

  beforeEach(() => {
    diagnostics = []
  })

  it("reports missing when the mirror target does not exist", () => {
    const root = makeRoot()
    const result = cleanupBridgeMcpMirrorLink(mirrorInput(join(root, "profile"), join(root, "user")))
    expect(result).toEqual({ entry: "config/mcp_config.json", status: "missing", target: join(root, "profile", "config", "mcp_config.json") })
    expect(diagnostics).toEqual([{ level: "debug", message: expect.stringContaining("absent") }])
  })

  it("removes a plugin-owned symlink pointing at the expected user source", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    writeFileSync(join(userGemini, "config", "mcp_config.json"), "{}", "utf8")
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    const target = join(profileGemini, "config", "mcp_config.json")
    symlinkSync(join(userGemini, "config", "mcp_config.json"), target, "file")

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(result).toEqual({ entry: "config/mcp_config.json", status: "removed", target })
    expect(() => lstatSync(target)).toThrow()
    expect(diagnostics.some((d) => d.level === "debug")).toBe(true)
    // The user source is never modified.
    expect(readFileSync(join(userGemini, "config", "mcp_config.json"), "utf8")).toBe("{}")
  })

  it("removes a relative plugin-owned symlink resolving to the expected source", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    const targetDir = join(profileGemini, "config")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    writeFileSync(join(userGemini, "config", "mcp_config.json"), "{}", "utf8")
    mkdirSync(targetDir, { recursive: true })
    const target = join(targetDir, "mcp_config.json")
    symlinkSync(join(userGemini, "config", "mcp_config.json"), target, "file")

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(result.status).toBe("removed")
    expect(() => lstatSync(target)).toThrow()
  })

  it("leaves a foreign symlink untouched with a warning", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    const foreign = join(root, "foreign-mcp.json")
    writeFileSync(foreign, "{}", "utf8")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    writeFileSync(join(userGemini, "config", "mcp_config.json"), "{}", "utf8")
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    const target = join(profileGemini, "config", "mcp_config.json")
    symlinkSync(foreign, target, "file")

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(result).toEqual({ entry: "config/mcp_config.json", status: "foreign-symlink", target, reason: `points to ${foreign}` })
    expect(readlinkSync(target)).toBe(foreign)
    expect(readFileSync(foreign, "utf8")).toBe("{}")
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
  })

  it("leaves a regular file untouched with a warning and never deletes user data", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    const target = join(profileGemini, "config", "mcp_config.json")
    writeFileSync(target, '{"native": true}', "utf8")

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(result).toEqual({ entry: "config/mcp_config.json", status: "regular-file", target, reason: "left untouched" })
    expect(readFileSync(target, "utf8")).toBe('{"native": true}')
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
  })

  it("leaves an empty regular file untouched with a debug diagnostic", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    mkdirSync(join(userGemini, "config"), { recursive: true })
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    const target = join(profileGemini, "config", "mcp_config.json")
    writeFileSync(target, "", "utf8")

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(result).toEqual({
      entry: "config/mcp_config.json",
      status: "regular-file",
      target,
      reason: "empty file left untouched",
    })
    expect(readFileSync(target, "utf8")).toBe("")
    expect(diagnostics.every((d) => d.level === "debug")).toBe(true)
  })

  it("leaves a directory untouched with a warning", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    mkdirSync(join(profileGemini, "config", "mcp_config.json"), { recursive: true })

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(result.status).toBe("regular-file")
    expect(lstatSync(join(profileGemini, "config", "mcp_config.json")).isDirectory()).toBe(true)
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
  })

  it("reports error without deleting anything when the target path is not statable", () => {
    const root = makeRoot()
    const file = join(root, "not-a-directory")
    writeFileSync(file, "x", "utf8")

    const result = cleanupBridgeMcpMirrorLink(mirrorInput(file, join(root, "user", ".gemini")))

    expect(result.status).toBe("error")
    expect(result.reason).toBeDefined()
    expect(lstatSync(file).isFile()).toBe(true)
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
  })

  it("never writes into the user gemini root", () => {
    const root = makeRoot()
    const userGemini = join(root, "user", ".gemini")
    const profileGemini = join(root, "profile", ".gemini")
    mkdirSync(join(profileGemini, "config"), { recursive: true })
    const target = join(profileGemini, "config", "mcp_config.json")
    symlinkSync(join(userGemini, "config", "mcp_config.json"), target, "file")

    cleanupBridgeMcpMirrorLink(mirrorInput(profileGemini, userGemini))

    expect(existsSync(join(userGemini, "config", "mcp_config.json"))).toBe(false)
    expect(() => lstatSync(join(userGemini, "config", "mcp_config.json.pre-mirror-backup"))).toThrow()
  })
})
