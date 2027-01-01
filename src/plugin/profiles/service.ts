// Purpose: Account lifecycle service for list, registerPromotedAccount, create, setDefault, resolveForSession, bindSession, and uniform deleteProfile under Config v3.
// Data & Logic Flow: ProfileService re-reads config per call, wraps mutations in withPluginLock, persists accounts and default_account, treats derived-root accounts uniformly (including migrated system), supports deleting down to zero accounts with default auto-promotion, and cleans up bindings, email hashes, and health benches on delete.
// Key Components: ProfileService, ProfileServiceDeps, ProfileInfo, DeleteProfileResult, NO_ACCOUNT_ERROR_MESSAGE, isDefaultHomeProfile, usesBuiltinDerivedRoot

/**
 * Account lifecycle service under Config v3.
 *
 * The effective configuration is re-read through `loadState` on every call and
 * is never mutated in memory. Mutations are wrapped in `withPluginLock` and
 * persist only `accounts` and `default_account` via `writeUserConfig`. There
 * is no saved-account cap; live process concurrency remains bounded by
 * `acp_max_concurrent_children`.
 *
 * When derived roots are active (`acp_gemini_dir === ""` and
 * `acp_mcp_scope === "managed"`), migrated `system` is a regular deletable
 * account (`builtin: false`) and a fresh install starts with zero accounts.
 * `legacyMode` remains solely as an internal escape hatch when explicit
 * `acp_gemini_dir` or non-`managed` `acp_mcp_scope` is configured, or when
 * `migrateLegacyManagedRoot` falls back after a rename error.
 */

import { mkdirSync } from "node:fs"
import { join } from "node:path"

import {
  builtinProfileHome,
  ensureBuiltinProfileHome,
  inspectProfileOwnership,
  migrateLegacyManagedRoot,
  prepareNamedProfileHome,
  pruneStaleStagingHomes,
  removeProfileHome,
  type ManagedMigrationResult,
} from "./home"
import { RESERVED_LEGACY_PROFILE_ID, type SessionProfileStore } from "./store"
import type { PluginPaths } from "../paths"
import type { LoadedConfig } from "../config/loader"
import { isValidAccountId, managedGeminiDir, type AntigravityConfig } from "../config/schema"
import { writeUserConfig, withPluginLock } from "../config/writer"
import type { ProfileHealthStore } from "./health"
import type { AccountEmailHashStore } from "./email-hashes"

export const NO_ACCOUNT_ERROR_MESSAGE =
  "No Antigravity account configured. Open /antigravity -> Accounts -> Add account to sign in."
const BUILTIN_LEGACY_NAME = "system"
const PROFILE_MUTATION_LOCK_FILENAME = "profile-mutations.lock"
const MAX_PARENT_INHERIT_DEPTH = 8

export interface ProfileInfo {
  id: string
  home: string
  builtin: boolean
  ownership: "builtin" | "plugin" | "user"
  currentDefault: boolean
  legacyMode?: boolean
}

export interface DeleteProfileResult {
  deleted: true
  clearedSessions: string[]
  homeStatus: "removed" | "retained" | "not-owned"
  newDefaultAccountID?: string
}

/**
 * True only when the built-in profile is running in legacy real-HOME mode
 * (escape hatch or migration fallback) where file-token storage must not be
 * pinned.
 */
export function isDefaultHomeProfile(
  profile: Pick<ProfileInfo, "builtin" | "legacyMode">,
): boolean {
  return profile.builtin && profile.legacyMode === true
}

/**
 * True when config allows derived plugin-owned home roots instead of the
 * legacy real-HOME escape hatch.
 */
export function usesBuiltinDerivedRoot(
  config: Pick<AntigravityConfig, "acp_gemini_dir" | "acp_mcp_scope">,
): boolean {
  return config.acp_gemini_dir === "" && config.acp_mcp_scope === "managed"
}

export interface ProfileServiceDeps {
  paths: PluginPaths
  realHome: string
  loadState: (directory: string) => LoadedConfig
  writeUserConfig: (
    input: Parameters<typeof writeUserConfig>[0],
  ) => Promise<Awaited<ReturnType<typeof writeUserConfig>>>
  sessionBindings: SessionProfileStore
  healthStore?: ProfileHealthStore
  emailHashStore?: AccountEmailHashStore
  disposeProfileStack?: (profileID: string) => Promise<void>
  managedGeminiRoot?: () => string
  migrationRename?: Parameters<typeof migrateLegacyManagedRoot>[0]["rename"]
  activity: {
    hasLiveRuntime(profileID: string): boolean
    hasLiveTurn(profileID: string): boolean
  }
  parentSessionID?: (sessionID: string) => Promise<string | undefined>
  onDiagnostic?: (message: string) => void
}

