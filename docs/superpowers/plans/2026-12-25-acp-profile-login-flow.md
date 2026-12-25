# ACP Profile Login Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the single-shot ACP profile login RPC with explicit primary and auxiliary start/complete stages that never delete a profile home.

**Architecture:** The dashboard RPC gains four narrow stage methods. `aux-home` creation lives beside the other profile-home filesystem helpers, while the TUI drives the primary and auxiliary round-trips separately and renders explicit failure alerts.

**Tech Stack:** TypeScript, Zod-validated dashboard RPC, Vitest, existing OpenCode TUI dialog helpers.

**Spec:** `docs/superpowers/specs/2026-12-25-acp-profile-login-flow-design.md`

## Global Constraints

- Do not log or return tokens, authorization codes, raw identity fields, or backup contents.
- Login failure must never delete a profile home or auxiliary home.
- Do not recreate a missing primary profile home during login.
- Create `<profile.home>/aux-home` with mode `0700` before the auxiliary status check or login spawn.
- Primary and auxiliary sign-ins use separate authorization codes.
- Keep the existing login output cap, start timeout, completion timeout, status timeout, and URL extraction behavior.
- The old `profileLogin` RPC is removed; `profileLoginStatus` remains.

## Review Focus

- Missing `aux-home` must be created before the auxiliary status check, so the user sees a URL instead of an ENOENT-driven empty failure. Pinned by `profileLoginAuxiliaryStart creates aux-home before the auxiliary status check`.
- A missing primary home must not be recreated by login; it must fail explicitly. Pinned by `profileLoginPrimaryStart does not recreate a missing profile home`.
- A failed login must leave both primary and auxiliary homes intact. Pinned by `profileLoginPrimaryStart failure leaves the profile home intact`.
- The TUI must never send the primary authorization code to the auxiliary stage. Pinned by `showLogin uses a separate auxiliary authorization code`.
- A missing URL must produce an explicit manual-command alert, not a silent code prompt. Pinned by `showLogin renders a manual-command alert when a stage returns no URL`.

---

### Task 1: Aux-home filesystem helper

**Files:**
- Modify: `src/plugin/profiles/home.ts`
- Test: `src/plugin/profiles/home.test.ts`

**Interfaces:**
- Consumes: existing `mkdirSync`, `existsSync`, and `join` imports in `src/plugin/profiles/home.ts`.
- Produces: `ensureAuxHome(profileHome: string): Promise<string>`, returning the `aux-home` path and creating it with mode `0700` only when missing.

- [ ] **Step 1: Write the failing helper tests**

Add these tests to `src/plugin/profiles/home.test.ts`:

```ts
it("creates aux-home under an existing profile home with mode 0700", async () => {
  const root = makeRoot();
  const profileHome = join(root, "profile-home");
  mkdirSync(profileHome, { recursive: true });

  const auxHome = await ensureAuxHome(profileHome);

  expect(auxHome).toBe(join(profileHome, "aux-home"));
  expect(statSync(auxHome).isDirectory()).toBe(true);
  expect(statSync(auxHome).mode & 0o777).toBe(0o700);
});

it("does not create a missing profile home", async () => {
  const profileHome = join(makeRoot(), "missing-profile-home");

  await expect(ensureAuxHome(profileHome)).rejects.toThrow();
  expect(existsSync(profileHome)).toBe(false);
});
```

- [ ] **Step 2: Run the helper tests to verify they fail**

Run: `npx vitest run src/plugin/profiles/home.test.ts`
Expected: FAIL because `ensureAuxHome` is not exported yet.

- [ ] **Step 3: Implement `ensureAuxHome` in `src/plugin/profiles/home.ts`**

Use the existing filesystem imports. Create only the leaf `aux-home` directory, not its parent:

```ts
export async function ensureAuxHome(profileHome: string): Promise<string> {
  const auxHome = join(profileHome, "aux-home")
  if (!existsSync(auxHome)) {
    mkdirSync(auxHome, { mode: 0o700 })
  }
  return auxHome
}
```

- [ ] **Step 4: Run the helper tests to verify they pass**

Run: `npx vitest run src/plugin/profiles/home.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/profiles/home.ts src/plugin/profiles/home.test.ts
git commit -m "feat(profiles): add aux-home filesystem helper"
```

---

### Task 2: Stage-specific login RPC and TUI flow

**Files:**
- Modify: `src/plugin/dashboard-rpc.ts`
- Modify: `src/plugin/dashboard-rpc.test.ts`
- Modify: `src/tui/panels.ts`
- Modify: `src/tui.test.ts`

