import type {
  AcpPermissionOption,
  AcpServerRequest,
} from "./types"
import { AcpConnection, type AcpConnectionOptions } from "./connection"
import type { SpawnAcpProcess } from "./connection"

/**
 * Configuration for the ACP transport lazy singleton lifecycle.
 */
export interface AcpTransportConfig {
  agyPath: string
  minVersion: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
}

/**
 * Lazy singleton around an ACP connection.
 *
 * Spawns the agy child process on first `ensureConnection`, memoizes the
 * connection across calls, arms an idle timer that closes the connection
 * when there is no activity, respawns on unexpected process exit, and
 * persists account flags across respawns. Turn execution (prompt/turn
 * methods) is implemented in a later task; this task owns the lifecycle only.
 *
 * Idle accounting: after `ensureConnection` resolves a timer of `idleMs`
 * arms. Any connection activity (a pending request, an active prompt, an
 * unresolved approval handler invocation) resets it via `markActivity`.
 * Idle must not fire while a turn or an unresolved approval wait is active
 * — callers must keep `activityCount` elevated for the duration of the
 * operation.
 */
export class AcpTransport {
  private readonly config: AcpTransportConfig
  private readonly cwd: string
  private readonly spawnProcess: SpawnAcpProcess | undefined
  private connection: AcpConnection | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private activityCount = 0
  private spawnPromise: Promise<AcpConnection> | null = null
  private approvalHandler: ((
    title: string,
    options: AcpPermissionOption[],
  ) => Promise<{ optionId: string }>) | null = null
  private flags = {
    tosDisabled: false,
    verificationRequired: false,
  }

  constructor(opts: {
    config: AcpTransportConfig
    cwd: string
    spawnProcess?: SpawnAcpProcess
  }) {
    this.config = opts.config
    this.cwd = opts.cwd
    this.spawnProcess = opts.spawnProcess
  }

  ensureConnection(): Promise<AcpConnection> {
    if (this.disposed) {
      return Promise.reject(new Error("transport disposed"))
    }
    if (this.connection !== null && this.connection.isAlive()) {
      return Promise.resolve(this.connection)
    }
    if (this.spawnPromise !== null) {
      return this.spawnPromise
    }
    this.spawnPromise = this.spawnConnection()
    return this.spawnPromise
  }

  isAlive(): boolean {
    return this.connection !== null && this.connection.isAlive()
  }

  markFlagged(flag: "tosDisabled" | "verificationRequired"): void {
    this.flags[flag] = true
  }

  getFlags(): { tosDisabled: boolean; verificationRequired: boolean } {
    return { ...this.flags }
  }

  setApprovalHandler(
    handler: ((title: string, options: AcpPermissionOption[]) => Promise<{ optionId: string }>) | null,
  ): void {
    this.approvalHandler = handler
  }

  getApprovalHandler(): ((title: string, options: AcpPermissionOption[]) => Promise<{ optionId: string }>) | null {
    return this.approvalHandler
  }

  /**
   * Callers (turn logic in Task 8) call this for the duration of an active
   * operation so the idle timer does not fire mid-flight. Every begin must be
   * matched by an end. Idle only fires once activityCount returns to 0.
   */
  beginActivity(): void {
    this.activityCount += 1
    this.armIdleTimer()
  }

  endActivity(): void {
    if (this.activityCount > 0) {
      this.activityCount -= 1
    }
    if (this.activityCount === 0) {
      this.armIdleTimer()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearIdleTimer()
    this.spawnPromise = null
    if (this.connection !== null) {
      await this.connection.close().catch(() => {})
      this.connection = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.onIdle()
    }, this.config.idleMs)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private onIdle(): void {
    if (this.activityCount > 0) {
      this.armIdleTimer()
      return
    }
    this.clearIdleTimer()
    if (this.connection !== null) {
      void this.connection.close()
      this.connection = null
    }
  }

  private spawnConnection(): Promise<AcpConnection> {
    const opts: AcpConnectionOptions = {
      command: this.config.agyPath,
      minVersion: this.config.minVersion,
      cwd: this.cwd,
      sandbox: this.config.sandbox,
      spawnProcess: this.spawnProcess,
      onServerRequest: undefined,
    }
    return AcpConnection.spawn(opts).then((connection) => {
      this.spawnPromise = null
      if (this.disposed) {
        void connection.close()
        this.connection = null
        throw new Error("transport disposed")
      }
      this.connection = connection
      this.activityCount = 0
      this.armIdleTimer()
      return connection
    }).catch((err) => {
      this.spawnPromise = null
      throw err
    })
  }
}
