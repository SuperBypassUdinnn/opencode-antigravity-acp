// Purpose: On-demand, cached quota advisory for a profile via agy usage --json, parsed from structured buckets or a defensive text fallback, never polled.
// Data & Logic Flow: QuotaService.get coalesces concurrent fetches, returns a cached ParsedQuota within the 60s TTL, or runs agy usage --json in an isolated temporary HOME exposing only profile credential state so agy does not bootstrap MCP servers, parses structured buckets first then text, and returns an error shape on failure.
// Key Components: QuotaService, parseAgyUsageJson, QuotaBucket, ParsedQuota, QUOTA_CACHE_TTL_MS, QUOTA_COMMAND_TIMEOUT_MS, prepareIsolatedQuotaHome

/**
 * On-demand, cached quota advisory for a profile via `agy usage --json`.
 *
 * Quota is fetched only when explicitly requested, cached for exactly
 * QUOTA_CACHE_TTL_MS (60 seconds) using an injected clock, and never polled in
 * the background (no setInterval, no background task). The structured
 * `command.data.groups[].buckets[]` payload is parsed first and always wins
 * over a defensive text fallback from the top-level `response` field; when
 * neither is usable an error shape is returned, never a throw. No raw login
 * identity is returned or persisted -- only bucket summaries.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { runCommand, type CommandResult } from "./command-runner"
import { isDefaultHomeProfile, type ProfileInfo } from "./service"

const QUOTA_CACHE_TTL_MS = 60_000
const QUOTA_COMMAND_TIMEOUT_MS = 30_000

type IsolatedQuotaHome = {
  home: string
  env: NodeJS.ProcessEnv
  cleanup(): void
}

/**
 * Build a minimal temporary HOME for `agy usage --json`. Only the profile's
 * credential/state entries are symlinked in; `.gemini/config` (including the
 * globally mirrored `mcp_config.json`) is intentionally absent so the usage
 * command does not spawn every configured MCP server (gopls, docker, genoffice,
 * and so on) on each quota refresh, and `antigravity-cli/plugin_data` is
 * intentionally excluded so `agy`'s startup orphan-data cleanup
 * (`plugin_data.go`) never deletes `policy-enforcer`, `deid-adapter`, or
 * `subagent-reporter` state files when `config/plugins` is absent.
 */