**Interfaces:**
- Consumes: `ensureAuxHome(profileHome: string): Promise<string>` from Task 1.
- Consumes: existing `spawnAgyLogin`, `buildProfileEnvironment`, `S1_BLOCKED_ENV_VARIABLES`, `auth.status`, and `auxLoginStatus`.
- Produces:
  - `profileLoginPrimaryStart({ profileID }) -> { ok, message, alreadySignedIn?, url?, manualCommand? }`
  - `profileLoginPrimaryComplete({ profileID, code }) -> { ok, message, alreadySignedIn?, manualCommand? }`
  - `profileLoginAuxiliaryStart({ profileID }) -> { ok, message, alreadySignedIn?, url?, manualCommand? }`
  - `profileLoginAuxiliaryComplete({ profileID, code }) -> { ok, message, alreadySignedIn?, manualCommand? }`
- Produces: `showLogin(ctx, profileID)` drives primary and auxiliary round-trips separately.

- [ ] **Step 1: Replace the dashboard method-surface test**

Update `AntigravityDashboardRpc surface` in `src/plugin/dashboard-rpc.test.ts` so the expected method list is:

```ts
[
  "status",
  "profiles",
  "profileCreate",
  "profileSelect",
  "profileSetDefault",
  "profileDelete",
  "profileRetryAfterReview",
  "profileLoginPrimaryStart",
  "profileLoginPrimaryComplete",
  "profileLoginAuxiliaryStart",
  "profileLoginAuxiliaryComplete",
  "profileLoginStatus",
  "quotaGet",
  "settingsList",
  "settingsSave",
  "migrate",
  "doctor",
]
```

The test name should say "all seventeen methods".

- [ ] **Step 2: Replace the dashboard login tests**

Remove tests tied to the old `profileLogin` method and add these four behavior tests:

```ts
it("profileLoginPrimaryStart returns the captured URL without removing a plugin-owned home")
it("profileLoginPrimaryComplete exchanges the primary code and verifies primary status")
it("profileLoginAuxiliaryStart creates aux-home before the auxiliary status check")
it("profileLoginAuxiliaryComplete exchanges a distinct auxiliary code and verifies auxiliary status")
it("profileLoginPrimaryStart failure leaves the profile home intact")
it("profileLoginPrimaryComplete failure leaves the profile home intact")
it("profileLoginAuxiliaryStart failure leaves both homes intact")
it("profileLoginAuxiliaryComplete failure leaves both homes intact")
it("profileLoginPrimaryStart does not recreate a missing profile home")
```

Assertions must cover, respectively:

- `spawn` is called without writing a code; the returned `url` matches the captured URL; no home deletion occurs.
- `spawn` receives the primary code through stdin and `auth.status` is consulted after completion.
- `statSync(<profile.home>/aux-home).mode & 0o777` is `0o700`; the auxiliary status check uses `cwd` and `HOME` equal to that path.
- The auxiliary child receives a code distinct from the primary code and `auxLoginStatus` runs under `aux-home`.
- A failed primary start leaves an existing profile home present.
- A missing primary home remains missing after `profileLoginPrimaryStart`.

- [ ] **Step 3: Implement the stage RPC surface in `src/plugin/dashboard-rpc.ts`**

Replace the `profileLogin` schema and handler with the four methods from the spec. Keep the exact output fields:

- Start methods may return `alreadySignedIn`, `url`, and `manualCommand`.
- Complete methods may return `alreadySignedIn` and `manualCommand`, but never `url`.
- `code` is required and must be non-empty.

Use a private `loginFailure(home: string, message: string, url?: string)` helper that only builds `{ ok: false, message, manualCommand, url? }`. It must not inspect ownership or call `removeProfileHome`. Pass the primary home for primary failures and the `aux-home` path for auxiliary failures so the manual command targets the correct stage.

Use a private auxiliary environment helper shaped like:

```ts
function buildAuxEnvironment(auxHome: string): NodeJS.ProcessEnv
```

It calls `buildProfileEnvironment` with `profileHome: auxHome` and `isDefaultHome: false`, then sets `AGY_CLI_DISABLE_AUTO_UPDATE = "true"`.

Implement the four handlers as follows:

