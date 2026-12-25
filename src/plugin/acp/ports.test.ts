// Purpose: Tests sessionKeyId and isPrimaryKey: namespaced ACP session keys for primary and auxiliary requests.
// Data & Logic Flow: sessionKeyId renders primary:ses_1 or aux:ses_1:<kind>; isPrimaryKey distinguishes primary keys from aux keys.
// Key Components: sessionKeyId, isPrimaryKey, AcpSessionKey, key namespaces.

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
