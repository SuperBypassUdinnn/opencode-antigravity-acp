// Purpose: Profile lifecycle service for list, create, default selection, session binding/resolution, and deletion of opencode-antigravity-acp profiles.
// Data & Logic Flow: ProfileService re-reads config per call, wraps mutations in withPluginLock, writes only profiles.<id>.home or default_profile, and treats the built-in default profile as undeletable and exempt from max_profiles.
// Key Components: ProfileService, ProfileServiceDeps, ProfileInfo, PROFILE_ID_REGEX, RESERVED_PROFILE_ID, list, create, setDefault, resolveForSession, bindSession, deleteProfile

/**
 * Profile lifecycle service: list, create, default selection, session binding
 * and resolution, and deletion for opencode-antigravity-acp profiles.
 *
 * The effective configuration is re-read through `loadState` on every call and
 * is never mutated in memory. Create and delete mutations are wrapped in
 * `withPluginLock` and write only `profiles.<id>.home` (create) or
 * `default_profile` (set default) to the user config via `writeUserConfig`.
 * The built-in `default` profile always uses `realHome`, is never counted
 * against `max_profiles`, and cannot be deleted.
 */

import { mkdirSync } from "node:fs"
import { join } from "node:path"

import { inspectProfileOwnership, prepareNamedProfileHome, removeProfileHome } from "./home"
import { createSessionProfileStore, type SessionProfileStore } from "./store"
import type { PluginPaths } from "../paths"
import type { LoadedConfig } from "../config/loader"
import { writeUserConfig, withPluginLock } from "../config/writer"

const PROFILE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/
const RESERVED_PROFILE_ID = "default"
const PROFILE_MUTATION_LOCK_FILENAME = "profile-mutations.lock"

export interface ProfileInfo {
  id: string
  home: string
  builtin: boolean
  ownership: "builtin" | "plugin" | "user"
  currentDefault: boolean
}

export interface ProfileServiceDeps {
  paths: PluginPaths
  realHome: string
  loadState: (directory: string) => LoadedConfig
  writeUserConfig: (
    input: Parameters<typeof writeUserConfig>[0],
  ) => Promise<Awaited<ReturnType<typeof writeUserConfig>>>
  sessionBindings: SessionProfileStore
  activity: {
    hasLiveRuntime(profileID: string): boolean
    hasLiveTurn(profileID: string): boolean
  }
  onDiagnostic?: (message: string) => void
}

export class ProfileService {
  private readonly lockTarget: string

  constructor(readonly deps: ProfileServiceDeps) {
    mkdirSync(deps.paths.stateDir, { recursive: true })
    this.lockTarget = join(deps.paths.stateDir, PROFILE_MUTATION_LOCK_FILENAME)
  }

  private readConfig(): LoadedConfig {
    return this.deps.loadState(this.deps.paths.configDir)
  }

  private validateProfileId(profileID: string): void {
    if (profileID === RESERVED_PROFILE_ID) {
      throw new Error(`"${RESERVED_PROFILE_ID}" is a reserved profile id`)
    }
    if (!PROFILE_ID_REGEX.test(profileID)) {
      throw new Error(`invalid profile id: "${profileID}"`)
    }
  }

  private async profileInfo(profileID: string, config: LoadedConfig): Promise<ProfileInfo> {
    const { default_profile } = config.config
    if (profileID === RESERVED_PROFILE_ID) {
      return {
        id: RESERVED_PROFILE_ID,
        home: this.deps.realHome,
        builtin: true,
        ownership: "builtin",
        currentDefault: default_profile === RESERVED_PROFILE_ID,
      }
    }
    const home = config.config.profiles[profileID]?.home
    const ownershipRaw = home === undefined ? "user" : await inspectProfileOwnership(home, profileID)
    return {
      id: profileID,
      home: home ?? this.deps.realHome,
      builtin: false,
      ownership: ownershipRaw === "plugin" ? "plugin" : "user",
      currentDefault: default_profile === profileID,
    }
  }

  async list(): Promise<ProfileInfo[]> {
    const config = this.readConfig()
    const { default_profile } = config.config
    const infos: ProfileInfo[] = [
      {
        id: RESERVED_PROFILE_ID,
        home: this.deps.realHome,
        builtin: true,
        ownership: "builtin",
        currentDefault: default_profile === RESERVED_PROFILE_ID,
      },
    ]
    for (const [id] of Object.entries(config.config.profiles)) {
      infos.push(await this.profileInfo(id, config))
    }
    return infos
  }