- `profileLoginPrimaryStart`: resolve the profile, return failure if absent, return `alreadySignedIn: true` when `auth.status` is signed in, otherwise spawn without a code and return the captured URL or a failure.
- `profileLoginPrimaryComplete`: resolve the profile, return failure if absent, return `alreadySignedIn: true` when already signed in, otherwise spawn with the primary code and verify `auth.status`.
- `profileLoginAuxiliaryStart`: resolve the profile, return failure if absent, call `ensureAuxHome(profile.home)`, return `alreadySignedIn: true` when `auxLoginStatus` is signed in, otherwise spawn without a code under `aux-home` and return the captured URL or a failure.
- `profileLoginAuxiliaryComplete`: resolve the profile, return failure if absent, call `ensureAuxHome(profile.home)`, return `alreadySignedIn: true` when already signed in, otherwise spawn with the auxiliary code under `aux-home` and verify `auxLoginStatus`.

Remove the now-unused `inspectProfileOwnership` and `removeProfileHome` imports from this file.

- [ ] **Step 4: Run the dashboard tests to verify they pass**

Run: `npx vitest run src/plugin/dashboard-rpc.test.ts`
Expected: PASS

- [ ] **Step 5: Update the TUI login flow tests**

Update the `showLogin` tests in `src/tui.test.ts` and the mock RPC client base to include the four new methods and omit `profileLogin`. Add these tests:

```ts
it("uses a separate auxiliary authorization code")
it("renders a manual-command alert when a stage returns no URL")
it("skips primary completion when primary start reports already signed in")
it("skips auxiliary completion when auxiliary start reports already signed in")
```

The separate-code test must assert:

- `ui.dialog.prompt` is called twice.
- `profileLoginPrimaryComplete` receives the first pasted code.
- `profileLoginAuxiliaryComplete` receives the second pasted code.
- The auxiliary code is not the primary code.

- [ ] **Step 6: Implement the staged `showLogin` flow in `src/tui/panels.ts`**

Replace the current single-RPC flow with:

1. Call `profileLoginPrimaryStart`.
2. If it reports `alreadySignedIn`, skip primary completion; otherwise require a URL, show it, prompt for the primary code, and call `profileLoginPrimaryComplete`.
3. If primary completion fails, show an explicit failure alert with `manualCommand`, offer the existing `recheckLoginStatus` follow-up, and stop the primary stage.
4. Call `profileLoginAuxiliaryStart`.
5. If it reports `alreadySignedIn`, show success; otherwise require a URL, show it, prompt for a new auxiliary code, and call `profileLoginAuxiliaryComplete`.
6. If auxiliary completion succeeds, show the existing signed-in toast; otherwise show an explicit failure alert with the auxiliary manual command and offer the existing `recheckLoginStatus` follow-up.

Preserve the current targeted RPC error boundaries introduced on `main`: each awaited stage RPC that rejects surfaces an operation-named alert instead of escaping to the host.

Do not fall back to a code prompt when a start stage returns no URL. Do not send the primary code to the auxiliary stage.

- [ ] **Step 7: Run the TUI tests to verify they pass**

Run: `npx vitest run src/tui.test.ts`
Expected: PASS

- [ ] **Step 8: Run typecheck and the full unit suite**

Run: `npm run typecheck && npm test`
Expected: PASS with zero type errors and zero failing tests.

- [ ] **Step 9: Commit**

```bash
git add src/plugin/dashboard-rpc.ts src/plugin/dashboard-rpc.test.ts src/tui/panels.ts src/tui.test.ts
git commit -m "feat(dashboard): split profile login into primary and auxiliary stages"
```

---

### Task 3: Docs and release verification

**Files:**
- Modify: `docs/ARCHITECTURE.md:300-304`

**Interfaces:**
- Consumes: the four new dashboard RPC method names from Task 2.
- Produces: documentation matching the shipped RPC surface.

- [ ] **Step 1: Update the dashboard RPC list**

In `docs/ARCHITECTURE.md`, replace `profileLogin` in the RPC list with:

```text
profileLoginPrimaryStart, profileLoginPrimaryComplete,
profileLoginAuxiliaryStart, profileLoginAuxiliaryComplete
```

Keep `profileLoginStatus` in the list and preserve the existing sentence about never exposing tokens, raw identity, or backup contents.

- [ ] **Step 2: Run the governance pipeline**

Run: `python3 scripts/verify_pipeline.py --fast`
Expected: PASS for typecheck, knip, and doc drift.

- [ ] **Step 3: Run the packaged plugin E2E**

Run: `node script/verify-package.mjs`
Expected: PASS, including the OpenCode 2.1.2 package runtime.

- [ ] **Step 4: Commit**

```bash
git add docs/ARCHITECTURE.md
git commit -m "docs(architecture): document staged profile login RPC surface"
```
