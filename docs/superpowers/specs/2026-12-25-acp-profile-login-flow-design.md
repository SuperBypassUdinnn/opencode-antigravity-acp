# ACP Profile Login Flow Design Spec

- Date: 2026-12-25
- Repository: `opencode-antigravity-auth` (OpenCode plugin; the `antigravity-acp` provider drives the official `agy` CLI over ACP)
- Status: design for review; no code changed yet
- Related proposal: P-20261225-01, ACP profile login silently skips the sign-in URL because aux-home is never created and loginFailure deletes the profile home

## 1. Problem

Profile login currently runs as a single RPC that performs three different jobs: capture a sign-in URL, exchange an authorization code, and perform the auxiliary sign-in. The current shape has three defects:

1. The auxiliary login spawns with `cwd = <profile.home>/aux-home`, but nothing creates that directory. A missing cwd makes Node emit a spawn error with empty stdout/stderr, so the login handler sees no sign-in URL.
2. Login failure calls `removeProfileHome` on plugin-owned homes. A failed or cancelled login can therefore delete a profile home, including credentials created seconds earlier.
3. When the first login call returns no URL, the dashboard still shows the authorization-code prompt. The user sees a bare prompt with no explanation and no manual fallback.

The auxiliary stage also reuses the authorization code captured for the primary stage. OAuth authorization codes are single-use, so even with `aux-home` present the second exchange is expected to fail.

## 2. Goals

1. The dashboard always shows the sign-in URL when one is available.
2. A failed or cancelled login never deletes a profile home or auxiliary home.
3. Primary and auxiliary sign-ins each get their own authorization code.
4. `aux-home` exists before the auxiliary login spawns.
5. Login failures are explicit and include a usable manual command.
6. No token, authorization code, or raw identity is logged or returned.

## 3. Non-goals

- Changing `agy` itself or the `agy login` CLI contract.
- Adding multi-account selection, credential pooling, or silent profile failover.
- Changing profile creation, deletion, or ownership-marker rules.
- Adding automatic retry after login failure.
- Auto-creating a missing primary profile home during login.
- Changing the existing login output caps, timeouts, or URL-extraction regex.

## 4. Decisions

| # | Decision | Value |
|---|----------|-------|
| D1 | Login RPC shape | Replace the single `profileLogin` RPC with four stage-specific RPCs for primary start/complete and auxiliary start/complete. |
| D2 | Authorization codes | Primary and auxiliary sign-ins use separate codes; the aux code is never inferred from the primary code. |
| D3 | Aux directory | `<profile.home>/aux-home` is created with mode `0700` before the auxiliary status check or login spawn. |
| D4 | Destructive behavior | Login failure never removes a profile home or auxiliary home. Home removal stays limited to explicit profile deletion. |
| D5 | Failure UX | When a login stage produces no URL, the dashboard shows an explicit failure alert with the manual command instead of the code prompt. |
| D6 | Verification | Each completion stage verifies the corresponding signed-in state through the existing primary or auxiliary status path. |
| D7 | Login child lifetime | A start RPC keeps its `agy login --no-browser` child alive; the matching complete RPC writes the code to that same child. Live acceptance proved that a fresh process cannot exchange a code printed by a different process. |

## 5. RPC surface

The dashboard RPC is internal to the plugin and its TUI, so the old `profileLogin` method is removed rather than kept as a compatibility shim.

```ts
profileLoginPrimaryStart: {
  input: { profileID: string },
  output: {
    ok: boolean
    message: string
    alreadySignedIn?: boolean
    url?: string
    manualCommand?: string
  }
}

profileLoginPrimaryComplete: {
  input: { profileID: string, code: string },
  output: {
    ok: boolean
    message: string
    alreadySignedIn?: boolean
    manualCommand?: string
  }
}

profileLoginAuxiliaryStart: {
  input: { profileID: string },
  output: {
    ok: boolean
    message: string
    alreadySignedIn?: boolean
    url?: string
    manualCommand?: string
  }
}

profileLoginAuxiliaryComplete: {
  input: { profileID: string, code: string },
  output: {
    ok: boolean
    message: string
    alreadySignedIn?: boolean
    manualCommand?: string
  }
}
```

`ok: true` means the requested stage completed, not that the whole profile login is complete. Full success requires the primary stage to be signed in and the auxiliary stage to be signed in or already signed in.

