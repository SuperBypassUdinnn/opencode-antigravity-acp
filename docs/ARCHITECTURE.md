# Architecture Guide

OpenCode plugin for Google Antigravity over the Agent Client Protocol (ACP).
All inference goes through Google's official `agy` binary over ACP. Credentials,
token refresh, model catalog, tools, and the primary conversation loop belong to
`agy`. The native fetch interceptor, OAuth flow, request transformation, account
rotation, and `google_search` are removed.

## Overview

The OpenCode host loads `opencode-antigravity-provider` (`src/v2.ts`, entrypoint
`index.ts`). On setup the plugin registers only provider `antigravity-provider` via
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
own gemini root; per-command environment classes (account `HOME` for
login/status/logout/catalog, isolated temporary `HOME` for quota, real `HOME`
with `--gemini-dir` for runtime children) are specified in
[profiles-and-rpc.md](architecture/profiles-and-rpc.md).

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
├── v2.ts                 # OpenCode V2 plugin registration & lifecycle (ACP only);
│                         # index.ts package entrypoint; tui.ts + tui/ dashboard
└── plugin/
    ├── acp/              # ACP transport, runtime, session map, catalog, limits, elicitation, tool display, host/ adapters
    │   └── aisdk/        # AISDK LanguageModelV3 adapter: prompt-converter, stream-adapter, language-model,
    │   │                 # history-sanitizer (#57044), round-trip-coordinator, round-trip-adapter
    ├── compaction/       # Compaction alignment, validation, soft-error detection
    ├── config/           # Registry, Zod schema, loader, writer, models, updaters
    │   └── live-config.ts  # Tier 1 zero-cache-miss LiveConfigRef hot-reload
    ├── deid/             # Vendored vault/engine, outbound/inbound transforms, scanner, strict watch, hooks shim
    ├── expose/           # V1 allowlist, shared guards, loopback host server, stdio proxy, bridge builder, capabilities/
    ├── migration/        # Legacy account backup and purge
    ├── policy-enforcer/  # Shared agy hook contract, atomic state, controller, executable, provisioner
    ├── profiles/         # Isolated homes, dotfiles, health benching, auth, quota, router, runtime manager
    └── *.ts              # dashboard-rpc (AntigravityDashboardRpc), doctor (collectDoctorReport),
                          # logger (createLogger + diagnostics sink), paths (resolvePluginPaths),
                          # settings-service, startup
