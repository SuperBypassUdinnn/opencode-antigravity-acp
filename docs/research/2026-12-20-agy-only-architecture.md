# Research Report: An agy-only Architecture for the OpenCode Antigravity Plugin

- **Status**: Research complete, owner decisions recorded, no project implementation started. Follow-up plugin compatibility analysis and upstream issue #73708 added 2026-12-20.
- **Research window**: 2026-12-18 to 2026-12-20. All external sources accessed 2026-12-18 unless noted; follow-up source and issue tracker access was 2026-12-20.
- **Mode**: Read-only analysis plus a small set of controller-run live probes against the local `agy` 1.6.0 binary (Section 9), plus follow-up source inspection of OpenCode plugin and transport contracts. No repository implementation or rename was performed.
- **Disclaimer**: This is technical and policy research, not legal advice. Terms change; verify against the live documents before acting. No section of this report proposes detection evasion or enforcement circumvention, and no architecture can guarantee zero account-enforcement risk.

## 1. Executive Summary

The requested direction, removing the native request path and running everything through Google's own `agy` binary over the Agent Client Protocol (ACP), is **well supported by the written terms and by the ecosystem**. Antigravity Additional Terms section 6 explicitly lists "wrapping it with a third-party user interface (e.g., via agent client protocol)", calling it from another harness, headless CLI use, MCP, hooks and plugins as permitted. The same section prohibits using Antigravity credentials inside third-party software outside the official runtime (6a) and repurposing the harness as a raw model proxy for an external agent loop (6b). The native path (Antigravity OAuth inside OpenCode, request transformation, Hub User-Agent) sits squarely on those two prohibitions; the ACP path does not.

