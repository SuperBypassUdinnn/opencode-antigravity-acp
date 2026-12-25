/**
 * Family grouping for the ACP model catalog.
 *
 * Purpose: Collapse tiered agy model ids into one OpenCode model per family with native variants.
 * Data & Logic Flow: groupAcpModelFamilies parses tier grammar; 2+ tier families collapse into one registration; other ids pass through unchanged.
 * Key Components: AcpRegistrationModel, groupAcpModelFamilies, acpVariantSettings, acpRepresentativeWireId.
 *
 * Purpose:
 *     Collapse the tiered model ids agy advertises (`gemini-4-neon-high`,
 *     `gemini-4-neon-low`, ...) into one OpenCode model per family with
 *     native variants, and describe each variant's settings in the shape
 *     OpenCode forwards (`thinkingLevel`, with the `xhigh` tier riding the
 *     `XHIGH_TIER_BUDGET` sentinel the google wire format accepts).
 *
 * Data & Logic Flow:
 *     groupAcpModelFamilies(catalog) -> ids are parsed with the tier
 *     grammar, families with two or more tiers collapse into one
 *     registration (base id, tier list, label-stripped name), and every
 *     other id passes through unchanged with no tiers. The representative
 *     wire id for the family's limits comes from the `high` tier when
 *     published, else the first tier in `TIER_ORDER` order.
 *
 * Key Components:
 *     AcpRegistrationModel (one OpenCode model), groupAcpModelFamilies
 *     (catalog -> registrations), acpVariantSettings (tier -> variant
 *     settings), acpRepresentativeWireId (family -> wire id for limits).
 */
import type { AcpModelInfo } from "./types"
import { CATALOG_TIER_SUFFIX, TIER_ORDER, type CatalogTier, TIER_LABEL } from "../config/models-v2"
import { XHIGH_TIER_BUDGET } from "../config/models"

export interface AcpRegistrationModel {
  modelId: string
  name: string
  tiers: readonly CatalogTier[]
}

/** Picks the representative wire id used for `acpModelLimits`: the
 * `-high` tier's wire id when the family publishes `high`, otherwise the
 * first tier in `TIER_ORDER` order, else the plain model id for
 * non-family (tierless) registrations. Always returns a full wire id
 * (`<base>-<tier>`) for families so `acpNativeModelKey` can strip the tier
 * and resolve the native definition limit instead of the fallback. */
export function acpRepresentativeWireId(registration: AcpRegistrationModel): string {
  const tier = registration.tiers.includes("high")
    ? "high"
    : registration.tiers[0]
  return tier ? `${registration.modelId}-${tier}` : registration.modelId
}

/** Groups ACP catalog models into variant families. A base ID becomes a
 * family only when 2+ of its tiered variants are published (e.g.
 * `gemini-4-hydrogen-low` … `-xhigh` collapse into `gemini-4-hydrogen` with
 * one variant per tier). Models without a tier suffix, or bases with a
 * single tier, pass through unchanged with an empty tier list. Families are
 * emitted in the order their base first appears in the input, followed by
 * the pass-through models in input order. */
export function groupAcpModelFamilies(models: ReadonlyArray<AcpModelInfo>): ReadonlyArray<AcpRegistrationModel> {
  const tiersByBase = new Map<string, Set<CatalogTier>>()
  const firstByBase = new Map<string, AcpModelInfo>()
  const baseOrder: string[] = []
  const singletons: AcpModelInfo[] = []

  for (const model of models) {
    const parsed = model.modelId.match(CATALOG_TIER_SUFFIX)
    if (!parsed) {
      singletons.push(model)
      continue
    }
    const [, base, tier] = parsed
    if (!base || !tier) continue
    if (!tiersByBase.has(base)) {
      tiersByBase.set(base, new Set())
      firstByBase.set(base, model)
      baseOrder.push(base)
    }
    tiersByBase.get(base)!.add(tier as CatalogTier)
  }

  const result: AcpRegistrationModel[] = []
  for (const base of baseOrder) {
    const tiers = TIER_ORDER.filter(tier => tiersByBase.get(base)!.has(tier))
    if (tiers.length < 2) {
      singletons.push(firstByBase.get(base)!)
      continue
    }
    const topTier = tiers[0]
    const representative = models.find(model => model.modelId === `${base}-${topTier}`)
    if (!representative) continue
    result.push({
      modelId: base,
      name: representative.name.replace(TIER_LABEL, ""),
      tiers,
    })
  }

  for (const model of singletons) {
    result.push({ modelId: model.modelId, name: model.name, tiers: [] })
  }
  return result
}

type ThinkingConfig =
  | { includeThoughts: true; thinkingLevel: string }
  | { includeThoughts: true; thinkingBudget: number }

/** Mirrors the native path's `definition()`: `xhigh` rides the
 * `XHIGH_TIER_BUDGET` numeric sentinel, every other tier rides
 * `thinkingLevel`. `includeThoughts` always rides along so thought
 * summaries are not suppressed. */
export function acpVariantSettings(tier: CatalogTier): { thinkingConfig: ThinkingConfig } {
  return tier === "xhigh"
    ? { thinkingConfig: { includeThoughts: true, thinkingBudget: XHIGH_TIER_BUDGET } }
    : { thinkingConfig: { includeThoughts: true, thinkingLevel: tier } }
}
