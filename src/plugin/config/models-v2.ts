// Purpose: Builds the pre-discovery V2 fallback model catalog from the central registry in models.ts, deriving tier-suffix families, chat-model filters, limits, and modalities.
// Data & Logic Flow: fallbackModels maps V2_FALLBACK_MODEL_IDS to definitions; isChatModel filters retired/image/orchestrator/disabled models; collapsibleFamilies groups per-tier-only IDs; limitsOf and modalitiesOf merge catalog values with registry fallbacks.
// Key Components: TIER_ORDER, CatalogTier, CATALOG_TIER_SUFFIX, TIER_LABEL, fallbackModels, PRE_DISCOVERY_GATED_MODEL_BASES, isChatModel, collapsibleFamilies, limitsOf, modalitiesOf

import {
  OPENCODE_MODEL_DEFINITIONS,
  PRO_TIER_MODEL_BASES,
  RETIRED_MODEL_IDS,
  V2_FALLBACK_MODEL_IDS,
  XHIGH_TIER_BUDGET,
  isProTierModelId,
  isRetiredModelId,
  type ModelModalities,
  type ModelThinkingLevel,
  type OpencodeModelDefinition,
} from "./models"
interface AvailableModel {
  maxTokens?: number
  maxOutputTokens?: number
  disabled?: boolean
  selectable?: boolean
  displayName?: string
  supportsImages?: boolean
  supportsThinking?: boolean
}
import { z } from "zod"



// Used before login or when discovery is unavailable. Once connected, Google's
// catalog replaces this list, including model IDs, names and token limits.
// Derived from the central model registry in models.ts so retiring a model
// there automatically removes it from the V2 fallback catalog.
const fallbackModels: Record<string, OpencodeModelDefinition> = Object.fromEntries(
  V2_FALLBACK_MODEL_IDS
    .flatMap(id => OPENCODE_MODEL_DEFINITIONS[id] ? [[id, OPENCODE_MODEL_DEFINITIONS[id]]] : []),
)

/** Model bases that must wait for the per-account discovery catalog before they
 * can be used. Before discovery the account pool is unknown, so common fallback
 * models may use any account while pro-tier models wait for the catalog, and a
 * free account never receives them. Derived dynamically from models.ts. */
const PRE_DISCOVERY_GATED_MODEL_BASES: ReadonlySet<string> = PRO_TIER_MODEL_BASES



function definition(model: OpencodeModelDefinition) {
  return {
    name: model.name,
    package: "aisdk:@ai-sdk/google",
    limit: { ...model.limit },
    capabilities: { tools: true, ...model.modalities },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    variants: Object.entries(model.variants ?? {}).map(([id, settings]) => ({
      id,
      settings: settings.thinkingLevel === "xhigh"
        // OpenCode validates providerOptions.google.thinkingConfig.thinkingLevel
        // against @ai-sdk/google's enum (minimal|low|medium|high), so the xhigh
        // tier rides the numeric budget channel instead. The request path maps
        // this sentinel back to the xhigh level and the backend accepts it.
        ? { thinkingConfig: { includeThoughts: true, thinkingBudget: XHIGH_TIER_BUDGET } }
        : settings.thinkingLevel
        ? // includeThoughts must ride along with the level: opencode forwards the
          // settings verbatim as providerOptions.google.thinkingConfig, and a
          // thinkingLevel-only config would otherwise suppress thought summaries.
          { thinkingConfig: { includeThoughts: true, thinkingLevel: settings.thinkingLevel } }
        : { ...settings },
    })),
  }
}



export const TIER_ORDER = ["minimal", "low", "medium", "high", "xhigh"] as const
export type CatalogTier = (typeof TIER_ORDER)[number]
export const CATALOG_TIER_SUFFIX = /^(.*)-(minimal|low|medium|high|xhigh)$/
export const TIER_LABEL = /\s*\((?:minimal|low|medium|high|xhigh)\)\s*$/i

/** Excludes completion/internal, image-generation, tier routers (bare "-tiered"
 * and its per-tier "-tiered-<tier>" duplicates), Orchestrator planner/worker
 * models, retired/deprecated models, and disabled entries. */
function isChatModel(id: string, model: AvailableModel, retiredBases: ReadonlySet<string> = RETIRED_MODEL_IDS): boolean {
  return /^(gemini-|claude-|gpt-oss-)/.test(id)
    && !isRetiredModelId(id, retiredBases)
    && !/image|imagen|-(disabled|tiered)(?:-(?:minimal|low|medium|high|xhigh))?$/.test(id)
    && id !== "gemini-3.5-flash-lite"
    && !/orchestrator/i.test(id)
    && !/orchestrator/i.test(model.displayName ?? "")
    && !model.disabled
    && model.selectable !== false
}

function tierOf(id: string): { base: string; tier: CatalogTier } | undefined {
  const match = id.match(CATALOG_TIER_SUFFIX)
  const base = match?.[1]
  const tier = match?.[2] as CatalogTier | undefined
  return base && tier ? { base, tier } : undefined
}

/**
 * Families the catalog advertises only as per-tier IDs (e.g. gemini-3.8-flash-low,
 * -medium, -high) with no bare base ID. Two or more published tiers collapse into
 * one model carrying a variant per tier: the backend rejects the bare base ID, so
 * the request path rewrites it from the selected variant.
 *
 * Gemini 4 Hydrogen adds the xhigh tier, so its family collapses into four
 * variants; the catalog's own "-tiered-<tier>" duplicates are filtered out by
 * `isChatModel` instead of becoming separate models.
 */
function collapsibleFamilies(
  models: Record<string, AvailableModel>,
  retiredBases: ReadonlySet<string> = RETIRED_MODEL_IDS,
): Map<string, CatalogTier[]> {
  const tiers = new Map<string, Set<CatalogTier>>()
  for (const [id, model] of Object.entries(models)) {
    const parsed = tierOf(id)
    // A published base ID means the catalog has a real model by that name.
    if (!parsed || !isChatModel(id, model, retiredBases) || models[parsed.base]) continue
    let found = tiers.get(parsed.base)
    if (!found) {
      found = new Set<CatalogTier>()
      tiers.set(parsed.base, found)
    }
    found.add(parsed.tier)
  }
  return new Map([...tiers]
    .filter(([, found]) => found.size > 1)
    .map(([base, found]) => [base, TIER_ORDER.filter(tier => found.has(tier))]))
}



function limitsOf(model: AvailableModel | undefined, known: OpencodeModelDefinition | undefined) {
  return {
    context: model?.maxTokens ?? known?.limit.context ?? 200000,
    output: model?.maxOutputTokens ?? known?.limit.output ?? 64000,
  }
}

function modalitiesOf(model: AvailableModel | undefined): ModelModalities {
  return { input: model?.supportsImages === false ? ["text"] : ["text", "image", "pdf"], output: ["text"] }
}


