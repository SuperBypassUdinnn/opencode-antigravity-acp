# Changelog

## [Unreleased]

### Added
- Login-driven staging add-account flow (`accountAddStart` / `accountAddComplete`): clicking **Add account...** signs in inside an isolated `<profilesDir>/.staging-<uuid>/home` directory with no user-supplied ID and no saved-account cap (`acp_max_concurrent_children` continues to cap live `agy acp` children). New accounts promote atomically with a UUIDv4 ID and v2 owner marker; duplicate emails refresh existing `antigravity-oauth-token*` files via atomic `renameSync` while preserving the existing ID, session bindings, and `account/health` bench, and dispose the live `agy acp` stack best-effort.
- Normalized SHA-256 email hash store (`account/email-hashes` in `ctx.storage`) for offline duplicate detection without storing plaintext emails in config, storage, or logs.
- Zero-account support: fresh installs start with `accounts: {}` and `default_account: ""` (unless `legacyMode` escape hatch is active); startup hides `antigravity-acp` models, the TUI hides them immediately via `filterModel` and displays `ag: no account`, and requests fail locally with `NO_ACCOUNT_ERROR_MESSAGE` without spawning `agy acp` or creating directories.
- The plugin logger appends `warn` and `error` entries to a JSONL diagnostics file under the plugin state directory (`logs/diagnostics.log`) even when console and TUI logging are disabled, so production incidents stay diagnosable.
- New user-only `acp_home_mirror` setting (default `["config/skills.json", "config/mcp_config.json"]`) mirrors allowlisted user-level Gemini config assets from `<REAL_HOME>/.gemini` into each derived profile root via symlinks so edits take effect immediately while credential and state paths stay rejected.
- `analyzeWorkspaceRuleDedupe` logs structured `debug` miss reasons (`stripped`, `no-header-prefix`, `no-workspace-dir`, `header-not-found`, `unreadable-or-empty`, `content-mismatch`, `boundary-rejected`) in `AcpRuntime` without emitting prompt contents, enabling live diagnosis of duplicated workspace `AGENTS.md` blocks.
- `acp_mcp_transport` setting (`"bridge"` default, `"native"` escape hatch): bridge mode routes OpenCode MCP tools, resources, and prompts only through the single `opencode-tools` loopback bridge, ignores `config/mcp_config.json` in `acp_home_mirror`, suppresses the native MCP catalog (`agy usage --json` stays MCP-free), and keeps MCP exposure independent of `acp_tool_expose`/`acp_tool_expose_allowlist` (`HARD_DENYLIST` still applies).
- Bridge MCP surfaces (`ACP_MCP_SURFACES`, comma-separated, always retaining `tools`): `tools`, `resources`, and `prompts` through new loopback POST routes (`/resources/list`, `/resources/templates/list`, `/resources/read`, `/prompts/list`, `/prompts/get`) requiring `_meta["antigravity.google/conversation_id"]` resolving to a non-aux session (403 otherwise); hosts without `ctx.session.tool` fail closed without native MCP fallback, and hosts lacking the resources/prompts `ctx.mcp` methods degrade to tools-only with a warning.
- Bridge catalog signature tracking and debounced reload: sha256 signature over selected servers, exposed tool ids, and resources/templates/prompts surfaces, recomputed on `ctx.tool.transform`, `mcp.resources.changed`, `mcp.prompts.changed`, and observed sessions; changes force `session/load` through `requestMcpRefresh` generation on the next primary turn, with reload failures recorded as diagnostics only.
- Bridge-mode mirror handling: `config/mcp_config.json` ignored in `acp_home_mirror` with a diagnostic, verified plugin-owned mirror symlink removal only, foreign symlinks and regular files preserved with warnings, and custom/legacy Gemini-root warnings without modifying user files.
- Doctor/TUI MCP diagnostics: transport, bridge active/surfaces/degraded/missingHostApis/failClosedReason, ignored home-mirror entries, custom-root warnings, mirror diagnostics, and reload failures (content-free; raw paths only in structured diagnostic fields).

