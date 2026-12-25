# Agy-Only OpenCode Plugin Implementation Design

- **Date:** 2026-12-20
- **Status:** Approved for implementation; execution governed by `docs/superpowers/plans/2026-12-20-agy-only-implementation.md`.
- **Research basis:** `docs/research/2026-12-20-agy-only-architecture.md`
- **Target release:** major release under package and plugin id `opencode-antigravity-acp`, detached from the upstream fork.

## 1. Purpose, Scope, and Non-Goals

This design replaces every native inference path in `opencode-antigravity-auth` with Google's official `agy` binary over the Agent Client Protocol (ACP). The release is complete only when the agy-only loop, dashboard, profiles, migration, diagnostics, and removal of native code ship together. There is no intermediate native-off release.

The implementation must provide:

1. A single inference path through `agy acp`. Credentials, token refresh, model catalog, tools, and conversation loop belong to agy.
2. Configuration schema v2, a setting registry, migration diagnostics, and an explicit migration write path.
3. Manual named profiles selected per OpenCode session, each with an isolated `$HOME`, plus advisory quota reporting and conservative health benching.
4. A rewritten `/antigravity` dashboard with profile, quota, login, settings, and doctor actions.
5. Auxiliary OpenCode requests (`title`, `compaction`, `generate`) routed through agy in separate ACP sessions when `acp_aux_requests` is `agy`.
6. Compaction-window alignment through a validated `AGY_CLI_AUTO_COMPACT_OVERRIDE` mapping.
7. Display-only tool parts when the OpenCode host exposes the upstream API from `anomalyco/opencode#73708`; bounded text narration remains the fallback.
8. Complete removal of native OAuth, request transformation, rotation, account pooling, `google_search`, native auto-update, and their obsolete settings and dependencies.

Explicit non-goals:

- No native provider, OAuth flow, token storage, request rewrite, synthetic device identity, or quota-triggered rotation.
- No automatic profile failover on quota exhaustion (P4) and no P3 technical failover in the initial release. P3 is a separate proposal after S1 and S6 results.
- No credential export, import, copying, or pooling. Each profile is added only through agy's own login.
- No use of agy as a raw model proxy for an external loop. OpenCode tool exposure is governed by `docs/superpowers/specs/2026-12-25-acp-tool-exposure-boundary-design.md`.
- No implementation of the upstream plugin host API in OpenCode core. This project only detects and consumes the API when present.
- No integration through `opencode auth login google`; core owns the `google` integration and agy owns its own sign-in.
- No arbitrary pass-through for undocumented agy environment variables or safety-filter overrides.

## 2. Shared Understanding and Binding Constraints

- The written policy boundary allows wrapping agy through ACP while prohibiting reuse of Antigravity credentials in third-party software and repurposing the harness as a raw model proxy. agy must keep its own agent loop and execute its own tools.
- Credentials are scoped by `$HOME`; `--gemini-dir`, `XDG_CONFIG_HOME`, and `GEMINI_HOME` do not isolate credentials. All user-facing documentation must state this correctly.
- Named profiles exist for legitimate separation of accounts and contexts, such as work and personal. They do not add quota, reset limits, or justify automatic rotation.
- A profile that receives a TOS, verification, or license notice is benched immediately. No retry or move to another profile is ever automatic.
- The built-in profile `default` uses the real user `$HOME`. Named profiles use plugin-managed directories or validated custom absolute paths.
- The release keeps the provider id `antigravity-acp`, the config filename `antigravity.json`, the command `/antigravity`, and the alias `/ag`. The npm package name and OpenCode plugin id change to `opencode-antigravity-acp`; loader behavior is verified by spike S5 before release.
- Unknown or obsolete config keys never make the whole plugin fail to load. They are ignored in memory with a doctor diagnostic, while explicit writes preserve a backup first.
- No silent fallback may route work to the native provider, another OpenCode provider, or another profile. Auxiliary failures stay local and are reported.
- All repository artifacts and documentation are written in formal technical English.

## 3. Architecture and Component Boundaries

The codebase is organized by responsibility, not by technical layer:

