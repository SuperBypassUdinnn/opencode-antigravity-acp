# opencode-antigravity-acp

ACP-only Google Antigravity provider for OpenCode: profile-isolated `agy` inference,
quota, and profile dashboard over the Agent Client Protocol (ACP).

The plugin has a single inference path through Google's official `agy` binary over
ACP. Credentials, token refresh, model catalog, tools, and the conversation loop
belong to `agy`. The native fetch interceptor, OAuth flow, request transformation,
account rotation, and `google_search` are removed.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## Install

Requires OpenCode **2.1.2+** and Node.js **20+**, plus the `agy` CLI on the server
host.

Add the plugin to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-antigravity-acp@3.0.0"]
}
```

The local package and plugin id is `opencode-antigravity-acp`; the provider id,
config filename, and commands stay unchanged (`antigravity-acp`,
`antigravity.json`, `/antigravity`, `/ag`).

For a local checkout, run `npm ci && npm run build` and replace the package name
above with the checkout's absolute path.

Sign in through `agy` under the profile's home:

```sh
agy login
```

or for a named profile:

```sh
HOME=<profile home> agy login --no-browser
```

Then select an `antigravity-acp/*` model in the model picker, for example
`antigravity-acp/gemini-4-neon`.

## Credential ownership and $HOME scoping

Credentials are owned by `agy` and scoped by `$HOME`. Each profile runs `agy` with
its own `HOME`, so two profiles never share credential state, runtime children,
conversation mapping, health state, or auxiliary sessions. `--gemini-dir`,
`XDG_CONFIG_HOME`, `GEMINI_HOME`, and `acp_gemini_dir` do **not** isolate
credentials; never describe `--gemini-dir` as credential isolation. There is no
credential pooling across users or profiles: one set of per-user credentials per
server instance. Unless `acp_gemini_dir` is explicitly set, a named profile runs
`agy` with `mcpScope` inherit (no `--gemini-dir`), so agy resolves state and
credentials under the named profile's own `$HOME`; the built-in `default` profile
keeps its configured scope (managed default).

The plugin never copies, exports, imports, or pools credentials, never logs tokens
or account identifiers, and never writes backup contents to logs. Backups are mode
`0600` in a `0700` directory.

## Profiles and isolated homes

The built-in profile `default` uses the real user `$HOME` and cannot be deleted.
Named profiles use plugin-managed directories under the plugin state dir, or
validated custom absolute paths. Profile ids match `^[a-z0-9][a-z0-9_-]{0,31}$`;
`default` is reserved. Named profiles count toward `max_profiles` (default 5,
range 1-10); `default` is not counted.

Dotfile linking writes only exact regular files from the S1-approved allowlist
(empty when S1 approved none), skips missing sources, rejects excluded credential
paths and paths that escape through symlinks, and never follows symlinks when
removing a profile home. Writes through a dotfile link reach the real user file.

OpenCode auth records and the user's real-home `agy` credential files are never
modified.

## Config v2: provenance, user-only keys, backups

All settings live in `antigravity.json` (user or project config). Precedence is
schema defaults, then user config, then project config. `profiles`,
`default_profile`, and `max_profiles` are user-config only: present in a project
config they are ignored with a doctor diagnostic while other valid project keys
still apply. Project configs are never auto-written by the plugin.

The dashboard writes user config only and treats project config as read-only
effective overrides. Explicit writes create a `0600` backup in a `0700`
`legacy-backups/` directory before replacing the file; obsolete native keys are
dropped and unknown keys are preserved. Load never auto-rewrites any file.

Keys marked `risky` (`acp_auto_approve`, `acp_permission_fallback` set to unsafe
values) require explicit confirmation before saving in the settings editor.

## Privacy notice

The plugin logs no tokens, account identifiers, credential backup contents, or raw
login identity. Doctor reports and settings views contain only validation reasons,
paths, and URLs. Profile credentials stay owned by `agy` and scoped by `$HOME`.

## Dashboard, quota, login, and bench workflow

Open `/antigravity` (or `/ag`) in OpenCode to reach the routed dashboard: a
menu page with a vertical select over the six areas (status, profiles, quota,
settings, doctor, migrate). Choosing an area navigates to its own page;
`Esc` returns to the menu, and every page lists its key actions in the footer
(`r` retry/refresh, `n` new profile, `p` manage profile, `e` edit key, `m`
migrate). A compact one-line status (profile, login, bench) is appended to the
prompt footer slot.

- **Status**: session profile, global default, runtime, login, and bench state.
- **Profiles**: create, list, select, set default, login, retry after review, and
  delete. Deleting the current `default_profile` or a profile with a live runtime
  or turn is blocked. Profile deletion clears dormant session bindings only after
  deletion succeeds.
- **Quota**: `agy usage --json` runs on demand per profile, caches for exactly
  60 seconds, never polls in the background, and never switches profiles
  automatically. Refresh uses `force: true`. Rows mirror the `agy usage`
  shape: the `Gemini Models` and `Claude and GPT models` groups, each with
  their weekly and 5h tiers, remaining percent, and local reset time.
- **Settings**: list and save registry keys; risky saves require confirmation and
  display the concrete security consequence.
- **Doctor**: config diagnostics, stale session mappings, benched profiles with
  appeal URLs, legacy backups, and tool-part mode. No secrets appear in the report.
- **Migrate**: explicit v2 migration write that creates a backup and reports
  removed and preserved keys; refuses on invalid JSON and never writes the project
  file.

Login runs the interactive `agy login --no-browser` flow under the profile
environment with bounded output capture, sign-in URL extraction, pasted-code
completion, and `agy login --status` verification before the profile is committed.
An uncommitted profile directory is removed on failure or cancel. The manual
command `HOME=<profile home> agy login --no-browser` remains the degraded fallback.

A profile benched by a TOS, verification, or license notice stops without automatic
retry or fallback, shows the appeal URL, and clears only through explicit
`retry after review`. Benching one profile never affects another.

## Compaction override bounds and S3 effective fallback

`acp_auto_compact_override` accepts integer `50%` through `95%`, or absolute
integer tokens (optional `K`/`M` suffix) of at least 128K (131072), default `85%`.
The value is validated against the selected model's effective window; an
out-of-window absolute value falls back to `85%` for that model and a doctor
diagnostic is recorded. The advertised context window and the agy threshold are
derived from one calculation so `triggerTokens <= advertisedWindow <= modelWindow`.
Per S3 measurements, when an override is ineffective no `AGY_CLI_AUTO_COMPACT_OVERRIDE`
env is sent and compaction triggers no later than the measured agy threshold minus
margin.

## Adopted hardening patterns (spec 7.1.1)

- Sessions commit only the delivered prefix on establishment (fork, replay,
  respawned load); the current user message commits only in post-prompt
  bookkeeping on success, and any prompt failure leaves the mapping unchanged or
  invalidated, never advanced.
- Single-use permission replies (`allow_once`/`reject_only`) are selected;
  `allow_always`/`reject_always` are never selected, and a decision with no
  single-use option resolves to cancellation.
- Tool-call target changes during a pending permission fail closed: the permission
  is answered `cancelled` and the tool part fails.
- ACP connection initialize plus session creation is bounded by an abortable
  60-second cap; a single ndjson message larger than 16 MB is a fatal protocol
  violation.
- Upstream quota/permission/license errors trip the bench/cooldown on first
  occurrence: fail fast, no retry loop, no automatic replay after restart.
- Auxiliary `title`, `compaction`, and `generate` requests run in isolated agy ACP
  sessions per function, execute no tools, and fail locally without provider or
  profile fallback when `acp_aux_requests` is `skip`.
- **S8 result:** `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` is pinned in the
  non-default-HOME profile environment only (verified file-path token storage with
  a desktop keyring present). Default-HOME sessions are unchanged.

## Remote and headless deployment (spec 7.4)

Install `agy` on the server host and log in headlessly through the dashboard. The
server host runs provider registration, ACP children, profiles, and the dashboard
RPC; the client renders the TUI panel. Doctor reports server-host agy state
explicitly (resolved path, version, login status, profiles) so a remote client can
distinguish "agy missing on the server" from client-side issues. Remote deployment
is supported-but-unverified until spike S9 evidence exists, and is documented as
such in `docs/COMPATIBILITY.md`.

## Tool display compatibility

Native tool parts activate automatically when the OpenCode host exposes the
tool-part capability (upstream `anomalyco/opencode#73708`, OPEN, no release
dependency); text narration (`acp_tool_narration`: `summary`/`full`/`off`) is the
fallback when the capability is absent. The mapping table affects display only and
never forwards OpenCode tool definitions into agy. See `docs/COMPATIBILITY.md` for
the compatibility matrix.

## npm name caveat

The npm name `opencode-antigravity-acp` is taken by an unrelated plugin. The local
package/plugin id is kept; a scoped publish name is a future decision only if
publishing is ever instructed. The two plugins must not be installed together
(same provider id and command surface).

## Rollback

Rollback is via the old npm package (`opencode-antigravity-auth`), which remains
installable as the rollback path. The new major release has no runtime fallback to
its native path.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Full acceptance (requires `agy` and OpenCode on this machine):

```sh
python3 scripts/verify_pipeline.py
npx tsx script/test-agy-only-e2e.ts
node script/test-acp-integration.mjs
```
