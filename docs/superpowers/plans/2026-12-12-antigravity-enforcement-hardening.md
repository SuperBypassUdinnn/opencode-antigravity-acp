# Antigravity Enforcement Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop turning single Google risk rejections into cross-account request bursts, and remove the automated verification-probe re-enable path.

**Architecture:** A `TerminalRiskError` circuit breaker inside the plugin.ts attempt loop (TOS and verification stop the turn; eligibility walks at most 3 accounts), gated by a new `rotate_on_risk_signal` config key (default `false` = hard stop). Verification re-enable becomes an explicit confirm action. Signature-session keys and wire session IDs become account-scoped. Quota sweeps skip unhealthy accounts, and traffic-shaping config defaults become conservative.

**Tech Stack:** TypeScript (strict), Vitest 3, no new dependencies.

**Spec:** `docs/analysis/2026-12-12-account-verification-tos-risk.md` (findings 5.1-5.9) plus the grill-me decisions recorded below.

## Global Constraints

- TypeScript strict; no `as any`, `@ts-ignore`, or `@ts-expect-error` (repo AGENTS.md).
- No semicolons; double quotes; 2-space indent; `import type` for type-only imports; relative imports without extensions.
- New config keys MUST be registered in both `AntigravityConfigSchema` and `DEFAULT_CONFIG` in `src/plugin/config/schema.ts` and asserted in `src/plugin/config/schema.test.ts`.
- No new npm dependencies.
- Never log or assert account emails or refresh tokens in tests or debug output; use pool indices and synthetic emails (`first@example.test`) like the existing `v2.test.ts` harness.
- Commit messages: Conventional Commits, plain text, no Markdown syntax.
- Locked grill decisions (exact values):
  - Escape hatch key: `rotate_on_risk_signal`, type boolean, default `false`. `false` = hard stop (new behavior); `true` = legacy rotate.
  - TOS_VIOLATION: bench permanently, then stop the turn (no rotation).
  - VALIDATION_REQUIRED: flag + cooldown, then stop the turn (no rotation).
  - CODE_ASSIST_ELIGIBILITY / SUBSCRIPTION_REQUIRED: bench as today, but stop after 3 benched accounts per turn (`MAX_LICENSE_BENCH_ACCOUNTS` 8 -> 3).
  - Verification: probe never re-enables; re-enable requires `confirm: true` on the `antigravity.accounts.verify` RPC (or the CLI y/N prompt).
  - `DEFAULT_MAX_REQUEST_ATTEMPTS` 120 -> 6; `DEFAULT_MAX_BARE_CAPACITY_429S` 24 -> 3 (env overrides unchanged).
  - Session/signature keys gain an `accountKey` segment (`account.id` if set, else first 16 hex chars of sha256(refreshToken)).
  - Sweep skips accounts with `verificationRequired`, `tosBlockedAt`, `parkedAt`, or `licenseBlockedUntil`.
  - Defaults: `request_jitter_max_ms` 0 -> 750; `max_requests_per_account_per_hour` 0 -> 30; `switch_on_first_rate_limit` true -> false; `free_tier_first` true -> false; new `thinking_warmup` default `false`.
  - Delivery: version 2.2.0; four commits (risk paths, session scoping, defaults+sweep, docs+release); full verification before the final commit.

## Review Focus

- A TOS-disabled account must stay disabled after a restart: the breaker must persist `tosBlockedAt` and `enabled=false` BEFORE throwing. Test: Task 1, "persists the TOS bench before failing the turn".
- Hard-stop errors must reach the session as a rejection carrying the appeal or verify URL; they must not be converted into a rotation or swallowed by the attempt catch. Test: Task 1, "fails the turn ... instead of rotating".
- A passing probe without `confirm` must leave `verificationRequired`, `enabled`, and `parkedAt` untouched. Test: Task 2, "does not lift the flag without confirm".
- Two accounts must never share a wire sessionId in one conversation, and account A's cached signature must never be sent under account B's token. Test: Task 3, "scopes the wire sessionId to the account key".
- New defaults must keep `schema.test.ts` and the JSON schema doc consistent (documentation drift gate runs in `verify_pipeline.py --fast`). Test: Task 4, schema assertions.

---

### Task 1: Circuit breaker for TOS and verification, eligibility cap 3