| Component | Responsibility | Boundary |
| --- | --- | --- |
| ACP core (`src/plugin/acp/**`) | ACP transport, runtime, model catalog, session mapping, permission gateway, forms, MCP mirror, narration, tool-part gateway | Keeps agy's loop intact; tool exposure boundaries follow `docs/superpowers/specs/2026-12-25-acp-tool-exposure-boundary-design.md` |
| Plugin entry (`src/v2.ts` and small registration modules) | Register provider `antigravity-acp`, SDK hook, session hooks, commands, disposal | No native provider, OAuth method, native model transform, or `google_search` |
| Setting registry and config (`src/plugin/config/**`) | Single source for schema, defaults, validation, provenance, generated JSON schema and docs table | Loads user and project files; only user config may own profile settings |
| Profiles (`src/plugin/profiles/**`) | Profile registry, HOME path ownership and validation, dotfile allowlist, profile state, runtime/health management | Owns per-profile runtime managers and persistent health state |
| Auxiliary routing (`src/plugin/aux/**`) | Request classification and isolated ACP sessions for title, compaction, and generate | Uses the main session's profile and selected model; no profile or provider fallback |
| Compaction alignment (`src/plugin/compaction/**`) | Override validation, spawn environment, effective window derivation, soft-failure detection | Feeds both model advertisement and agy threshold from one calculation |
| Migration and doctor (`src/plugin/migration/**`, `src/plugin/doctor/**`) | Legacy key diagnostics, explicit migration write, legacy account backup and purge, health checks | Only explicit config writes; only verified backup permits account deletion |
| Dashboard (`src/tui.ts` plus dashboard modules) | `/antigravity` and `/ag` menus, settings editor, profile actions, quota panel, login, doctor | Writes user config only; treats project config as read-only effective overrides |
| Tool display adapter (`src/plugin/acp/host/**`) | Detect `session.toolPart`; choose native display-only parts or text narration | Does not emulate a tool execution event for agy-run tools |
| Removed modules | Native fetch interceptor, OAuth server and broker, accounts, rotation, quota account pools, token refresh, recovery, search, identity/version, native logs, auto-update | Deleted in the same release; no dormant fallback path |

Module names in this table are boundaries, not a requirement to create one file per row. Files are split where responsibility changes and follow existing repository conventions.

## 4. Configuration Schema v2 and Setting Registry

### 4.1 Files and precedence

- User config: the existing OpenCode user path ending in `antigravity.json`.
- Project config: `<project>/.opencode/antigravity.json`.
- Precedence, lowest to highest: schema defaults, user config, project config.
- `profiles`, `default_profile`, and `max_profiles` are user-only keys. If present in a project config, they are ignored and doctor reports the file and key. Other valid project keys still apply.
- `config_version: 2` is written in v2 files. A file without `config_version`, or with version `1`, is parsed through the legacy reader. New files are always written as version 2.
- The setting registry is the sole source for Zod schema, defaults, risk metadata, user-only flags, provenance descriptions, generated `assets/antigravity.schema.json`, dashboard rows, and documentation tables.

### 4.2 v2 keys

The v2 schema contains the following keys. Existing valid ACP keys keep their names and are tightened only where this specification requires.

| Key | Default | Contract |
| --- | --- | --- |
| `config_version` | `2` when writing | Literal `2`; absence is legacy input, not an error by itself; written by explicit save or migration, not editable as a dashboard setting |
| `profiles` | `{}` | User-only map of named profile id to `{ home: string }`; id matches `^[a-z0-9][a-z0-9_-]{0,31}$`; `default` is reserved |
| `default_profile` | `"default"` | User-only profile id; must be `default` or an existing named profile |
| `max_profiles` | `5` | User-only integer from `1` to `10`; counts named profiles only |
| `acp_aux_requests` | `"agy"` | Enum `agy` or `skip`; no other provider fallback in this release |
| `acp_auto_compact_override` | `"85%"` | String validated by Section 7.3; effective behavior is gated by S3 |
| `agy_path` | `"agy"` | Executable name or path used for all agy subprocesses |
| `acp_min_version` | `"1.5.22"` | Minimum accepted agy version reported by presence probe |
| `acp_sandbox` | `false` | Passed to agy ACP startup as today |
| `acp_idle_ms` | `600000` | Idle runtime eviction bound; integer at least 1 |
| `acp_permission_fallback` | `"deny"` | Enum `deny` or `allow`; risky when set to `allow` |
| `acp_auto_approve` | `false` | Risky boolean; only explicit bypass of agy permission prompts |
| `acp_mcp_scope` | `"managed"` | Enum `managed`, `isolated`, `inherit`, `custom` |
| `acp_gemini_dir` | `""` | Gemini/agy settings directory only; never described as credential isolation |
| `acp_mcp_include` | `[]` | MCP server names included in the mirrored catalog |
| `acp_mcp_exclude` | `[]` | MCP server names excluded from the mirrored catalog |
| `acp_max_concurrent_children` | `4` | Global ceiling across all profiles and sessions |
| `acp_thought_level` | unset | Optional enum `low`, `medium`, `high`, `xhigh`; session variant takes precedence |
| `acp_tool_narration` | `"summary"` | Enum `summary`, `full`, `off`; fallback only while native tool parts are unavailable |
| `debug` | `false` | Retained diagnostic logging under plugin-owned state; no secrets in logs |

