# Settings Reference

All settings live in the `antigravity.json` user or project config file. The
setting registry (`src/plugin/config/registry.ts`) is the single source for
this table, the Zod schema, the defaults, and `assets/antigravity.schema.json`.

Precedence (lowest to highest): schema defaults, user config, project config.
`accounts`, `default_account`, and `acp_home_mirror` are user-config only: if present
in a project config they are ignored and reported by doctor. Other valid project
keys still apply, and project configs are never auto-written by the plugin.

Keys marked `risky` change security-sensitive behavior and require explicit
confirmation before saving in the settings editor.

| Key | Default | Channel | Applies | Status | Since | Scope | Risk | Description |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `config_version` | `3` | dashboard | dashboard | verified | 1.6.0 | both | - | Config file format version. Literal 3; v2 inputs are projected in memory on load and migrated explicitly with backup. Written by explicit save or migration only; not editable as a dashboard setting. |
| `accounts` | `{}` | dashboard | dashboard | verified | 1.6.0 | user | - | Account map of opaque account id to { home: string }. Accepts lowercase UUIDv4 ids and legacy slugs matching ^[a-z0-9][a-z0-9_-]{0,31}$; default is reserved. User-config only. |
| `default_account` | `""` | dashboard | dashboard | verified | 1.6.0 | user | - | Account id used for new or unmapped sessions. Empty string when no accounts are configured; otherwise references a key in accounts. User-config only. |
| `acp_aux_requests` | `"agy"` | acp-config | spawn | verified | 1.6.0 | both | - | How auxiliary OpenCode requests (title, compaction, generate) are handled: agy routes them through isolated agy ACP sessions; skip fails them locally without spawning agy. |
| `acp_compaction_strategy` | `"in-place"` | acp-config | turn | verified | 1.6.4 | both | - | Where eligible compaction requests run: in-place reuses the warm loaded primary agy session with three-layer tool-free gating and automatic aux fallback; aux always uses the isolated auxiliary child. Ignored when acp_aux_requests is skip. |
| `agy_path` | `"agy"` | spawn-flag | spawn | verified | 1.6.0 | both | - | Executable name in PATH (default: agy) or absolute path to the agy binary used for all agy subprocesses. |
| `acp_min_version` | `"1.5.22"` | spawn-flag | spawn | verified | 1.5.22 | both | - | Minimum agy protocol version accepted by the presence probe; models are hidden when agy reports an older version. |
| `acp_sandbox` | `false` | spawn-flag | spawn | verified | 1.6.0 | both | - | Pass --sandbox to agy: run tools in a sandbox with terminal restrictions enabled. |
| `acp_idle_ms` | `600000` | spawn-flag | spawn | verified | 1.6.0 | both | - | Idle timeout in milliseconds before the ACP transport session is closed. Positive integer. |
| `acp_permission_fallback` | `"deny"` | acp-config | turn | verified | 1.6.0 | both | risky | Default permission decision when the ACP transport cannot determine the user's intent: deny blocks, allow proceeds. Risky when allow. |
| `acp_auto_approve` | `false` | spawn-flag | spawn | verified | 1.6.0 | both | risky | Opt-in tool execution for the ACP transport: agy is spawned with --dangerously-skip-permissions. Risky when true. |
| `acp_mcp_scope` | `"managed"` | spawn-flag | spawn | verified | 1.6.0 | both | - | Scope of the agy child's Gemini root: managed (persistent shared directory), isolated (temporary per connection), inherit (the user's own root), or custom (acp_gemini_dir). |
| `acp_mcp_transport` | `"auto"` | acp-config | spawn | verified | 1.6.5 | both | - | MCP transport mode. auto (default) resolves to bridge on OpenCode hosts that expose the session tool API, or to native on stock upstream OpenCode. bridge routes OpenCode MCP tools, resources, and prompts only through the opencode-tools loopback bridge, ignores the config/mcp_config.json entry in acp_home_mirror, and suppresses ACP native mcpServers; native keeps the legacy home mirror and ACP mcpServers behavior as an escape hatch. |
| `acp_gemini_dir` | `""` | spawn-flag | spawn | verified | 1.6.0 | both | - | Gemini/agy settings directory used when acp_mcp_scope is custom, passed to agy acp --gemini-dir unchanged. On agy 1.6.4 with file-token storage pinned, --gemini-dir redirects credential lookup as well as state, isolating named profiles without rewriting HOME; login/quota commands still use the profile HOME. |
| `acp_home_mirror` | `["config/skills.json","config/mcp_config.json"]` | spawn-flag | spawn | verified | 1.6.4 | user | - | Relative paths mirrored via symlink from the real user .gemini directory into each derived profile root so edits take effect immediately; writes by agy through a mirrored link modify the original user file. Empty array disables mirroring; credential and state paths are always rejected. User-config only. |
| `acp_mcp_include` | `[]` | spawn-flag | spawn | verified | 1.6.0 | both | - | MCP server names included when mirroring OpenCode MCP servers into agy sessions. An empty list includes every enabled server. |
| `acp_mcp_exclude` | `[]` | spawn-flag | spawn | verified | 1.6.0 | both | - | MCP server names excluded from the mirrored catalog. Exclude always wins over include. |
| `acp_max_concurrent_children` | `4` | spawn-flag | spawn | verified | 1.6.0 | both | - | Maximum concurrent agy acp child processes across all host locations. Requests beyond the cap wait FIFO; they are never failed fast. |
| `acp_thought_level` | `undefined` | acp-config | turn | verified | 1.6.0 | both | - | Reasoning effort applied to an agy ACP session when the request carries no variant tier: low, medium, high, or xhigh. Unset leaves agy's default. |
| `acp_tool_narration` | `"summary"` | acp-config | turn | verified | 1.6.0 | both | - | How agy tool calls are narrated into the transcript: summary (one line per call), full (per status change), or off. Fallback while native tool parts are unavailable. |
| `acp_deid_integration` | `true` | acp-config | turn | verified | 1.6.3 | both | - | Deid integration: auto-activates when a deid vault is detected; set false to skip deid activation entirely. |
| `acp_deid_mode` | `"partial"` | acp-config | turn | verified | 1.6.3 | both | - | Deid delivery mode: partial (best-effort, default) or strict. strict enables fail-closed activation with static shim deny rules and host-side inbound scanning; the hooks adapter requires a persistent gemini root (managed default via acp_mcp_scope managed, or custom acp_gemini_dir). |
| `acp_deid_strict_media_extensions` | `["png","jpg","jpeg","gif","webp","bmp","svg","heic","so","dylib","dll","exe","bin","wasm","pdf","zip","7z","gz","tar"]` | acp-config | turn | verified | 1.6.3 | both | - | Strict-mode media deny list (deid): file extensions (case-insensitive) whose path-argument tool calls are denied inside agy. Defaults to the built-in list; a set value replaces it; an empty list disables media deny. Only read in acp_deid_mode=strict; baked into the shim env at provisioning. |
| `acp_deid_strict_deny_tools` | `[]` | acp-config | turn | verified | 1.6.3 | both | - | Strict-mode force-deny list (deid): agy built-in or MCP tool names always denied in strict mode, added on top of the built-in exfil rules. Built-in rules cannot be disabled. Baked into the shim env at provisioning. |
| `acp_tool_expose` | `false` | acp-config | turn | verified | 1.6.3 | both | - | Opt-in bridge of allowlisted OpenCode-owned tools and capabilities as MCP tools for agy. Default off; empty allowlist exposes nothing. Entries support exact names, <namespace>:* wildcards, and presets (preset:coding, preset:gui, preset:v1); a non-overridable built-in denylist always blocks core built-in and loop tools. Calls are permission-gated through the existing gateway. Auxiliary sessions never see bridged tools. |
| `acp_tool_expose_allowlist` | `[]` | acp-config | turn | verified | 1.6.3 | both | - | Allowlist of OpenCode-owned tool and capability entries bridged as MCP tools for agy when acp_tool_expose is on. Supports exact tool ids/names, <namespace>:* wildcards, and presets (preset:coding, preset:gui, preset:v1). A non-overridable built-in denylist always blocks core built-in and loop tools (read, write, edit, patch, grep, glob, question, todowrite, execute, file_diff, cancel). Empty allowlist exposes nothing; uninstalled entries are ignored silently. Calls are permission-gated through the existing gateway. Auxiliary sessions never see bridged tools. |
| `acp_native_subagent_guard` | `true` | acp-config | turn | verified | 1.6.4 | both | - | Deny agy native invoke_subagent through the policy-enforcer PreToolUse hook while Mode A is active (acp_tool_expose on and OpenCode subagent bridged). Default true; set false to disable the guard. Mode B is always pass-through. |
| `acp_native_subagent_allowlist` | `[]` | acp-config | turn | verified | 1.6.4 | both | - | OpenCode session IDs permitted to call agy native invoke_subagent in Mode A despite acp_native_subagent_guard. The exemption applies only to the conversation mapped to the listed OpenCode session and is never inherited by bridged child or shadow conversations. |
| `acp_native_shell_guard` | `true` | acp-config | turn | verified | 1.6.4 | both | - | Deny agy native run_command through the policy-enforcer PreToolUse hook while Mode A shell bridge is active (acp_tool_expose on and shell bridged). Default true; set false to disable the guard. |
| `acp_native_shell_allowlist` | `[]` | acp-config | turn | verified | 1.6.4 | both | - | OpenCode session IDs permitted to call agy native run_command despite acp_native_shell_guard. The exemption applies only to the conversation mapped to the listed OpenCode session and is never inherited by bridged child or shadow conversations. |
| `acp_subagent_shadow_sessions` | `true` | acp-config | turn | verified | 1.6.4 | both | - | Mirror agy invoke_subagent tool calls into read-only shadow OpenCode child sessions (metadata source subagent) and correlate the child conversation id and final report through the provisioned subagent-reporter hook bundle. Set false to disable shadow sessions and reporter provisioning. |
| `acp_revert_checkpoints` | `5` | acp-config | turn | verified | 1.6.4 | both | - | Maximum frozen user-turn agy session checkpoints retained per primary session via proactive session/fork so reverts keep full context occupancy without replayFresh. Set 0 to disable proactive checkpointing and rely on replayFresh only. |
| `acp_revert_max_forks_per_process` | `24` | acp-config | turn | verified | 1.6.4 | both | - | Recycle the idle primary agy acp child once this many proactive session/fork calls have been issued on that process, bounding agy 1.6.4 SQLite FD and RSS retention across forks. |
| `acp_revert_prune_on_recycle` | `false` | acp-config | turn | verified | 1.6.4 | both | - | Opt-in cleanup: after closing or recycling the idle primary agy child, unlink conversation .db/-wal/-shm files for expired or abandoned revert checkpoints. Fail-open; disabled by default to stay strictly inside ACP RPC boundaries. |
| `acp_footer_show_email` | `true` | dashboard | dashboard | verified | 1.6.4 | both | - | Show the active account identity in the OpenCode footer badge (full email at 96+ columns, local-part below 96 columns, compact id fallback when unavailable). Applies live without restarting agy. |
| `acp_footer_show_quota` | `true` | dashboard | dashboard | verified | 1.6.4 | both | - | Show active-model-group quota remaining percentages (5h and 1w) in the OpenCode footer when terminal width is at least 72 columns. Applies live without restarting agy. |
| `debug` | `false` | dashboard | dashboard | verified | 1.6.0 | both | - | Enable debug logging to plugin-owned state. No secrets are logged. |

## Obsolete keys
Every native key removed in v2 and every profile-era key retired in v3
(account rotation and selection, quota thresholds, signature cache, retries,
thinking and recovery, payload sanitization, native envelopes, automatic
updates, custom log directories, profile cap, built-in slot name, and the
separate footer profile toggle) is obsolete. They are not silently written
back on ordinary v3 saves and are not advertised in this table.