### Changed
- Dashboard dialogs now render through `ui.dialog.show` as uniform centered custom cards matching the host `DialogLayout` (inset 3, muted body, raised edge-to-edge footer band, right-aligned action labels and key hints), with automatic vertical centering, redundant `Close` actions and `esc close` footer hints removed; Quota stays on `size: "medium"` with compact one-line cache and bucket rows (`95.00% left · resets 28 Dec 06:29 (2d 13h 35m)`).
- Settings groups the seven rarely edited keys (`acp_min_version`, `acp_tool_narration`, `acp_mcp_scope`, `acp_gemini_dir`, `acp_native_subagent_allowlist`, `acp_native_shell_allowlist`, `acp_revert_max_forks_per_process`) under **Advanced settings...** reusing the same typed editor loop; the `agy_path` description and prompt clarify that it accepts a command name in `PATH` or an absolute path.
- Add account and Re-auth share a combined login card showing the sign-in URL and code input together: the URL auto-opens in the browser fail-open, `alt+c` / `ctrl+shift+c` copies the URL with inline feedback, enter submits, and cancel calls `accountAddCancel` when applicable. Server `verificationUrl` failures (`tos_disabled`, `license_required`, or generic verification) now render an actionable verification card (auto-open, `o` reopen, `alt+c` copy) instead of a generic failure alert.
- **Breaking: Multi-account redesign (Config v3).** `config_version` bumps from `2` to `3` (39 keys down to 36): `profiles` is renamed to `accounts` and `default_profile` is renamed to `default_account`. Automatic one-way `v2 -> v3` migration (`migrateUserConfigV2ToV3`) creates a verified mode `0600` backup inside `legacy-backups/` (mode `0700`), preserves existing account keys and unknown third-party keys, drops retired keys into diagnostics, and migrates `ctx.storage` keys `profile/session-bindings` -> `account/session-bindings` and `profile/health` -> `account/health` via copy-then-delete while leaving `acp/session/*` untouched.
- **Breaking: Dashboard RPC v3 (`accounts/*`).** Replaced profile RPC methods with `accounts`, `accountAddStart`, `accountAddComplete`, `accountReauthStart`, `accountReauthComplete`, `accountLoginStatus`, `accountSelect`, `accountSetDefault`, `accountDelete`, `accountRetryAfterReview`, and `accountModels` (17 methods total including `status`, `quotaGet`, `settingsList`, `settingsSave`, `migrate`, and `doctor`). Removed `profileCreate` and `profileRename`.
- **Dashboard UI and email-first footer.** Renamed **Profiles** to **Accounts** with **Add account...** as the primary action, removed **Create profile...** and **Rename**, made migrated `system` uniformly deletable outside `legacyMode` (including down to zero accounts, with default auto-promotion toast when another account remains), and simplified footer display to `acp_footer_show_email` (full email at `>= 96` columns, local-part below `96`, legacy slug or UUID prefix fallback) and `acp_footer_show_quota`.
- Uniform profile roots: under the default `acp_mcp_scope: "managed"` with empty `acp_gemini_dir`, derived accounts (including migrated `system` at `<profilesDir>/builtin/home`, mode `0700`, v2 owner marker) pin file-token storage and pass `--gemini-dir <account.home>/.gemini`. Any legacy managed Gemini root is moved once via `rename` (with `.migrated-from-managed` marker and fail-open fallback to legacy real-HOME mode on error). **Upgrade note:** after legacy root migration succeeds, the migrated account requires a one-time sign-in via `Accounts -> Re-auth`; non-managed scopes or explicit `acp_gemini_dir` preserve legacy real-HOME behavior.
- The ACP elicitation form wait is bounded (five minutes, module constant): a form that never settles no longer hangs the whole agy turn. On timeout the form is cancelled and the elicitation is answered with an error, so agy falls back to its numbered text question and the turn ends. This supersedes the 3.0.0 "no timeout" decision in a bounded form: the removed 30-second bound was too aggressive for a human answering a rendered form, while no bound at all turned an unrenderable form into a permanently stuck session (observed live on 2026-12-25 with agy 1.6.3).
- **Verification note:** Live end-to-end verification of the Config v3 multi-account flow against real `agy` (migration of live config, new/duplicate **Add account...**, mid-flow cancel cleanup, and zero-account empty state) is `NOT PERFORMED` (owner-driven).

### Removed
- Retired `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile` into `OBSOLETE_CONFIG_KEYS` (dropped during `v2 -> v3` migration and explicit saves).
- Removed **Create profile...** and **Rename** from the dashboard UI and `profileCreate` / `profileRename` from `AntigravityDashboardRpc`.

### Fixed
- `QuotaService` runs `agy usage --json` in an isolated temporary `HOME` that symlinks only the account's `.gemini/antigravity-cli` (and optional `.config/antigravity`) state, keeping `.gemini/config` absent so quota refreshes no longer load the mirrored global MCP configuration or spawn MCP/gopls stacks; concurrent quota fetches for the same account coalesce into one command, and the temporary home is always cleaned up.
- The dashboard `status` RPC resolves `accountEmail` for both the default and session accounts; Status and its dashboard menu description no longer render a separate Login line (account labels already carry the email identity), Doctor's Active account line shows the cached account email with clear fallback to the short account ID, delete/reauth confirmations avoid duplicate email text, and non-actionable status/diagnostic copy omits raw home paths while plugin-owned delete confirmations and manual login instructions keep them.
- `analyzeWorkspaceRuleDedupe` accepts an optional `maskForMatch` callback (wired from `DeidActivation.maskText`) so workspace `AGENTS.md` blocks pseudonymized upstream by the host `deid` plugin are still stripped fail-closed in the masked space without unmasking the prompt, eliminating duplicate `AGENTS.md` billing.
- The dashboard `status` RPC resolves the login state and account email from the session's active profile instead of the built-in profile, so the footer badge and the Status dialog no longer show the built-in profile's identity on a named profile.
- Claude Opus 5.5 and Sonnet 5.5 advertise a 1,000,000-token context window (agy reports `usage_update.size` 1,000,000 for Sonnet 5.5 on every profile; Opus 5.5 is owner-directed pending an observed record). The former 200K advertisement made OpenCode auto-compact a 356K session after a model switch and truncate its newest context.
- Per-session bridge tokens and compaction guard: bridge mode mints reusable bearer tokens per primary `openCodeSessionID` so `resources/*` and `prompts/*` work when `agy` omits `_meta["antigravity.google/conversation_id"]`, while keeping `tools/call` and the global token strict, enforcing same-session `_meta` checks, and rejecting calls with `403 compaction_in_progress` during in-place compaction.
- Bridge transport diagnostics: fail-closed reason (`missing_session_tool` / `bridge_start_failed`), degraded tools-only mode with `missingHostApis`, mirror cleanup status per entry, and custom-root warnings are surfaced through `bridgeRuntimeStatus` in the doctor report and TUI doctor view; `native` mode remains available as an escape hatch.

### Verification note

Live end-to-end verification in bridge mode passed after adding per-session bridge tokens (`21` -> `1` descendant under `agy acp`, `config/mcp_config.json` symlink cleanup, degraded vs full `active surfaces: tools, resources, prompts` host detection, bridged tool call and resource list/read). Whether `agy` exposes MCP prompts to the model remains unverified.

## [3.0.0] - 2026-12-21

