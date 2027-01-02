// Purpose: Per-profile ACP runtime management creating one lazy ProfileStack (transport + runtime) per profile with a profile-specific child env and isolated gemini root.
// Data & Logic Flow: getStack and getStackForModel return the lazy per-profile stack, pin AGY_CLI_AUTO_COMPACT_OVERRIDE to 99% so OpenCode manages compaction, keep the real HOME with cache paths, and point named profiles at --gemini-dir <profile.home>/.gemini.
// Key Components: ProfileRuntimeManager, ProfileStack, ProfileRuntimeManagerOptions, getStack, getStackForModel, createStack

/**
 * Per-profile ACP runtime management.
 *
 * Each named profile owns one lazy `ProfileStack` (an `AcpTransport` plus its
 * `AcpRuntime`) backed by a profile-specific child environment that keeps the
 * real user HOME/caches while stripping S1 credential variables, an isolated
 * gemini root (`--gemini-dir <profile.home>/.gemini`, file-token storage
 * pinned), and a namespaced session store (`acp/session/<profile-id>/`). Host
 * gateways and the global child registry are shared across stacks so
 * `acp_max_concurrent_children` remains a single process-wide concurrency
 * boundary. Stacks are created lazily on first use and the agy child is only
 * spawned on the first turn of a profile.
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AcpTransportConfig, TurnLiveConfig } from "../acp/transport"
import { AcpTransport } from "../acp/transport"
import { AcpRuntime } from "../acp/runtime"
import type { SpawnAcpProcess } from "../acp/connection"
import type { ChildRegistry } from "../acp/child-registry"
import { childRegistry } from "../acp/child-registry"
import { createOpencodeSessionIdentity } from "../acp/host/opencode-session-identity"
import { createSharedAwareSessionStore, type OpencodeStorage } from "../acp/host/opencode-session-store"
import { createVerifiedWindowStore } from "../acp/verified-window"
import type {
  AcpRequestKind,
  FormGateway,
  McpCatalog,
  PermissionGateway,
  SessionCacheReason,
  SessionCacheStateUpdate,
  SessionIdentity,
  SessionStore,
} from "../acp/ports"
import { sessionKeyId } from "../acp/ports"
import { createAuxiliaryToolGuard } from "../acp/aux-guard"
import { createDeidActivation } from "../deid/activation"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS, resolveStrictMediaList } from "../deid/strict-settings"
import {
  provisionSubagentReporter,
  resolveSubagentGeminiRoot,
  subagentReporterPaths,
} from "../acp/host/subagent-reporter-provision"
import { EXTERNAL_POLICY_RULES_FILENAME } from "../policy-enforcer/contract"
import { PolicyEnforcerController } from "../policy-enforcer/controller"
import { provisionPolicyEnforcer } from "../policy-enforcer/provision"
import { resolvePluginPaths } from "../paths"
import { createSessionProfileStore, RESERVED_LEGACY_PROFILE_ID, type SessionProfileStore } from "./store"
import { buildProfileRuntimeEnvironment } from "./dotfiles"
import {
  DEFAULT_HOME_MIRROR_ENTRIES,
  ensureHomeMirror,
  cleanupBridgeMcpMirrorLink,
  isMcpConfigMirrorEntry,
} from "./home-mirror"
import { ensureSharedConversationsLink } from "./shared-conversations"
import { isDefaultHomeProfile, type ProfileInfo } from "./service"
import type { ProfileHealthStore } from "./health"
import type { AcpNotice } from "../acp/dialect"
import type { AcpModelInfo } from "../acp/types"

export interface ProfileStack {
  transport: AcpTransport
  runtime: AcpRuntime
  dispose(): Promise<void>
}

export interface ProfileRuntimeManagerOptions {
  sessionBindings: SessionProfileStore
  storage: OpencodeStorage
  transportConfig: AcpTransportConfig
  // Resolves live Tier 1 turn-level config read by each created AcpTransport
  // on every turn. Undefined keeps the static AcpTransportConfig defaults.
  resolveTurnConfig?: () => TurnLiveConfig
  cwd: string
  spawnProcess?: SpawnAcpProcess
  registry?: ChildRegistry
  identity?: SessionIdentity
  permission?: PermissionGateway
  mcp?: McpCatalog
  forms?: FormGateway
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  // Reports bridge-mode mirror handling events (ignored entries, cleanup
  // outcomes, custom-root warnings) to the owner for Doctor state. Keep absent
  // for native mode; no-op when undefined.
  onMcpMirrorEvent?: (event: {
    kind: "ignored-entry" | "cleanup" | "custom-root-warning"
    message: string
    entry?: string
    status?: string
  }) => void
  // Invoked when primary session records are cleared (clearSession, non-shared
  // profile switch, retryAfterReview) so per-session bridge tokens are revoked.
  onSessionCleared?: (sessionID: string, scope: "all" | AcpRequestKind) => void
  // Invoked whenever a profile stack receives non-empty availableModels from
  // session/new, session/load, or session/fork.
  onAvailableModels?: (profileID: string, models: readonly AcpModelInfo[]) => void
  // Invoked with batched session cache-state transitions from any profile stack.
  onSessionCacheStateChange?: (updates: SessionCacheStateUpdate[]) => void
  // Persistent health store used to bench a profile when its runtime surfaces
  // a TOS, verification, or license notice.
  healthStore?: ProfileHealthStore
  buildProfileRuntimeEnvironment: typeof buildProfileRuntimeEnvironment
  baseEnv?: NodeJS.ProcessEnv
  blockedVariables?: readonly string[]
  // Canonical OpenCode-scoped directory holding shared agy conversation DBs.
  // Defaults to resolvePluginPaths(baseEnv).sharedConversationsDir.
  sharedConversationsDir?: string
  // Legacy built-in account id (default "system") when escape hatch is active,
  // or a dynamic resolver returning the active legacy id.
  // Used to preserve shared-conversations eligibility for legacy escape hatch stacks.
  builtinProfileID?: string | (() => string)
  // When true, each profile stack provisions the agy subagent-reporter hook
  // bundle under its persistent gemini root (option 3b). Provisioning is
  // fail-open: a failure degrades the shadow bridge to ACP-only signals.
  provisionSubagentReporter?: boolean
  // Shared policy-enforcer hook bundle and per-gemini-root state
  // (P-20261230-01). Disabled unless enabled is true so tests and Mode B
  // setups without tool exposure have no policy files or state writes.
  policyEnforcer?: {
    enabled?: boolean
    provisionHook?: boolean
    guardEnabled?: boolean
    shellGuardEnabled?: boolean
    allowlist?: readonly string[]
    shellAllowlist?: readonly string[]
    subagentBridged?: boolean
    shellBridged?: boolean
    externalRulesPath?: string
  }
}

/**
 * One lazy runtime stack per profile. Disposal closes the agy child and
 * releases its registry slot.
 */
