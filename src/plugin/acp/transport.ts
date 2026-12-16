import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type {
  AcpInitializeInfo,
  AcpPermissionOption,
  AcpSessionInfo,
  AcpServerRequest,
  AcpTurnResult,
  AcpUpdate,
} from "./types"
import { AcpConnection, type AcpConnectionOptions } from "./connection"
import type { SpawnAcpProcess } from "./connection"
import { AcpSessionMap, contentFingerprint } from "./session-map"
import { SseSynthesizer } from "./synthesizer"
import {
  classifyNoticeText,
  isAccountIdentitySignal,
  mapPermissionOptions,
} from "./dialect"
import type { GeminiContent } from "./session-map"
import { childRegistry, type ChildRegistry, type Slot } from "./child-registry"

/**
 * Extract the notice-relevant text from a session/update notification:
 * agent_message_chunk content text, or a string `notice` field. Undefined
 * when the update carries neither. Shared by live turns and prefix replay so
 * both paths classify account notices identically (spec 6.3).
 */
function noticeTextFromUpdate(update: AcpUpdate): string | undefined {
  const kind = String(update.update["sessionUpdate"] ?? "")
  if (kind === "agent_message_chunk") {
    const content = update.update["content"]
    if (content && typeof content === "object") {
      const text = (content as { text?: unknown }).text
      if (typeof text === "string") return text
    }
    return undefined
  }
  if (typeof update.update["notice"] === "string") {
    return update.update["notice"] as string
  }
  return undefined
}

/**
 * C1 session-identity ruling: no per-session identifier exists in the aisdk
 * hook event (`sdk: { model, package, options, sdk }`) or in the synthetic
 * fetch inputs (init.headers/body). The SessionMap key must therefore scope by
 * conversation, not by model alone — otherwise two OpenCode conversations
 * sharing a model share one fingerprint chain and contaminate each other's
 * history (spec 5.4). Key = `modelId + ":" + sha256(firstUserContentFingerprint)`,
 * falling back to `modelId` alone when there is no user content. The digest is
 * of the content fingerprint (text + role + images), never of raw user text.
 */
function firstUserContentFingerprint(contents: GeminiContent[]): string | undefined {
  const firstUser = contents.find((c) => c.role === "user")
  return firstUser ? contentFingerprint(firstUser) : undefined
}

/**
 * Extract the system prompt text from a Gemini `systemInstruction` value, which
 * may be a plain string or `{ parts: [{ text }] }`. Returns undefined when no
 * text is present.
 */
function systemPromptText(systemInstruction: unknown): string | undefined {
  if (typeof systemInstruction === "string") return systemInstruction
  if (systemInstruction && typeof systemInstruction === "object") {
    const parts = (systemInstruction as { parts?: unknown }).parts
    if (Array.isArray(parts)) {
      const texts = parts
        .filter(
          (p): p is { text: string } =>
            typeof p === "object" && p !== null && typeof (p as { text?: unknown }).text === "string",
        )
        .map((p) => (p as { text: string }).text)
      if (texts.length > 0) return texts.join("\n")
    }
  }
  return undefined
}

/**
 * Configuration for the ACP transport lazy singleton lifecycle.
 */