### Added
- ACP-only release: single inference path through Google's official `agy` binary over the Agent Client Protocol (ACP); native fetch interceptor, OAuth flow, request transformation, account rotation, and `google_search` removed.
- Provider and plugin id `opencode-antigravity-acp`; provider id `antigravity-acp`; config filename `antigravity.json`; commands `/antigravity` and `/ag` unchanged.
- Config schema v2 with setting registry, provenance tracking, user-only profile keys, and explicit migration write path with `0600` backups in `0700` `legacy-backups/`.
- Named profiles with isolated `$HOME`, dotfile allowlist linking, HOME ownership validation, and persistent session bindings; `default` uses real `$HOME` and is not counted toward `max_profiles`.
- Per-profile ACP runtime routing with auxiliary session isolation (`title`, `compaction`, `generate`), tool-free auxiliary turns, and S7 enforcement.
- Persistent notice benching (TOS, verification, license) cleared only through explicit `retry after review`.
- On-demand quota usage with 60-second cache, never polling; profile-scoped `agy login`/`--status` auth commands.
- Compaction override validation (`50%`-`95%` or >=128K tokens) with model-window alignment and S3 effective fallback; soft-failure detection.
- Rewritten `/antigravity` dashboard (status, profiles, quota, settings, doctor, migrate) and dashboard RPC.
- Tool display: native tool parts when the host capability exists, text narration fallback; `docs/COMPATIBILITY.md` added.
- Doctor diagnostics and startup cleanup wiring; legacy `antigravity-accounts.json` cleanup with verified backup.
- `docs/MIGRATION.md` added; README, ARCHITECTURE, and ANTIGRAVITY_API_SPEC rewritten for the ACP-only release.

### Changed
- Existing `[Unreleased]` ACP-only features are now the 3.0.0 release; see the Added bullets above.
- The ACP question bridge no longer times out after 30 seconds: the OpenCode form waits until the user replies, cancels, or the session ends, matching the built-in question tool.
- The ACP provider now narrates tool calls with one short `[tool]` line per tool call by default (`acp_tool_narration: "summary"`): the label is agy's `toolSummary` or the tool title, truncated to 60 characters, and a failed, errored or cancelled call adds one failure line naming the status. The previous per-status-change narration stays available through `acp_tool_narration: "full"`, and `off` disables tool narration entirely.
- `acp_mcp_scope` default changes from `isolated` to `managed`.
- The ACP permission bridge now answers `session/request_permission` through OpenCode's permission rules; an allow answer grants execution in agy. The session stays in `default` mode, and the ACP answer no longer answers the handshake only.
- Identity-signal failures (TOS disable, verification required, auth failure) that surface during prompt dispatch or completion now deliver the failure inside the stream and set the account flags (`tosDisabled`, `verificationRequired`) instead of rejecting `fetch`, because `AcpTransport.fetch` returns the SSE response before the turn completes.
- ACP models now advertise the native Antigravity limits for the same family (`antigravity-gemini-4-neon` and `antigravity-gemini-4-hydrogen` → context 1048576, output 262144) instead of the OpenCode defaults, so the session compaction trigger is derived from the advertised limit via `trigger = limit − reserve` (measured ACP session window: limit 1048576, reserve 157286, compactionTrigger 891290) instead of collapsing to 180000 under the OpenCode default limit of 200000.
- ACP model migration: the tiered ACP model ids are replaced by family ids with native variants, for example `antigravity-acp/gemini-4-hydrogen-high` becomes `antigravity-acp/gemini-4-hydrogen` with the variant `high` selected in the model picker. A saved selection of a tiered id needs one re-selection. `acp_thought_level` is now an optional override with no default; the selected variant drives the session's thinking level, falling back to `acp_thought_level` when the variant carries no tier and to agy's own default when neither is set.

### Fixed
- ACP tool narration now puts each narrated tool call on its own line. Consecutive `[tool]` lines were emitted as one text run without a separator, so several tool calls appeared stacked on a single line.
- ACP variant tier resolution: the selected variant is taken from the model reference the `model.request` hook forwards as the `x-opencode-model-variant` header (authoritative), with the request body's thinking config as the fallback; an unknown variant id is ignored and never sent to agy. Previously the transport read only the body, so a variant such as `#low` produced no `thought_level` config option and agy's default applied instead.
- The published JSON schema (`assets/antigravity.schema.json`) now includes every configuration key, including the full `acp_*` family (`acp_tool_narration`, `acp_thought_level`, `acp_mcp_scope`, and the rest), so editor `$schema` completion and validation cover the ACP settings. A parity test fails when the generated asset and the zod schema diverge.

## [2.5.0] - 2026-12-14

### Added

- The ACP transport no longer lets the `agy` child inherit the user's MCP registry; the default scope is `isolated` and it is restored with `acp_mcp_scope: "inherit"`.
- The `isolated` scope also drops personal Antigravity customizations; use `acp_mcp_scope: "custom"` with `acp_gemini_dir` for a curated root.
- ACP models are hidden when the `agy` CLI is missing or older than `acp_min_version`.
- The child is torn down as a process group, telemetry is disabled, and at most 4 ACP children run per OpenCode process.
- Model fidelity: the OpenCode-selected model is applied to the agy session via `session/set_model` after every session establishment (fresh, respawn, fork, replay-fresh), with a tier-suffix fallback to the base model id (for example `gemini-4-hydrogen-high` retries as `gemini-4-hydrogen`); agy canonicalizes the echoed id and a rejected `set_model` never fails the turn.
- Tool execution is opt-in and risky: `acp_auto_approve: true` spawns `agy acp` with `--dangerously-skip-permissions`, letting agy's tools run without asking; default `false` keeps `acp_permission_fallback` (`deny`) as the only permission answer, so ACP models stay chat-only and no tool is granted implicitly — the ACP permission answer answers the handshake only and never grants internal permission.
- Documentation: the ACP model boundary, model fidelity, and opt-in tool-execution policy are documented in README.md and the ACP transport section of docs/ARCHITECTURE.md.

