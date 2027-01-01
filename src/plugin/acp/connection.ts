// Purpose: Drive an agy child speaking ACP over stdio: initialize handshake, version gating, requests, responses, session lifecycle.
// Data & Logic Flow: Spawn starts the child, runs initialize with a 60s cap, then handles requests, notifications, sessions, and prompts.
// Key Components: AcpProcess interface, AcpConnection class, SETUP_TIMEOUT_MS, MAX_NDJSON_LINE_BYTES, versionGte.

import { spawn } from "node:child_process"
import type { AcpMcpServer } from "./ports"
import type {
  AcpContentBlock,
  AcpInitializeInfo,
  AcpModelInfo,
  AcpSessionInfo,
  AcpServerRequest,
  AcpTurnResult,
  AcpUpdate,
} from "./types"
import { countDescendants } from "./child-monitor"

/**
 * A process speaking ACP over stdio, either a real spawned child or an
 * in-process fake for tests.
 */
export interface AcpProcess {
  stdin: NodeJS.WritableStream
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  pid?: number
  kill(): void
  exited(): Promise<void>
  errored(): Promise<Error>
}

export type SpawnAcpProcess = (opts: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}) => AcpProcess

export interface AcpConnectionOptions {
  command: string
  minVersion: string
  cwd: string
  sandbox: boolean
  autoApprove: boolean
  geminiDir?: string
  cliDirName?: string
  disableTelemetry: boolean
  // The fully-built child environment (e.g. a profile-specific runtime spawn
  // env with real HOME/cache paths retained and S1 credential variables
  // stripped). Used as-is; AGY_CLI_DISABLE_AUTO_UPDATE is always added.
  env?: NodeJS.ProcessEnv
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  spawnProcess?: SpawnAcpProcess
  onServerRequest?: (req: AcpServerRequest) => void
  // Optional inbound transform applied to every emitted session update inside
  // emitUpdate (e.g. deid display restore). Failures degrade to the original
  // update with a diagnostic; permission server requests never pass through it.
  inboundTransform?: (update: AcpUpdate) => AcpUpdate
}

/** Setup (initialize handshake) cap: initialize must settle within 60 seconds. */
export const SETUP_TIMEOUT_MS = 60_000

/** A single ndjson line larger than this is a fatal protocol violation. */
export const MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024

export class AcpConnection {
  private initializeValue!: AcpInitializeInfo
  get initialize(): AcpInitializeInfo {
    return this.initializeValue
  }

  readonly options: AcpConnectionOptions
  readonly process: AcpProcess
  private readonly pending = new Map<
    number | string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >()
  private lineBuf = ""
  private closed = false
  private dead = false
  private nextId = 0
  private readonly sessionSubscribers = new Map<string, Set<(update: AcpUpdate) => void>>()
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  private descendantChecked = false

  private constructor(opts: AcpConnectionOptions, proc: AcpProcess) {
    this.options = opts
    this.process = proc
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
    this.initializeStream(proc.stdout)
    proc.stderr.on("data", () => {
      // stderr is informational only; drain to avoid backpressure.
    })
    proc.exited().then(() => {
      this.dead = true
      for (const { reject } of this.pending.values()) {
        reject(new Error("agy exited"))
      }
      this.pending.clear()
    })
  }

  static async spawn(opts: AcpConnectionOptions): Promise<AcpConnection> {
    const spawnProcess = opts.spawnProcess ?? defaultSpawnProcess
    let proc: AcpProcess
    try {
      proc = spawnProcess({
        command: opts.command,
        args: [
          "acp",
          ...(opts.autoApprove ? ["--dangerously-skip-permissions"] : []),
          ...(opts.sandbox ? ["--sandbox"] : []),
          ...(opts.geminiDir ? ["--gemini-dir", opts.geminiDir] : []),
          ...(opts.cliDirName ? ["--cli_dir_name", opts.cliDirName] : []),
          ...(opts.disableTelemetry ? ["--disable-telemetry"] : []),
        ],
        cwd: opts.cwd,
        env: { ...(opts.env ?? {}), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      })
    } catch {
      throw new Error(
        `Failed to spawn agy at "${opts.command}" (agy_path). Install agy: https://antigravity.google/docs/getting-started`,
      )
    }

    const connection = new AcpConnection(opts, proc)

    const initPromise = connection.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    })

