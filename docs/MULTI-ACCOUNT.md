# Multi-Account (Config v3)

Accounts are configured in `antigravity.json` (user or project config) and are
isolated per profile. Each account owns its credentials through `agy` under its
own profile home, and sessions bind to accounts through OpenCode's session id.
The `/antigravity` (or `/ag`) dashboard exposes Accounts, quota, settings,
doctor, and migrate areas.

## Isolated homes

Every named account runs under its own plugin-managed directory in the plugin
state dir, or under a validated custom absolute path. Account ids match
`^[a-z0-9][a-z0-9_-]{0,31}$`; `default` is reserved. There is no saved-account
cap; `acp_max_concurrent_children` (default 4) bounds concurrent `agy acp`
children instead.

The built-in `default` account uses the real user `$HOME` and cannot be deleted.
Credentials, token state, conversations, and plugin state stay under
`<profile home>/.gemini` and are owned by `agy`. Login, status, and logout run
with `HOME=<profile home>` and file-token storage pinned
(`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`), so each account signs in and stores
its token under its own home. Derived ACP runtime children keep the real user
`HOME` so shell tools resolve `~`, `$HOME`, and shared caches normally, while
`--gemini-dir <profile home>/.gemini` isolates credentials per account.

Two accounts never share credentials, runtime children, conversation mapping,
health state, or auxiliary sessions. There is no credential pooling across users
or profiles: one set of per-user credentials per server instance.

## Per-session bindings

`ProfileRequestRouter.fetch` reads `x-opencode-session-id`, binds an unmapped
session to `default_account`, and dispatches to that account's lazy ACP stack
only. Bindings persist in `ctx.storage` under
`acp/session/<namespace>/<keyID>`. Subagents inherit their ancestor session's
bound account (cycle-guarded, max depth 8). Requests without a session header
land on the builtin default without persisting a binding.

When zero accounts are configured, all `antigravity-provider` models are hidden and
the router refuses requests locally (`NO_ACCOUNT_ERROR_MESSAGE`) without
spawning `agy acp` or creating directories. This is the zero-account empty
state: add an account through Accounts, then retry.

## default_account

`default_account` and `accounts` are user-config only. Present in a project
config they are ignored with a doctor diagnostic while other valid project keys
still apply. The first account added is auto-set as `default_account` when none
exists. Deleting the current `default_account` or an account with a live
runtime or turn is blocked; account deletion clears dormant session bindings
only after deletion succeeds.

## Bench isolation

A profile benched by a TOS, verification, or license notice stops without
automatic retry or fallback, shows its appeal URL, and clears only through
explicit `retry after review` (dashboard Accounts action, or
`ProfileHealthService.retryAfterReview`). Auth, quota, and security notices do
not bench. Benching one profile never affects another.

## Accounts workflow

Open `/antigravity` (alias `/ag`) and open Accounts to:

- Add an account: `accountAddStart` spawns `agy login --no-browser` inside a
  staging directory, then `accountAddComplete` promotes it to
  `<profilesDir>/<uuid>`. Duplicate emails atomically swap tokens into the
  existing account home while preserving its ID, session bindings, and bench.
- Select, set default, enable, or disable accounts. Disabled accounts are
  skipped during routine quota checks.
- Re-authenticate an existing account with `force: true` overwrite and stack
  disposal.
- Delete an account (blocked when it is the default or has a live runtime or
  turn).
- Retry after review to clear a benched profile.

Quota runs `agy usage --json` on demand per profile, caches for exactly 60
seconds, never polls in the background, and never switches profiles
automatically. Refresh uses `force: true`.