All other native keys are obsolete in v2, including account rotation, account selection, quota thresholds, signature cache, retries, thinking, recovery, payload sanitization, native envelopes, `google_search`, `auto_update`, and `log_dir`. They are not silently written back on ordinary v2 saves.

### 4.3 Validation and failure behavior

- Validation is per key. A malformed value produces a doctor diagnostic and falls back to that key's schema default; valid sibling keys remain active.
- Security-sensitive invalid values fall back to the conservative default: `acp_auto_approve=false`, `acp_permission_fallback=deny`, and `acp_mcp_scope=managed`.
- Invalid JSON syntax prevents file loading and is reported by doctor. Legacy account deletion cannot proceed while the effective config cannot be parsed.
- Each registry entry records `channel` (spawn flag, spawn environment, managed `settings.json`, ACP config option, dashboard only), `applies` (spawn or turn), `status` (`verified`, `candidate`, `excluded`), `since`, validation, risk tier, and exclusion reason.
- Only settings verified against agy by S2 and subsequent probes are advertised as supported. Candidates stay non-editable with a reason until verified; excluded settings never appear as writable rows.
- Spawn-time changes mark the affected runtime as restart pending. Turn-time changes apply to the next turn.

## 5. Migration, Legacy Data, and Doctor

### 5.1 Config migration

- Legacy files are read in memory through the v2 validation pipeline. Valid ACP keys are preserved, obsolete native keys are ignored, and every ignored or unknown key is listed by doctor with file, key, and reason.
- Config files are never rewritten during load. The user triggers migration by saving the dashboard settings editor or by choosing the explicit migrate action. Dashboard saves always write the user config as v2.
- Project configs are never auto-written because the project file is owned by its repository. Doctor reports legacy keys there for manual cleanup.
- Before an explicit rewrite of a file that contains legacy, unknown, or v1 content, the plugin writes a backup under `$XDG_STATE_HOME/opencode-antigravity-acp/legacy-backups/` (directory mode `0700`) using a timestamped name and records its SHA-256. The backup is mode `0600` and is never deleted automatically.
- Rewrites are atomic: write a temporary file with `0600`, re-read and validate the new bytes, then rename over the target. A normal v2 settings save creates no backup.
- If the file cannot be parsed, migration does not write and legacy account deletion does not proceed.

### 5.2 Legacy native account cleanup

- The legacy file is `antigravity-accounts.json` in the existing OpenCode user config directory, resolved through XDG rules.
- Cleanup runs only when the effective config passes v2 load and migration validation. It does not wait for an agy login.
- The plugin copies the file to `legacy-backups/` with mode `0600`, flushes and closes it, and verifies byte size and SHA-256 against the original. Only after both checks succeed is the original unlinked.
- If copy, flush, verification, or unlink fails, the original is left in place when it still exists and doctor reports the exact failing stage. Backups are never removed automatically and are never written into a repository.
- The plugin never parses tokens for display and never logs account identifiers, tokens, or backup contents. It only reports the backup path, size, and checksum.
- Other legacy artifacts, including `antigravity-accounts.json.bak`, `antigravity-signature-cache.json`, `antigravity-version-cache.json`, and `antigravity-logs/`, are reported by doctor but not deleted automatically. The plugin also does not modify OpenCode's auth store; doctor explains manual logout commands when stale native credentials are detected.

### 5.3 Doctor

- Doctor is available from `/antigravity` and `/ag` and also runs a non-blocking startup capability check.
- It reports: resolved agy path and version, ACP capabilities, active profile and HOME status, login status, benched profiles and incidents, model catalog freshness, configuration provenance and ignored keys, migration backups, stale legacy artifacts, invalid setting values, compaction capability and effective bounds, tool-part API capability, rename/loader warnings, and session mappings whose profile no longer exists.
- Doctor diagnostics must never print secret values. It may print file paths and validation reasons.
- Automatic cleanup is limited to the verified legacy account deletion in Section 5.2 and explicit user-confirmed deletion of plugin-owned profile directories in Section 6.

## 6. Profiles, HOME Isolation, and Health

### 6.1 Built-in and named profiles

