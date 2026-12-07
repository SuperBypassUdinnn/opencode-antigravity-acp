import {
  ANTIGRAVITY_ENDPOINT,
  getAntigravityUserAgent,
  ANTIGRAVITY_PROVIDER_ID,
} from "../constants";
import { accessTokenExpired, formatRefreshParts, parseRefreshParts } from "./auth";
import {
  isProTierModelId,
  resolveQuotaGroupForModel,
  resolveQuotaGroupForSummary,
  type QuotaGroupId,
} from "./config/models";
import { logQuotaFetch, logQuotaStatus, debugLogToFile } from "./debug";
import { activeSweep, freshSweepEntry, joinSharedSweep, startSharedSweep, storeSweepEntry, sweepAccountKey, type SharedSweepEntry } from "./quota-sweep-cache";
import { ensureProjectContext } from "./project";
import { refreshAccessToken } from "./token";

import type { PluginClient, OAuthAuthDetails } from "./types";
import type { AccountMetadataV3 } from "./storage";

const FETCH_TIMEOUT_MS = 10000;

/**
 * Total wall-clock budget for one quota sweep across every account. The TUI
 * aborts and replaces the server whenever its event stream stays idle for 45 s,
 * so a sweep must always finish - or give up on the remaining accounts - well
 * inside that window.
 */
const SWEEP_BUDGET_MS = 20000;

/**
 * Independent backend quota buckets. Claude and the unified "Gemini Models"
 * pool each refill on their own windows (rolling 5-hour + weekly cap on Pro/Ultra,
 * weekly on Free). Every Gemini model — Flash, Hydrogen, Neon, Carbon, Argon,
 * and Orchestrators — draws from the single `"gemini"` bucket.
 */
export type QuotaGroup = QuotaGroupId;

export interface QuotaModelSummary {
  remainingFraction?: number;
  resetTime?: string;
}

export interface QuotaGroupSummary {
  remainingFraction?: number;
  resetTime?: string;
  weeklyRemainingFraction?: number;
  weeklyResetTime?: string;
  modelCount: number;
  /** Remaining quota per model when the backend reports quotaInfo per model.
   * Account selection prefers the requested model's own entry over the group
   * minimum, so one depleted model no longer blocks the whole group. */
  models?: Record<string, QuotaModelSummary>;
}

/**
 * Check if quota groups indicate a Pro-tier account (advertises any Pro-tier
 * model such as Claude 5.5, Gemini 4 Carbon/Neon/Hydrogen/Argon). Note that
 * internal models like `gemini-4-hydrogen-sonar` appear on free accounts and
 * are excluded by `isProTierModelId`.
 */
export function isProQuotaGroup(groups?: Partial<Record<QuotaGroup, QuotaGroupSummary>> | null): boolean {
  if (!groups) return false;
  return Object.values(groups).some(g =>
    Object.keys(g?.models ?? {}).some(m => isProTierModelId(m) || m.toLowerCase().includes("5-5")),
  );
}

export interface QuotaSummary {
  groups: Partial<Record<QuotaGroup, QuotaGroupSummary>>;
  modelCount: number;
  models?: Record<string, AvailableModel>;
  error?: string;
}

export type AccountQuotaStatus = "ok" | "disabled" | "error";

export interface AccountQuotaResult {
  index: number;
  email?: string;
  status: AccountQuotaStatus;
  error?: string;
  disabled?: boolean;
  quota?: QuotaSummary;
  updatedAccount?: AccountMetadataV3;
}

export interface FetchAvailableModelsResponse {
  models?: Record<string, FetchAvailableModelEntry>;
  agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }>;
  tieredModelIds?: Record<string, string[]>;
}

export interface AvailableModel {
  displayName?: string;
  maxTokens?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  supportsThinking?: boolean;
  disabled?: boolean;
  selectable?: boolean;
}

interface FetchAvailableModelEntry extends AvailableModel {
  quotaInfo?: {
    remainingFraction?: number;
    resetTime?: string;
  };
  displayName?: string;
  modelName?: string;
}

function buildAuthFromAccount(account: AccountMetadataV3): OAuthAuthDetails {
  return {
    type: "oauth",
    refresh: formatRefreshParts({
      refreshToken: account.refreshToken,
      projectId: account.projectId,
      managedProjectId: account.managedProjectId,
    }),
    access: undefined,
    expires: undefined,
  };
}

