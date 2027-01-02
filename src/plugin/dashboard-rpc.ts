// Purpose: Defines the v3 antigravity.dashboard RPC (status, accounts, staging add-account, re-auth, quota, settings, doctor) and registers handlers routing to backing services while never leaking tokens, raw stderr, or plaintext emails on disk.
// Data & Logic Flow: registerDashboardRpc routes methods to accounts/list/registerPromotedAccount/deleteProfile, router.selectSessionProfile, health, quota, auth, modelCatalog, emailHashes, settings, and doctor; accountAddStart/Complete isolate sign-in in a .staging-<uuid> home and atomically refresh duplicate tokens without clearing benches; accountReauthStart/Complete reuse one agy login child per account.
// Key Components: AntigravityDashboardRpc, registerDashboardRpc, DashboardRpcServices, PendingLogin, PendingAddLogin, startAgyLogin, checkStagingAuthStatus, loginFailure, extractLoginVerification

/**
 * Dashboard RPC surface (Config v3) for opencode-antigravity-provider.
 *
 * Every method routes to its backing service with parsed input and returns an
 * error-shaped output that preserves messages without ever including tokens,
 * raw stderr, authorization codes, or backup contents. `accountEmail` is
 * returned only as an ephemeral in-memory field for TUI display and is never
 * logged or persisted; only normalized SHA-256 hashes are written to
 * `account/email-hashes`.
 *
 * `accountAddStart` / `accountAddComplete` create an isolated staging home
 * under `<profilesDir>/.staging-<uuid>/home`, pin file-token storage, verify
 * sign-in via `agy login --status`, deduplicate via SHA-256 email hash (with
 * live `auth.status` fallback and backfill for unhashed legacy accounts), and
 * either atomically swap token files into the existing account (preserving its
 * sessions and any health bench) or promote and register the new account.
 *
 * `accountReauthStart` / `accountReauthComplete` keep the single-stage
 * child-reuse flow inside an existing account's own home and dispose the live
 * runtime stack best-effort on verified success.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, type renameSync } from "node:fs"
import { dirname } from "node:path"
import { z } from "zod"
import { Rpc } from "@opencode/schema/rpc"
import type { RpcHandlers } from "@opencode/plugin/promise/rpc"

import type { DoctorReport } from "./doctor"
import type { PluginPaths } from "./paths"
import { classifyNoticeText } from "./acp/dialect"
import type { SessionCacheStateUpdate } from "./acp/ports"
import type { BenchRecord, ProfileHealthService } from "./profiles/health"
import {
  isDefaultHomeProfile,
  type DeleteProfileResult,
  type ProfileInfo,
} from "./profiles/service"
import type { ProfileRequestRouter } from "./profiles/router"
import type { QuotaService } from "./profiles/quota"
import { parseSignedInEmail, type AgyAuthService } from "./profiles/auth"
import type { ProfileModelCatalogService } from "./profiles/model-catalog"
import { runCommand } from "./profiles/command-runner"
import { hashAccountEmail, type AccountEmailHashStore } from "./profiles/email-hashes"
import {
  createStagingAccountHome,
  promoteStagingAccountHome,
  removeStagingAccountHome,
  swapStagingTokensIntoHome,
} from "./profiles/home"
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./profiles/dotfiles"
import type { SettingsService, SaveResult, MigrateResult } from "./settings-service"

const LOGIN_OUTPUT_CAP = 64 * 1024
const LOGIN_START_TIMEOUT_MS = 30_000
const LOGIN_COMPLETION_TIMEOUT_MS = 120_000
const LOGIN_ADD_TTL_MS = 5 * 60 * 1000
const STAGING_STATUS_TIMEOUT_MS = 60_000

// Matches a sign-in URL emitted by `agy login --no-browser` on stdout or stderr.
const SIGN_IN_URL = /https?:\/\/[^\s]+/

type LoginErrorKind = "verification_required" | "tos_disabled" | "license_required"

export interface LoginVerificationInfo {
  errorKind?: LoginErrorKind
  verificationUrl?: string
  message?: string
}

const LOGIN_URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/gi
const SENSITIVE_URL_PATTERN = /access_token=|refresh_token=|id_token=|client[_-]secret=|code_verifier=|ya29\./i
const OAUTH_AUTHORIZE_PATH_PATTERN = /\/o\/oauth2\/(?:v\d+\/)?auth\b|\/oauth2?\/auth(?:orize)?\b/i
const VERIFICATION_CONTEXT_PATTERN =
  /verify|verification|validation|appeal|challenge|ineligible|accounts\.google\.com\/signin\/continue|myaccount\.google\.com|support\.google\.com\/accounts/i
const PREFERRED_VERIFICATION_URL_PATTERN =
  /accounts\.google\.com\/signin\/continue|antigravity\.google\.com\/appeal|myaccount\.google\.com|support\.google\.com\/accounts|verify|verification|validation|appeal|challenge/i

const VERIFICATION_MESSAGE =
  "Account verification required. Open the verification URL in a browser, complete verification, then try signing in again."
const TOS_MESSAGE =
  "Account disabled due to a Terms of Service notice. Submit an appeal using the URL below."
const LICENSE_MESSAGE =
  "Account license acceptance or review is required before signing in."

function trimTrailingUrlPunctuation(url: string): string {
  return url.replace(/[.,;:]+$/, "")
}

function isSafeVerificationUrl(rawUrl: string, excludeUrl?: string): boolean {
  const candidate = trimTrailingUrlPunctuation(rawUrl)
  if (candidate.length === 0) return false
  if (SENSITIVE_URL_PATTERN.test(candidate)) return false

  let parsedCandidate: URL
  try {
    parsedCandidate = new URL(candidate)
  } catch {
    return false
  }
  if (parsedCandidate.protocol !== "http:" && parsedCandidate.protocol !== "https:") {
    return false
  }

  // Never confuse an OAuth authorize endpoint with a verification URL.
  if (OAUTH_AUTHORIZE_PATH_PATTERN.test(parsedCandidate.pathname)) {
    return false
  }

  if (excludeUrl !== undefined && excludeUrl !== "") {
    const normalizedExclude = trimTrailingUrlPunctuation(excludeUrl)
    if (candidate === normalizedExclude) return false
    try {
      const parsedExclude = new URL(normalizedExclude)
      if (
        OAUTH_AUTHORIZE_PATH_PATTERN.test(parsedExclude.pathname) &&
        parsedCandidate.origin === parsedExclude.origin &&
        parsedCandidate.pathname === parsedExclude.pathname
      ) {
        return false
      }
    } catch {
      // Non-URL excludeUrl is still blocked by the exact match check above.
    }
  }

  return true
}

function pickVerificationUrl(output: string, excludeUrl?: string): string | undefined {
  const matches = output.match(LOGIN_URL_PATTERN) ?? []
  const safe: string[] = []
  for (const match of matches) {
    const trimmed = trimTrailingUrlPunctuation(match)
    if (isSafeVerificationUrl(trimmed, excludeUrl)) {
      safe.push(trimmed)
    }
  }
  if (safe.length === 0) return undefined
  return safe.find((url) => PREFERRED_VERIFICATION_URL_PATTERN.test(url)) ?? safe[0]
}

export function extractLoginVerification(
  output: string,
  excludeUrl?: string,
): LoginVerificationInfo {
  const notice = classifyNoticeText(output)
  const candidateUrl = pickVerificationUrl(output, excludeUrl)

  if (notice.kind === "tos_disabled") {
    const rawAppeal =
      notice.appealUrl !== undefined ? trimTrailingUrlPunctuation(notice.appealUrl) : undefined
    const safeAppeal =
      rawAppeal !== undefined && isSafeVerificationUrl(rawAppeal, excludeUrl)
        ? rawAppeal
        : undefined
    const verificationUrl = safeAppeal ?? candidateUrl
    return {
      errorKind: "tos_disabled",
      ...(verificationUrl !== undefined ? { verificationUrl } : {}),
      message: TOS_MESSAGE,
    }
  }

  if (notice.kind === "verification_required") {
    return {
      errorKind: "verification_required",
      ...(candidateUrl !== undefined ? { verificationUrl: candidateUrl } : {}),
      message: VERIFICATION_MESSAGE,
    }
  }

  if (notice.kind === "license_required") {
    return {
      errorKind: "license_required",
      ...(candidateUrl !== undefined ? { verificationUrl: candidateUrl } : {}),
      message: LICENSE_MESSAGE,
    }
  }

  if (candidateUrl !== undefined && VERIFICATION_CONTEXT_PATTERN.test(output)) {
    return {
      errorKind: "verification_required",
      verificationUrl: candidateUrl,
      message: VERIFICATION_MESSAGE,
    }
  }

  return {}
}

const LoginErrorKindSchema = z.enum(["verification_required", "tos_disabled", "license_required"])

interface PendingLogin {
  child: ChildProcess
  exit: Promise<number>
  readOutput: () => string
  signInUrl?: string
}

interface PendingAddLogin extends PendingLogin {
  stagingID: string
  stagingDir: string
  home: string
  ttlTimer?: NodeJS.Timeout
}

const pendingLogins = new Map<string, PendingLogin>()
const pendingAddLogins = new Map<string, PendingAddLogin>()

function removePendingLogin(key: string, pending: PendingLogin): void {
  if (pendingLogins.get(key) !== pending) return
  pendingLogins.delete(key)
  pending.child.kill()
}

function cancelPendingAddLogin(key: string, pending?: PendingAddLogin): boolean {
  const current = pendingAddLogins.get(key)
  if (current === undefined) return false
  if (pending !== undefined && current !== pending) return false
  pendingAddLogins.delete(key)
  if (current.ttlTimer !== undefined) {
    clearTimeout(current.ttlTimer)
    current.ttlTimer = undefined
  }
  try {
    current.child.kill()
  } catch {
    // Best effort: child may have already exited.
  }
  removeStagingAccountHome(current.stagingDir)
  return true
}

const Bench = z.object({
  kind: z.enum(["tos_disabled", "verification_required", "license_required"]),
  message: z.string(),
  appealUrl: z.string().optional(),
})

const Account = z.object({
  id: z.string(),
  home: z.string(),
  builtin: z.boolean(),
  ownership: z.enum(["builtin", "plugin", "user"]),
  currentDefault: z.boolean(),
  bench: Bench.optional(),
  accountEmail: z.string().optional(),
})

const SessionCacheReasonSchema = z.enum(["idle", "ttl", "restart", "reset", "closed", "account"])

const SessionCacheStateEntrySchema = z.object({
  sessionID: z.string(),
  state: z.enum(["warm", "cold", "unknown"]),
  reason: SessionCacheReasonSchema.optional(),
  updatedAt: z.number().optional(),
})

export const AntigravityDashboardRpc = Rpc.define({
  id: "antigravity.dashboard",
  events: {
    sessionCacheStateChanged: {
      schema: z.object({
        updates: z.array(SessionCacheStateEntrySchema),
      }),
    },
  },
  methods: {
    status: {
      input: z.object({
        sessionID: z.string().min(1).optional(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        activeAccount: Account.optional(),
        defaultAccount: Account.optional(),
        accountCount: z.number(),
        login: z
          .object({
            signedIn: z.boolean(),
            message: z.string(),
            accountEmail: z.string().optional(),
          })
          .optional(),
        bench: Bench.optional(),
        hostKind: z.enum(["fork", "upstream"]).optional(),
      }),
    },
    accounts: {
      input: z.object({}),
      output: z.object({ accounts: z.array(Account) }),
    },
    accountAddStart: {
      input: z.object({}),
      output: z.object({
        ok: z.boolean(),
        pendingID: z.string().optional(),
        url: z.string().optional(),
        message: z.string(),
        manualCommand: z.string().optional(),
        verificationUrl: z.string().optional(),
        errorKind: LoginErrorKindSchema.optional(),
      }),
    },
    accountAddComplete: {
      input: z.object({
        pendingID: z.string().min(1),
        code: z.string().min(1),
      }),
      output: z.object({
        ok: z.boolean(),
        accountID: z.string().optional(),
        action: z.enum(["added", "refreshed"]).optional(),
        accountEmail: z.string().optional(),
        message: z.string(),
        manualCommand: z.string().optional(),
        verificationUrl: z.string().optional(),
        errorKind: LoginErrorKindSchema.optional(),
      }),
    },
    accountAddCancel: {
      input: z.object({
        pendingID: z.string().min(1),
      }),
      output: z.object({
        ok: z.boolean(),
      }),
    },
    accountReauthStart: {
      input: z.object({
        accountID: z.string(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        accountEmail: z.string().optional(),
        manualCommand: z.string().optional(),
        url: z.string().optional(),
        verificationUrl: z.string().optional(),
        errorKind: LoginErrorKindSchema.optional(),
      }),
    },
    accountReauthComplete: {
      input: z.object({
        accountID: z.string(),
        code: z.string().min(1),
      }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        accountEmail: z.string().optional(),
        manualCommand: z.string().optional(),
        verificationUrl: z.string().optional(),
        errorKind: LoginErrorKindSchema.optional(),
      }),
    },
    accountLoginStatus: {
      input: z.object({
        accountID: z.string(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        signedIn: z.boolean(),
        message: z.string(),
        accountEmail: z.string().optional(),
      }),
    },
    accountSelect: {
      input: z.object({ sessionID: z.string().min(1), accountID: z.string() }),
      output: z.union([
        z.object({
          ok: z.literal(true),
          previous: z.string().optional(),
          unchanged: z.boolean().optional(),
          hadStoredSession: z.boolean().optional(),
          continuedConversation: z.boolean().optional(),
        }),
        z.object({
          ok: z.literal(false),
          code: z.enum(["replay-required", "profile-not-found", "profile-benched"]),
          message: z.string(),
        }),
      ]),
    },
    accountSetDefault: {
      input: z.object({ accountID: z.string() }),
      output: z.object({ ok: z.boolean() }),
    },
    accountDelete: {
      input: z.object({ accountID: z.string(), deleteHome: z.boolean() }),
      output: z.object({
        deleted: z.boolean(),
        clearedSessions: z.array(z.string()),
        homeStatus: z.enum(["removed", "retained", "not-owned"]),
        newDefaultAccountID: z.string().optional(),
        newDefaultEmail: z.string().optional(),
      }),
    },
    accountRetryAfterReview: {
      input: z.object({ accountID: z.string() }),
      output: z.object({ ok: z.boolean() }),
    },
    accountModels: {
      input: z.object({
        accountID: z.string().min(1).optional(),
        sessionID: z.string().min(1).optional(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        ok: z.boolean(),
        accountID: z.string(),
        available: z.boolean(),
        models: z.array(
          z.object({
            modelId: z.string(),
            name: z.string(),
            tiers: z.array(z.string()),
          }),
        ),
        wireModelIds: z.array(z.string()),
        fetchedAt: z.number(),
        error: z.string().optional(),
      }),
    },
    quotaGet: {
      input: z.object({ accountID: z.string(), force: z.boolean().optional(), cacheOnly: z.boolean().optional() }),
      output: z.object({
        ok: z.boolean(),
        accountID: z.string(),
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
    sessionCacheState: {
      input: z.object({
        sessionID: z.string().min(1),
      }),
      output: SessionCacheStateEntrySchema,
    },
  },
})

export interface DashboardRpcServices {
  paths: PluginPaths
  profiles: {
    list(): Promise<ProfileInfo[]>
    registerPromotedAccount(
      accountID: string,
      home: string,
    ): Promise<{ profile: ProfileInfo; becameDefault: boolean }>
    setDefault(accountID: string): Promise<void>
    deleteProfile(accountID: string, options: { deleteHome: boolean }): Promise<DeleteProfileResult>
    resolveForSession(sessionID: string): Promise<ProfileInfo>
  }
  router: ProfileRequestRouter
  health: ProfileHealthService
  quota: QuotaService
  auth: AgyAuthService
  emailHashes: AccountEmailHashStore
  modelCatalog?: ProfileModelCatalogService
  disposeProfileStack?: (accountID: string) => Promise<void>
  agyPath?: string
  run?: typeof runCommand
  tokenRename?: typeof renameSync
  settings: SettingsService
  doctor: () => Promise<DoctorReport>
  hostKind?: "fork" | "upstream"
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

export async function registerDashboardRpc(
  ctx: {
    rpc: {
      register(
        definition: typeof AntigravityDashboardRpc,
        handlers: RpcHandlers<typeof AntigravityDashboardRpc>,
      ): Promise<{
        dispose(): Promise<void>
        events?: {
          emit(
            name: "sessionCacheStateChanged",
            payload: { updates: SessionCacheStateUpdate[] },
          ): Promise<void>
        }
      }>
    }
  },
  services: DashboardRpcServices,
): Promise<{
  dispose(): Promise<void>
  emitSessionCacheStateChanged(updates: SessionCacheStateUpdate[]): void
}> {
  const {
    paths,
    profiles,
    router,
    health,
    quota,
    auth,
    emailHashes,
    modelCatalog,
    disposeProfileStack,
    agyPath = "agy",
    run = runCommand,
    tokenRename,
    settings,
    doctor,
    hostKind,
    onDiagnostic,
  } = services

  const handlers: RpcHandlers<typeof AntigravityDashboardRpc> = {
    status: async (input) => {
      const list = await profiles.list()
      if (list.length === 0) {
        return {
          accountCount: 0,
          ...(hostKind !== undefined ? { hostKind } : {}),
        }
      }
      const defaultAccount =
        list.find((p) => p.currentDefault) ?? list.find((p) => p.builtin) ?? list[0]!
      const activeAccount =
        input.sessionID !== undefined ? await profiles.resolveForSession(input.sessionID) : defaultAccount
      const login =
        input.force === true
          ? await auth.status(activeAccount.id, { force: true })
          : await auth.status(activeAccount.id)
      const bench = await health.get(activeAccount.id)
      const isSameAccount = activeAccount.id === defaultAccount.id
      const defaultAuth = isSameAccount ? undefined : await readCachedAuthStatus(auth, defaultAccount.id)
      return {
        ...(isSameAccount ? {} : { activeAccount: pickAccount(activeAccount, bench, login.accountEmail) }),
        defaultAccount: isSameAccount
          ? pickAccount(defaultAccount, bench, login.accountEmail)
          : pickAccount(defaultAccount, undefined, defaultAuth?.accountEmail),
        accountCount: list.length,
        login: {
          signedIn: login.signedIn,
          message: login.message,
          ...(login.accountEmail !== undefined ? { accountEmail: login.accountEmail } : {}),
        },
        ...(bench === undefined ? {} : { bench: shapeBench(bench) }),
        ...(hostKind !== undefined ? { hostKind } : {}),
      }
    },

    accounts: async () => {
      const list = await profiles.list()
      const enriched = await Promise.all(
        list.map(async (account) => {
          const [bench, authStatus] = await Promise.all([
            health.get(account.id),
            readCachedAuthStatus(auth, account.id),
          ])
          return pickAccount(account, bench, authStatus?.accountEmail)
        }),
      )
      return { accounts: enriched }
    },

    accountAddStart: async () => {
      for (const key of [...pendingAddLogins.keys()]) {
        cancelPendingAddLogin(key)
      }

      const { stagingID, stagingDir, home } = createStagingAccountHome(paths)
      const env = buildProfileEnvironment({
        baseEnv: process.env,
        profileHome: home,
        blockedVariables: S1_BLOCKED_ENV_VARIABLES,
        isDefaultHome: false,
      })

      let capture: { child: ChildProcess; exit: Promise<number>; url?: string; readOutput: () => string }
      try {
        capture = await startAgyLogin(agyPath, home, env)
      } catch (error) {
        removeStagingAccountHome(stagingDir)
        return {
          ok: false,
          message: `login process failed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }

      if (capture.url === undefined || capture.url === "") {
        capture.child.kill()
        const verification = extractLoginVerification(capture.readOutput())
        removeStagingAccountHome(stagingDir)
        return {
          ok: false,
          message: verification.message ?? "login did not produce a sign-in URL for new account",
          ...(verification.verificationUrl !== undefined
            ? { verificationUrl: verification.verificationUrl }
            : {}),
          ...(verification.errorKind !== undefined ? { errorKind: verification.errorKind } : {}),
        }
      }

      const entry: PendingAddLogin = {
        child: capture.child,
        exit: capture.exit,
        readOutput: capture.readOutput,
        signInUrl: capture.url,
        stagingID,
        stagingDir,
        home,
      }
      entry.ttlTimer = setTimeout(() => {
        cancelPendingAddLogin(stagingID, entry)
      }, LOGIN_ADD_TTL_MS)
      entry.ttlTimer.unref?.()
      pendingAddLogins.set(stagingID, entry)
      return {
        ok: true,
        pendingID: stagingID,
        url: capture.url,
        message: "sign-in URL ready for new account",
      }
    },

    accountAddCancel: async (input) => {
      return { ok: cancelPendingAddLogin(input.pendingID) }
    },

    accountAddComplete: async (input) => {
      const pending = pendingAddLogins.get(input.pendingID)
      if (pending === undefined) {
        return { ok: false, message: "login session expired; start again" }
      }
      // Claim the entry before writing to stdin or awaiting exit so concurrent
      // completions cannot race on stdin.write, promotion, or cleanup.
      pendingAddLogins.delete(input.pendingID)
      if (pending.ttlTimer !== undefined) {
        clearTimeout(pending.ttlTimer)
        pending.ttlTimer = undefined
      }

      const cleanupStaging = () => removeStagingAccountHome(pending.stagingDir)
      const stdin = pending.child.stdin
      if (stdin === null || !stdin.writable) {
        try {
          pending.child.kill()
        } catch {
          // Best effort: child may have already exited.
        }
        cleanupStaging()
        return { ok: false, message: "login session expired; start again" }
      }

      stdin.write(`${input.code}\n`)
      stdin.end()

      const exitCode = await waitForLoginExit(pending)

      if (exitCode === -1) {
        cleanupStaging()
        return { ok: false, message: "login session expired; start again" }
      }
      if (exitCode !== 0) {
        const verification = extractLoginVerification(pending.readOutput(), pending.signInUrl)
        cleanupStaging()
        return {
          ok: false,
          message: verification.message ?? "login did not complete for new account",
          ...(verification.verificationUrl !== undefined
            ? { verificationUrl: verification.verificationUrl }
            : {}),
          ...(verification.errorKind !== undefined ? { errorKind: verification.errorKind } : {}),
        }
      }

      const stagingEnv = buildProfileEnvironment({
        baseEnv: process.env,
        profileHome: pending.home,
        blockedVariables: S1_BLOCKED_ENV_VARIABLES,
        isDefaultHome: false,
      })
      const stagingStatus = await checkStagingAuthStatus({
        run,
        agyPath,
        home: pending.home,
        env: stagingEnv,
      })
      if (!stagingStatus.signedIn) {
        const verification =
          stagingStatus.verification ??
          extractLoginVerification(pending.readOutput(), pending.signInUrl)
        cleanupStaging()
        return {
          ok: false,
          message: verification.message ?? "login did not complete for new account",
          ...(verification.verificationUrl !== undefined
            ? { verificationUrl: verification.verificationUrl }
            : {}),
          ...(verification.errorKind !== undefined ? { errorKind: verification.errorKind } : {}),
        }
      }

      const email = stagingStatus.accountEmail
      const candidateHash = email !== undefined ? hashAccountEmail(email) : undefined

      if (candidateHash !== undefined) {
        const existingList = await profiles.list()
        const existingById = new Map(existingList.map((account) => [account.id, account]))
        let matchedID: string | undefined

        const hashMatch = await emailHashes.findAccountByHash(candidateHash)
        if (hashMatch !== undefined && existingById.has(hashMatch)) {
          matchedID = hashMatch
        }

        if (matchedID === undefined) {
          const storedHashes = await emailHashes.all()
          for (const existing of existingList) {
            if (storedHashes[existing.id] !== undefined) continue
            const observed = await readCachedAuthStatus(auth, existing.id)
            if (observed?.accountEmail === undefined) continue
            const observedHash = hashAccountEmail(observed.accountEmail)
            try {
              await emailHashes.set(existing.id, observedHash)
            } catch {
              // Best-effort hash backfill: never fail add flow on backfill error.
            }
            if (observedHash === candidateHash) {
              matchedID = existing.id
              break
            }
          }
        }

        if (matchedID !== undefined) {
          const target = existingById.get(matchedID)!
          const swap = swapStagingTokensIntoHome({
            stagingHome: pending.home,
            targetHome: target.home,
            rename: tokenRename,
          })
          if (!swap.ok) {
            cleanupStaging()
            return { ok: false, message: swap.message }
          }

          try {
            await disposeProfileStack?.(matchedID)
          } catch {
            // Best-effort: a failed dispose still recycles when the stack goes idle.
          }
          auth.invalidate(matchedID)
          quota.invalidate(matchedID)
          modelCatalog?.invalidate(matchedID)
          try {
            await emailHashes.set(matchedID, candidateHash)
          } catch {
            // Best-effort hash upsert: token refresh already succeeded.
          } finally {
            cleanupStaging()
          }
          return {
            ok: true,
            accountID: matchedID,
            action: "refreshed" as const,
            ...(email !== undefined ? { accountEmail: email } : {}),
            message: `refreshed credentials for existing account ${matchedID}`,
          }
        }
      }

      let promoted: { accountID: string; home: string } | undefined
      try {
        promoted = promoteStagingAccountHome({ paths, stagingID: pending.stagingID })
        const registered = await profiles.registerPromotedAccount(promoted.accountID, promoted.home)
        if (candidateHash !== undefined) {
          try {
            await emailHashes.set(registered.profile.id, candidateHash)
          } catch {
            // Best-effort hash persistence: account is already registered; auth.status backfills lazily.
          }
        }
        return {
          ok: true,
          accountID: registered.profile.id,
          action: "added" as const,
          ...(email !== undefined ? { accountEmail: email } : {}),
          message: `added account ${registered.profile.id}`,
        }
      } catch (error) {
        if (promoted !== undefined) {
          removeStagingAccountHome(dirname(promoted.home))
        } else {
          cleanupStaging()
        }
        return {
          ok: false,
          message: `failed to register new account: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },

    accountReauthStart: async (input) => {
      const list = await profiles.list()
      const account = list.find((p) => p.id === input.accountID)
      if (account === undefined) {
        return { ok: false, message: `account "${input.accountID}" not found` }
      }

      if (input.force !== true) {
        const already = await auth.status(input.accountID)
        if (already.signedIn) {
          return {
            ok: true,
            message: `account ${input.accountID} is already signed in`,
            alreadySignedIn: true,
            ...(already.accountEmail !== undefined ? { accountEmail: already.accountEmail } : {}),
          }
        }
      }

      if (!existsSync(account.home)) {
        return loginFailure(account.home, `account home missing or unreadable for account ${input.accountID}`)
      }

      const existing = pendingLogins.get(input.accountID)
      if (existing !== undefined) {
        removePendingLogin(input.accountID, existing)
      }

      let capture: { child: ChildProcess; exit: Promise<number>; url?: string; readOutput: () => string }
      try {
        capture = await startAgyLogin(
          agyPath,
          account.home,
          buildProfileEnvironment({
            baseEnv: process.env,
            profileHome: account.home,
            blockedVariables: S1_BLOCKED_ENV_VARIABLES,
            isDefaultHome: isDefaultHomeProfile(account),
          }),
        )
      } catch (error) {
        return loginFailure(
          account.home,
          `login process failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      if (capture.url === undefined || capture.url === "") {
        capture.child.kill()
        const verification = extractLoginVerification(capture.readOutput())
        return loginFailure(
          account.home,
          `login did not produce a sign-in URL for account ${input.accountID}`,
          undefined,
          verification,
        )
      }

      pendingLogins.set(input.accountID, {
        child: capture.child,
        exit: capture.exit,
        readOutput: capture.readOutput,
        signInUrl: capture.url,
      })
      return { ok: true, message: `sign-in URL ready for account ${input.accountID}`, url: capture.url }
    },

    accountReauthComplete: async (input) => {
      const list = await profiles.list()
      const account = list.find((p) => p.id === input.accountID)
      if (account === undefined) {
        return { ok: false, message: `account "${input.accountID}" not found` }
      }

      if (!existsSync(account.home)) {
        return loginFailure(account.home, `account home missing or unreadable for account ${input.accountID}`)
      }

      const pending = pendingLogins.get(input.accountID)
      if (pending === undefined) {
        return loginFailure(account.home, "login session expired; start again")
      }

      const stdin = pending.child.stdin
      if (stdin === null || !stdin.writable) {
        removePendingLogin(input.accountID, pending)
        return loginFailure(account.home, "login session expired; start again")
      }

      stdin.write(`${input.code}\n`)
      stdin.end()

      const exitCode = await waitForLoginExit(pending)
      removePendingLogin(input.accountID, pending)

      if (exitCode === -1) {
        return loginFailure(account.home, "login session expired; start again")
      }

      auth.invalidate(input.accountID)
      quota.invalidate(input.accountID)
      modelCatalog?.invalidate(input.accountID)
      if (exitCode !== 0) {
        const verification = extractLoginVerification(pending.readOutput(), pending.signInUrl)
        return loginFailure(
          account.home,
          `login did not complete for account ${input.accountID}`,
          undefined,
          verification,
        )
      }

      const verified = await auth.status(input.accountID, { force: true })
      if (!verified.signedIn) {
        const verification = extractLoginVerification(pending.readOutput(), pending.signInUrl)
        return loginFailure(
          account.home,
          `login did not complete for account ${input.accountID}`,
          undefined,
          verification,
        )
      }

      // A live agy acp child caches the previous account's token and quota
      // state in memory; dispose the stack so the next turn respawns with the
      // new credentials.
      try {
        await disposeProfileStack?.(input.accountID)
      } catch {
        // Best-effort: a failed dispose still recycles when the stack goes idle.
      }

      if (verified.accountEmail !== undefined) {
        const candidateHash = hashAccountEmail(verified.accountEmail)
        const existingOwner = await emailHashes.findAccountByHash(candidateHash)
        const latestList = existingOwner !== undefined ? await profiles.list() : []
        const ownerStillExists =
          existingOwner !== undefined && latestList.some((entry) => entry.id === existingOwner)
        if (existingOwner === undefined || existingOwner === input.accountID || !ownerStillExists) {
          try {
            await emailHashes.set(input.accountID, candidateHash)
          } catch {
            // Best-effort hash update: sign-in itself already succeeded.
          }
        }
      }

      return {
        ok: true,
        message: `signed in to account ${input.accountID}`,
        alreadySignedIn: false,
        ...(verified.accountEmail !== undefined ? { accountEmail: verified.accountEmail } : {}),
      }
    },

    accountLoginStatus: async (input) => {
      const status =
        input.force === true
          ? await auth.status(input.accountID, { force: true })
          : await auth.status(input.accountID)
      return {
        signedIn: status.signedIn,
        message: status.message,
        ...(status.accountEmail !== undefined ? { accountEmail: status.accountEmail } : {}),
      }
    },

    accountSelect: async (input) => {
      return router.selectSessionProfile(input.sessionID, input.accountID)
    },

    accountSetDefault: async (input) => {
      await profiles.setDefault(input.accountID)
      return { ok: true }
    },

    accountDelete: async (input) => {
      const result = await profiles.deleteProfile(input.accountID, { deleteHome: input.deleteHome })
      auth.invalidate(input.accountID)
      quota.invalidate(input.accountID)
      modelCatalog?.invalidate(input.accountID)
      let newDefaultEmail: string | undefined
      if (result.newDefaultAccountID !== undefined) {
        const status = await readCachedAuthStatus(auth, result.newDefaultAccountID)
        newDefaultEmail = status?.accountEmail
      }
      return {
        deleted: true,
        clearedSessions: result.clearedSessions,
        homeStatus: result.homeStatus,
        ...(result.newDefaultAccountID !== undefined ? { newDefaultAccountID: result.newDefaultAccountID } : {}),
        ...(newDefaultEmail !== undefined ? { newDefaultEmail } : {}),
      }
    },

    accountRetryAfterReview: async (input) => {
      await health.retryAfterReview(input.accountID)
      auth.invalidate(input.accountID)
      modelCatalog?.invalidate(input.accountID)
      return { ok: true }
    },

    accountModels: async (input) => {
      let accountID: string
      if (input.accountID !== undefined) {
        accountID = input.accountID
      } else if (input.sessionID !== undefined) {
        const resolved = await profiles.resolveForSession(input.sessionID)
        accountID = resolved.id
      } else {
        const list = await profiles.list()
        const target = list.find((p) => p.currentDefault) ?? list.find((p) => p.builtin) ?? list[0]
        if (target === undefined) {
          return {
            ok: false,
            accountID: "",
            available: false,
            models: [],
            wireModelIds: [],
            fetchedAt: Date.now(),
            error: "no default account available",
          }
        }
        accountID = target.id
      }
      if (modelCatalog === undefined) {
        return {
          ok: false,
          accountID,
          available: false,
          models: [],
          wireModelIds: [],
          fetchedAt: Date.now(),
          error: "model catalog service unavailable",
        }
      }
      const result = await modelCatalog.get(accountID, { force: input.force === true })
      if (!result.ok) {
        return {
          ok: false,
          accountID: result.profileID,
          available: false,
          models: [],
          wireModelIds: [],
          fetchedAt: result.fetchedAt,
          error: result.error,
        }
      }
      const models = result.families.map((family) => ({
        modelId: family.modelId,
        name: family.name,
        tiers: [...family.tiers],
      }))
      return {
        ok: true,
        accountID: result.profileID,
        available: models.length > 0,
        models,
        wireModelIds: result.models.map((model) => model.modelId),
        fetchedAt: result.fetchedAt,
      }
    },

    quotaGet: async (input) => {
      const result = await quota.get(input.accountID, {
        force: input.force === true,
        cacheOnly: input.cacheOnly === true,
      })
      if (!result.ok) {
        return {
          ok: false,
          accountID: input.accountID,
          buckets: [],
          fetchedAt: result.fetchedAt,
          error: result.error,
        }
      }
      return {
        ok: true,
        accountID: input.accountID,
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
      const report = await doctor()
      const active = report.activeProfile
      if (active === undefined) return report
      const status = await readCachedAuthStatus(auth, active.id)
      const accountEmail = status?.accountEmail
      if (accountEmail === undefined || accountEmail === "") return report
      return {
        ...report,
        activeProfile: { ...active, accountEmail },
      }
    },
    sessionCacheState: async (input) => {
      return await router.getSessionCacheState(input.sessionID)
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

  const registration = await ctx.rpc.register(AntigravityDashboardRpc, {
    status: wrap("status"),
    accounts: wrap("accounts"),
    accountAddStart: wrap("accountAddStart"),
    accountAddComplete: wrap("accountAddComplete"),
    accountAddCancel: wrap("accountAddCancel"),
    accountReauthStart: wrap("accountReauthStart"),
    accountReauthComplete: wrap("accountReauthComplete"),
    accountLoginStatus: wrap("accountLoginStatus"),
    accountSelect: wrap("accountSelect"),
    accountSetDefault: wrap("accountSetDefault"),
    accountDelete: wrap("accountDelete"),
    accountRetryAfterReview: wrap("accountRetryAfterReview"),
    accountModels: wrap("accountModels"),
    quotaGet: wrap("quotaGet"),
    settingsList: wrap("settingsList"),
    settingsSave: wrap("settingsSave"),
    migrate: wrap("migrate"),
    doctor: wrap("doctor"),
    sessionCacheState: wrap("sessionCacheState"),
  })

  return {
    emitSessionCacheStateChanged: (updates: SessionCacheStateUpdate[]) => {
      if (updates.length === 0 || registration.events === undefined) return
      void registration.events
        .emit("sessionCacheStateChanged", { updates: jsonReady(updates) })
        .catch((error: unknown) => {
          onDiagnostic?.("debug", "ACP: failed to emit sessionCacheStateChanged event", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
    },
    dispose: async () => {
      for (const key of [...pendingAddLogins.keys()]) {
        cancelPendingAddLogin(key)
      }
      for (const [key, pending] of [...pendingLogins.entries()]) {
        removePendingLogin(key, pending)
      }
      await registration.dispose()
    },
  }
}

async function waitForLoginExit(pending: PendingLogin): Promise<number> {
  let completionTimeout: NodeJS.Timeout | undefined = undefined
  const exitCode = await Promise.race([
    pending.exit,
    new Promise<number>((resolve) => {
      completionTimeout = setTimeout(() => {
        pending.child.kill()
        resolve(-1)
      }, LOGIN_COMPLETION_TIMEOUT_MS)
    }),
  ])
  if (completionTimeout !== undefined) {
    clearTimeout(completionTimeout)
  }
  return exitCode
}

async function checkStagingAuthStatus(input: {
  run: typeof runCommand
  agyPath: string
  home: string
  env: NodeJS.ProcessEnv
}): Promise<{ signedIn: boolean; accountEmail?: string; verification?: LoginVerificationInfo }> {
  try {
    const result = await input.run({
      command: input.agyPath,
      args: ["login", "--status"],
      cwd: input.home,
      env: input.env,
      timeoutMs: STAGING_STATUS_TIMEOUT_MS,
    })
    const signedIn = result.code === 0
    const combined = `${result.stdout}\n${result.stderr}`
    const accountEmail = signedIn ? parseSignedInEmail(combined) : undefined
    const verification = signedIn ? undefined : extractLoginVerification(combined)
    return {
      signedIn,
      ...(accountEmail !== undefined ? { accountEmail } : {}),
      ...(verification !== undefined &&
      (verification.errorKind !== undefined || verification.verificationUrl !== undefined)
        ? { verification }
        : {}),
    }
  } catch {
    // Treat runner errors as unverified so staging is cleaned up fail-closed.
    return { signedIn: false }
  }
}

async function readCachedAuthStatus(auth: AgyAuthService, accountID: string) {
  try {
    return await auth.status(accountID)
  } catch {
    return undefined
  }
}

function shapeBench(bench: BenchRecord) {
  return {
    kind: bench.kind,
    message: bench.message,
    ...(bench.appealUrl !== undefined ? { appealUrl: bench.appealUrl } : {}),
  }
}

function pickAccount(account: ProfileInfo, bench?: BenchRecord, accountEmail?: string) {
  return {
    id: account.id,
    home: account.home,
    builtin: account.builtin,
    ownership: account.ownership,
    currentDefault: account.currentDefault ?? false,
    ...(bench !== undefined ? { bench: shapeBench(bench) } : {}),
    ...(accountEmail !== undefined ? { accountEmail } : {}),
  }
}

function loginFailure(
  home: string,
  message: string,
  url?: string,
  verification?: LoginVerificationInfo,
): {
  ok: false
  message: string
  manualCommand: string
  url?: string
  verificationUrl?: string
  errorKind?: LoginErrorKind
} {
  return {
    ok: false,
    message: verification?.message ?? message,
    manualCommand: `HOME="${home}" agy login --no-browser`,
    ...(url === undefined ? {} : { url }),
    ...(verification?.verificationUrl === undefined
      ? {}
      : { verificationUrl: verification.verificationUrl }),
    ...(verification?.errorKind === undefined ? {} : { errorKind: verification.errorKind }),
  }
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
  return {
    ok: false,
    code: result.code,
    message: result.message,
    ...(result.keys !== undefined ? { keys: result.keys } : {}),
  }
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
  agyPath: string,
  profileHome: string,
  env: NodeJS.ProcessEnv,
): Promise<{ child: ChildProcess; exit: Promise<number>; url?: string; readOutput: () => string }> {
  const child = spawn(agyPath, ["login", "--no-browser"], {
    cwd: profileHome,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  if (child.stdout === null || child.stderr === null || child.stdin === null) {
    throw new Error("failed to open agy login streams")
  }

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  const readOutput = () =>
    `${Buffer.concat(stdoutChunks).toString("utf8")}\n${Buffer.concat(stderrChunks).toString("utf8")}`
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

  return { child, exit, url, readOutput }
}
