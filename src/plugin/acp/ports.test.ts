import { describe, expect, it } from "vitest"
import { isPrimaryKey, sessionKeyId } from "./ports"

describe("session keys", () => {
  it("builds a stable id for a primary session", () => {
    expect(sessionKeyId({ kind: "primary", openCodeSessionID: "ses_1" })).toBe("primary:ses_1")
  })

  it("builds an id that separates auxiliary request kinds", () => {
    expect(sessionKeyId({ kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" })).toBe(
      "aux:ses_1:title",
    )
    expect(sessionKeyId({ kind: "aux", openCodeSessionID: "ses_1", requestKind: "compaction" })).toBe(
      "aux:ses_1:compaction",
    )
  })

  it("recognises primary keys", () => {
    expect(isPrimaryKey({ kind: "primary", openCodeSessionID: "ses_1" })).toBe(true)
    expect(isPrimaryKey({ kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" })).toBe(false)
  })
})
