// Purpose: On-demand and passively warmed per-profile ACP model catalog service, CLI output parser, and compatible fallback model selector.
// Data & Logic Flow: parseAgyModelsOutput parses `agy models` stdout; ProfileModelCatalogService serves 5-minute TTL cached catalogs warmed by observe() or fetched via runCommand under buildProfileEnvironment with in-flight deduplication; pickCompatibleFallbackModel validates or selects the nearest supported family and tier.
// Key Components: parseAgyModelsOutput, ProfileModelCatalogService, pickCompatibleFallbackModel, MODEL_CATALOG_TTL_MS, MODEL_CATALOG_TIMEOUT_MS, ProfileModelsResult, CompatibleModelCheck

/**
 * Per-profile ACP model catalog discovery, in-memory caching, and fallback
 * model compatibility checking.
 *
 * Catalogs live strictly in memory (no disk writes, no background polling) and
 * are warmed either passively from `session/new`, `session/load`, and
 * `session/fork` responses or on demand via `agy models` under the profile's
 * isolated environment. Failures return structured `{ ok: false }` results
 * without throwing so callers can fail open.
 */

import { groupAcpModelFamilies, type AcpRegistrationModel } from "../acp/model-families"
import type { AcpModelInfo } from "../acp/types"
import { TIER_ORDER, type CatalogTier } from "../acp/model-tiers"
import { runCommand, type CommandResult } from "./command-runner"
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./dotfiles"
import { isDefaultHomeProfile, type ProfileInfo } from "./service"

export const MODEL_CATALOG_TTL_MS = 5 * 60_000
export const MODEL_CATALOG_TIMEOUT_MS = 30_000

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i
const FALLBACK_FAMILY_PREFERENCE = ["gemini-helium", "gemini-4-hydrogen"] as const
const FALLBACK_DEFAULT_TIERS: readonly CatalogTier[] = ["high", "medium"]


function cloneModels(models: readonly AcpModelInfo[]): AcpModelInfo[] {
  return models.map((model) => ({ modelId: model.modelId, name: model.name }))
}


function cloneResult(result: ProfileModelsResult): ProfileModelsResult {
  if (!result.ok) return { ...result }
  const models = cloneModels(result.models)
  return {
    ok: true,
    profileID: result.profileID,
    models,
    families: groupAcpModelFamilies(models),
    fetchedAt: result.fetchedAt,
  }
}


function isCatalogTier(value: string | undefined): value is CatalogTier {
  return value !== undefined && (TIER_ORDER as readonly string[]).includes(value)
}


function nearestTier(available: readonly CatalogTier[], target: CatalogTier): CatalogTier | undefined {
  if (available.length === 0) return undefined
  if (available.includes(target)) return target
  const targetIndex = TIER_ORDER.indexOf(target)
  let best = available[0]!
  let bestIndex = TIER_ORDER.indexOf(best)
  let bestDistance = Math.abs(bestIndex - targetIndex)
  for (let i = 1; i < available.length; i++) {
    const candidate = available[i]!
    const candidateIndex = TIER_ORDER.indexOf(candidate)
    const candidateDistance = Math.abs(candidateIndex - targetIndex)
    // Break equidistant ties toward the higher tier.
    if (
      candidateDistance < bestDistance ||
      (candidateDistance === bestDistance && candidateIndex > bestIndex)
    ) {
      best = candidate
      bestIndex = candidateIndex
      bestDistance = candidateDistance
    }
  }
  return best
}


/**
 * Parse `agy models` stdout into deduplicated `AcpModelInfo` entries.
 *
 * Accepts tab-separated `<modelId>\t<displayName>` lines where `modelId`
 * matches `/^[a-z0-9][a-z0-9._-]*$/i` and `displayName` is non-empty after
 * trimming. Status/preamble lines, blank lines, and error lines are ignored.
 */