    // Race the initialize handshake against an early child error (e.g. ENOENT)
    // so a real spawn failure rejects spawn instead of crashing the process, and
    // against an abortable setup cap so a hung handshake cannot leave a child
    // running forever.
    const setupTimeout = new Promise<{ kind: "timeout" }>((resolve) => {
      AbortSignal.timeout(SETUP_TIMEOUT_MS).addEventListener(
        "abort",
        () => resolve({ kind: "timeout" }),
        { once: true },
      )
    })

    const settled = await Promise.race([
      initPromise.then((init) => ({ kind: "init" as const, init })),
      proc.errored().then((err) => ({ kind: "error" as const, err })),
      setupTimeout,
    ])

    if (settled.kind === "error") {
      // The child died before the handshake; swallow the initialize rejection
      // now that the pending request will be rejected on exit.
      initPromise.catch(() => {})
      proc.kill()
      await proc.exited().catch(() => {})
      throw new Error(
        `Failed to spawn agy at "${opts.command}" (agy_path): ${settled.err.message}. Install agy: https://antigravity.google/docs/getting-started`,
      )
    }

    if (settled.kind === "timeout") {
      // The handshake did not settle within the setup cap: kill the child and
      // surface a clear setup-timeout error instead of hanging.
      initPromise.catch(() => {})
      proc.kill()
      await proc.exited().catch(() => {})
      throw new Error(
        `ACP setup timed out after ${SETUP_TIMEOUT_MS / 1000} seconds: the initialize handshake did not settle for "${opts.command}". Check agy_path and agy availability.`,
      )
    }

    connection.initializeValue = settled.init as AcpInitializeInfo

    const observed = String(
      connection.initialize.agentInfo?.version ?? "unknown",
    )
    const required = opts.minVersion
    if (!versionGte(observed, required)) {
      proc.kill()
      throw new Error(
        `agy version ${observed} is below required minimum ${required}; upgrade agy: https://antigravity.google/docs/getting-started`,
      )
    }

    // Explicit authenticate after initialize (spec 7.1.1): tell agy which auth
    // method the profile uses. It is fired and forgotten so a slow or
    // non-responsive `authenticate` cannot hang connection establishment; a
    // benign already-authenticated result is logged at debug level, and any
    // other result is surfaced as a diagnostic without failing the connection.
    // A signed-out profile therefore fails fast on its first turn (via the
    // existing auth_failure notice path) instead of mid-turn.
    void connection.authenticate().catch((err) => {
      if (isAlreadyAuthenticatedError(err)) {
        connection.onDiagnostic("debug", "ACP authenticate: already authenticated", {
          command: opts.command,
        })
      } else {
        connection.onDiagnostic(
          "warn",
          "ACP authenticate: sign in to continue",
          { command: opts.command, error: err instanceof Error ? err.message : String(err) },
        )
      }
    })

