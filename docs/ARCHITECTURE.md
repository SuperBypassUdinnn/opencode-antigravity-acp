# Architecture Guide

OpenCode plugin for Google Antigravity over the Agent Client Protocol (ACP).
All inference goes through Google's official `agy` binary over ACP. Credentials,
token refresh, model catalog, tools, and the primary conversation loop belong to
`agy`. The native fetch interceptor, OAuth flow, request transformation, account
rotation, and `google_search` are removed.

## Overview

The OpenCode host loads `opencode-antigravity-acp` (`src/v2.ts`, entrypoint
`index.ts`). On setup the plugin registers only provider `antigravity-acp` via
OpenCode's native `@opencode/ai/providers/google` package with a
`ctx.session.hook("http.request", ...)` short-circuit to `activeFetch()`. There
is no native Google provider, no `ctx.integration`, no `ctx.tool.transform`, no
native model transforms, and no `ctx.aisdk.hook`.

Every model request flows through `ProfileRequestRouter`, which reads
`x-opencode-session-id`, refuses immediately with `NO_ACCOUNT_ERROR_MESSAGE`
when zero accounts are configured (outside `legacyMode`), binds an unmapped
session to `default_account`, and dispatches to that account's lazy ACP stack
(`AcpTransport` + `AcpRuntime`). Each account isolates credentials, runtime
children, conversation mappings, health state, and auxiliary sessions under its
own gemini root. Login/status/logout/model-catalog commands run with
`HOME=<account home>`; quota runs `agy usage --json` in an isolated temporary
`HOME` exposing only symlinked profile credential state so usage never loads
the mirrored global MCP configuration. Derived account ACP runtime children
keep the real user `HOME` for child shells and pass
`--gemini-dir <account.home>/.gemini` with file-token storage pinned
(agy 1.6.4 redirects credential lookup as well as state when pinned).

Every non-trivial source file opens with a `Purpose` / `Data & Logic Flow` /
`Key Components` header comment.

## Deep-Dive Subsystem Docs

| Document | Scope |
| --- | --- |
| [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md) | Tool display (native/narration), FIFO barrier, `call_mcp_tool`, diff metadata, edit attribution, V1 allowlist, `LocalToolBridgeServer`, stdio thin proxy, single-gate ACP-hop auto-allow, Mode A policy-enforcer native subagent guard, `src/v2.ts` bridge wiring |
| [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md) | Session-map commit/divergence, PDF `resource` blobs, compaction checkpoints, per-connection `WeakMap` residency, live MCP reload, auxiliary isolation, `ask_question` elicitation, shadow subagent sessions |
| [deid-and-hooks-shim.md](architecture/deid-and-hooks-shim.md) | Deid partial/strict modes, outbound/inbound transforms, strict-mode scanner and heartbeat watch, `shim-core`/`shim`/`provision`, JSONL diagnostics sink |
| [profiles-and-rpc.md](architecture/profiles-and-rpc.md) | Profile home validation, dotfile linking, `buildProfileEnvironment` / `buildProfileRuntimeEnvironment`, derived named-profile `--gemini-dir`, `SettingsService`, `AntigravityDashboardRpc`, `/antigravity` TUI dashboard contract |
| [SETTINGS.md](SETTINGS.md) | Generated settings reference (`src/plugin/config/registry.ts`) |
| [ACP-AGENTS-OVERLAY.md](ACP-AGENTS-OVERLAY.md) | Dynamic hybrid subagent overlay (Mode A / Mode B) |
| [COMPATIBILITY.md](COMPATIBILITY.md) | Host compatibility matrix and feature-detection fallbacks |
| [VERIFICATION.md](VERIFICATION.md) | Verification events, pipeline gates, and verify-once cache |

## Module Structure