## [2.4.0] - 2026-12-12

### Added

- New ACP transport `antigravity-acp` that delegates the entire Google client identity to the official `agy` CLI over the Agent Client Protocol: the plugin performs zero requests to Google endpoints, and agy's own login (`agy login`) is the credential. Account risk on the agy side (TOS disable, verification challenge, quota exhaustion) is still possible and is surfaced as failed turns with persisted flags; this is a design property of the transport boundary, not a safety guarantee.
- Five config keys: `agy_path` (default `"agy"`), `acp_min_version` (default `"1.5.22"`), `acp_sandbox` (default `false`), `acp_idle_ms` (default `600000`), `acp_permission_fallback` (default `"deny"`).

### Non-goals (v1)

- No multi-account rotation or automated account switching; switching is manual at the agy level.
- No managed runtime download of `agy`; the user installs it on PATH.
- No in-plugin login relay (`agy acp --login` orchestration); the user signs in with `agy login` in a terminal.

### Permission fallback

- `acp_permission_fallback` defaults to `deny`: tool permission requests from agy are denied by default until the user sets `allow`. No approval handler is wired in v1.

## [2.3.0] - 2026-12-12

### Added

- `sanitize_payload_scope` scope extension (default `all`): competing-client fingerprint sanitization now also runs over tool descriptions and contents text; tool names and thinking parts are never rewritten.
- Optional compact system prompt (`compact_system_prompt`, default `false`): rebuilds `systemInstruction` as the preserved Antigravity identity plus a truncated instruction block ending with a `[... truncated ...]` marker; size controlled by `compact_system_prompt_chars` (default 8000).
- Optional native-shaped envelope (`native_envelope`, default `false`, experimental): native `requestId` (`agent/<id>/<ts>/<trajectory>/<step>`), negative int64 `sessionId`, and one `functionDeclaration` per tool object; `labels` omitted because native `model_enum` values are unknown internal placeholders.

### Known limitations

- None of these surfaces fix an existing `TOS_VIOLATION` account disable.

## [2.2.0] - 2026-12-12

### Added

- `rotate_on_risk_signal` (default false): TOS_VIOLATION and verification-required 403s stop the turn instead of rotating to another account. Set it true to restore legacy rotation.
- Account-scoped signature sessions: the signature session key now includes an account key (`account.id` or the SHA-256 of `account.parts.refreshToken`) so a mid-turn account rotation cannot replay signatures from another account's wire session.

### Changed

- Hard-stop circuit breaker: TOS and verification rejections fail the turn immediately unless `rotate_on_risk_signal` is true.
- Verification probes are diagnostic only; re-enabling an account requires the explicit confirm action after completing the browser challenge.
- Conservative traffic defaults: `request_jitter_max_ms` 0 -> 750, `max_requests_per_account_per_hour` 0 -> 30, `switch_on_first_rate_limit` true -> false, `free_tier_first` true -> false, `thinking_warmup` new/false.
- Attempt budget 120 -> 6 and bare-429 cap 24 -> 3.
- Filtered quota sweeps: sweeps now skip accounts that are disabled, verification-flagged, TOS-benched, parked, or license-benched, and are paced between account fetches instead of repeating per location.

### Fixed

- License/eligibility benches (`CODE_ASSIST_ELIGIBILITY`, `SUBSCRIPTION_REQUIRED`) cap at 3 accounts per turn (`MAX_LICENSE_BENCH_ACCOUNTS`) before the turn fails.

## [Unreleased]

### Fixed

- Fixed Issue #89 (data loss prevention when accounts file is unreadable):
  `loadAccounts()` previously returned `null` on any error (permission denied,
  corrupted JSON, invalid schema) identically to `ENOENT` (file not found).
  A subsequent login would treat `null` as an empty pool and overwrite the
  entire file with just the new account. `loadAccounts()` and `loadAccountsUnsafe()`
  now throw `AccountFileUnreadableError` with actionable recovery instructions
  when the file exists but cannot be read or parsed, aborting the operation
  instead of overwriting existing accounts. In addition, `saveAccounts` and
  `saveAccountsReplace` now maintain an automatic `antigravity-accounts.json.bak`
  backup copy before replacing the file. All 25 pending TODOs in `persist-account-pool.test.ts`
  are now implemented and verified.
- The Antigravity endpoint silently rejects requests whose system instruction
  carries fingerprints of competing agent clients (isolated by replaying a
  captured failing request: the literal tool namespace `tools.opencode`,
  injected via a user's AGENTS.md MCP-catalog docs, flipped an otherwise
  byte-identical request between 200 and a bare 429 RESOURCE_EXHAUSTED, and
  "You are opencode" / "You are claude code" identity claims do the same, while
  neutral system text of any size passes). The system instruction is now
  sanitized before sending: the namespace becomes `tools` and identity claims
  become "You are the coding agent". Every sanitization is recorded in the
  debug log under `[PromptSanitizer]`.
- The bare-429 capacity cap threw its error, but the account rotation absorbed
  it as one more rotation signal: the 2026-11-15 storm log shows the cap
  throwing from attempt 25 onward while the request kept cycling to attempt
  121, where only the attempt budget stopped it. Request-wide failures now
  re-throw through the rotation, and the cap is tunable via
  `OPENCODE_ANTIGRAVITY_MAX_BARE_429S`.
- The per-attempt retry diagnostics introduced with the attempt budget
  (`attempt #N`, `round=`, `rotate idx=... reason=...`, upstream response
  timing and status, per-attempt exceptions) were buffered for the TUI thinking
  view only and never reached the debug file, so a request storm showed 91
  request bodies with zero per-attempt lines. They are now written directly to
  the debug file under the `[Retry]` prefix.
