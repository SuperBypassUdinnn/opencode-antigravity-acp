# Antigravity ACP API Specification

**Version:** 3.0.0  
**Last Updated:** 2026-12-21  
**Status:** ACP-only reference. The plugin delegates all inference to Google's
official `agy` binary over the Agent Client Protocol (ACP) and performs zero
direct requests to Google endpoints.

## Overview

`opencode-antigravity-acp` registers the OpenCode provider `antigravity-acp`
(plugin and package id `opencode-antigravity-acp`). All model requests flow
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
| Plugin / package id | `opencode-antigravity-acp` |
| Provider id | `antigravity-acp` |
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

## Configuration schema v2

All settings live in `antigravity.json` (user or project config). Precedence:
schema defaults, user config, project config. `profiles`,
`default_profile`, and `max_profiles` are user-config only; present in a project
config they are ignored with a doctor diagnostic while other valid project keys
still apply.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `config_version` | number | `2` | Config format version. |
| `profiles` | object | `{}` | Named profile map; user-config only. |
| `default_profile` | string | `"default"` | Profile for new or unmapped sessions; user-config only. |
| `max_profiles` | integer 1-10 | `5` | Upper bound on named profiles; user-config only. |
| `acp_aux_requests` | `"agy" \| "skip"` | `"agy"` | Auxiliary request handling. |
| `acp_auto_compact_override` | string | `"85%"` | `50%`-`95%` or >=128K tokens; validated against model window. |
| `agy_path` | string | `"agy"` | agy binary path. |
| `acp_min_version` | string | `"1.5.22"` | Minimum accepted agy version. |
| `acp_sandbox` | boolean | `false` | Run with `--sandbox`. |
| `acp_idle_ms` | integer | `600000` | Idle timeout before child shutdown. |
| `acp_permission_fallback` | `"deny" \| "allow"` | `"deny"` | Default permission decision (risky when `allow`). |
| `acp_auto_approve` | boolean | `false` | Opt-in tool execution (risky when true). |
| `acp_mcp_scope` | `"managed" \| "isolated" \| "inherit" \| "custom"` | `"managed"` | agy Gemini root scope. |
| `acp_gemini_dir` | string | `""` | Gemini root for `custom` scope; never credential isolation. |
| `acp_mcp_include` | string[] | `[]` | Mirrored MCP servers to include. |
| `acp_mcp_exclude` | string[] | `[]` | Mirrored MCP servers to exclude (wins over include). |
| `acp_max_concurrent_children` | integer >= 1 | `4` | Cap on concurrent `agy acp` children. |
| `acp_thought_level` | `"low" \| "medium" \| "high" \| "xhigh"` | unset | Per-turn reasoning effort override. |
| `acp_tool_narration` | `"summary" \| "full" \| "off"` | `"summary"` | Tool narration fallback. |
| `debug` | boolean | `false` | Debug logging to plugin-owned state. |

## Tool display

When the OpenCode host exposes the tool-part capability (upstream
`anomalyco/opencode#73708`), native tool parts activate automatically and text
narration is suppressed. Otherwise `acp_tool_narration` controls transcript
narration (`summary` one line per call, `full` per status change, `off` none).
The mapping table affects display only and never forwards OpenCode tool
definitions into agy.

## Profiles

The built-in `default` profile uses the real `$HOME` and cannot be deleted.
Named profiles use plugin-managed isolated directories or validated custom
absolute paths. Each profile runs `agy` with its own `HOME`; credentials are
owned by `agy` and scoped by `$HOME`. `--gemini-dir`, `XDG_CONFIG_HOME`,
`GEMINI_HOME`, and `acp_gemini_dir` do not isolate credentials.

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
