// Purpose: Defines the antigravity.dashboard RPC (status, profiles, login, quota, settings, doctor) and registers handlers routing to backing services while never leaking tokens, identity, or backup contents.
// Data & Logic Flow: registerDashboardRpc wires methods to profiles/list/create/delete, router.selectSessionProfile, health, quota, auth, settings, and doctor; login stages hold one agy login child per stage/profile in pendingLogins and paste the code into the same child on complete, with timeouts and no respawn after expiry.
// Key Components: AntigravityDashboardRpc, registerDashboardRpc, DashboardRpcServices, PendingLogin, pendingLogins, startAgyLogin, loginFailure

/**
 * Dashboard RPC surface for opencode-antigravity-acp.
 *
 * Every method routes to its backing service with parsed input and returns an
 * error-shaped output that preserves messages without ever including tokens,
 * raw login identity, or backup contents. Refusals from the profile router
 * (replay-required / profile-not-found) pass through unchanged; there is no
 * silent fallback.
 *
 * `profileLoginPrimaryStart` / `profileLoginPrimaryComplete` run the primary
 * sign-in stage under the profile's own HOME: `agy login --no-browser` with
 * bounded output capture, sign-in URL extraction, pasted-code completion, and
 * `auth.status` verification. `profileLoginAuxiliaryStart` /
 * `profileLoginAuxiliaryComplete` run the auxiliary stage under the profile's
 * `aux-home` (created via `ensureAuxHome`) with `AGY_CLI_DISABLE_AUTO_UPDATE`,
 * sign-in URL extraction, pasted-code completion, and `auxLoginStatus`
 * verification. `loginFailure` builds `{ ok: false, message, manualCommand,
 * url? }` without inspecting ownership or removing any home.
 *
 * Start keeps the spawned `agy login --no-browser` child alive after
 * capturing the sign-in URL, and complete pastes the authorization code into
 * that same child's stdin. A fresh process can never exchange a code printed
 * by a different process, so one child per stage/profile ("<stage>:<profileID>")
 * is held in `pendingLogins` until completion or failure.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { z } from "zod"
import { Rpc } from "@opencode/schema/rpc"
import type { RpcHandlers } from "@opencode/plugin/promise/rpc"

import type { DoctorReport } from "./doctor"
import type { ProfileHealthService } from "./profiles/health"
import type { ProfileInfo } from "./profiles/service"
import type { ProfileRequestRouter, ProfileSelectResult } from "./profiles/router"
import type { QuotaService } from "./profiles/quota"
import type { AgyAuthService } from "./profiles/auth"
import type { SettingsService, SaveResult, MigrateResult } from "./settings-service"
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./profiles/dotfiles"
import { ensureAuxHome } from "./profiles/home"
import { runCommand, type CommandResult } from "./profiles/command-runner"

const LOGIN_OUTPUT_CAP = 64 * 1024
const LOGIN_START_TIMEOUT_MS = 30_000
const LOGIN_COMPLETION_TIMEOUT_MS = 120_000
const LOGIN_STATUS_TIMEOUT_MS = 60_000

// Matches a sign-in URL emitted by `agy login --no-browser` on stdout or stderr.
const SIGN_IN_URL = /https?:\/\/[^\s]+/

// One live `agy login --no-browser` child per login stage/profile, keyed by
// "<stage>:<profileID>" (for example "primary:work" and "auxiliary:work").
// Start keeps the child alive after capturing the URL; complete writes the
// code into that same child's stdin. `exit` resolves when the child exits.
interface PendingLogin {
  child: ChildProcess
  exit: Promise<number>
}
const pendingLogins = new Map<string, PendingLogin>()

function loginKey(stage: "primary" | "auxiliary", profileID: string): string {
  return `${stage}:${profileID}`
}

function removePendingLogin(key: string, pending: PendingLogin): void {
  if (pendingLogins.get(key) !== pending) return
  pendingLogins.delete(key)
  pending.child.kill()
}

const Profile = z.object({
  id: z.string(),
  home: z.string(),
  builtin: z.boolean(),
  ownership: z.enum(["builtin", "plugin", "user"]),
  currentDefault: z.boolean(),
})

const Bench = z.object({
  kind: z.enum(["tos_disabled", "verification_required", "license_required"]),
  message: z.string(),
  appealUrl: z.string().optional(),
})

export const AntigravityDashboardRpc = Rpc.define({
  id: "antigravity.dashboard",
  events: {},
  methods: {
    status: {
      // An empty session id is meaningless: the schema rejects it (contract
      // C-17) so callers cannot silently resolve the default profile with "".
      input: z.object({ sessionID: z.string().min(1).optional() }),
      output: z.object({
        activeProfile: Profile.optional(),
        defaultProfile: Profile,
        login: z.object({ signedIn: z.boolean(), message: z.string() }),
        bench: Bench.optional(),
      }),
    },
    profiles: {
      input: z.object({}),
      output: z.object({ profiles: z.array(Profile) }),
    },
    profileCreate: {
      input: z.object({ id: z.string(), home: z.string().optional() }),
      output: z.object({ profile: Profile }),
    },
    profileSelect: {
      // A session binding requires a real session id; an empty string would
      // bind the empty key (contract C-17).
      input: z.object({ sessionID: z.string().min(1), profileID: z.string() }),
      output: z.union([
        z.object({ ok: z.literal(true), previous: z.string().optional() }),
        z.object({ ok: z.literal(false), code: z.enum(["replay-required", "profile-not-found"]), message: z.string() }),
      ]),
    },
    profileSetDefault: {
      input: z.object({ profileID: z.string() }),
      output: z.object({ ok: z.boolean() }),
    },
    profileDelete: {
      input: z.object({ profileID: z.string(), deleteHome: z.boolean() }),
      output: z.object({
        deleted: z.boolean(),
        clearedSessions: z.array(z.string()),
        homeStatus: z.enum(["removed", "retained", "not-owned"]),
      }),
    },
    profileRetryAfterReview: {
      input: z.object({ profileID: z.string() }),
      output: z.object({ ok: z.boolean() }),
    },
    profileLoginPrimaryStart: {
      input: z.object({ profileID: z.string() }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        manualCommand: z.string().optional(),
        url: z.string().optional(),
      }),
    },
    profileLoginPrimaryComplete: {
      input: z.object({ profileID: z.string(), code: z.string().min(1) }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        manualCommand: z.string().optional(),
      }),
    },
    profileLoginAuxiliaryStart: {
      input: z.object({ profileID: z.string() }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        manualCommand: z.string().optional(),
        url: z.string().optional(),
      }),
    },
    profileLoginAuxiliaryComplete: {
      input: z.object({ profileID: z.string(), code: z.string().min(1) }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        manualCommand: z.string().optional(),
      }),
    },
    profileLoginStatus: {
      input: z.object({ profileID: z.string() }),
      output: z.object({ signedIn: z.boolean(), message: z.string() }),
    },
    quotaGet: {
      input: z.object({ profileID: z.string(), force: z.boolean().optional() }),
      output: z.object({
        ok: z.boolean(),
        profileID: z.string(),
        buckets: z.array(
          z.object({
            label: z.string(),
            group: z.string().optional(),
            window: z.string().optional(),
            remainingPercent: z.number().optional(),
            resetsAt: z.string().optional(),
          }),
        ),
        fetchedAt: z.number(),
        error: z.string().optional(),
      }),
    },
    settingsList: {
      input: z.object({}),
      output: z.object({
        settings: z.array(z.unknown()),
        diagnostics: z.array(z.unknown()),
        ignoredKeys: z.array(z.unknown()),
      }),
    },
    settingsSave: {
      input: z.object({ updates: z.record(z.string(), z.unknown()), confirmRisky: z.boolean() }),
      output: z.object({
        ok: z.boolean(),
        value: z
          .object({ path: z.string(), removedKeys: z.array(z.string()), preservedUnknownKeys: z.array(z.string()) })
          .optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        code: z.string().optional(),
        message: z.string().optional(),
        keys: z.array(z.string()).optional(),
      }),
    },
    migrate: {
      input: z.object({}),
      output: z.object({
        ok: z.boolean(),
        value: z
          .object({ path: z.string(), removedKeys: z.array(z.string()), preservedUnknownKeys: z.array(z.string()) })
          .optional(),
        code: z.string().optional(),
        message: z.string().optional(),
      }),
    },
    doctor: {
      input: z.object({}),
      output: z.custom<DoctorReport>(),
    },
  },
})

export interface DashboardRpcServices {
  profiles: {
    list(): Promise<ProfileInfo[]>
    create(input: { id: string; home?: string }): Promise<ProfileInfo>
    setDefault(profileID: string): Promise<void>
    deleteProfile(profileID: string, options: { deleteHome: boolean }): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }>
    resolveForSession(sessionID: string): Promise<ProfileInfo>
  }
  router: ProfileRequestRouter
  health: ProfileHealthService
  quota: QuotaService
  auth: AgyAuthService
  settings: SettingsService
  doctor: () => Promise<DoctorReport>
}

export function registerDashboardRpc(
  ctx: {
    rpc: {
      register(definition: typeof AntigravityDashboardRpc, handlers: RpcHandlers<typeof AntigravityDashboardRpc>): Promise<{ dispose(): Promise<void> }>
    }
  },
  services: DashboardRpcServices,
): Promise<{ dispose(): Promise<void> }> {
  const { profiles, router, health, quota, auth, settings, doctor } = services

  const handlers: RpcHandlers<typeof AntigravityDashboardRpc> = {
    status: async (input) => {
      const list = await profiles.list()
      const defaultProfile = list.find((p) => p.id === "default")
      if (defaultProfile === undefined) throw new Error("the built-in default profile is not available")
      const activeProfile = input.sessionID !== undefined ? await profiles.resolveForSession(input.sessionID) : defaultProfile
      const login = await auth.status(defaultProfile.id)
      const bench = activeProfile.id !== defaultProfile.id ? await health.get(activeProfile.id) : undefined
      return {
        activeProfile: activeProfile.id === "default" ? undefined : pickProfile(activeProfile),
        defaultProfile: pickProfile(defaultProfile),
        login: { signedIn: login.signedIn, message: login.message },
        ...(bench === undefined
          ? {}
          : { bench: { kind: bench.kind, message: bench.message, ...(bench.appealUrl !== undefined ? { appealUrl: bench.appealUrl } : {}) } }),
      }
    },

    profiles: async () => {
      const list = await profiles.list()
      return { profiles: list.map(pickProfile) }
    },

    profileCreate: async (input) => {
      const created = await profiles.create({ id: input.id, home: input.home })
      return { profile: pickProfile(created) }
    },

    profileSelect: async (input) => {
      const result = await router.selectSessionProfile(input.sessionID, input.profileID)
      return result
    },

    profileSetDefault: async (input) => {
      await profiles.setDefault(input.profileID)
      return { ok: true }
    },

    profileDelete: async (input) => {
      const result = await profiles.deleteProfile(input.profileID, { deleteHome: input.deleteHome })
      return { deleted: true, clearedSessions: result.clearedSessions, homeStatus: result.homeStatus }
    },

    profileRetryAfterReview: async (input) => {
      await health.retryAfterReview(input.profileID)
      return { ok: true }
    },

    profileLoginPrimaryStart: async (input) => {
      const list = await profiles.list()
      const profile = list.find((p) => p.id === input.profileID)
      if (profile === undefined) {
        return { ok: false, message: `profile "${input.profileID}" not found` }
      }

      const already = await auth.status(input.profileID)
      if (already.signedIn) {
        return { ok: true, message: `profile ${input.profileID} is already signed in`, alreadySignedIn: true }
      }

      if (!existsSync(profile.home)) {
        return loginFailure(profile.home, `profile home missing or unreadable for profile ${input.profileID}`)
      }

      const key = loginKey("primary", input.profileID)
      const existing = pendingLogins.get(key)
      if (existing !== undefined) {
        removePendingLogin(key, existing)
      }

      let capture: { child: ChildProcess; exit: Promise<number>; url?: string }
      try {
        capture = await startAgyLogin(profile.home, buildProfileEnvironment({
          baseEnv: process.env,
          profileHome: profile.home,
          blockedVariables: S1_BLOCKED_ENV_VARIABLES,
          isDefaultHome: profile.builtin,
        }))
      } catch (error) {
        return loginFailure(profile.home, `login process failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      if (capture.url === undefined || capture.url === "") {
        capture.child.kill()
        return loginFailure(profile.home, `primary login did not produce a sign-in URL for profile ${input.profileID}`)
      }

      pendingLogins.set(key, { child: capture.child, exit: capture.exit })
      return { ok: true, message: `sign-in URL ready for profile ${input.profileID}`, url: capture.url }
    },

    profileLoginPrimaryComplete: async (input) => {
      const list = await profiles.list()
      const profile = list.find((p) => p.id === input.profileID)
      if (profile === undefined) {
        return { ok: false, message: `profile "${input.profileID}" not found` }
      }

      if (!existsSync(profile.home)) {
        return loginFailure(profile.home, `profile home missing or unreadable for profile ${input.profileID}`)
      }

      const key = loginKey("primary", input.profileID)
      const pending = pendingLogins.get(key)
      if (pending === undefined) {
        return loginFailure(profile.home, "login session expired; start again")
      }

      const child = pending.child
      const stdin = child.stdin
      if (stdin === null || !stdin.writable) {
        removePendingLogin(key, pending)
        return loginFailure(profile.home, "login session expired; start again")
      }

      stdin.write(`${input.code}\n`)
      stdin.end()

      let exitCode: number
      let completionTimeout: NodeJS.Timeout | undefined = undefined
      exitCode = await Promise.race([
        pending.exit,
        new Promise<number>((resolve) => {
          completionTimeout = setTimeout(() => {
            child.kill()
            resolve(-1)
          }, LOGIN_COMPLETION_TIMEOUT_MS)
        }),
      ])
      if (completionTimeout !== undefined) {
        clearTimeout(completionTimeout)
      }

      removePendingLogin(key, pending)

      if (exitCode === -1) {
        return loginFailure(profile.home, "login session expired; start again")
      }

      const primaryVerified = await auth.status(input.profileID)
      if (!primaryVerified.signedIn) {
        return loginFailure(profile.home, `primary login did not complete for profile ${input.profileID}`)
      }

      return { ok: true, message: `signed in to profile ${input.profileID}`, alreadySignedIn: false }
    },

    profileLoginAuxiliaryStart: async (input) => {
      const list = await profiles.list()
      const profile = list.find((p) => p.id === input.profileID)
      if (profile === undefined) {
        return { ok: false, message: `profile "${input.profileID}" not found` }
      }

      let auxHome: string
      try {
        auxHome = await ensureAuxHome(profile.home)
      } catch {
        return loginFailure(profile.home, `profile home missing or unreadable for profile ${input.profileID}`, undefined)
      }

      const auxSignedIn = await auxLoginStatus(buildAuxEnvironment(auxHome), auxHome)
      if (auxSignedIn) {
        return { ok: true, message: `auxiliary profile ${input.profileID} is already signed in`, alreadySignedIn: true }
      }

      const key = loginKey("auxiliary", input.profileID)
      const existing = pendingLogins.get(key)
      if (existing !== undefined) {
        removePendingLogin(key, existing)
      }

      let capture: { child: ChildProcess; exit: Promise<number>; url?: string }
      try {
        capture = await startAgyLogin(auxHome, buildAuxEnvironment(auxHome))
      } catch (error) {
        return loginFailure(auxHome, `login process failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      if (capture.url === undefined || capture.url === "") {
        capture.child.kill()
        return loginFailure(auxHome, `auxiliary login did not produce a sign-in URL for profile ${input.profileID}`)
      }

      pendingLogins.set(key, { child: capture.child, exit: capture.exit })
      return { ok: true, message: `auxiliary sign-in URL ready for profile ${input.profileID}`, url: capture.url }
    },

    profileLoginAuxiliaryComplete: async (input) => {
      const list = await profiles.list()
      const profile = list.find((p) => p.id === input.profileID)
      if (profile === undefined) {
        return { ok: false, message: `profile "${input.profileID}" not found` }
      }

      let auxHome: string
      try {
        auxHome = await ensureAuxHome(profile.home)
      } catch {
        return loginFailure(profile.home, `profile home missing or unreadable for profile ${input.profileID}`, undefined)
      }

      const key = loginKey("auxiliary", input.profileID)
      const pending = pendingLogins.get(key)
      if (pending === undefined) {
        return loginFailure(auxHome, "login session expired; start again")
      }

      const child = pending.child
      const stdin = child.stdin
      if (stdin === null || !stdin.writable) {
        removePendingLogin(key, pending)
        return loginFailure(auxHome, "login session expired; start again")
      }

      stdin.write(`${input.code}\n`)
      stdin.end()

      let exitCode: number
      let completionTimeout: NodeJS.Timeout | undefined = undefined
      exitCode = await Promise.race([
        pending.exit,
        new Promise<number>((resolve) => {
          completionTimeout = setTimeout(() => {
            child.kill()
            resolve(-1)
          }, LOGIN_COMPLETION_TIMEOUT_MS)
        }),
      ])
      if (completionTimeout !== undefined) {
        clearTimeout(completionTimeout)
      }

      removePendingLogin(key, pending)

      if (exitCode === -1) {
        return loginFailure(auxHome, "login session expired; start again")
      }

      const auxVerified = await auxLoginStatus(buildAuxEnvironment(auxHome), auxHome)
      if (!auxVerified) {
        return loginFailure(auxHome, `auxiliary login did not complete for profile ${input.profileID}`)
      }

      return { ok: true, message: `signed in to auxiliary profile ${input.profileID}`, alreadySignedIn: false }
    },

    profileLoginStatus: async (input) => {
      const status = await auth.status(input.profileID)
      return { signedIn: status.signedIn, message: status.message }
    },

    quotaGet: async (input) => {
      const result = await quota.get(input.profileID, { force: input.force === true })
      if (!result.ok) {
        return { ok: false, profileID: input.profileID, buckets: [], fetchedAt: result.fetchedAt, error: result.error }
      }
      return {
        ok: true,
        profileID: input.profileID,
        buckets: result.quota.buckets.map((b) => ({
          label: b.label,
          group: b.group,
          window: b.window,
          remainingPercent: b.remainingPercent,
          resetsAt: b.resetsAt,
        })),
        fetchedAt: result.fetchedAt,
      }
    },

    settingsList: async () => {
      const { settings: views, diagnostics, ignoredKeys } = await settings.list()
      return { settings: views, diagnostics, ignoredKeys }
    },

    settingsSave: async (input) => {
      const result = await settings.save({ updates: input.updates, confirmRisky: input.confirmRisky })
      return shapeSaveResult(result)
    },

    migrate: async () => {
      const result = await settings.migrate()
      return shapeMigrateResult(result)
    },

    doctor: async () => {
      return await doctor()
    },
  }

  // The RPC JSON encoder rejects values containing explicitly-undefined keys
  // ("Expected JSON value"), so every handler output passes through a JSON
  // round-trip that drops them before registration.
  const jsonReady = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  type DashboardHandlerMap = RpcHandlers<typeof AntigravityDashboardRpc>
  const wrap = <K extends keyof DashboardHandlerMap>(key: K): DashboardHandlerMap[K] => {
    const handler = handlers[key]
    return (async (
      input: Parameters<DashboardHandlerMap[K]>[0],
      context: Parameters<DashboardHandlerMap[K]>[1],
    ) => jsonReady(await handler(input, context))) as DashboardHandlerMap[K]
  }

  return ctx.rpc.register(AntigravityDashboardRpc, {
    status: wrap("status"),
    profiles: wrap("profiles"),
    profileCreate: wrap("profileCreate"),
    profileSelect: wrap("profileSelect"),
    profileSetDefault: wrap("profileSetDefault"),
    profileDelete: wrap("profileDelete"),
    profileRetryAfterReview: wrap("profileRetryAfterReview"),
    profileLoginPrimaryStart: wrap("profileLoginPrimaryStart"),
    profileLoginPrimaryComplete: wrap("profileLoginPrimaryComplete"),
    profileLoginAuxiliaryStart: wrap("profileLoginAuxiliaryStart"),
    profileLoginAuxiliaryComplete: wrap("profileLoginAuxiliaryComplete"),
    profileLoginStatus: wrap("profileLoginStatus"),
    quotaGet: wrap("quotaGet"),
    settingsList: wrap("settingsList"),
    settingsSave: wrap("settingsSave"),
    migrate: wrap("migrate"),
    doctor: wrap("doctor"),
  })
}

function pickProfile(profile: ProfileInfo) {
  return {
    id: profile.id,
    home: profile.home,
    builtin: profile.builtin,
    ownership: profile.ownership,
    currentDefault: profile.currentDefault ?? false,
  }
}

function loginFailure(
  home: string,
  message: string,
  url?: string,
): { ok: false; message: string; manualCommand: string; url?: string } {
  return { ok: false, message, manualCommand: `HOME="${home}" agy login --no-browser`, ...(url === undefined ? {} : { url }) }
}

/** Build the aux-home environment: `buildProfileEnvironment` with
 * `isDefaultHome: false`, plus `AGY_CLI_DISABLE_AUTO_UPDATE`. */