    return connection
  }

  /**
   * Call the official ACP `authenticate` method with `methodId: "oauth-personal"`
   * after the initialize handshake. Resolves on success or on a benign
   * already-authenticated error; rejects otherwise.
   */
  async authenticate(): Promise<void> {
    await this.request("authenticate", { methodId: "oauth-personal" })
  }

  async request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params })
    return new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new Error(`agy request timed out after ${timeoutMs}ms`))
            }, timeoutMs)
          : undefined
      this.pending.set(id, {
        resolve: (value: unknown) => {
          if (timer !== undefined) {
            clearTimeout(timer)
          }
          resolve(value)
        },
        reject: (err: Error) => {
          if (timer !== undefined) {
            clearTimeout(timer)
          }
          reject(err)
        },
      })
      this.process.stdin.write(`${payload}\n`)
    })
  }

  /**
   * Send an ACP request bounded by the setup cap. A timeout kills the child so
   * a stalled session establishment cannot leave an orphaned agy process.
   */
  private async requestCapped(method: string, params: unknown): Promise<unknown> {
    try {
      return await this.request(method, params, SETUP_TIMEOUT_MS)
    } catch (err) {
      if (err instanceof Error && err.message.includes("timed out")) {
        this.process.kill()
        await this.process.exited().catch(() => {})
      }
      throw err
    }
  }

  respondToServerRequest(id: number | string, result: unknown): void {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, result })
    this.process.stdin.write(`${payload}\n`)
  }

  respondPermissionSelected(requestId: number | string, optionId: string): void {
    this.respondToServerRequest(requestId, { outcome: { outcome: "selected", optionId } })
  }

  respondPermissionCancelled(requestId: number | string): void {
    this.respondToServerRequest(requestId, { outcome: { outcome: "cancelled" } })
  }

  respondElicitationAccept(requestId: number | string, content: Record<string, unknown>): void {
    this.respondToServerRequest(requestId, { action: "accept", content })
  }

  respondElicitationCancelled(requestId: number | string): void {
    this.respondToServerRequest(requestId, { action: "cancel" })
  }

  /**
   * Cancel an active agy turn with the ACP `session/cancel` notification.
   * Sent as a notification (no id) so it never enters the pending-request table.
   */
  cancelSession(sessionId: string): void {
    this.process.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      })}\n`,
    )
  }

  /**
   * Respond to a headless `ask_question` tool call that agy carried as a
   * `tool_call` notification alongside an `elicitation/create`. The plugin
   * declines the elicitation (headless turns never show a form), but agy 1.6.0
   * can leave the `ask_question` tool call pending and hang the turn waiting
   * for a result. Answering the tool call via a client-to-server
   * `session/update` (`tool_call_update`, completed) lets agy proceed past the
   * tool call so it can fall back to the numbered text question and end the
   * turn cleanly. Sent as a notification (no id) so it never enters the
   * pending-request table.
   */
  notifyToolCallUpdate(sessionId: string, toolCallId: string): void {
    this.process.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
        },
      })}\n`
    )
  }

  failServerRequest(id: number | string, message: string): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message },
    })
    this.process.stdin.write(`${payload}\n`)
  }

  isAlive(): boolean {
    return !this.closed && !this.dead
  }

  close(): Promise<void> {
    this.closed = true
    this.process.kill()
    return this.process.exited()
  }

  async newSession(
    cwd: string,
    meta?: unknown,
    mcpServers: AcpMcpServer[] = [],
  ): Promise<AcpSessionInfo> {
    const params: Record<string, unknown> = { cwd, mcpServers }
    if (meta !== undefined) {
      params._meta = meta
    }
    const result = await this.requestCapped("session/new", params)
    this.maybeReportDescendants()
    return result as AcpSessionInfo
  }

  private maybeReportDescendants(): void {
    if (this.descendantChecked) return
    this.descendantChecked = true
    const pid = this.process.pid
    if (typeof pid !== "number") return
    const count = countDescendants(pid)
    if (count > 0) {
      this.onDiagnostic(
        "warn",
        "agy started child processes while the isolated scope is active",
        { descendants: count },
      )
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    onUpdate?: (update: AcpUpdate) => void,
    mcpServers: AcpMcpServer[] = [],
  ): Promise<AcpSessionInfo> {
    const unsub = onUpdate ? this.subscribeUpdate(sessionId, onUpdate) : undefined
    try {
      const result = await this.requestCapped("session/load", {
        sessionId,
        cwd,
        mcpServers,
      })
      return result as AcpSessionInfo
    } finally {
      unsub?.()
    }
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
  ): Promise<AcpSessionInfo> {
    const result = await this.requestCapped("session/fork", { sessionId, cwd, mcpServers })
    return result as AcpSessionInfo
  }

  /**
   * Apply the OpenCode-selected model to an agy session via `session/set_model`.
   *
   * The OpenCode model id (e.g. `gemini-4-hydrogen-high`) is sent first. If agy
   * rejects it, or when the session's `availableModels` is known and does not
   * contain the requested id, fall back once to the base id (the id without its
   * trailing tier suffix, e.g. `gemini-4-hydrogen`). A rejected or failed
   * `set_model` never fails the turn: the error is swallowed and agy's default
   * model applies instead.
   */
  async setModel(
    sessionId: string,
    modelId: string,
    availableModels?: AcpModelInfo[],
  ): Promise<void> {
    const baseId = modelId.replace(/-(minimal|low|medium|high|xhigh)$/, "")
    const hasSuffix = baseId !== modelId
    const known =
      availableModels === undefined
        ? undefined
        : availableModels.some((m) => m.modelId === modelId)

    // Send the full OpenCode id first unless the session's availableModels is
    // known and does not contain it.
    const tryFullFirst = known === undefined ? true : known

    if (tryFullFirst) {
      try {
        await this.request("session/set_model", { sessionId, modelId })
        return
      } catch {
        // agy rejected the tiered id; fall back to the base id below.
      }
    }

    // Base-id attempt. Skip when identical to an id already sent (no tier
    // suffix) to avoid a redundant identical request.
    if (hasSuffix || !tryFullFirst) {
      try {
        await this.request("session/set_model", { sessionId, modelId: baseId })
      } catch {
        // Swallowed: a failed set_model must never fail the turn.
      }
    }
  }

  /**
   * Apply a session config option (e.g. `thought_level`) to an agy session
   * via `session/set_config_option` (`configId`, not `optionId`). A rejection
   * propagates to the caller: the runtime layer swallows it so a rejected
   * option never fails a turn.
   */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    await this.request("session/set_config_option", { sessionId, configId, value })
  }

  async prompt(
    sessionId: string,
    blocks: AcpContentBlock[],
    onUpdate: (update: AcpUpdate) => void,
  ): Promise<AcpTurnResult> {
    // Subscribe before sending the request so notifications that arrive ahead
    // of the response are routed to this call's onUpdate. Subscriptions are
    // keyed by sessionId, so concurrent prompts for different sessions on the
    // same connection never cross routes.
    const unsub = this.subscribeUpdate(sessionId, onUpdate)
    try {
      const result = await this.request("session/prompt", {
        sessionId,
        prompt: blocks,
      })
      return result as AcpTurnResult
    } finally {
      unsub()
    }
  }

  private initializeStream(stdout: NodeJS.ReadableStream): void {
    let buffer = this.lineBuf
    stdout.on("data", (chunk: unknown) => {
      const text = Buffer.isBuffer(chunk)
        ? chunk.toString("utf8")
        : String(chunk)
      buffer += text
      let idx: number
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        this.handleLine(line)
      }
      this.lineBuf = buffer
    })
    stdout.on("end", () => {
      const line = this.lineBuf.trim()
      this.lineBuf = ""
      if (line.length > 0) {
        this.handleLine(line)
      }
    })
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      return
    }
    // A single ndjson line larger than 16 MB is a fatal protocol violation:
    // kill the child and reject every pending request so no partial or
    // oversized message is ever processed.
    if (Buffer.byteLength(trimmed) > MAX_NDJSON_LINE_BYTES) {
      this.dead = true
      this.process.kill()
      const error = new Error("ndjson line exceeds the 16 MB protocol limit")
      for (const { reject } of this.pending.values()) {
        reject(error)
      }
      this.pending.clear()
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      this.dead = true
      // I4: an ndjson parse error / protocol violation must kill the child
      // process so it is not left orphaned (spec section 8).
      this.process.kill()
      for (const { reject } of this.pending.values()) {
        reject(new Error("ndjson parse error"))
      }
      this.pending.clear()
      return
    }
    const message = parsed as Record<string, unknown>
    const rawId = message["id"]
    const id: number | string | undefined =
      typeof rawId === "string" || typeof rawId === "number"
        ? rawId
        : undefined
    const rawMethod = message["method"]
    const method: string | undefined = typeof rawMethod === "string" ? rawMethod : undefined

    if (id !== undefined && method !== undefined) {
      // Server-to-client request: hand off, do not auto-answer.
      if (this.options.onServerRequest) {
        this.options.onServerRequest({
          id,
          method,
          params: message["params"],
        })
      }
      return
    }

    if (id === undefined && method !== undefined) {
      // Notification: route by session id.
      const update = message["params"] as
        | { sessionId?: string; update?: Record<string, unknown> }
        | undefined
      if (update && typeof update.sessionId === "string") {
        const sessionUpdate: AcpUpdate = {
          sessionId: update.sessionId,
          update: (update.update as Record<string, unknown>) ?? {},
        }
        this.emitUpdate(sessionUpdate)
      }
      return
    }

    // Response to a client request.
    if (id === undefined) {
      return
    }
    const pending = this.pending.get(id)
    if (!pending) {
      return
    }
    this.pending.delete(id)
    if ("error" in message) {
      const err = message["error"] as {
        code?: unknown
        message?: unknown
      }
      pending.reject(
        new Error(`agy error ${String(err.code)}: ${String(err.message)}`),
      )
      return
    }
    pending.resolve(message["result"])
  }

  private emitUpdate(update: AcpUpdate): void {
    let emitted: AcpUpdate = update
    if (this.options.inboundTransform !== undefined) {
      try {
        emitted = this.options.inboundTransform(update)
      } catch (error) {
        this.onDiagnostic(
          "warn",
          "ACP: deid inbound transform failed; emitting the original update",
          { error: error instanceof Error ? error.message : String(error) },
        )
      }
    }
    const cbs = this.sessionSubscribers.get(update.sessionId)
    if (!cbs) {
      return
    }
    // Snapshot so a subscriber that unsubscribes mid-turn cannot mutate the
    // set we are iterating.
    for (const cb of [...cbs]) {
      cb(emitted)
    }
  }

  subscribeUpdate(sessionId: string, cb: (update: AcpUpdate) => void): () => void {
    let set = this.sessionSubscribers.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionSubscribers.set(sessionId, set)
    }
    set.add(cb)
    return () => {
      set.delete(cb)
      if (set.size === 0) {
        this.sessionSubscribers.delete(sessionId)
      }
    }
  }
}