- `default` is always present, uses the real user `$HOME`, is not stored in `profiles`, cannot be deleted, and is not counted against `max_profiles`.
- Named profiles are entries in `profiles`. `max_profiles` defaults to 5 and accepts 1 through 10. Creating a profile beyond the limit is rejected with a message naming the current limit. Lowering the limit below the current profile count keeps existing profiles usable, blocks new creation, and produces a doctor warning.
- A named profile's normal home path is `$XDG_STATE_HOME/opencode-antigravity-acp/profiles/<profile-id>/home`, falling back to `~/.local/state/opencode-antigravity-acp/profiles/<profile-id>/home`. The directory is created with mode `0700`.
- A custom named profile home is an absolute path. It is canonicalized through the nearest existing path. Paths equal to `/`, an ancestor of the real `$HOME`, the exact real `$HOME`, system directories (`/usr`, `/etc`, `/var`, `/bin`, `/boot`, `/proc`, `/sys`, `/dev`), or paths nested with another profile's home are rejected. Existing symlinked final paths are rejected for creation and deletion.
- The plugin owns a home only when it created that directory and it contains a valid `.opencode-antigravity-acp-owner.json` marker with the matching profile id and marker version. A pre-existing custom directory is usable but remains user-owned.
- Deleting a profile is blocked when it is `default_profile`, has a live runtime or child, or has an in-flight turn. On confirmed deletion, its config entry is removed, its dormant session mappings are cleared, and those sessions bind to the current `default_profile` on their next turn with a notice.
- After deleting a named profile, deletion of its home directory is offered only for a verified plugin-owned marker directory. An unowned custom directory is always retained. If the user declines home deletion, the directory remains and doctor reports it as orphaned.

### 6.2 Dotfile linking and child environment

- A named profile home starts otherwise empty. The plugin may link only files on a concrete allowlist approved by spike S1 after proving both tool usability and absence of credential material.
- No allowlist entry ships before S1. Candidate entries must be regular files or directories proven non-secret; any file containing credential helpers, tokens, or secret includes is excluded.
- The following are never linked automatically: `.ssh`, `.config/antigravity`, `.config/gcloud`, `.aws`, `.kube`, `.docker/config.json`, `.netrc`, `.git-credentials`, `.npmrc`, `.pypirc`, package-manager token stores, shell histories, browser profiles, and any path whose real target escapes the user's home.
- Links are created only at exact allowlisted paths inside the profile. Intermediate directories in the profile are real directories, not links to ancestors. Documentation states that writes through a link update the real user file.
- When spawning agy or dashboard auth for a profile, the child receives `HOME` set to that profile home. The runtime removes or overrides environment variables that S1 proves can redirect agy credentials or state back to the real home, and never falls back to the real home for a named profile.
- The plugin never reads or writes the user's interactive `~/.gemini` directory. `acp_gemini_dir` and `acp_mcp_scope` manage only the ACP settings and MCP surface and are documented as non-credential controls.

### 6.3 Runtime lifecycle and session binding

- Each profile has one lazy runtime manager and its own health state. Child processes are bounded by the global `acp_max_concurrent_children` ceiling. Idle runtimes are evicted after `acp_idle_ms` only when no turn is in flight; eviction never deletes profile files or conversation state.
- On the first turn of a new or previously unmapped session, the plugin persists `sessionID -> profileID` using the current `default_profile`. Existing sessions keep their persisted binding when the global default changes.
- Profile selection is manual through the dashboard. A switch applies to the next turn and never mutates an in-flight turn.
- Before a session has any agy turn, it may switch freely. After agy history exists, mid-session switching is enabled only if spike S6 proves context replay into a new agy session on the target profile. If S6 fails or replay is rejected, the switch is refused and the old profile remains bound.
- A profile switch never loads or shares a conversation from another profile. It clears auxiliary sessions bound to the old profile and establishes a new main agy session on the target profile.
- Session deletion or archival clears its persisted main and auxiliary mappings. If the session store is unavailable, doctor reports the degraded persistence state.

### 6.4 Quota advisory, login, and benches

- Quota uses the supported `agy usage --json` subprocess per profile. The dashboard invokes it on demand, caches the result for 60 seconds, and offers manual refresh. No background quota polling exists.
- Quota display shows the available 5-hour and weekly buckets with local-time reset stamps. Switching suggestions apply only to the next session and require user confirmation. Quota never triggers an automatic profile switch.
- Dashboard login runs `agy login` for the selected profile with that profile's child environment. If the integration cannot complete through a pipe or browser, it shows exact `agy login --no-browser` instructions and a recheck action. Status is checked with `agy login --status`. Credentials remain owned by agy.
- A TOS, verification, or license notice benches the profile persistently with timestamp, incident type, and appeal URL. The current turn stops without retry, and no other profile is selected. While benched, turns on that profile fail immediately with the appeal URL and doctor incident.
- Only an explicit `retry after review` action from the dashboard clears a bench. Time passage, a successful status probe, or a plugin restart never clears it.

## 7. ACP Runtime, Auxiliary Requests, and Compaction Alignment

### 7.1 ACP loop invariants

