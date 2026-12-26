// Purpose: Per-profile ACP runtime management creating one lazy ProfileStack (transport + runtime) per profile with a profile-specific child env.
// Data & Logic Flow: getStackForModel derives a compaction plan, recreates the stack when the override env changes, clears stored records for that profile, and applies AGY_CLI_AUTO_COMPACT_OVERRIDE only through the stack spawn env.
// Key Components: ProfileRuntimeManager, ProfileStack, ProfileRuntimeManagerOptions, getStack, getStackForModel, createStack, setCompactionOverride

/**
 * Per-profile ACP runtime management.
 *
 * Each named profile owns one lazy `ProfileStack` (an `AcpTransport` plus its
 * `AcpRuntime`) backed by a profile-specific child environment (`HOME` set to
 * the profile home, credential variables stripped) and a namespaced session
 * store (`acp/session/<profile-id>/`). Host gateways and the global child
 * registry are shared across stacks so `acp_max_concurrent_children` remains a
 * single process-wide concurrency boundary. Stacks are created lazily on first
 * use and the agy child is only spawned on the first turn of a profile.
 */

import { join } from "node:path"
import type { AcpTransportConfig } from "../acp/transport"
import { AcpTransport } from "../acp/transport"
import { AcpRuntime } from "../acp/runtime"
import type { SpawnAcpProcess } from "../acp/connection"
import type { ChildRegistry } from "../acp/child-registry"
import { childRegistry } from "../acp/child-registry"
import { createOpencodeSessionIdentity } from "../acp/host/opencode-session-identity"
import { createOpencodeSessionStore, type OpencodeStorage } from "../acp/host/opencode-session-store"
import { createVerifiedWindowStore } from "../acp/verified-window"
import type { AcpRequestKind, FormGateway, McpCatalog, PermissionGateway, SessionIdentity } from "../acp/ports"
import { sessionKeyId } from "../acp/ports"
import { createAuxiliaryToolGuard } from "../acp/aux-guard"
import { createDeidActivation } from "../deid/activation"
import { resolvePluginPaths } from "../paths"
import { createSessionProfileStore, type SessionProfileStore } from "./store"
import { buildProfileEnvironment } from "./dotfiles"
import type { ProfileInfo } from "./service"
import type { ProfileHealthStore } from "./health"
import type { AcpNotice } from "../acp/dialect"
import { deriveCompactionPlan, type CompactionPlan, AGY_DEFAULT_COMPACTION_TOKENS } from "../compaction/alignment"
import { acpBaseModelWindow, ACP_FALLBACK_WINDOW } from "../acp/model-windows"

export interface ProfileStack {
  transport: AcpTransport
  runtime: AcpRuntime
  dispose(): Promise<void>
}

export interface ProfileRuntimeManagerOptions {
  sessionBindings: SessionProfileStore
  storage: OpencodeStorage
  transportConfig: AcpTransportConfig
  cwd: string
  spawnProcess?: SpawnAcpProcess
  registry?: ChildRegistry
  identity?: SessionIdentity
  permission?: PermissionGateway
  mcp?: McpCatalog
  forms?: FormGateway
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  // Persistent health store used to bench a profile when its runtime surfaces
  // a TOS, verification, or license notice.
  healthStore?: ProfileHealthStore
  buildProfileEnvironment: typeof buildProfileEnvironment
  baseEnv?: NodeJS.ProcessEnv
  blockedVariables?: readonly string[]
  // The validated acp_auto_compact_override text (e.g. "85%"). Applied only
  // through the profile stack spawn environment, never process-wide.
  autoCompactOverride?: string
}

/**
 * One lazy runtime stack per profile. Disposal closes the agy child and
 * releases its registry slot.
 */
