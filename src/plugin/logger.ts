/**
 * Structured Logger for Antigravity Plugin
 *
 * Logging behavior:
 * - debug controls console output only
 * - OPENCODE_ANTIGRAVITY_CONSOLE_LOG=1 → console output
 */

type LogLevel = "debug" | "info" | "warn" | "error";

const ENV_CONSOLE_LOG = "OPENCODE_ANTIGRAVITY_CONSOLE_LOG";

export interface Logger {
  debug(message: string, extra?: Record<string, unknown>): void;
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

let _client: { app?: { log?: (input: unknown) => Promise<void> } } | null = null;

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

/**
 * Initialize the logger with the plugin client.
 * Must be called during plugin initialization to enable TUI logging.
 */
export function initLogger(client: { app?: { log?: (input: unknown) => Promise<void> } }): void {
  _client = client;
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
    // If neither TUI nor console logging is enabled, log is silently discarded
  }

  return {
    debug: (message, extra) => log("debug", message, extra),
    info: (message, extra) => log("info", message, extra),
    warn: (message, extra) => log("warn", message, extra),
    error: (message, extra) => log("error", message, extra),
  }
}
