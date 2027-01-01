// Purpose: Fail-open desktop launcher helpers for opening http(s) URLs in a browser and copying text to the system clipboard without logging sensitive content.
// Data & Logic Flow: resolveBrowserOpenCommand validates URL schemes and picks the OS opener; openUrlInBrowser spawns it detached and unref'd. resolveClipboardCommands orders OS clipboard tools (preferring wl-copy when WAYLAND_DISPLAY is set); copyTextToClipboard pipes text synchronously until one exits 0.
// Key Components: BrowserOpenDeps, resolveBrowserOpenCommand, openUrlInBrowser, ClipboardDeps, resolveClipboardCommands, copyTextToClipboard

import { spawn, spawnSync } from "node:child_process"

export interface BrowserOpenDeps {
  platform?: NodeJS.Platform
  spawnFn?: typeof spawn
}

export interface DesktopCommand {
  command: string
  args: string[]
}

export interface ClipboardDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawnSyncFn?: typeof spawnSync
}

const CLIPBOARD_TIMEOUT_MS = 2000

/** Validates that a URL uses http or https and returns the OS browser opener command. */
export function resolveBrowserOpenCommand(
  url: string,
  platform: NodeJS.Platform,
): DesktopCommand | undefined {
  const trimmed = url.trim()
  if (trimmed === "") return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    // Malformed URL rejected before spawning any OS command.
    return undefined
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
  if (platform === "darwin") return { command: "open", args: [trimmed] }
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", trimmed] }
  return { command: "xdg-open", args: [trimmed] }
}

/** Launches an http(s) URL in the default browser detached and fail-open; never logs the URL. */
export function openUrlInBrowser(url: string, deps?: BrowserOpenDeps): boolean {
  const target = resolveBrowserOpenCommand(url, deps?.platform ?? process.platform)
  if (target === undefined) return false
  const spawnImpl = deps?.spawnFn ?? spawn
  try {
    const child = spawnImpl(target.command, target.args, {
      detached: true,
      stdio: "ignore",
    })
    child.on("error", () => {
      // Fail-open: desktop opener may be absent in headless environments.
    })
    child.unref?.()
    return true
  } catch {
    // Fail-open: synchronous spawn failure returns false without throwing.
    return false
  }
}

/** Returns ordered clipboard write commands for the given platform and environment. */
export function resolveClipboardCommands(
  platform: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): ReadonlyArray<DesktopCommand> {
  if (platform === "darwin") return [{ command: "pbcopy", args: [] }]
  if (platform === "win32") return [{ command: "clip", args: [] }]
  const wlCopy: DesktopCommand = { command: "wl-copy", args: [] }
  const xclip: DesktopCommand = { command: "xclip", args: ["-selection", "clipboard"] }
  const xsel: DesktopCommand = { command: "xsel", args: ["--clipboard", "--input"] }
  const hasWayland = typeof env?.WAYLAND_DISPLAY === "string" && env.WAYLAND_DISPLAY.trim().length > 0
  return hasWayland ? [wlCopy, xclip, xsel] : [xclip, xsel, wlCopy]
}

/** Copies non-empty text to the system clipboard using fallback tools; never logs the text. */
export function copyTextToClipboard(text: string, deps?: ClipboardDeps): boolean {
  if (text === "") return false
  const platform = deps?.platform ?? process.platform
  const env = deps?.env ?? process.env
  const spawnSyncImpl = deps?.spawnSyncFn ?? spawnSync
  const commands = resolveClipboardCommands(platform, env)
  for (const { command, args } of commands) {
    try {
      const result = spawnSyncImpl(command, args, {
        input: text,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: CLIPBOARD_TIMEOUT_MS,
      })
      if (result.status === 0) return true
    } catch {
      // Fail-open: proceed to the next clipboard candidate.
    }
  }
  return false
}
