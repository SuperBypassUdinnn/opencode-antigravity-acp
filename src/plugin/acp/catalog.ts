// Purpose: Hold the static ACP model catalog and merge cached, discovered, and static catalog entries into one list.
// Data & Logic Flow: mergeCatalog returns discovered entries when present, otherwise cached entries, otherwise ACP_STATIC_CATALOG.
// Key Components: ACP_STATIC_CATALOG constant, mergeCatalog function.

import type { AcpModelInfo } from "./types"

export const ACP_STATIC_CATALOG: AcpModelInfo[] = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
  { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
  { modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
]

export function mergeCatalog(
  cached: AcpModelInfo[] | undefined,
  discovered: AcpModelInfo[] | undefined,
): AcpModelInfo[] {
  if (discovered?.length) return discovered
  if (cached?.length) return cached
  return ACP_STATIC_CATALOG
}