function normalizeRemainingFraction(value: unknown): number {
  // If value is missing or invalid, treat as exhausted (0%)
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function parseResetTime(resetTime?: string): number | null {
  if (!resetTime) return null;
  const timestamp = Date.parse(resetTime);
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  return timestamp;
}

function classifyQuotaGroup(modelName: string, displayName?: string): QuotaGroup | null {
  return resolveQuotaGroupForModel(modelName, displayName);
}

export function aggregateQuota(models?: Record<string, FetchAvailableModelEntry>, selectable?: Set<string>): QuotaSummary {
  const groups: Partial<Record<QuotaGroup, QuotaGroupSummary>> = {};
  const perModel: Partial<Record<QuotaGroup, Record<string, QuotaModelSummary>>> = {};
  const catalog: Record<string, AvailableModel> = {};
  if (!models) {
    return { groups, modelCount: 0 };
  }

  let totalCount = 0;
  for (const [modelName, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    // Keep only catalog metadata. API experiments can contain unrelated prompts.
    catalog[modelName] = {
      displayName: entry.displayName,
      maxTokens: entry.maxTokens,
      maxOutputTokens: entry.maxOutputTokens,
      supportsImages: entry.supportsImages,
      supportsThinking: entry.supportsThinking,
      disabled: entry.disabled,
      selectable: selectable ? selectable.has(modelName) : undefined,
    };
    if (entry.disabled) continue;
    const group = classifyQuotaGroup(modelName, entry.displayName ?? entry.modelName);
    if (!group) {
      continue;
    }
    const quotaInfo = entry.quotaInfo;
    const remainingFraction = quotaInfo
      ? normalizeRemainingFraction(quotaInfo.remainingFraction)
      : undefined;
    const resetTime = quotaInfo?.resetTime;
    const resetTimestamp = parseResetTime(resetTime);

    totalCount += 1;

    const existing = groups[group];
    const nextCount = (existing?.modelCount ?? 0) + 1;
    const nextRemaining =
      remainingFraction === undefined
        ? existing?.remainingFraction
        : existing?.remainingFraction === undefined
          ? remainingFraction
          : Math.min(existing.remainingFraction, remainingFraction);

    let nextResetTime = existing?.resetTime;
    if (resetTimestamp !== null) {
      if (!existing?.resetTime) {
        nextResetTime = resetTime;
      } else {
        const existingTimestamp = parseResetTime(existing.resetTime);
        if (existingTimestamp === null || resetTimestamp < existingTimestamp) {
          nextResetTime = resetTime;
        }
      }
    }

    const modelSummaries = (perModel[group] ??= {});
    const modelSummary: QuotaModelSummary = {};
    if (remainingFraction !== undefined) modelSummary.remainingFraction = remainingFraction;
    if (resetTime) modelSummary.resetTime = resetTime;
    modelSummaries[modelName] = modelSummary;

    groups[group] = {
      remainingFraction: nextRemaining,
      resetTime: nextResetTime,
      modelCount: nextCount,
      models: modelSummaries,
    };
  }

  return { groups, modelCount: totalCount, models: catalog };
}

async function fetchWithTimeout(url: string, options: RequestInit, timeoutMs = FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchAvailableModels(
  accessToken: string,
  projectId: string,
): Promise<FetchAvailableModelsResponse> {
  // Antigravity quota comes from the same host and Hub User-Agent as content requests.
  const endpoint = ANTIGRAVITY_ENDPOINT;
  const quotaUserAgent = getAntigravityUserAgent();
  const errors: string[] = [];

  const body = projectId ? { project: projectId } : {};
  const response = await fetchWithTimeout(`${endpoint}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": quotaUserAgent,
    },
    body: JSON.stringify(body),
  });

  if (response.ok) {
    return (await response.json()) as FetchAvailableModelsResponse;
  }

  const message = await response.text().catch(() => "");
  const snippet = message.trim().slice(0, 200);
  errors.push(
    `fetchAvailableModels ${response.status} at ${endpoint}${snippet ? `: ${snippet}` : ""}`,
  );

  throw new Error(errors.join("; ") || "fetchAvailableModels failed");
}

interface RetrieveUserQuotaSummaryResponse {
  groups?: {
    displayName?: string;
    description?: string;
    buckets?: {
      bucketId?: string;
      displayName?: string;
      window?: string;
      resetTime?: string;
      description?: string;
      remainingFraction?: number;
    }[];
  }[];
}

async function fetchUserQuotaSummary(
  accessToken: string,
  projectId: string,
): Promise<RetrieveUserQuotaSummaryResponse | undefined> {
  const endpoint = ANTIGRAVITY_ENDPOINT;
  const quotaUserAgent = getAntigravityUserAgent();
  const body = projectId ? { project: projectId } : {};

  try {
    const response = await fetchWithTimeout(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": quotaUserAgent,
      },
      body: JSON.stringify(body),
    });

    if (response.ok) {
      return (await response.json()) as RetrieveUserQuotaSummaryResponse;
    }
    return undefined;
  } catch (error: unknown) {
    debugLogToFile(`[Quota] fetchUserQuotaSummary failed: ${String(error)}`);
    return undefined;
  }
}

function applyAccountUpdates(account: AccountMetadataV3, auth: OAuthAuthDetails): AccountMetadataV3 | undefined {
  const parts = parseRefreshParts(auth.refresh);
  if (!parts.refreshToken) {
    return undefined;
  }

  const updated: AccountMetadataV3 = {
    ...account,
    refreshToken: parts.refreshToken,
    projectId: parts.projectId ?? account.projectId,
    managedProjectId: parts.managedProjectId ?? account.managedProjectId,
  };

  const changed =
    updated.refreshToken !== account.refreshToken ||
    updated.projectId !== account.projectId ||
    updated.managedProjectId !== account.managedProjectId;

  return changed ? updated : undefined;
}

export async function checkAccountsQuota(
  accounts: AccountMetadataV3[],
  client: PluginClient,
  providerId = ANTIGRAVITY_PROVIDER_ID,
  options: {
    includeDisabled?: boolean;
    onAccountUpdated?: (original: AccountMetadataV3, updated: AccountMetadataV3) => Promise<unknown>;
    signal?: AbortSignal;
    concurrency?: number;
    /** Bypass the shared sweep cache and refetch every account (manual RPC). */
    force?: boolean;
    /** Serve accounts with a shared-cache entry younger than this without network calls. */
    maxAgeMs?: number;
    /** Pause between account fetches to de-correlate the sweep burst. */
    jitterMs?: number;
  } = {},
): Promise<AccountQuotaResult[]> {
  logQuotaFetch("start", accounts.length);

  const force = options.force === true;
  const share = !force && typeof options.maxAgeMs === "number" && options.maxAgeMs > 0;
  const results: AccountQuotaResult[] = new Array(accounts.length);
  const cachedByPosition = new Map<number, AccountQuotaResult>();
  const collect = new Map<string, SharedSweepEntry>();

  const applyCachePass = (entries: Map<string, SharedSweepEntry> | undefined): void => {
    for (const [position, account] of accounts.entries()) {
      if (account.enabled === false && options.includeDisabled !== true) continue;
      if (cachedByPosition.has(position)) continue;
      const key = sweepAccountKey(account);
      const cached = entries?.get(key)
        ?? (share && options.maxAgeMs !== undefined
          ? freshSweepEntry(key, options.maxAgeMs, Date.now())
          : undefined);
      if (!cached) continue;
      cachedByPosition.set(position, {
        index: position,
        email: account.email,
        status: "ok",
        disabled: account.enabled === false,
        // Cross-location view: clone the winner's quota, never carry the
        // winner's mutated account object or credentials.
        quota: structuredClone(cached.quota),
      });
    }
  };

  if (share) {
    // Join a sweep another location started seconds ago instead of doubling
    // the network pass; the joined map carries full-fidelity quota results.
    // With no in-flight sweep the pass falls back to the persistent store.
    applyCachePass(await joinSharedSweep());
  }

  // Rebased after the join: a caller that waited for the winner gets a full
  // budget for whatever its cache pass still left stale.
  const sweepDeadline = Date.now() + SWEEP_BUDGET_MS;
  // Two workers pace the pool gently; the shared cache plus the inter-account
  // jitter de-correlate the burst that used to be N locations x pool-size
  // calls seconds apart.
  const CONCURRENCY = Math.max(1, Math.min(options.concurrency ?? 2, accounts.length));
  const jitterMs = Math.max(0, options.jitterMs ?? 0);
  let nextAccountIndex = 0;

  async function worker() {
    while (true) {
      if (options.signal?.aborted) break;
      const currentIndex = nextAccountIndex++;
      if (currentIndex >= accounts.length) break;

      const account = accounts[currentIndex]!;
      const disabled = account.enabled === false;
      if (disabled && options.includeDisabled !== true) {
        results[currentIndex] = { index: currentIndex, email: account.email, status: "disabled", disabled: true };
        continue;
      }

      const precomputed = cachedByPosition.get(currentIndex);
      if (precomputed) {
        results[currentIndex] = precomputed;
        continue;
      }

      if (Date.now() > sweepDeadline) {
        results[currentIndex] = {
          index: currentIndex,
          email: account.email,
          status: "error",
          disabled,
          error: `Quota sweep budget of ${SWEEP_BUDGET_MS} ms exceeded; account not checked`,
        };
        continue;
      }

      let auth = buildAuthFromAccount(account);
      let updatedAccount: AccountMetadataV3 | undefined;

      try {
        if (options.signal?.aborted) throw options.signal.reason;
        if (accessTokenExpired(auth)) {
          const refreshed = await refreshAccessToken(auth, client, providerId);
          if (!refreshed) {
            throw new Error("Token refresh failed");
          }
          auth = refreshed;
        }

        updatedAccount = applyAccountUpdates(account, auth);
        if (updatedAccount) await options.onAccountUpdated?.(account, updatedAccount);
        if (options.signal?.aborted) throw options.signal.reason;
        const beforeProject = updatedAccount ?? account;
        const projectContext = await ensureProjectContext(auth);
        auth = projectContext.auth;
        updatedAccount = applyAccountUpdates(account, auth);
        const projectUpdates = applyAccountUpdates(beforeProject, auth);
        if (projectUpdates) await options.onAccountUpdated?.(beforeProject, projectUpdates);
        if (options.signal?.aborted) throw options.signal.reason;

        let quotaResult: QuotaSummary;

        // Fetch Antigravity models and the multi-tier user quota summary in parallel
        const [antigravityResponse, userQuotaSummary] = await Promise.all([
          fetchAvailableModels(auth.access ?? "", projectContext.effectiveProjectId)
            .catch((error): FetchAvailableModelsResponse => ({ models: undefined })),
          fetchUserQuotaSummary(auth.access ?? "", projectContext.effectiveProjectId),
        ]);

        // Process Antigravity quota
        if (antigravityResponse.models === undefined) {
          quotaResult = {
            groups: {},
            modelCount: 0,
            error: "Failed to fetch Antigravity quota",
          };
        } else {
          const visible = (antigravityResponse.agentModelSorts ?? []).flatMap(sort => (sort.groups ?? []).flatMap(group => group.modelIds ?? []));
          // The backend also exposes obsolete aliases, completion models, and
          // routing IDs. Prefer the same selectable inventory as Antigravity.
          const selectable = visible.length ? new Set([...visible, ...Object.values(antigravityResponse.tieredModelIds ?? {}).flat()]) : undefined;
          quotaResult = aggregateQuota(antigravityResponse.models, selectable);

          // Merge accurate multi-tier (5h vs weekly) windows from retrieveUserQuotaSummary
          if (userQuotaSummary?.groups) {
            for (const group of userQuotaSummary.groups) {
              const targetKey = resolveQuotaGroupForSummary(group.displayName ?? "");

              if (targetKey && quotaResult.groups[targetKey]) {
                const targetGroup = quotaResult.groups[targetKey]!;
                for (const bucket of group.buckets ?? []) {
                  if (bucket.window === "5h" || (bucket.displayName ?? "").toLowerCase().includes("five hour")) {
                    if (bucket.remainingFraction !== undefined) {
                      targetGroup.remainingFraction = normalizeRemainingFraction(bucket.remainingFraction);
                    }
                    if (bucket.resetTime) {
                      targetGroup.resetTime = bucket.resetTime;
                    }
                  } else if (bucket.window === "weekly" || (bucket.displayName ?? "").toLowerCase().includes("weekly")) {
                    if (bucket.remainingFraction !== undefined) {
                      targetGroup.weeklyRemainingFraction = normalizeRemainingFraction(bucket.remainingFraction);
                    }
                    if (bucket.resetTime) {
                      targetGroup.weeklyResetTime = bucket.resetTime;
                    }
                  }
                }
              }
            }
          }
        }

        results[currentIndex] = {
          index: currentIndex,
          email: account.email,
          status: "ok",
          disabled,
          quota: quotaResult,
          updatedAccount,
        };
        if (share) {
          const key = sweepAccountKey(account);
          storeSweepEntry(key, { email: account.email, quota: quotaResult }, Date.now());
          collect.set(key, { email: account.email, quota: quotaResult, fetchedAt: Date.now() });
        }

        // Log quota status for each family
        for (const [family, groupQuota] of Object.entries(quotaResult.groups)) {
          const remainingPercent = (groupQuota.remainingFraction ?? 0) * 100;
          logQuotaStatus(account.email, currentIndex, remainingPercent, family);
        }
      } catch (error) {
        results[currentIndex] = {
          index: currentIndex,
          email: account.email,
          status: "error",
          updatedAccount,
          disabled,
          error: error instanceof Error ? error.message : String(error),
        };
        logQuotaFetch("error", undefined, `account=${account.email ?? currentIndex} error=${error instanceof Error ? error.message : String(error)}`);
      }
      if (jitterMs > 0 && nextAccountIndex < accounts.length) {
        // Pace between accounts, not after the last one: the tail sleep is
        // pure sweep-latency waste.
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
      }
    }
  }

  const runWorkers = async (): Promise<void> => {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  };

  if (share) {
    if (activeSweep()) {
      // A winner started between our join and now: join it, re-apply its
      // cache, then fetch whatever is still stale for this caller unjoined.
      applyCachePass(await joinSharedSweep());
      await runWorkers();
    } else {
      await startSharedSweep(async () => {
        await runWorkers();
        return collect;
      });
    }
  } else {
    await runWorkers();
  }

  logQuotaFetch("complete", accounts.length, `ok=${results.filter(r => r.status === "ok").length} errors=${results.filter(r => r.status === "error").length} cached=${cachedByPosition.size}`);
  return results;
}
