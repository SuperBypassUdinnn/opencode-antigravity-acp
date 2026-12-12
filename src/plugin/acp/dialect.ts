import type { AcpPermissionOption } from "./types"

export type AcpNoticeKind =
  | "tos_disabled"
  | "verification_required"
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

export function mapPermissionOptions(options: AcpPermissionOption[]): {
  allow?: AcpPermissionOption
  deny?: AcpPermissionOption
} {
  const allow = options.find((option) => option.kind === "allow_once")
  const deny = options.find((option) => option.kind === "reject_once")

  return {
    ...(allow ? { allow: { ...allow, name: allow.name ?? "Allow" } } : {}),
    ...(deny ? { deny: { ...deny, name: deny.name ?? "Deny" } } : {}),
  }
}

export function formatToolNarration(call: { title?: string; status?: string }): string {
  const parts = [`[tool]`, call.title ?? ""]
  if (call.status) {
    parts.push(call.status)
  }
  return parts.join(" ").trimEnd()
}

export function isAccountIdentitySignal(notice: AcpNotice): boolean {
  return notice.kind === "tos_disabled" || notice.kind === "auth_failure"
}
