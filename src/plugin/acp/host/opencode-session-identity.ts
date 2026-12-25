// Purpose: Maps OpenCode session and header input into namespaced ACP session keys, primary or auxiliary, for session binding.
// Data & Logic Flow: resolve trims the session id, falls back to a synthetic unknown:<timestamp> id when missing, returns primary keys for primary requests and aux keys keyed by requestKind; header parsing accepts title, compaction, generate.
// Key Components: createOpencodeSessionIdentity, requestKindFromHeader, SessionIdentity, AcpSessionKey.

import type { AcpRequestKind, AcpSessionKey, SessionIdentity } from "../ports"

export function createOpencodeSessionIdentity(): SessionIdentity {
  return {
    resolve(input) {
      const sessionID = input.sessionID?.trim()
      const openCodeSessionID = sessionID && sessionID.length > 0 ? sessionID : `unknown:${Date.now()}`
      if (input.requestKind === "primary") {
        return { kind: "primary", openCodeSessionID }
      }
      return { kind: "aux", openCodeSessionID, requestKind: input.requestKind }
    },
  }
}

export function requestKindFromHeader(value: string | undefined): AcpRequestKind {
  if (value === "title" || value === "compaction" || value === "generate") return value
  return "primary"
}
