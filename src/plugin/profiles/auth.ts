// Purpose: Profile-scoped agy auth service that checks signed-in status (with an in-memory TTL cache and parsed account email) and runs interactive login via agy login under the profile child environment.
// Data & Logic Flow: status checks the in-memory TTL cache (unless forced), resolves the profile, runs agy login --status, parses accountEmail in memory only, and caches the result; invalidate clears one or all cached entries; login runs agy login, invalidates cached status, rechecks status, and returns a manual HOME-quoted command on failure.
// Key Components: AgyAuthService, AgyAuthServiceDeps, parseSignedInEmail, createAgyAuthService, profileEnv, manualLoginCommand

/**
 * Profile-scoped agy auth: signed-in status and interactive login via
 * `agy login --status` and `agy login` under the profile child environment.
 *
 * Credentials remain owned by agy and scoped to `$HOME`. Raw stdout/stderr and
 * parsed `accountEmail` are never logged or persisted -- `accountEmail` lives
 * strictly in memory for TUI display. Status results are cached in memory for
 * 30s by default (configurable via `statusCacheTtlMs`) and can be bypassed with
 * `{ force: true }` or cleared with `invalidate(profileID?)`. Login returns an
 * ok/message plus the exact manual `HOME=<quoted path> agy login --no-browser`
 * command as the degraded fallback.
 */

import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { runCommand, type CommandResult } from "./command-runner"
import { isDefaultHomeProfile, type ProfileInfo } from "./service"

type AgyAuthStatus = {
  signedIn: boolean
  message: string
  accountEmail?: string
}

export interface AgyAuthService {
  status(profileID: string, opts?: { force?: boolean }): Promise<{ signedIn: boolean; message: string; accountEmail?: string }>
  invalidate(profileID?: string): void
  login(profileID: string): Promise<{ ok: boolean; message: string; manualCommand?: string }>
}

export interface AgyAuthServiceDeps {
  getProfile(profileID: string): Promise<ProfileInfo>
  run: typeof runCommand
  agyPath: string
  loginTimeoutMs?: number
  now?: () => number
  statusCacheTtlMs?: number
  onEmailObserved?: (accountID: string, email: string) => void | Promise<void>
}

const DEFAULT_LOGIN_TIMEOUT_MS = 60_000
const DEFAULT_STATUS_CACHE_TTL_MS = 30_000
const SIGNED_IN_EMAIL_PATTERN = /\bSigned in as\s+([^\s()<>]+@[^\s()<>]+)/i

export function parseSignedInEmail(output: string): string | undefined {
  const match = SIGNED_IN_EMAIL_PATTERN.exec(output)
  const raw = match?.[1]
  if (raw === undefined) return undefined
  const cleaned = raw.replace(/[.,;:]+$/, "")
  return cleaned.length > 0 ? cleaned : undefined
}

export function createAgyAuthService(deps: AgyAuthServiceDeps): AgyAuthService {
  const getProfile = deps.getProfile
  const run = deps.run
  const agyPath = deps.agyPath
  const loginTimeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS
  const now = deps.now ?? Date.now
  const statusCacheTtlMs = deps.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS
  const statusCache = new Map<string, { value: AgyAuthStatus; expiresAt: number }>()

  const invalidate = (profileID?: string): void => {
    if (profileID === undefined) {
      statusCache.clear()
      return
    }
    statusCache.delete(profileID)
  }

  return {
    invalidate,

    async status(profileID: string, opts?: { force?: boolean }): Promise<AgyAuthStatus> {
      if (!opts?.force) {
        const cached = statusCache.get(profileID)
        if (cached !== undefined && now() < cached.expiresAt) {
          return cached.value
        }
      }

      let profile: ProfileInfo
      try {
        profile = await getProfile(profileID)
      } catch (err) {
        return {
          signedIn: false,
          message: `could not resolve profile ${profileID}`,
        }
      }
      const env = profileEnv(profile)
      let result: CommandResult
      try {
        result = await run({
          command: agyPath,
          args: ["login", "--status"],
          cwd: profile.home,
          env,
          timeoutMs: loginTimeoutMs,
        })
      } catch (err) {
        return {
          signedIn: false,
          message: `auth status check failed for profile ${profileID}`,
        }
      }
      const signedIn = result.code === 0
      const accountEmail = signedIn
        ? parseSignedInEmail(`${result.stdout}\n${result.stderr}`)
        : undefined
      if (signedIn && accountEmail !== undefined && accountEmail.trim().length > 0 && deps.onEmailObserved !== undefined) {
        try {
          const maybePromise = deps.onEmailObserved(profileID, accountEmail)
          if (maybePromise !== undefined && typeof maybePromise.catch === "function") {
            await maybePromise.catch(() => {
              // Best-effort observation hook: async failures must not fail status().
            })
          }
        } catch {
          // Best-effort observation hook: sync throws must not fail status().
        }
      }
      const value: AgyAuthStatus = {
        signedIn,
        message: signedIn ? "signed in" : "not signed in",
        ...(accountEmail !== undefined ? { accountEmail } : {}),
      }
      statusCache.set(profileID, { value, expiresAt: now() + statusCacheTtlMs })
      return value
    },

    async login(profileID: string): Promise<{ ok: boolean; message: string; manualCommand?: string }> {
      invalidate(profileID)
      try {
        let profile: ProfileInfo
        try {
          profile = await getProfile(profileID)
        } catch (err) {
          return {
            ok: false,
            message: `could not resolve profile ${profileID}`,
          }
        }
        const env = profileEnv(profile)
        let result: CommandResult
        try {
          result = await run({
            command: agyPath,
            args: ["login"],
            cwd: profile.home,
            env,
            timeoutMs: loginTimeoutMs,
          })
        } catch (err) {
          return {
            ok: false,
            message: `login failed for profile ${profileID}`,
            manualCommand: manualLoginCommand(profile.home),
          }
        }
        if (result.code !== 0) {
          return {
            ok: false,
            message: `login failed for profile ${profileID}; run the manual command to sign in`,
            manualCommand: manualLoginCommand(profile.home),
          }
        }

        // Recheck status after a successful login before reporting success.
        let statusResult: CommandResult
        try {
          statusResult = await run({
            command: agyPath,
            args: ["login", "--status"],
            cwd: profile.home,
            env,
            timeoutMs: loginTimeoutMs,
          })
        } catch {
          return {
            ok: false,
            message: `login completed but status check failed for profile ${profileID}`,
            manualCommand: manualLoginCommand(profile.home),
          }
        }
        if (statusResult.code !== 0) {
          return {
            ok: false,
            message: `login completed but profile ${profileID} is not yet signed in`,
            manualCommand: manualLoginCommand(profile.home),
          }
        }
        return { ok: true, message: `signed in to profile ${profileID}` }
      } finally {
        invalidate(profileID)
      }
    },
  }
}

function profileEnv(profile: ProfileInfo): NodeJS.ProcessEnv {
  const env = buildProfileEnvironment({
    baseEnv: process.env,
    profileHome: profile.home,
    blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    isDefaultHome: isDefaultHomeProfile(profile),
  })
  // AGY_CLI_DISABLE_AUTO_UPDATE is applied by AcpConnection at spawn for ACP
  // connections; auth commands set it here as well so `agy login` never
  // auto-updates under the profile environment.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true"
  return env
}

function manualLoginCommand(home: string): string {
  return `HOME="${quoteHome(home)}" agy login --no-browser`
}

function quoteHome(home: string): string {
  // The home path is quoted so paths with spaces render as a safe shell
  // argument. Identity is not logged here -- only the manual command template
  // is returned to the UI layer.
  return home
}