function prepareIsolatedQuotaHome(profile: ProfileInfo): IsolatedQuotaHome {
  const home = mkdtempSync(join(tmpdir(), "opencode-antigravity-provider-quota-"))
  const cleanup = (): void => {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch (error) {
      // Best-effort cleanup; a stale temp dir must never mask quota results.
      void error
    }
  }
  try {
    const geminiDir = join(home, ".gemini")
    mkdirSync(geminiDir, { recursive: true, mode: 0o700 })
    const sourceStateDir = join(profile.home, ".gemini", "antigravity-cli")
    if (existsSync(sourceStateDir)) {
      const targetStateDir = join(geminiDir, "antigravity-cli")
      mkdirSync(targetStateDir, { recursive: true, mode: 0o700 })
      for (const entry of readdirSync(sourceStateDir)) {
        if (entry === "plugin_data") continue
        symlinkSync(join(sourceStateDir, entry), join(targetStateDir, entry))
      }
    }
    const sourceConfigDir = join(profile.home, ".config", "antigravity")
    if (existsSync(sourceConfigDir)) {
      const configDir = join(home, ".config")
      mkdirSync(configDir, { recursive: true, mode: 0o700 })
      symlinkSync(sourceConfigDir, join(configDir, "antigravity"), "dir")
    }
    const env = buildProfileEnvironment({
      baseEnv: process.env,
      profileHome: home,
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
      isDefaultHome: isDefaultHomeProfile(profile),
    })
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "true"
    // Pin file-token storage for derived (non-default-home) profiles and
    // explicitly drop any host-inherited value for default-home (legacy)
    // profiles so the isolated quota child never picks up the host's OS
    // credential manager through AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
    if (isDefaultHomeProfile(profile)) {
      delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    } else {
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true"
    }
    return { home, env, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

export interface QuotaBucket {
  label: string
  /** Model group the bucket belongs to (e.g. `Gemini Models`, `Claude and GPT
   * models`); undefined when the payload does not name a group. */
  group?: string
  window?: string
  remainingPercent?: number
  resetsAt?: string
}

export interface ParsedQuota {
  buckets: QuotaBucket[]
  source: "structured" | "text"
}

type ParseOk = { ok: true; value: ParsedQuota }
type ParseErr = { ok: false; error: string }
type ParseResult = ParseOk | ParseErr

export function parseAgyUsageJson(stdout: string): ParseResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    parsed = undefined
  }

  const structured = extractStructuredBuckets(parsed)
  if (structured.length > 0) {
    return { ok: true, value: { buckets: structured, source: "structured" } }
  }

  const text = extractResponseText(parsed)
  if (text !== undefined) {
    const textBuckets = parseTextBuckets(text)
    if (textBuckets.length > 0) {
      return { ok: true, value: { buckets: textBuckets, source: "text" } }
    }
  }

  return { ok: false, error: "unable to parse agy usage output" }
}

function extractStructuredBuckets(parsed: unknown): QuotaBucket[] {
  const command =
    parsed !== null && typeof parsed === "object" && typeof (parsed as { command?: unknown }).command === "object"
      ? (parsed as { command: unknown }).command
      : undefined
  const data =
    command !== null && typeof command === "object" && typeof (command as { data?: unknown }).data === "object"
      ? (command as { data: unknown }).data
      : undefined
  const groups =
    data !== null && typeof data === "object" && Array.isArray((data as { groups?: unknown }).groups)
      ? (data as { groups: unknown[] }).groups
      : undefined
  if (!groups) return []

  const buckets: QuotaBucket[] = []
  for (const group of groups) {
    if (group === null || typeof group !== "object" || !Array.isArray((group as { buckets?: unknown }).buckets)) {
      continue
    }
    const groupRecord = group as Record<string, unknown>
    const groupName =
      typeof groupRecord.name === "string" && groupRecord.name !== "" ? groupRecord.name : undefined
    for (const bucket of groupRecord.buckets as unknown[]) {
      if (bucket === null || typeof bucket !== "object") continue
      const b = bucket as Record<string, unknown>
      // agy 1.6.x names buckets `name` (with `label: null`); older payloads
      // used `label`. Prefer an explicit non-empty label, then the name.
      const label =
        typeof b.label === "string" && b.label !== ""
          ? b.label
          : typeof b.name === "string" && b.name !== ""
            ? b.name
            : undefined
      const remaining_fraction = b.remaining_fraction
      const remainingPercent =
        typeof remaining_fraction === "number" ? Math.round(remaining_fraction * 10_000) / 100 : undefined
      const resetsAt = typeof b.reset_time === "string" ? b.reset_time : undefined
      const window = typeof b.window === "string" ? b.window : undefined
      buckets.push({ label: label ?? "bucket", group: groupName, window, remainingPercent, resetsAt })
    }
  }
  return buckets
}

function extractResponseText(parsed: unknown): string | undefined {
  if (parsed === null || typeof parsed !== "object") return undefined
  const response = (parsed as { response?: unknown }).response
  return typeof response === "string" ? response : undefined
}

/**
 * Defensive text fallback. Expects lines such as
 * `5-hour bucket: 60% remaining, resets at 2026-12-20T14:00:00Z`.
 */
const TEXT_BUCKET = /^([^:\n]+?):\s*(\d+(?:\.\d+)?)\s*%[^\n]*(?:resets?\s+at\s+(\S+))?/im

function parseTextBuckets(text: string): QuotaBucket[] {
  const buckets: QuotaBucket[] = []
  const lines = text.split("\n")
  for (const line of lines) {
    const match = line.match(TEXT_BUCKET)
    if (!match) continue
    const label = (match[1] ?? "bucket").trim()
    const remainingPercent = Math.round(Number(match[2] ?? "0") * 100) / 100
    const resetsAt = match[3] ?? undefined
    buckets.push({ label, remainingPercent, resetsAt })
  }
  return buckets
}

export interface QuotaServiceDeps {
  getProfile(profileID: string): Promise<ProfileInfo>
  run: typeof runCommand
  agyPath: string
  now?: () => number
}

type CacheEntry = { value: ParsedQuota; fetchedAt: number }

type GetOk = { ok: true; profileID: string; quota: ParsedQuota; fetchedAt: number }
type GetErr = { ok: false; profileID: string; error: string; fetchedAt: number }

export class QuotaService {
  private readonly caches = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<GetOk | GetErr>>()
  private readonly getProfile: QuotaServiceDeps["getProfile"]
  private readonly run: QuotaServiceDeps["run"]
  private readonly agyPath: string
  private readonly now: () => number

  constructor(deps: QuotaServiceDeps) {
    this.getProfile = deps.getProfile
    this.run = deps.run
    this.agyPath = deps.agyPath
    this.now = deps.now ?? (() => Date.now())
  }

  async get(
    profileID: string,
    options: { force?: boolean; cacheOnly?: boolean } = {},
  ): Promise<GetOk | GetErr> {
    const now = this.now()
    const entry = this.caches.get(profileID)
    if (options.cacheOnly === true) {
      if (entry !== undefined) {
        return { ok: true, profileID, quota: entry.value, fetchedAt: entry.fetchedAt }
      }
      return { ok: false, profileID, error: "not cached", fetchedAt: 0 }
    }

    if (entry !== undefined && options.force !== true && now - entry.fetchedAt < QUOTA_CACHE_TTL_MS) {
      return { ok: true, profileID, quota: entry.value, fetchedAt: entry.fetchedAt }
    }

    const existing = this.inFlight.get(profileID)
    if (existing !== undefined) {
      return existing
    }

    const promise = this.fetchProfileQuota(profileID, now)
    this.inFlight.set(profileID, promise)
    const clearInFlight = (): void => {
      if (this.inFlight.get(profileID) === promise) {
        this.inFlight.delete(profileID)
      }
    }
    void promise.then(clearInFlight, clearInFlight)
    return promise
  }

  private async fetchProfileQuota(profileID: string, now: number): Promise<GetOk | GetErr> {
    let profile: ProfileInfo
    try {
      profile = await this.getProfile(profileID)
    } catch (err) {
      return {
        ok: false,
        profileID,
        error: `failed to resolve profile ${profileID}: ${err instanceof Error ? err.message : String(err)}`,
        fetchedAt: now,
      }
    }

    let isolated: IsolatedQuotaHome
    try {
      isolated = prepareIsolatedQuotaHome(profile)
    } catch (err) {
      return {
        ok: false,
        profileID,
        error: `failed to prepare quota environment: ${err instanceof Error ? err.message : String(err)}`,
        fetchedAt: now,
      }
    }

    let result: CommandResult
    try {
      result = await this.run({
        command: this.agyPath,
        args: ["usage", "--json"],
        cwd: isolated.home,
        env: isolated.env,
        timeoutMs: QUOTA_COMMAND_TIMEOUT_MS,
      })
    } catch (err) {
      return {
        ok: false,
        profileID,
        error: `agy usage failed: ${err instanceof Error ? err.message : String(err)}`,
        fetchedAt: now,
      }
    } finally {
      isolated.cleanup()
    }

    if (result.code !== 0) {
      return {
        ok: false,
        profileID,
        error: result.stderr || `agy usage exited with code ${result.code}`,
        fetchedAt: now,
      }
    }

    const parsed = parseAgyUsageJson(result.stdout)
    if (!parsed.ok) {
      return { ok: false, profileID, error: parsed.error, fetchedAt: now }
    }

    const fetchedAt = this.now()
    this.caches.set(profileID, { value: parsed.value, fetchedAt })
    return { ok: true, profileID, quota: parsed.value, fetchedAt }
  }

  invalidate(profileID?: string): void {
    if (profileID === undefined) {
      this.caches.clear()
    } else {
      this.caches.delete(profileID)
    }
  }
}