- A bare 429 `RESOURCE_EXHAUSTED` body (no reason, retry delay, or quota reset
  timestamp) is now classified as an upstream capacity event instead of
  per-account quota exhaustion. These attempts retry with short exponential
  backoff without locking accounts, and a per-request cap fails the turn with
  an honest error instead of cycling the whole pool for minutes.

### Added

- A per-request attempt budget (default 120, `OPENCODE_ANTIGRAVITY_MAX_ATTEMPTS`)
  bounds how many upstream attempts one request may make across every account,
  endpoint, and header style. The previous per-scope counters were re-armed on
  every account rotation, so a pool where every account failed the same way
  could cycle without limit; the terminal error names the attempt count, the
  last error, and the most recent rotations.
- Every attempt now writes its ordinal, account, model, header style, and
  endpoint to the debug log, and every exception raised by an attempt is named
  instead of leaving a gap between request headers and the next rotation.
- `/antigravity` menu actions to clear rate-limit markers manually, per account
  or across the whole pool. Clearing removes persisted rate-limit markers and
  cooldowns plus the in-memory health penalty, so an account that still has
  quota becomes selectable again without waiting out a stale marker.
- `free_account_first` (default `true`) spends the first request of a turn on a
  free account whose weekly window has not started yet. Google starts a free
  account's weekly countdown on first use, so a pool that always preferred Pro
  accounts never started its free accounts' countdown and their weekly capacity
  was never scheduled to renew. Each free account is warmed once per process and
  normal ranking resumes immediately, while accounts whose weekly reset stamp is
  already running are left alone.

### Changed

- The debug log no longer discards everything written after its 32 MB cap.
  Once the cap is reached it keeps a rolling window of the most recent 2 MB,
  so the ending of a runaway run survives: a 2026-11-15 request storm reached
  the cap twelve minutes in and every line explaining how it ended was lost.

- The Gemini CLI quota path is closed by default. When the Antigravity pool is
  exhausted, requests now surface a quota-exhausted error with the reset time
  instead of falling back to the legacy cloudcode-pa endpoint, which rejects
  accounts without a Code Assist license with 403 SUBSCRIPTION_REQUIRED.
  Set `quota_fallback: true` to restore the automatic Antigravity/Gemini CLI
  fallback; `cli_first` also requires this flag.

- Gemini 3.8 Flash appears as a single model with `low`, `medium`, and `high`
  variants instead of three separate entries. The selected variant maps to the
  backend tier model id, since the catalog publishes no bare model id.

## [2.1.1] - 2026-10-22

### Fixed

- **#598** - Hide native Google API-key models while Antigravity OAuth is selected,
  preventing OAuth access tokens from being sent as invalid API keys. The native
  catalog returns when switching to a Google API-key connection.

## [2.1.0] - 2026-10-21

### Added

- Native `/antigravity` (`/ag`) menu for logged-in accounts, live quotas and reset
  times, account selection, enable/disable, re-authentication, and deletion.
- Account-specific models and token limits from Google's selectable inventory,
  with a one-hour cache and manual refresh from the account menu.

### Fixed

- Retired and disabled model aliases no longer appear in the picker or fall
  through to Google's native API-key transport.
- Account changes invalidate cached models and safely stop stale refresh work.
- In-flight refreshes and quota checks cannot undo account disabling or deletion.
- Account IDs survive token rotation, and native account switching is respected.
- Discovery preserves rotated credentials and routes models to accounts with access.
- Routine quota checks skip disabled accounts and show readable per-account
  results, including large saved-account pools.
- Gemini CLI quotas include current model versions returned by Google.
- Packaged TUI entrypoint and declarations work in a fresh production install.

### Documentation

- Replaced the README with minimal setup, usage, and account-menu instructions.
- Recorded authenticated model, tool, quota, and menu checks on OpenCode 2.1.2.

## [2.0.0] - 2026-10-21

### Added

- OpenCode V2.1.2 plugin registration, Google OAuth integration, automatic model
  registration, thinking variants, and the Google Search tool.
- A V2 CLI regression harness covering Gemini and Claude streaming and tool
  round trips in isolated temporary directories.
- V2 plugin configuration and runtime model registration, with native Google
  models left intact and a V1.18.29+ server entrypoint retained.

### Breaking

- OpenCode V1 hosts older than 1.18.29 must upgrade before loading this release.

### Fixed

- Current Antigravity Hub version discovery, request identity, consumer endpoint,
  project metadata, and removal of SDK API keys from OAuth requests.
- Published ESM imports include explicit file extensions.
- V2 plugin cleanup stops refresh resources and avoids V1 session-file recovery.
- Account selection survives duplicate sign-ins and merging of saved account pools.

## [1.6.0] - 2026-02-20

### Fixed

- **#397** - Gemini tool-call payload handling now enforces valid `thought_signature` behavior for `functionCall` parts, preventing `400 INVALID_ARGUMENT` in mixed and parallel call turns.

- **#454** - Request sanitization now removes empty/invalid `contents.parts` entries and invalid `systemInstruction.parts` before forwarding to Antigravity.

- **#444** - Response transform fallback now uses cloned responses and preserves recovery signaling, eliminating `Body already used` failures.

- **#368 (Tackled)** - Claude thinking/signature handling now replaces foreign signatures with sentinels and tightens thinking-order classification to reduce false-positive recovery triggers.

### Changed

- **Debug Sink Split** - `debug` now controls file logging only, while `debug_tui` independently controls TUI panel logging.

- **Header Normalization** - `x-goog-user-project` is now stripped across Antigravity and Gemini CLI request styles.

- **Claude Prompt Auto-Caching (Optional)** - Added `claude_prompt_auto_caching` to inject `cache_control: { type: "ephemeral" }` when Claude prompt caching is desired and unset.