/**
 * Build a teardown function for an ACP child process.
 *
 * On POSIX the child is spawned detached (process group leader), so the whole
 * group is signalled: SIGTERM first, escalating to SIGKILL after 2000 ms if
 * the child has not exited, with the timer cleared once the child exits. On
 * Windows only the child itself is killed. The `groupKill` injection lets the
 * unit test observe the group signal without signalling a real process group.
 */
export function createProcessTerminator(
  child: { pid?: number; kill(signal?: NodeJS.Signals): boolean; exited(): Promise<void> },
  platform: NodeJS.Platform = process.platform,
  groupKill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => {
    process.kill(-pid, signal)
  },
): () => void {
  let killTimer: ReturnType<typeof setTimeout> | null = null
  const clearKillTimer = (): void => {
    if (killTimer !== null) {
      clearTimeout(killTimer)
      killTimer = null
    }
  }
  const scheduleKill = (): void => {
    killTimer = setTimeout(() => {
      killTimer = null
      if (child.pid !== undefined) {
        groupKill(child.pid, "SIGKILL")
      }
    }, 2000)
  }
  const terminator = (): void => {
    if (platform === "win32") {
      child.kill()
      return
    }
    if (child.pid !== undefined) {
      groupKill(child.pid, "SIGTERM")
    }
    // Clear the kill timer whether the child exits normally or abnormally, so
    // a rejected `exited()` never escapes as an unhandled rejection.
    child.exited().then(clearKillTimer, clearKillTimer)
    scheduleKill()
  }
  return terminator
}

