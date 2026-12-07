import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Enforcement-incident log: one JSONL line per Google-side account
 * enforcement event (TOS disable, verification challenge, license bench).
 * Rotation debug logs answer "what did the plugin do"; this file answers
 * "what did Google do to which account, when", which is the question a
 * pool-wide escalation incident needs answered after the fact.
 */

export interface PluginIncidentOptions {
  /** Override the log directory (tests). Defaults to the plugin log dir. */
  dir?: string;
  /** Override the timestamp (tests). */
  now?: Date;
}

function defaultIncidentDir(): string {
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "opencode", "antigravity-logs");
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdgConfig, "opencode", "antigravity-logs");
}

/** Monthly JSONL file name so a year of incidents stays greppable per file. */
export function incidentLogPath(dir: string = defaultIncidentDir(), now: Date = new Date()): string {
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return join(dir, `incidents-${month}.jsonl`);
}

/**
 * Append one incident record. Fire-and-forget by design: an incident log
 * write must never break the request path that reported the incident.
 */
export function logPluginIncident(event: string, fields: Record<string, unknown> = {}, options: PluginIncidentOptions = {}): void {
  try {
    const dir = options.dir ?? defaultIncidentDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ ts: (options.now ?? new Date()).toISOString(), event, ...fields });
    appendFileSync(incidentLogPath(dir, options.now), `${line}\n`, { encoding: "utf-8", mode: 0o600 });
  } catch (error: unknown) {
    // Non-critical: the incident already reached the debug log and the TUI
    // toast, so an unwritable directory must not fail the request handling.
    void error;
  }
}
