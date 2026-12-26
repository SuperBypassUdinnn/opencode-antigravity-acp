# Settings Reference

All settings live in the `antigravity.json` user or project config file. The
setting registry (`src/plugin/config/registry.ts`) is the single source for
this table, the Zod schema, the defaults, and `assets/antigravity.schema.json`.

Precedence (lowest to highest): schema defaults, user config, project config.
`profiles`, `default_profile`, and `max_profiles` are user-config only: if present
in a project config they are ignored and reported by doctor. Other valid project
keys still apply, and project configs are never auto-written by the plugin.

Keys marked `risky` change security-sensitive behavior and require explicit
confirmation before saving in the settings editor.

| Key | Default | Channel | Applies | Status | Since | Scope | Risk | Description |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `config_version` | `2` | dashboard | dashboard | verified | 1.6.0 | both | - | Config file format version. Literal 2; absence marks legacy input, not an error by itself. Written by explicit save or migration only; not editable as a dashboard setting. |
| `profiles` | `{}` | dashboard | dashboard | verified | 1.6.0 | user | - | Named profile map of profile id to { home: string }. Profile ids match ^[a-z0-9][a-z0-9_-]{0,31}$; default is reserved. User-config only. |
| `default_profile` | `"default"` | dashboard | dashboard | verified | 1.6.0 | user | - | Profile id used for new or unmapped sessions. Must be default or an existing named profile id. User-config only. |
| `max_profiles` | `5` | dashboard | dashboard | verified | 1.6.0 | user | - | Upper bound on named profiles. Integer from 1 to 10; counts named profiles only, excluding the built-in default. User-config only. |
| `acp_aux_requests` | `"agy"` | acp-config | spawn | verified | 1.6.0 | both | - | How auxiliary OpenCode requests (title, compaction, generate) are handled: agy routes them through isolated agy ACP sessions; skip fails them locally without spawning agy. |
| `acp_auto_compact_override` | `"85%"` | spawn-env | spawn | verified | 1.6.0 | both | - | Compaction threshold sent to agy as AGY_CLI_AUTO_COMPACT_OVERRIDE. Integer percentage 50% through 95%, or absolute integer tokens (optional K or M suffix) of at least 128K (131072). Out-of-window values fall back to 85% at model selection. |
| `agy_path` | `"agy"` | spawn-flag | spawn | verified | 1.6.0 | both | - | Executable name or path of the agy binary used for all agy subprocesses. |
| `acp_min_version` | `"1.5.22"` | spawn-flag | spawn | verified | 1.5.22 | both | - | Minimum agy protocol version accepted by the presence probe; models are hidden when agy reports an older version. |
| `acp_sandbox` | `false` | spawn-flag | spawn | verified | 1.6.0 | both | - | Pass --sandbox to agy: run tools in a sandbox with terminal restrictions enabled. |
| `acp_idle_ms` | `600000` | spawn-flag | spawn | verified | 1.6.0 | both | - | Idle timeout in milliseconds before the ACP transport session is closed. Positive integer. |
| `acp_permission_fallback` | `"deny"` | acp-config | turn | verified | 1.6.0 | both | risky | Default permission decision when the ACP transport cannot determine the user's intent: deny blocks, allow proceeds. Risky when allow. |
| `acp_auto_approve` | `false` | spawn-flag | spawn | verified | 1.6.0 | both | risky | Opt-in tool execution for the ACP transport: agy is spawned with --dangerously-skip-permissions. Risky when true. |
| `acp_mcp_scope` | `"managed"` | spawn-flag | spawn | verified | 1.6.0 | both | - | Scope of the agy child's Gemini root: managed (persistent shared directory), isolated (temporary per connection), inherit (the user's own root), or custom (acp_gemini_dir). |
| `acp_gemini_dir` | `""` | spawn-flag | spawn | verified | 1.6.0 | both | - | Gemini/agy settings directory used when acp_mcp_scope is custom, passed to agy acp --gemini-dir unchanged. Never credential isolation. |
| `acp_mcp_include` | `[]` | spawn-flag | spawn | verified | 1.6.0 | both | - | MCP server names included when mirroring OpenCode MCP servers into agy sessions. An empty list includes every enabled server. |
| `acp_mcp_exclude` | `[]` | spawn-flag | spawn | verified | 1.6.0 | both | - | MCP server names excluded from the mirrored catalog. Exclude always wins over include. |
| `acp_max_concurrent_children` | `4` | spawn-flag | spawn | verified | 1.6.0 | both | - | Maximum concurrent agy acp child processes across all host locations. Requests beyond the cap wait FIFO; they are never failed fast. |
| `acp_thought_level` | `undefined` | acp-config | turn | verified | 1.6.0 | both | - | Reasoning effort applied to an agy ACP session when the request carries no variant tier: low, medium, high, or xhigh. Unset leaves agy's default. |
| `acp_tool_narration` | `"summary"` | acp-config | turn | verified | 1.6.0 | both | - | How agy tool calls are narrated into the transcript: summary (one line per call), full (per status change), or off. Fallback while native tool parts are unavailable. |
| `acp_deid_integration` | `true` | acp-config | turn | verified | 1.6.3 | both | - | Deid integration: auto-activates when a deid vault is detected. Task 7 activation wiring reads this key; set false to skip deid activation entirely. |
| `acp_deid_mode` | `"partial"` | acp-config | turn | verified | 1.6.3 | both | - | Deid delivery mode: partial (best-effort, default) or strict. strict requires the phase-2 delivery and currently fails activation with an explicit diagnostic; the hooks adapter requires a persistent gemini root (managed default via acp_mcp_scope managed, or custom acp_gemini_dir). |
| `debug` | `false` | dashboard | dashboard | verified | 1.6.0 | both | - | Enable debug logging to plugin-owned state. No secrets are logged. |

## Obsolete keys
Every native key removed in v2 is obsolete: account rotation and selection,
quota thresholds, signature cache, retries, thinking and recovery, payload
sanitization, native envelopes, automatic updates, and custom log directories.
They are not silently written back on ordinary v2 saves and are not advertised
in this table.