**Files:**
- Modify: `src/plugin.ts` (class after line 1378; verification handler ~2746-2775; TOS handler ~2888-2915; attempt catch ~3110; constant ~1886)
- Modify: `src/plugin/config/schema.ts` (add `rotate_on_risk_signal`)
- Test: `src/v2.test.ts` (new describe block), `src/plugin/config/schema.test.ts`

**Interfaces:**
- Consumes: `isTosViolationRejection(403, bodyInfo, errorBodyText)`, `extractVerificationErrorDetails(errorBodyText)` (both already in scope in plugin.ts).
- Produces: `class TerminalRiskError extends Error { constructor(readonly kind: "tos" | "verification-required", message: string) }` — module-private to plugin.ts, added to the rethrow check at ~3110 next to `TerminalRequestError` and `EmptyResponseError`.
- Produces: config key `rotate_on_risk_signal: boolean` (default `false`), consumed in Task 1 only.

- [ ] **Step 1: Write the failing integration tests in `src/v2.test.ts`**

Model each test on the existing "code assist eligibility bench" describe (mock `globalThis.fetch`: token endpoint returns `access_token`; `GenerateContent` returns the error; everything else returns `Response.json({ models: {} })`; use `host({ connection: false })` and `state.configOverrides`).

```ts
describe("risk circuit breaker", () => {
  it("fails the turn on the first TOS_VIOLATION instead of rotating", async () => {
    // pool + 1 second account; GenerateContent always returns 403 TOS_VIOLATION
    // body with details[0].reason = "TOS_VIOLATION" and metadata.appeal_url
    // expect: stream(sdk) rejects with /Terms of Service|appeal/i
    // expect: streamCalls === 1 (second account never attempted)
    // expect: vi.waitFor(() => expect(state.storage!.accounts[0]!.tosBlockedAt).toBeDefined())
  })

  it("persists the TOS bench before failing the turn", async () => {
    // same mock; after the rejection, expect accounts[0].enabled === false and
    // accounts[0].tosBlockReason === "TOS_VIOLATION" (persisted to disk store)
  })

  it("still rotates on TOS when rotate_on_risk_signal is true", async () => {
    // state.configOverrides = { rotate_on_risk_signal: true }
    // first call TOS 403, second call a valid SSE completion
    // expect: stream(sdk) resolves with a text-delta; streamCalls === 2
  })

  it("fails the turn on VALIDATION_REQUIRED instead of rotating", async () => {
    // 403 body: message "To continue, verify your account at <url>", ErrorInfo reason VALIDATION_REQUIRED
    // expect: rejects with /verify your account/i; streamCalls === 1;
    // vi.waitFor: accounts[0].verificationRequired === true
  })
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/v2.test.ts -t "risk circuit breaker"`
Expected: FAIL (today the loop rotates: `streamCalls` exceeds 1 and `stream(sdk)` resolves or fails late).

- [ ] **Step 3: Implement in `src/plugin.ts`**

- Add after `class TerminalRequestError extends Error {}` (~line 1378):

```ts
class TerminalRiskError extends Error {
  constructor(
    readonly kind: "tos" | "verification-required",
    message: string,
  ) {
    super(message);
    this.name = "TerminalRiskError";
  }
}
```

- Verification handler (~2746): keep `markAccountVerificationRequired`, `markAccountCoolingDown`, `markRateLimited`, `logPluginIncident`, toast, `recordFailure`. Then replace the unconditional `shouldSwitchAccount = true; break;` with:

```ts
if (config.rotate_on_risk_signal) {
  lastFailure = createFailureContext(response);
  shouldSwitchAccount = true;
  break;
}
throw new TerminalRiskError(
  "verification-required",
  `${label}: ${verificationReason}${extracted.verifyUrl ? ` Verify at ${extracted.verifyUrl}` : ""}. Complete the browser challenge, then run the account Verify action with confirm.`,
);
```

- TOS handler (~2888): keep `markTosBlocked`, `logPluginIncident("tos_block", ...)`, toast, `recordFailure`. Replace the trailing `shouldSwitchAccount = true; break;` with the same `config.rotate_on_risk_signal` conditional; the thrown message is `${label}: disabled by Google for a Terms of Service violation. Appeal: ${appealUrl}`.
- Add `TerminalRiskError` to the rethrow condition at ~3110: `if (error instanceof TerminalRiskError || error instanceof TerminalRequestError || error instanceof EmptyResponseError)`.
- Change `MAX_LICENSE_BENCH_ACCOUNTS` 8 -> 3 (~line 1886). No new test: the existing two-account "names the remediation when every account is benched for eligibility" test continues to cover the give-up message path.

