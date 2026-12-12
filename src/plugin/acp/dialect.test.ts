import { describe, expect, it } from "vitest"
import {
  classifyNoticeText,
  formatToolNarration,
  isAccountIdentitySignal,
  mapPermissionOptions,
} from "./dialect"
import type { AcpNotice, AcpNoticeKind } from "./dialect"
import type { AcpPermissionOption } from "./types"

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
})

describe("mapPermissionOptions", () => {
  const probeOptions: AcpPermissionOption[] = [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "deny", kind: "reject_once" },
  ]

  it("maps the probe allow/deny pair", () => {
    const result = mapPermissionOptions(probeOptions)
    expect(result.allow?.optionId).toBe("allow")
    expect(result.allow?.kind).toBe("allow_once")
    expect(result.deny?.optionId).toBe("deny")
    expect(result.deny?.kind).toBe("reject_once")
  })

  it("picks the first matching option of each kind", () => {
    const options: AcpPermissionOption[] = [
      { optionId: "deny-a", kind: "reject_once" },
      { optionId: "allow-a", kind: "allow_once" },
      { optionId: "allow-b", kind: "allow_once" },
    ]
    const result = mapPermissionOptions(options)
    expect(result.allow?.optionId).toBe("allow-a")
    expect(result.deny?.optionId).toBe("deny-a")
  })

  it("falls back to names 'Allow' and 'Deny' when names are missing", () => {
    const options: AcpPermissionOption[] = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ]
    const result = mapPermissionOptions(options)
    expect(result.allow?.name).toBe("Allow")
    expect(result.deny?.name).toBe("Deny")
  })

  it("returns empty result for no matching options", () => {
    const result = mapPermissionOptions([{ optionId: "other", kind: "other" }])
    expect(result).toEqual({})
  })
})

describe("formatToolNarration", () => {
  it("formats a title with a done suffix on a single line", () => {
    const narration = formatToolNarration({ title: "listFiles", status: "done" })
    expect(narration).toBe("[tool] listFiles done")
    expect(narration.split("\n")).toHaveLength(1)
  })

  it("formats a failed status on a single line", () => {
    const narration = formatToolNarration({ title: "writeFile", status: "failed" })
    expect(narration).toBe("[tool] writeFile failed")
    expect(narration.split("\n")).toHaveLength(1)
  })

  it("omits the suffix when status is missing", () => {
    expect(formatToolNarration({ title: "listFiles" })).toBe("[tool] listFiles")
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