Owner decisions recorded on 2026-12-20 are in Section 13: final name `opencode-antigravity-acp`, detach from the upstream fork, per-profile `$HOME` isolation accepted, auxiliary requests through agy, and no early native-off release (the complete agy-only loop ships first). Follow-up analysis found that provider-neutral plugins such as `deid` are not automatically fully compatible with an external-agent runtime: semantic session hooks run, but transport hooks and OpenCode tool hooks do not cover tools executed inside agy (Section 11.3). The global plugin-authoring rule now classifies plugins into provider-neutral, provider-bound, and runtime-provider classes, and upstream issue [`anomalyco/opencode#73708`](https://github.com/anomalyco/opencode/issues/73708) requests a plugin host API for display-only tool parts.

| ID | Requested feature | Verdict | One-line reason |
| --- | --- | --- | --- |
| R1 | Map agy configuration into `antigravity.json` (including `AGY_CLI_AUTO_COMPACT_OVERRIDE`) | **Feasible with constraints** | The supported, ACP-relevant surface maps well; "every knob" is neither achievable nor safe. The compaction override is verified to be honored by `agy acp` (needs input validation). |
| R2 | Multi-account / rotation with minimal TOS risk | **Feasible with constraints** (manual and technical failover); **not recommended** (quota-triggered auto-rotation) | Per-account isolation requires a per-profile `$HOME`, not `--gemini-dir` (verified). Quota-motivated rotation bears on API-limit anti-circumvention language and has no written safe harbor. |
| R3 | Remap `/antigravity` to agy plus a settings menu persisted to `antigravity.json` | **Feasible** | Stock OpenCode TUI dialogs and RPC are sufficient. Quota comes from the supported `agy usage --json` subprocess, not ACP. |
| R4 | Bridge agy auth into `/antigravity` or `opencode auth login google` | **Feasible with constraints** for dashboard-driven login; **blocked** for `opencode auth login google` | ACP has no in-band login for terminal methods; agy login is out-of-band. Core owns the `google` integration. |
| R5 | Rename repository and plugin | **Feasible, but a breaking-change program** | Needs aliases, migration, release sequencing, and an unverified plugin-loader rename behavior. Final name is the owner's decision (Section 8). |

Five findings matter most and are easy to miss:

1. **The upstream warning issue is not from the repository owner.** Issue #634 "DO NOT USE THIS PLUGIN" was opened by user `esaramago`; the three alternatives (T3 Code, Orca, Herdr) were suggested by that same user in a comment. The owner never commented.
2. **`--gemini-dir` does not isolate credentials.** Verified live: a fresh `HOME` signs out; `--gemini-dir`, `XDG_CONFIG_HOME` and `GEMINI_HOME` do not. Some repository text (README line 96, the 2026-12-18 audit) implies otherwise and needs correction.
3. **`AGY_CLI_AUTO_COMPACT_OVERRIDE` is real and honored on the ACP path.** A value of `1000` made the executor fail with `maxMessageTokens must be positive, got 0`, delivered as chat text with `stopReason: end_turn`. Valid values (`80%`, `800K`) work; an invalid string is silently ignored. The plugin must validate.
4. **The earlier "strings scan found only one env var" was a false negative.** `/usr/bin/agy` is an 86-byte shell wrapper; the real binary is `/usr/lib/antigravity-cli/agy` and contains roughly 40 `AGY_CLI_*` names (Section 4.3).
5. **A guardrail for the new architecture**: keep agy running its own agent loop. Forwarding OpenCode's tools into agy so that OpenCode's loop drives agy as an inference backend would move the design toward the section 6(b) "raw model proxy" prohibition. Display-only tool parts, the permission gateway and the MCP mirror stay on the permitted side.

## 2. Method and Evidence Quality

Five tracks ran in parallel and were then cross-checked by the controller: policy, agy configuration, ecosystem, host capabilities, and repository impact. Corrections applied during review are recorded in Section 10 so that no stale claim from an intermediate draft survives.

| Evidence class | Meaning | Used for |
| --- | --- | --- |
| OFFICIAL | First-party Google/Antigravity documents fetched directly | Terms, CLI reference, ACP docs |
| PROTOCOL | agentclientprotocol.com v1 schema pages | `authenticate`, `terminal` auth, `auth/status` |
| SOURCE | Public source code of third-party projects, read through GitHub | T3 Code, Orca, Herdr behavior |
| LOCAL | Local binary help output, repository code, local files | Flags, schema, current architecture |
| PROBE | Controller-run live check on 2026-12-20 | Credential scoping, env-var behavior, `agy usage` shape |
| ANECDOTE | User testimony in issues | Enforcement reports (not authoritative) |

Web search returned HTTP 402 during this research; every external fact comes from direct fetches of the cited pages. Per-track evidence files are retained outside the repository under `~/.local/state/opencode-report/agy-only-research/`.

## 3. Terms of Service and Policy Analysis

### 3.1 Governing documents

| Document | URL | Date | Governs |
| --- | --- | --- | --- |
| Antigravity Additional Terms of Service | https://antigravity.google/terms | undated live text | The Antigravity service, runtime, harness and credentials |
| Google Terms of Service | https://policies.google.com/terms | effective 2026-07-30 | Baseline account and service rules (suspension, reverse engineering) |
| Google APIs Terms of Service | https://developers.google.com/terms | last modified 2021-11-09 | Access to Google APIs (permitted access, limits, suspension) |
| Gemini API Additional Terms | https://ai.google.dev/terms | effective 2026-03-23 | Gemini API and AI Studio (safety measures, reverse engineering) |
| Generative AI Prohibited Use Policy | https://policies.google.com/terms/generative-ai/use-policy | modified 2024-12-17 | Applies to services that refer to it; Antigravity text does not visibly do so |

The boundary between the Antigravity terms and the Google APIs and Gemini terms for traffic to `generativelanguage.googleapis.com` is not mapped in any source. This is the main structural ambiguity of the native path and disappears when the plugin makes no Google calls of its own.

### 3.2 The decisive clause

Antigravity Additional Terms section 6, quoted verbatim:

> "Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces, such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions), is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account."

Reading of the text (not a legal conclusion):

| Behavior | Native path (today) | agy-only ACP path |
| --- | --- | --- |
| Antigravity OAuth tokens used inside OpenCode (6a) | Yes. The plugin runs the OAuth flow and stores refresh tokens. | No. agy owns login and token storage; the plugin never sees tokens. |
| Request transformation to the Antigravity wire format and Hub User-Agent (6b, Google APIs 2.c) | Yes. This is the "modifying or bypassing the runtime / raw model proxy" territory. | No. The unmodified harness is spawned. |
| Wrapping the unmodified harness through ACP with a third-party UI | Not applicable | Explicitly listed as permitted. |
| MCP servers, hooks, plugins, supported prompt extensions | Not applicable | Explicitly listed as permitted (MCP mirror, system prompt append). |
| Pooling or sharing entitlements across multiple users (6c) | Not the design, but pool semantics blur this | Avoidable by construction: one person, own profiles only. |
| Consequence of violation | Suspension of Antigravity access, appeal path, stated to have no impact on the broader Google account | Same |

### 3.3 Other clauses that matter

- **Google APIs Terms 2.d**: "You agree to, and will not attempt to circumvent, such limitations documented with each API." Quota-driven account rotation bears on this clause. The text says nothing about multiple accounts per person; applying it is inference.
- **Google APIs Terms 2.c**: API access only by documented means, and no masking of identity or API-client identity. This is the clause the native path's Hub User-Agent claim touches.
- **Gemini API Additional Terms**: no attempt to bypass protective measures. Relevant to a settings surface: an agy knob whose name suggests disabling safety filtering must not be exposed (Section 4.3).
- **Antigravity section 5**: interactions may be reviewed by Google staff and contractors. This belongs in the user-facing privacy notice of any rewrite.
- **Antigravity section 4**: the user is responsible for the agent's actions; this supports keeping the permission gateway as the single approval path.
- **Enforcement and appeal**: Google TOS names an appeal route (https://support.google.com/accounts/answer/40695); Antigravity section 6 names its own.

### 3.4 What the evidence does and does not show

- **Written rule**: sections 6(a) and 6(b) describe the native path's core mechanisms. Section 6 permits ACP wrapping. This is why the agy-only direction is the correct one.
- **Observed locally (correlation only)**: between 2026-12-08 and 2026-12-11, the native path saw 75 license benches, then 8 identity-verification challenges, then account-level `TOS_VIOLATION` disables across all 27 pooled accounts (local analysis `docs/analysis/2026-12-12-account-verification-tos-risk.md`). Google's motive and the trigger are not established by any primary source.
- **Anecdote**: issue #634 contains user reports of Antigravity bans while using the native plugin, one reinstated after appeal. These are not authoritative statements.
- **No evidence either way for the ACP path**: there are no public reports of enforcement against ACP-wrapping clients in the sources reviewed. Absence of reports is not evidence of safety; ACP wrapping is permitted by text, and that is the strongest statement available.

### 3.5 Open policy questions that remain unanswered

1. Whether any specific OpenCode behavior is "calling it as a tool or subagent from another harness" versus "raw model proxy for an external agent loop" is undefined. The plugin's design (agy runs its own loop; OpenCode is UI, permission shell and MCP host) is the best-supported reading.
2. Auxiliary requests that OpenCode itself originates (title generation, compaction summaries, `generate`) are sent through agy as ordinary turns. Using agy as the inference engine for OpenCode's own housekeeping is a gray area under 6(b). Section 7.7 proposes a configuration switch.
3. Whether one person holding several accounts is acceptable has no written answer. Section 6(c) addresses multiple users.
4. The Antigravity terms are undated and give no change-notification mechanism.
5. Whether the Generative AI Prohibited Use Policy applies to Antigravity is unresolved.

## 4. agy Configuration Surface

Installed version during this research: `agy` 1.6.0 (1.5.32 was observed two days earlier; the surface moves between releases). Official documentation: https://antigravity.google/docs/cli/reference/ , https://antigravity.google/docs/cli/acp/ , https://antigravity.google/docs/ide/extensions/acp/ , https://antigravity.google/docs/cli/modes/ , https://antigravity.google/docs/permissions/ , https://antigravity.google/docs/sandbox/ , https://antigravity.google/docs/mcp/ , https://antigravity.google/docs/settings/ . Settings JSON schema: https://antigravity.google/schemas/v1/settings.json .

### 4.1 Channels

| Channel | What it carries | Applies to `agy acp` | When it takes effect |
| --- | --- | --- | --- |
| Spawn flags (`agy acp ...`) | `--sandbox`, `--gemini-dir`, `--app-data-dir`, `--cli_dir_name`, `--disable-telemetry`, `--include-default-customizations`, `--process-per-session`, `--add-dir`, `--agent`, `--log-file`, `--cloud_code_endpoint`, `--ide-mcp-port`, `--dangerously-skip-permissions`, `--login` | Yes | Process spawn (restart required) |
| Spawn environment | `AGY_CLI_*` variables, `HOME`, `GEMINI_API_KEY`, `GOOGLE_CLOUD_*` | Yes (verified for the compaction override) | Process spawn |
| ACP `session/new` | `cwd`, `mcpServers`, `_meta.systemPrompt` | Yes | Session creation |
| ACP `configOptions` | exactly three per session: `model`, `thought_level`, `mode` | Yes | Per turn (`session/set_config_option`, `session/set_model`) |
| `settings.json` in the gemini dir | Documented keys (Section 4.4) | Partly; per-key behavior unverified | Process spawn (file read) |
| Interactive-only | Theme, editor, vim mode, notifications, tips, scrollback | No | Not applicable |

### 4.2 What the plugin already maps (verified in code)

| agy setting | OpenCode source | Mechanism |
| --- | --- | --- |
| `model` | Model selection | `session/set_model`, family id sent directly |
| `thought_level` | Selected model variant tier (header `x-opencode-model-variant`, body fallback); optional `acp_thought_level` override | `session/set_config_option`, diffed per turn |
| `mode` | Agent id exactly `plan` on primary requests | `session/set_config_option`; `accept-edits` and `auto` never sent |
| MCP servers | OpenCode MCP config, `acp_mcp_scope/include/exclude` | `session/new mcpServers` |
| Tool permissions | OpenCode permission rules | Permission gateway (`ctx.permission.assert`); agy stays in `default` mode |
| System prompt | OpenCode instructions | `_meta.systemPrompt.append` |
| `--sandbox` | `acp_sandbox` | Spawn flag |
| `--disable-telemetry` | none (always on) | Spawn flag |
| `--gemini-dir` | `acp_mcp_scope` (`managed` default) | Spawn flag; isolates settings, conversations and state (not credentials, Section 4.5) |

### 4.3 Environment variables found in the real binary

`/usr/bin/agy` is a shell wrapper (`export AGY_CLI_DISABLE_AUTO_UPDATE=1; exec /usr/lib/antigravity-cli/agy "$@"`). The names below were extracted from `/usr/lib/antigravity-cli/agy`. **Only the names are evidence; semantics are not documented unless marked.** A name is not an invitation to expose the setting.

| Variable | Status | Recommendation |
| --- | --- | --- |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE` | Documented in agy's own Context Usage screen ("e.g. 800000, 800K, 80%"); **honored by `agy acp` (PROBE)** | Map. See Section 4.6. |
| `AGY_CLI_DISABLE_AUTO_UPDATE` | Set by the wrapper and by the plugin | Keep always on |
| `AGY_CLI_MODEL_API_MAX_RETRIES` | Name only | Candidate; probe before exposing |
| `AGY_CLI_MODEL_MAX_OUTPUT_TOKENS` | Name only | Candidate; probe before exposing |
| `AGY_CLI_CMD_OUTPUT_PERCENTAGE` | Name only | Candidate; probe before exposing |
| `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS` | Name only | Candidate; probe before exposing |
| `AGY_CLI_WORK_EFFICIENTLY`, `AGY_CLI_MODEL_EXPERIMENT_PROFILES`, `AGY_CLI_VARIANTS`, `AGY_CLI_SWARM_BEE`, `AGY_ENABLE_SHARED_SERVER` | Name only, behavior-altering and likely experimental | Do not expose |
| `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` | Verified 2026-12-20 (binary strings + `acp-full-support` usage): pins token storage to files under the credential HOME so an available OS credential manager cannot bypass HOME scoping | **Set `true` for non-default profile HOMEs only** (plan Task 9, gated on spike S8); default-HOME sessions unchanged |
| `AGY_CLI_TOKEN_SEEDED` | Name suggests credential seeding | Never use; would route credentials through the plugin |
| `AGY_CLI_DISABLE_SAFETY_FILTERING` | Name suggests disabling model safety filtering | **Exclude.** The Gemini API Additional Terms prohibit bypassing protective measures. |
| `AGY_CLI_VERSION_OVERRIDE`, `--override_user_agent_name` | Name suggests identity override | **Exclude.** Presenting a different client identity is exactly what the architecture is meant to stop doing. |
| `AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX` | Name suggests loosening the auto-mode sandbox requirement | **Exclude** (auto mode is blocked anyway) |
| `AGY_CLI_GRAPHICS`, `_OSC94`, `_THEME`, `_HIDE_LOGO`, `_FAST_PROMPT_EDITOR`, `_DISABLE_LATEX`, `_DISABLE_INLINE_MERMAID`, and similar | TUI rendering | Not applicable to ACP |
| `GEMINI_API_KEY`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` | Alternative auth methods (API key, Agent Platform) | Credential boundary; pass-through only, never stored in `antigravity.json` |

### 4.4 `settings.json` keys

Observed or documented keys and their expected relevance to ACP. **No key below has been probed against a managed profile yet**; classification is by documentation only.

| Tier | Keys | Plan |
| --- | --- | --- |
| Likely applies to ACP | `mcpServers`, `enableTerminalSandbox`, `allowNonWorkspaceAccess`, `trustedWorkspaces`, `sandboxProxy` | Generate into the managed profile after a per-key probe |
| Possibly applies | `useG1Credits`, `orchestrator`, `usageIndicators`, `model` | Probe first |
| Safety-sensitive | `toolPermission` (the user's default profile contains this key; values such as an always-proceed preset would bypass OpenCode's permission gateway) | **Exclude**; the managed profile's isolation is what keeps the user's interactive preference from leaking into ACP |
| Interactive only | `colorScheme`, `altScreenMode`, `editor`, `editorMode`, `vimInsertFirst`, `notifications`, `showTips`, `verbosity`, `historySize`, `showThinking`, and similar | Not applicable |

Design consequence: because the plugin controls the managed gemini dir, it can **generate** that profile's `settings.json` from `antigravity.json` (one-way). It must never read or write the user's `~/.gemini`.

### 4.5 Credential scoping (live finding)

| Test (read-only `agy login --status`) | Result |
| --- | --- |
| Default environment | Signed in |
| `XDG_CONFIG_HOME` pointed at an empty directory | Still signed in |
| `GEMINI_HOME` pointed at an empty directory | Still signed in |
| `--gemini-dir` on `agy login` | Flag not defined; on `agy acp` with a fresh dir, `session/new` succeeded without an auth error |
| `HOME` pointed at an empty directory | **Not signed in** (exit 1) |
| `HOME` empty plus `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` | Not signed in |

Conclusion: credentials are scoped by `$HOME` (and live at `$HOME/.config/antigravity`, consistent with `docs/ARCHITECTURE.md` line 525). `--gemini-dir` isolates settings, conversations, logs and state, **not accounts**. Any multi-account design therefore needs a per-profile `$HOME`, with the consequences in Section 6.2. Two repository statements are inaccurate and should be corrected in a follow-up: README line 96 ("per-account `--gemini-dir` homes") and `docs/analysis/2026-12-18-agy-config-mapping-audit.md` line 28 ("separates settings, credentials, and state").

### 4.6 The compaction override (the screenshot)

agy's Context Usage screen shows `Gemini 4 Hydrogen (High) 0/512.0k tokens`, `Auto-compact at 512.0k tokens (server default)`, and `To override, set AGY_CLI_AUTO_COMPACT_OVERRIDE (e.g. 800000, 800K, 80%)`.

| Probe (`agy acp`, one text-only turn each, 2026-12-20) | Result |
| --- | --- |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE=80%` | Turn succeeded (`PONG`) |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE=800K` | Turn succeeded |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE=abc` | Turn succeeded; value silently ignored |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE=1000` | Turn **failed softly**: chat text `agent executor error: ... maxMessageTokens must be positive, got 0` with `stopReason: end_turn` |

Findings:

1. The variable is read by the ACP server process, so spawn-time injection is a valid mapping.
2. A baseline turn already consumes roughly 26,000 input tokens (agy's own system prompt and tool definitions), so a threshold near or below that size breaks every turn. The plugin must enforce a floor and reject non-numeric, non-`K`/`M`, and out-of-range percentage values before spawning.
3. The failure mode is a soft error inside the model text, not a JSON-RPC error, so the plugin would not notice without parsing the text. Validation up front is the only reliable guard.
4. `usage_update.size` stays at 1,048,576 regardless of the override, so ACP's `size` is the model window, not the compaction threshold. Whether the override changes the actual compaction point was **not** measured (it would need a long conversation); the probes prove acceptance and validation behavior only.
5. The screenshot shows a 512k default threshold while the plugin advertises a 1,048,576 context window and derives OpenCode's own compaction trigger (about 891k) from it. agy therefore compacts internally before OpenCode would. Aligning the two (advertise the effective window, or set the override from a ratio) is recommended in Section 7.3.

## 5. Ecosystem Analysis

### 5.1 The upstream warning issue (corrected premise)

- Issue: NoeFabris/opencode-antigravity-auth #634, "DO NOT USE THIS PLUGIN", https://github.com/NoeFabris/opencode-antigravity-auth/issues/634 . Opened 2026-12-10 by user `esaramago`; open; 8 comments, all by non-owner users (`author_association` is null for every commenter). The repository owner never commented.
- Body: "Using this plugin may get you banned from Antigravity, because it violates Antigravity's terms and conditions."
- The alternatives were recommended by `esaramago` in a comment dated 2026-12-11: "T3 Code, Orca, Herdr are some alternatives", linking landing pages (https://t3.codes/, https://orca.dev/, https://herdr.dev/). Repository URLs were resolved independently through the GitHub API.
- The reports of bans are first-person anecdotes (one author was reinstated after appeal). They are consistent with the local observation in Section 3.4 and are not proof of cause.

### 5.2 The three alternatives

| Dimension | T3 Code (`pingdotgg/t3code`) | Orca (`stablyai/orca`) | Herdr (`herdrdev/herdr`) |
| --- | --- | --- | --- |
| Nature | Control plane for coding agents (desktop, web, mobile) | Desktop app orchestrating agent fleets | Terminal multiplexer runtime (Rust) |
| License (read from `LICENSE`) | MIT | MIT | Apache-2.0 |
| Activity (last push) | 2026-12-18 | 2026-12-18 | 2026-12-05 |
| Spawns `agy` | **Yes**, child process over ACP stdio (`AntigravityAcpSupport.ts`, verified in source) | Unconfirmed in files reviewed; account-home and terminal integration confirmed | No; user runs agy in a pane, herdr reads the screen and a socket hook |
| Auth | agy's own sign-in (Google, Enterprise, API key, Agent Platform) | agy's own login; per-account agy homes | agy's own login |
| Multi-account | Separate Antigravity instance per Google account | Per-target account list, rename and select | None (pane-independent) |
| Quota | Reads `agy usage --json` (per-family remaining fraction, reset time, 5h and weekly windows) | Usage sync after sign-in or account change | None |
| Settings UI | Settings, Providers (web, desktop, mobile) | Settings, Accounts, Antigravity | Own configuration |
| OpenCode plugin | No | No | No (runs OpenCode in a pane) |

Direct sources: T3 Code Antigravity provider documentation https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md , its ACP support module https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/acp/AntigravityAcpSupport.ts , and its usage reader https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/antigravityUsageLimits.ts ; Orca account modules https://github.com/stablyai/orca/blob/main/src/renderer/src/runtime/provider-accounts/sign-in/agy-account-list-store.ts and https://github.com/stablyai/orca/blob/main/src/main/runtime/rpc/methods/accounts/agy-login-change.ts ; Herdr detection manifest https://github.com/herdrdev/herdr/blob/master/distribution/agent-detection/antigravity.toml and hook https://github.com/herdrdev/herdr/blob/master/src/integration/assets/antigravity_cli/herdr-agent-state.sh . Links point at default branches, not commit-pinned permalinks. The "zero direct Gemini wire requests" claims for T3 and Herdr and the "two hits" figure for Orca come from the local design document's 2026-12-12 source review and were not re-verified in this research.

### 5.3 Lessons

| Lesson | Applies to this project as |
| --- | --- |
| All three let agy own Google identity and make no Gemini wire calls of their own. | The architecture to adopt; it matches what `src/plugin/acp/` already does. |
| T3 Code is the closest reference: managed agy over ACP, one instance per account, `agy usage` for limits, ACP v2 preview with v1 fallback. | Use as the design reference for profiles, usage, and version negotiation. |
| Orca isolates accounts through per-account agy homes and invalidates caches when the login changes. | Confirms the per-profile `HOME` direction; plan cache invalidation on login change. |
| Herdr screen-scrapes the TUI. | Fragile; unsuitable for a plugin that needs structured access. |
| T3 Code's account model is "one instance per account, sign in and out explicitly", not an automatic pool. | A policy-friendlier shape than pool-and-rotate. |

## 6. Feasibility Analysis of the Four Requested Features

Verdict scale: **Feasible**, **Feasible with constraints**, **Requires upstream support**, **Not verifiable yet**, **Not recommended**.

### 6.1 R1: Map agy configuration through `antigravity.json`

**Verdict: Feasible with constraints.** High feasibility for the supported, ACP-relevant surface; partial for "every agy setting".

What can be promised:

- A **setting registry** in the plugin: one record per mappable setting with `channel` (spawn flag, spawn env, managed `settings.json`, ACP config option), `applies` (spawn or turn), `status` (verified, candidate, excluded), `since` (agy version), validation, and a reason for exclusions. The registry is the single source for the zod schema, the dashboard, the docs table and the parity test (`assets/antigravity.schema.json`), replacing today's hand-maintained key lists.
- **One-way mapping**: `antigravity.json` generates spawn flags, spawn env and the managed profile's `settings.json`. The plugin never reads or writes the user's interactive `~/.gemini`.
- **Spawn-time versus turn-time** is explicit in the UI. A changed spawn setting marks the runtime "restart pending" instead of silently doing nothing.
- `AGY_CLI_AUTO_COMPACT_OVERRIDE` as `acp_auto_compact_override` with a validator (Section 4.6). The first candidates after it are `AGY_CLI_MODEL_API_MAX_RETRIES`, `AGY_CLI_MODEL_MAX_OUTPUT_TOKENS`, `AGY_CLI_CMD_OUTPUT_PERCENTAGE`, `AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS`, the likely `settings.json` keys (`enableTerminalSandbox`, `allowNonWorkspaceAccess`, `trustedWorkspaces`, `sandboxProxy`), `--include-default-customizations`, and `--process-per-session`, each behind a probe that confirms effect before it ships.

What cannot be promised, and why:

| Not mappable | Reason |
| --- | --- |
| Literally every agy knob | Many are undocumented names with unknown semantics, experimental, TUI-only, or version-specific. A registry with explicit exclusion reasons is more honest than an open pass-through. |
| `--settings` inline JSON | Verified to hang `agy acp` before `initialize` (1.5.32). Re-test on 1.6.0 before relying on or excluding it permanently; the managed `settings.json` file is the safer channel regardless. |
| `accept-edits`, `auto`, `--dangerously-skip-permissions`, `toolPermission` presets | They approve actions inside agy without asking OpenCode, bypassing the permission gateway. `acp_auto_approve` remains the only explicit bypass. |
| Credentials, token seeding, API keys in the JSON file | agy owns credentials. API keys, if used at all, pass through the environment. |
| Safety-filter, version-override and user-agent-override knobs | Excluded on policy grounds (Sections 3.3 and 4.3). |

Migration: `antigravity.json` has no version key and no migration facility today. Add `config_version`, keep reading removed native keys for one major version with a deprecation log, and ship a `doctor` report listing ignored keys.

### 6.2 R2: Multi-account with minimal TOS exposure

**Verdict: Feasible with constraints** for manual and technical-failover designs. **Not recommended**: automatic rotation triggered by quota exhaustion, which is what the legacy plugin did.

Why the legacy model does not carry over:

1. Under the agy-only design the plugin has no tokens, so there is no pool to rotate. The only unit of "account" is an agy profile.
2. A profile needs its own `$HOME` (Section 4.5), not just its own `--gemini-dir`.
3. The one written rule that touches rotation is Google APIs Terms 2.d (no attempt to circumvent documented limits). Whether it governs agy quota is unresolved, but a mechanism whose purpose is "continue when this account hits its limit" is the textbook shape of that clause. The same wording applies to the local enforcement correlation in Section 3.4.

Recommended design, ordered from safest to most contested:

| Level | Behavior | Risk posture |
| --- | --- | --- |
| P0 | One profile, the user's default `$HOME`. This is today's behavior. | Lowest |
| P1 | Named profiles, **manual selection** per OpenCode session or per agent (for example work versus personal). Each profile is added only through agy's own login. | Low; matches T3 Code's "one instance per account" |
| P2 | Quota advisory: the dashboard shows remaining 5-hour and weekly windows per profile and suggests a switch for the **next** session. The user confirms. | Low to moderate; the decision stays with the human |
| P3 | Automatic switch on **technical** failure only (profile process crashed, profile signed out). The plugin marks the profile "needs sign-in" and asks; it does not silently move the same prompt to another account. | Moderate |
| P4 | Automatic rotation on quota exhaustion. | **Not recommended** |

Hard rules for every level:

- Never move a prompt to another profile after a TOS, verification or license notice. The plugin already surfaces `tosDisabled` and `verificationRequired` flags; a notified profile is benched and the appeal URL shown, with no automatic retry elsewhere (that sequence would look like evasion and is not needed).
- No shared profile directories between people, no credential export or import, no pooling (section 6(c)).
- A conservative default profile cap. The number is a judgment, not derived from policy; the current README suggests two to five.
- Never present profile switching as a way to obtain more quota.

Engineering consequences of the per-profile `$HOME` finding (need a spike, Section 12):

- Commands that agy runs inherit the profile's `HOME`, so `git`, `ssh`, package-manager credentials and shell configuration of the real user disappear unless the profile directory links them. This is the main usability cost and a reason P0 should stay the default.
- agy conversation state is per profile. Switching profiles for an existing OpenCode session cannot use `session/load` of the other profile's conversation; the plugin must fall back to replaying context into a new agy session. Confirm that the existing session map supports replay for a changed profile before promising it.
- Keep one runtime and child registry per profile; `acp_max_concurrent_children` needs a global ceiling across profiles.

### 6.3 R3: `/antigravity` dashboard and settings menu

**Verdict: Feasible.**

| Panel | Data source | Notes |
| --- | --- | --- |
| Status | `agy login --status` (exit code and text), plus ACP `initialize` | Verified: prints an identity line and exits 0 or 1. The identity is personal data; mask it by default. agy 1.6.0 advertises `auth.logout` only, **not** `auth.status`, so ACP `auth/status` cannot be relied on. |
| Quota | `agy usage --json` as a subprocess per profile | Verified locally: top-level `response` (tab-separated text), `status`, and `command.data` with the structured groups. T3 Code reads `command.data.groups[].buckets[]` (`remaining_fraction`, `reset_time`, `window`). Requires agy 1.5.22 or later and OAuth personal or business sign-in; API-key and Agent Platform sign-ins have no account quota. Parse defensively (structured first, text fallback), cache with a short TTL, never poll in the background. |
| Profiles | Plugin-owned list | Create, rename, select, sign in, sign out, remove. No tokens stored. |
| Settings | `antigravity.json` through the setting registry | Edit, validate, show "applies next spawn" badges, show provenance and exclusion reasons. |
| Diagnostics | agy version, ACP capability probe, transport flags, last error | Basis of the `doctor` command (Section 7.1). |
| Models | ACP catalog refresh | Already exists; keep. |

Constraints: stock OpenCode 2.6.3 offers TUI commands, dialogs, toasts and RPC but no settings-page extension API, so the dashboard stays a dialog-driven menu (`ctx.keymap.layer`, `ctx.ui.dialog.*`, `ctx.client.rpc`). A host-rendered panel needs upstream support. The existing native menu code (account CRUD, verification flags, park and clear-limits, native quota sweeps) is removed, not repurposed; roughly 570 lines of `src/tui.ts` and `src/plugin/account-management.ts` are rewritten.

### 6.4 R4: Bridge agy auth into the dashboard or `opencode auth login google`

**Verdict: Feasible with constraints** for dashboard-driven sign-in. **Blocked / not recommended** for `opencode auth login google`.

| Route | Assessment |
| --- | --- |
| Dashboard "Sign in" spawns `agy login` (browser) or `agy login --no-browser` (prints a URL, accepts a pasted code) under the profile's environment, then re-checks `agy login --status` | **Feasible**; whether `--no-browser` works over plain pipes without a pseudo-terminal was not tested (no login was performed). Spike required. |
| ACP terminal authentication | agy 1.6.0 advertises auth methods `oauth-personal`, `gemini-api-key`, `agent-platform` and `terminal-login` (type `terminal`). The plugin does not advertise the `auth.terminal` client capability or implement `authenticate`. Implementing the ACP terminal flow is possible and standards-based, but still launches an out-of-band process; it adds protocol fidelity, not new capability. |
| In-band login through ACP `authenticate` | Only for non-terminal (agent) methods; agy's wire-level support for it is unconfirmed. Not a basis for design. |
| `opencode auth login google` | Core owns the `google` integration and its own method; a plugin can add a method alongside but cannot make the bare command resolve to it. The plugin's current method is the **native OAuth flow being removed**. Not an agy bridge. |
| A new integration id that wraps agy sign-in (for example `opencode auth login <new-id>`) | Plausible through the existing integration hook; unverified. Spike. |
| Reusing OpenCode credentials to seed agy, or exporting agy credentials into OpenCode | **Never.** It would put Antigravity credentials into third-party storage (section 6(a) territory) and creates credential drift. |
| Logout | ACP `logout` capability is advertised by agy, and `agy logout` exists; a per-profile sign-out is feasible. |

Legacy native credentials in `antigravity-accounts.json` are not transferable to agy. On migration, back the file up, offer to delete it, and never reuse its tokens.

## 7. Recommended Additional Features

| # | Feature | Why |
| --- | --- | --- |
| 7.1 | `doctor` command and startup capability probe: agy version against a supported range, auth status per profile, ACP capabilities, resolved setting provenance, ignored legacy keys | The installed agy moved from 1.5.32 to 1.6.0 within two days; version-aware probes turn silent drift into actionable messages |
| 7.2 | Quota awareness: remaining windows in the dashboard, optional low-quota toast, advisory switch suggestion (P2) | Replaces the legacy auto-rotation need with information, not circumvention |
| 7.3 | Context alignment: derive agy's compaction point and OpenCode's own trigger from one ratio, using the validated override | agy compacts at 512k by default while the plugin advertises 1,048,576; two uncoordinated compaction mechanisms are a correctness and cost risk |
| 7.4 | Setting registry with provenance, exclusions and a generated docs table | Single source of truth for schema, UI, docs and tests |
| 7.5 | Profile health and benching: stop on TOS, verification or license notices, show the appeal URL, record an incident entry | Keeps the plugin from compounding an enforcement action |
| 7.6 | Agent-loop guardrail tests: assert that no OpenCode tool definitions are forwarded to agy and that agy runs its own loop | Protects the section 6(b) boundary against future drift |
| 7.7 | Auxiliary request policy (`acp_aux_requests`): **owner decision routes auxiliary requests through agy** (`agy` default; `skip` or another provider remains optional): title, compaction summary and `generate` requests become agy turns | Using agy as inference for OpenCode's housekeeping is the gray area in Section 3.5; routing it through an unmodified agy session keeps the boundary inside the allowed runtime |
| 7.8 | Privacy and data notice in the README and dashboard: interactions may be reviewed by Google staff (Antigravity section 5), telemetry is disabled by the plugin | Honest disclosure; low effort |
| 7.9 | Config migration tool, `config_version`, legacy credential purge helper | Removes the largest migration cliff |
| 7.10 | Contract tests against an agy version matrix: fake-agy for CI, live smoke for release | Existing harness already covers most scenarios |
| 7.11 | Display-only tool-part host API for provider plugins, using the retained prototype patch; **opened as [`anomalyco/opencode#73708`](https://github.com/anomalyco/opencode/issues/73708) on 2026-12-20 after duplicate search** (related: #70022, #50406, #48644, #65419, #66354 and PR #68406) | Removes the `[tool]` text narration on supporting cores once upstream accepts an API; a quality-of-life item, not a prerequisite |

## 8. Rename Analysis

The owner chose the final name and repository relationship on 2026-12-20 (Section 13); this section records the analysis behind that decision.

### 8.1 Surfaces and impact

| Surface | Current | Impact and handling |
| --- | --- | --- |
| GitHub repository | `NoeFabris/opencode-antigravity-auth` upstream; the working repository is a fork | GitHub redirects old URLs after a rename; issues and pull-request history stay with the repository. Decide whether to stay a fork of upstream or detach, since the architecture now diverges from upstream's purpose. |
| npm package | `opencode-antigravity-auth` | Publish the new name; `npm deprecate` the old one with a pointer; make the old package's final release disable the native path |
| Plugin id | `opencode-antigravity-auth` | Same as package; effect on stored plugin state and saved selections is **not verified** |
| Provider id and model ids | `antigravity-acp/*` | **Keep.** Changing it breaks every saved model selection. |
| Config file | `antigravity.json` (project and user) | **Keep** (the requested design); add a new-name fallback only if desired |
| Slash commands | `/antigravity`, `/ag` | **Keep** (the requested design) |
| Install symlink | `~/.config/opencode/plugins/opencode-antigravity-auth` points at the repository | Repoint when the directory or id changes; the plugin loads `dist/index.js` so rebuild after switching |
| Auto-update checker | Hard-codes the npm package name | Retarget or remove |
| Docs and drift gate | README, ARCHITECTURE, feature logs, `docs/contracts/doc-contracts.json` | Update in the same commits; the drift gate will flag misses |

### 8.2 Name options

| Option | Pros | Cons |
| --- | --- | --- |
| `opencode-agy` | Short; names the real dependency; unmistakably not the old native plugin | `agy` is Google's CLI shorthand; reads as official without a disclaimer |
| `opencode-agy-acp` | Describes the mechanism; aligns with the retained `antigravity-acp` provider id | Longer; "ACP" is not obvious to end users |
| `opencode-antigravity-acp` | Search continuity and familiarity | Keeps using Google's product mark in the package name |
| A neutral brand (for example describing "bridge") | Avoids implying affiliation | No continuity; discoverability suffers |

**Owner decision (2026-12-20):** the final name is `opencode-antigravity-acp`, and the repository detaches from the upstream fork. State plainly in the README that the project is unofficial and independent. Retain the provider id `antigravity-acp/*`, the config file name `antigravity.json`, and the existing slash commands; package-naming and trademark questions remain outside this research.

### 8.3 Sequencing

1. Owner decision (2026-12-20): skip an early native-off release and build the complete agy-only loop before shipping it under `opencode-antigravity-acp`.
2. Execute the foundation, dashboard, and profile work while detached from the upstream fork; remove the native modules in the release that delivers the complete loop.
3. Keep the provider/model ids and config path for migration compatibility; ship `config_version` migration and `doctor` with the new release.
4. Deprecate the old npm package and point to the new one; verify OpenCode's rename/plugin-id behavior in spike S5 before release.

OpenCode's behavior when a plugin id or package changes (saved state, plugin lists, update checks) is not documented in the sources reviewed; Section 12 includes a spike.

## 9. Live Probe Ledger (2026-12-20)

All probes ran against the locally installed `agy` 1.6.0 with the user's default profile. No login, logout, update or settings write was performed. Temporary directories were removed afterwards. Personal data (an email address) appeared once in tool output and is deliberately excluded from this report.

| # | Probe | Result | Used in |
| --- | --- | --- | --- |
| P1 | Inspect `/usr/bin/agy` | 86-byte wrapper; real binary at `/usr/lib/antigravity-cli/agy` | 4.3 |
| P2 | Extract `AGY_CLI_*` names from the real binary | About 40 names including `AGY_CLI_AUTO_COMPACT_OVERRIDE` | 4.3 |
| P3 | `agy usage --json` | Succeeds; four buckets (Gemini and Claude/GPT, each 5-hour and weekly) with remaining percentage and reset time; structured `command.data` plus tab-separated `response` | 6.3 |
| P4 | ACP turn with `AGY_CLI_AUTO_COMPACT_OVERRIDE=1000` | Soft failure: `maxMessageTokens must be positive, got 0`, `stopReason: end_turn` | 4.6 |
| P5 | Same with `80%`, `800K` | Turn succeeds | 4.6 |
| P6 | Same with `abc` | Turn succeeds; value ignored | 4.6 |
| P7 | `agy login --status` under varied environments | Only a fresh `HOME` signs out; `XDG_CONFIG_HOME`, `GEMINI_HOME`, force-file-token-storage alone do not | 4.5 |
| P8 | `agy acp --gemini-dir <fresh>`, `initialize` then `session/new` | `session/new` succeeds; `authMethods` = `oauth-personal`, `gemini-api-key`, `agent-platform`, `terminal-login` (terminal); `agentCapabilities.auth` = `{logout}` only | 4.5, 6.4 |
| P9 | `agy acp --help`, `agy usage --help`, `agy login --help` | Flag set captured | 4.1, 6.3 |
| P10 | Baseline turn size | About 26,000 input tokens per minimal turn | 4.6 |

Cost disclosure: four tiny model turns were run on the user's own agy account (three `PONG` replies and one soft-failed turn). A fifth, longer check of whether the override moves the real compaction point was deliberately not run.

## 10. Corrections Applied During Review

These were found while cross-checking intermediate track outputs against primary sources or current code. They are listed so no later reader inherits the stale version.

| Stale claim | Correction |
| --- | --- |
| "The upstream owner warned and recommended three alternatives" | A user, `esaramago`, opened #634 and made the recommendation; the owner never commented |
| "Quota cannot be shown for agy" | ACP has no quota method, but `agy usage --json` is a supported out-of-band route (verified locally and in T3 Code) |
| "`acp_thought_level` defaults to `high` and overrides the selected tier" | Fixed and merged (PR #33); the key is optional and the variant tier wins |
| "`mode` is never set" | `plan` agent maps to agy `plan` mode; `accept-edits` and `auto` are intentionally never sent |
| "Elicitation and the permission bridge are not wired" | Both are wired (`connection.ts`, `runtime.ts`, `v2.ts`) |
| "`AGY_CLI_AUTO_COMPACT_OVERRIDE` is absent from the binary" | The earlier scan read the wrapper script; the real binary contains it |
| "`opencode auth login google --method antigravity` is a bridge to agy" | It runs the native OAuth flow being removed and shares nothing with agy |
| "`--gemini-dir` isolates credentials" | Credentials are scoped by `$HOME`; `--gemini-dir` isolates settings and state only |
| "All three alternatives have license mismatches" | Read from the `LICENSE` files: MIT, MIT, Apache-2.0, matching their READMEs; the API's non-SPDX label is a detector artifact |
| "The 2026-12-08 to 2026-12-11 disables were caused by pooling and impersonation" | An observed local correlation only; causation is not established |

Repository text to fix in a follow-up: README line 96 and `docs/analysis/2026-12-18-agy-config-mapping-audit.md` line 28.

## 11. Repository Impact and Risk Register

### 11.1 What changes in the code base

| Area | Disposition |
| --- | --- |
| `src/plugin/acp/**` (about 39 source files plus tests, including host adapters) | Keep; this is the new core |
| `src/plugin.ts` fetch interceptor and everything behind it: `request*.ts`, `thinking-recovery.ts`, `recovery.ts`, `accounts.ts`, `rotation.ts`, `quota*.ts`, `refresh-queue.ts`, `token.ts`, `auth.ts`, `search.ts`, `project.ts`, `cache*`, `stall-*`, `discovery-gate.ts`, `incident-log.ts`, `debug.ts`, `version.ts`, `core/streaming/`, `transform/model-resolver.ts`, `config/models*.ts`, `account-management.ts`, `account-rpc.ts` | Remove (roughly 45 modules, a majority of `src/`) |
| `src/antigravity/oauth.ts`, `src/plugin/server.ts`, `src/plugin/cli.ts`, `src/constants.ts` (client id and secret, Hub User-Agent, endpoints) | Remove; this also removes the hard-coded OAuth client credentials and the identity claim from the repository |
| `src/v2.ts` | Refactor: drop native provider, OAuth method, native `model.transform` and `aisdk` hook, `google_search`; keep ACP registration, hooks, gateways, disposal |
| `src/tui.ts` | Rewrite as the agy dashboard (Section 6.3) |
| `src/plugin/config/schema.ts` | Split; about 40 native keys become obsolete; add `config_version`; regenerate the JSON schema asset |
| `src/plugin/storage.ts` | Keep the locked-file infrastructure; drop account metadata; add profile list storage (non-secret) |
| `src/hooks/auto-update-checker/` | Retarget or remove |
| Dependencies | Candidates for removal (verify with the knip gate): the OAuth client library used only by the native flow |
| Tests | Native suites removed with their modules; `v2.test.ts` and `schema.test.ts` refactored; new tests for registry, profiles, usage parser, validators |

### 11.2 Risk register

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Enforcement action despite ACP wrapping (no safe harbor; terms can change) | Unknown | Antigravity access suspension (stated scope) | Supported interfaces only; guardrail tests (7.6); aux policy (7.7); stop-on-notice (7.5); no identity or safety overrides |
| agy surface drift between releases | High | Broken mappings, soft failures | Registry `since` versions, probe on startup, `doctor`, version matrix tests |
| Soft-failure error text mistaken for model output (as in P4) | Medium | Confusing turns | Up-front validation; detect known executor-error patterns |
| Per-profile `$HOME` breaks the agent's tooling | High for P1 and above | Poor usability | Keep P0 default; documented profile linking; spike first |
| Rename or plugin-id change breaks installs and saved selections | Medium | User friction | Keep provider and model ids; deprecation release; migration notes; loader spike |
| Credentials left behind in `antigravity-accounts.json` | Medium | Stale secrets on disk | Purge helper after migration |
| Quota polling looks like abusive traffic | Low | Rate limiting | On-demand with short cache, no background sweeps |
| Compaction mismatch between agy and OpenCode | Medium | Cost, lost context | 7.3 alignment |
| Dashboard feature loss for users who liked pooled rotation | High | Churn | Explain the policy rationale; offer P1 and P2 |

### 11.3 Provider-independent plugin compatibility and upstream API gap

Follow-up source inspection (2026-12-20) examined whether a provider-neutral plugin such as `deid` works when the selected model is `antigravity-acp/*` running `agy acp`. No live `deid` plus ACP end-to-end run was performed; the findings below are source-level.

| Plugin capability | Native provider | `antigravity-acp` / agy | Source-level reason |
| --- | --- | --- | --- |
| Masking through semantic `session.hook` events (`prompt`, `context`, `compaction`, `title`, `generate`) | Yes | Yes for model requests dispatched through those hooks | Core triggers these hooks while preparing the request, before the ACP transport sends the turn. |
| Transport masking or display restoration through `http.request` / `http.response` | Yes | Not invoked for the ACP SDK fetch | `src/v2.ts` registers `ctx.aisdk.hook("sdk")` and replaces the SDK with `createGoogleGenerativeAI({ fetch: acpTransport.fetch })`. Core's `http.request`/`http.response` hooks wrap the native SDK HTTP transport; the plugin-supplied fetch bypasses that wrapper. |
| Tool-argument restore through `tool.execute.before` | Yes for OpenCode-executed tools | No for agy's own tools | agy executes its own tool loop; OpenCode does not receive a local tool execution event for those calls. |
| Shell restore through `shell.create.before` | Yes for OpenCode-created shells | No for agy's shells | Same reason: agy owns process execution inside its runtime. |
| Display restoration of placeholders | Via `http.response` | Not available | No provider-neutral model-output hook exists; placeholders can remain visible in chat. |

Consequences for `deid` on ACP:

- The semantic hooks mask prompt and context content before dispatch, so the initial outbound request path is covered without transport interception.
- The round trip is incomplete: placeholders emitted into tool arguments can reach agy's tool executor un-restored, so tools can act on placeholder paths or commands, and displayed output is not reliably restored.
- `deid` is therefore best classified as a hybrid plugin with partial ACP support, not a universal plugin.

The owner approved a three-class plugin rule, now recorded in `~/.config/opencode/AGENTS.md` under `## OpenCode Plugin Classification`:

| Class | Dependency boundary | Rule |
| --- | --- | --- |
| Provider-neutral (universal) | Semantic host contracts only: semantic session hooks, commands/RPC/TUI, storage, and tool/shell hooks only where the host actually invokes them for that runtime. | Requires a capability matrix and verification against at least one native/standard provider and one external-agent runtime such as `antigravity-acp`. |
| Provider-bound (OpenCode-native) | HTTP request/response hooks, `ctx.aisdk.hook("sdk")`, provider headers/body framing, SSE/WebSocket parsing, and OpenCode-owned tool or shell execution. | Must declare native dependence and cannot claim universal compatibility. |
| Runtime provider | Model provider plus an external agent runtime and protocol boundary. | Must document which host hooks and capabilities the external loop traverses. |

Hybrid plugins keep provider-neutral behavior in a core and put provider-bound behavior in explicit adapters; they do not ship as two independently auto-loaded plugins.

Upstream API gap: OpenCode v2.6.3, v2.6.4, and v2.6.5 plugin host source expose no `toolPart` method in `packages/core/src/plugin/host.ts`. The retained route-3 prototype (`~/.local/state/opencode-work/acp-tool-parts/core-route3.patch`) adds `ctx.session.toolPart.start/complete/fail`, marks parts `displayOnly`, publishes through canonical session tool events, removes display-only parts in `toLLMMessage`, and keeps `needsContinuation` false. Upstream issue [`anomalyco/opencode#73708`](https://github.com/anomalyco/opencode/issues/73708) was opened on 2026-12-20 after a duplicate search; related prior items are #70022 (provider-executed result metadata), #50406 (append external turns, closed), #48644 (display-only notices), #65450 (stream control hooks), #65419 and #66354 (ACP client/provider requests), and PR #68406 (built-in ACP turn backend). A separate future request for a provider-neutral model-output hook, needed to remove `deid`'s display-restoration dependence on `http.response`, was not opened.

## 12. Staged Roadmap and Spikes

Each phase ends with unit, integration and live end-to-end verification as required by the repository's E2E mandate (fake agy in CI, `script/test-acp-integration.mjs` live against the real binary, `NOT PERFORMED` with the exact blocker when a path cannot run).

### Phase 0: Spikes (short, throwaway, no merges)

| Spike | Question | Exit criterion |
| --- | --- | --- |
| S1 Profile `$HOME` | Can a profile directory carry linked dotfiles so agy-run commands still work? Does `agy login --no-browser` work over pipes? | Documented working recipe or documented rejection |
| S2 Managed `settings.json` | Which keys change `agy acp` behavior in a generated managed profile? | Per-key verified/not-verified table |
| S3 Compaction | Does the override change the real compaction point; what is a safe floor? | Measured threshold and a validator range |
| S4 Auth hook | Can an integration id wrap agy sign-in in `opencode auth login`? | Yes/no with a minimal example |
| S5 Rename behavior | What does OpenCode do when a plugin package or id changes? | Documented behavior |
| S6 Replay | Can the session map replay context into a new agy session for a different profile? | Confirmed or required work listed |

### Phase 1: Removed by owner decision

No early native-off release. The owner chose to build the complete agy-only loop (foundation, dashboard, and profile policy) and ship it under the final name once the full loop is complete. The former exposure-reduction release is not scheduled.

### Phase 2: Foundation (major version, `opencode-antigravity-acp`)

Setting registry, `antigravity.json` v2 with migration, `doctor`, compaction override with validator and alignment, correction of the inaccurate documentation. Work proceeds in the detached repository; native modules are removed in the release that ships the completed loop.

### Phase 3: Dashboard

Rewrite `/antigravity`: status, quota via `agy usage`, settings editor, diagnostics. Sign-in through the dashboard subprocess.

### Phase 4: Profiles (conditional on S1 and S6)

The owner accepted per-profile `$HOME` isolation. P0 remains the default; P1 manual profiles is accepted, P2 advisory follows, and P3 conservative technical failover (never quota-triggered) applies only if S1 and S6 support it. P4 stays out of scope.

### Phase 5: Compatibility and release

Final package name `opencode-antigravity-acp`, deprecated old package, symlink and docs updates, and migration verification. The complete loop ships after these phases pass.

## 13. Decisions Recorded and Open Questions

Decisions recorded from the owner on 2026-12-20:

| Topic | Decision |
| --- | --- |
| Final name | `opencode-antigravity-acp` |
| Repository relationship | Detach from the upstream fork |
| Profile isolation | Accept per-profile `$HOME` isolation; P0 remains default, P1 manual profiles accepted, P4 excluded |
| Auxiliary requests | Route through agy (`acp_aux_requests` default `agy`; `skip` or another provider remains optional) |
| Release sequencing | No early native-off release; ship when the complete agy-only loop is ready |
| Plugin classification | Apply three classes plus explicit adapters, capability matrix, and native plus external-runtime verification to global plugin-authoring rules; recorded in `~/.config/opencode/AGENTS.md` under `## OpenCode Plugin Classification` |
| Upstream follow-up | Search duplicates, then open a GitHub issue for the display-only tool-part host API; opened [`anomalyco/opencode#73708`](https://github.com/anomalyco/opencode/issues/73708) |

Open items not yet authorized:

1. Opening a separate upstream request for a provider-neutral model-output hook for placeholder display restoration.
2. Project implementation, repository rename, package/config/credential migration, or release beyond this research report.
3. Executing spikes S1 through S6.

## 14. Sources

Official and protocol documents (accessed 2026-12-18):
- https://antigravity.google/terms
- https://policies.google.com/terms
- https://developers.google.com/terms
- https://ai.google.dev/terms
- https://policies.google.com/terms/generative-ai/use-policy
- https://policies.google.com/terms/service-specific
- https://antigravity.google/docs/cli/reference/
- https://antigravity.google/docs/cli/acp/
- https://antigravity.google/docs/ide/extensions/acp/
- https://antigravity.google/docs/cli/modes/
- https://antigravity.google/docs/permissions/
- https://antigravity.google/docs/sandbox/
- https://antigravity.google/docs/mcp/
- https://antigravity.google/docs/settings/
- https://antigravity.google/docs/install
- https://agentclientprotocol.com/protocol/v1/authentication.md
- https://agentclientprotocol.com/protocol/v1/initialization.md
- https://agentclientprotocol.com/protocol/v1/schema.md
- https://docs.opencode.ai/docs/plugins

Ecosystem:
- https://github.com/NoeFabris/opencode-antigravity-auth/issues/634
- https://github.com/pingdotgg/t3code
- https://github.com/stablyai/orca
- https://github.com/herdrdev/herdr

OpenCode source and issue tracker (accessed 2026-12-20):
- https://github.com/anomalyco/opencode/issues/73708
- https://github.com/anomalyco/opencode/issues/70022
- https://github.com/anomalyco/opencode/issues/50406
- https://github.com/anomalyco/opencode/issues/48644
- https://github.com/anomalyco/opencode/issues/65450
- https://github.com/anomalyco/opencode/issues/65419
- https://github.com/anomalyco/opencode/issues/66354
- https://github.com/anomalyco/opencode/pull/68406
- OpenCode v2.6.3, v2.6.4, and v2.6.5 source inspected at `packages/core/src/session/model-request.ts`, `packages/core/src/aisdk.ts`, and `packages/core/src/plugin/host.ts`

Local evidence: `docs/analysis/2026-12-12-account-verification-tos-risk.md`, `docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md`, `docs/analysis/2026-12-18-agy-config-mapping-audit.md`, `docs/ARCHITECTURE.md`, `src/plugin/acp/**`, `src/v2.ts`, `src/tui.ts`, `src/plugin/config/schema.ts`, `~/.config/opencode/AGENTS.md` (`## OpenCode Plugin Classification`), `~/.config/opencode/plugins/deid/index.ts`, `~/.local/state/opencode-work/acp-tool-parts/core-route3.patch`, and the live probes in Section 9.