```

## Key Design Patterns

1. **Single ACP inference path:** All inference flows through `agy acp`; zero direct requests hit Google endpoints. Availability depends on the `agy` presence probe; benches are enforced per profile at request time.
2. **Uniform derived account roots, shared conversations, and home mirroring:** `ProfileRuntimeManager` builds one lazy `ProfileStack` (transport + runtime) per account. Under the default `acp_mcp_scope: "managed"` with empty `acp_gemini_dir`, every account (including migrated `system`) is treated uniformly with pinned file-token storage and `--gemini-dir <account.home>/.gemini`; a global child registry caps concurrent `agy acp` children at `acp_max_concurrent_children` (default 4, no cap on saved accounts); allowlisted `acp_home_mirror` entries mirror from the real `HOME`, and eligible roots symlink conversations to the shared directory. Escape hatches (`inherit`, `isolated`, `custom`, explicit `acp_gemini_dir`) keep legacy real-HOME behavior. See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
3. **Session binding, shared primary store, zero-account refusal:** `ProfileRequestRouter.fetch` binds unmapped `x-opencode-session-id` requests to `default_account` (persisted under `account/session-bindings`, migrated copy-then-delete from `profile/session-bindings`). When zero accounts are configured outside `legacyMode`, `src/v2.ts` hides all `antigravity-provider` models at startup, the TUI hides them immediately via `filterModel`, and the router refuses requests locally with `NO_ACCOUNT_ERROR_MESSAGE` without spawning `agy acp`. Shared-conversations stacks preserve the shared primary `agy` session across account switches (`continuedConversation: true`); `acp/session/<namespace>/<keyID>` records are keyed by OpenCode session ID and are not migrated during the v2-to-v3 upgrade. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
4. **Persistent notice benching:** TOS, verification, and license notices bench an account immediately under `account/health` (migrated copy-then-delete from `profile/health`) and clear only through explicit `retry after review` (`ProfileHealthService.retryAfterReview`). Auth, quota, and security notices, as well as duplicate-email credential refreshes, do not clear or bypass benches.
5. **Full context windows and OpenCode-managed compaction:** `acpModelLimits(modelId)` advertises full base windows from `ACP_BASE_WINDOWS` / `ACP_FALLBACK_WINDOW`. `AGY_CLI_AUTO_COMPACT_OVERRIDE` is pinned to `"99%"` in `spawnEnv` (`runtime-manager.ts`) so OpenCode owns compaction; inherited values are stripped. Legacy `acp_auto_compact_override` is retired in `OBSOLETE_CONFIG_KEYS`.
6. **Deterministic session-map continuity:** `AcpSessionMap` commits only the delivered prefix on establishment and advances on prompt success only. Forward turns with non-user prefix drift and an intact user-message spine stay on `delta` (`driftResync: true`); true reverts without a matching checkpoint replay the untrimmed prefix chunked (up to `6 x 120 KB`), and only permanent missing sessions discard the record. Per-connection residency (`loadedSessions`, `appliedConfig`, `appliedMcpSignature`) lives in `WeakMap`s. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
7. **Single-use permission replies:** `selectPermissionOption` returns only `allow_once`/`reject_once` (`allow_always`/`reject_always` are never selected). Target mutations on a pending permission fail closed (`cancelled`). For primary, allowlisted, non-denylisted `opencode-tools` calls over the active loopback bridge, the ACP hop auto-allows once so OpenCode's `permission.assert(...)` acts as the single interactive gate. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
8. **Tool display (native or narration):** Uses native tool parts when the host exposes `ctx.session.toolPart`, otherwise text narration per `acp_tool_narration`. Includes `call_mcp_tool` display mapping, duplicate bridged-card suppression (excluding direct local capabilities), `rawOutput`/`output` fallback (with documented `agy` 1.6.4 wire omissions), LCS diff metadata, per-session workdir, and content-free edit attribution journals. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
9. **Auxiliary session isolation and cross-model in-place compaction:** `title` and `generate` run in isolated tool-free agy ACP sessions (`AuxiliaryToolGuard`, `--cli_dir_name aux`, deny-all aux settings, no `aux-home` second login); eligible `compaction` requests run warm in-place on the primary session behind a reverse-fork `preSnapshotID`, including across model switches, with automatic fallback to isolated `aux:<id>:compaction`. Auxiliary sessions always receive `[]` MCP servers and fail locally when `acp_aux_requests` is `skip`. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
10. **Config v3 provenance and one-way migration:** `loadConfigState` merges defaults, user, and project configs, skips user-only keys (`accounts`, `default_account`, `acp_home_mirror`) from project config, projects v2 inputs fail-open in memory with a warning diagnostic, and reports diagnostics without auto-rewriting. Startup runs `migrateUserConfigV2ToV3` once (mode `0600` backup inside `0700` `legacy-backups/`, atomic rename to `config_version: 3`, dropping retired keys `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile`). Explicit writes use `writeUserConfig` (atomic rename, mode `0600`, `0700` backup dir).
11. **Connection setup cap:** `AcpConnection.spawn` and `requestCapped` (`session/new`, `session/load`, `session/fork`) enforce an abortable 60-second `SETUP_TIMEOUT_MS`, killing stalled children.
12. **Headless and interactive question delivery:** Pre-classifies headless turns (`ask_question` completed via `notifyToolCallUpdate` for numbered text fallback) and maps interactive `elicitation/create` schemas to OpenCode forms with short tab headers (`Q1`, `Q2`, ...), inline `<question>_other` write-in rows, and `session/cancel` on interactive dismiss. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
13. **Deid outbound masking and inbound restore:** Masks prompts outbound before dispatch and restores display fields inbound through `AcpConnection.emitUpdate`. Strict mode adds static shim deny rules, `restoreAndScan` (`[REDACTED:deid]`), and heartbeat watching. See [deid-and-hooks-shim.md](architecture/deid-and-hooks-shim.md).
14. **Tool exposure bridge and invariants:** Opt-in (`acp_tool_expose: false`, allowlist `[]`). Loopback `LocalToolBridgeServer` (`127.0.0.1:0`, timing-safe 256-bit bearer token) serves `GET /tools/list` and `POST /tools/call`; stdio `aggregator.js` proxies when credentials are set and falls back to local `CAPABILITIES` otherwise. `HARD_DENYLIST` is non-overridable. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
15. **Shadow subagent sessions (option 3b):** When `acp_subagent_shadow_sessions` is enabled (default), `invoke_subagent` calls mirror into read-only shadow OpenCode child sessions correlated through the `subagent-reporter` hook bundle. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
16. **Doctor report pagination and diagnostics sink:** Doctor collects read-only state on demand (config, benches, tool-part mode, exposure support, deid posture, legacy artifacts) with explicit pagination and `ctrl+r` refresh. `configureFileSink` appends `warn`/`error` entries to `<stateDir>/logs/diagnostics.log` (`0700`/`0600`). See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
17. **Login-driven staging add-account and email-first TUI:** adding an account requires no user-supplied ID: `accountAddStart` stages `agy login --no-browser` in an isolated `<profilesDir>/.staging-<uuid>/home`, and `accountAddComplete` deduplicates via SHA-256 `account/email-hashes` (duplicates atomically swap tokens into the existing home; new accounts promote with a v2 owner marker and auto-set `default_account` when empty). Re-auth overwrites with `force: true` and disposes the live stack; subagents inherit their ancestor session's bound account (max depth 8); the TUI surfaces email-first footer badges, quick account picking, nested `ESC` navigation, in-place refreshes, and Zod-typed Settings editors. See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
18. **Mode A native subagent guard:** when the exposure bridge is active and `subagent` is exposed, the plugin provisions the shared `policy-enforcer` agy hook bundle and atomically writes per-gemini-root state; `acp_native_subagent_guard` (default on) denies native `invoke_subagent` in every Mode A conversation, including child/shadow conversations, with `acp_native_subagent_allowlist` permitting only the conversation mapped to a listed OpenCode session. Mode B is pass-through; missing or corrupt state fails open. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).

## Request Flow

1. **Setup:** `AntigravityV2Plugin.setup` loads config, caps concurrent children, probes `agy` presence, runs `runStartup`, builds profile manager/router/services/dashboard RPC, registers a single `ctx.mcp.transform` observer, starts `LocalToolBridgeServer` when enabled on a compatible host (configuring the Mode A policy-enforcer guard on the manager), and wires `http.request` and `context` hooks.
2. **Dispatch:** `ProfileRequestRouter.fetch` resolves the session profile and calls `AcpTransport.fetch`; `SseSynthesizer` streams frames incrementally, model selection composes family + variant tier via `session/set_model`, and final usage derives from attributed `usage_update` occupancy. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
3. **Tools & auxiliary calls:** Built-in `agy` tools go through `ctx.permission.assert`; bridged `opencode-tools` calls run via `ctx.session.tool.execute` with a single OpenCode permission prompt. Auxiliary calls stay isolated and tool-free.

## Stock Upstream Dual Path and AISDK LanguageModelV3 (v0.2.0)

### Dual-path host selection

At setup the plugin classifies the OpenCode host by structural detection of
`ctx.session.toolPart` and `ctx.session.tool`:

- **Fork hosts** (either API present): stay on the existing `http.request` +
  `SseSynthesizer` path through `ProfileRequestRouter.fetch()` with
  `ctx.session.toolPart` native parts and direct `ctx.session.tool` execution.
  `acp_tool_display: "narration"` forces text narration instead; `"auto"` and
  `"native"` preserve native behavior.
- **Stock upstream OpenCode `2.7.0+` hosts** (neither API present): route model
  requests through `ctx.aisdk.hook("language", ...)` scoped to
  `{ providerID: "antigravity-provider" }`, which attaches `AcpLanguageModelV3`
  when `acp_tool_display` is not `"narration"` or the stock round-trip bridge is
  active. `acp_tool_display: "narration"` with an inactive bridge bypasses
  `LanguageModelV3` and falls back to `http.request` + `SseSynthesizer` text
  narration.

### Direct structured turn seam

To avoid double-serializing prompts (converting `LanguageModelV3Prompt` to fake
Gemini JSON and re-parsing synthetic SSE), both paths share a direct structured
turn seam:

- `ProfileRequestRouter.resolveTurnStack(sessionID, modelId)` runs the same
  profile resolution, persistent bench enforcement, and per-model stack lookup
  as `fetch()`, returning `{ profile, stack }`, and is exposed through
  `active-router.ts` alongside `activeFetch`.
- `AcpTransport.startStructuredTurn(params, sink)` accepts parsed
  `{ modelId, contents, systemPrompt, headers, signal }` and runs the shared
  turn setup (`identity.resolve`, `acp_aux_requests === "skip"` rejection,
  `composeAcpModelId`, `resolveAcpThoughtLevel`, `resolveAcpMode`,
  `parseCompactionEpochHeader`, `cwdForSession`, `runtime.startTurn`,
  `recordVerifiedWindow`, `subagentSessions?.onParentTurnEnd`), returning the
  structured turn session. `AcpTransport.fetch()` delegates to this helper so
  business logic is never duplicated.

### `src/plugin/acp/aisdk/` modules

- `prompt-converter.ts`: `convertV3PromptToGemini` converts a
  `LanguageModelV3Prompt` into `{ systemPrompt?, contents: GeminiContent[] }`,
  handling `system`/`user`/`assistant`/`tool` roles, `file` parts as
  `inlineData`, `reasoning` parts as `thought: true`, and `tool-call` /
  `tool-result` parts as `functionCall` / `functionResponse` so
  `AcpSessionMap` fingerprints stay stable across turn strategies.
- `stream-adapter.ts`: `AcpV3StreamAdapter` owns the per-step
  `LanguageModelV3StreamPart` emission lifecycle — text/reasoning blocks with
  deterministic monotonic IDs, native tool parts (`providerExecuted: true`) with
  per-`toolCallId` name locking and bridged-call deduplication, action-aware
  output formatting (`edit` unified diffs, `todowrite` ASCII checklists), and
  occupancy-derived usage on turn completion.
- `language-model.ts`: `createAcpLanguageModelV3` implements `LanguageModelV3`
  (`specificationVersion: "v3"`, `provider: "antigravity-provider"`), wrapping
  `doStream`/`doGenerate` over the structured turn seam and wiring
  `ReadableStream.cancel()` to `handle.cancel?.()`.
- `history-sanitizer.ts`: `sanitizeProviderExecutedHistory` is the pure
  surgical sanitizer for `anomalyco/opencode#57044`, converting Antigravity
  `providerExecuted` tool parts into bounded text summaries on cross-provider
  switches and auxiliary (`compaction`, `title`, `generate`) requests.
