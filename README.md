# Antigravity OAuth Plugin for Opencode

[![npm version](https://img.shields.io/npm/v/opencode-antigravity-auth.svg)](https://www.npmjs.com/package/opencode-antigravity-auth)
[![npm beta](https://img.shields.io/npm/v/opencode-antigravity-auth/beta.svg?label=beta)](https://www.npmjs.com/package/opencode-antigravity-auth)
[![npm downloads](https://img.shields.io/npm/dw/opencode-antigravity-auth.svg)](https://www.npmjs.com/package/opencode-antigravity-auth)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![X (Twitter)](https://img.shields.io/badge/X-@dopesalmon-000000?style=flat&logo=x)](https://x.com/dopesalmon)

Enable Opencode to authenticate against **Antigravity** (Google's IDE) via OAuth so you can use Antigravity rate limits and access models like `gemini-3.1-pro` and `claude-opus-4-6-thinking` with your Google credentials.

Unofficial plugin. Google may restrict accounts using third-party clients.

## Setup

Requires OpenCode **2.1.2+** and Node.js **20+**.

Add to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-antigravity-auth@2.1.1"]
}
```

Then run:

```sh
opencode auth login google
```

Choose **Google OAuth (Antigravity)**. Existing accounts are reused.

To use a local checkout, run `npm ci && npm run build` and replace the package name above with the checkout's absolute path.

## Use

```sh
opencode models
opencode run --model=google/antigravity-gemini-4-hydrogen#high "Hello"
opencode run --model=google/antigravity-gemini-4-hydrogen#xhigh "Hello"
opencode run --model=google/antigravity-claude-opus-4-6-thinking#max "Hello"
opencode run --model=google/antigravity-claude-sonnet-5-5#high "Hello"
```

Models are discovered from your enabled accounts and cached for an hour. Availability depends on your Google plan. Select an `antigravity-*` model for Google OAuth. Native Google API-key models are hidden while Antigravity OAuth is selected and return when you switch to an API-key connection.

### Antigravity via official CLI (ACP)

A second, opt-in transport runs model requests through Google's official Antigravity CLI (`agy`) over the Agent Client Protocol (ACP). The plugin performs zero requests to Google endpoints on this path; the only client Google observes is `agy` with its own OAuth login.

Install `agy` (https://antigravity.google/docs/getting-started), then sign in:

```sh
agy login
```

Select `antigravity-acp/*` models in the model picker, for example `antigravity-acp/gemini-4-neon`. Each family id carries native variants (`low`, `medium`, `high`, `xhigh`) that map to agy's `thought_level` for the session; the catalog no longer publishes tier-suffixed ids such as `antigravity-acp/gemini-4-neon-high`, so a saved selection of a tiered id needs one re-selection. The plugin's `model.request` hook forwards the selected variant from the model ref as the `x-opencode-model-variant` request header, and the transport resolves the tier from that header (authoritative) with the request body's thinking config as the fallback; an unknown variant id is ignored and never sent to agy. `acp_thought_level` is an optional per-turn override with no default.

Eleven config keys in `~/.config/opencode/antigravity.json` (config file only, no environment variable override):

| Key | Type | Default | Purpose |
|-----|------|---------|---------|
| `agy_path` | string | `"agy"` | The agy binary to spawn, resolved via PATH. |
| `acp_min_version` | string | `"1.5.22"` | Minimum agy CLI version; below it the transport refuses to spawn with an upgrade message. |
| `acp_sandbox` | boolean | `false` | Runs the child with `--sandbox` when true (terminal restrictions; model calls are not disabled). |
| `acp_idle_ms` | positive integer | `600000` | Idle timeout in milliseconds before the singleton `agy acp` child is shut down. |
| `acp_permission_fallback` | `"deny" | "allow"` | `"deny"` | Default permission decision when the transport cannot determine user intent; `allow` is an opt-in escape hatch. |
| `acp_auto_approve` | boolean | `false` | Opt-in tool execution: spawns `agy acp` with `--dangerously-skip-permissions` so agy's tools run without asking. RISK: agy may run arbitrary commands in the workspace (read/write files, execute processes). Only enable when you trust the model and the workspace is disposable or isolated. Config file only. |
| `acp_mcp_scope` | `"managed" | "isolated" | "inherit" | "custom"` | `"managed"` | Scope of the agy child's Gemini root (MCP registry location). `managed` (default) uses a persistent shared directory at `managedGeminiDir()` (`$XDG_DATA_HOME/opencode/antigravity-acp/gemini`, fallback `~/.local/share/opencode/antigravity-acp/gemini`), created on spawn and never deleted on dispose, so agy conversation state and the mirrored MCP registry survive across sessions; `isolated` uses a fresh temp directory per connection and loads no MCP servers; `inherit` restores the user's own root; `custom` points at a directory of the user's choice. |
| `acp_mcp_include` | string[] | `[]` | MCP server names to include when mirroring OpenCode MCP servers into agy sessions; empty means every enabled server. |
| `acp_mcp_exclude` | string[] | `[]` | MCP server names to exclude; exclude always wins over include. |
| `acp_gemini_dir` | string | `""` | Gemini root used when `acp_mcp_scope` is `custom`; the directory must exist. |
| `acp_max_concurrent_children` | integer >= 1 | `4` | Maximum concurrent `agy acp` child processes across all host locations in this OpenCode process; requests beyond the cap wait FIFO and are never failed fast. |
| `acp_thought_level` | `"low" | "medium" | "high" | "xhigh"` | unset (no default) | Reasoning effort (`thought_level`) applied per turn through `session/set_config_option`. The selected variant's thinking tier wins; `acp_thought_level` is an optional override used only when the variant carries no tier, and when neither is set nothing is sent so agy's own default applies. `mode` is applied through the same per-turn mechanism. The user's own agy CLI settings never reach ACP sessions because the plugin always runs `agy acp --gemini-dir <managed dir>` with its own managed Gemini root. Config file only, no environment variable override. |
| `acp_tool_narration` | `"summary" | "full" | "off"` | `"summary"` | How the ACP transport narrates agy tool calls into the OpenCode transcript: `summary` (default) emits one short `[tool]` line per tool call, `full` restores the previous per-status-change narration, and `off` emits no tool narration at all. Config file only, no environment variable override. |

### ACP tool narration output

With `acp_tool_narration: "summary"` (the default), each agy tool call produces one short assistant-text line in the transcript:

```
[tool] <label>
```

`<label>` is agy's `toolSummary` when available, otherwise the tool title, truncated to 60 characters (longer labels end with `...`). Each narration line is newline-terminated, so consecutive tool calls occupy one line each instead of running together. A call that ends in a failed, errored or cancelled status emits one additional failure line naming the status (`[tool] <label> <status>`). `full` restores the previous per-status-change narration (one line per status change, repeating the title); `off` emits no tool narration. The narration label is truncated to 60 characters and is never repeated on every status change.

### What an ACP model is and is not

An `antigravity-acp` model runs inside `agy`, not inside OpenCode. OpenCode-side tools are never forwarded: the transport sends only the prompt content, so the model cannot use OpenCode plugins (for example a desktop-control plugin), OpenCode's LSP or web-search tools, or this plugin's own `google_search` tool. What the model can use is agy's own capability surface — its built-in tools, its MCP servers, and its plugins/customizations — all governed by `acp_mcp_scope` (`isolated` default, `inherit`, `custom`). The model chosen in OpenCode is applied to the agy session via `session/set_model`; agy canonicalizes the id it echoes (for example `gemini-4-hydrogen-high` is echoed as `gemini-4-hydrogen`). Tool execution is opt-in and risky: by default agy's tools cannot run over ACP, and `acp_auto_approve: true` starts agy with `--dangerously-skip-permissions`, which lets the model read and write files and execute processes in the workspace without asking. Every agy tool request is answered through OpenCode's permission rules (`ctx.permission.assert`) mapped to OpenCode categories; an allow answer grants execution in agy, a deny or cancel blocks it. The session stays in `default` mode so every tool asks unless `acp_auto_approve` is explicitly enabled. See [ACP transport](docs/ARCHITECTURE.md#acp-transport) for the full model-fidelity and permission-semantics detail.

**Model visibility.** The `antigravity-acp` provider is always registered, but its models are advertised only when the `agy` CLI resolves on `PATH` (or `agy_path`) and reports a version at or above `acp_min_version`. When `agy` is missing or outdated, the provider is registered with no models so the model list stays clean without errors; one line names the missing command or the minimum vs. observed version. Accounts flagged TOS-disabled or verification-required keep their models registered but disabled. The presence probe runs at most once per process and is invalidated when the binary's modification time changes (an install or upgrade).

ACP turns stream progressively: `AcpTransport.fetch` returns the SSE response before the turn completes and `SseSynthesizer` delivers frames as agy emits them, so the answer appears incrementally and OpenCode's token rate is computed over a real firstToken-to-streamed window instead of collapsing to a single instant. A failure before the first byte still rejects the request; a failure after the first byte is delivered inside the stream, so the client never hangs on an open connection.

Manual account switching: switching is performed by the user at the agy level (`agy login` / `agy logout`, or per-account `--gemini-dir` homes). Keep N small (2-5 accounts). Keep the paid account outside the free-account cycle, in a separate home. Do not automate switching: the plugin never switches accounts, and after a manual switch the transport rebuilds session state so nothing stale crosses the account boundary.

Inside OpenCode, open **`/antigravity`** (or **`/ag`**) to:

- See logged-in accounts and the current selection.
- Check Antigravity quotas and reset times.
- Add, select, enable, disable, re-authenticate, or delete an account.
- Refresh the model list.

Accounts are stored in `~/.config/opencode/antigravity-accounts.json`. Back up this file before moving machines; it contains credentials. Disabling an account excludes it from rotation and routine quota checks.

## Fork Enhancements and Fixes

This fork includes critical stability, protocol compatibility, model architecture, and quota management patches relative to the upstream repository.

### Watchdog and SSE Stream Stability

- **45-Second Watchdog Protection**: Implemented silent-wait budgeting that strictly caps cumulative waiting per request within OpenCode's 45-second event-stream watchdog timeout window. This prevents client disconnects and infinite server restart loops during upstream stalls.
- **Account Selection Spin Guards**: Prevents spinning loops in the multi-account rotation logic when candidate accounts are blocked by cooldowns, rate limits, or soft quotas.
- **Body Stall Guard and Bounded Retries**: Automatically aborts stalled chat requests after body idle thresholds, handles silent upstream response phases, and bounds cumulative retry attempts per request.
- **In-Flight Stream Persistence**: Background model discovery executes concurrently without interrupting active chat streams, and in-flight requests cleanly transition across runtime reloads.

### Streaming Protocol and Finish Reason Integrity

- **Unified Gemini SSE Synthetic Error Format**: Routes all synthetic error responses (license benching, repeated 403 fail-fast rejections, context length exceeded) through `createSyntheticGeminiErrorResponse`. Because OpenCode processes all Antigravity models (including Claude) via `@ai-sdk/google`, emitting Anthropic SSE previously caused "The provider response ended with an unknown finish reason."
- **Top-Level SSE Chunk Unwrapping**: Strips outer `{ response: ... }` wrappers from mid-stream error events and synthetic usage metadata in the stream transformer, ensuring `@ai-sdk/google` properly parses `candidates` and `usageMetadata`.
- **Truncated Stream Recovery and Terminal STOP Chunks**: Monitors `hasSeenFinishReason` and `hasSeenCandidateContent`. If an HTTP 200 SSE stream is truncated mid-stream by upstream without a finish reason, the transformer injects a closing chunk with `finishReason: "STOP"` (and diagnostic explanations if no tokens were emitted) plus fallback `usageMetadata`, preventing unknown finish reason failures and infinite retries.
- **Gemini 4 Thought Signature Caching**: Extends thought signature caching (`shouldCacheThinkingSignatures`) to Gemini 4 models (`gemini-4-argon`, `gemini-4-hydrogen`) in addition to Gemini 3 and Claude, preserving thought context across multi-turn tool calling loops.

### Extended Model Architecture and Tier Collapsing

- **Gemini 4 Argon (`antigravity-gemini-4-argon`)**: Managed in a dedicated weekly-only quota bucket with tier routing (`low`, `medium`, `high`) and pre-discovery gating.
- **Gemini 4 Hydrogen (`antigravity-gemini-4-hydrogen`)**: Consolidated into a single model entry supporting `low`, `medium`, `high`, and `xhigh` variants. Employs a numeric budget sentinel (`XHIGH_TIER_BUDGET = 65535`) to bypass `@ai-sdk/google` enum limitations while mapping cleanly to backend tiers.
- **Claude 5.5 Support (`antigravity-claude-sonnet-5-5`, `antigravity-claude-opus-5-5`)**: Added pre-discovery pro-tier gating, automatic thinking detection via `supportsThinking` and catalog `displayName`, dynamic thinking budget mapping (`8192` / `16384` / `32768`), snake_case `thinkingConfig` payload transformation, and preserved tier model suffixes.
- **Gemini 4 Hydrogen (`antigravity-gemini-4-hydrogen`)**: Consolidated into a single model definition with selectable variants (`low`, `medium`, `high`, `xhigh`) that rewrite backend IDs dynamically.
- **Orchestrator Model Filtering**: Excludes internal Orchestrator planner (`gemini-pro-orchestrator-g1-pro`) and worker (`gemini-flash-worker-agy`) models from the published V2 model catalog via `isChatModel`.

### Multi-Tier and Pro Quota Management

- **Argon Weekly Bucket Isolation**: Strictly isolates `gemini-argon` in its weekly quota bucket. Excludes the internal worker model `gemini-flash-worker-agy` (which is labeled `(Orchestrator)` in its display name but refills on a 5-hour window) from `gemini-argon`, routing it to `gemini-flash` to prevent 5-hour resets from overwriting weekly reset windows.
- **Two-Tier Pro Quota Parsing**: Accurately parses both 5-hour rolling windows and weekly reset allowances from Google's `retrieveUserQuotaSummary`.
- **Local Timezone Reset Formatting**: Displays quota reset times in the user's local timezone (e.g., `resets 20:07 (local time)` or `in 5d 20:07 (local time)`) rather than raw UTC timestamps.
- **Shared `gemini-flash` Quota Pool**: Aggregates Flash, Lite, Hydrogen, and worker models into a unified 5-hour quota group, preventing model-specific quota fragmentation.
- **Bounded Quota Sweep**: Parallelizes multi-account quota checks with concurrency controls and a time-bounded sweep budget.

### Storage Safety and Account Resilience

- **Storage Corruption Protection**: Utilizes atomic file replacement with proper lockfiles and graceful degradation when reading unreadable storage, preventing accidental account pool deletion.
- **Test Fixture Storage Isolation**: Completely mocks storage across all test suites, preventing test fixtures (e.g. `test@example.com`) from leaking into `~/.config/opencode/antigravity-accounts.json`.
- **License Benching**: Sequesters accounts lacking product licenses instead of consuming fail-fast retry budgets across all accounts.
- **System Prompt Fingerprint Neutralization**: Strips competing client instructions and conflicting prompt directives that trigger Google backend rejections.
- **Hub User-Agent Changelist**: Sends the official Google Antigravity Hub build changelist header in outgoing requests for upstream protocol compatibility.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
OPENCODE_BIN=/path/to/opencode npm run test:e2e:v2
```

The runtime test uses synthetic credentials. Authenticated model and menu checks require a logged-in Google account.

[V2 migration and verification](docs/OPENCODE-V2.md) · [Configuration](docs/CONFIGURATION.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)

OpenCode 1.18.29+ remains supported through the legacy entrypoint; its account menu opens from `opencode auth login`.
