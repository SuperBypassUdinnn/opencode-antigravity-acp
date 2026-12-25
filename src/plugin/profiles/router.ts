// Purpose: Request router that dispatches ACP fetch calls to the selected profile's isolated runtime stack based on x-opencode-session-id.
// Data & Logic Flow: fetch reads the session header, binds unmapped sessions to the default profile, rejects benched profiles, resolves the model's stack, and dispatches to that profile's stack only.
// Key Components: ProfileRequestRouter, ProfileRequestRouterOptions, ProfileSelectResult, DEFAULT_PROFILE_ID, modelIdFromUrl

/**
 * Request router that dispatches ACP fetch calls to the selected profile's
 * isolated runtime stack.
 *
 * Routing is driven by the `x-opencode-session-id` header: an unmapped session
 * is bound to the current `default_profile`, headerless requests run on the
 * built-in `default` profile without persisting a binding, and every request
 * dispatches to its selected profile's stack only -- there is never a silent
 * fallback to another profile.
 */

import type { ProfileInfo } from "./service"
import { ProfileService } from "./service"
import { ProfileRuntimeManager } from "./runtime-manager"
import type { SessionProfileStore } from "./store"
import type { ProfileHealthService } from "./health"

function requestHeaders(input: string | URL | Request, init?: RequestInit): Headers {
  if (input instanceof Request) {
    return input.headers
  }
  return init?.headers !== undefined ? new Headers(init.headers) : new Headers()
}

const DEFAULT_PROFILE_ID = "default"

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
}

export type ProfileSelectResult =
  | { ok: true; previous?: string }
  | { ok: false; code: "replay-required" | "profile-not-found"; message: string }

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

  constructor(opts: ProfileRequestRouterOptions) {
    this.manager = opts.manager
    this.profileService = opts.profileService
    this.sessionBindings = opts.sessionBindings
    this.healthService = opts.healthService
    this.replaySupported = opts.replaySupported ?? true
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const sessionID = requestHeaders(input, init).get("x-opencode-session-id") ?? undefined
    const profile = await this.resolveProfile(sessionID)
    await this.throwIfBenched(profile)
    const modelId = modelIdFromUrl(input)
    const stack = modelId !== undefined ? await this.manager.getStackForModel(profile, modelId) : this.manager.getStack(profile)
    return stack.transport.fetch(input, init)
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
      throw new Error(`${bench.message}${bench.appealUrl ? " " + bench.appealUrl : ""}`.trim())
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

    const previous = await this.sessionBindings.get(sessionID)
    const currentProfileID = previous ?? DEFAULT_PROFILE_ID
    const hasStored = previous !== undefined ? await this.manager.hasStoredSession(currentProfileID, sessionID) : false

    if (hasStored && !this.replaySupported) {
      return {
        ok: false,
        code: "replay-required",
        message: `session "${sessionID}" has stored history on profile "${currentProfileID}"; switching profiles requires context replay, which is not supported`,
      }
    }

    if (hasStored) {
      // Clear the old in-memory ACP mapping and the persisted session binding
      // for this session before rebinding; the next turn replays the full
      // OpenCode transcript on the target profile's fresh stack (S6).
      await this.manager.clearSession(sessionID)
    }

    await this.profileService.bindSession(sessionID, profileID)
    return { ok: true, previous: previous ?? undefined }
  }

  async dispose(): Promise<void> {
    await this.manager.dispose()
  }

  private async resolveProfile(sessionID: string | undefined): Promise<ProfileInfo> {
    if (sessionID !== undefined) {
      return this.profileService.resolveForSession(sessionID)
    }
    const profiles = await this.profileService.list()
    const profile = profiles.find((p) => p.id === DEFAULT_PROFILE_ID)
    if (profile === undefined) {
      throw new Error(`the built-in "${DEFAULT_PROFILE_ID}" profile is not available`)
    }
    return profile
  }
}
