// Purpose: Unit tests for src/plugin/profiles/shared-conversations.ts verifying idempotent symlink creation, legacy conversation file migration, conflict backups, foreign/dangling symlinks, non-regular entries, and EXDEV fallback.
// Data & Logic Flow: Tests construct isolated temp geminiRoot and sharedConversationsDir trees, invoke ensureSharedConversationsLink, and assert filesystem layout, preserved contents, returned SharedConversationsResult, and emitted diagnostics.
// Key Components: ensureSharedConversationsLink, SharedConversationsResult, resolvePluginPaths

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { resolvePluginPaths } from "../paths"
import { ensureSharedConversationsLink } from "./shared-conversations"


const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  vi.doUnmock("node:fs")
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
  roots.length = 0
})


function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-shared-conv-test-"))
  roots.push(root)
  return root
}


interface DiagnosticEvent {
  level: "warn" | "debug"
  message: string
  fields?: Record<string, unknown>
}


function captureDiagnostics() {
  const events: DiagnosticEvent[] = []
  const onDiagnostic = (
    level: "warn" | "debug",
    message: string,
    fields?: Record<string, unknown>,
  ): void => {
    events.push({ level, message, fields })
  }
  return { events, onDiagnostic }
}


describe("ensureSharedConversationsLink", () => {
  it("resolves sharedConversationsDir under <stateDir>/shared/conversations", () => {
    const root = makeRoot()
    const xdgState = join(root, "xdg-state")
    const paths = resolvePluginPaths({ HOME: root, XDG_STATE_HOME: xdgState }, root)

    expect(paths.sharedConversationsDir).toBe(
      join(xdgState, "opencode-antigravity-provider", "shared", "conversations"),
    )
  })

  it("creates sharedConversationsDir (0700) and symlinks conversations/ on a fresh geminiRoot", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const { events, onDiagnostic } = captureDiagnostics()

    const result = ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({ linked: true, migratedFiles: 0, conflictFiles: 0 })
    expect(existsSync(sharedConversationsDir)).toBe(true)
    expect(statSync(sharedConversationsDir).mode & 0o777).toBe(0o700)

    const cliDir = join(geminiRoot, "antigravity-cli")
    expect(statSync(cliDir).mode & 0o777).toBe(0o700)

    const target = join(cliDir, "conversations")
    expect(lstatSync(target).isSymbolicLink()).toBe(true)
    expect(realpathSync(target)).toBe(realpathSync(sharedConversationsDir))
    expect(events.filter((event) => event.level === "warn")).toHaveLength(0)
  })

  it("is idempotent when conversations/ is already linked to sharedConversationsDir", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")

    const first = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })
    expect(first).toEqual({ linked: true, migratedFiles: 0, conflictFiles: 0 })

    const second = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })
    expect(second).toEqual({
      linked: true,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "already-linked",
    })
  })

  it("treats an equivalent relative symlink as already-linked", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    mkdirSync(cliDir, { recursive: true, mode: 0o700 })
    mkdirSync(sharedConversationsDir, { recursive: true, mode: 0o700 })

    const target = join(cliDir, "conversations")
    symlinkSync(relative(cliDir, sharedConversationsDir), target, "dir")

    const result = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })
    expect(result).toEqual({
      linked: true,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "already-linked",
    })
  })

  it("migrates legacy .db, -wal, and -shm files from a real directory and replaces it with a symlink", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const legacyDir = join(geminiRoot, "antigravity-cli", "conversations")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })

    writeFileSync(join(legacyDir, "conv-1.db"), "db-content")
    writeFileSync(join(legacyDir, "conv-1.db-wal"), "wal-content")
    writeFileSync(join(legacyDir, "conv-1.db-shm"), "shm-content")

    const result = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })

    expect(result).toEqual({ linked: true, migratedFiles: 3, conflictFiles: 0 })
    expect(lstatSync(legacyDir).isSymbolicLink()).toBe(true)
    expect(realpathSync(legacyDir)).toBe(realpathSync(sharedConversationsDir))
    expect(readFileSync(join(sharedConversationsDir, "conv-1.db"), "utf-8")).toBe("db-content")
    expect(readFileSync(join(sharedConversationsDir, "conv-1.db-wal"), "utf-8")).toBe("wal-content")
    expect(readFileSync(join(sharedConversationsDir, "conv-1.db-shm"), "utf-8")).toBe("shm-content")
  })

  it("moves colliding files into conversations.conflict-backup without overwriting destination or prior backups", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const legacyDir = join(cliDir, "conversations")
    const conflictBackupDir = join(cliDir, "conversations.conflict-backup")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    mkdirSync(sharedConversationsDir, { recursive: true, mode: 0o700 })
    mkdirSync(conflictBackupDir, { recursive: true, mode: 0o700 })

    writeFileSync(join(sharedConversationsDir, "conv-1.db"), "shared-winner")
    writeFileSync(join(conflictBackupDir, "conv-1.db"), "earlier-backup")
    writeFileSync(join(legacyDir, "conv-1.db"), "legacy-conflict")
    writeFileSync(join(legacyDir, "conv-2.db"), "legacy-unique")

    const { events, onDiagnostic } = captureDiagnostics()
    const result = ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({ linked: true, migratedFiles: 1, conflictFiles: 1 })
    expect(lstatSync(legacyDir).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(sharedConversationsDir, "conv-1.db"), "utf-8")).toBe("shared-winner")
    expect(readFileSync(join(sharedConversationsDir, "conv-2.db"), "utf-8")).toBe("legacy-unique")
    expect(readFileSync(join(conflictBackupDir, "conv-1.db"), "utf-8")).toBe("earlier-backup")

    const backupEntries = readdirSync(conflictBackupDir)
    const extraBackup = backupEntries.find((name) => name !== "conv-1.db")
    expect(extraBackup).toBeDefined()
    expect(readFileSync(join(conflictBackupDir, extraBackup ?? ""), "utf-8")).toBe("legacy-conflict")
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })

  it("moves a single colliding file to conversations.conflict-backup/<name>", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const legacyDir = join(cliDir, "conversations")
    const conflictBackupDir = join(cliDir, "conversations.conflict-backup")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    mkdirSync(sharedConversationsDir, { recursive: true, mode: 0o700 })

    writeFileSync(join(sharedConversationsDir, "dup.db"), "existing-dest")
    writeFileSync(join(legacyDir, "dup.db"), "incoming-src")

    const result = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })

    expect(result).toEqual({ linked: true, migratedFiles: 0, conflictFiles: 1 })
    expect(readFileSync(join(sharedConversationsDir, "dup.db"), "utf-8")).toBe("existing-dest")
    expect(readFileSync(join(conflictBackupDir, "dup.db"), "utf-8")).toBe("incoming-src")
    expect(statSync(conflictBackupDir).mode & 0o777).toBe(0o700)
  })

  it("leaves a foreign symlink untouched and emits a warn diagnostic", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const foreignDir = join(root, "user-custom-conversations")
    mkdirSync(cliDir, { recursive: true, mode: 0o700 })
    mkdirSync(foreignDir, { recursive: true, mode: 0o700 })

    const target = join(cliDir, "conversations")
    symlinkSync(foreignDir, target, "dir")

    const { events, onDiagnostic } = captureDiagnostics()
    const result = ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({
      linked: false,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "foreign-symlink",
    })
    expect(lstatSync(target).isSymbolicLink()).toBe(true)
    expect(readlinkSync(target)).toBe(foreignDir)
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })

  it("leaves a dangling symlink untouched as foreign-symlink with a warn diagnostic", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const missingTarget = join(root, "does-not-exist")
    mkdirSync(cliDir, { recursive: true, mode: 0o700 })

    const target = join(cliDir, "conversations")
    symlinkSync(missingTarget, target, "dir")

    const { events, onDiagnostic } = captureDiagnostics()
    const result = ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({
      linked: false,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "foreign-symlink",
    })
    expect(lstatSync(target).isSymbolicLink()).toBe(true)
    expect(readlinkSync(target)).toBe(missingTarget)
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })

  it("fails open without data loss when conversations/ contains an unexpected subdirectory", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const legacyDir = join(geminiRoot, "antigravity-cli", "conversations")
    const nestedDir = join(legacyDir, "unexpected-sub")
    mkdirSync(nestedDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(legacyDir, "keep.db"), "keep-me")
    writeFileSync(join(nestedDir, "inner.db"), "inner-data")

    const { events, onDiagnostic } = captureDiagnostics()
    const result = ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({
      linked: false,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "error",
    })
    expect(lstatSync(legacyDir).isDirectory()).toBe(true)
    expect(lstatSync(legacyDir).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(legacyDir, "keep.db"), "utf-8")).toBe("keep-me")
    expect(readFileSync(join(nestedDir, "inner.db"), "utf-8")).toBe("inner-data")
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })

  it("fails open when conversations is an existing regular file", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    mkdirSync(cliDir, { recursive: true, mode: 0o700 })

    const target = join(cliDir, "conversations")
    writeFileSync(target, "not-a-directory")

    const { events, onDiagnostic } = captureDiagnostics()
    const result = ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({
      linked: false,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "error",
    })
    expect(lstatSync(target).isFile()).toBe(true)
    expect(readFileSync(target, "utf-8")).toBe("not-a-directory")
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })

  it("returns already-linked without mutating anything when conversations/ is the shared directory itself", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const sharedConversationsDir = join(geminiRoot, "antigravity-cli", "conversations")
    mkdirSync(sharedConversationsDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(sharedConversationsDir, "conv-1.db"), "db-content")

    const result = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })

    expect(result).toEqual({
      linked: true,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "already-linked",
    })
    expect(lstatSync(sharedConversationsDir).isDirectory()).toBe(true)
    expect(lstatSync(sharedConversationsDir).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(sharedConversationsDir, "conv-1.db"), "utf-8")).toBe("db-content")
    expect(existsSync(join(geminiRoot, "antigravity-cli", "conversations.conflict-backup"))).toBe(false)
  })

  it("detects a self-alias reached through a symlinked parent directory", () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const realConversations = join(cliDir, "conversations")
    mkdirSync(realConversations, { recursive: true, mode: 0o700 })
    writeFileSync(join(realConversations, "conv-1.db"), "db-content")
    const alias = join(root, "alias-to-cli")
    symlinkSync(cliDir, alias, "dir")
    const sharedConversationsDir = join(alias, "conversations")

    const result = ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })

    expect(result).toEqual({
      linked: true,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "already-linked",
    })
    expect(lstatSync(realConversations).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(realConversations, "conv-1.db"), "utf-8")).toBe("db-content")
  })

  it.each(["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"])(
    "falls back to copyFileSync(COPYFILE_EXCL) + unlinkSync when linkSync throws %s",
    async (code) => {
      const root = makeRoot()
      const geminiRoot = join(root, "profile", ".gemini")
      const sharedConversationsDir = join(root, "state", "shared", "conversations")
      const legacyDir = join(geminiRoot, "antigravity-cli", "conversations")
      mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(legacyDir, "xdev.db"), "cross-device-data")

      const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")
      const linkSpy = vi.fn(() => {
        const err: NodeJS.ErrnoException = new Error(`${code}: link not supported`)
        err.code = code
        throw err
      })
      const copySpy = vi.fn((src: string, dst: string, mode?: number) =>
        actualFs.copyFileSync(src, dst, mode),
      )
      vi.doMock("node:fs", () => ({
        ...actualFs,
        linkSync: linkSpy,
        copyFileSync: copySpy,
      }))

      const mod = await import("./shared-conversations")
      const result = mod.ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })

      expect(linkSpy).toHaveBeenCalledTimes(1)
      expect(copySpy).toHaveBeenCalledTimes(1)
      expect(copySpy.mock.calls[0]?.[2]).toBe(actualFs.constants.COPYFILE_EXCL)
      expect(result).toEqual({ linked: true, migratedFiles: 1, conflictFiles: 0 })
      expect(lstatSync(legacyDir).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(sharedConversationsDir, "xdev.db"), "utf-8")).toBe("cross-device-data")
    },
  )

  it("routes to conversations.conflict-backup on a raced EEXIST and suffixes a colliding backup name", async () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const cliDir = join(geminiRoot, "antigravity-cli")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const legacyDir = join(cliDir, "conversations")
    const conflictBackupDir = join(cliDir, "conversations.conflict-backup")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(legacyDir, "race.db"), "raced-source")

    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")
    const linkCalls: string[] = []
    // Simulates a concurrent writer: the first two link attempts (shared dst,
    // then the unsuffixed backup name) lose the race with EEXIST even though
    // neither path existed when the plan was made.
    const linkSpy = vi.fn((src: string, dst: string) => {
      linkCalls.push(dst)
      if (linkCalls.length <= 2) {
        const err: NodeJS.ErrnoException = new Error("EEXIST: file already exists")
        err.code = "EEXIST"
        throw err
      }
      actualFs.linkSync(src, dst)
    })
    vi.doMock("node:fs", () => ({ ...actualFs, linkSync: linkSpy }))

    const mod = await import("./shared-conversations")
    const result = mod.ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir })

    expect(result).toEqual({ linked: true, migratedFiles: 0, conflictFiles: 1 })
    expect(linkCalls[0]).toBe(join(sharedConversationsDir, "race.db"))
    expect(linkCalls[1]).toBe(join(conflictBackupDir, "race.db"))
    expect(linkCalls[2]).not.toBe(linkCalls[1])
    expect(linkCalls[2]?.startsWith(join(conflictBackupDir, "race.db."))).toBe(true)
    expect(existsSync(join(sharedConversationsDir, "race.db"))).toBe(false)
    expect(existsSync(join(conflictBackupDir, "race.db"))).toBe(false)
    expect(readFileSync(linkCalls[2] ?? "", "utf-8")).toBe("raced-source")
    expect(existsSync(join(legacyDir, "race.db"))).toBe(false)
    expect(lstatSync(legacyDir).isSymbolicLink()).toBe(true)
  })

  it("keeps both files and fails open when unlinkSync fails after the link succeeded", async () => {
    const root = makeRoot()
    const geminiRoot = join(root, "profile", ".gemini")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const legacyDir = join(geminiRoot, "antigravity-cli", "conversations")
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(legacyDir, "keep.db"), "keep-both")

    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs")
    const unlinkSpy = vi.fn(() => {
      const err: NodeJS.ErrnoException = new Error("EACCES: permission denied")
      err.code = "EACCES"
      throw err
    })
    vi.doMock("node:fs", () => ({ ...actualFs, unlinkSync: unlinkSpy }))

    const { events, onDiagnostic } = captureDiagnostics()
    const mod = await import("./shared-conversations")
    const result = mod.ensureSharedConversationsLink({
      geminiRoot,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({ linked: false, migratedFiles: 0, conflictFiles: 0, reason: "error" })
    expect(readFileSync(join(legacyDir, "keep.db"), "utf-8")).toBe("keep-both")
    expect(readFileSync(join(sharedConversationsDir, "keep.db"), "utf-8")).toBe("keep-both")
    expect(lstatSync(legacyDir).isDirectory()).toBe(true)
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })

  it("fails open and emits a warn diagnostic on unexpected filesystem errors", () => {
    const root = makeRoot()
    const blockerFile = join(root, "not-a-dir")
    writeFileSync(blockerFile, "blocker")
    const sharedConversationsDir = join(root, "state", "shared", "conversations")
    const { events, onDiagnostic } = captureDiagnostics()

    const result = ensureSharedConversationsLink({
      geminiRoot: blockerFile,
      sharedConversationsDir,
      onDiagnostic,
    })

    expect(result).toEqual({
      linked: false,
      migratedFiles: 0,
      conflictFiles: 0,
      reason: "error",
    })
    expect(events.some((event) => event.level === "warn")).toBe(true)
  })
})