```
src/
├── v2.ts                 # OpenCode V2 plugin registration & lifecycle (ACP only)
├── index.ts              # Package entrypoint, exports AntigravityV2Plugin
├── tui.ts                # /antigravity and /ag dashboard plugin
├── tui/                  # Dashboard panels and OpenTUI JSX view adapter
└── plugin/
    ├── acp/              # ACP transport, runtime, session map, catalog, limits, elicitation, tool display, host/ adapters
    ├── compaction/       # Compaction alignment, validation, soft-error detection
    ├── config/           # Registry, Zod schema, loader, writer, models, updaters
    ├── deid/             # Vendored vault/engine, outbound/inbound transforms, scanner, strict watch, hooks shim
    ├── expose/           # V1 allowlist, shared guards, loopback host server, stdio proxy, bridge builder, capabilities/
    ├── migration/        # Legacy account backup and purge
    ├── policy-enforcer/   # Shared agy hook contract, atomic state, controller, executable, provisioner
    ├── profiles/         # Isolated homes, dotfiles, health benching, auth, quota, router, runtime manager
    ├── dashboard-rpc.ts  # AntigravityDashboardRpc handlers
    ├── doctor.ts         # collectDoctorReport
    ├── logger.ts         # createLogger and diagnostics file sink
    ├── paths.ts          # resolvePluginPaths
    ├── settings-service.ts
    └── startup.ts
```

## Key Design Patterns

