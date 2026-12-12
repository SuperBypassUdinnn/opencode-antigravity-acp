import { createHash } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { AntigravityAccountsRpc, type AccountSummary } from "./account-rpc.ts"
import { parseRefreshParts } from "./auth.ts"
import { QUOTA_BUCKET_BY_ID, QUOTA_BUCKET_ORDER } from "./config/models.ts"
import { checkAccountsQuota, isProQuotaGroup, type QuotaGroup } from "./quota.ts"
import { accountTokenHash, loadAccounts, matchesAccountToken, saveAccountCredentials, updateAccountCredentials, updateAccounts, type AccountMetadataV3 } from "./storage.ts"
import { verifyAccountAccess } from "../plugin.ts"
import { formatResetStamp, formatTwoTierQuotaReport } from "./reset-time.ts"
import { getHealthTracker } from "./rotation.ts"
import { logPluginIncident } from "./incident-log.ts"
import type { PluginClient } from "./types.ts"

/**
 * Derives a park reason from the account's current state when the caller
 * does not supply one, so the parked entry in the list is self-explaining.
 */
function defaultParkReason(account: AccountMetadataV3): string {
  if (account.tosBlockedAt !== undefined) return "tos-appeal-pending"
  if (account.verificationRequired === true) return "verification-pending"
  if (account.enabled === false) return "disabled"
  return "manual"
}

export const accountID = (account: Pick<AccountMetadataV3, "id" | "refreshToken">) => account.id ?? accountTokenHash(account.refreshToken)
export const accountPoolIdentity = (accounts: AccountMetadataV3[]) => createHash("sha256")
  .update(accounts.filter(account => account.enabled !== false).map(accountID).sort().join(":")).digest("hex")
export const accountCredentialsIdentity = (accounts: AccountMetadataV3[]) => createHash("sha256")
  .update(accounts.filter(account => account.enabled !== false).map(account => account.refreshToken).sort().join("\0")).digest("hex")

export async function loadManagedAccounts() {
  const storage = await loadAccounts()
  if (storage?.accounts.some(account => !account.id)) {
    return updateAccounts(latest => {
      for (const account of latest.accounts) account.id ??= accountID(account)
    })
  }
  return storage
}

