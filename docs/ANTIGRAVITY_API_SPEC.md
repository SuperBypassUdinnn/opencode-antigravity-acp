# Antigravity ACP API Specification

**Version:** 0.1.0  
**Last Updated:** 2026-12-30
**Status:** ACP-only reference. The plugin delegates all inference to Google's
official `agy` binary over the Agent Client Protocol (ACP) and performs zero
direct requests to Google endpoints.

## Overview

`opencode-antigravity-provider` registers the OpenCode provider `antigravity-provider`
(plugin and package id `opencode-antigravity-provider`). All model requests flow
through `agy acp`. Credentials, token refresh, model catalog, tools, and the
conversation loop belong to `agy`; the plugin only transports requests and
presents the OpenCode-facing surface.

The native Antigravity Hub API (`daily-cloudcode-pa.googleapis.com`), OAuth flow,
request/response envelope, `google_search` grounding, account rotation, and
native provider registration are removed. There is no silent fallback to a
native provider, another OpenCode provider, or another profile.

## Provider surface

| Item | Value |
|------|-------|
| Plugin / package id | `opencode-antigravity-provider` |
| Provider id | `antigravity-provider` |
| Config file | `antigravity.json` |
| Commands | `/antigravity`, `/ag` |
| Entry point | `index.ts` (`AntigravityV2Plugin`) |

The provider is always registered. Models are advertised only when the `agy` CLI
resolves on `PATH` (or `agy_path`) and reports a version at or above
`acp_min_version` (default `1.5.22`). When `agy` is missing or outdated, the
provider is registered with no models. The presence probe runs at most once per
process and is invalidated when the binary's modification time changes.

## Model request

A model request is an OpenCode `model.request` call carrying the
`x-opencode-session-id` header. The `ProfileRequestRouter` binds the session to
a profile and dispatches to that profile's ACP stack. The OpenCode-selected model
is applied to the agy session via `session/set_model` after every establishment
(fresh, respawn, fork, replay-fresh); a base family id and an advertised variant
tier compose into agy's tiered wire id (`gemini-4-neon` + `high` becomes
`gemini-4-neon-high`), with the base id kept as the fallback. The
`x-opencode-model-variant` header carries the selected variant (authoritative);
the request body's thinking config is the fallback. An unknown variant id is
ignored and never sent to agy. A turn that carried both `systemPrompt.append`
and mirrored MCP servers and fails with `RESOURCE_EXHAUSTED`/429 before any
update reaches the sink degrades once to an append-free session for that key
and retries transparently.

## Model catalog

`ACP_STATIC_CATALOG` keeps only ids verified against the agy 1.6.0 wire/binary,
including the `gemini-helium-*` family, and retains the orchestrator models
(`gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`) visible by default;
`gemini-pro-orchestrator-argon` is dropped. `acpModelLimits(modelId,
compactionPlan)` advertises `plan.advertisedWindow` from ACP-owned base context
windows.

## Configuration schema v3

All settings live in `antigravity.json` (user or project config). Precedence:
schema defaults, user config, project config. `accounts` and `default_account`
are user-config only; present in a project config they are ignored with a doctor
diagnostic while other valid project keys still apply. There is no saved-account
cap; `acp_max_concurrent_children` bounds concurrent `agy acp` children instead.