- [ ] **Step 4: Add the escape-hatch config key**

In `src/plugin/config/schema.ts`: `rotate_on_risk_signal: z.boolean().default(false)` with a docstring ("When true, restore the legacy behavior of rotating to other accounts after TOS/verification rejections; default false stops the turn"). Mirror into `DEFAULT_CONFIG`. In `src/plugin/config/schema.test.ts` add `expect(DEFAULT_CONFIG).toHaveProperty("rotate_on_risk_signal", false)`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run src/v2.test.ts src/plugin/config/schema.test.ts`
Expected: PASS (new breaker tests + existing eligibility bench tests unchanged in outcome).

- [ ] **Step 6: Typecheck**

Run: `npm run typecheck`
Expected: exit 0.

- [ ] **Step 7: Commit (together with Task 2)**

Deferred to Task 2; Task 1 and Task 2 form one review unit and one commit.

---

### Task 2: Verification probe/confirm split

**Files:**
- Modify: `src/plugin/account-rpc.ts:32-44` (verify input schema)
- Modify: `src/plugin/account-management.ts:219-269` (verify handler)
- Modify: `src/plugin.ts:3551-3684` (CLI verify/verify-all flow: no auto re-enable; add one y/N confirm)
- Modify: `src/tui.ts:102-126,154-176` (action labels + new confirm action)
- Test: `src/plugin/account-management.test.ts`

**Interfaces:**
- Consumes: `verifyAccountAccess(account, client, "google")` returning `{ status: "ok" | "blocked" | "error", message, verifyUrl? }`.
- Produces: RPC `antigravity.accounts.verify` input gains `confirm: z.boolean().optional()`; output shape unchanged. Handler behavior: `status === "ok" && confirm === true` performs today's clear/re-enable/unpark; `status === "ok" && confirm !== true` mutates nothing and returns `report: "Probe passed for N account(s). Complete the browser challenge, then run Verify with confirm to re-enable."`; `status === "blocked"` refreshes `verificationUrl` as today.

- [ ] **Step 1: Rewrite the probe tests in `src/plugin/account-management.test.ts`**

Replace the existing "clears the flag, re-enables, and unparks when the probe passes" test with two tests:

```ts
it("does not lift the flag, re-enable, or unpark on a passing probe without confirm", async () => {
  // verifyAccountAccessMock resolves { status: "ok", ... }
  // target has verificationRequired = true, parkedAt set, enabled = false
  // result = await handlers.verify({ id: accountID(target) }, callContext)
  // expect: result.accounts[0]?.ok === true
  // expect: verificationRequired stays true; enabled stays false; parkedAt unchanged
})

it("lifts the flag, re-enables, and unparks when the probe passes with confirm", async () => {
  // same setup; handlers.verify({ id: accountID(target), confirm: true }, callContext)
  // expect: verificationRequired false; enabled true; parkedAt undefined
})
```

Keep the "refreshes the stored verification URL when the probe is still blocked" test unchanged.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/plugin/account-management.test.ts -t "probe"`
Expected: FAIL (current handler clears the flag without confirm).

- [ ] **Step 3: Implement the confirm split**

- `src/plugin/account-rpc.ts`: `verify: { input: z.object({ id: z.string().optional(), confirm: z.boolean().optional() }), ... }` (output unchanged).
- `src/plugin/account-management.ts` `verify({ id })` -> `verify({ id, confirm })`. On `ok`: if `confirm === true`, keep the existing `updateAccounts` clear/re-enable/unpark block; else mutate nothing. Set the per-account `message` accordingly ("Probe passed; awaiting confirm" vs "Probe passed; account re-enabled").
- `src/plugin.ts` CLI flow (~3551-3684): pass `confirm: false` to probes; collect accounts whose probe returned ok; if any and stdout is a TTY, prompt `Re-enable N verified account(s) now? [y/N]: ` and only on `y` re-run the verify handler with `confirm: true` for those ids. Non-TTY: print the remediation line instead of prompting.
- `src/tui.ts`: rename action label at ~107 to "Verify (probe only)"; add action `{ title: "Confirm verified (lift flag)", value: "confirm-verified" }` calling `rpc.verify({ id: account.id, confirm: true }, location())`; leave `verify-all-flagged` as probe-only and update its title to "Probe all flagged accounts".

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run src/plugin/account-management.test.ts src/tui.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit tasks 1+2**