- agy executes its own model loop and its own tools. OpenCode tool exposure is governed by `docs/superpowers/specs/2026-12-25-acp-tool-exposure-boundary-design.md`; no implementation exposes OpenCode tools until its spike gates pass.
- The existing ACP features stay: transport, model catalog, session mapping, permission gateway, form bridge, MCP mirror, child registry, and narration. Profiles add a runtime manager per profile while the child registry remains the single global concurrency boundary.
- Provider id `antigravity-acp`, model ids, and variant mapping stay unchanged. Only the package name and plugin id change.
- Provider startup never launches an agy child only to populate the catalog. Catalog refresh remains deferred to the first ACP model request and never blocks that request.

### 7.1.1 Adopted hardening patterns

Owner-approved consolidation on 2026-12-20 from the `acp-full-support` branch analysis (`~/.local/state/opencode-report/agy-only-implementation/pr-68406-acp-full-support-analysis.md`) and review of the `system1970/opencode-antigravity-acp` plugin. These invariants add hardening; none of them relaxes Section 7.1 or any delivery constraint; tool exposure follows the 2026-12-25 boundary spec and remains unimplemented until its spike gates pass.

- **Commit-only-on-success session mapping.** The ACP session map may record content as delivered to an agy session only after the corresponding `session/prompt` settled successfully. Establishment paths (fork, replay, respawned load) commit only the delivered prefix; the current user message is committed in the post-prompt bookkeeping on success. Any prompt failure leaves the mapping unchanged or invalidated, never advanced, so a failed prompt is re-sent on the next turn.
- **Single-use permission replies.** The plugin answers `session/request_permission` only with `allow_once` or `reject_once` options; `allow_always`/`reject_always` are never selected. Host-persistent policy stays in OpenCode's permission rules; a decision with no single-use option is answered `cancelled`.
- **Approval target binding.** While a permission request is pending, a tool call update whose published operation (kind, name, locations, raw input, diffs) diverges from the approved target fails closed: the permission is answered `cancelled` and the tool part fails.
- **Connection caps.** ACP connection setup (initialize plus session creation) is bounded by an abortable 60-second cap, and a single ndjson message larger than 16 MB terminates the child as a protocol violation.
- **Profile credential storage pinning (S8-gated).** For non-default profile HOMEs the plugin sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` so agy cannot resolve tokens through an OS credential manager that ignores HOME. Default-HOME sessions are unchanged. Adopted only after spike S8 verifies file-path token storage with a desktop keyring present; otherwise the pin is dropped and the limitation documented.
- **Explicit authenticate.** After `initialize`, profile connection establishment calls the official ACP `authenticate` with `methodId: "oauth-personal"` and ignores benign already-authenticated errors, so a signed-out profile fails fast into the login path instead of a mid-turn auth error.
- **Quota fail-fast.** Upstream quota, permission, and license errors end the attempt on first occurrence and trip the persisted bench/cooldown; the plugin never retries in a loop and never auto-replays a failed turn after restart. Benches clear only through explicit `retry after review`.
- **Usage occupancy and attribution.** `usage_update` carries context occupancy (`used`, `size`), not token counters: the plugin records occupancy against the model window for alignment (Section 7.3), stores verified per-model windows under per-model storage keys, and attributes a `usage_update` to a turn only after that turn's `session/prompt` was written and the turn produced output. Token counters come from the prompt result, and interrupts preserve the usage collected so far. The advertised catalog window is never sourced from `usage_update` (S3).
- **Bounded handoff.** A replay or fresh-establishment prompt is bounded to a 32,000-byte budget with newest-message preservation and UTF-8-safe trimming, reserving a 16,000-character carve-out for compaction checkpoints (Task 10), so downstream truncation cannot cut the current user request.
- **Interactive profile login (dashboard).** Dashboard login runs `agy login --no-browser` under the profile environment, captures the sign-in URL with bounded output, accepts the pasted code, verifies with `agy login --status` before committing, and removes an uncommitted profile directory on failure or cancel; the exact manual command remains the degraded fallback (S1).
- **Tool display mapping.** A pure mapping table translates agy tool names and kinds to native display names and input fields for tool parts and narration; it changes display only and does not implement tool exposure (see the 2026-12-25 boundary spec).
- **Package identity.** The plugin and provider id stay `opencode-antigravity-acp` locally. The npm name is taken by an unrelated plugin; any future publish uses a scoped name decided at Task 16, and the two plugins must not be installed together.

### 7.2 Auxiliary request routing

- Auxiliary routing applies only to OpenCode `title`, `compaction`, and `generate` requests for a session whose selected provider is `antigravity-acp`. Requests from other providers are untouched.
- The main agent turn and every auxiliary function use separate agy sessions. The plugin persists one auxiliary ACP session id per `(OpenCode sessionID, function)` in the session store and reuses it until cleanup.
- Auxiliary sessions use the main session's profile and the model and variant selected on that session at dispatch time. Model changes are applied with the existing ACP config-option diff.
- Calls to the same `(sessionID, function)` are serialized. Cancellation from OpenCode cancels the ACP request and releases the queue.
- Auxiliary sessions must execute no workspace tools and produce no side effects. Spike S7 must prove an enforcement mechanism that prevents agy tools from running in these sessions. If S7 cannot establish enforcement, `acp_aux_requests=agy` cannot be the release default and the owner must choose a safe alternative before release.
- On session delete or archive, profile switch, invalid profile, or profile deletion, the corresponding auxiliary mappings are cleared and their child sessions released.
- With `acp_aux_requests=agy`, an auxiliary failure is reported locally with incident details. With `skip`, the plugin makes no agy call and returns a local failure. In both cases there is no fallback to another OpenCode provider, another model, or another profile.
- A title failure leaves the session title unchanged or unset. A compaction failure is surfaced explicitly and does not silently discard history. A `generate` failure is returned to its caller. Auxiliary failures never switch or abort an unrelated main turn that can continue.

### 7.3 Compaction override and window alignment

- The config key is `acp_auto_compact_override`, default `"85%"`. One parser and validator serves config load, runtime spawn, dashboard editing, and doctor.
- Accepted syntax is an integer percentage with `%` from `50%` through `95%`, or an absolute integer token count with optional `K` or `M` suffix (case-insensitive). Absolute values must be at least `128K` (`131072` tokens). The percentage range and absolute floor are checked at config load; the upper bound against the effective context window of the selected model is checked when a runtime or aux session selects its model.
- An invalid or out-of-range value is ignored, doctor reports the error, and the default `85%` is used. Percent values outside the range, absolute values below the floor, non-integer numbers, and unknown suffix text are rejected before spawning.
- A single derivation function combines the model context window, the validated override, and the measured agy behavior into the env value passed to agy, the context window advertised to OpenCode, and the local compaction trigger. OpenCode must not advertise a window larger than the point where agy will actually compact.
- Spike S3 proves whether the override changes the real compaction point. If it does, the spawn environment receives the validated value. If it does not, the env override is not sent, doctor states why, and the derived advertised window and trigger follow the measured effective agy threshold. S3 may tighten the safe floor or prove a narrower percentage range, but cannot lower the `128K` floor or widen `50` through `95` without a new owner decision.
- Known soft-failure patterns returned as assistant text, such as `maxMessageTokens must be positive, got 0`, are detected through a versioned pattern registry and surfaced as plugin or agy errors instead of normal model output. Doctor records the incident.

### 7.4 Remote and headless server deployment

- The plugin's server part (provider registration, ACP runtimes, profile services, dashboard RPC) runs wherever the OpenCode server runs: a local interactive session, a background `service`, or a remote `opencode serve` host. agy is spawned on the server host; clients connect from anywhere.
- Requirements on the server host: `agy` installed and signed in (or profile homes present); no desktop session is required. Login is headless by design: the dashboard shows the sign-in URL over RPC, the user completes it on their own device, and the pasted code is verified server-side (S1 manual path, Task 13/14 flow).
- Doctor reports the agy state of the server host explicitly so "agy not found" is attributable to the server host, not the connecting client.
- One set of per-user credentials per server instance; sharing, pooling, or reselling entitlements across multiple users remains prohibited (Section 13). Spike S9 verifies the remote topology; until S9 evidence exists, remote deployment is supported-but-unverified and documented as such in `docs/COMPATIBILITY.md`.

## 8. Dashboard

### 8.1 Commands and navigation

- `/antigravity` is the main dashboard command and `/ag` remains an alias.
- The dashboard uses the host dialog and TUI surfaces already available to the plugin. It renders no web UI and stores no credentials.
- Top-level areas are Status, Profiles, Quota, Settings, Doctor, and Migrate. Destructive actions and risky saves require explicit confirmation.
- `/antigravity` remains usable when agy is missing or invalid so the user can open Doctor, Settings, and migration screens.

### 8.2 Settings editor

- The editor covers all registry keys that are user-editable. It displays effective value, default, validation state, provenance (default, user file, or project file), channel, and restart requirement.
- Project overrides are shown read-only with their source path. Saves always write the user config only.
- Risk-tier keys, at minimum `acp_auto_approve=true` and `acp_permission_fallback=allow`, show the concrete security consequence and require explicit confirmation before saving. Excluded keys and candidates are not editable and show their reason.
- Changing a spawn-time key marks the affected runtime as restart pending. Changing a turn-time key applies on the next turn.
- Saves preserve unknown keys, drop known obsolete keys, write v2 atomically, and create the legacy backup required by Section 5.1 before the first legacy rewrite.
- Explicit Migrate performs the same backed-up user config rewrite without requiring a setting change. It never edits project config.

### 8.3 Profile, quota, and login actions

- Status shows the active profile for the current session, the global default, runtime state, login state, and bench state.
- Profiles supports create, manual select for the current session, set global default, login, retry after review, and delete with all rules in Section 6.
- Login displays command progress without exposing tokens and offers the manual `agy login --no-browser` fallback with a recheck action.
- Quota opens on demand, shows cached values no older than 60 seconds, and offers manual refresh. Advisory switch suggestions target the next session and require confirmation.

### 8.4 Doctor and migration

- Doctor shows all Section 5.3 diagnostics and gives actionable copy-only commands for manual fixes.
- Doctor may link to Settings or Migrate but never repairs unrelated state silently.
- The explicit migration action reports what was backed up, what was rewritten, and which unknown keys remain.

## 9. Tool Display, Plugin Compatibility, and Native Removal

### 9.1 Tool display adapter

- The plugin detects a public display-only tool-part capability on the OpenCode plugin host, currently tracked by `anomalyco/opencode#73708`. The internal adapter isolates the host API shape so upstream naming changes do not leak into ACP core.
- When the capability exists, agy tool starts, completions, and failures are emitted as display-only tool parts, excluded from model context and from continuation decisions. `acp_tool_narration` no longer emits text narration in this mode.
- When the capability is absent, the plugin uses bounded `[tool]` text narration controlled by `acp_tool_narration`: `summary` default, `full`, or `off`.
- Native tool parts are preferred automatically whenever detected. Upstream availability is not a release prerequisite; narration is the supported fallback.
- The compatibility matrix documents per OpenCode version whether native tool parts or narration are active. It also states that provider-neutral hooks can mask semantic prompt or context requests on ACP, while transport hooks and OpenCode tool or shell hooks do not cover agy-executed tools.

