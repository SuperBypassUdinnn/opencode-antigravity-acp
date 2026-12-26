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

export function classifyNoticeText(text: string): AcpNotice {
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