export interface AcpTransportConfig {
  agyPath: string
  minVersion: string
  sandbox: boolean
  idleMs: number
  permissionFallback: "deny" | "allow"
  autoApprove: boolean
  mcpScope: "isolated" | "inherit" | "custom"
  geminiDir: string
  disableTelemetry: boolean
  maxConcurrentChildren: number
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

/**
 * Lazy singleton around an ACP connection.
 *
 * Spawns the agy child process on first `ensureConnection`, memoizes the
 * connection across calls, arms an idle timer that closes the connection
 * when there is no activity, respawns on unexpected process exit, and
 * persists account flags across respawns. Turn execution (`fetch`) runs the
 * session plan through the connection and synthesizes Gemini SSE responses;
 * account notices are classified by the dialect on every text chunk.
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
  private readonly registry: ChildRegistry
  private connection: AcpConnection | null = null
  private slot: Slot | null = null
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
  private readonly sessionMap = new AcpSessionMap()
  private noticeMessage = ""
  private noticeAppealUrl = ""
  private connectionJustRespawned = false
  private readonly systemPromptAppendCache = new Map<
    AcpConnection,
    { supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" } | null
  >()
  private systemPromptDegraded = false
  private isolatedDir: string | null = null
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void

  constructor(opts: {
    config: AcpTransportConfig
    cwd: string
    spawnProcess?: SpawnAcpProcess
    registry?: ChildRegistry
  }) {
    this.config = opts.config
    this.cwd = opts.cwd
    this.spawnProcess = opts.spawnProcess
    this.registry = opts.registry ?? childRegistry
    this.onDiagnostic = opts.config.onDiagnostic ?? (() => {})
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

  private async handleServerRequest(req: AcpServerRequest): Promise<void> {
    const conn = this.connection
    if (!conn) return
    if (req.method === "session/request_permission") {
      const params = req.params as { options?: AcpPermissionOption[]; title?: string } | undefined
      const options = params?.options ?? []
      const mapped = mapPermissionOptions(options)
      const title = params?.title ?? ""
      const allOptions = [
        ...(mapped.allow ? [mapped.allow] : []),
        ...(mapped.deny ? [mapped.deny] : []),
      ]
      let answer: { optionId: string }
      if (this.approvalHandler) {
        answer = await this.approvalHandler(title, allOptions)
      } else {
        const fallback = this.config.permissionFallback
        const chosen = fallback === "allow" ? mapped.allow : mapped.deny
        answer = { optionId: chosen?.optionId ?? "deny" }
      }
      if (mapped.allow !== undefined || mapped.deny !== undefined) {
        conn.respondPermissionSelected(req.id, answer.optionId)
      } else {
        conn.respondPermissionCancelled(req.id)
      }
    } else {
      conn.failServerRequest(req.id, "method not found")
    }
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    let url: URL
    let bodyStr: string | undefined
    if (input instanceof Request) {
      url = new URL(input.url)
      bodyStr = await input.text()
    } else {
      url = input instanceof URL ? input : new URL(String(input))
      bodyStr = typeof init?.body === "string" ? init.body : undefined
    }
    const body = bodyStr ? JSON.parse(bodyStr) : {}
    const m = url.pathname.match(/\/models\/([^/:]+):(streamGenerateContent|generateContent)$/)
    if (!m) {
      throw new Error(`Unsupported ACP request path: ${url.pathname}`)
    }
    const modelId = m[1]!
    const stream = m[2] === "streamGenerateContent"
    const contents = (body.contents as GeminiContent[] | undefined) ?? []
    const systemInstruction = body.systemInstruction

    const flags = this.getFlags()
    if (flags.tosDisabled) {
      throw new Error(`${this.noticeMessage}${this.noticeAppealUrl ? " " + this.noticeAppealUrl : ""}`.trim())
    }
    if (flags.verificationRequired) {
      throw new Error(this.noticeMessage)
    }

    const conn = await this.ensureConnection()
    const wasRespawned = this.connectionJustRespawned
    this.connectionJustRespawned = false

    const systemPrompt =
      systemInstruction !== undefined ? systemPromptText(systemInstruction) : undefined
    let systemPromptSupported = false
    if (systemPrompt !== undefined && !this.systemPromptDegraded) {
      const cached = this.systemPromptAppendCache.get(conn)
      if (cached === null || cached === undefined) {
        const validation = await validateSystemPromptAppend(conn)
        this.systemPromptAppendCache.set(conn, validation)
        systemPromptSupported = validation.supported
        if (!validation.supported) {
          console.warn(
            "ACP: systemPrompt.append not supported by agy; degrading to no-append for this turn",
          )
        }
      } else {
        systemPromptSupported = cached.supported
      }
    }

    const firstUserFp = firstUserContentFingerprint(contents)
    const key =
      firstUserFp !== undefined
        ? `${modelId}:${createHash("sha256").update(firstUserFp).digest("hex")}`
        : modelId
    const plan = this.sessionMap.planTurn(key, contents)

    let sessionId: string
    let newDeltaModelId = ""
    try {
      if (plan.kind === "forkAndContinue") {
        const forked = await conn.forkSession(plan.forkFrom, this.cwd)
        sessionId = forked.sessionId
        await conn.setModel(sessionId, modelId, forked.models.availableModels)
        this.sessionMap.commitFresh(
          key,
          forked.sessionId,
          forked.models.currentModelId,
          contents,
        )
      } else if (plan.kind === "replayFresh") {
        const info = await this.establishFreshSession(
          conn,
          this.cwd,
          systemPrompt,
          systemPromptSupported,
        )
        sessionId = info.sessionId
        await conn.setModel(sessionId, modelId, info.models.availableModels)
        if (plan.prefixBlocks.length > 0) {
          let replayNotice: string | null = null
          await conn.prompt(info.sessionId, plan.prefixBlocks, (update) => {
            // replay prefix: consume updates without emitting to the client,
            // but still classify account notices (spec 6.3)
            if (replayNotice !== null) return
            const noticeText = noticeTextFromUpdate(update)
            if (noticeText === undefined) return
            const notice = classifyNoticeText(noticeText)
            if (notice.kind !== "none" && notice.kind !== "security_warning") {
              replayNotice =
                notice.kind === "tos_disabled" && notice.appealUrl
                  ? `${notice.message} ${notice.appealUrl}`
                  : notice.message
            }
          })
          if (replayNotice !== null) {
            throw new Error(replayNotice)
          }
        }
        this.sessionMap.commitFresh(
          key,
          info.sessionId,
          info.models.currentModelId,
          contents,
        )
      } else {
        const mapped = this.sessionMap.get(key)
        if (mapped) {
          if (wasRespawned) {
            const info = await conn.loadSession(
              mapped.agySessionId,
              this.cwd,
              // I2: replayed in-band notices (e.g. TOS text) must be classified,
              // not skipped — a non-none/non-security_warning notice throws into
              // the same enrichTurnFailure path (spec 6.3, section 8).
              (update) => {
                const noticeText = noticeTextFromUpdate(update)
                if (noticeText === undefined) return
                const notice = classifyNoticeText(noticeText)
                if (notice.kind === "none" || notice.kind === "security_warning") return
                throw new Error(
                  notice.kind === "tos_disabled" && notice.appealUrl
                    ? `${notice.message} ${notice.appealUrl}`
                    : notice.message,
                )
              },
            )
            sessionId = info.sessionId
            await conn.setModel(sessionId, modelId, info.models.availableModels)
          } else {
            sessionId = mapped.agySessionId
          }
        } else {
          const info = await this.establishFreshSession(
            conn,
            this.cwd,
            systemPrompt,
            systemPromptSupported,
          )
          sessionId = info.sessionId
          await conn.setModel(sessionId, modelId, info.models.availableModels)
          newDeltaModelId = info.models.currentModelId
        }
      }
    } catch (err) {
      throw this.enrichTurnFailure(err)
    }

    const synthesizer = new SseSynthesizer({ modelId })
    synthesizer.start()

    this.beginActivity()
    let failure: Error | null = null
    let result: AcpTurnResult | undefined
    try {
      result = await conn.prompt(sessionId, plan.promptBlocks, (update) => {
        if (failure !== null) return
        const noticeText = noticeTextFromUpdate(update)
        if (noticeText !== undefined) {
          const notice = classifyNoticeText(noticeText)
          if (notice.kind !== "none" && notice.kind !== "security_warning") {
            // I1: align mid-turn mapping with enrichTurnFailure (transport.ts:366).
            // tos_disabled -> tosDisabled + invalidateAll; auth_failure ->
            // invalidateAll WITHOUT any flag; verification_required ->
            // verificationRequired only.
            if (notice.kind === "tos_disabled") {
              this.markFlagged("tosDisabled")
              this.noticeMessage = notice.message
              this.noticeAppealUrl = notice.appealUrl ?? ""
              this.sessionMap.invalidateAll()
            } else if (notice.kind === "verification_required") {
              this.markFlagged("verificationRequired")
              this.noticeMessage = notice.message
            } else if (notice.kind === "auth_failure") {
              this.sessionMap.invalidateAll()
            }
            const msg =
              notice.kind === "tos_disabled" && notice.appealUrl
                ? `${notice.message} ${notice.appealUrl}`
                : notice.message
            failure = new Error(msg)
            return
          }
        }
        synthesizer.onUpdate(update)
      })
    } catch (err) {
      throw this.enrichTurnFailure(err)
    } finally {
      this.endActivity()
    }
    if (failure !== null) throw failure
    if (result !== undefined) synthesizer.onTurnDone(result)

    if (plan.kind === "delta") {
      const mapped = this.sessionMap.get(key)
      if (mapped) {
        const sentCount = (plan as { sentCount: number }).sentCount
        this.sessionMap.commitDelta(key, mapped, contents.slice(sentCount))
      } else {
        this.sessionMap.commitFresh(key, sessionId, newDeltaModelId, contents)
      }
    }

    if (stream) {
      return new Response(synthesizer.stream(), {
        headers: { "content-type": "text/event-stream" },
      })
    }
    const chunks = synthesizer.chunks()
    let text = ""
    for (const chunk of chunks) {
      const m2 = chunk.match(/^data: (.+)$/m)
      if (m2) {
        try {
          const frame = JSON.parse(m2[1]!)
          const parts = frame.candidates?.[0]?.content?.parts
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (part && typeof part === "object" && typeof (part as { text?: string }).text === "string") {
                text += (part as { text: string }).text
              }
            }
          }
        } catch {
          // ignore malformed frames when assembling the non-stream body
        }
      }
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
      }),
      { headers: { "content-type": "application/json" } },
    )
  }

  forgetSession(key: string): void {
    this.sessionMap.delete(key)
  }

  /**
   * Classify a turn-step failure (session establishment or prompt rejection)
   * through the dialect, apply the account-state contract (spec 6.3), and
   * return the error to rethrow. Identity signals invalidate the session map
   * so no stale agy session survives an account boundary; tos/verification
   * kinds persist their flags. No retry.
   */
  private enrichTurnFailure(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err)
    const notice = classifyNoticeText(message)
    if (notice.kind === "tos_disabled") {
      this.markFlagged("tosDisabled")
      this.sessionMap.invalidateAll()
    } else if (notice.kind === "verification_required") {
      this.markFlagged("verificationRequired")
    } else if (notice.kind === "auth_failure") {
      this.sessionMap.invalidateAll()
    }
    const appeal = notice.kind === "tos_disabled" && notice.appealUrl ? ` ${notice.appealUrl}` : ""
    return new Error(`${message}${appeal}`)
  }

  /**
   * I3: establishes a fresh agy session, attaching the OpenCode system prompt
   * via `session/new` params `_meta: { antigravity: { systemPrompt: { append: <text>} } }`
   * when the probe says supported (spec D7, section 8). A rejection of that
   * session/new degrades ONCE to a plain session/new without append plus a
   * one-time warning; subsequent sessions skip the attach.
   */
  private async establishFreshSession(
    conn: AcpConnection,
    cwd: string,
    systemPrompt: string | undefined,
    systemPromptSupported: boolean,
  ): Promise<AcpSessionInfo> {
    const meta =
      systemPromptSupported && systemPrompt !== undefined && !this.systemPromptDegraded
        ? { antigravity: { systemPrompt: { append: systemPrompt } } }
        : undefined
    try {
      return await conn.newSession(cwd, meta)
    } catch (err) {
      if (meta !== undefined && !this.systemPromptDegraded) {
        this.systemPromptDegraded = true
        console.warn(
          "ACP: systemPrompt.append rejected by agy; degrading to no-append for this conversation",
        )
        return await conn.newSession(cwd)
      }
      throw err
    }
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
    this.removeIsolatedDir()
    if (this.connection !== null) {
      try {
        await this.connection.close()
        this.onDiagnostic("debug", "ACP child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP child close failed", {
          error: String(error),
        })
      }
      this.connection = null
    }
    this.releaseSlot()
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
      void this.close()
    }
  }

  async close(): Promise<void> {
    this.removeIsolatedDir()
    if (this.connection !== null) {
      try {
        await this.connection.close()
        this.onDiagnostic("debug", "ACP child closed")
      } catch (error) {
        this.onDiagnostic("warn", "ACP child close failed", {
          error: String(error),
        })
      }
      this.connection = null
    }
    this.releaseSlot()
  }

  private removeIsolatedDir(): void {
    if (this.isolatedDir === null) return
    const dir = this.isolatedDir
    this.isolatedDir = null
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore a missing directory
    }
  }

  private fsExistsDir(path: string): boolean {
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  }

  /** Release the slot held by this connection, exactly once, idempotently. */
  private releaseSlot(): void {
    if (this.slot !== null) {
      this.slot.release()
      this.slot = null
    }
  }

  private async spawnConnection(): Promise<AcpConnection> {
    // Acquire a child slot before spawning; it is released on every exit path
    // (spawn failure, dispose, idle close, unexpected child exit) so the
    // queue can never deadlock.
    const slot = await this.registry.acquire()
    if (this.disposed) {
      slot.release()
      throw new Error("transport disposed")
    }
    this.slot = slot
    try {
      let geminiDir: string | undefined
      switch (this.config.mcpScope) {
        case "inherit":
          geminiDir = undefined
          break
        case "custom":
          if (!this.fsExistsDir(this.config.geminiDir)) {
            throw new Error(
              `acp_gemini_dir does not exist or is not a directory: "${this.config.geminiDir}"`,
            )
          }
          geminiDir = this.config.geminiDir
          this.onDiagnostic("debug", `ACP gemini dir: ${this.config.geminiDir}`)
          break
        case "isolated":
          geminiDir = mkdtempSync(join(tmpdir(), "agy-acp-gemini-"))
          this.isolatedDir = geminiDir
          break
      }
      const opts: AcpConnectionOptions = {
        command: this.config.agyPath,
        minVersion: this.config.minVersion,
        cwd: this.cwd,
        sandbox: this.config.sandbox,
        autoApprove: this.config.autoApprove,
        geminiDir,
        disableTelemetry: this.config.disableTelemetry,
        onDiagnostic: this.onDiagnostic,
        spawnProcess: this.spawnProcess,
        onServerRequest: (req) => void this.handleServerRequest(req),
      }
      const connection = await AcpConnection.spawn(opts)
      this.spawnPromise = null
      if (this.disposed) {
        void connection.close()
        this.removeIsolatedDir()
        this.releaseSlot()
        this.connection = null
        throw new Error("transport disposed")
      }
      this.connection = connection
      this.connectionJustRespawned = true
      this.activityCount = 0
      this.armIdleTimer()
      connection.process.exited().then(() => {
        this.removeIsolatedDir()
        this.releaseSlot()
        this.connection = null
      })
      return connection
    } catch (err) {
      this.spawnPromise = null
      this.removeIsolatedDir()
      this.releaseSlot()
      throw err
    }
  }
}

export async function validateSystemPromptAppend(
  conn: { initialize: AcpInitializeInfo },
): Promise<{ supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" }> {
  // The initialize capability `_meta.antigravity.systemPrompt.append` is the
  // only non-polluting signal agy gives for append support (probe-verified on
  // 1.5.29: initialize advertises it under agentCapabilities._meta). The exact
  // attachment point stays a live-probe open item; "session-new-param" is the
  // assumed shape. A billed prompt-based probe is deliberately avoided.
  const caps = conn.initialize.agentCapabilities as {
    _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } }
  }
  const supported = caps._meta?.antigravity?.systemPrompt?.append === true
  return { supported, shape: supported ? "session-new-param" : "unsupported" }
}