### 9.2 Native removal and package rename

- Remove native provider registration, OAuth broker and server, request and response transformation, account pool, rotation, quota account pools, token refresh, recovery, thinking and signature handling, `google_search`, project enrichment, native logging, and native auto-update.
- Remove hard-coded OAuth client credentials, client identity code, obsolete dependencies, native tests, and obsolete keys from generated schema and docs. Knip and dependency checks must confirm no unreachable module or package remains.
- Remove the native auto-update hook. Updates follow the package manager. `auto_update` is diagnosed as obsolete and has no effect.
- Do not modify OpenCode sessions or auth records. Sessions that selected the removed native provider remain in history and fail as a missing provider; doctor warns and points to `antigravity-acp`.
- The package name and plugin id become `opencode-antigravity-acp`. Spike S5 verifies loader behavior for install, update, and saved selections before release.
- After the new package is published and verified, deprecate the old npm package with a pointer to `opencode-antigravity-acp`. No final migration release or new feature release is published from the old package.

## 10. Error Handling, Privacy, and Invariants

- No secret value, OAuth token, account identifier, or backup content is logged. Diagnostic paths may be logged.
- The plugin never writes to the real user's agy credential directory except when the user selects the built-in `default` profile and agy itself performs login or inference.
- A missing, invalid, benched, or deleted profile never triggers a silent switch to the default or another profile. Only the dormant-mapping rule for an intentionally deleted profile falls back to the current default, with visible notice.
- A missing agy binary, unsupported version, or missing ACP capability keeps the plugin loaded, exposes host-visible errors, and reports through doctor instead of crashing OpenCode.
- Config writes and profile deletion take a lock, use atomic rename where applicable, and never follow symlinks during deletion. Concurrent plugin instances cannot create two owners for the same profile or path.
- Disposal cancels in-flight auxiliary and main work, releases child processes through the child registry, and leaves persisted config, profile ownership, health, and session mappings readable on restart.
- All parsed agy soft errors and unexpected ACP errors are surfaced with an actionable diagnostic and never silently converted into successful assistant output.
- Permission and sandbox settings remain conservative by default. The only automatic tool approval bypass is the explicit `acp_auto_approve=true` setting, which is marked risky in config and dashboard.

