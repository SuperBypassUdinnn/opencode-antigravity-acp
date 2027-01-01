// Purpose: Tests the ACP dialect: notice classification, tool narration/formatting, failure status detection, account-identity signals.
// Data & Logic Flow: notice text classifies by kind; tool statuses map to narration lines or failure markings; TOS and auth signals bench the profile.
// Key Components: classifyNoticeText, formatToolNarration, toolFailureStatus, formatToolFailure, isAccountIdentitySignal.

import { describe, expect, it } from "vitest"
import {
  classifyNoticeText,
  formatToolFailure,
  formatToolNarration,
  isAccountIdentitySignal,
  toolFailureStatus,
} from "./dialect"
import type { AcpNotice, AcpNoticeKind } from "./dialect"

const TOS_TEXT =
  "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product. Submit Appeal: https://antigravity.google.com/appeal"

function expectNotice(actual: AcpNotice, kind: AcpNoticeKind): void {
  expect(actual.kind).toBe(kind)
  expect(typeof actual.message).toBe("string")
}

describe("classifyNoticeText", () => {
  it("classifies TOS disabled from 'violation of terms of service' and extracts the appeal URL", () => {
    const notice = classifyNoticeText(TOS_TEXT)
    expectNotice(notice, "tos_disabled")
    expect(notice.appealUrl).toBe("https://antigravity.google.com/appeal")
  })

  it("classifies TOS disabled from the appeal URL alone", () => {
    const notice = classifyNoticeText("Submit Appeal: https://antigravity.google.com/appeal")
    expectNotice(notice, "tos_disabled")
    expect(notice.appealUrl).toBe("https://antigravity.google.com/appeal")
  })

  it("TOS anchor wins when a notice also contains 'account'", () => {
    const notice = classifyNoticeText("this account is blocked: violation of terms of service")
    expectNotice(notice, "tos_disabled")
  })

  it("classifies 'verify your account' as verification_required", () => {
    expectNotice(classifyNoticeText("please verify your account before continuing"), "verification_required")
  })

  it("classifies a license rejection as license_required", () => {
    const notice = classifyNoticeText("This model requires a license acceptance to continue. Please review the license terms.")
    expectNotice(notice, "license_required")
    expect(notice.appealUrl).toBeUndefined()
  })

  it("classifies a license rejection containing 'accept' as license_required", () => {
    const notice = classifyNoticeText("license acceptance required to use this model")
    expectNotice(notice, "license_required")
  })

  it("does not classify a license rejection as TOS", () => {
    const notice = classifyNoticeText("This model requires a license acceptance to continue.")
    expect(notice.kind).toBe("license_required")
  })

  it("keeps security_warning as non-benching", () => {
    expectNotice(classifyNoticeText("agy.security.warning: token mismatch"), "security_warning")
  })

  it("classifies quota exhausted", () => {
    expectNotice(classifyNoticeText("your quota has been exhausted"), "quota_exhausted")
  })

  it("classifies quota limit reached", () => {
    expectNotice(classifyNoticeText("quota limit reached"), "quota_exhausted")
  })

  it("classifies quota rate limit", () => {
    expectNotice(classifyNoticeText("quota rate limit exceeded"), "quota_exhausted")
  })

  it("classifies 'sign in' as auth_failure", () => {
    expectNotice(classifyNoticeText("please sign in to continue"), "auth_failure")
  })

  it("classifies 'not logged in' as auth_failure", () => {
    expectNotice(classifyNoticeText("you are not logged in"), "auth_failure")
  })

  it("classifies 'unauthenticated' as auth_failure", () => {
    expectNotice(classifyNoticeText("unauthenticated request"), "auth_failure")
  })

  it("classifies 'agy.security.warning' as security_warning", () => {
    expectNotice(classifyNoticeText("agy.security.warning: token mismatch"), "security_warning")
  })

  it("returns none for unrelated text", () => {
    expectNotice(classifyNoticeText("hello world"), "none")
  })

  it("is case-insensitive", () => {
    expectNotice(classifyNoticeText("VIOLATION OF TERMS OF SERVICE"), "tos_disabled")
  })

  it("ignores assistant prose and code that mentions license_required", () => {
    const falsePositives = [
      ' === "license_required") && notice.appealUrl',
      "The bug labeled `license_required` twice in the assistant response.",
      "**saling berkaitan** - bahkan bug `license_required` terjadi dua kali",
    ]
    for (const text of falsePositives) {
      expectNotice(classifyNoticeText(text, "agent_message"), "none")
    }
  })

  it("still classifies canonical notices from agent message text", () => {
    expectNotice(
      classifyNoticeText(
        "This model requires a license acceptance to continue. Please review the license terms.",
        "agent_message",
      ),
      "license_required",
    )
    expectNotice(
      classifyNoticeText("license acceptance required to use this model", "agent_message"),
      "license_required",
    )
    expectNotice(
      classifyNoticeText("Your account requires a license acceptance to continue.", "agent_message"),
      "license_required",
    )
    expectNotice(classifyNoticeText(TOS_TEXT, "agent_message"), "tos_disabled")
    expectNotice(
      classifyNoticeText("Your account has violated terms of service", "agent_message"),
      "tos_disabled",
    )
    expectNotice(
      classifyNoticeText("please verify your account before continuing", "agent_message"),
      "verification_required",
    )
    expectNotice(classifyNoticeText("your quota has been exhausted", "agent_message"), "quota_exhausted")
    expectNotice(
      classifyNoticeText(
        "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
        "agent_message",
      ),
      "quota_exhausted",
    )
    expectNotice(classifyNoticeText("please sign in to continue", "agent_message"), "auth_failure")
    expectNotice(classifyNoticeText("agy.security.warning: token mismatch", "agent_message"), "security_warning")
  })
})

