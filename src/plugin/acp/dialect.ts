// Purpose: Classify agy notice text into account states and format tool-call narration for the transcript.
// Data & Logic Flow: classifyNoticeText matches notices by priority; narration helpers format strings; identity signals flag bench-worthy.
// Key Components: AcpNoticeKind, AcpNotice, classifyNoticeText, toolNarrationLabel, formatToolNarration, formatToolFailure.

export type AcpNoticeKind =
  | "tos_disabled"
  | "verification_required"
  | "license_required"
  | "quota_exhausted"
  | "security_warning"
  | "auth_failure"
  | "none"

export interface AcpNotice {
  kind: AcpNoticeKind
  message: string
  appealUrl?: string
}

const APPEAL_URL = "https://antigravity.google.com/appeal"
const appealUrlPattern = /https?:\/\/antigravity\.google\.com\/appeal[^\s"']*/i
const MAX_AGENT_NOTICE_LENGTH = 2000

export type NoticeTextSource = "structured" | "agent_message"

function isAgentMessageNoticeText(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ").trim()
  if (normalized.length === 0 || normalized.length > MAX_AGENT_NOTICE_LENGTH) return false
  return (
    /^(?:(?:(?:your|this|the)\s+)?(?:account|service)\b.{0,240}\b(?:terms of service|violat\w*\s+(?:of\s+)?terms of service)\b|(?:violation of terms of service\b)|(?:terms of service\b.{0,120}\b(?:disabled|blocked|suspended)\b)|(?:(?:submit appeal:\s*)?https?:\/\/antigravity\.google\.com\/appeal\S*$))/i.test(
      normalized,
    ) ||
    /^(?:please\s+)?verify your account\b/i.test(normalized) ||
    /^(?:(?:(?:this|the)\s+model|your\s+account)\s+(?:requires?|needs)\s+(?:a\s+|an\s+)?license\b|license\b.{0,120}\b(?:required|rejected|accept(?:ance|ed)?)\b|you\s+(?:must|need to)\s+(?:accept|review)\s+(?:the\s+)?license\b)/i.test(
      normalized,
    ) ||
    /^(?:(?:your|the)\s+)?quota\b.{0,120}\b(?:exhausted|limit reached|rate limit)\b/i.test(normalized) ||
    /^(?:⚠\s*)?RESOURCE[_ ]EXHAUSTED\b/i.test(normalized) ||
    /^(?:(?:please\s+)?sign in\b|(?:you are|user is)\s+not logged in\b|not logged in\b|unauthenticated\b)/i.test(
      normalized,
    ) ||
    /^agy\.security\.warning\b/i.test(normalized)
  )
}

export function classifyNoticeText(
  text: string,
  source: NoticeTextSource = "structured",
): AcpNotice {
  // agent_message_chunk carries ordinary model output too. Only treat it as a
  // notice when the whole chunk is shaped like one of the canonical notices,
  // so assistant prose or code mentioning license_required cannot bench a
  // profile. Structured notice fields and error payloads stay authoritative.
  if (source === "agent_message" && !isAgentMessageNoticeText(text)) {
    return { kind: "none", message: text }
  }
  const lowered = text.toLowerCase()

  // Order matters: TOS before verification before quota. A TOS notice may
  // contain overlapping words such as "account".
  if (
    lowered.includes("violation of terms of service") ||
    lowered.includes("terms of service") ||
    lowered.includes(APPEAL_URL.toLowerCase())
  ) {
    const match = text.match(appealUrlPattern)
    return { kind: "tos_disabled", message: text, ...(match ? { appealUrl: match[0] } : {}) }
  }

  if (lowered.includes("verify your account")) {
    return { kind: "verification_required", message: text }
  }

  // A license rejection benches the profile like TOS/verification, but does not
  // necessarily carry the Antigravity appeal URL, so it is checked before quota
  // and never misclassified as TOS (which requires the terms-of-service anchor
  // or the appeal URL).
  if (
    lowered.includes("license") &&
    (lowered.includes("required") || lowered.includes("accept") || lowered.includes("rejected"))
  ) {
    return { kind: "license_required", message: text }
  }

  if (
    lowered.includes("quota") &&
    (lowered.includes("exhausted") ||
      lowered.includes("limit reached") ||
      lowered.includes("rate limit"))
  ) {
    return { kind: "quota_exhausted", message: text }
  }

  if (
    lowered.includes("sign in") ||
    lowered.includes("not logged in") ||
    lowered.includes("unauthenticated")
  ) {
    return { kind: "auth_failure", message: text }
  }

  if (lowered.includes("agy.security.warning")) {
    return { kind: "security_warning", message: text }
  }

  return { kind: "none", message: text }
}

export type AcpToolNarrationMode = "summary" | "full" | "off"

export const TOOL_NARRATION_LABEL_LIMIT = 60

export function toolNarrationLabel(call: { title?: string; toolSummary?: string }): string {
  const label = (call.toolSummary ?? "").trim() || (call.title ?? "").trim()
  if (label.length > TOOL_NARRATION_LABEL_LIMIT) {
    return label.slice(0, TOOL_NARRATION_LABEL_LIMIT - 3) + "..."
  }
  return label
}

export function toolFailureStatus(status: string | undefined): boolean {
  if (!status) return false
  const lowered = status.toLowerCase()
  return (
    lowered === "failed" ||
    lowered === "error" ||
    lowered === "cancelled" ||
    lowered === "canceled"
  )
}

export function formatToolNarration(
  call: { title?: string; status?: string; toolSummary?: string },
  mode: AcpToolNarrationMode,
): string | undefined {
  if (mode === "off") return undefined
  if (mode === "full") {
    const parts = [`[tool]`, call.title ?? ""]
    if (call.status) {
      parts.push(call.status)
    }
    return parts.join(" ").trimEnd()
  }
  return `[tool] ${toolNarrationLabel(call)}`
}

export function formatToolFailure(call: {
  title?: string
  status?: string
  toolSummary?: string
}): string {
  const parts = [`[tool]`, toolNarrationLabel(call)]
  if (call.status) {
    parts.push(call.status)
  }
  return parts.join(" ")
}

export function isAccountIdentitySignal(notice: AcpNotice): boolean {
  return notice.kind === "tos_disabled" || notice.kind === "auth_failure"
}