## 11. Spikes and Release Gates

Spikes are short, throwaway probes; no spike code merges into the release. Their results are recorded in the implementation notes, and each result either unlocks the feature or forces the stated fallback.

| Spike | Question | Exit criterion and gate |
| --- | --- | --- |
| S1 | Does a fresh profile `HOME` isolate agy credentials and state, which non-secret dotfiles can be linked safely, can login work through pipes, and which environment variables redirect credentials or state? | A working recipe and reviewed allowlist, or documented failure. Named profiles cannot ship without verified credential isolation. No dotfile is linked without an approved allowlist. |
| S2 | Which `settings.json` and other agy settings actually affect `agy acp`? | Per-key verified table with version and observable effect. Only verified keys are editable. |
| S3 | Does `AGY_CLI_AUTO_COMPACT_OVERRIDE` change the real compaction point, and what is the safe floor and margin? | Measured threshold and validated range. If ineffective, the spec fallback in Section 7.3 applies. |
| S4 | Can an integration id wrap agy login in host auth? | Not a release gate. Dashboard subprocess login is the selected path; any future core-auth integration needs a separate decision. |
| S5 | What happens to installation, update, plugin id, commands, and saved model/provider selections when package and plugin id change? | Documented loader behavior and migration notes. Required before publishing the renamed package. |
| S6 | Can an existing OpenCode session replay its context into a new agy session on another profile? | Confirmed replay or a documented rejection. If rejected, mid-session switching is disabled and preserved; switching before the first turn remains allowed. |
| S7 | Can auxiliary sessions be prevented from executing any agy tool with side effects? | Verified enforcement method. Without it, `acp_aux_requests=agy` cannot remain the default and requires owner approval before release. |
| S8 | Does agy use the OS credential manager when one is available, and does `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` pin token storage under the profile HOME? Does agy's advertised `sessionCapabilities.resume` make `session/resume` preferable to `session/load`? | Probe with a desktop keyring present. The forced-file-storage pin ships only with verified file-path token storage under the profile HOME; otherwise the pin is dropped and the limitation documented. The resume question is recorded only; no routing change in this release. |

