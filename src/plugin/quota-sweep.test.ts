import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { checkAccountsQuota } from "./quota"
import { resetSweepCacheForTests } from "./quota-sweep-cache"
import type { AccountMetadataV3 } from "./storage"

vi.mock("./project", () => ({
  ensureProjectContext: vi.fn(async (auth: { access?: string }) => ({ auth, effectiveProjectId: "proj" })),
}))

vi.mock("./token", async (importOriginal) => {
  const original = await importOriginal<typeof import("./token")>()
  return {
    ...original,
    refreshAccessToken: vi.fn(async (auth: { access?: string; refresh?: string }) => ({
      ...auth,
      access: "access-token",
      expires: Date.now() + 3_600_000,
    })),
  }
})

type FetchCall = { url: string }

function makeFetch() {
  const calls: FetchCall[] = []
  const impl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input)
    calls.push({ url })
    const json =
      url.includes("fetchAvailableModels")
        ? { models: {} }
        : url.includes("retrieveUserQuotaSummary")
          ? { groups: [] }
          : {}
    return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } })
  })
  return { calls, impl }
}

function account(email: string): AccountMetadataV3 {
  return {
    email,
    refreshToken: `refresh-${email}`,
    projectId: "project",
    addedAt: 1,
    lastUsed: 1,
  }
}

function accountsFixture(): AccountMetadataV3[] {
  return [account("a@gmail.com"), account("b@gmail.com")]
}

describe("checkAccountsQuota shared sweep", () => {
  let fetchMock: ReturnType<typeof makeFetch>

  beforeEach(() => {
    resetSweepCacheForTests()
    fetchMock = makeFetch()
    vi.stubGlobal("fetch", fetchMock.impl)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const modelsCalls = () => fetchMock.calls.filter((c) => c.url.includes("fetchAvailableModels")).length

  it("fetches a cold pool once and serves a second caller from the shared cache", async () => {
    const accounts = accountsFixture()

    const first = await checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 })
    expect(modelsCalls()).toBe(2)
    expect(first.every((r) => r.status === "ok")).toBe(true)
    expect(first[0]?.quota?.groups).toBeDefined()

    const second = await checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 })
    expect(modelsCalls()).toBe(2)
    expect(second[0]?.status).toBe("ok")
    expect(second[0]?.quota).toEqual(first[0]?.quota)
    // Cached results are cross-location views: they never carry the winner's
    // mutated account object.
    expect(second[0]?.updatedAccount).toBeUndefined()
  })

  it("refetches when the shared entry is older than maxAgeMs", async () => {
    const accounts = accountsFixture()
    await checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 })
    await checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 0 })
    expect(modelsCalls()).toBe(4)
  })

  it("force bypasses the shared cache in both directions", async () => {
    const accounts = accountsFixture()
    // Force neither reads nor writes the shared cache.
    await checkAccountsQuota(accounts, {} as never, "antigravity", { force: true })
    expect(modelsCalls()).toBe(2)

    // A cached caller finds nothing (force did not populate the cache).
    await checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 })
    expect(modelsCalls()).toBe(4)

    await checkAccountsQuota(accounts, {} as never, "antigravity", { force: true })
    expect(modelsCalls()).toBe(6)
  })

  it("concurrent callers join one sweep instead of doubling the network pass", async () => {
    const accounts = accountsFixture()
    const [first, second] = await Promise.all([
      checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 }),
      checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 }),
    ])
    expect(modelsCalls()).toBe(2)
    expect(first[1]?.status).toBe("ok")
    expect(second[1]?.status).toBe("ok")
  })

  it("callers without maxAgeMs keep the legacy always-fetch behavior", async () => {
    const accounts = accountsFixture()
    await checkAccountsQuota(accounts, {} as never, "antigravity")
    await checkAccountsQuota(accounts, {} as never, "antigravity")
    expect(modelsCalls()).toBe(4)
  })

  it("still sweeps parked accounts (quota recovery stays observable)", async () => {
    const accounts = accountsFixture()
    accounts[0]!.parkedAt = Date.now()
    accounts[0]!.parkedReason = "prune-candidate"

    const results = await checkAccountsQuota(accounts, {} as never, "antigravity", { maxAgeMs: 60_000 })
    expect(modelsCalls()).toBe(2)
    expect(results[0]?.status).toBe("ok")
    expect(results[0]?.quota?.groups).toBeDefined()
  })
})
