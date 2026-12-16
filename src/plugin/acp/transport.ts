import { createHash } from "node:crypto"
import type { AcpPermissionOption } from "./types"
import { AcpRuntime } from "./runtime"
import type { ChildRegistry } from "./child-registry"
import type { AcpConnection, SpawnAcpProcess } from "./connection"
import { SseSynthesizer } from "./synthesizer"
import type { GeminiContent } from "./session-map"
import { contentFingerprint } from "./session-map"

/**
 * Extract the system prompt text from a Gemini `systemInstruction` value,
 * which may be a plain string or `{ parts: [{ text }] }`. Returns undefined
 * when no text is present.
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
 * C1 session-identity ruling: no per-session identifier exists in the aisdk
 * hook event (`sdk: { model, package, options, sdk }`) or in the synthetic
 * fetch inputs (init.headers/body). The SessionMap key must therefore scope by
 * conversation, not by model alone — otherwise two OpenCode conversations
 * sharing a model share one fingerprint chain and contaminate each other's
 * history (spec 5.4). Key = `modelId + ":" + sha256(firstUserContentFingerprint)`,
 * falling back to `modelId` alone when there is no user content. The digest is
 * of the content fingerprint (text + role + images), never of raw user text.
 *
 * This is the legacy fingerprint key; Task 5 replaces it with the OpenCode
 * session identity. Until then the transport wraps it as
 * `{ kind: "primary", openCodeSessionID: key }`, which the runtime keys by
 * `sessionKeyId` = `primary:${key}`.
 */
function firstUserContentFingerprint(contents: GeminiContent[]): string | undefined {
  const firstUser = contents.find((c) => c.role === "user")
  return firstUser ? contentFingerprint(firstUser) : undefined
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
 * Thin wrapper around the ACP runtime. The transport parses the fetch
 * request, assembles the Gemini SSE response, and owns the
 * `SseSynthesizer`; turn execution (session establishment, planning, prompt
 * delivery, notice classification, session-map commitment) lives in
 * `AcpRuntime`.
 */
export class AcpTransport {
  private readonly runtime: AcpRuntime

  constructor(opts: {
    config: AcpTransportConfig
    cwd: string
    spawnProcess?: SpawnAcpProcess
    registry?: ChildRegistry
  }) {
    this.runtime = new AcpRuntime({
      config: opts.config,
      cwd: opts.cwd,
      spawnProcess: opts.spawnProcess,
      registry: opts.registry,
      onDiagnostic: opts.config.onDiagnostic,
    })
  }

  ensureConnection(): Promise<AcpConnection> {
    return this.runtime.ensureConnection()
  }

  isAlive(): boolean {
    return this.runtime.isAlive()
  }

  markFlagged(flag: "tosDisabled" | "verificationRequired"): void {
    this.runtime.markFlagged(flag)
  }

  getFlags(): { tosDisabled: boolean; verificationRequired: boolean } {
    return this.runtime.getFlags()
  }

  setApprovalHandler(
    handler: ((title: string, options: AcpPermissionOption[]) => Promise<{ optionId: string }>) | null,
  ): void {
    this.runtime.setApprovalHandler(handler)
  }

  getApprovalHandler(): ((title: string, options: AcpPermissionOption[]) => Promise<{ optionId: string }>) | null {
    return this.runtime.getApprovalHandler()
  }

  forgetSession(key: string): void {
    this.runtime.forgetSession(key)
  }

  close(): Promise<void> {
    return this.runtime.close()
  }

  beginActivity(): void {
    this.runtime.beginActivity()
  }

  endActivity(): void {
    this.runtime.endActivity()
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose()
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

    const systemPrompt =
      systemInstruction !== undefined ? systemPromptText(systemInstruction) : undefined

    const firstUserFp = firstUserContentFingerprint(contents)
    const key =
      firstUserFp !== undefined
        ? `${modelId}:${createHash("sha256").update(firstUserFp).digest("hex")}`
        : modelId

    const synthesizer = new SseSynthesizer({ modelId })
    synthesizer.start()

    const { result } = await this.runtime.turn(
      { key: { kind: "primary", openCodeSessionID: key }, modelId, contents, systemPrompt },
      { onUpdate: (update) => synthesizer.onUpdate(update) },
    )
    synthesizer.onTurnDone(result ?? { stopReason: "end_turn" })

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
}

/**
 * Moved to `src/plugin/acp/runtime.ts` with the turn logic; re-exported here
 * so existing imports (`./transport`) keep working.
 */
export { validateSystemPromptAppend } from "./runtime"