function defaultSpawnProcess(opts: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}): AcpProcess {
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  })
  let exitedResolve!: () => void
  const exited = new Promise<void>((resolve) => {
    exitedResolve = resolve
  })
  let erroredResolve!: (err: Error) => void
  const errored = new Promise<Error>((resolve) => {
    erroredResolve = resolve
  })
  child.on("exit", () => {
    exitedResolve()
  })
  child.on("error", (err: Error) => {
    erroredResolve(err)
  })
  child.stdin!.setDefaultEncoding("utf8")
  child.stdout!.setEncoding("utf8")
  child.stderr!.setEncoding("utf8")
  const terminate = createProcessTerminator({
    pid: child.pid,
    kill(signal?: NodeJS.Signals): boolean {
      return child.kill(signal)
    },
    exited(): Promise<void> {
      return exited
    },
  })
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    pid: child.pid,
    kill() {
      terminate()
    },
    exited() {
      return exited
    },
    errored() {
      return errored
    },
  }
}

export function versionGte(observed: string, required: string): boolean {
  // A missing or empty version (observed="unknown") never satisfies the gate:
  // the observed side must be a real, parseable version string.
  if (observed.length === 0) return false
  const o = observed.split(".").map(Number)
  if (o.some((v) => Number.isNaN(v))) return false
  const r = required.split(".").map(Number)
  const len = Math.max(o.length, r.length)
  for (let i = 0; i < len; i++) {
    const a = o[i] ?? 0
    const b = r[i] ?? 0
    if (a > b) {
      return true
    }
    if (a < b) {
      return false
    }
  }
  return true
}

/** A benign authenticate error meaning agy already has an active session. */
function isAlreadyAuthenticatedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /already (authenticated|signed in|logged in)/i.test(message)
}
