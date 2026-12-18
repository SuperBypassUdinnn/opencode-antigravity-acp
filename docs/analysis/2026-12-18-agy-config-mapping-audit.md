# agy Configuration Mapping Audit (ACP Path)

- **Date**: 2026-12-18
- **Scope**: configuration surfaces of the `agy` CLI that the plugin's ACP transport can map to OpenCode configuration, so ACP sessions follow OpenCode settings while staying separate from agy's own default configuration files. Plugin path only (`antigravity-acp` provider); the native `antigravity` provider is out of scope.
- **Evidence**: `agy --help` and `agy acp --help` (agy 1.5.32), a live ACP probe dumping the full `session/new` response (`configOptions`, `models`, `modes`), the plugin's managed gemini directory contents, a bounded strings scan of the agy binary, and the plugin source (`runtime.ts`, `connection.ts`, `config/schema.ts`).
- **Status**: audit only; no implementation.

## agy's configuration surfaces

agy exposes configuration through four channels:

1. Spawn flags on `agy acp` (`--sandbox`, `--dangerously-skip-permissions`, `--disable-telemetry`, `--gemini-dir`, `--add-dir`, `--agent`, `--include-default-customizations`, `--process-per-session`, `--cloud_code_endpoint`, `--ide-mcp-port`, diagnostics paths, Google-internal flags).
2. Per-session ACP `configOptions` advertised in the `session/new` response. Verified live on 1.5.32, exactly three: `model` (select over base families), `thought_level` (`low`/`medium`/`high`/`xhigh`), and `mode` (`default`/`accept-edits`/`auto`/`plan`). Applied through `session/set_config_option` (`configId`, `value`).
3. A `settings.json` in the Gemini CLI shape (observed keys: `mcpServers`, `model.name`, `tools.excludeTools`, `security.auth.selectedType`, `general`, `ui`, `contextFileName`; agy adds `plugins`/`swarm`). The plugin's managed `--gemini-dir` means agy reads settings from the managed root, so the user's own `~/.gemini/settings.json` never reaches ACP sessions.
4. Per-invocation `--settings` (a JSON object of settings.json keys "for this session only, never saved"). Verified broken on the ACP path: with the flag, `agy acp` never answers `initialize` (without it, the handshake is instant).

## 1. Already mapped (no work needed)

| agy configuration | OpenCode source | Mechanism |
| :--- | :--- | :--- |
| `model` config option | Model selection in OpenCode | `session/set_model` (full id, one-shot fallback to the base id) |
| MCP servers | OpenCode MCP configuration | Mirrored through `session/new mcpServers` with `acp_mcp_scope`/`include`/`exclude` |
| Per-tool permission decisions | OpenCode permission rules | Permission gateway (`ctx.permission.assert`); the agy session mode stays `default` so every tool asks |
| cwd / workspace | OpenCode location directory | agy child process cwd |
| System prompt / instructions | OpenCode instructions | `_meta.systemPrompt.append` on `session/new`, with a one-shot degradation path |
| `--sandbox` | `acp_sandbox` | Spawn flag |
| `--disable-telemetry` | Always on | Hardcoded `true` |
| State/auth/settings isolation | By design | Managed `--gemini-dir` separates settings, credentials, and state from the user's `~/.gemini` |

## 2. Needs mapping (audit findings)

### 2.1 `thought_level` conflicts with the model tier (bug-shaped finding)

OpenCode already selects the tier through the model id (`gemini-4-hydrogen-xhigh` and friends). But `AcpRuntime.applyThoughtLevel` runs after every `session/set_model` and always sets `thought_level` from `acp_thought_level`, whose zod default is `"high"` (`src/plugin/config/schema.ts:305`). Selecting an `xhigh` (or `low`/`medium`) model in OpenCode is therefore silently forced back to `high` unless the user also sets `acp_thought_level`.

Proposed mapping: derive `thought_level` from the selected model's tier, and keep `acp_thought_level` only as an explicit override (schema default unset). See the accompanying discussion on native OpenCode model variants.

### 2.2 `mode` (the one untouched config option)

`mode` (`default`/`accept-edits`/`auto`/`plan`) is advertised per session and never set by the plugin today. Proposed mapping: OpenCode agent selection drives it - the `plan` agent maps to agy's `plan` mode, everything else stays `default`; `accept-edits`/`auto` could additionally follow OpenCode permission rules if wanted. The mechanism is already proven (`session/set_config_option`, same as `thought_level`). Needs a design decision on semantics before implementation.

## 3. Mappable but optional

| Configuration | Notes |
| :--- | :--- |
| `--include-default-customizations=false` | Would stop agy from loading its own default customizations (GEMINI.md and friends), strengthening the "follow OpenCode config only" isolation. Exact semantics need verification first. |
| `--add-dir` | Extra workspace directories; OpenCode locations are single-directory today, so marginal value. |
| `--agent` (agy) | agy's own agent definitions; different semantics from OpenCode agents; spawn-time flag only, not per-session ACP. |
| `--log-file` / `--cli_log_file` / `--app-data-dir` | Diagnostics, not semantics; useful as debugging knobs. |
| `--process-per-session` | Per-session worker isolation; stability/resource trade-off. |
| `--cloud_code_endpoint` | Endpoint override for proxies; nothing to map from OpenCode today. |

## 4. Cannot / should not be mapped

| Configuration | Reason |
| :--- | :--- |
| `--settings` (per-invocation settings.json JSON) | Verified broken on the ACP path (startup hangs before `initialize`); also redundant given the managed gemini-dir isolation. |
| Auth/OAuth (`security.auth.selectedType`, `agy login`) | Deliberately owned by the plugin's account management; OpenCode has no equivalent. |
| UI/general settings keys (`ui.*`, theme, vimMode, hideTips) | Terminal-UI-only; no ACP surface. |
| Interactive CLI flags (`--print`, `--output-format`, `--input-format`, `--json-schema`, `--hub`, `--continue`/`--conversation`, `--project`, `--remote-*`, `--mic-serve`, `--disable-slash-commands`) | Interactive-CLI surfaces; session lifecycle on the ACP path is handled by `session/new`/`load`/`fork`. |
| `--ide-mcp-port` | Host IDE tool integration only. |
| Google-internal flags (`--use_stubby_auth`, `--is_google3_workspace`, `--worker`, `--override_user_agent_name`) | Internal/diagnostic, not configuration semantics. |
| agy plugins/extensions (`swarm`) | Separate extension system; already isolated inside the managed config. |
| Project-level context files (GEMINI.md from the cwd) | Loaded by agy from the project directory; OpenCode instructions already arrive via the system prompt append, so a second channel risks doubled context. |

## Priority

1. Fix the `thought_level` tier conflict (real mapping defect found by this audit).
2. Map `mode` from OpenCode agent selection (design decision required).
3. Optionally evaluate `--include-default-customizations=false` for strict isolation.
