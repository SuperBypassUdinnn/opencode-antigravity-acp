// Purpose: Profile-scoped agy auth service that checks signed-in status and runs interactive login via agy login under the profile child environment.
// Data & Logic Flow: status/login resolve the profile, build a profile-scoped env, run agy login [--status], recheck status after login, and return a manual HOME-quoted command on failure.
// Key Components: AgyAuthService, AgyAuthServiceDeps, createAgyAuthService, profileEnv, manualLoginCommand

/**
 * Profile-scoped agy auth: signed-in status and interactive login via
 * `agy login --status` and `agy login` under the profile child environment.
 *
 * Credentials remain owned by agy and scoped to `$HOME`. The service never
 * persists or returns raw identity output -- status returns only signed-in
 * state plus a generic message, and login returns an ok/message plus the exact
 * manual `HOME=<quoted path> agy login --no-browser` command as the degraded
 * fallback. A profile that is signed out surfaces the auth-required path so
 * Tasks 13/14 can show the login UI; it never silently retries mid-turn.
 */

import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { runCommand, type CommandResult } from "./command-runner"
import type { ProfileInfo } from "./service"

export interface AgyAuthService {
  status(profileID: string): Promise<{ signedIn: boolean; message: string }>
  login(profileID: string): Promise<{ ok: boolean; message: string; manualCommand?: string }>
}

export interface AgyAuthServiceDeps {
  getProfile(profileID: string): Promise<ProfileInfo>
  run: typeof runCommand
  agyPath: string
  loginTimeoutMs?: number
}

const DEFAULT_LOGIN_TIMEOUT_MS = 60_000

export function createAgyAuthService(deps: AgyAuthServiceDeps): AgyAuthService {
  const getProfile = deps.getProfile
  const run = deps.run
  const agyPath = deps.agyPath
  const loginTimeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS

  return {
    async status(profileID: string): Promise<{ signedIn: boolean; message: string }> {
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
      return {
        signedIn,
        message: signedIn ? "signed in" : "not signed in",
      }
    },

    async login(profileID: string): Promise<{ ok: boolean; message: string; manualCommand?: string }> {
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
    },
  }
}

function profileEnv(profile: ProfileInfo): NodeJS.ProcessEnv {
  const env = buildProfileEnvironment({
    baseEnv: process.env,
    profileHome: profile.home,
    blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    isDefaultHome: profile.builtin,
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