Retired keys: `max_profiles`, `builtin_profile_name`, `acp_footer_show_profile`,
and `acp_auto_compact_override` (reported as legacy-key diagnostics on load,
dropped on save/migrate).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `config_version` | number | `3` | Config format version. Literal 3; v2 inputs are projected in memory on load and migrated explicitly with backup. |
| `accounts` | object | `{}` | Named account map of opaque account id to { home: string }; user-config only. |
| `default_account` | string | `""` | Account id for new or unmapped sessions; empty when zero accounts exist; user-config only. |
| `acp_aux_requests` | `"agy" \| "skip"` | `"agy"` | Auxiliary request handling. |
| `agy_path` | string | `"agy"` | agy binary path. |
| `acp_min_version` | string | `"1.5.22"` | Minimum accepted agy version. |
| `acp_sandbox` | boolean | `false` | Run with `--sandbox`. |
| `acp_idle_ms` | integer | `600000` | Idle timeout before child shutdown. |
| `acp_permission_fallback` | `"deny" \| "allow"` | `"deny"` | Default permission decision (risky when `allow`). |
| `acp_auto_approve` | boolean | `false` | Opt-in tool execution (risky when true). |
| `acp_mcp_scope` | `"managed" \| "isolated" \| "inherit" \| "custom"` | `"managed"` | agy Gemini root scope. |
| `acp_gemini_dir` | string | `""` | Gemini root for `custom` scope. On agy 1.6.4 with file-token storage pinned, `--gemini-dir` redirects credential lookup as well as state; login/quota commands still use the profile HOME. |
| `acp_mcp_include` | string[] | `[]` | Mirrored MCP servers to include. |
| `acp_mcp_exclude` | string[] | `[]` | Mirrored MCP servers to exclude (wins over include). |
| `acp_max_concurrent_children` | integer >= 1 | `4` | Cap on concurrent `agy acp` children. |
| `acp_thought_level` | `"low" \| "medium" \| "high" \| "xhigh"` | unset | Per-turn reasoning effort override. |
| `acp_tool_narration` | `"summary" \| "full" \| "off"` | `"summary"` | Tool narration fallback. |
| `acp_native_subagent_guard` | boolean | `true` | Deny agy native `invoke_subagent` via the policy-enforcer PreToolUse hook while Mode A is active; Mode B is pass-through. |
| `acp_native_subagent_allowlist` | string[] | `[]` | OpenCode session IDs exempt from the Mode A native subagent guard; applies only to the conversation mapped to the listed session, never inherited by child/shadow conversations. |
| `debug` | boolean | `false` | Debug logging to plugin-owned state. |

## Tool display

When the OpenCode host exposes the tool-part capability (upstream
`anomalyco/opencode#73708`), native tool parts activate automatically and text
narration is suppressed. Otherwise `acp_tool_narration` controls transcript
narration (`summary` one line per call, `full` per status change, `off` none).
The mapping table affects display only and never forwards OpenCode tool
definitions into agy.

## Mode A native subagent guard

When the tool-exposure bridge is active and `subagent` is exposed (Mode A), the
plugin provisions the shared `policy-enforcer` agy hook bundle and writes atomic
per-gemini-root state at
`<gemini root>/antigravity-cli/plugin_data/policy-enforcer/state.json` (mode
`0600`). The hook denies native `invoke_subagent` (`self` and writer roles) in
every Mode A conversation, including bridged child and shadow conversations,
with a reason that names `acp_native_subagent_allowlist`,
`acp_native_subagent_guard`, and the mapped OpenCode session ID, and directs the
model to
`call_mcp_tool(ServerName="opencode-tools", ToolName="subagent", Arguments={ agent, description, prompt, sessionID? })`.
`acp_native_subagent_allowlist` exempts only the conversation mapped to a listed
OpenCode session and is never inherited by bridged children. Mode B, other
tools, and `acp_native_subagent_guard: false` pass through with `{}`. Missing or
corrupt state and hook errors fail open with `{}` and log synchronously to the
size-capped `policy.log` beside the state file. Separate agy bundles execute in
lexicographic order (`deid-adapter` before `policy-enforcer`) and a deny always
wins.

## Profiles

The built-in `default` profile uses the real `$HOME` and cannot be deleted.
Named profiles use plugin-managed isolated directories or validated custom
absolute paths, with credentials, conversations, and plugin state under
`<profile home>/.gemini`. Auth/login/quota commands run with
`HOME=<profile home>` and pinned file-token storage. ACP runtime children keep
the real user `HOME` so `~` and shared caches resolve normally, pin
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, and pass
`--gemini-dir <profile home>/.gemini` (on agy 1.6.4 this redirects credential
lookup as well as state). An explicit `acp_gemini_dir` wins; the builtin
`default` keeps its configured scope and OS keyring login.

## Notices and benching

TOS, verification, and license notices bench the profile immediately, stop
without automatic retry or fallback, show the appeal URL, and clear only through
explicit `retry after review`. Auth, quota, and security notices do not bench.

## Quota

`agy usage --json` runs on demand per profile, caches for exactly 60 seconds,
never polls in the background, and never switches profiles automatically.

## Legacy and migration

Legacy `antigravity-accounts.json` is deleted only after a verified `0600`
backup and valid effective config. Explicit migration writes user config only,
creates a backup, and never writes the project file. OpenCode auth records and
the user's real-home `agy` credential files are untouched.