export class ProfileService {
  private readonly lockTarget: string
  private migrationResult: ManagedMigrationResult | undefined

  constructor(readonly deps: ProfileServiceDeps) {
    mkdirSync(deps.paths.stateDir, { recursive: true })
    this.lockTarget = join(deps.paths.stateDir, PROFILE_MUTATION_LOCK_FILENAME)
    try {
      pruneStaleStagingHomes(deps.paths)
    } catch (err) {
      deps.onDiagnostic?.(
        `failed to prune stale staging homes: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private readConfig(): LoadedConfig {
    return this.deps.loadState(this.deps.paths.configDir)
  }

  private validateAccountId(accountID: string): void {
    if (!isValidAccountId(accountID)) {
      throw new Error(`invalid account id: "${accountID}"`)
    }
  }

  private isLegacyEscapeHatch(config: LoadedConfig): boolean {
    return !usesBuiltinDerivedRoot(config.config)
  }

  private legacyBuiltinProfileInfo(config: LoadedConfig): ProfileInfo {
    const { default_account, accounts } = config.config
    const currentDefault =
      default_account === "" ||
      default_account === BUILTIN_LEGACY_NAME ||
      default_account === RESERVED_LEGACY_PROFILE_ID ||
      !Object.prototype.hasOwnProperty.call(accounts, default_account)
    return {
      id: BUILTIN_LEGACY_NAME,
      home: this.deps.realHome,
      builtin: true,
      ownership: "builtin",
      legacyMode: true,
      currentDefault,
    }
  }

  private ensureLegacyMigrationChecked(): ManagedMigrationResult {
    if (this.migrationResult === undefined) {
      const builtinHome = builtinProfileHome(this.deps.paths)
      const legacyRoot = (this.deps.managedGeminiRoot ?? managedGeminiDir)()
      const migrated = migrateLegacyManagedRoot({
        builtinHome,
        legacyRoot,
        rename: this.deps.migrationRename,
        onDiagnostic: (_level, message) => this.deps.onDiagnostic?.(message),
      })
      this.migrationResult = migrated
      if (migrated.status === "migrated") {
        this.deps.onDiagnostic?.(
          `account "${BUILTIN_LEGACY_NAME}" root migrated from ${migrated.from} to ${migrated.to}; ` +
            "one-time sign-in required via Accounts -> Re-auth",
        )
      } else if (migrated.status === "fallback-legacy") {
        this.deps.onDiagnostic?.(
          `account "${BUILTIN_LEGACY_NAME}" migration from ${migrated.from} failed ` +
            `(${migrated.errorCode ?? "unknown"}: ${migrated.message}); staying in legacy mode`,
        )
      }
    }
    return this.migrationResult
  }

  private async accountInfo(accountID: string, config: LoadedConfig): Promise<ProfileInfo> {
    const { default_account, accounts } = config.config
    const escapeHatch = this.isLegacyEscapeHatch(config)

    if (escapeHatch && (accountID === BUILTIN_LEGACY_NAME || accountID === RESERVED_LEGACY_PROFILE_ID)) {
      return this.legacyBuiltinProfileInfo(config)
    }

    const entry = accounts[accountID]
    const currentDefault =
      default_account === accountID ||
      (accountID === BUILTIN_LEGACY_NAME && default_account === RESERVED_LEGACY_PROFILE_ID)

    if (!escapeHatch && accountID === BUILTIN_LEGACY_NAME && entry?.home === builtinProfileHome(this.deps.paths)) {
      const migration = this.ensureLegacyMigrationChecked()
      if (migration.status === "fallback-legacy") {
        return {
          id: BUILTIN_LEGACY_NAME,
          home: this.deps.realHome,
          builtin: true,
          ownership: "builtin",
          legacyMode: true,
          currentDefault,
        }
      }
      const prepared = ensureBuiltinProfileHome({
        paths: this.deps.paths,
        profileID: BUILTIN_LEGACY_NAME,
      })
      return {
        id: BUILTIN_LEGACY_NAME,
        home: prepared.home,
        builtin: false,
        ownership: "plugin",
        currentDefault,
      }
    }

    const home = entry?.home
    const ownershipRaw = home === undefined ? "user" : await inspectProfileOwnership(home, accountID)
    return {
      id: accountID,
      home: home ?? this.deps.realHome,
      builtin: false,
      ownership: ownershipRaw === "plugin" ? "plugin" : "user",
      currentDefault,
    }
  }

  private resolveTargetDefault(config: LoadedConfig): string | undefined {
    const { default_account, accounts } = config.config
    const escapeHatch = this.isLegacyEscapeHatch(config)
    if (escapeHatch) {
      if (default_account === "" || default_account === RESERVED_LEGACY_PROFILE_ID) {
        return BUILTIN_LEGACY_NAME
      }
      if (default_account === BUILTIN_LEGACY_NAME || Object.prototype.hasOwnProperty.call(accounts, default_account)) {
        return default_account
      }
      return BUILTIN_LEGACY_NAME
    }
    if (default_account === RESERVED_LEGACY_PROFILE_ID && Object.prototype.hasOwnProperty.call(accounts, BUILTIN_LEGACY_NAME)) {
      return BUILTIN_LEGACY_NAME
    }
    if (default_account !== "" && Object.prototype.hasOwnProperty.call(accounts, default_account)) {
      return default_account
    }
    return Object.keys(accounts)[0]
  }

  private isValidAccount(accountID: string, config: LoadedConfig): boolean {
    if (this.isLegacyEscapeHatch(config) && (accountID === BUILTIN_LEGACY_NAME || accountID === RESERVED_LEGACY_PROFILE_ID)) {
      return true
    }
    if (accountID === RESERVED_LEGACY_PROFILE_ID) {
      return Object.prototype.hasOwnProperty.call(config.config.accounts, BUILTIN_LEGACY_NAME)
    }
    return Object.prototype.hasOwnProperty.call(config.config.accounts, accountID)
  }

  async list(): Promise<ProfileInfo[]> {
    const config = this.readConfig()
    const infos: ProfileInfo[] = []
    if (this.isLegacyEscapeHatch(config)) {
      infos.push(this.legacyBuiltinProfileInfo(config))
    }
    for (const [id] of Object.entries(config.config.accounts)) {
      if (this.isLegacyEscapeHatch(config) && id === BUILTIN_LEGACY_NAME) {
        continue
      }
      infos.push(await this.accountInfo(id, config))
    }
    return infos
  }

  /**
   * Register a promoted staging account home under `config.accounts`.
   * Automatically sets `default_account` when none is currently set.
   */
  async registerPromotedAccount(
    accountID: string,
    home: string,
  ): Promise<{ profile: ProfileInfo; becameDefault: boolean }> {
    this.validateAccountId(accountID)
    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const accounts = config.config.accounts
      if (Object.prototype.hasOwnProperty.call(accounts, accountID)) {
        throw new Error(`account "${accountID}" already exists`)
      }
      const nextAccounts = { ...accounts, [accountID]: { home } }
      const becameDefault = Object.keys(accounts).length === 0 || config.config.default_account === ""
      const updates: Record<string, unknown> = { accounts: nextAccounts }
      if (becameDefault) {
        updates.default_account = accountID
      }

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates,
        reason: "settings-save",
      })

      const ownershipRaw = await inspectProfileOwnership(home, accountID)
      return {
        profile: {
          id: accountID,
          home,
          builtin: false,
          ownership: ownershipRaw === "plugin" ? "plugin" : "user",
          currentDefault: becameDefault,
        },
        becameDefault,
      }
    })
  }

  async create(input: { id: string; home?: string }): Promise<ProfileInfo> {
    const { id, home: configuredHome } = input
    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      this.validateAccountId(id)
      const accounts = config.config.accounts
      if (this.isLegacyEscapeHatch(config) && id === BUILTIN_LEGACY_NAME) {
        throw new Error(`account "${id}" is reserved`)
      }
      if (Object.prototype.hasOwnProperty.call(accounts, id)) {
        throw new Error(`account "${id}" already exists`)
      }
      const prepared = await prepareNamedProfileHome({
        profileID: id,
        configuredHome,
        paths: this.deps.paths,
        realHome: this.deps.realHome,
        existingProfiles: accounts,
      })
      if (!prepared.ok) {
        throw new Error(prepared.message)
      }
      const { home } = prepared.value
      const becameDefault = config.config.default_account === ""
      const updates: Record<string, unknown> = {
        accounts: { ...accounts, [id]: { home } },
      }
      if (becameDefault) {
        updates.default_account = id
      }

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates,
        reason: "settings-save",
      })

      return {
        id,
        home,
        builtin: false,
        ownership: prepared.value.ownership,
        currentDefault: becameDefault || config.config.default_account === id,
      }
    })
  }

  async setDefault(accountID: string): Promise<void> {
    const config = this.readConfig()
    const isLegacyBuiltin =
      this.isLegacyEscapeHatch(config) &&
      (accountID === BUILTIN_LEGACY_NAME || accountID === RESERVED_LEGACY_PROFILE_ID)
    if (!isLegacyBuiltin) {
      this.validateAccountId(accountID)
      if (!Object.prototype.hasOwnProperty.call(config.config.accounts, accountID)) {
        throw new Error(`account "${accountID}" not found`)
      }
    }

    return withPluginLock(this.lockTarget, async () => {
      const latest = this.readConfig()
      const accounts = latest.config.accounts
      if (!isLegacyBuiltin && !Object.prototype.hasOwnProperty.call(accounts, accountID)) {
        throw new Error(`account "${accountID}" not found`)
      }

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { default_account: accountID },
        reason: "settings-save",
      })
    })
  }

  async resolveForSession(sessionID: string): Promise<ProfileInfo> {
    const config = this.readConfig()
    const defaultTarget = this.resolveTargetDefault(config)
    if (defaultTarget === undefined) {
      throw new Error(NO_ACCOUNT_ERROR_MESSAGE)
    }

    const bindings = await this.deps.sessionBindings.bindings()
    const bound = bindings[sessionID]

    const resolveAlias = (candidate: string): string => {
      if (candidate === RESERVED_LEGACY_PROFILE_ID) {
        if (this.isLegacyEscapeHatch(config) || Object.prototype.hasOwnProperty.call(config.config.accounts, BUILTIN_LEGACY_NAME)) {
          return BUILTIN_LEGACY_NAME
        }
      }
      return candidate
    }

    if (bound !== undefined) {
      const resolved = resolveAlias(bound)
      if (this.isValidAccount(resolved, config)) {
        return this.accountInfo(resolved, config)
      }

      await this.deps.sessionBindings.remove(sessionID)
      await this.deps.sessionBindings.set(sessionID, defaultTarget)
      this.deps.onDiagnostic?.(
        `session "${sessionID}" was bound to account "${bound}" which no longer exists; ` +
          `rebound to the current default account "${defaultTarget}"`,
      )
      return this.accountInfo(defaultTarget, config)
    }

    const inherited = await this.findInheritedAccount(sessionID, bindings, config)
    const target = resolveAlias(inherited ?? defaultTarget)
    await this.deps.sessionBindings.set(sessionID, target)
    return this.accountInfo(target, config)
  }

  private async findInheritedAccount(
    sessionID: string,
    bindings: Record<string, string>,
    config: LoadedConfig,
  ): Promise<string | undefined> {
    const resolveParent = this.deps.parentSessionID
    if (resolveParent === undefined) return undefined

    const visited = new Set<string>([sessionID])
    let current = sessionID
    for (let depth = 0; depth < MAX_PARENT_INHERIT_DEPTH; depth += 1) {
      let parentID: string | undefined
      try {
        parentID = await resolveParent(current)
      } catch (err) {
        this.deps.onDiagnostic?.(
          `failed to resolve parent session for "${current}"; falling back to default_account: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
        return undefined
      }
      if (parentID === undefined || parentID.length === 0 || visited.has(parentID)) {
        return undefined
      }
      visited.add(parentID)
      const parentBound = bindings[parentID]
      if (parentBound !== undefined) {
        return this.isValidAccount(parentBound, config) ? parentBound : undefined
      }
      current = parentID
    }
    return undefined
  }

