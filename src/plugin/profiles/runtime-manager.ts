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

import type { AcpTransportConfig } from "../acp/transport"
import { AcpTransport } from "../acp/transport"
import { AcpRuntime } from "../acp/runtime"
import type { SpawnAcpProcess } from "../acp/connection"
import type { ChildRegistry } from "../acp/child-registry"
import { childRegistry } from "../acp/child-registry"
import { createOpencodeSessionIdentity } from "../acp/host/opencode-session-identity"
import { createOpencodeSessionStore, type OpencodeStorage } from "../acp/host/opencode-session-store"
import type { FormGateway, McpCatalog, PermissionGateway, SessionIdentity } from "../acp/ports"
import { createSessionProfileStore, type SessionProfileStore } from "./store"
import { buildProfileEnvironment } from "./dotfiles"
import type { ProfileInfo } from "./service"
import type { ProfileHealthStore } from "./health"
import type { AcpNotice } from "../acp/dialect"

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
  private readonly healthStore: ProfileHealthStore | undefined
  private disposed = false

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
      return (await store.load(sessionID)) !== undefined
    } catch {
      return false
    }
  }

  async clearSession(sessionID: string): Promise<void> {
    const previous = await this.sessionBindings.get(sessionID)
    if (previous !== undefined) {
      const stack = this.stacks.get(previous)
      if (stack !== undefined) {
        stack.runtime.forgetSession(sessionID)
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

  private createStack(profile: ProfileInfo): ProfileStack {
    const spawnEnv = this.buildProfileEnvironment({
      baseEnv: this.baseEnv,
      profileHome: profile.home,
      blockedVariables: this.blockedVariables,
    })
    const store = createOpencodeSessionStore(this.storage, profile.id)
    this.stores.set(profile.id, store)
    const config: AcpTransportConfig = { ...this.transportConfig, spawnEnv }
    // AcpRuntime requires non-optional gateways; fall back to safe defaults
    // (deny-all permission, empty catalog) when the manager was built without
    // them. AcpTransport applies its own defaults for undefined gateways.
    const runtimeMcp: McpCatalog = this.mcp ?? { list: async () => [], signature: () => "" }
    const runtimePermission: PermissionGateway = this.permission ?? {
      request: async () => "cancel" as const,
    }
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
    })
    return { transport, runtime, dispose: () => transport.dispose() }
  }
}