export function parseAgyModelsOutput(stdout: string): AcpModelInfo[] {
  const seen = new Set<string>()
  const models: AcpModelInfo[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const tabIndex = line.indexOf("\t")
    if (tabIndex === -1) continue
    const modelId = line.slice(0, tabIndex).trim()
    const name = line.slice(tabIndex + 1).trim()
    if (!MODEL_ID_RE.test(modelId) || name.length === 0) continue
    if (seen.has(modelId)) continue
    seen.add(modelId)
    models.push({ modelId, name })
  }
  return models
}


export interface ProfileModelCatalogServiceDeps {
  getProfile(profileID: string): Promise<ProfileInfo>
  run?: typeof runCommand
  agyPath: string
  now?: () => number
}

type ProfileModelsOk = {
  readonly ok: true
  readonly profileID: string
  readonly models: AcpModelInfo[]
  readonly families: ReadonlyArray<AcpRegistrationModel>
  readonly fetchedAt: number
}

type ProfileModelsErr = {
  readonly ok: false
  readonly profileID: string
  readonly error: string
  readonly fetchedAt: number
}

export type ProfileModelsResult = ProfileModelsOk | ProfileModelsErr

type CacheEntry = { models: AcpModelInfo[]; fetchedAt: number }


export class ProfileModelCatalogService {
  private readonly caches = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<ProfileModelsResult>>()
  private readonly generations = new Map<string, number>()
  private readonly getProfile: ProfileModelCatalogServiceDeps["getProfile"]
  private readonly run: typeof runCommand
  private readonly agyPath: string
  private readonly now: () => number

  constructor(deps: ProfileModelCatalogServiceDeps) {
    this.getProfile = deps.getProfile
    this.run = deps.run ?? runCommand
    this.agyPath = deps.agyPath
    this.now = deps.now ?? (() => Date.now())
  }

  private currentGeneration(profileID: string): number {
    return this.generations.get(profileID) ?? 0
  }

  private bumpGeneration(profileID: string): number {
    const next = this.currentGeneration(profileID) + 1
    this.generations.set(profileID, next)
    return next
  }

  /** Passively warm the in-memory cache from ACP session responses. */
  observe(profileID: string, models: readonly AcpModelInfo[]): void {
    if (models.length === 0) return
    this.bumpGeneration(profileID)
    this.inFlight.delete(profileID)
    this.caches.set(profileID, {
      models: cloneModels(models),
      fetchedAt: this.now(),
    })
  }

  async get(
    profileID: string,
    options: { force?: boolean } = {},
  ): Promise<ProfileModelsResult> {
    const force = options.force === true
    const now = this.now()
    const entry = this.caches.get(profileID)
    if (entry !== undefined && !force && now - entry.fetchedAt < MODEL_CATALOG_TTL_MS) {
      const models = cloneModels(entry.models)
      return {
        ok: true,
        profileID,
        models,
        families: groupAcpModelFamilies(models),
        fetchedAt: entry.fetchedAt,
      }
    }

    if (!force) {
      const existing = this.inFlight.get(profileID)
      if (existing !== undefined) return existing.then(cloneResult)
    }

    const generation = force ? this.bumpGeneration(profileID) : this.currentGeneration(profileID)
    const probe = this.fetchModels(profileID, now, generation)
    this.inFlight.set(profileID, probe)
    try {
      return cloneResult(await probe)
    } finally {
      if (this.inFlight.get(profileID) === probe) {
        this.inFlight.delete(profileID)
      }
    }
  }

  invalidate(profileID: string): void {
    this.bumpGeneration(profileID)
    this.inFlight.delete(profileID)
    this.caches.delete(profileID)
  }