1. **Single ACP inference path:** All inference flows through `agy acp`; zero direct requests hit Google endpoints. Availability depends on the `agy` presence probe; benches are enforced per profile at request time.
2. **Uniform derived account roots, shared conversations, and home mirroring:** `ProfileRuntimeManager` builds one lazy `ProfileStack` (transport + runtime) per account with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and blocked variables removed. Under the default `acp_mcp_scope: "managed"` with empty `acp_gemini_dir`, every account (including migrated `system` at `<profilesDir>/builtin/home` and login-created UUID accounts at `<profilesDir>/<storageId>/home`, mode `0700`, v2 owner marker `0600`) is treated uniformly, keeps the real user `HOME` and `REAL_HOME` in `buildProfileRuntimeEnvironment`, pins `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, and passes `--gemini-dir <account.home>/.gemini`. On first resolution of a migrated `system` account, any legacy `managedGeminiDir()` root moves once via `rename` to `<builtinHome>/.gemini` with `.migrated-from-managed` (fail-open to `legacyMode` real-HOME mode on rename error, requiring one-time sign-in via `Accounts -> Re-auth` on success). Escape hatches (`inherit`, `isolated`, `custom`, or explicit `acp_gemini_dir`) keep legacy unpinned real-HOME behavior; login, auth, logout, and model-catalog commands use `buildProfileEnvironment` (`HOME=<account home>`), while quota runs `agy usage --json` in a fresh temporary `HOME` with only the profile's `.gemini/antigravity-cli` (and optional `.config/antigravity`) state symlinked, keeping `.gemini/config` absent so the usage command does not bootstrap MCP servers. Before linking shared conversations, `ensureHomeMirror` symlinks allowlisted `acp_home_mirror` entries (default `config/skills.json`, `config/mcp_config.json`) from `<REAL_HOME>/.gemini` into each derived root while rejecting traversal and credential/state paths (writes by `agy` through a mirrored link modify the user's original file). Eligible derived roots then symlink `<geminiRoot>/antigravity-cli/conversations` to `sharedConversationsDir` (`$XDG_STATE_HOME/opencode-antigravity-acp/shared/conversations`, mode `0700`) via `ensureSharedConversationsLink`, keeping per-account OAuth tokens, `conversation_summaries.db`, `aux/settings.json`, and plugin hooks isolated while leaving standalone `<REAL_HOME>/.gemini/antigravity-cli/conversations/` untouched. The global child registry caps concurrent `agy acp` children at `acp_max_concurrent_children` (default 4); there is no cap on saved accounts. See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
3. **Session binding, shared primary store, zero-account refusal, and account resolution:** `ProfileRequestRouter.fetch` binds unmapped `x-opencode-session-id` requests to `default_account` (persisted under `account/session-bindings`, migrated copy-then-delete from `profile/session-bindings`). When zero accounts are configured and `legacyMode` is not active, `src/v2.ts` hides all `antigravity-acp` models at startup, the TUI hides them immediately via `filterModel`, and `ProfileRequestRouter` refuses requests locally with `NO_ACCOUNT_ERROR_MESSAGE` without spawning `agy acp` or creating directories. For shared-conversations stacks, `createSharedAwareSessionStore` stores primary records under `acp/session/shared/` (with transparent read-through migration from `acp/session/<accountNamespace>/`) so switching accounts preserves the shared primary `agy` session (`continuedConversation: true`) while auxiliary keys remain account-namespaced. `acp/session/<namespace>/<keyID>` records are keyed by OpenCode session ID and are not migrated during the v2-to-v3 upgrade.
4. **Persistent notice benching:** TOS, verification, and license notices bench an account immediately under `account/health` (migrated copy-then-delete from `profile/health`) and clear only through explicit `retry after review` (`ProfileHealthService.retryAfterReview`). Auth, quota, and security notices, as well as duplicate-email credential refreshes, do not clear or bypass benches.
5. **Full context windows and OpenCode-managed compaction:** `acpModelLimits(modelId)` advertises full base windows from `ACP_BASE_WINDOWS` / `ACP_FALLBACK_WINDOW`. `AGY_CLI_AUTO_COMPACT_OVERRIDE` is pinned to `"99%"` in `spawnEnv` (`runtime-manager.ts`) so OpenCode owns compaction; inherited values are stripped. Legacy `acp_auto_compact_override` is retired in `OBSOLETE_CONFIG_KEYS`.
6. **Deterministic session-map continuity:** `AcpSessionMap` commits only the delivered prefix on establishment and advances on prompt success only. Forward turns with non-user prefix drift and an intact user-message spine stay on `delta` (`driftResync: true`) and resync stored fingerprints on commit; true reverts without a matching checkpoint select `replayFresh` with untrimmed `prefixBlocks` packed via `planChunkedPrefix` (up to `6 x 120 KB`, removing the 16 KB cap from `planTurn`). On cold-start `session/load`, transient failures retry once (`LOAD_RETRY_DELAY_MS`, default 500 ms) and fail explicitly without removing the persisted mapping; only permanent missing sessions (`-32002` / absent `.db`) discard the record and run chunked replay. Per-connection residency (`loadedSessions`, `appliedConfig`, `appliedMcpSignature`) lives in `WeakMap`s, and primary turns resolve live MCP servers with drift reload via `session/load`. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
7. **Single-use permission replies:** `selectPermissionOption` returns only `allow_once`/`reject_once` (`allow_always`/`reject_always` are never selected). Target mutations on a pending permission fail closed (`cancelled`). For primary, allowlisted, non-denylisted `opencode-tools` calls over the active loopback bridge, the ACP hop auto-allows once so OpenCode's `permission.assert(...)` acts as the single interactive gate. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
8. **Tool display (native or narration):** Uses native tool parts when the host exposes `ctx.session.toolPart`, otherwise text narration per `acp_tool_narration`. Includes `call_mcp_tool` display mapping, duplicate bridged-card suppression (excluding direct local capabilities), `rawOutput`/`output` fallback (with documented `agy` 1.6.4 wire omissions), LCS diff metadata, per-session workdir, and content-free edit attribution journals. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
9. **Auxiliary session isolation and cross-model in-place compaction (R9):** `title` and `generate` run in isolated tool-free agy ACP sessions (`AuxiliaryToolGuard`) spawned with `--cli_dir_name aux` so they share the profile's single primary login while writing deny-all settings to `<profile.home>/.gemini/antigravity-cli/aux/settings.json` (mode `0600`, no `aux-home` second login required). Eligible `compaction` requests run warm in-place on the primary session behind a reverse-fork `preSnapshotID`, including across `agy` model switches via `conn.setModel`, with automatic fallback to isolated `aux:<id>:compaction`. Auxiliary sessions always receive `[]` MCP servers and fail locally when `acp_aux_requests` is `skip`.
10. **Config v3 provenance and one-way migration:** `loadConfigState` merges defaults, user, and project configs, skips user-only keys (`accounts`, `default_account`, `acp_home_mirror`) from project config, projects v2 inputs fail-open in memory with a warning diagnostic, and reports diagnostics without auto-rewriting. Startup runs `migrateUserConfigV2ToV3` once (mode `0600` backup inside `0700` `legacy-backups/`, atomic rename to `config_version: 3`, dropping retired keys `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile`). Explicit writes use `writeUserConfig` (atomic rename, mode `0600`, `0700` backup dir).
11. **Connection setup cap:** `AcpConnection.spawn` and `requestCapped` (`session/new`, `session/load`, `session/fork`) enforce an abortable 60-second `SETUP_TIMEOUT_MS`, killing stalled children.
12. **Headless and interactive question delivery:** Pre-classifies headless turns (`ask_question` completed via `notifyToolCallUpdate` for numbered text fallback) and maps interactive `elicitation/create` schemas to OpenCode forms with short tab headers (`Q1`, `Q2`, ...), inline `<question>_other` write-in rows, and `session/cancel` on interactive dismiss. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
13. **Deid outbound masking and inbound restore:** Masks prompts outbound before dispatch and restores display fields inbound through `AcpConnection.emitUpdate`. Strict mode adds static shim deny rules, `restoreAndScan` (`[REDACTED:deid]`), and heartbeat watching. See [deid-and-hooks-shim.md](architecture/deid-and-hooks-shim.md).
14. **Tool exposure bridge and invariants:** Opt-in (`acp_tool_expose: false`, allowlist `[]`). Loopback `LocalToolBridgeServer` (`127.0.0.1:0`, timing-safe 256-bit bearer token) serves `GET /tools/list` and `POST /tools/call`; stdio `aggregator.js` proxies when credentials are set and falls back to local `CAPABILITIES` otherwise. `HARD_DENYLIST` is non-overridable. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
15. **Shadow subagent sessions (option 3b):** When `acp_subagent_shadow_sessions` is enabled (default), `invoke_subagent` calls mirror into read-only shadow OpenCode child sessions correlated through the `subagent-reporter` hook bundle. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
16. **Doctor report pagination and diagnostics sink:** Doctor collects read-only state on demand (config, benches, tool-part mode, exposure support, deid posture, legacy artifacts) with explicit pagination and `ctrl+r` refresh. `configureFileSink` appends `warn`/`error` entries to `<stateDir>/logs/diagnostics.log` (`0700`/`0600`). See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
17. **Login-driven staging add-account, duplicate token swap, and email-first TUI:** Adding an account requires no user-supplied ID. `accountAddStart` spawns `agy login --no-browser` inside `<profilesDir>/.staging-<uuid>/home` (mode `0700`), and `accountAddComplete` checks `account/email-hashes` (SHA-256 of normalized email; never plaintext email on disk) plus an in-memory `auth.status` fallback for legacy accounts. Duplicates atomically `renameSync` `antigravity-oauth-token*` files into the existing account home while preserving its ID, session bindings, and `account/health` bench, and dispose its live `agy acp` stack best-effort. New accounts promote the staging directory to `<profilesDir>/<uuid>` with a v2 owner marker and auto-set `default_account` when empty. Existing-account re-auth uses `accountReauthStart` / `accountReauthComplete` with `force: true` overwrite and stack disposal. Subagents inherit their ancestor session's bound account (`parentSessionID`, cycle-guarded, max depth 8). On Home, pending selection queues in `ctx.storage.memory`, binds deterministically on `experimental.providerUi.onSessionCreated` on fork hosts (with stock `session.created` fallback), and surfaces email-first footer badges (`acp_footer_show_email`, `acp_footer_show_quota`), `showQuickAccountPicker`, nested `ESC` navigation, in-place Quota/Status refresh, and Zod-typed Settings editors with `null` unset sentinel. See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
18. **Mode A native subagent guard:** When the exposure bridge is active and `subagent` is exposed, the plugin provisions the shared `policy-enforcer` agy hook bundle and atomically writes per-gemini-root state (`subagentBridged`, `guardEnabled`, per-conversation overrides). `acp_native_subagent_guard` (default on) denies native `invoke_subagent` in every Mode A conversation, including child/shadow conversations, with `acp_native_subagent_allowlist` permitting only the conversation mapped to a listed OpenCode session; Mode B is pass-through. Fail-open on missing/corrupt state or hook error with bounded synchronous `policy.log` logging. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).

## Request Flow

1. **Setup:** `AntigravityV2Plugin.setup` loads config, caps concurrent children, probes `agy` presence, runs `runStartup`, builds profile manager/router/services/dashboard RPC, registers a single `ctx.mcp.transform` observer, starts `LocalToolBridgeServer` when enabled on a compatible host (configuring the Mode A policy-enforcer guard on the manager), and wires `http.request` and `context` hooks.
2. **Dispatch:** `ProfileRequestRouter.fetch` resolves the session profile and calls `AcpTransport.fetch`. `SseSynthesizer` streams frames incrementally (dropping updates after stream cancellation). Model selection composes family + variant tier via `session/set_model` (falling back to base id on rejection). Final usage derives `promptTokenCount` from attributed `usage_update` occupancy (clamped to base window), emits progressive occupancy-only deltas mid-turn, and scales `cachedContentTokenCount`. A 429/`RESOURCE_EXHAUSTED` with both `systemPrompt.append` and mirrored MCP servers before any update retries once without append.
3. **Tools & auxiliary calls:** Built-in `agy` tools go through `ctx.permission.assert`; bridged `opencode-tools` calls run via `ctx.session.tool.execute` with a single OpenCode permission prompt. Auxiliary calls stay isolated and tool-free.

## MCP Transport: Bridge vs Native

`acp_mcp_transport` (`"auto"` default, `"bridge"`, `"native"`, registered in
`src/plugin/config/registry.ts`) selects how OpenCode MCP capabilities reach
`agy`:

- `auto` (default): resolves to `"bridge"` when the host exposes
  `ctx.session.tool.{execute,definitions}` (fork host), and to `"native"` on
  stock upstream OpenCode so OpenCode MCP servers work out of the box.
- `bridge`: all OpenCode MCP tools, resources, and prompts reach `agy` only
  through the single `opencode-tools` loopback bridge (one `opencode-tools`
  MCP server per host process, owned by OpenCode). In bridge mode:
  - `config/mcp_config.json` is ignored in `acp_home_mirror` with a doctor
    diagnostic; only plugin-owned mirror symlinks are removed from derived
    profile roots, while foreign symlinks and regular files are preserved with
    warnings ([profiles-and-rpc.md](architecture/profiles-and-rpc.md)).
  - ACP `mcpServers` carries no native OpenCode MCP server definitions;
    `acpMcp` resolves to an empty catalog (`{ list: async () => [],
    signature: () => "" }`) so derived profiles spawn no native MCP children
    from the plugin and `agy usage --json` stays MCP-free.
  - MCP exposure works independently of `acp_tool_expose`: with
    `acp_tool_expose: false` the bridge still exposes selected MCP tools,
    resources, and prompts through `opencode-tools`; built-in/local OpenCode
    tool exposure stays gated by `acp_tool_expose` plus
    `acp_tool_expose_allowlist` ([tool-display-and-bridge.md](architecture/tool-display-and-bridge.md)).
  - On older hosts without `ctx.session.tool` the bridge fails closed (no native
    MCP fallback, `failClosedReason: "missing_session_tool"`); hosts with
    `ctx.session.tool` but without the resources/prompts `ctx.mcp` methods
    degrade to tools-only (`mcpSurfaces: ["tools"]`) with a doctor warning.
  - Per-session bearer tokens bind `resources/*` and `prompts/*` requests to
    the owning non-aux `openCodeSessionID` when `agy` omits `_meta`; `tools/call`
    and the global token continue to require `_meta["antigravity.google/conversation_id"]`,
    and aux sessions stay tool-free.
  - Bridge runtime status (`transport`, `active`, `surfaces`, `degraded`,
    `missingHostApis`, `failClosedReason`, `mirrorDiagnostics`,
    `reloadFailures`) is reported by Doctor and the TUI doctor view.
- `native` (escape hatch): legacy behavior — `acp_home_mirror` symlinks user-level
  Gemini config assets (including `config/mcp_config.json`) into each derived
  profile root, and `createOpencodeMcpCatalog` mirrors enabled OpenCode MCP
  servers into each `agy acp` session as native `mcpServers`.

Whether `agy` exposes MCP prompts to the model (beyond protocol `prompts/list`
and `prompts/get`) remains unverified; `script/test-acp-integration.mjs` carries
the scripted bridge scenarios.

## Config Schema v3, Storage Keys, Model Catalog, and Migration

- **Config:** Single source of truth is `SETTINGS` in `src/plugin/config/registry.ts` (37 keys, `config_version: 3`); `docs/SETTINGS.md` and `assets/antigravity.schema.json` are generated by `npx tsx script/build-settings-docs.ts` and `npm run build:schema`. User-only keys: `accounts`, `default_account`, `acp_home_mirror`. Retired into `OBSOLETE_CONFIG_KEYS`: `max_profiles`, `builtin_profile_name`, `acp_footer_show_profile` (alongside previously retired keys such as `acp_auto_compact_override`).
- **Storage keys (`ctx.storage`):** `account/session-bindings` (migrated copy-then-delete from `profile/session-bindings`), `account/health` (migrated copy-then-delete from `profile/health`), and `account/email-hashes` (`{ v: 1, hashes: Record<string, string> }`, storing only lowercase hex SHA-256 of normalized email). `acp/session/<namespace>/<keyID>` and `acp/session/shared/` are unchanged.
- **Model catalog:** `ACP_STATIC_CATALOG` holds `agy` 1.6.0-verified ids (including `gemini-helium-*` and orchestrator models, dropping `gemini-pro-orchestrator-argon`). `ACP_BASE_WINDOWS` defines tierless windows (hydrogen/neon: `1M/262,144`; helium: `1M/65,536`; Claude 5.5 (Opus and Sonnet): `1M/64,000`; fallback: `200K/64,000`).
- **Migration:** `migrateUserConfigV2ToV3` performs a one-way backed-up `v2 -> v3` rewrite preserving unknown third-party keys and dropping retired keys. Legacy `antigravity-accounts.json` is deleted only after a verified `0600` backup and valid effective config; backups are never auto-deleted.

## Key Functions Reference

- `AntigravityV2Plugin.setup(ctx)`: provider registration, one-way `v2 -> v3` migration, zero-account model hiding, and lifecycle.
- `setActiveRouter(fetch)` / `activeFetch()`: `globalThis`-backed reload indirection so stale closures captured before plugin reload delegate to the newest generation.
- `loadConfigState(directory, env?)` / `loadConfig(directory, env?)`: provenance-aware v3 config load with fail-open in-memory v2 projection.
- `migrateV2ConfigObject(raw, options?)` / `migrateUserConfigV2ToV3(input)`: one-way backed-up `v2 -> v3` config migration.
- `writeUserConfig(input)`: atomic user-config write with `0600` backup.
- `hashAccountEmail(email)` / `createAccountEmailHashStore(storage)`: normalized SHA-256 email hashing and `account/email-hashes` persistence.
- `createStagingAccountHome(paths)` / `promoteStagingAccountHome(input)` / `swapStagingTokensIntoHome(input)` / `pruneStaleStagingHomes(paths, options?)`: staging add-account lifecycle and atomic duplicate token swap.
- `ProfileRequestRouter.fetch(input, init?)`: per-account request dispatch with zero-account refusal (`NO_ACCOUNT_ERROR_MESSAGE`).
- `ProfileRuntimeManager.getStack(profile)`: lazy per-account ACP stack.
- `buildProfileRuntimeEnvironment(input)`: ACP runtime child env (real HOME, cache defaults); `buildProfileEnvironment(input)`: login/auth/logout/model-catalog env (account HOME); `prepareIsolatedQuotaHome(profile)`: temporary quota HOME with only credential state symlinked and `.gemini/config` omitted.
- `provisionPolicyEnforcer(input)` / `evaluatePreToolUse(input)`: shared hook bundle and Mode A guard contract.
- `ensureSharedConversationsLink(input)`: idempotent symlink migration from `<geminiRoot>/antigravity-cli/conversations` to `sharedConversationsDir`.
- `ensureHomeMirror(input)`: idempotent realtime symlink mirroring of allowlisted `acp_home_mirror` entries from `<REAL_HOME>/.gemini` into derived roots.
- `migrateLegacyManagedRoot(input)`: one-time rename from legacy `managedGeminiDir()` into `<builtinHome>/.gemini` with fail-open fallback.
- `analyzeWorkspaceRuleDedupe(systemPrompt, workspaceDirs, readRuleFile?, maskForMatch?)`: exact `AGENTS.md` deduplication (including fail-closed matching in the masked space when `maskForMatch` is provided from `DeidActivation.maskText`) returning structured miss reasons and `matchedForm` (`exact` or `masked`) for debug logging without leaking prompt text.
- `ProfileService.registerPromotedAccount(accountID, home)` / `ProfileService.deleteProfile(accountID, options)`: account registration with first-account default assignment, uniform deletion down to zero accounts, default auto-promotion, and hash/bench/binding cleanup.
- `ProfileHealthService.retryAfterReview(profileID)`: explicit bench clearing.
- `QuotaService.get(profileID, { force? })`: on-demand cached quota with per-profile in-flight coalescing and an isolated temporary HOME.
- `SettingsService.save(input)`: validated settings write.
- `collectDoctorReport(input)`: aggregated content-free diagnostics report.
- `selectToolDisplay(input)`: native vs narration display selection.
- `deriveCompactionPlan(input)`: compaction env and window derivation.