- `round-trip-coordinator.ts`: `RoundTripCoordinator` is a per-session
  turn-bridge state machine managing suspended host-tool calls, 25 ms
  micro-batch coalescing (max 8 calls), resume matching, and fail-closed teardown
  across the five anti-deadlock failure modes.
- `round-trip-adapter.ts`: `createRoundTripSessionToolAdapter` implements
  `SessionToolAPI` (`definitions()` + `execute()`) backed by live session tool
  snapshots and `RoundTripCoordinator`.

### Action-aware tool narration

`formatStructuredToolNarration` (with `formatStructuredToolFailure`) produces
distinct action + target lines per `toolCallId` (`[tool] read <path>`,
`[tool] write <path>`, `[tool] edit <path>`, `[tool] shell <command>`,
`[tool] mcp <server>/<tool>`, `[tool] todowrite (<N> items)`, etc.) for both
`summary` (one concise line per call, capped at 100 chars) and `full` (every
distinct `toolCallId`/`status` transition with bounded detail) modes. A
per-`toolCallId` identity cache retains the canonical action across sparse
`tool_call_update` frames, fixing the prior defect where distinct tools sharing
a generic `File <path>` title narrated identically and where `full`-mode
dedup dropped distinct calls.

### Tier 1 zero-cache-miss live config reload