export class ProfileRuntimeManager {
  private readonly stacks = new Map<string, ProfileStack>()
  private readonly stores = new Map<string, SessionStore>()
  private readonly profileBuiltins = new Map<string, boolean>()
  private readonly profileLegacyModes = new Map<string, boolean>()
  private readonly sharedLinkStatus = new Map<string, boolean>()
  private readonly sessionBindings: SessionProfileStore
  private readonly storage: OpencodeStorage
  private readonly transportConfig: AcpTransportConfig
  private readonly resolveTurnConfig: (() => TurnLiveConfig) | undefined
  private readonly cwd: string
  private readonly spawnProcess: SpawnAcpProcess | undefined
  private readonly registry: ChildRegistry
  private readonly identity: SessionIdentity
  private readonly permission: PermissionGateway | undefined
  private readonly mcp: McpCatalog | undefined
  private readonly forms: FormGateway | undefined
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  private readonly onMcpMirrorEvent: ((event: {
    kind: "ignored-entry" | "cleanup" | "custom-root-warning"
    message: string
    entry?: string
    status?: string
  }) => void) | undefined
  private readonly onSessionCleared: ((sessionID: string, scope: "all" | AcpRequestKind) => void) | undefined
  private readonly onAvailableModels: ((profileID: string, models: readonly AcpModelInfo[]) => void) | undefined
  private readonly onSessionCacheStateChange: ((updates: SessionCacheStateUpdate[]) => void) | undefined
  private readonly buildProfileRuntimeEnvironment: typeof buildProfileRuntimeEnvironment
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly blockedVariables: readonly string[]
  private readonly sharedConversationsDir: string
  private readonly builtinProfileID: string | (() => string)
  private readonly healthStore: ProfileHealthStore | undefined
  private readonly provisionSubagentReporter: boolean
  private readonly policyController: PolicyEnforcerController | undefined
  private readonly provisionPolicyEnforcerHook: boolean
  // Per-profile gemini roots backing the subagent-reporter bundle (option 3b).
  private readonly subagentRoots = new Map<string, string>()
  // Last emitted cache state per OpenCode session id, so snapshot queries
  // right after an account switch return cold/account before Turn 1 on the new stack.
  private readonly lastSessionCacheStates = new Map<string, SessionCacheStateUpdate>()
  private disposed = false
  constructor(opts: ProfileRuntimeManagerOptions) {
    this.sessionBindings = opts.sessionBindings
    this.storage = opts.storage
    this.transportConfig = opts.transportConfig
    this.resolveTurnConfig = opts.resolveTurnConfig
    this.cwd = opts.cwd
    this.spawnProcess = opts.spawnProcess
    this.registry = opts.registry ?? childRegistry
    this.identity = opts.identity ?? createOpencodeSessionIdentity()
    this.permission = opts.permission
    this.mcp = opts.mcp
    this.forms = opts.forms
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
    this.onMcpMirrorEvent = opts.onMcpMirrorEvent
    this.onSessionCleared = opts.onSessionCleared
    this.onAvailableModels = opts.onAvailableModels
    this.onSessionCacheStateChange = opts.onSessionCacheStateChange
    this.buildProfileRuntimeEnvironment = opts.buildProfileRuntimeEnvironment
    this.baseEnv = opts.baseEnv ?? process.env
    this.blockedVariables = opts.blockedVariables ?? []
    this.sharedConversationsDir =
      opts.sharedConversationsDir ?? resolvePluginPaths(this.baseEnv).sharedConversationsDir
    this.builtinProfileID = opts.builtinProfileID ?? "system"
    this.healthStore = opts.healthStore
    this.provisionSubagentReporter = opts.provisionSubagentReporter ?? false
    const policyEnforcer = opts.policyEnforcer
    this.provisionPolicyEnforcerHook = policyEnforcer?.provisionHook !== false
    this.policyController =
      policyEnforcer?.enabled === true
        ? new PolicyEnforcerController({
            guardEnabled: policyEnforcer.guardEnabled !== false,
            subagentBridged: policyEnforcer.subagentBridged === true,
            shellGuardEnabled: policyEnforcer.shellGuardEnabled !== false,
            shellBridged: policyEnforcer.shellBridged === true,
            allowlist: policyEnforcer.allowlist ?? [],
            shellAllowlist: policyEnforcer.shellAllowlist ?? [],
            externalRulesPath:
              policyEnforcer.externalRulesPath ??
              join(resolvePluginPaths(this.baseEnv).stateDir, "policy-enforcer", EXTERNAL_POLICY_RULES_FILENAME),
            onDiagnostic: this.onDiagnostic,
          })
        : undefined
  }

