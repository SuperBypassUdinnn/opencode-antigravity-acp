/**
 * Structured Logger for Antigravity Plugin
 *
 * Logging behavior:
 * - debug controls console output only
 * - OPENCODE_ANTIGRAVITY_CONSOLE_LOG=1 → console output
 * - warn and error entries are always appended to a JSONL diagnostics file
 *   once `configureFileSink` has wired a directory, so production incidents
 *   stay diagnosable when console and TUI logging are both disabled
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

type LogLevel = "debug" | "info" | "warn" | "error";

const ENV_CONSOLE_LOG = "OPENCODE_ANTIGRAVITY_CONSOLE_LOG";

export interface Logger {
  debug(message: string, extra?: Record<string, unknown>): void;
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

let _client: { app?: { log?: (input: unknown) => Promise<void> } } | null = null;

// Append target of the always-on diagnostics sink. Undefined until
// `configureFileSink` succeeds; a failed configuration keeps the sink
// disabled and logging stays console/TUI-only.
let sinkPath: string | undefined;

/**
 * Wire the persistent diagnostics sink. Each call re-targets the sink; a
 * directory that cannot be created disables it instead of throwing, because
 * logging must never break the caller.
 */
export function configureFileSink(directory: string): void {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    sinkPath = join(directory, "diagnostics.log")
    // appendFileSync applies 0o600 only at creation; re-assert the mode on a
    // pre-existing file so the diagnostics log never widens its permissions.
    if (existsSync(sinkPath)) {
      chmodSync(sinkPath, 0o600)
    }
  } catch {
    sinkPath = undefined
  }
}

function isDebugTuiEnabled(): boolean {
  return false
}

function isTruthyFlag(value: unknown): boolean {
  return value === "1" || value === "true" || value === true
}

function writeConsoleLog(level: LogLevel, ...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console[level](...args)
}

// Append one warn/error entry to the diagnostics file. Best effort only: a
// failed append is dropped and never surfaced as an error to the caller.
function appendSink(level: LogLevel, service: string, message: string, extra?: Record<string, unknown>): void {
  if (sinkPath === undefined) {
    return
  }
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service,
    message,
    ...(extra !== undefined ? { extra } : {}),
  }
  try {
    appendFileSync(sinkPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 })
  } catch {
    // Swallowed: the sink must never break the caller.
  }
}

/**
 * Create a logger instance for a specific module.
 *
 * @param module - The module name (e.g., "v2", "acp")
 * @returns Logger instance with debug, info, warn, error methods
 */
export function createLogger(module: string): Logger {
  const service = `antigravity.${module}`

  const log = (level: LogLevel, message: string, extra?: Record<string, unknown>): void => {
    // TUI logging: controlled only by debug_tui policy
    if (isDebugTuiEnabled()) {
      const app = _client?.app
      if (app && typeof app.log === "function") {
        app
          .log({
            body: { service, level, message, extra },
          })
          .catch(() => {
            // Silently ignore logging errors
          })
      }
    }

    // Console fallback: when env var is set (independent of debug flags)
    if (isTruthyFlag(process.env[ENV_CONSOLE_LOG])) {
      const prefix = `[${service}]`
      const args = extra ? [prefix, message, extra] : [prefix, message]
      writeConsoleLog(level, ...args)
    }

    // Always-on diagnostics sink: production incidents stay diagnosable even
    // when console and TUI logging are both disabled.
    if (level === "warn" || level === "error") {
      appendSink(level, service, message, extra)
    }
  }

  return {
    debug: (message, extra) => log("debug", message, extra),
    info: (message, extra) => log("info", message, extra),
    warn: (message, extra) => log("warn", message, extra),
    error: (message, extra) => log("error", message, extra),
  }
}
