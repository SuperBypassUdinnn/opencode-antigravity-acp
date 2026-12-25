// Purpose: PermissionGateway for OpenCode: agy permission requests evaluated via ctx.permission.assert, outcomes translated to the ACP decision schema.
// Data & Logic Flow: no options yields cancel; mapped targets resolve allow; denial-marker errors yield deny; other failures apply acp_permission_fallback with a diagnostic, never logging secrets or prompt bodies.
// Key Components: createOpencodePermissionGateway, DENIAL_MARKERS, mapPermissionRequest, AcpPermissionDecision.

import type { AcpPermissionDecision, AcpPermissionRequest, PermissionGateway } from "../ports"
import { mapPermissionRequest } from "../permission-map"

/**
 * OpenCode adapter of the `PermissionGateway` port. It evaluates an agy
 * permission request against OpenCode's own permission rules via
 * `ctx.permission.assert` and translates the outcome back to the ACP schema
 * shape expected by agy.
 *
 * - A resolved assertion is `allow`.
 * * A rejection whose message signals a user denial is `deny`.
 * - Any other rejection applies the configured `acp_permission_fallback`
 *   (default `deny`) and logs a diagnostic. There is no implicit allow.
 * - A request with no usable options is `cancel`.
 */
export function createOpencodePermissionGateway(options: {
  assert: (input: {
    sessionID: string
    action: string
    resources: string[]
    metadata?: Record<string, unknown>
  }) => Promise<void>
  fallback: "allow" | "deny"
  onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): PermissionGateway {
  const { assert, fallback = "deny", onDiagnostic } = options

  return {
    async request(request: AcpPermissionRequest): Promise<AcpPermissionDecision> {
      // A request without usable options cannot be granted or denied: cancel.
      if (!request.options || request.options.length === 0) {
        return "cancel"
      }

      const target = mapPermissionRequest(request)
      try {
        await assert({
          sessionID: request.openCodeSessionID,
          action: target.action,
          resources: [target.resource],
          metadata: target.metadata ?? {},
        })
        return "allow"
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // A user rejection is signalled by a denial marker in the error
        // message, case-insensitively. Every other rejection keeps the
        // configured fallback: there is no implicit allow.
        const lowered = message.toLowerCase()
        const isDenial = DENIAL_MARKERS.some((marker) => lowered.includes(marker))
        if (isDenial) {
          return "deny"
        }
        // Any other assertion failure applies the fallback and is logged.
        // Credentials, tokens, and prompt bodies are never logged.
        onDiagnostic("warn", "ACP: permission assertion failed; applying acp_permission_fallback", {
          agySessionID: request.agySessionID,
          action: target.action,
          error: message,
        })
        return fallback
      }
    },
  }
}

/** Messages that signal a user denial of the permission request. */
const DENIAL_MARKERS = ["denied", "deny", "rejected", "declined"]