```bash
git add src/plugin.ts src/plugin/config/schema.ts src/plugin/config/schema.test.ts src/v2.test.ts src/plugin/account-rpc.ts src/plugin/account-management.ts src/plugin/account-management.test.ts src/tui.ts
git commit -m "feat(plugin): hard-stop on TOS and verification risk signals"
```

---

### Task 3: Account-scoped signature session keys

**Files:**
- Modify: `src/plugin/request.ts:89-103` (buildSignatureSessionKey), `:852-859` (PrepareRequestOptions), `:1024`, `:1087`, `:1580` (call sites)
- Modify: `src/plugin.ts:2462-2472` (pass accountKey)
- Test: `src/plugin/request.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `buildSignatureSessionKey(sessionId: string, model?: string, conversationKey?: string, projectKey?: string, accountKey?: string): string` — appends `:${accountKey}` when set, so the key and the derived `toWireSessionId` differ per account. `PrepareRequestOptions` gains `accountKey?: string`.

- [ ] **Step 1: Write the failing tests in `src/plugin/request.test.ts`**

```ts
it("scopes the wire sessionId to the account key", () => {
  // prepare the same body twice with identical inputs but options.accountKey "acc-a" vs "acc-b"
  // expect: the two body.request.sessionId values differ
  // expect: the two result.sessionId values differ
})

it("keeps the wire sessionId stable for one account across turns", () => {
  // two prepares, same accountKey "acc-a"
  // expect: identical body.request.sessionId
})
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/plugin/request.test.ts -t "account key"`
Expected: FAIL (accountKey is not yet a parameter; today both calls produce the same sessionId).

- [ ] **Step 3: Implement**

- `buildSignatureSessionKey` gains a fifth optional parameter appended as `:${accountKey}` only when a non-empty `accountKey` is provided (keeps existing 4-part keys and all existing tests valid).
- `PrepareRequestOptions` gains `accountKey?: string`; thread `options?.accountKey` into all three `buildSignatureSessionKey` call sites in `prepareAntigravityRequest` (~1024, ~1087, ~1580).
- In `src/plugin.ts` at the `prepareAntigravityRequest` call (~2462), compute once per attempt next to `accessToken`:

```ts
const accountKey = account.id?.trim() || crypto.createHash("sha256").update(account.refreshToken).digest("hex").slice(0, 16);
```

and pass `accountKey` in the options object. Never use the email.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run src/plugin/request.test.ts`
Expected: PASS, including the existing "emits an opaque UUID wire sessionId" test (no accountKey -> key unchanged).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck`

```bash
git add src/plugin/request.ts src/plugin.ts src/plugin/request.test.ts
git commit -m "feat(plugin): scope signature sessions to the selected account"
```

---

### Task 4: Conservative defaults and filtered sweep

**Files:**
- Modify: `src/plugin/config/schema.ts` (defaults + new `thinking_warmup`), `src/plugin.ts` (attempt constants ~1357, ~1361; warmup guard ~2315), `src/v2.ts:187` (sweep filter)
- Test: `src/plugin/config/schema.test.ts`, `src/v2.test.ts`

**Interfaces:**
- Consumes: `rotate_on_risk_signal` (Task 1).
- Produces: `thinking_warmup: boolean` (default `false`), consumed by the `runThinkingWarmup` guard; new defaults consumed everywhere `loadConfig()` is read.

- [ ] **Step 1: Update `src/plugin/config/schema.test.ts` expectations and add assertions**

- Flip `free_tier_first` default assertion (line ~69) to `false` and retitle the test ("defaults free_tier_first to false so free accounts are not drained first").
- Add: `request_jitter_max_ms` 750, `max_requests_per_account_per_hour` 30, `switch_on_first_rate_limit` false, `rotate_on_risk_signal` false, `thinking_warmup` false.

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run src/plugin/config/schema.test.ts`
Expected: FAIL (defaults still old).

- [ ] **Step 3: Implement**