  async create(input: { id: string; home?: string }): Promise<ProfileInfo> {
    const { id, home: configuredHome } = input
    this.validateProfileId(id)

    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const profiles = config.config.profiles
      if (Object.prototype.hasOwnProperty.call(profiles, id)) {
        throw new Error(`profile "${id}" already exists`)
      }
      if (Object.keys(profiles).length >= config.config.max_profiles) {
        throw new Error(
          `profile limit reached: ${config.config.max_profiles} named profiles maximum (${RESERVED_PROFILE_ID} is not counted)`,
        )
      }
      const prepared = await prepareNamedProfileHome({
        profileID: id,
        configuredHome,
        paths: this.deps.paths,
        realHome: this.deps.realHome,
        existingProfiles: profiles,
      })
      if (!prepared.ok) {
        throw new Error(prepared.message)
      }
      const { home } = prepared.value

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { profiles: { ...profiles, [id]: { home } } },
        reason: "settings-save",
      })

      return {
        id,
        home,
        builtin: false,
        ownership: prepared.value.ownership,
        currentDefault: config.config.default_profile === id,
      }
    })
  }

  async setDefault(profileID: string): Promise<void> {
    if (profileID !== RESERVED_PROFILE_ID) {
      this.validateProfileId(profileID)
    }

    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const profiles = config.config.profiles
      if (profileID !== RESERVED_PROFILE_ID && !Object.prototype.hasOwnProperty.call(profiles, profileID)) {
        throw new Error(`profile "${profileID}" not found`)
      }

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { default_profile: profileID },
        reason: "settings-save",
      })
    })
  }

  async resolveForSession(sessionID: string): Promise<ProfileInfo> {
    const config = this.readConfig()
    const { default_profile } = config.config
    const bindings = await this.deps.sessionBindings.bindings()
    const bound = bindings[sessionID]

    if (bound !== undefined) {
      const profiles = config.config.profiles
      if (bound === RESERVED_PROFILE_ID || Object.prototype.hasOwnProperty.call(profiles, bound)) {
        return this.profileInfo(bound, config)
      }

      // Stale binding: the bound profile no longer exists. Remove it, bind the
      // current default, and surface the change through onDiagnostic.
      await this.deps.sessionBindings.remove(sessionID)
      await this.deps.sessionBindings.set(sessionID, default_profile)
      this.deps.onDiagnostic?.(
        `session "${sessionID}" was bound to profile "${bound}" which no longer exists; ` +
          `rebound to the current default profile "${default_profile}"`,
      )
      return this.profileInfo(default_profile, config)
    }

    await this.deps.sessionBindings.set(sessionID, default_profile)
    return this.profileInfo(default_profile, config)
  }

  async bindSession(sessionID: string, profileID: string): Promise<{ previous?: string }> {
    if (profileID !== RESERVED_PROFILE_ID) {
      this.validateProfileId(profileID)
    }
    const config = this.readConfig()
    const profiles = config.config.profiles
    if (profileID !== RESERVED_PROFILE_ID && !Object.prototype.hasOwnProperty.call(profiles, profileID)) {
      throw new Error(`profile "${profileID}" not found`)
    }

    const previous = await this.deps.sessionBindings.get(sessionID)
    await this.deps.sessionBindings.set(sessionID, profileID)
    return previous === undefined ? {} : { previous }
  }

  async deleteProfile(
    profileID: string,
    options: { deleteHome: boolean },
  ): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }> {
    if (profileID === RESERVED_PROFILE_ID) {
      throw new Error(`the built-in "${RESERVED_PROFILE_ID}" profile cannot be deleted`)
    }
    this.validateProfileId(profileID)

    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const profiles = config.config.profiles
      if (!Object.prototype.hasOwnProperty.call(profiles, profileID)) {
        throw new Error(`profile "${profileID}" not found`)
      }
      const profileEntry = profiles[profileID]
      if (profileEntry === undefined) {
        throw new Error(`profile "${profileID}" not found`)
      }
      if (config.config.default_profile === profileID) {
        throw new Error(
          `profile "${profileID}" is the current default_profile; switch the default with setDefault before deleting`,
        )
      }
      if (this.deps.activity.hasLiveRuntime(profileID) || this.deps.activity.hasLiveTurn(profileID)) {
        throw new Error(`profile "${profileID}" has a live runtime or turn; deletion is blocked`)
      }

      const home = profileEntry.home
      const nextProfiles = { ...profiles }
      delete nextProfiles[profileID]

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { profiles: nextProfiles },
        reason: "settings-save",
      })

      // Dormant session bindings are cleared only after the profile has been
      // deleted from the config.
      const clearedSessions = await this.deps.sessionBindings.removeProfileBindings(profileID)

      const ownership = await inspectProfileOwnership(home, profileID)
      let homeStatus: "removed" | "retained" | "not-owned"
      if (ownership === "plugin" && options.deleteHome) {
        homeStatus = (await removeProfileHome(home, profileID)) === "removed" ? "removed" : "retained"
      } else if (ownership === "plugin") {
        homeStatus = "retained"
      } else {
        homeStatus = "not-owned"
      }

      return { deleted: true, clearedSessions, homeStatus }
    })
  }
}