export class ProfileRuntimeManager {
  private readonly stacks = new Map<string, ProfileStack>()
  private readonly stores = new Map<string, ReturnType<typeof createOpencodeSessionStore>>()
  private readonly sessionBindings: SessionProfileStore
  private readonly storage: OpencodeStorage
  private readonly transportConfig: AcpTransportConfig
  private readonly cwd: string
  private readonly spawnProcess: SpawnAcpProcess | undefined
  private readonly registry: ChildRegistry
  private readonly identity: SessionIdentity
  private readonly permission: PermissionGateway | undefined
  private readonly mcp: McpCatalog | undefined
  private readonly forms: FormGateway | undefined
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  private readonly buildProfileEnvironment: typeof buildProfileEnvironment
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly blockedVariables: readonly string[]
  private autoCompactOverride: string
  private readonly healthStore: ProfileHealthStore | undefined
  private disposed = false
  // The compaction env value last used to create each profile's stack, so a
  // change to the effective override disposes and recreates the stack.
  private readonly stackEnv = new Map<string, string | undefined>()
  constructor(opts: ProfileRuntimeManagerOptions) {
    this.sessionBindings = opts.sessionBindings
    this.storage = opts.storage
    this.transportConfig = opts.transportConfig
    this.cwd = opts.cwd
    this.spawnProcess = opts.spawnProcess
    this.registry = opts.registry ?? childRegistry
    this.identity = opts.identity ?? createOpencodeSessionIdentity()
    this.permission = opts.permission
    this.mcp = opts.mcp
    this.forms = opts.forms
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
    this.buildProfileEnvironment = opts.buildProfileEnvironment
    this.baseEnv = opts.baseEnv ?? process.env
    this.blockedVariables = opts.blockedVariables ?? []
    this.autoCompactOverride = opts.autoCompactOverride ?? ""
    this.healthStore = opts.healthStore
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
   * Returns the stack for the profile that runs the given model. Derives the
   * model's compaction plan and, when the effective override env differs from
   * the active stack's env, disposes that stack, clears its stored session
   * records (so the next turn does a full transcript replay), and creates a
   * new stack with the new env. The compaction env is applied only through the
   * profile stack spawn environment, never process-wide.
   */
  async getStackForModel(profile: ProfileInfo, modelId: string): Promise<ProfileStack> {
    if (this.disposed) {
      throw new Error("ProfileRuntimeManager has been disposed")
    }
    const baseWindow = acpBaseModelWindow(modelId) ?? ACP_FALLBACK_WINDOW
    const plan: CompactionPlan = deriveCompactionPlan({
      modelWindow: baseWindow.context,
      overrideText: this.autoCompactOverride,
      agyDefaultTokens: AGY_DEFAULT_COMPACTION_TOKENS,
    })
    const envValue = plan.envValue
    const existing = this.stacks.get(profile.id)
    if (existing !== undefined && this.stackEnv.get(profile.id) === envValue) {
      return existing
    }
    if (existing !== undefined) {
      await existing.dispose()
      this.stacks.delete(profile.id)
      const oldStore = this.stores.get(profile.id)
      this.stores.delete(profile.id)
      await this.clearStoredRecordsForProfile(profile.id, oldStore)
    }
    const stack = this.createStack(profile, envValue)
    this.stacks.set(profile.id, stack)
    this.stackEnv.set(profile.id, envValue)
    return stack
  }

  /**
   * Updates the effective compaction override. The next `getStackForModel` call
   * for a profile whose stack was created under a different override disposes
   * that stack and recreates it with the new env.
   */
  setCompactionOverride(overrideText: string): void {
    this.autoCompactOverride = overrideText
  }

  /**
   * Removes every persisted session record and session binding for a profile,
   * so a stack recreated on a new compaction env replays the full transcript.
   */
  private async clearStoredRecordsForProfile(profileID: string, oldStore: ReturnType<typeof createOpencodeSessionStore> | undefined): Promise<void> {
    const bindings = await this.sessionBindings.bindings()
    const auxKinds: ("title" | "compaction" | "generate")[] = ["title", "compaction", "generate"]
    for (const [sessionID, boundProfile] of Object.entries(bindings)) {
      if (boundProfile !== profileID) continue
      await this.sessionBindings.remove(sessionID)
      const keyIDs = [
        sessionKeyId({ kind: "primary", openCodeSessionID: sessionID }),
        ...auxKinds.map((kind) => sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: kind })),
      ]
      for (const keyID of keyIDs) {
        await oldStore?.remove(keyID).catch(() => undefined)
      }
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

  async hasStoredSession(profileID: string, sessionID: string): Promise<boolean> {
    const store = this.stores.get(profileID)
    if (store === undefined) {
      return false
    }
    try {
      return (await store.load(sessionKeyId({ kind: "primary", openCodeSessionID: sessionID }))) !== undefined
    } catch {
      return false
    }
  }

  async clearSession(sessionID: string, scope: "all" | AcpRequestKind = "all"): Promise<void> {
    const previous = await this.sessionBindings.get(sessionID)
    if (previous !== undefined) {
      const stack = this.stacks.get(previous)
      if (stack !== undefined) {
        stack.runtime.forgetSession(sessionID, scope)
      }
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
    await this.sessionBindings.removeProfileBindings(profileID)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const stacks = [...this.stacks.values()]
    this.stacks.clear()
    this.stores.clear()
    await Promise.all(stacks.map((stack) => stack.dispose().catch(() => undefined)))
  }

  private createStack(profile: ProfileInfo, compactOverride?: string): ProfileStack {
    const spawnEnv = this.buildProfileEnvironment({
      baseEnv: this.baseEnv,
      profileHome: profile.home,
      blockedVariables: this.blockedVariables,
      isDefaultHome: profile.builtin,
    })
    // The compaction override is applied only through this profile's spawn
    // environment; real HOME is never merged back in and the value never leaks
    // to the process environment.
    if (compactOverride !== undefined && compactOverride.length > 0) {
      spawnEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE = compactOverride
    }
    const store = createOpencodeSessionStore(this.storage, profile.id)
    this.stores.set(profile.id, store)
    // Verified per-model windows are stored under per-model keys so concurrent
    // sessions for different models never clobber each other (spec 7.1.1).
    const verifiedWindowStore = createVerifiedWindowStore(this.storage, profile.id)
    // With agy 1.6.0, --gemini-dir redirects credential lookup too, so a named
    // profile whose owner logs into its own HOME can never authenticate under
    // the managed scope (the managed data-dir gemini has no credentials).
    // Unless acp_gemini_dir is explicitly set (non-empty, explicit config beats
    // the default derivation), force mcpScope to "inherit" for non-builtin
    // profiles so the runtime's geminiDir switch yields undefined and agy
    // resolves state AND credentials under the profile HOME. The builtin
    // default keeps its configured scope (managed default).
    const explicitGeminiDir = this.transportConfig.geminiDir.length > 0
    let mcpScope = this.transportConfig.mcpScope
    let geminiDir = this.transportConfig.geminiDir
    if (!explicitGeminiDir && !profile.builtin) {
      mcpScope = "inherit"
      geminiDir = ""
    }
    const config: AcpTransportConfig = { ...this.transportConfig, spawnEnv, mcpScope, geminiDir }
    // Deid activation is wired before the transport/runtime are constructed so a
    // provisioning failure fails stack creation with DeidActivationError
    // (spec 4.2 fail-closed). explicitGeminiDir / mcpScope are the same resolved
    // values the stack passes to the transport; the shim state file lives next to
    // the heartbeat written by provisionHooksBundle under the same dataDir.
    const paths = resolvePluginPaths(this.baseEnv, profile.home)
    const activation = createDeidActivation({
      integrationEnabled: config.acpDeidIntegration ?? true,
      mode: config.acpDeidMode ?? "partial",
      profileHome: profile.home,
      explicitGeminiDir: geminiDir,
      mcpScope,
      hostStateFile: join(paths.stateDir, "deid", "host-secret-state.jsonl"),
    })
    // AcpRuntime requires non-optional gateways; fall back to safe defaults
    // (deny-all permission, empty catalog) when the manager was built without
    // them. AcpTransport applies its own defaults for undefined gateways.
    const runtimeMcp: McpCatalog = this.mcp ?? { list: async () => [], signature: () => "" }
    const runtimePermission: PermissionGateway = this.permission ?? {
      request: async () => "cancel" as const,
    }
    // The dedicated auxiliary connection (S7) runs with the profile's spawn
    // env (shared HOME credentials) but its own plugin-managed gemini dir,
    // seeded with deny-all settings by the per-stack guard below. The aux dir
    // is <profile.home>/aux-home/.gemini so that an aux login run with
    // HOME=<profile.home>/aux-home writes its token into
    // <auxGeminiDir>/antigravity-cli/, exactly what --gemini-dir <auxGeminiDir>
    // reads (verified against agy 1.6.1: agy login uses $HOME/.gemini and
    // agy acp --gemini-dir X redirects its state dir to X/antigravity-cli).
    const auxGeminiDir = join(profile.home, "aux-home", ".gemini")
    const auxiliaryTools = createAuxiliaryToolGuard({ onDiagnostic: this.onDiagnostic, auxGeminiDir })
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
      verifiedWindowStore,
      auxiliaryTools,
      auxGeminiDir,
      deid: activation?.transformOutbound,
      inboundTransform: activation?.transformInbound,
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
