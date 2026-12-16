/**
 * Purpose: Advertise the native Antigravity model limits for ACP catalog
 * models instead of the OpenCode defaults (context 200000, output 32000).
 * Each ACP catalog ID maps to its native definition key (`antigravity-`
 * plus the base ID with the trailing tier dropped) and reuses that
 * definition's limit; IDs without a native definition fall back to the
 * native fallback limit.
 *
 * Data & Logic Flow: acpNativeModelKey strips a trailing tier suffix
 * (low, medium, high, xhigh) from an ACP model ID and prefixes the base
 * with `antigravity-`. acpModelLimits looks the resulting key up in the
 * native definition map (V2ModelDefinitions built by
 * buildAccountModelDefinitions) and returns its limit, or the native
 * fallback `{ context: 200000, output: 64000 }` when the key is absent.
 * src/v2.ts applies the returned limit to every ACP model at registration.
 *
 * Key Components: AcpModelLimits, acpNativeModelKey, acpModelLimits.
 */

import type { V2ModelDefinitions } from "../config/models-v2"

export interface AcpModelLimits {
  context: number
  output: number
}

const NATIVE_FALLBACK_LIMIT: AcpModelLimits = { context: 200000, output: 64000 }

const ACP_TIER_SUFFIX = /-(low|medium|high|xhigh)$/

/** Maps an ACP catalog model ID to its native definition key: the base ID
 * prefixed with `antigravity-` with any trailing tier suffix removed.
 * `gemini-4-hydrogen-high` becomes `antigravity-gemini-4-hydrogen`; IDs
 * without a trailing tier (e.g. `gemini-pro-orchestrator-neon`) keep their
 * full ID under the prefix and resolve to the fallback limit. */
export function acpNativeModelKey(acpModelId: string): string {
  const base = acpModelId.replace(ACP_TIER_SUFFIX, "")
  return `antigravity-${base}`
}

/** Returns the native definition's limit for an ACP model ID, or the
 * native fallback limit when no native definition exists for the mapped
 * key. */
export function acpModelLimits(acpModelId: string, definitions: V2ModelDefinitions): AcpModelLimits {
  const definition = definitions[acpNativeModelKey(acpModelId)]
  return definition ? { ...definition.limit } : { ...NATIVE_FALLBACK_LIMIT }
}
