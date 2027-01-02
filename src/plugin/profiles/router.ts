// Purpose: Request router that dispatches ACP fetch calls to the selected account's isolated runtime stack based on x-opencode-session-id.
// Data & Logic Flow: fetch reads the session header, refuses immediately with NO_ACCOUNT_ERROR_MESSAGE when zero accounts exist, binds unmapped sessions to the default account, rejects benched accounts, resolves the model's stack, and dispatches to that account's stack only.
// Key Components: ProfileRequestRouter, ProfileRequestRouterOptions, ProfileSelectResult, NO_ACCOUNT_ERROR_MESSAGE, modelIdFromUrl

/**
 * Request router that dispatches ACP fetch calls to the selected profile's
 * isolated runtime stack.
 *
 * Routing is driven by the `x-opencode-session-id` header: an unmapped session
 * is bound to the current `default_account`, headerless requests run on the
 * current default account without persisting a binding, and every request
 * dispatches to its selected account's stack only. When zero accounts exist,
 * requests fail immediately with `NO_ACCOUNT_ERROR_MESSAGE`.
 */

import type { SessionCacheStateUpdate } from "../acp/ports"
import type { ProfileInfo } from "./service"
import { NO_ACCOUNT_ERROR_MESSAGE, ProfileService } from "./service"
import { ProfileRuntimeManager } from "./runtime-manager"
import type { ProfileStack } from "./runtime-manager"
import type { SessionProfileStore } from "./store"
import type { ProfileHealthService } from "./health"

export { NO_ACCOUNT_ERROR_MESSAGE }

function requestHeaders(input: string | URL | Request, init?: RequestInit): Headers {
  if (input instanceof Request) {
    return input.headers
  }
  return init?.headers !== undefined ? new Headers(init.headers) : new Headers()
}

/** Extracts the ACP model id from a `models/<id>:streamGenerateContent|generateContent` URL. */
function modelIdFromUrl(input: string | URL | Request): string | undefined {
  const url = input instanceof URL ? input : input instanceof Request ? new URL(input.url) : new URL(String(input))
  const m = url.pathname.match(/\/models\/([^/:]+):(?:streamGenerateContent|generateContent)$/)
  return m ? m[1] : undefined
}

export interface ProfileRequestRouterOptions {
  manager: ProfileRuntimeManager
  profileService: ProfileService
  sessionBindings: SessionProfileStore
  // Health service used to reject turns on benched profiles before they are
  // dispatched to a stack.
  healthService: ProfileHealthService
  // Whether context replay into a fresh agy session on another profile is
  // supported (spike S6). When false, switching a session that has stored
  // history is refused with `replay-required`.
  replaySupported?: boolean
  // Optional structured diagnostic sink for profile-switch events.
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

export type ProfileSelectResult =
  | {
      ok: true
      previous?: string
      unchanged?: boolean
      hadStoredSession?: boolean
      continuedConversation?: boolean
    }
  | { ok: false; code: "replay-required" | "profile-not-found" | "profile-benched"; message: string }

function formatBenchMessage(bench: { message: string; appealUrl?: string }): string {
  return `${bench.message}${bench.appealUrl ? " " + bench.appealUrl : ""}`.trim()
}

/**
 * The result of `ProfileRequestRouter.resolveTurnStack`: the resolved profile
 * and its per-model runtime stack, computed with the exact same profile
 * resolution, benching, and stack lookup as `fetch()`.
 */
export interface ResolvedTurnStack {
  profile: ProfileInfo
  stack: ProfileStack
}

/**
 * Routes ACP `fetch` requests to the profile stack bound to the requesting
 * OpenCode session, binding unmapped sessions to the current default.
 */
export class ProfileRequestRouter {
  private readonly manager: ProfileRuntimeManager
  private readonly profileService: ProfileService
  private readonly sessionBindings: SessionProfileStore
  private readonly healthService: ProfileHealthService
  private readonly replaySupported: boolean
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void

  constructor(opts: ProfileRequestRouterOptions) {
    this.manager = opts.manager
    this.profileService = opts.profileService
    this.sessionBindings = opts.sessionBindings
    this.healthService = opts.healthService
    this.replaySupported = opts.replaySupported ?? true
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const sessionID = requestHeaders(input, init).get("x-opencode-session-id") ?? undefined
    const modelId = modelIdFromUrl(input)
    let stack: ProfileStack
    if (modelId !== undefined) {
      stack = (await this.resolveTurnStack(sessionID, modelId)).stack
    } else {
      const profile = await this.resolveProfile(sessionID)
      await this.throwIfBenched(profile)
      stack = this.manager.getStack(profile)
    }
    return stack.transport.fetch(input, init)
  }

  /**
   * Resolve the profile and per-model stack for a turn using the exact same
   * `resolveProfile`, `throwIfBenched`, and `manager.getStackForModel` logic
   * as `fetch()`. Zero routing or benching logic is duplicated here.
   */
  async resolveTurnStack(sessionID: string | undefined, modelId: string): Promise<ResolvedTurnStack> {
    const profile = await this.resolveProfile(sessionID)
    await this.throwIfBenched(profile)
    const stack = await this.manager.getStackForModel(profile, modelId)
    return { profile, stack }
  }