  /** Update Mode A shell-bridge status across every registered policy-enforcer state file. */
  setNativeShellBridged(shellBridged: boolean): void {
    this.policyController?.setShellBridged(shellBridged)
  }

  /** Update Mode A status across every registered policy-enforcer state file. */
  setNativeSubagentBridged(subagentBridged: boolean): void {
    this.policyController?.setSubagentBridged(subagentBridged)
  }

  getStack(profile: ProfileInfo): ProfileStack {
    if (this.disposed) {
      throw new Error("ProfileRuntimeManager has been disposed")
    }
    let stack = this.stacks.get(profile.id)
    if (stack === undefined) {
      stack = this.createStack(profile)
      this.stacks.set(profile.id, stack)
    }
    return stack
  }

  /**
   * Returns the lazy stack for the profile. Compaction is governed solely by
   * OpenCode's configuration, so no model-dependent override env or stack
   * recreation occurs here.
   */
  async getStackForModel(profile: ProfileInfo, _modelId: string): Promise<ProfileStack> {
    return this.getStack(profile)
  }

  private emitMcpMirrorEvent(event: {
    kind: "ignored-entry" | "cleanup" | "custom-root-warning"
    message: string
    entry?: string
    status?: string
  }): void {
    try {
      this.onMcpMirrorEvent?.(event)
    } catch (error) {
      this.onDiagnostic("debug", "ACP: onMcpMirrorEvent callback failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  hasLiveRuntime(profileID: string): boolean {
    const stack = this.stacks.get(profileID)
    return stack !== undefined && stack.runtime.isAlive()
  }

  hasLiveTurn(profileID: string): boolean {
    const stack = this.stacks.get(profileID)
    return stack !== undefined && stack.runtime.isActive()
  }

  /**
   * Best-effort MCP catalog refresh across every live stack: bumps the refresh
   * generation on each runtime so the next primary turn reloads descriptors.
   * Failures on one stack are logged and never abort the refresh of the rest.
   */
  refreshMcpCatalog(): { refreshed: number; failed: number } {
    let refreshed = 0
    let failed = 0
    for (const stack of this.stacks.values()) {
      try {
        stack.runtime.requestMcpRefresh()
        refreshed += 1
      } catch (error) {
        failed += 1
        this.onDiagnostic("warn", "ACP: failed to request MCP catalog refresh on a profile stack", {
          error: error instanceof Error ? error.name : String(error),
        })
      }
    }
    return { refreshed, failed }
  }

  /**
   * Dispose an idle runtime stack for `profileID` (and clean its stack map
   * entry) without clearing session bindings or persisted session records.
   */
  async disposeProfileStack(profileID: string): Promise<void> {
    const stack = this.stacks.get(profileID)
    if (stack !== undefined) {
      await stack.dispose()
      this.stacks.delete(profileID)
      this.stores.delete(profileID)
    }
    this.sharedLinkStatus.delete(profileID)
    this.profileBuiltins.delete(profileID)
    this.profileLegacyModes.delete(profileID)
  }

  resolveSessionContext(agySessionId: string): { openCodeSessionID: string; isAux: boolean } | undefined {
    for (const stack of this.stacks.values()) {
      const ctx = stack.runtime.resolveSessionContext(agySessionId)
      if (ctx !== undefined) return ctx
    }
    return undefined
  }

  isCompactionActive(openCodeSessionID: string): boolean {
    for (const stack of this.stacks.values()) {
      if (stack.runtime.isCompactionActive(openCodeSessionID)) return true
    }
    return false
  }

  /**
   * Resolves the subagent-reporter events journal for the session's bound
   * profile (option 3b). Undefined when the session has no bound profile or
   * the profile has no persistent gemini root (ACP-only degradation).
   */
  async subagentEventsPath(sessionID: string): Promise<string | undefined> {
    const profileID = await this.sessionBindings.get(sessionID).catch(() => undefined)
    if (profileID === undefined) return undefined
    const root = this.subagentRoots.get(profileID)
    if (root === undefined) return undefined
    return subagentReporterPaths(root).eventsPath
  }

  private resolveBuiltinProfileID(): string {
    return typeof this.builtinProfileID === "function"
      ? this.builtinProfileID()
      : this.builtinProfileID
  }

  private isProfileBuiltin(profileID: string): boolean {
    const known = this.profileBuiltins.get(profileID)
    if (known !== undefined) return known
    return profileID === this.resolveBuiltinProfileID() || profileID === RESERVED_LEGACY_PROFILE_ID
  }

  private isEligibleForSharedConversations(profileID: string): boolean {
    if (this.transportConfig.geminiDir.length > 0) return false
    if (this.isProfileBuiltin(profileID)) {
      return (
        this.transportConfig.mcpScope === "managed" &&
        this.profileLegacyModes.get(profileID) !== true
      )
    }
    return true
  }

  private isUsingSharedConversations(profileID: string): boolean {
    if (!this.isEligibleForSharedConversations(profileID)) return false
    return this.sharedLinkStatus.get(profileID) !== false
  }

  /**
   * Returns true when the given profile(s) participate in the shared
   * OpenCode-scoped conversations directory and primary session store.
   */
  usesSharedConversations(profileA?: string, profileB?: string): boolean {
    if (profileA === undefined && profileB === undefined) return false
    if (profileA === undefined) return this.isUsingSharedConversations(profileB!)
    if (profileB === undefined) return this.isUsingSharedConversations(profileA)
    return this.isUsingSharedConversations(profileA) && this.isUsingSharedConversations(profileB)
  }

  private getStoreForRead(profileID: string): SessionStore {
    const existing = this.stores.get(profileID)
    if (existing !== undefined) return existing
    return createSharedAwareSessionStore({
      storage: this.storage,
      profileNamespace: profileID,
      sharedPrimary: this.isUsingSharedConversations(profileID),
    })
  }

  async hasStoredSession(profileID: string, sessionID: string): Promise<boolean> {
    const store = this.getStoreForRead(profileID)
    try {
      return (await store.load(sessionKeyId({ kind: "primary", openCodeSessionID: sessionID }))) !== undefined
    } catch {
      return false
    }
  }

  /**
   * Prepare a session for switching from `previousProfileID` to
   * `targetProfileID`. Under shared conversations, any pre-upgrade
   * profile-scoped primary record is migrated into the shared namespace,
   * in-memory primary state on the previous stack is dropped without removing
   * the shared record, and only auxiliary keys on the previous profile are
   * cleared. Otherwise all four session keys on the previous profile are
   * cleared.
   */
  async prepareProfileSwitch(
    previousProfileID: string,
    targetProfileID: string,
    sessionID: string,
  ): Promise<{ clearedKeysCount: number; preservedPrimary: boolean }> {
    if (!this.usesSharedConversations(previousProfileID, targetProfileID)) {
      const clearedKeysCount = await this.clearSessionRecords(previousProfileID, sessionID, "all")
      return { clearedKeysCount, preservedPrimary: false }
    }
    const primaryKey = sessionKeyId({ kind: "primary", openCodeSessionID: sessionID })
    const prevStore = this.getStoreForRead(previousProfileID)
    await prevStore.load(primaryKey).catch((error: unknown) => {
      this.onDiagnostic("debug", "ACP: read-through migration check failed during profile switch", {
        previousProfileID,
        targetProfileID,
        openCodeSessionID: sessionID,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    })

    const prevStack = this.stacks.get(previousProfileID)
    if (prevStack !== undefined) {
      prevStack.runtime.forgetSession(sessionID, "primary", { skipStoreRemove: true })
    }
    let clearedKeysCount = 0
    const auxKinds: AcpRequestKind[] = ["title", "compaction", "generate"]
    for (const kind of auxKinds) {
      clearedKeysCount += await this.clearSessionRecords(previousProfileID, sessionID, kind)
    }
    return { clearedKeysCount, preservedPrimary: true }
  }

  getSessionCacheState(profileID: string, sessionID: string): SessionCacheStateUpdate | undefined {
    const stack = this.stacks.get(profileID)
    const state = stack?.runtime.getSessionCacheState(sessionID)
    if (state === undefined) return undefined
    return {
      sessionID,
      state: state.state,
      ...(state.state === "cold" && state.reason !== undefined ? { reason: state.reason } : {}),
      ...(state.state !== "unknown" && state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
    }
  }

  getLastSessionCacheState(sessionID: string): SessionCacheStateUpdate | undefined {
    return this.lastSessionCacheStates.get(sessionID)
  }

  markSessionCold(profileID: string, sessionID: string, reason: SessionCacheReason): void {
    const stack = this.stacks.get(profileID)
    if (stack !== undefined) {
      stack.runtime.markSessionCold(sessionID, reason)
      return
    }
    this.emitSessionCacheStateChange([{ sessionID, state: "cold", reason, updatedAt: Date.now() }])
  }

  emitSessionCacheStateChange(updates: SessionCacheStateUpdate[]): void {
    if (updates.length === 0) return
    for (const update of updates) {
      this.lastSessionCacheStates.set(update.sessionID, update)
    }
    if (this.onSessionCacheStateChange === undefined) return
    try {
      this.onSessionCacheStateChange(updates)
    } catch (error) {
      this.onDiagnostic("debug", "ACP: onSessionCacheStateChange callback failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async clearSessionRecords(
    profileID: string,
    sessionID: string,
    scope: "all" | AcpRequestKind = "all",
  ): Promise<number> {
    const keys: string[] =
      scope === "all"
        ? [
            sessionKeyId({ kind: "primary", openCodeSessionID: sessionID }),
            sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: "title" }),
            sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: "compaction" }),
            sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: "generate" }),
          ]
        : scope === "primary"
          ? [sessionKeyId({ kind: "primary", openCodeSessionID: sessionID })]
          : [sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: scope })]
    const stack = this.stacks.get(profileID)
    if (stack !== undefined) {
      stack.runtime.forgetSession(sessionID, scope, { skipStoreRemove: true })
    }
    const store = this.getStoreForRead(profileID)
    for (const key of keys) {
      await store.remove(key)
    }
    if (scope === "all" || scope === "primary") {
      try {
        this.onSessionCleared?.(sessionID, scope)
      } catch (error) {
        this.onDiagnostic("debug", "ACP: onSessionCleared callback failed", {
          error: error instanceof Error ? error.name : String(error),
        })
      }
    }
    return keys.length
  }

  async clearSession(sessionID: string, scope: "all" | AcpRequestKind = "all"): Promise<void> {
    const previous = await this.sessionBindings.get(sessionID)
    if (previous !== undefined) {
      await this.clearSessionRecords(previous, sessionID, scope)
    }
    await this.sessionBindings.remove(sessionID)
  }

  async clearProfile(profileID: string): Promise<void> {
    const stack = this.stacks.get(profileID)
    if (stack !== undefined) {
      await stack.dispose()
      this.stacks.delete(profileID)
      this.stores.delete(profileID)
    }
    this.sharedLinkStatus.delete(profileID)
    await this.sessionBindings.removeProfileBindings(profileID)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const stacks = [...this.stacks.values()]
    this.stacks.clear()
    this.stores.clear()
    this.profileBuiltins.clear()
    this.profileLegacyModes.clear()
    this.sharedLinkStatus.clear()
    this.subagentRoots.clear()
    await Promise.all(stacks.map((stack) => stack.dispose().catch(() => undefined)))
  }

  private createStack(profile: ProfileInfo): ProfileStack {
    this.profileBuiltins.set(profile.id, profile.builtin)
    this.profileLegacyModes.set(profile.id, profile.legacyMode === true)
    const spawnEnv = this.buildProfileRuntimeEnvironment({
      baseEnv: this.baseEnv,
      blockedVariables: this.blockedVariables,
      isDefaultHome: isDefaultHomeProfile(profile),
    })
    // OpenCode's own compaction configuration governs solely; pin
    // AGY_CLI_AUTO_COMPACT_OVERRIDE to 99% instead of inheriting host values
    // so agy does not auto-compact early (~50%) before OpenCode triggers
    // compaction.
    spawnEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE = "99%"
    // Verified per-model windows are stored under per-model keys so concurrent
    // sessions for different models never clobber each other (spec 7.1.1).
    const verifiedWindowStore = createVerifiedWindowStore(this.storage, profile.id)
    // Uniform derived profile roots: both named profiles and non-legacy
    // built-in profiles under managed scope keep the real HOME for child
    // shells, pin file-token storage, and point --gemini-dir at
    // <profile.home>/.gemini. Explicit acp_gemini_dir and non-managed built-in
    // escape hatches (inherit/isolated/custom/legacyMode) keep their configured
    // scope.
    const explicitGeminiDir = this.transportConfig.geminiDir.length > 0
    const deriveRoot =
      !explicitGeminiDir &&
      (!profile.builtin ||
        (this.transportConfig.mcpScope === "managed" && profile.legacyMode !== true))
    let mcpScope = this.transportConfig.mcpScope
    let geminiDir = this.transportConfig.geminiDir
    let ensureGeminiDir = this.transportConfig.ensureGeminiDir
    if (deriveRoot) {
      mcpScope = "custom"
      geminiDir = join(profile.home, ".gemini")
      ensureGeminiDir = true
    }
    const mirrorRealHome = spawnEnv.REAL_HOME ?? this.baseEnv.HOME ?? homedir()
    const mirrorEntries = this.transportConfig.homeMirror ?? DEFAULT_HOME_MIRROR_ENTRIES
    if (deriveRoot && mirrorEntries.length > 0) {
      if (this.transportConfig.mcpTransport === "bridge") {
        // Bridge mode: never mirror config/mcp_config.json into derived
        // profile roots. Ignore the entry, remove only verified plugin-owned
        // mirror symlinks, preserve foreign symlinks and regular files with
        // warnings, and keep mirroring the remaining entries.
        const keptEntries: string[] = []
        for (const entry of mirrorEntries) {
          if (isMcpConfigMirrorEntry(entry)) {
            const message = `acp_home_mirror entry "${entry}" is ignored while acp_mcp_transport is "bridge"; config/mcp_config.json is not mirrored into derived profile roots`
            this.onDiagnostic("warn", message, { entry, transport: "bridge" })
            this.emitMcpMirrorEvent({ kind: "ignored-entry", message, entry })
            const cleanup = cleanupBridgeMcpMirrorLink({
              geminiRoot: geminiDir,
              userGeminiRoot: join(mirrorRealHome, ".gemini"),
              onDiagnostic: this.onDiagnostic,
            })
            const isEmptyRegularFile =
              cleanup.status === "regular-file" && cleanup.reason === "empty file left untouched"
            const cleanupLevel =
              cleanup.status === "removed" || isEmptyRegularFile ? "debug" : "warn"
            const cleanupMessage = `acp_home_mirror "${entry}" ${cleanup.status} in derived gemini root`
            this.onDiagnostic(cleanupLevel, cleanupMessage, { entry, status: cleanup.status, target: cleanup.target, ...(cleanup.reason !== undefined ? { reason: cleanup.reason } : {}) })
            this.emitMcpMirrorEvent({ kind: "cleanup", message: cleanupMessage, entry, status: cleanup.status })
          } else {
            keptEntries.push(entry)
          }
        }
        ensureHomeMirror({
          geminiRoot: geminiDir,
          userGeminiRoot: join(mirrorRealHome, ".gemini"),
          entries: keptEntries,
          onDiagnostic: this.onDiagnostic,
        })
      } else {
        // Native mode: exact current behavior, including mirroring
        // config/mcp_config.json.
        ensureHomeMirror({
          geminiRoot: geminiDir,
          userGeminiRoot: join(mirrorRealHome, ".gemini"),
          entries: mirrorEntries,
          onDiagnostic: this.onDiagnostic,
        })
      }
    }

    // In bridge mode, user-owned or legacy Gemini roots (explicit
    // acp_gemini_dir, or non-managed mcpScope/legacyMode where the derived
    // root is not used) are never modified; native MCP configuration there may
    // still load while bridge remains active.
    if (this.transportConfig.mcpTransport === "bridge" && !deriveRoot) {
      const message = `acp_mcp_transport is "bridge" but the profile gemini root is user-owned or legacy; native MCP configuration there may still load while bridge remains active, and user files are never modified`
      this.onDiagnostic("warn", message, { geminiDir, mcpScope, transport: "bridge" })
      this.emitMcpMirrorEvent({ kind: "custom-root-warning", message })
    }
    // Shared conversations (Batch A Task 2): link only plugin-managed derived
    // roots. Fail-open degradation keeps the profile on a profile-scoped store
    // when linking fails or finds a foreign symlink.
    let sharedPrimary = false
    const sharedRoot = deriveRoot ? geminiDir : undefined
    if (sharedRoot !== undefined) {
      const linkResult = ensureSharedConversationsLink({
        geminiRoot: sharedRoot,
        sharedConversationsDir: this.sharedConversationsDir,
        onDiagnostic: this.onDiagnostic,
      })
      sharedPrimary = linkResult.linked
      this.sharedLinkStatus.set(profile.id, linkResult.linked)
    }
    const store = createSharedAwareSessionStore({
      storage: this.storage,
      profileNamespace: profile.id,
      sharedPrimary,
    })
    this.stores.set(profile.id, store)
    // Subagent reporter (option 3b): resolve this profile's persistent gemini
    // root and provision the hook bundle fail-open. A failure (or an
    // unresolvable root) degrades shadow sessions to ACP-only signals.
    const subagentRoot = resolveSubagentGeminiRoot({
      explicitGeminiDir: geminiDir,
      mcpScope,
      profileHome: profile.home,
      isBuiltin: profile.builtin,
    })
    if (subagentRoot !== undefined) {
      this.subagentRoots.set(profile.id, subagentRoot)
      if (this.provisionSubagentReporter) {
        try {
          provisionSubagentReporter({ geminiRoot: subagentRoot })
        } catch (error) {
          this.onDiagnostic("debug", "ACP: subagent reporter provisioning failed; shadow sessions degrade to ACP-only signals", {
            profileID: profile.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
    // Policy-enforcer hook bundle and state (P-20261230-01): provision under
    // the same persistent gemini root fail-open, and register the root with
    // the controller only when the directory exists or the runtime will create
    // it (derived named-profile root or managed scope). An explicit user
    // acp_gemini_dir that does not exist is left for the transport's strict
    // missing-directory error instead of being created as a side effect here.
    if (this.policyController !== undefined && subagentRoot !== undefined) {
      const rootAvailable =
        mcpScope === "managed" || ensureGeminiDir === true || existsSync(subagentRoot)
      if (rootAvailable) {
        if (this.provisionPolicyEnforcerHook) {
          try {
            provisionPolicyEnforcer({ geminiRoot: subagentRoot })
          } catch (error) {
            this.onDiagnostic(
              "debug",
              "ACP: policy-enforcer hook provisioning failed; native subagent guard degrades to fail-open",
              {
                profileID: profile.id,
                error: error instanceof Error ? error.message : String(error),
              },
            )
          }
        }
        this.policyController.registerRoot(profile.id, subagentRoot)
      }
    }
    const config: AcpTransportConfig = {
      ...this.transportConfig,
      spawnEnv,
      mcpScope,
      geminiDir,
      ...(ensureGeminiDir !== undefined ? { ensureGeminiDir } : {}),
      resolveTurnConfig: this.resolveTurnConfig,
    }
    // Deid activation is wired before the transport/runtime are constructed so a
    // provisioning failure fails stack creation with DeidActivationError
    // (spec 4.2 fail-closed). explicitGeminiDir / mcpScope are the same resolved
    // values the stack passes to the transport; the shim state file lives next to
    // the heartbeat written by provisionHooksBundle under the same dataDir.
    const paths = resolvePluginPaths(this.baseEnv, profile.home)
    const mediaList = resolveStrictMediaList(
      config.acpDeidStrictMediaExtensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS,
    )
    const activation = createDeidActivation({
      integrationEnabled: config.acpDeidIntegration ?? true,
      mode: config.acpDeidMode ?? "partial",
      profileHome: profile.home,
      isBuiltin: profile.builtin,
      explicitGeminiDir: geminiDir,
      mcpScope,
      hostStateFile: join(paths.stateDir, "deid", "host-secret-state.jsonl"),
      onDiagnostic: this.onDiagnostic,
      strict: {
        mediaExtensions: mediaList.list,
        denyTools: config.acpDeidStrictDenyTools ?? [],
      },
    })
    // AcpRuntime requires non-optional gateways; fall back to safe defaults
    // (deny-all permission, empty catalog) when the manager was built without
    // them. AcpTransport applies its own defaults for undefined gateways.
    const runtimeMcp: McpCatalog = this.mcp ?? { list: async () => [], signature: () => "" }
    const runtimePermission: PermissionGateway = this.permission ?? {
      request: async () => "cancel" as const,
    }
    // The dedicated auxiliary connection (S7, R9) shares the profile's single
    // primary login under <profile.home>/.gemini and isolates its deny-all
    // settings.json under antigravity-cli/aux/ via --cli_dir_name aux.
    // Primary settings at <profile.home>/.gemini/antigravity-cli/settings.json
    // are never modified; legacy <profile.home>/aux-home dirs are left untouched.
    const auxGeminiDir = join(profile.home, ".gemini")
    const auxCliDirName = "aux"
    const auxiliaryTools = createAuxiliaryToolGuard({
      onDiagnostic: this.onDiagnostic,
      auxGeminiDir,
      auxCliDirName,
    })
    const runtime = new AcpRuntime({
      config,
      cwd: this.cwd,
      identity: this.identity,
      store,
      mcp: runtimeMcp,
      spawnProcess: this.spawnProcess,
      registry: this.registry,
      permission: runtimePermission,
      forms: this.forms,
      onDiagnostic: this.onDiagnostic,
      ...(this.onAvailableModels !== undefined
        ? {
            onAvailableModels: (models: readonly AcpModelInfo[]) => {
              this.onAvailableModels?.(profile.id, models)
            },
          }
        : {}),
      verifiedWindowStore,
      auxiliaryTools,
      auxGeminiDir,
      auxCliDirName,
      deid: activation?.transformOutbound,
      deidMaskText: activation?.maskText,
      inboundTransform: activation?.transformInbound,
      postTurn: activation?.postTurn,
      ...(this.onSessionCacheStateChange !== undefined
        ? {
            onSessionCacheStateChange: (updates: SessionCacheStateUpdate[]) => {
              this.emitSessionCacheStateChange(updates)
            },
          }
        : {}),
      ...(this.policyController !== undefined
        ? {
            onConversationMapped: (conversationId: string, openCodeSessionID: string) => {
              this.policyController?.recordConversationMapping(
                profile.id,
                conversationId,
                openCodeSessionID,
              )
            },
          }
        : {}),
      toolExposure: config.toolExposure,
      // Bench this profile when the runtime surfaces a benching notice. The
      // health store persists it so the bench survives restarts and disposal.
      onNotice: (notice: AcpNotice): void => {
        if (
          this.healthStore !== undefined &&
          (notice.kind === "tos_disabled" ||
            notice.kind === "verification_required" ||
            notice.kind === "license_required")
        ) {
          void this.healthStore.bench(profile.id, {
            kind: notice.kind,
            message: notice.message,
            appealUrl: notice.appealUrl,
          })
        }
      },
    })
    const transport = new AcpTransport({
      config,
      cwd: this.cwd,
      runtime,
      identity: this.identity,
      store,
      spawnProcess: this.spawnProcess,
      registry: this.registry,
      permission: this.permission,
      forms: this.forms,
      profile,
    })
    return { transport, runtime, dispose: () => transport.dispose() }
  }
}