function buildAuxEnvironment(auxHome: string): NodeJS.ProcessEnv {
  const env = buildProfileEnvironment({
    baseEnv: process.env,
    profileHome: auxHome,
    blockedVariables: S1_BLOCKED_ENV_VARIABLES,
    isDefaultHome: false,
  })
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true"
  return env
}

/** Checks whether the auxiliary gemini dir is already signed in by running
 * `agy login --status` under the aux home environment. `agy login` does not
 * accept --gemini-dir, so HOME must be `<profile.home>/aux-home` so agy reads
 * and writes credentials at `<profile.home>/aux-home/.gemini/antigravity-cli/`
 * — the same dir the auxiliary connection reads with --gemini-dir. */
async function auxLoginStatus(env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  let result: CommandResult
  try {
    result = await runCommand({
      command: "agy",
      args: ["login", "--status"],
      cwd,
      env,
      timeoutMs: LOGIN_STATUS_TIMEOUT_MS,
    })
  } catch {
    return false
  }
  return result.code === 0
}

function shapeSaveResult(result: SaveResult) {
  if (result.ok) {
    return {
      ok: true,
      value: {
        path: result.value.path,
        removedKeys: result.value.removedKeys,
        preservedUnknownKeys: result.value.preservedUnknownKeys,
      },
      config: result.config,
    }
  }
  return { ok: false, code: result.code, message: result.message, ...(result.keys !== undefined ? { keys: result.keys } : {}) }
}