`src/plugin/config/live-config.ts` provides `createLiveConfigRef`, a
`LiveConfigRef` (`current()`, `refresh()`, `subscribe()`) that tracks the user
and project config file fingerprint (`mtimeMs` + `size`) and calls
`loadConfigState` only when changed or on explicit `refresh()`. `src/v2.ts`
refreshes it immediately on `SettingsService.save()` (via an `onSaved` hook).
All Tier 1 keys (`acp_tool_display`, `acp_tool_narration`,
`acp_permission_fallback`, `acp_compaction_strategy`, `acp_thought_level`,
`acp_aux_requests`, `acp_max_concurrent_children`, `acp_revert_*`,
`acp_subagent_shadow_sessions`, `acp_native_*_guard/allowlist`) apply on the
very next turn with zero restart, zero agy respawn, and zero prompt-cache-miss
risk. Tier 2/3 keys mark `restartPending` in `SettingsService` so they never
silently recycle warm sessions.

## MCP Transport: Bridge vs Native

`acp_mcp_transport` (`"auto"` default, `"bridge"`, `"native"`, registered in
`src/plugin/config/registry.ts`) selects how OpenCode MCP capabilities reach
`agy`. `auto` resolves to `"bridge"` when the host exposes
`ctx.session.tool.{execute,definitions}` (fork host) and to `"native"` on stock
upstream OpenCode so OpenCode MCP servers work out of the box. `"bridge"`
routes all OpenCode MCP tools, resources, and prompts through the single
`opencode-tools` loopback bridge (fail-closed on older hosts, tools-only
degradation without the host `ctx.mcp` APIs, per-session bearer tokens,
independent of `acp_tool_expose`); `"native"` is the legacy escape hatch that
mirrors user-level Gemini config and enabled MCP servers into each `agy acp`
session. Whether `agy` exposes MCP prompts to the model (beyond protocol
`prompts/list` and `prompts/get`) remains unverified;
`script/test-acp-integration.mjs` carries the scripted bridge scenarios. See
[tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).

