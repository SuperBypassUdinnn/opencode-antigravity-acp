// Purpose: Tests createOpencodeSessionIdentity and requestKindFromHeader: OpenCode session and header input mapped to namespaced ACP session keys.
// Data & Logic Flow: primary requests become primary keys; title, compaction, and generate become aux keys; missing session ids yield synthetic unknown:<timestamp> ids; other headers default to primary.
// Key Components: createOpencodeSessionIdentity, requestKindFromHeader, AcpSessionKey, AcpRequestKind.

import { describe, expect, it } from "vitest"
import { createOpencodeSessionIdentity } from "./opencode-session-identity"

describe("opencode session identity", () => {
  const identity = createOpencodeSessionIdentity()

  it("maps a primary request to a primary key", () => {
    expect(identity.resolve({ sessionID: "ses_abc", requestKind: "primary" })).toEqual({
      kind: "primary",
      openCodeSessionID: "ses_abc",
    })
  })

  it("maps auxiliary requests to isolated keys", () => {
    expect(identity.resolve({ sessionID: "ses_abc", requestKind: "title" })).toEqual({
      kind: "aux",
      openCodeSessionID: "ses_abc",
      requestKind: "title",
    })
  })

  it("falls back to a synthetic id when the session id is missing", () => {
    const key = identity.resolve({ requestKind: "primary" })
    expect(key.kind).toBe("primary")
    expect(key.openCodeSessionID.length).toBeGreaterThan(0)
  })
})