function shapeMigrateResult(result: MigrateResult) {
  if (result.ok) {
    return {
      ok: true,
      value: {
        path: result.value.path,
        removedKeys: result.value.removedKeys,
        preservedUnknownKeys: result.value.preservedUnknownKeys,
      },
    }
  }
  return { ok: false, code: result.code, message: result.message }
}

/**
 * Spawn `agy login --no-browser` without an authorization code, capture the
 * sign-in URL from bounded output within the start timeout, and keep the
 * child alive so the matching complete RPC can paste the code into its stdin.
 * Streams are captured but never logged, so no token or raw identity is
 * exposed.
 */
async function startAgyLogin(
  profileHome: string,
  env: NodeJS.ProcessEnv,
): Promise<{ child: ChildProcess; exit: Promise<number>; url?: string }> {
  const child = spawn("agy", ["login", "--no-browser"], { cwd: profileHome, env, stdio: ["pipe", "pipe", "pipe"] })
  if (child.stdout === null || child.stderr === null || child.stdin === null) {
    throw new Error("failed to open agy login streams")
  }

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk)
    if (Buffer.concat(stdoutChunks).length > LOGIN_OUTPUT_CAP) {
      child.kill()
    }
  })
  child.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk)
    if (Buffer.concat(stderrChunks).length > LOGIN_OUTPUT_CAP) {
      child.kill()
    }
  })

  const exit = new Promise<number>((resolve) => {
    child.on("exit", (exitCode) => resolve(exitCode ?? 0))
    child.on("error", () => resolve(1))
  })

  // Arm the start timeout immediately after spawning so a child that hangs
  // without emitting a URL is killed and cannot stall the start RPC.
  let settled = false
  let startTimeout: NodeJS.Timeout | undefined = undefined
  const url = await new Promise<string | undefined>((resolve) => {
    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      if (startTimeout !== undefined) {
        clearTimeout(startTimeout)
      }
      resolve(value)
    }
    startTimeout = setTimeout(() => {
      child.kill()
      finish(undefined)
    }, LOGIN_START_TIMEOUT_MS)
    const extract = () => {
      if (settled) return
      const all = Buffer.concat([...stdoutChunks, ...stderrChunks]).toString("utf8")
      const found = all.match(SIGN_IN_URL)?.[0]
      if (found !== undefined) {
        finish(found)
      }
    }
    child.stdout.on("data", extract)
    child.stderr.on("data", extract)
    child.on("exit", () => finish(undefined))
    child.on("error", () => finish(undefined))
    extract()
  })

  return { child, exit, url }
}