## Config Schema v3, Storage Keys, and Model Catalog

- **Config:** Single source of truth is `SETTINGS` in `src/plugin/config/registry.ts` (37 keys, `config_version: 3`); `docs/SETTINGS.md` and `assets/antigravity.schema.json` are generated by `npx tsx script/build-settings-docs.ts` and `npm run build:schema`. User-only keys: `accounts`, `default_account`, `acp_home_mirror`.
- **Storage keys (`ctx.storage`):** `account/session-bindings`, `account/health`, and `account/email-hashes` (copy-then-delete migrations from the legacy `profile/*` keys); `acp/session/*` namespaces are unchanged.
- **Model catalog and migration:** the static catalog and tierless base windows plus the one-way backed-up `v2 -> v3` migration are specified in [profiles-and-rpc.md](architecture/profiles-and-rpc.md).

## Key Functions Reference

- **Plugin, config, and routing:** `AntigravityV2Plugin.setup(ctx)` (provider registration, one-way `v2 -> v3` migration, zero-account model hiding, lifecycle), `setActiveRouter(fetch)` / `activeFetch()` (`globalThis`-backed reload indirection so stale closures delegate to the newest generation), `loadConfigState` / `loadConfig` (provenance-aware v3 load with fail-open in-memory v2 projection), `migrateV2ConfigObject` / `migrateUserConfigV2ToV3` (one-way backed-up `v2 -> v3` rewrite) with `writeUserConfig` (atomic write, `0600` backup), `ProfileRequestRouter.fetch` (per-account dispatch with zero-account refusal), `ProfileRuntimeManager.getStack` (lazy per-account stack), and `SettingsService.save` (validated settings write).
- **Accounts, homes, and quota:** `createStagingAccountHome` / `promoteStagingAccountHome` / `swapStagingTokensIntoHome` / `pruneStaleStagingHomes` (staging add-account lifecycle and atomic duplicate token swap), `hashAccountEmail` / `createAccountEmailHashStore` (normalized SHA-256 hashing and `account/email-hashes` persistence), `ProfileService.registerPromotedAccount` / `ProfileService.deleteProfile` (registration with first-account default, uniform deletion down to zero accounts), `ProfileHealthService.retryAfterReview` (explicit bench clearing), `buildProfileRuntimeEnvironment` / `buildProfileEnvironment` / `prepareIsolatedQuotaHome` (the three environment classes: runtime child, account command, isolated quota HOME), `ensureSharedConversationsLink` / `ensureHomeMirror` / `migrateLegacyManagedRoot` (idempotent linking and one-time managed-root rename), and `QuotaService.get` (cached quota with in-flight coalescing).
- **Guards, display, and diagnostics:** `provisionPolicyEnforcer` / `evaluatePreToolUse` (shared hook bundle and Mode A guard contract), `analyzeWorkspaceRuleDedupe` (exact `AGENTS.md` deduplication with fail-closed masked-space matching, structured miss reasons, and no prompt-text leakage), `collectDoctorReport` (aggregated content-free diagnostics), `selectToolDisplay` (native vs narration), and `deriveCompactionPlan` (compaction env and window derivation).
