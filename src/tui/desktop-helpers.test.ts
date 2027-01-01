// Purpose: Unit tests for src/tui/desktop-helpers.ts covering URL scheme validation, platform command resolution, detached browser launch, and clipboard fallback chains.
// Data & Logic Flow: vitest calls resolveBrowserOpenCommand, openUrlInBrowser, resolveClipboardCommands, and copyTextToClipboard with injected spawn/spawnSync stubs and asserts command arguments and fail-open booleans.
// Key Components: resolveBrowserOpenCommand, openUrlInBrowser, resolveClipboardCommands, copyTextToClipboard

import { describe, expect, it, vi } from "vitest"

import {
  copyTextToClipboard,
  openUrlInBrowser,
  resolveBrowserOpenCommand,
  resolveClipboardCommands,
} from "./desktop-helpers"

describe("resolveBrowserOpenCommand", () => {
  it("allows http and https URLs across platforms", () => {
    expect(resolveBrowserOpenCommand("https://accounts.google.com/o/oauth2/auth?x=1", "darwin")).toEqual({
      command: "open",
      args: ["https://accounts.google.com/o/oauth2/auth?x=1"],
    })
    expect(resolveBrowserOpenCommand("http://127.0.0.1:4123/callback", "win32")).toEqual({
      command: "cmd",
      args: ["/c", "start", "", "http://127.0.0.1:4123/callback"],
    })
    expect(resolveBrowserOpenCommand("https://example.com/verify", "linux")).toEqual({
      command: "xdg-open",
      args: ["https://example.com/verify"],
    })
    expect(resolveBrowserOpenCommand("https://example.com/verify", "freebsd")).toEqual({
      command: "xdg-open",
      args: ["https://example.com/verify"],
    })
  })

  it("rejects non-http(s), empty, and malformed URLs", () => {
    expect(resolveBrowserOpenCommand("javascript:alert(1)", "linux")).toBeUndefined()
    expect(resolveBrowserOpenCommand("file:///etc/passwd", "linux")).toBeUndefined()
    expect(resolveBrowserOpenCommand("ftp://example.com/file", "darwin")).toBeUndefined()
    expect(resolveBrowserOpenCommand("data:text/html,<script>", "win32")).toBeUndefined()
    expect(resolveBrowserOpenCommand("", "linux")).toBeUndefined()
    expect(resolveBrowserOpenCommand("   ", "linux")).toBeUndefined()
    expect(resolveBrowserOpenCommand("not a url", "linux")).toBeUndefined()
  })
})

describe("openUrlInBrowser", () => {
  it("returns false without spawning for invalid URLs", () => {
    const spawnFn = vi.fn()
    expect(openUrlInBrowser("javascript:alert(1)", { platform: "linux", spawnFn })).toBe(false)
    expect(openUrlInBrowser("file:///tmp/test.html", { platform: "darwin", spawnFn })).toBe(false)
    expect(openUrlInBrowser("", { platform: "win32", spawnFn })).toBe(false)
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it("spawns detached with stdio ignore, error listener, and unref", () => {
    const on = vi.fn()
    const unref = vi.fn()
    const spawnFn = vi.fn().mockReturnValue({ on, unref })

    const ok = openUrlInBrowser("https://example.com/auth", { platform: "linux", spawnFn })

    expect(ok).toBe(true)
    expect(spawnFn).toHaveBeenCalledWith("xdg-open", ["https://example.com/auth"], {
      detached: true,
      stdio: "ignore",
    })
    expect(on).toHaveBeenCalledWith("error", expect.any(Function))
    const errorHandler = on.mock.calls[0]?.[1] as ((err: Error) => void) | undefined
    expect(() => errorHandler?.(new Error("ENOENT"))).not.toThrow()
    expect(unref).toHaveBeenCalledTimes(1)
  })

  it("fails open and returns false when spawn throws synchronously", () => {
    const spawnFn = vi.fn().mockImplementation(() => {
      throw new Error("spawn failed")
    })
    expect(openUrlInBrowser("https://example.com/auth", { platform: "darwin", spawnFn })).toBe(false)
  })
})

describe("resolveClipboardCommands", () => {
  it("selects platform defaults for darwin and win32", () => {
    expect(resolveClipboardCommands("darwin")).toEqual([{ command: "pbcopy", args: [] }])
    expect(resolveClipboardCommands("win32")).toEqual([{ command: "clip", args: [] }])
  })

  it("prioritizes wl-copy when WAYLAND_DISPLAY is non-empty on linux", () => {
    expect(resolveClipboardCommands("linux", { WAYLAND_DISPLAY: "wayland-0" })).toEqual([
      { command: "wl-copy", args: [] },
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
    ])
  })

  it("prioritizes xclip and xsel when WAYLAND_DISPLAY is absent or empty on linux", () => {
    const expected = [
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
      { command: "wl-copy", args: [] },
    ]
    expect(resolveClipboardCommands("linux", {})).toEqual(expected)
    expect(resolveClipboardCommands("linux", { WAYLAND_DISPLAY: "" })).toEqual(expected)
    expect(resolveClipboardCommands("linux")).toEqual(expected)
  })
})

describe("copyTextToClipboard", () => {
  it("rejects empty strings without spawning", () => {
    const spawnSyncFn = vi.fn()
    expect(copyTextToClipboard("", { platform: "linux", spawnSyncFn })).toBe(false)
    expect(spawnSyncFn).not.toHaveBeenCalled()
  })

  it("returns true on the first command that exits with status 0", () => {
    const spawnSyncFn = vi.fn()
      .mockReturnValueOnce({ status: null, error: new Error("ENOENT") })
      .mockReturnValueOnce({ status: 0 })

    const ok = copyTextToClipboard("https://example.com/oauth", {
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      spawnSyncFn,
    })

    expect(ok).toBe(true)
    expect(spawnSyncFn).toHaveBeenCalledTimes(2)
    expect(spawnSyncFn).toHaveBeenNthCalledWith(1, "wl-copy", [], {
      input: "https://example.com/oauth",
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 2000,
    })
    expect(spawnSyncFn).toHaveBeenNthCalledWith(2, "xclip", ["-selection", "clipboard"], {
      input: "https://example.com/oauth",
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 2000,
    })
  })

  it("continues after synchronous spawnSync errors and returns false if all fail", () => {
    const spawnSyncFn = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("boom")
      })
      .mockReturnValueOnce({ status: 1 })
      .mockReturnValueOnce({ status: null })

    const ok = copyTextToClipboard("secret-value", {
      platform: "linux",
      env: {},
      spawnSyncFn,
    })

    expect(ok).toBe(false)
    expect(spawnSyncFn).toHaveBeenCalledTimes(3)
  })
})