### Documentation

- Updated README, architecture/config/troubleshooting docs, and generated schema docs to reflect new debug sink semantics and config keys.

## [1.5.2] - 2026-02-18

### Changed

- Added support for Sonnet 4.6 and removed old models support.

## [1.5.1] - 2026-02-11

### Changed

- **Header Identity Alignment** - `ideType` changed from `IDE_UNSPECIFIED` to `ANTIGRAVITY` and `platform` from `PLATFORM_UNSPECIFIED` to dynamic `WINDOWS`/`MACOS` (based on `process.platform`) across all header sources (`getAntigravityHeaders`, `oauth.ts`, `project.ts`). Now matches Antigravity Manager behavior

- **Gemini CLI `Client-Metadata` Header** - Gemini CLI requests now include `Client-Metadata` header, aligning with actual `gemini-cli` behavior. Previously only Antigravity-style requests sent this header

- **Gemini CLI User-Agent Format** - Updated from `GeminiCLI/{ver}/{model}` to `GeminiCLI/{ver}/{model} ({platform}; {arch})` to match real `gemini-cli` UA strings. Version pool updated from `1.2.0/1.1.0/1.0.0` to `0.28.0/0.27.4/0.27.3` to align with actual release numbers

- **Randomized Headers Model-Aware** - `getRandomizedHeaders()` now accepts an optional `model` parameter, embedding the actual model name in Gemini CLI User-Agent strings instead of a hardcoded default

- **Fingerprint Platform Alignment** - Antigravity-style `Client-Metadata` platform now consistently matches the randomized User-Agent platform, fixing a potential mismatch where headers could disagree on reported platform

### Removed

- **Linux Fingerprints** - Removed `linux/amd64` and `linux/arm64` from `ANTIGRAVITY_PLATFORMS` and fingerprint generation. Linux users now masquerade as macOS (Antigravity does not support Linux as a native platform)

- **`getAntigravityUserAgents()` Function** - Removed unused helper that had no callers in the codebase

- **`X-Opencode-Tools-Debug` Header** - Removed debug telemetry header from outgoing requests

## [1.5.0] - 2026-02-11

### Added

- **Account Verification Flow** - Auth login menu now supports `verify` and `verify-all` actions. When Antigravity returns a 403 with `validation_required`, the account is automatically disabled, marked with a verification URL, and cooled down. Users can verify accounts directly from the menu with a probe request to confirm resolution

- **Dynamic Antigravity Version** - Plugin version is now fetched at startup from the Antigravity updater API, with a changelog-scrape fallback and a hardcoded last-resort. Eliminates stale "version no longer supported" errors after Antigravity updates

- **Storage V4 Schema** - New storage version adds `verificationRequired`, `verificationRequiredAt`, `verificationRequiredReason`, `verificationUrl`, and `fingerprintHistory` fields per account. Full migration chain from v1/v2/v3 to v4

- **`saveAccountsReplace`** - New destructive-write storage function that replaces the entire accounts file without merging, preventing deleted accounts from being resurrected by concurrent reads

- **`setAccountEnabled` / Account Toggling** - New account management methods: `setAccountEnabled()`, `markAccountVerificationRequired()`, `clearAccountVerificationRequired()`, `removeAccountByIndex()`

- **Secure File Permissions** - Credential storage files are now created with mode `0600` (owner read/write only). Existing files with overly permissive modes are tightened on load

- **`opencode.jsonc` Support** - Configure models flow now detects and prefers existing `opencode.jsonc` files. JSONC parsing strips comments and trailing commas before JSON.parse

- **Header Contract Tests** - New `src/constants.test.ts` validates header shapes, randomization behavior, and optional header fields for both Antigravity and Gemini CLI styles

### Changed

- **Unified Gemini Routing** - Gemini quota fallback between Antigravity and Gemini CLI pools is now always enabled for Gemini models. The `quota_fallback` config flag is deprecated and ignored (backward-compatible, no breakage)

- **`cli_first` Honored in Routing** - `resolveHeaderRoutingDecision()` centralizes routing logic and properly respects `cli_first` for unsuffixed Gemini models

- **Fingerprint Headers Simplified** - `buildFingerprintHeaders()` now returns only `User-Agent`. Removed `X-Goog-QuotaUser`, `X-Client-Device-Id`, `X-Goog-Api-Client`, and `Client-Metadata` from outgoing content requests to align with Antigravity Manager behavior

- **Client Metadata Reduced** - Fingerprint client metadata trimmed to `ideType`, `platform`, `pluginType` only. Removed `osVersion`, `arch`, `sqmId`

- **Gemini CLI User-Agent Format** - Updated from `google-genai-sdk/...` to `GeminiCLI/...` format

- **Search Model** - Changed from `gemini-2.0-flash` to `gemini-2.5-flash` for improved search result quality

- **Deterministic Search Generation** - Search requests now use `temperature: 0` and `topP: 1` instead of thinking config

- **OAuth Headers Dynamic** - `oauth.ts` and `project.ts` now use `getAntigravityHeaders()` instead of static constants, removing stale `X-Goog-Api-Client` from token/project calls

### Fixed

- **#410**: Strip `x-goog-user-project` header for ALL header styles, not just Antigravity. This header caused 403 errors on Daily/Prod endpoints when the user's GCP project lacked Cloud Code API
- **#370 / #336**: Account deletion now persists correctly. Root cause: `saveAccounts()` merged deleted accounts back from disk. Fixed by introducing `saveAccountsReplace()` for destructive writes and syncing in-memory state immediately
- **#381**: Disabled accounts no longer selected via sticky index. `getCurrentAccountForFamily()` now skips disabled accounts and advances the active index
- **#384**: `google_search` tool no longer returns empty citations when using `gemini-3-flash`. Search model switched to `gemini-2.5-flash`
- **#377**: Configure models flow now respects existing `opencode.jsonc` files instead of creating duplicate `opencode.json`
- **Excessive Disk Writes** - Fixed project context auth updates causing 3000+ writes/sec during streaming. Changed from reference equality to value comparison on auth tokens and added throttled saves. Prevents SSD wear on macOS
- **Fingerprint Alignment** - Force-regenerated fingerprints to match current Antigravity Manager behavior, fixing `ideType` and stripping stale client metadata fields