  async ensureDefaultConnection(): Promise<void> {
    const profile = await this.resolveProfile(undefined)
    await this.throwIfBenched(profile)
    const stack = this.manager.getStack(profile)
    await stack.transport.ensureConnection()
  }

  /**
   * Reject the request before spawning or dispatching when the resolved
   * profile is benched. The thrown error carries the stored message and appeal
   * URL so the caller can surface them to the user.
   */
  private async throwIfBenched(profile: ProfileInfo): Promise<void> {
    const bench = await this.healthService.get(profile.id)
    if (bench !== undefined) {
      throw new Error(formatBenchMessage(bench))
    }
  }

  async resolveProfileForRequest(input: string | URL | Request, init?: RequestInit): Promise<ProfileInfo> {
    const sessionID = requestHeaders(input, init).get("x-opencode-session-id") ?? undefined
    return this.resolveProfile(sessionID)
  }

  async selectSessionProfile(sessionID: string, profileID: string): Promise<ProfileSelectResult> {
    const profiles = await this.profileService.list()
    const target = profiles.find((profile) => profile.id === profileID)
    if (target === undefined) {
      return { ok: false, code: "profile-not-found", message: `profile "${profileID}" not found` }
    }

    // Refuse benched targets before checking same-profile no-op or mutating
    // any binding/storage state.
    const bench = await this.healthService.get(profileID)
    if (bench !== undefined) {
      return { ok: false, code: "profile-benched", message: formatBenchMessage(bench) }
    }

    const previous = await this.sessionBindings.get(sessionID)
    if (previous === profileID) {
      return { ok: true, previous, unchanged: true, hadStoredSession: false }
    }

    const hasStored = previous !== undefined ? await this.manager.hasStoredSession(previous, sessionID) : false
    const sharedContinuity = this.manager.usesSharedConversations(previous, profileID)

    if (hasStored && sharedContinuity && previous !== undefined) {
      const { clearedKeysCount } = await this.manager.prepareProfileSwitch(previous, profileID, sessionID)
      await this.profileService.bindSession(sessionID, profileID)
      this.manager.markSessionCold(previous, sessionID, "account")
      this.onDiagnostic("debug", "ACP: session profile switched", {
        openCodeSessionID: sessionID,
        previousProfileID: previous,
        targetProfileID: profileID,
        hadStoredSession: true,
        clearedKeysCount,
        continuedConversation: true,
      })
      return {
        ok: true,
        previous,
        unchanged: false,
        hadStoredSession: true,
        continuedConversation: true,
      }
    }

    if (hasStored && !this.replaySupported) {
      return {
        ok: false,
        code: "replay-required",
        message: `session "${sessionID}" has stored history on profile "${previous}"; switching profiles requires context replay, which is not supported`,
      }
    }

    // Clear and await all four ACP keys on the previous profile before
    // rebinding directly (no intermediate sessionBindings.remove() window).
    const clearedKeysCount =
      previous !== undefined ? await this.manager.clearSessionRecords(previous, sessionID) : 0

    await this.profileService.bindSession(sessionID, profileID)
    if (previous !== undefined && previous !== profileID) {
      this.manager.markSessionCold(previous, sessionID, "account")
    }
    this.onDiagnostic(
      hasStored ? "warn" : "debug",
      "ACP: session profile switched",
      {
        openCodeSessionID: sessionID,
        previousProfileID: previous ?? null,
        targetProfileID: profileID,
        hadStoredSession: hasStored,
        clearedKeysCount,
      },
    )
    return {
      ok: true,
      previous: previous ?? undefined,
      unchanged: false,
      hadStoredSession: hasStored,
      ...(hasStored ? { continuedConversation: false } : {}),
    }
  }

  async getSessionCacheState(sessionID: string): Promise<SessionCacheStateUpdate> {
    const profileID = await this.sessionBindings.get(sessionID)
    if (profileID === undefined) {
      return { sessionID, state: "unknown" }
    }
    const live = this.manager.getSessionCacheState(profileID, sessionID)
    if (live !== undefined) {
      return live
    }
    const last = this.manager.getLastSessionCacheState(sessionID)
    if (last !== undefined && last.state === "cold" && last.reason === "account") {
      return last
    }
    const hasStored = await this.manager.hasStoredSession(profileID, sessionID)
    return hasStored
      ? { sessionID, state: "cold", reason: "restart" }
      : { sessionID, state: "unknown" }
  }

  async dispose(): Promise<void> {
    await this.manager.dispose()
  }

  private async resolveProfile(sessionID: string | undefined): Promise<ProfileInfo> {
    const profiles = await this.profileService.list()
    if (profiles.length === 0) {
      throw new Error(NO_ACCOUNT_ERROR_MESSAGE)
    }
    if (sessionID !== undefined) {
      return this.profileService.resolveForSession(sessionID)
    }
    const profile =
      profiles.find((p) => p.currentDefault) ??
      profiles.find((p) => p.builtin === true) ??
      profiles[0]
    if (profile === undefined) {
      throw new Error(NO_ACCOUNT_ERROR_MESSAGE)
    }
    return profile
  }
}