`profileLoginStatus` remains the primary-only status check used by the existing dashboard status path.

## 6. Login flow

### 6.1 Primary stage

1. `profileLoginPrimaryStart` resolves the profile.
2. It checks the primary signed-in state. If already signed in, it returns `ok: true` with `alreadySignedIn: true` and does not spawn `agy`.
3. Otherwise it spawns `agy login --no-browser` under the profile environment, captures bounded output, extracts the sign-in URL, and returns it.
4. The dashboard shows the URL and asks for the primary authorization code.
5. `profileLoginPrimaryComplete` pastes that code into the still-running `agy login --no-browser` child from the start RPC and verifies the primary signed-in state.
6. On success it returns `ok: true`. On failure it returns `ok: false`, the failure message, and the primary manual command.

### 6.2 Auxiliary stage

1. `profileLoginAuxiliaryStart` resolves the profile and ensures `<profile.home>/aux-home` exists.
2. It checks the auxiliary signed-in state under that directory. If already signed in, it returns `ok: true` with `alreadySignedIn: true` and does not spawn `agy`.
3. Otherwise it spawns `agy login --no-browser` with `HOME` pointed at `aux-home`, captures bounded output, and returns the auxiliary sign-in URL.
4. The dashboard shows the auxiliary URL and asks for a separate auxiliary authorization code.
5. `profileLoginAuxiliaryComplete` pastes that code into the still-running auxiliary `agy login --no-browser` child from the start RPC and verifies the auxiliary signed-in state.
6. On success it returns `ok: true`. On failure it returns `ok: false`, the failure message, and the auxiliary manual command.

### 6.3 Dashboard sequencing

The dashboard drives the stages in this order:

1. Primary start.
2. Primary complete, skipped only when primary start reports `alreadySignedIn`.
3. Auxiliary start.
4. Auxiliary complete, skipped only when auxiliary start reports `alreadySignedIn`.

If the primary stage fails, the dashboard stops before the auxiliary stage. If the auxiliary stage fails or is cancelled, the primary credentials remain intact.

## 7. Failure semantics

`loginFailure` becomes a pure failure-shaping helper. It returns a message and manual command, but never inspects ownership to decide whether to delete a directory and never calls `removeProfileHome`.

- A missing primary home is reported as a failed primary start; it is not recreated.
- A spawn error, non-zero exit, timeout, or failed verification returns `ok: false`.
- Missing output URL is treated as a failed start and produces an explicit alert.
- The auxiliary manual command points `HOME` at `<profile.home>/aux-home`.
- `removeProfileHome` remains available only for explicit profile deletion.

## 8. Security and output rules

- RPC outputs never include tokens, authorization codes, raw identity fields, or backup contents.
- Captured stdout/stderr remain bounded by the existing login output cap.
- The existing start, completion, and status timeouts remain unchanged.
- The sign-in URL remains user-facing because it is required to complete the flow.

## 9. Implementation surface

- `src/plugin/dashboard-rpc.ts` replaces `profileLogin` with the four stage RPCs, adds auxiliary-home creation, and removes the destructive login-failure path.
- `src/plugin/profiles/home.ts` gains a small helper that ensures `aux-home` exists with mode `0700` and returns its path.
- `src/tui/panels.ts` drives the primary and auxiliary stages separately and renders explicit failure alerts with manual commands.
- `docs/ARCHITECTURE.md` updates the dashboard RPC list.
- Existing dashboard and TUI tests are updated for the new stage boundary.

## 10. Testing

Unit and integration-style tests cover:

- Primary start returns the captured URL and does not remove a plugin-owned home.
- Primary complete exchanges the primary code and verifies primary status.
- Auxiliary start creates `aux-home` with mode `0700`, returns the auxiliary URL, and does not remove any home.
- Auxiliary complete exchanges a distinct auxiliary code and verifies auxiliary status.
- A missing aux home is created before the auxiliary status check.
- Login failure leaves both primary and auxiliary homes intact.
- `showLogin` renders a failure alert with the manual command when a stage returns no URL.
- The TUI does not send the primary code to the auxiliary stage.

Manual acceptance on this machine:

- A fresh named profile shows the primary URL dialog.
- After primary completion, the auxiliary stage shows its own URL dialog.
- After both stages, `agy login --status` succeeds under the profile home and under `aux-home`.
- Cancelling the auxiliary stage leaves primary credentials intact.
