# Troubleshooting

Solutions to common issues with the `opencode-antigravity-provider` ACP plugin. All
inference goes through Google's official `agy` binary over the Agent Client
Protocol (ACP); the plugin owns no OAuth flow, credentials, or model catalog.

## 1. Verify the agy binary

Confirm `agy` is installed and on the server host PATH:

```sh
which agy
agy --version
```

Doctor reports the resolved agy path, version, reachability, login status, and
profiles. If Doctor shows "agy missing on the server", install `agy` on the
host running `opencode serve` and sign in before continuing.

## 2. Sign in and re-authenticate

Sign in under the profile's home in a single stage:

```sh
HOME=<profile home> agy login --no-browser
```

For the built-in default profile:

```sh
agy login --no-browser
```

File-token storage is pinned for every non-builtin profile (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`),
so credentials live under `<profile home>/.gemini` and are never copied or
logged by the plugin. Re-run login on an already-signed-in profile to overwrite
existing credentials; cancelling leaves the existing login intact.

In the dashboard, open `/antigravity` (or `/ag`), go to Accounts, and choose
Re-authenticate for the same single-stage flow without a second `aux-home`
sign-in. Auxiliary connections (`title`, `generate`, fallback compaction) pass
`--cli_dir_name aux` and share the profile's single primary login while
isolating deny-all settings under
`<profile home>/.gemini/antigravity-cli/aux/settings.json`.

A failed or cancelled login never deletes the profile home; home removal
happens only on explicit account deletion.

## 3. Clear a benched profile

A profile benched by a TOS, verification, or license notice stops without
automatic retry or fallback and shows its appeal URL. Clear it only through
explicit `retry after review`:

- Dashboard: Accounts -> the benched account -> Retry after review.
- Programmatically: `ProfileHealthService.retryAfterReview(profileID)`.

Retry disposes the profile stack and clears its stale session records. Auth,
quota, and security notices do not bench, and benching one profile never
affects another.

## 4. Diagnose MCP transport

`acp_mcp_transport` controls how OpenCode MCP capabilities reach `agy`:

- `auto` (default): resolves to `bridge` when the host exposes
  `ctx.session.tool.{execute,definitions}` (fork host), and to `native` on
  stock upstream OpenCode so MCP works out of the box.
- `bridge`: all OpenCode MCP traffic goes through the single `opencode-tools`
  loopback bridge. On hosts without `ctx.session.tool` the bridge fails closed
  with `failClosedReason: "missing_session_tool"` (no native fallback).
- `native`: legacy escape hatch. `acp_home_mirror` symlinks user-level Gemini
  config assets into each derived profile root, and OpenCode MCP servers are
  mirrored into each `agy acp` session as native `mcpServers`.

Doctor reports the bridge runtime status (`transport`, `active`, `surfaces`,
`degraded`, `missingHostApis`, `failClosedReason`, mirror diagnostics, reload
failures). Use Doctor to distinguish "agy missing on the server" from client-side
issues, and to confirm which transport is active.

Explicit `acp_gemini_dir` wins for any profile; under the default `managed`
scope with empty `acp_gemini_dir`, named profiles derive
`--gemini-dir <profile.home>/.gemini`.

## 5. Read the Doctor report

Open `/antigravity` (or `/ag`) and open Doctor. The report aggregates read-only
state on demand: active account (cached email, falling back to short account ID),
config diagnostics, stale session mappings, benched profiles with appeal URLs,
legacy backups, tool-part mode, deid state, and tool-exposure state. Long
reports paginate with explicit page actions; `ctrl+r` refreshes. No secrets
appear in the report.

## 6. Zero-account empty state

When no accounts are configured, `antigravity-provider` models are hidden and every
model request is refused locally with `NO_ACCOUNT_ERROR_MESSAGE` without
spawning `agy acp`. Add an account through Accounts (step 2) and retry.

## Still stuck?

Open an issue on
[GitHub](https://github.com/SuperBypassUdinnn/opencode-antigravity-provider/issues)
with the Doctor output, `opencode --version`, `agy --version`, and the OpenCode
version you are running.