describe("formatToolNarration", () => {
  it("keeps the previous narration in full mode", () => {
    const narration = formatToolNarration({ title: "echo hi", status: "completed" }, "full")
    expect(narration).toBe("[tool] echo hi completed")
  })

  it("returns no narration in off mode", () => {
    expect(formatToolNarration({ title: "echo hi", status: "completed" }, "off")).toBeUndefined()
  })

  it("prefers the agy tool summary for the summary label", () => {
    const narration = formatToolNarration({ title: "echo hi", status: "execute", toolSummary: "Echo test string" }, "summary")
    expect(narration).toBe("[tool] Echo test string")
  })

  it("falls back to the title when no tool summary is present", () => {
    const narration = formatToolNarration({ title: "echo hi", status: "execute" }, "summary")
    expect(narration).toBe("[tool] echo hi")
  })

  it("truncates a long label to 60 characters", () => {
    const title = "a".repeat(80)
    const narration = formatToolNarration({ title }, "summary")
    expect(narration).toBe("[tool] " + title.slice(0, 57) + "...")
    expect(title.slice(0, 57)).toHaveLength(57)
  })
})

describe("toolFailureStatus", () => {
  it("treats failed, error, cancelled and canceled as failure statuses", () => {
    for (const status of ["failed", "error", "cancelled", "canceled"]) {
      expect(toolFailureStatus(status)).toBe(true)
    }
  })

  it("is false for completed, execute, pending and undefined", () => {
    for (const status of ["completed", "execute", "pending", undefined]) {
      expect(toolFailureStatus(status)).toBe(false)
    }
  })
})

describe("formatToolFailure", () => {
  it("renders the failure line with the label and the status", () => {
    expect(formatToolFailure({ title: "echo hi", status: "failed" })).toBe("[tool] echo hi failed")
  })
})

describe("isAccountIdentitySignal", () => {
  it("is true for tos_disabled and auth_failure", () => {
    expect(isAccountIdentitySignal(classifyNoticeText(TOS_TEXT))).toBe(true)
    expect(isAccountIdentitySignal(classifyNoticeText("please sign in"))).toBe(true)
  })

  it("is false for other kinds", () => {
    expect(isAccountIdentitySignal(classifyNoticeText("verify your account"))).toBe(false)
    expect(isAccountIdentitySignal(classifyNoticeText("quota exhausted"))).toBe(false)
    expect(isAccountIdentitySignal(classifyNoticeText("agy.security.warning"))).toBe(false)
    expect(isAccountIdentitySignal(classifyNoticeText("hello"))).toBe(false)
  })
})