- `src/plugin/config/schema.ts`: set the five defaults; add `thinking_warmup: z.boolean().default(false)` with docstring ("Send the separate Claude thinking warmup request; default false obtains the signature from the first real request").
- `src/plugin.ts`: `DEFAULT_MAX_REQUEST_ATTEMPTS` 120 -> 6; `DEFAULT_MAX_BARE_CAPACITY_429S` 24 -> 3; in `runThinkingWarmup` (~2315) add `if (!config.thinking_warmup) return;` as the first guard.
- `src/v2.ts:187`: extend the discovery filter to

```ts
const accounts = stored?.accounts.filter(account =>
  account.enabled !== false &&
  account.verificationRequired !== true &&
  account.tosBlockedAt === undefined &&
  account.parkedAt === undefined &&
  account.licenseBlockedUntil === undefined,
) ?? []
```

preserving the existing `hasSavedAccounts`/no-accounts error semantics.

- [ ] **Step 4: Add the sweep-filter test in `src/v2.test.ts`**

```ts
it("skips verification-flagged accounts in the discovery sweep", async () => {
  // pool account[0]: verificationRequired = true; push a healthy second account
  // mock fetch; count :fetchAvailableModels calls per token/account
  // expect: the flagged account's endpoint is never called, the healthy one is
})
```

- [ ] **Step 5: Run the affected suites and fix fallout**

Run: `npx vitest run src/plugin/config/schema.test.ts src/v2.test.ts src/plugin/free-account-first.test.ts src/plugin/attempt-budget.test.ts`
Expected: PASS after updating any test that asserted the old defaults or the 120/24 ceilings. `free-account-first.test.ts` asserts selection behavior; update only assertions that hard-code the old `free_tier_first` default, not the selection logic itself.

- [ ] **Step 6: Commit**

```bash
git add src/plugin/config/schema.ts src/plugin/config/schema.test.ts src/plugin.ts src/v2.ts src/v2.test.ts src/plugin/free-account-first.test.ts src/plugin/attempt-budget.test.ts
git commit -m "feat(config): conservative traffic defaults and filtered quota sweep"
```

---

### Task 5: Docs, release, full verification

**Files:**
- Modify: `package.json` (version 2.1.1 -> 2.2.0), `CHANGELOG.md`, `docs/ARCHITECTURE.md` (Account Enforcement Model ~201-223), `docs/TROUBLESHOOTING.md` (verification section)

- [ ] **Step 1: Update the enforcement-model table in `docs/ARCHITECTURE.md`**

Add a row and a paragraph: TOS and `VALIDATION_REQUIRED` now stop the turn (no rotation) unless `rotate_on_risk_signal` is true; eligibility benches cap at 3 accounts per turn; `antigravity.accounts.verify` requires `confirm: true` to re-enable an account; defaults for jitter, per-account cap, `switch_on_first_rate_limit`, `free_tier_first`, and `thinking_warmup` changed (list old -> new).

- [ ] **Step 2: Update `docs/TROUBLESHOOTING.md`**

In the verification/account section: probes are now diagnostic-only; re-enable requires the explicit confirm action after the browser challenge.

- [ ] **Step 3: Add the CHANGELOG entry and bump the version**

`package.json` `"version": "2.2.0"`; `CHANGELOG.md` entry at top summarizing the four changes in user-facing language.

- [ ] **Step 4: Full verification**

Run: `npm run typecheck && npm test`
Expected: exit 0.

Run: `python3 scripts/verify_pipeline.py`
Expected: exit 0 (adds knip blocking + documentation drift gate on top of typecheck and tests).

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json CHANGELOG.md docs/ARCHITECTURE.md docs/TROUBLESHOOTING.md
git commit -m "chore(release): 2.2.0 enforcement hardening"
```

---

## Notes for executors

- Branch: create `feat/enforcement-hardening` from `main` BEFORE the first commit (branch creation belongs to the first edit batch). All four commits land on this branch. The repository has remotes (`origin`, `upstream`): never push and never open a PR; local commits on the feature branch are the final step.
- The integration harness pattern to copy lives in `src/v2.test.ts` under "code assist eligibility bench" (`host({ connection: false })`, `stream(sdk)`, `state.configOverrides`, mocked `globalThis.fetch`).
- Do not touch the payload-hygiene surface (sanitizer patterns, prompt shape, envelope fields) in this plan; that is the deferred follow-up (`2026-12-12-antigravity-payload-hygiene.md`).
- The spec (`docs/analysis/2026-12-12-account-verification-tos-risk.md`) and this plan are committed on the same feature branch before Task 1 starts, per the superpowers plan gate.
