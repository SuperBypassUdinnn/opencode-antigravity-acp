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