  async bindSession(sessionID: string, accountID: string): Promise<{ previous?: string }> {
    const config = this.readConfig()
    const isLegacyBuiltin =
      this.isLegacyEscapeHatch(config) &&
      (accountID === BUILTIN_LEGACY_NAME || accountID === RESERVED_LEGACY_PROFILE_ID)
    if (!isLegacyBuiltin) {
      this.validateAccountId(accountID)
      if (!Object.prototype.hasOwnProperty.call(config.config.accounts, accountID)) {
        throw new Error(`account "${accountID}" not found`)
      }
    }

    const previous = await this.deps.sessionBindings.get(sessionID)
    await this.deps.sessionBindings.set(sessionID, accountID)
    return previous === undefined ? {} : { previous }
  }

  async deleteProfile(
    accountID: string,
    options: { deleteHome: boolean },
  ): Promise<DeleteProfileResult> {
    const config = this.readConfig()
    if (
      this.isLegacyEscapeHatch(config) &&
      (accountID === BUILTIN_LEGACY_NAME || accountID === RESERVED_LEGACY_PROFILE_ID)
    ) {
      throw new Error(`the built-in "${BUILTIN_LEGACY_NAME}" profile cannot be deleted`)
    }
    this.validateAccountId(accountID)

    return withPluginLock(this.lockTarget, async () => {
      const latest = this.readConfig()
      if (
        this.isLegacyEscapeHatch(latest) &&
        (accountID === BUILTIN_LEGACY_NAME || accountID === RESERVED_LEGACY_PROFILE_ID)
      ) {
        throw new Error(`the built-in "${BUILTIN_LEGACY_NAME}" profile cannot be deleted`)
      }
      const accounts = latest.config.accounts
      if (!Object.prototype.hasOwnProperty.call(accounts, accountID)) {
        throw new Error(`account "${accountID}" not found`)
      }
      const accountEntry = accounts[accountID]
      if (accountEntry === undefined) {
        throw new Error(`account "${accountID}" not found`)
      }
      if (
        !this.isLegacyEscapeHatch(latest) &&
        accountID === BUILTIN_LEGACY_NAME &&
        accountEntry.home === builtinProfileHome(this.deps.paths)
      ) {
        const migration = this.ensureLegacyMigrationChecked()
        if (migration.status === "fallback-legacy") {
          throw new Error(`the built-in "${BUILTIN_LEGACY_NAME}" profile cannot be deleted`)
        }
      }
      if (this.deps.activity.hasLiveTurn(accountID)) {
        throw new Error(`account "${accountID}" has a live turn; deletion is blocked`)
      }

      const home = accountEntry.home
      const nextAccounts = { ...accounts }
      delete nextAccounts[accountID]
      const remainingIDs = Object.keys(nextAccounts)
      const wasDefault =
        latest.config.default_account === accountID ||
        (accountID === BUILTIN_LEGACY_NAME && latest.config.default_account === RESERVED_LEGACY_PROFILE_ID)

      let newDefaultAccountID: string | undefined
      const updates: Record<string, unknown> = { accounts: nextAccounts }
      if (wasDefault) {
        newDefaultAccountID = remainingIDs[0]
        updates.default_account = newDefaultAccountID ?? ""
      } else if (remainingIDs.length === 0) {
        updates.default_account = ""
      }

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates,
        reason: "settings-save",
      })

      if (this.deps.disposeProfileStack !== undefined) {
        try {
          await this.deps.disposeProfileStack(accountID)
        } catch (err) {
          this.deps.onDiagnostic?.(
            `failed to dispose runtime stack for deleted account "${accountID}": ` +
              `${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      // Clear bindings, email hash, and health bench only after config deletion.
      // acp/session/* records are keyed by OpenCode session ID and stay untouched.
      const clearedSessions = await this.deps.sessionBindings.removeProfileBindings(accountID)
      await this.deps.emailHashStore?.remove(accountID)
      await this.deps.healthStore?.removeBench(accountID)

      const ownership = await inspectProfileOwnership(home, accountID)
      let homeStatus: "removed" | "retained" | "not-owned"
      if (ownership === "plugin" && options.deleteHome) {
        homeStatus = (await removeProfileHome(home, accountID)) === "removed" ? "removed" : "retained"
      } else if (ownership === "plugin") {
        homeStatus = "retained"
      } else {
        homeStatus = "not-owned"
      }

      return {
        deleted: true,
        clearedSessions,
        homeStatus,
        ...(newDefaultAccountID !== undefined ? { newDefaultAccountID } : {}),
      }
    })
  }
}
