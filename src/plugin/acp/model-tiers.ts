// Purpose: Defines the shared ACP thinking-tier grammar, ordering, label matcher, and xhigh budget sentinel.
// Data & Logic Flow: model-families.ts and model-catalog.ts parse and order catalog tiers using TIER_ORDER, CATALOG_TIER_SUFFIX, and TIER_LABEL; transport.ts and model-families.ts round-trip the xhigh tier via XHIGH_TIER_BUDGET.
// Key Components: TIER_ORDER, CatalogTier, CATALOG_TIER_SUFFIX, TIER_LABEL, XHIGH_TIER_BUDGET

export const TIER_ORDER = ["minimal", "low", "medium", "high", "xhigh"] as const
export type CatalogTier = (typeof TIER_ORDER)[number]
export const CATALOG_TIER_SUFFIX = /^(.*)-(minimal|low|medium|high|xhigh)$/
export const TIER_LABEL = /\s*\((?:minimal|low|medium|high|xhigh)\)\s*$/i

/**
 * Thinking budget that stands in for the `xhigh` tier on the providerOptions
 * channel. OpenCode validates providerOptions.google.thinkingConfig.thinkingLevel
 * against @ai-sdk/google's enum, which stops at "high", so a variant cannot name
 * the highest tier there. The plugin emits this budget instead and maps it back
 * to the "xhigh" level for the Antigravity request, where the backend accepts it.
 */
export const XHIGH_TIER_BUDGET = 65536