  private async fetchModels(
    profileID: string,
    requestTime: number,
    generation: number,
  ): Promise<ProfileModelsResult> {
    let profile: ProfileInfo
    try {
      profile = await this.getProfile(profileID)
    } catch (err) {
      return {
        ok: false,
        profileID,
        error: `failed to resolve profile ${profileID}: ${err instanceof Error ? err.message : String(err)}`,
        fetchedAt: requestTime,
      }
    }

    const env = buildProfileEnvironment({
      baseEnv: process.env,
      profileHome: profile.home,
      blockedVariables: S1_BLOCKED_ENV_VARIABLES,
      isDefaultHome: isDefaultHomeProfile(profile),
    })

    let result: CommandResult
    try {
      result = await this.run({
        command: this.agyPath,
        args: ["models"],
        cwd: profile.home,
        env,
        timeoutMs: MODEL_CATALOG_TIMEOUT_MS,
      })
    } catch (err) {
      return {
        ok: false,
        profileID,
        error: `agy models failed: ${err instanceof Error ? err.message : String(err)}`,
        fetchedAt: requestTime,
      }
    }

    if (result.code !== 0) {
      return {
        ok: false,
        profileID,
        error: result.stderr || `agy models exited with code ${result.code}`,
        fetchedAt: requestTime,
      }
    }

    const parsed = parseAgyModelsOutput(result.stdout)
    if (parsed.length === 0) {
      return {
        ok: false,
        profileID,
        error: "unable to parse agy models output",
        fetchedAt: requestTime,
      }
    }

    const fetchedAt = this.now()
    const cached = cloneModels(parsed)
    if (this.currentGeneration(profileID) === generation) {
      this.caches.set(profileID, { models: cached, fetchedAt })
    }
    const returned = cloneModels(cached)
    return {
      ok: true,
      profileID,
      models: returned,
      families: groupAcpModelFamilies(returned),
      fetchedAt,
    }
  }
}


export type CompatibleModelCheck =
  | { readonly compatible: true }
  | {
      readonly compatible: false
      readonly fallback?: { readonly modelID: string; readonly variant?: CatalogTier }
    }


function selectVariantForFamily(
  tiers: readonly CatalogTier[],
  currentVariant: string | undefined,
): CatalogTier | undefined {
  if (isCatalogTier(currentVariant)) return nearestTier(tiers, currentVariant)
  return FALLBACK_DEFAULT_TIERS.find((tier) => tiers.includes(tier)) ?? tiers[0]
}


/**
 * Check whether `currentModelID` (and optional `currentVariant`) is supported
 * by `supportedModels`, and when incompatible pick the closest supported
 * family and reasoning tier.
 */
export function pickCompatibleFallbackModel(input: {
  readonly currentModelID: string
  readonly currentVariant?: string
  readonly supportedModels: readonly AcpModelInfo[]
}): CompatibleModelCheck {
  const families = groupAcpModelFamilies(input.supportedModels)
  const matched = families.find((family) => family.modelId === input.currentModelID)
  if (matched !== undefined) {
    if (
      matched.tiers.length === 0 ||
      input.currentVariant === undefined ||
      (isCatalogTier(input.currentVariant) && matched.tiers.includes(input.currentVariant))
    ) {
      return { compatible: true }
    }
    const variant = selectVariantForFamily(matched.tiers, input.currentVariant)
    return {
      compatible: false,
      fallback: variant !== undefined ? { modelID: matched.modelId, variant } : { modelID: matched.modelId },
    }
  }

  let target: AcpRegistrationModel | undefined
  for (const preferredId of FALLBACK_FAMILY_PREFERENCE) {
    target = families.find((family) => family.modelId === preferredId)
    if (target !== undefined) break
  }
  target ??= families[0]
  if (target === undefined) {
    return { compatible: false, fallback: undefined }
  }

  if (target.tiers.length === 0) {
    return { compatible: false, fallback: { modelID: target.modelId } }
  }

  const variant = selectVariantForFamily(target.tiers, input.currentVariant)

  return {
    compatible: false,
    fallback: variant !== undefined ? { modelID: target.modelId, variant } : { modelID: target.modelId },
  }
}