### Removed

- **Extra Outgoing Headers** - `X-Goog-Api-Client`, `Client-Metadata`, `X-Goog-QuotaUser`, `X-Client-Device-Id` no longer sent on content requests
- **Fingerprint Metadata Fields** - `osVersion`, `arch`, `sqmId` removed from fingerprint client metadata
- **`updateFingerprintVersion` Helper** - Removed from accounts module (fingerprint version rewriting no longer needed)

### Documentation

- **AGENTS.md** expanded with detailed architecture, code style, and fingerprint system documentation
- **README.md**, **CONFIGURATION.md**, **MULTI-ACCOUNT.md** updated to reflect deprecated `quota_fallback` and automatic Gemini pool fallback behavior
- **`antigravity.schema.json`** marks `quota_fallback` as deprecated/ignored

## [1.4.5] - 2026-02-05

### Added

- **Configure Models Menu Action** - Auth login menu now includes a "Configure models" action that writes plugin model definitions directly into `opencode.json`, making setup easier for new users

- **`cli_first` Config Option** - New configuration option to route Gemini models to Gemini CLI quota first, useful for users who want to preserve Antigravity quota for Claude models

- **`toast_scope` Configuration** - Control toast visibility per session with `toast_scope: "root_only"` to suppress toasts in subagent sessions

- **Soft Quota Protection** - Skip accounts over 90% usage threshold to prevent Google penalties, with configurable `soft_quota_threshold_percent` and wait/retry behavior

- **Gemini CLI Quota Management** - Enhanced quota display with dual quota pool support (Antigravity + Gemini CLI)

- **`OPENCODE_CONFIG_DIR` Environment Variable** - Custom config location support for non-standard setups

- **`quota_refresh_interval_minutes`** - Background quota cache refresh (default 15 minutes)

- **`soft_quota_cache_ttl_minutes`** - Cache freshness control for soft quota checks

### Changed

- **Model Naming and Routing** - Documented antigravity-prefixed model names and automatic mapping to CLI preview names (e.g., `antigravity-gemini-3-flash` → `gemini-3-flash-preview`)

- **Antigravity-First Quota Strategy** - Exhausts Antigravity quota across ALL accounts before falling back to Gemini CLI quota (previously per-account)

- **Quota Routing Respects `cli_first`** - Fallback behavior updated to respect `cli_first` preference

- **Config Directory Resolution** - Now prioritizes `OPENCODE_CONFIG_DIR` environment variable

- **Enhanced Debug Logging** - Process ID included for better traceability across concurrent sessions

- **Improved Quota Group Resolution** - More consistent quota management with `resolveQuotaGroup` function

### Fixed