| S9 | Does the plugin work when the OpenCode server runs headless (remote topology: `opencode serve` plus a second client connected via `--server`)? | Verified: models visible to the remote client, one real ACP turn completes, permission prompts surface on the remote client, and dashboard RPC is reachable. A localhost two-process simulation is acceptable minimal evidence; without it, remote deployment is documented as supported-but-unverified. |

## 12. Verification and Acceptance Criteria

Verification combines unit tests, fake-agy ACP integration tests, isolated-filesystem migration tests, and live end-to-end tests against the real `agy` binary. Live tests use isolated test config, state, and profile directories and never copy real credentials.

The release is accepted only when all of the following are proven:

1. A fresh session uses `default` and the real HOME; a named profile uses its isolated HOME; switching profile obeys S6; session bindings persist across restart; dormant mappings clean up correctly on profile deletion.
2. Two profiles never share credential state, runtime children, conversation mapping, health state, or auxiliary sessions. Global child count never exceeds `acp_max_concurrent_children`.
3. Profile dotfile linking matches only the S1-approved allowlist, excludes all documented credential paths, and survives profile deletion without following symlinks.
4. TOS, verification, and license notices bench the profile, stop without automatic retry or fallback, show the appeal URL, and clear only through explicit `retry after review`.
5. `agy usage --json` runs on demand per profile, caches for 60 seconds, never polls in the background, and never switches profiles automatically.
6. Config v2 loads valid keys, falls back per invalid key, reports legacy and unknown keys, never auto-rewrites during load, backs up before explicit rewrite, and writes user config only from the dashboard.
7. Legacy `antigravity-accounts.json` is deleted only after a verified `0600` backup and valid effective config. Failure paths preserve the original and never log secrets. OpenCode auth records and other legacy files are untouched and reported.
8. Auxiliary `title`, `compaction`, and `generate` use the bound profile, follow the session model and variant, persist separate ACP sessions, execute no tools, and fail locally without provider or profile fallback. S7 enforcement passes.
9. Compaction validation rejects invalid values with doctor diagnostics, aligns advertised context and agy threshold, handles S3 fallback, and detects known soft-failure text without treating it as assistant output.
10. Native tool parts activate automatically when the host capability exists and suppress text narration; without the capability, `acp_tool_narration` modes behave as specified.
11. Native modules, OAuth credentials, native provider and auth registration, `google_search`, account rotation, and auto-update are absent from the release build and tests. No import or generated schema references them.
12. The package rename behaves as verified by S5. Existing sessions do not crash the plugin. The old npm package is deprecated only after the new package is published and verified.
13. Documentation is updated for install, migration, profile isolation, corrected credential scoping, settings provenance, privacy notice, compatibility matrix, and known upstream tool-part status. Generated schema and docs tables match the registry.

Any live acceptance criterion that cannot run in the current environment is reported as `NOT PERFORMED` with the exact blocker, alongside the closest executed fake-agy or isolated-filesystem test. It is not reported as passed.

## 13. Delivery Constraints

- Implementation starts only after this spec and the implementation plan are reviewed and committed under the repository's Superpowers commit gate.
- P3 technical failover, automatic quota rotation, provider-neutral display restoration, and the OpenCode core API implementation remain out of scope and require separate decisions.
- The old npm package remains installable as the rollback path, but the new major release has no runtime fallback to its native path.
- This spec is the controlling document for implementation contracts. If a spike contradicts it, implementation pauses and the affected section is revised with the owner before proceeding.