export async function registerAccountManagement(
  ctx: Plugin.Context,
  client: PluginClient,
  beforeWrite: () => Promise<void>,
  refreshModels: () => Promise<number>,
  afterWrite: () => Promise<void> = async () => undefined,
  runCredentialOperation: <T>(operation: () => Promise<T>) => Promise<T> = operation => operation(),
) {
  const readAccounts = loadManagedAccounts

  async function list(): Promise<AccountSummary[]> {
    const storage = await readAccounts()
    if (!storage) return []
    return storage.accounts.map((account, index) => ({
      id: accountID(account), email: account.email ?? `Account ${index + 1}`,
      enabled: account.enabled !== false, current: index === storage.activeIndex,
      verificationRequired: account.verificationRequired === true, lastUsed: account.lastUsed ?? 0,
      parked: account.parkedAt !== undefined,
      // The RPC encoder rejects undefined values ("Expected JSON value"), so
      // the key is omitted entirely when unset rather than passed as undefined.
      ...(account.parkedReason !== undefined ? { parkedReason: account.parkedReason } : {}),
    }))
  }

  // Resolving a native connection may refresh OAuth. Do this only for explicit
  // selection or deletion, never merely to display the saved-account menu.
  async function connections(id: string): Promise<string[]> {
    const storage = await readAccounts()
    const account = storage?.accounts.find(item => accountID(item) === id)
    if (!account) return []
    const integration = await ctx.integration.get({ integrationID: "google" })
    const ids: string[] = []
    for (const connection of integration.data.connections) {
      if (connection.type !== "credential" || connection.method !== "oauth") continue
      const value = await ctx.integration.connection.resolve(connection)
      // Resolution can refresh and rotate the token. Compare the newly saved
      // account, using the persistent ID captured before resolution.
      const current = (await readAccounts())?.accounts.find(item => accountID(item) === id)
      const boundID = await ctx.storage.get(`connection-account:${connection.id}`)
      if (value?.type === "oauth" && current && (boundID === id || value.metadata?.antigravityAccountId === id || matchesAccountToken(current, parseRefreshParts(value.refresh).refreshToken))) {
        await ctx.storage.set(`connection-account:${connection.id}`, id)
        ids.push(connection.id)
      }
    }
    return ids
  }

  return ctx.rpc.register(AntigravityAccountsRpc, {
    list,
    async connections({ id }) { await beforeWrite(); return { ids: await connections(id) } },
    async quotas({ id }) {
      return runCredentialOperation(async () => {
        const storage = await readAccounts()
        const accounts = (storage?.accounts ?? []).filter(account => !id || accountID(account) === id)
        if (!accounts.length) return { report: "No saved accounts. Add a Google account first.", accounts: [] }
        const results = await checkAccountsQuota(accounts, client, "google", { includeDisabled: !!id, onAccountUpdated: saveAccountCredentials, force: true })
        const lines: string[] = []
        const reports: Array<{ id: string; email: string; disabled: boolean; report: string }> = []
        for (const result of results) {
          const original = accounts[result.index]
          if (!original) continue
          const firstLine = lines.length
          const finish = () => reports.push({ id: accountID(original), email: original.email ?? `Account ${result.index + 1}`, disabled: result.disabled === true, report: lines.slice(firstLine).join("\n").trim() })
          lines.push(`${original.email ?? `Account ${result.index + 1}`}${result.disabled ? " [disabled]" : ""}`)
          if (result.status === "disabled") { lines.push("  Skipped (disabled)", ""); finish(); continue }
          if (result.error) { lines.push(`  ${result.error}`, ""); finish(); continue }
          const groups = result.quota?.groups ?? {}
          const isProAccount = isProQuotaGroup(groups)

          // Stable order for bucket groups driven by QUOTA_BUCKET_REGISTRY
          const groupOrder: readonly QuotaGroup[] = QUOTA_BUCKET_ORDER
          const orderedGroups = groupOrder
            .filter(g => groups[g] !== undefined)
            .map(g => [g, groups[g]!] as const)
          for (const extraKey of Object.keys(groups)) {
            if (!groupOrder.includes(extraKey as QuotaGroup)) {
              orderedGroups.push([extraKey as QuotaGroup, groups[extraKey as QuotaGroup]!])
            }
          }

          for (const [group, quota] of orderedGroups) {
            if (isProAccount && QUOTA_BUCKET_BY_ID.get(group)?.twoTierOnPro) {
              const weeklyData = quota.weeklyRemainingFraction !== undefined || quota.weeklyResetTime
                ? { remainingFraction: quota.weeklyRemainingFraction, resetTime: quota.weeklyResetTime }
                : undefined
              const report = formatTwoTierQuotaReport(quota, weeklyData)
              lines.push(`  Antigravity ${group}: ${report}`)
            } else {
              const fraction = quota.remainingFraction ?? quota.weeklyRemainingFraction
              const resetAt = quota.resetTime ?? quota.weeklyResetTime
              const percent = fraction === undefined ? "unknown" : `${Math.round(fraction * 100)}% remaining`
              const resetPart = resetAt ? `; resets ${formatResetStamp(resetAt)}` : ""
              lines.push(`  Antigravity ${group}: ${percent}${resetPart}`)
            }
          }
          if (result.quota?.error) lines.push(`  Antigravity: ${result.quota.error}`)
          lines.push("")
          finish()
        }
        await updateAccounts(latest => {
          for (const result of results) {
            const original = accounts[result.index]
            if (!original) continue
            const account = latest.accounts.find(item => accountID(item) === accountID(original))
            if (account) {
              if (result.updatedAccount && account.refreshToken === original.refreshToken) {
                updateAccountCredentials(account, result.updatedAccount)
              }
              if (result.quota && !result.quota.error) {
                account.cachedQuota = result.quota.groups
                account.cachedQuotaUpdatedAt = Date.now()
              }
            }
          }
      })
      return { report: lines.join("\n").trim(), accounts: reports }
      })
    },
    async update({ id, action, reason }) {
      await beforeWrite()
      const credentialID = action === "select" ? (await connections(id))[0] : undefined
      const storage = await readAccounts()
      const index = storage?.accounts.findIndex(account => accountID(account) === id) ?? -1
      const account = storage?.accounts[index]
      if (!storage || !account) throw new Error("Account no longer exists; reopen the menu.")
      if (action === "select" && account.enabled === false) throw new Error("Enable this account before selecting it.")
      if (action === "select" && credentialID) await ctx.credential.activate({ credentialID })
      // Keep a pool selection until the user switches the native connection.
      if (action === "select") {
        const active = await ctx.integration.connection.active("google")
        await ctx.storage.set("pool-selection", active?.type === "credential" ? active.id : "pool")
      }
      const parkReason = action === "park" ? (reason?.trim() || defaultParkReason(account)) : undefined
      // Captured pre-write: updateAccounts reloads from disk instead of
      // mutating this object, so this is the only reliable view of whether
      // the account is currently parked.
      const wasParked = account.parkedAt !== undefined
      await updateAccounts(storage => {
        const index = storage.accounts.findIndex(account => accountID(account) === id)
        const account = storage.accounts[index]
        if (!account) throw new Error("Account no longer exists; reopen the menu.")
        if (action === "select" && account.enabled === false) throw new Error("Enable this account before selecting it.")
        if (action === "enable" || action === "disable") account.enabled = action === "enable"
        if (action === "park") {
          // Keep the original park timestamp on a re-park; only the reason updates.
          account.parkedAt ??= Date.now()
          account.parkedReason = parkReason
        }
        if (action === "unpark") {
          delete account.parkedAt
          delete account.parkedReason
        }
        if (action === "select") {
          storage.activeIndex = index
          storage.activeIndexByFamily = { claude: index, gemini: index }
        }
        if (action === "delete") {
          const cursors = { active: storage.accounts[storage.activeIndex], claude: storage.accounts[storage.activeIndexByFamily?.claude ?? storage.activeIndex], gemini: storage.accounts[storage.activeIndexByFamily?.gemini ?? storage.activeIndex] }
          storage.accounts.splice(index, 1)
          const cursor = (selected?: AccountMetadataV3) => {
            const found = storage.accounts.findIndex(item => item === selected && item.enabled !== false)
            return found >= 0 ? found : Math.max(0, storage.accounts.findIndex(item => item.enabled !== false))
          }
          storage.activeIndex = cursor(cursors.active)
          storage.activeIndexByFamily = { claude: cursor(cursors.claude), gemini: cursor(cursors.gemini) }
        } else {
          if (storage.accounts[storage.activeIndex]?.enabled === false) {
            storage.activeIndex = Math.max(0, storage.accounts.findIndex(item => item.enabled !== false))
            storage.activeIndexByFamily = { claude: storage.activeIndex, gemini: storage.activeIndex }
          }
        }
      })
      await ctx.storage.remove("model-catalog")
      await afterWrite()
      if (action === "park") return { message: `Account parked: ${parkReason}. Unpark to return it to rotation.` }
      if (action === "unpark") return { message: wasParked ? "Account unparked; it returns to rotation." : "Account was not parked." }
      return { message: action === "select" ? "Account selected" : action === "delete" ? "Account deleted" : action === "enable" ? "Account enabled" : "Account disabled" }
    },
    async verify({ id, confirm }) {
      await beforeWrite()
      const storage = await readAccounts()
      const targets = (storage?.accounts ?? []).filter(account =>
        (!id || accountID(account) === id) && account.verificationRequired === true)
      if (!targets.length) {
        return { report: "No verification-flagged accounts. Complete the browser challenge first if an account still needs it.", accounts: [] }
      }

      const accounts: Array<{ id: string; email: string; ok: boolean; message: string; verifyUrl?: string }> = []
      for (const account of targets) {
        // Log the real pool index (position in the full store), not the
        // position inside the filtered target list.
        const poolIndex = (storage?.accounts ?? []).findIndex(item => accountID(item) === accountID(account))
        const probe = await verifyAccountAccess(account, client, "google")
        const ok = probe.status === "ok"
        if (ok && confirm === true) {
          await updateAccounts(latest => {
            const current = latest.accounts.find(item => accountID(item) === accountID(account))
            if (!current) return
            // Probe passed and the user confirmed: clear the flag,
            // re-enable, and lift the park flag set for the same reason.
            const wasVerificationRequired = current.verificationRequired === true
            current.verificationRequired = false
            delete current.verificationRequiredAt
            delete current.verificationRequiredReason
            delete current.verificationUrl
            if (wasVerificationRequired) {
              current.enabled = true
              delete current.parkedAt
              delete current.parkedReason
            }
          })
        }
        if (!ok && probe.verifyUrl) {
          // Keep the store's verification URL fresh: each blocked probe
          // carries Google's CURRENT challenge link, and the one captured at
          // flag time may already be expired.
          await updateAccounts(latest => {
            const current = latest.accounts.find(item => accountID(item) === accountID(account))
            if (!current) return
            current.verificationUrl = probe.verifyUrl
          })
        }
        if (ok && confirm === true) {
          // The flag was actually cleared: only the confirm path earns this name.
          logPluginIncident("verification_cleared", {
            index: poolIndex,
            email: account.email,
            probe: probe.status,
            message: probe.message,
            verifyUrl: probe.verifyUrl ?? null,
          })
        } else if (ok) {
          // The probe passed but no confirm was given: nothing was cleared yet.
          logPluginIncident("verification_probe_passed", {
            index: poolIndex,
            email: account.email,
            probe: probe.status,
            message: probe.message,
            verifyUrl: probe.verifyUrl ?? null,
          })
        } else {
          logPluginIncident("verification_still_blocked", {
            index: poolIndex,
            email: account.email,
            probe: probe.status,
            message: probe.message,
            verifyUrl: probe.verifyUrl ?? null,
          })
        }
        accounts.push({
          id: accountID(account),
          email: account.email ?? "unknown",
          ok,
          message: ok
            ? confirm === true
              ? "Probe passed; flag cleared and account re-enabled."
              : "Probe passed; awaiting confirm."
            : `${probe.message}${probe.verifyUrl ? ` — verification URL: ${probe.verifyUrl}` : ""}`,
          ...(probe.verifyUrl ? { verifyUrl: probe.verifyUrl } : {}),
        })
      }

      const okCount = accounts.filter(a => a.ok).length
      const report = [
        `Verification probe: ${okCount}/${targets.length} passed.`,
        ...accounts.map(a => `- ${a.email}: ${a.ok ? "OK" : "BLOCKED"} - ${a.message}`),
        okCount < targets.length ? "Blocked accounts still need the browser challenge (see the verification queue) before re-running." : "",
        okCount > 0 && confirm !== true ? `Probe passed for ${okCount} account(s). Complete the browser challenge, then run Verify with confirm to re-enable.` : "",
      ].filter(Boolean).join("\n")
      await afterWrite()
      return { report, accounts }
    },
    async clearLimits({ id }) {
      await beforeWrite()
      let cleared = 0
      let clearedTos = 0
      await updateAccounts(storage => {
        for (const [index, account] of storage.accounts.entries()) {
          if (id && accountID(account) !== id) continue
          if (account.enabled === false) continue
          const hadMarkers = Object.keys(account.rateLimitResetTimes ?? {}).length > 0
            || account.coolingDownUntil !== undefined
            || account.licenseBlockedUntil !== undefined
            || account.tosBlockedAt !== undefined
          account.rateLimitResetTimes = {}
          delete account.coolingDownUntil
          delete account.cooldownReason
          // Release license/eligibility benches too: the user clears limits
          // after fixing the underlying cause (e.g. completing age
          // verification), so the bench must not outlive the fix. The TOS
          // disable only lifts when Google restores the account after an
          // appeal, so clearing it is a deliberate user decision.
          delete account.licenseBlockedUntil
          delete account.licenseBlockReason
          if (account.tosBlockedAt !== undefined) clearedTos++
          delete account.tosBlockedAt
          delete account.tosBlockReason
          // Health penalties live in a process-wide tracker, so a disk clear
          // alone would leave the hybrid gate excluding the account.
          getHealthTracker().reset(index)
          if (hadMarkers) cleared++
        }
      })
      // Rebuild the account manager from the cleared disk state.
      await beforeWrite()
      const tosWarning = clearedTos > 0
        ? " Note: a TOS-disabled account keeps returning 403 until Google restores it after an appeal at https://antigravity.google.com/appeal."
        : ""
      return {
        message: cleared > 0
          ? `Cleared rate-limit, license-bench, and TOS-disable markers on ${cleared} account(s).${tosWarning}`
          : "No rate-limit, license-bench, or TOS-disable markers found to clear",
        cleared,
      }
    },
    async models() { return { count: await refreshModels() } },
  })
}