- **#337**: Skip disabled accounts in proactive token refresh
- **#233**: Skip sandbox endpoints for Gemini CLI models (fixes 404/403 cascade)
- **Windows Config Auto-Migration**: Automatically migrates config from `%APPDATA%\opencode\` to `~/.config/opencode/`
- **Root Session Detection**: Reset `isChildSession` flag correctly for root sessions
- **Stale Quota Cache**: Prevent spin loop on stale quota cache
- **Quota Group Default**: Fix quota group selection defaulting to `gemini-pro` when model is null

### Removed

- **Fingerprint Headers for Gemini CLI** - Removed fingerprint headers from Gemini CLI model requests to align with official behavior
- **`web_search` Configuration Leftovers** - Cleaned up remaining `web_search` config remnants from schema

### Documentation

- Updated README with model configuration options and simplified setup instructions
- Updated MODEL-VARIANTS.md with Antigravity model names and configuration guidance
- Updated CONFIGURATION.md to clarify `quota_fallback` behavior across accounts
- Updated MULTI-ACCOUNT.md with dual quota pool and fallback flow details

---

## [1.3.2] - 2026-01-27

### Added

- **Quota check and account management in auth login** - Added new `--quota` and `--manage` options to the `auth login` command for checking account quota status and managing accounts directly from the CLI ([#284](https://github.com/NoeFabris/opencode-antigravity-auth/issues/284))

- **Request timing jitter** - Added configurable random delay to requests to reduce detection patterns and improve rate limit resilience. Requests now include small random timing variations

- **Header randomization for fingerprint diversity** - Headers are now randomized to create more diverse fingerprints, reducing the likelihood of requests being grouped and rate-limited together

- **Per-account fingerprint persistence** - Fingerprints are now persisted per-account in storage, allowing consistent identity across sessions and enabling fingerprint history tracking
  - Added fingerprint restore operations to AccountManager
  - Extended per-account fingerprint history for better tracking
  - Fingerprint now shown in debug output

- **Scheduling mode configuration** - Added new scheduling modes including `cache-first` mode that prioritizes accounts with cached tokens, reducing authentication overhead

- **Failure count TTL expiration** - Account failure counts now expire after a configurable time period, allowing accounts to naturally recover from temporary issues

- **Exponential backoff for 503/529 errors** - Implemented exponential backoff with jitter for capacity-related errors, matching behavior of Antigravity-Manager

### Changed

- **Increased MODEL_CAPACITY backoff to 45s with jitter** - Extended the base backoff time for model capacity errors from previous values to 45 seconds, with added jitter to prevent thundering herd issues

- **Regenerate fingerprint after capacity retry exhaustion** - When all capacity retries are exhausted, the fingerprint is now regenerated to potentially get assigned to a different backend partition

- **Enhanced duration parsing for Go format** - Improved parsing of duration strings to handle Go-style duration formats (e.g., `1h30m`) used in some API responses

### Fixed

- **Prevent toast spam for rate limit warnings** - Added 5-second debounce for rate limit warning toasts to prevent notification flooding when multiple requests hit rate limits simultaneously ([#286](https://github.com/NoeFabris/opencode-antigravity-auth/issues/286))

- **`getEnabledAccounts` now treats undefined as enabled** - Fixed issue where accounts without an explicit `enabled` field were incorrectly filtered out. Accounts now default to enabled when the field is undefined

- **Show correct position in account toast for enabled accounts** - Fixed the account position indicator in toast notifications to only count enabled accounts, showing accurate position like "Account 2/5" instead of including disabled accounts

- **Filter disabled accounts in all selection methods** - Ensured disabled accounts are properly excluded from all account selection strategies (round-robin, least-used, random, etc.)

- **Robust handling for capacity/5xx errors** - Implemented comprehensive retry logic for model capacity and server errors, achieving parity with Antigravity-Manager's behavior
  - Reordered parsing logic to prioritize capacity checks
  - Fixed loop retry logic to prevent state pollution
  - Added capacity retry limit to prevent infinite loops ([#263](https://github.com/NoeFabris/opencode-antigravity-auth/issues/263))

- **Fixed @opencode-ai/plugin dependency location** - Moved `@opencode-ai/plugin` from devDependencies to dependencies section, fixing runtime errors when the plugin was installed without dev dependencies

### Removed

- **Removed deprecated `web_search` configuration** - The deprecated `web_search.default_mode` and `web_search.grounding_threshold` configuration options have been fully removed. Use the `google_search` tool instead (introduced in 1.3.1)

## [1.3.1] - 2026-01-21

### Added

- **New `google_search` tool for web search** - Implements Google Search grounding as a callable tool that the model can invoke explicitly
  - Makes separate API calls with only `{ googleSearch: {} }` tool, avoiding Gemini API limitation where grounding tools cannot be combined with function declarations
  - Returns formatted markdown with search results, sources with URLs, and search queries used
  - Supports optional URL analysis via `urlContext` when URLs are provided
  - Configurable thinking mode (deep vs fast) for search operations
  - Uses `gemini-3-flash` model for fast, cost-effective search operations

### Changed

- Upgraded to Zod v4 and adjusted schema generation for compatibility
- **Deprecated `web_search` config** - The `web_search.default_mode` and `web_search.grounding_threshold` config options are now deprecated. Google Search is now implemented as a dedicated tool rather than automatic grounding injection

### Fixed

- **`keep_thinking=true` now works without debug mode** - Fixed Claude multi-turn conversations failing with "Failed to process error response" when `keep_thinking=true` after tool calls, unless debug mode was enabled
  - Root cause: `filterContentArray` trusted any signature >= 50 chars for last assistant messages, but Claude returns its own signatures that Antigravity doesn't recognize
  - Fix: Now verifies signatures against our cache via `isOurCachedSignature()` before passing through. Foreign/missing signatures get replaced with `SKIP_THOUGHT_SIGNATURE` sentinel
  - Why debug worked: Debug mode injects synthetic thinking with no signature, triggering sentinel injection correctly

- **Fixed tool calls failing for tools with no parameters** - Tools like `hive_plan_read`, `hive_status`, and `hive_feature_list` that have no required parameters would fail with Zod validation error `state.input: expected record, received undefined`
  - Root cause: When Claude calls a tool with no parameters, it returns `functionCall` without an `args` field. The response transformation only processed parts where `functionCall.args` was defined, leaving `args` as `undefined`
  - Fix: Changed condition to handle all `functionCall` parts, defaulting `args` to `{}` when missing, ensuring opencode's `state.input` always receives a valid record

- **Auth headers aligned with official Gemini CLI** - Updated authentication headers to match the official Antigravity/Gemini CLI behavior, reducing "account ineligible" errors and potential bans ([#178](https://github.com/NoeFabris/opencode-antigravity-auth/issues/178))
  - `GEMINI_CLI_HEADERS["User-Agent"]`: `9.15.1` → `10.3.0`
  - `GEMINI_CLI_HEADERS["X-Goog-Api-Client"]`: `gl-node/22.17.0` → `gl-node/22.18.0`
  - `ANTIGRAVITY_HEADERS["User-Agent"]`: Updated to full Chrome/Electron user agent string
  - Token exchange now includes `Accept`, `Accept-Encoding`, `User-Agent`, `X-Goog-Api-Client` headers
  - Userinfo fetch now includes `User-Agent`, `X-Goog-Api-Client` headers
  - `fetchProjectID` now uses centralized constants instead of hardcoded strings

- **`quiet_mode` now properly suppresses all toast notifications** - Fixed `quiet_mode: true` in `antigravity.json` not suppressing "Status dialog dismissed" and other toast notifications ([#207](https://github.com/NoeFabris/opencode-antigravity-auth/issues/207))
  - Root cause: The `showToast` helper function didn't check `quietMode`, and only some call sites had manual `!quietMode &&` guards
  - Fix: Moved `quietMode` check inside `showToast` helper so all toasts are automatically suppressed when `quiet_mode: true`

### Removed

- **Removed automatic `googleSearch` injection** - Previously attempted to inject `{ googleSearch: {} }` into all Gemini requests, which never worked due to API limitations. Now uses the explicit tool approach instead

## [1.3.0] - Previous Release

See [releases](https://github.com/NoeFabris/opencode-antigravity-auth/releases) for previous versions.
