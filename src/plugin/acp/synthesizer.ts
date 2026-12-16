import type { AcpTurnResult, AcpUpdate } from "./types"
import { formatToolNarration } from "./dialect"

// Format authority (one `data: ` JSON line per frame, the native
// generativelanguage SSE shape that @ai-sdk/google parses: candidates at the
// top level, NOT the Antigravity backend envelope {response:{...}}. The wire
// path unwraps that envelope in the streaming transformer; the ACP path feeds
// the SDK directly, so any wrapper makes the SDK see zero candidates and end
// with an unknown finish reason):
//   data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"..."}],"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":N,"candidatesTokenCount":N,"totalTokenCount":N}}\n\n
// Mid-stream text/thought/narration deltas omit finishReason and carry only
// the new text, because agy agent_message_chunk notifications are deltas and
// the SDK concatenates parts. Only the final onTurnDone frame carries
// finishReason "STOP" plus usageMetadata; it has no content so the full turn
// text is not appended twice. The stream ends after the final frame (no
// [DONE] line), matching what OpenCode consumes.

const CANDIDATE_INDEX = 0
const CONTENT_ROLE = "model"

interface AccumulatedUsage {
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  totalTokens: number
}

const EMPTY_USAGE: AccumulatedUsage = {
  inputTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  totalTokens: 0,
}

type SessionUpdateKind = string

function asTextBlock(value: unknown): { text: string } | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  if (typeof record.text !== "string") return undefined
  return { text: record.text }
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined
}

export class SseSynthesizer {
  private readonly modelId: string
  private frames: string[] = []
  private text = ""
  private thinking = ""
  private usage: AccumulatedUsage = { ...EMPTY_USAGE }
  private lastTitle: string | undefined
  private lastStatus: string | undefined

  constructor(opts: { modelId: string }) {
    this.modelId = opts.modelId
  }

  start(): void {
    this.frames = []
    this.text = ""
    this.thinking = ""
    this.usage = { ...EMPTY_USAGE }
    this.lastTitle = undefined
    this.lastStatus = undefined
  }

  onUpdate(u: AcpUpdate): void {
    const kind = String(u.update["sessionUpdate"] ?? "")

    switch (kind) {
      case "agent_message_chunk": {
        const block = asTextBlock(u.update["content"])
        if (block) {
          this.text += block.text
          this.enqueueTextDelta(block.text)
        }
        return
      }
      case "agent_thought_chunk": {
        const block = asTextBlock(u.update["content"])
        if (block) {
          this.thinking += block.text
          this.enqueueThinkingDelta(block.text)
        }
        return
      }
      case "tool_call":
      case "tool_call_update": {
        const title = u.update["title"]
        const status = u.update["status"]
        const titleStr = typeof title === "string" ? title : undefined
        const statusStr = typeof status === "string" ? status : undefined
        if (titleStr === this.lastTitle && statusStr === this.lastStatus) {
          return
        }
        this.lastTitle = titleStr
        this.lastStatus = statusStr
        this.enqueueTextDelta(formatToolNarration({ title: titleStr, status: statusStr }))
        return
      }
      case "usage_update": {
        const keys = [
          "inputTokens",
          "outputTokens",
          "thoughtTokens",
          "cachedReadTokens",
          "cachedWriteTokens",
          "totalTokens",
        ] as const
        for (const key of keys) {
          const v = asNumber(u.update[key])
          if (v !== undefined) this.usage[key] += v
        }
        return
      }
      default:
        // session_info_update / available_commands_update ignored
        return
    }
  }

  onTurnDone(result: AcpTurnResult): void {
    const resolved = result.usage ?? this.usage
    // Gemini closes a stream with a finish-only chunk; repeating the turn text
    // here would make the SDK append the whole message a second time.
    const frame = {
      candidates: [
        {
          index: CANDIDATE_INDEX,
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: resolved.inputTokens,
        candidatesTokenCount: resolved.outputTokens,
        totalTokenCount: resolved.totalTokens,
        thoughtsTokenCount: result.usage?.thoughtTokens ?? 0,
      },
    }
    this.frames.push(`data: ${JSON.stringify(frame)}\n\n`)
  }

  chunks(): string[] {
    return this.frames
  }

  stream(): ReadableStream<Uint8Array> {
    const self = this
    return new ReadableStream<Uint8Array>({
      start(controller): void {
        for (const chunk of self.frames) {
          controller.enqueue(new TextEncoder().encode(chunk))
        }
        controller.close()
      },
    })
  }

  private enqueueTextDelta(text: string): void {
    this.frames.push(`data: ${JSON.stringify({
      candidates: [
        {
          index: CANDIDATE_INDEX,
          content: { role: CONTENT_ROLE, parts: [{ text }] },
        },
      ],
    })}\n\n`)
  }

  private enqueueThinkingDelta(thinking: string): void {
    this.frames.push(`data: ${JSON.stringify({
      candidates: [
        {
          index: CANDIDATE_INDEX,
          content: { role: CONTENT_ROLE, parts: [{ text: thinking, thought: true }] },
        },
      ],
    })}\n\n`)
  }
}
