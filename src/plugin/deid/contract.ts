// Purpose: Neutral deid capability and decision types; host-free, imported by the ACP middleware and agy shim in later phases.
// Data & Logic Flow: declares DeidCapabilities only; phase 2 adds the neutral call/result types. No runtime logic, no imports.
// Key Components: DeidCapabilities

export interface DeidCapabilities {
  outboundMask: boolean
  inboundDisplay: boolean
  toolArgRestore: boolean
  toolResultMask?: boolean
  mode?: "partial" | "strict"
  denyRulesArmed?: boolean
  inboundScanActive?: boolean
}
