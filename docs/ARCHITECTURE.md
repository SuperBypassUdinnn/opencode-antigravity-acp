# Architecture Guide

OpenCode plugin for Google Antigravity over the Agent Client Protocol (ACP). The
plugin has a single inference path through Google's official `agy` binary over
ACP. Credentials, token refresh, model catalog, tools, and the conversation loop
belong to `agy`. The native fetch interceptor, OAuth flow, request
transformation, account rotation, and `google_search` are removed.

## Overview

Every source and test file opens with the standardized architecture header
(`Purpose`, `Data & Logic Flow`, `Key Components`) required by the scaffold
governance audit; the per-module responsibilities documented below remain the
canonical map.

The OpenCode host loads `opencode-antigravity-acp` (`src/v2.ts`, entrypoint
`index.ts`). On setup the plugin registers the `antigravity-acp` provider with
ACP model hooks, a context hook, an ACP SDK hook, tool-part capability
detection, and disposal. There is no native Google provider, no `ctx.integration`,
no `ctx.tool.transform`, no native model transforms, and no Google SDK hook.

Every model request flows through `ProfileRequestRouter`, which reads the
`x-opencode-session-id` header, binds an unmapped session to the current default
profile, and dispatches to that profile's lazy ACP stack (`AcpTransport` +
`AcpRuntime`). Each profile runs `agy acp` with its own `$HOME`, so two profiles
never share credential state, runtime children, conversation mapping, health
state, or auxiliary sessions.

## Module Structure

```
src/
├── v2.ts                    # OpenCode V2 plugin registration & lifecycle (ACP only)
├── index.ts                 # Package entrypoint, exports AntigravityV2Plugin
├── tui.ts                   # /antigravity and /ag dashboard plugin
├── tui/panels.ts            # Dashboard areas and formatting helpers
├── tui/view.tsx             # OpenTUI JSX dialog render adapter (box/text element)
├── release-invariants.test.ts
├── shims.d.ts
└── plugin/
    ├── acp/
    │   ├── agent-presence.ts        # agy CLI presence/version probe
    │   ├── agy-overlay.ts           # system prompt overlay text
    │   ├── aux-guard.ts             # S7 auxiliary tool execution guard
    │   ├── catalog.ts               # static ACP model catalog (agy 1.6.0 verified)
    │   ├── child-registry.ts        # process-global cap on agy acp children
    │   ├── child-monitor.ts         # child lifecycle monitoring
    │   ├── connection.ts            # AcpConnection: spawn, ndjson, 60s cap, 16MB frame
    │   ├── dialect.ts               # AcpNotice classification (tos/verification/license)
    │   ├── elicitation.ts           # agy elicitation to OpenCode form mapping
    │   ├── host/
    │   │   ├── opencode-form-gateway.ts
    │   │   ├── opencode-mcp-catalog.ts
    │   │   ├── opencode-permission-gateway.ts
    │   │   ├── opencode-prompt-policy.ts
    │   │   ├── opencode-session-identity.ts
    │   │   ├── opencode-session-store.ts
    │   │   └── opencode-tool-part-gateway.ts
    │   ├── mcp-mirror.ts            # mirror OpenCode MCP servers into agy sessions
    │   ├── model-families.ts        # model family grouping and tier resolution
    │   ├── model-limits.ts          # ACP-owned model context limits
    │   ├── model-windows.ts         # ACP base context windows
    │   ├── permission-map.ts        # permission option selection (single-use only)
    │   ├── ports.ts                 # shared ACP types
    │   ├── prompt-policy.ts         # trims OpenCode-only guidance, appends agy overlay
    │   ├── runtime.ts               # AcpRuntime: turn loop, session map, serialization queue
    │   ├── session-map.ts           # AcpSessionMap: prefix-aware commit on success
    │   ├── synthesizer.ts           # AcpSynthesizer: SSE frame delivery, tool observations
    │   ├── tool-display.ts          # native tool parts vs text narration mapping
    │   ├── transport.ts             # AcpTransport: SSE fetch to agy acp
    │   ├── testing/fake-agy.ts      # fake agy for integration tests
    │   │                             # test doubles are typed without loophole casts (no `| any` unions)
    │   ├── types.ts
    │   └── verified-window.ts
    ├── compaction/
    │   ├── alignment.ts             # AGY_DEFAULT_COMPACTION_TOKENS etc., deriveCompactionPlan
    │   ├── override.ts              # parseCompactionOverride, validateCompactionOverride
    │   └── soft-errors.ts           # detectSoftFailure, versioned pattern registry
    ├── config/
    │   ├── index.ts                 # config module surface
    │   ├── loader.ts                # loadConfigState, loadConfig, getUserConfigPath
    │   ├── registry.ts              # SETTINGS registry, SettingDefinition, settingDefinition
    │   ├── schema.ts                # AntigravityConfigSchema, DEFAULT_CONFIG
    │   ├── models.ts / models-v2.ts # model config helpers
    │   ├── updater.ts / updater-v2.ts
    │   └── writer.ts                # writeUserConfig, withPluginLock, backupPrivateFile
    ├── dashboard-rpc.ts             # AntigravityDashboardRpc methods
    ├── doctor.ts                    # collectDoctorReport
    ├── logger.ts                    # createLogger
    ├── migration/legacy-accounts.ts # legacy account backup and purge
    ├── paths.ts                     # resolvePluginPaths
    ├── profiles/
    │   ├── auth.ts                  # createAgyAuthService (status/login)
    │   ├── command-runner.ts        # runCommand
    │   ├── dotfiles.ts              # dotfile allowlist, buildProfileEnvironment
    │   ├── health.ts                # ProfileHealthService, notice benching
    │   ├── home.ts                  # ensureAuxHome, prepareNamedProfileHome, inspectProfileOwnership
    │   ├── quota.ts                 # QuotaService, parseAgyUsageJson
    │   ├── router.ts                # ProfileRequestRouter
    │   ├── runtime-manager.ts       # ProfileRuntimeManager, per-profile stacks
    │   ├── service.ts               # ProfileService (CRUD, bindings)
    │   └── store.ts                 # SessionProfileStore
    ├── deid/
    │   ├── contract.ts        # Neutral capability and decision types (host-free)
    │   ├── vault.ts           # Vendored read-only vault core: loadVaultFrom is the single vault reader; loadVault delegates to it
    │   ├── transform.ts       # Vendored DeidEngine (buildEngine, pseudonymize/restore)
    │   ├── secrets.ts         # Vendored secret span detection and prefix compilation
    │   ├── secret-state.ts    # Vendored append-only secret shape store
    │   ├── engine-host.ts     # Host engine lifecycle: vault detection, shim state merge, fail-closed errors
    │   ├── outbound.ts        # Outbound transform: system prompt and contents masking for ACP turns
    │   ├── inbound.ts         # Inbound transform: display-side restore of masked session updates plus the cross-chunk placeholder restorer
    │   ├── shim-core.ts       # Pure PreToolUse/PostToolUse decisions plus heartbeat records
    │   └── shim.ts            # Executable shim entry: stdin JSON in, decision JSON out
    ├── settings-service.ts          # SettingsService (list/save/migrate)
    └── startup.ts                   # runStartup
```

## Key Design Patterns

### 1. Single ACP inference path

All model requests go through `agy acp`. The plugin performs zero direct requests
to Google endpoints. The only client Google observes is `agy` with its own OAuth
login (`agy login`). Model availability depends on the agy presence probe only;
per-profile benches are enforced at request time.

### 2. Profile-isolated runtimes

`ProfileRuntimeManager` creates one lazy `ProfileStack` (transport + runtime)
per profile. Each stack is constructed with a profile-specific `spawnEnv`
(`HOME=<profile home>`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, blocked variables
removed) and a namespaced `createOpencodeSessionStore(ctx.storage, profile.id)`.
The global child registry caps concurrent `agy acp` children at
`acp_max_concurrent_children` (default 4).

### 3. Session binding and profile resolution

`ProfileRequestRouter.fetch` reads `x-opencode-session-id`, binds an unmapped
session to the current default profile, dispatches to that profile's stack only,
and leaves requests without a session header on the builtin default without
persisting. Session bindings persist in `ctx.storage` under
`acp/session/<namespace>/<keyID>` via `SessionProfileStore`. `resolveForSession`
keeps an existing binding after the default changes; on a missing or stale
binding it removes the stale binding, binds the current default, and calls
`onDiagnostic`.

### 4. Persistent notice benching

TOS, verification, and license notices bench the profile immediately. The bench
is persisted in `ctx.storage` under `profile/health`, checked before spawning or
dispatching to a profile, and clears only through explicit `retry after review`
(`ProfileHealthService.retryAfterReview`), which disposes that profile stack and
clears its stale session records. Auth, quota, and security notices do not bench.

### 5. Compaction override validation and alignment

`acp_auto_compact_override` (default `85%`) is parsed as an integer `50%`-`95%`
or absolute tokens (optional `K`/`M` suffix, floor 128K). `validateCompactionOverride`
rejects out-of-window values with an `above-window` reason; ineffective overrides
send no `AGY_CLI_AUTO_COMPACT_OVERRIDE` env. `deriveCompactionPlan` guarantees
`triggerTokens <= advertisedWindow <= modelWindow`. S3-derived constants
(`AGY_DEFAULT_COMPACTION_TOKENS`, `AGY_DEFAULT_COMPACTION_MARGIN_TOKENS`,
`OPENCODE_COMPACTION_RATIO`) pin the measured agy threshold minus margin.

### 6. Session-map commit on success

`AcpSessionMap` commits only the delivered prefix on establishment (fork, replay,
respawned load). The current user message is committed only in post-prompt
bookkeeping on success; any prompt failure leaves the mapping unchanged or
invalidated, never advanced.

### 7. Single-use permission replies

`selectPermissionOption` returns only `allow_once`/`reject_once` matches;
`allow_always`/`reject_always` are never selected. A decision with no single-use
option resolves to cancellation. Concurrent permission requests from parallel
tool calls are tracked independently by request id and bound to updates by
`toolCallId`. A target change on a pending permission's own tool call fails
closed: that permission is answered `cancelled` and its tool part fails, while
sibling tool calls stay unaffected.

### 8. Tool display: native or narration

`selectToolDisplay` returns native mode (narration forced off) when the host
exposes the tool-part capability; otherwise narration mode
(`summary`/`full`/`off`) per `acp_tool_narration`. The mapping table affects
display only and never forwards OpenCode tool definitions into agy.

### 9. Auxiliary session isolation

`title`, `compaction`, and `generate` requests run in isolated agy ACP sessions
per function, persist separate ACP sessions, execute no tools, and fail locally
without provider or profile fallback when `acp_aux_requests` is `skip`. The
`AuxiliaryToolGuard` enforces tool-free auxiliary turns (S7 mechanism).

### 10. Config v2 provenance

`loadConfigState` parses each present key against its registry schema, merges
defaults then user then project, skips user-only keys from project config, and
reports diagnostics (`invalid-json`, `invalid-value`, `legacy-key`,
`unknown-key`, `user-only-ignored`, `invalid-profile-reference`,
`profile-limit-exceeded`) without auto-rewriting. Explicit writes go through
`writeUserConfig` (atomic rename, mode `0600`, `0700` backup dir).

### 11. Connection setup cap

`AcpConnection.spawn` bounds the initialize handshake with an abortable
`SETUP_TIMEOUT_MS` (60 seconds). The same cap covers session establishment:
`session/new`, `session/load`, and `session/fork` are sent through
`requestCapped`, which applies the 60-second timeout and kills the agy child on
timeout so a stalled setup cannot leave an orphaned process.

### 12. Headless question delivery

agy 1.6.0 emits `ask_question` as a tool call plus an `elicitation/create`. In
headless turns the plugin rejects the elicitation (no client to answer it), and
agy 1.6.0 can then leave the tool call pending instead of falling back on its
own. A turn is pre-classified as headless when the `x-opencode-client` header
is absent or the host exposes no form bridge (`ctx.session.form`). `opencode
run` is not identified by the request header and the server's form bridge
always exists, so the gateway tags forms with `metadata.kind = "question"`; the
non-interactive run client auto-cancels the form with its fixed cancellation
message, and the gateway maps that cancellation to an elicitation error so agy
falls back to its numbered text question. The runtime detects the pending
headless `ask_question` tool call and completes it through a client-to-server
`session/update` (`AcpConnection.notifyToolCallUpdate`), so agy proceeds,
delivers the question text to the user, and ends the turn cleanly. Interactive
elicitation shares the same termination guarantee: the form wait is bounded
(`FORM_WAIT_TIMEOUT_MS`, five minutes, injectable as `formWaitTimeoutMs` in
tests), and when the bound fires the form is cancelled and the elicitation is
answered with an error, so agy falls back to its numbered text question instead
of hanging on an unanswered elicitation (live incident 2026-12-25, agy 1.6.3: a
client that never rendered the created form previously hung the whole turn). An
ordinary user cancellation still answers `cancel` so agy skips the question
tool.

### 13. Deid outbound masking and inbound restore

When `acp_deid_integration` is enabled and `detectVault` finds a deid vault,
`ProfileRuntimeManager.createStack` runs `createDeidActivation` before
constructing the transport/runtime (fail-closed: a `DeidActivationError` on
strict mode or a provisioning failure prevents stack creation). The activation
provisions the agy hooks-adapter bundle into the persistent gemini root and
builds the host engine whose shim-state file lives next to the heartbeat under
`<geminiRoot>/antigravity-cli/plugin_data/deid-adapter/`.

On every turn, `AcpRuntime.establishAndDispatch` applies the activation's
outbound transform immediately after `filterReasoningParts` and before session
planning: the system prompt and message contents are pseudonymized, and every
later use (fresh-session establishment, prefix replay, commit contents) switches
to the masked values. An engine() throw fails the turn before `conn.prompt` is
dispatched. Auxiliary turns flow through the same path and are masked by
construction.

Every emitted session update passes through the activation's inbound transform
inside `AcpConnection.emitUpdate` (a single choke point covering SSE-sourced and
connection-synthetic updates). The transform restores only display fields and
degrades to the original masked update with a diagnostic on failure; permission
server requests never pass through it. The live E2E check `deid` in `script/test-acp-engine.ts` drives a real `agy acp` turn against a disposable vault and gemini root and verifies the four spec section 10 observables: the masked prompt reaches agy, the restored tool call executes on real values, the tool result is masked before the model sees it, and the display is restored while the canonical stays masked.

Deid bookkeeping: `buildMaps` entries carry `value.token` (restored upstream semantics), and Doctor's deid `integration` flag on an empty report is read from effective configuration where reachable (`acp_deid_integration`) rather than inferred from vault presence.

Plugin observability: `configureFileSink` wires an always-on JSONL diagnostics
file at `<stateDir>/logs/diagnostics.log` (directory 0700, file 0600). Every
`warn` and `error` entry is appended there even when console and TUI logging
are both disabled, so production incidents stay diagnosable; the sink never
throws, and a failed append or an unusable directory is dropped silently.

## Request Flow

### 1. Interception and registration

`AntigravityV2Plugin.setup` runs at OpenCode startup: it loads config state,
registers the `antigravity-acp` provider, probes agy presence, creates the
profile runtime manager, router, health store, quota service, auth service,
settings service, and dashboard RPC, and runs `runStartup` (config load, legacy
account cleanup once when usable, non-blocking capability probe).

### 2. Model request dispatch

A model request carries `x-opencode-session-id`. The router binds the session to
a profile, resolves that profile's stack, and calls `AcpTransport.fetch` which
POSTs to `agy acp` over SSE. `SseSynthesizer` delivers frames incrementally. The
model is applied via `session/set_model` after every establishment: a base
family id composes with the selected variant tier into agy's tiered wire id
(`gemini-4-neon` + `high` becomes `gemini-4-neon-high`), falling back to the
base id when agy rejects the tiered one; `x-opencode-model-variant` carries the
selected variant (authoritative) with the request body thinking config as
fallback. The final SSE usage frame mirrors agy's `cachedReadTokens` as Gemini
`cachedContentTokenCount`, so `@ai-sdk/google` reports cache reads and the
OpenCode sidebar shows the prompt-cache hit rate. When a turn carrying both
`systemPrompt.append` and mirrored MCP servers fails with
`RESOURCE_EXHAUSTED`/429 before any update reaches the sink, the runtime degrades
once to an append-free session for that key and retries the turn transparently.

### 3. Tool execution

Tool calls are answered through OpenCode's `ctx.permission.assert`. An allow
grants execution in agy; deny or cancel blocks it. With native tool parts present,
narration is suppressed. Without the capability, `acp_tool_narration` controls
transcript narration.

### 4. Auxiliary requests

`title`, `compaction`, and `generate` are classified as auxiliary and routed
through the profile's stack under separate agy session keys. They execute no
tools and fail locally when `acp_aux_requests` is `skip`.

## Profiles: Isolated Homes and Routing

### HOME validation and ownership

`prepareNamedProfileHome` rejects `/`, the real HOME, ancestors of real HOME,
system directories, symlinked final paths, duplicate paths, and nested profile
paths. Managed directories are created under `profilesDir/<id>/home` with mode
`0700` and an `.opencode-antigravity-acp-owner.json` marker (`{ version: 1,
profileId }`). A pre-existing custom absolute directory is accepted as
`ownership: "user"` without writing a marker. `removeProfileHome` removes only a
non-symlink plugin-marked directory with a matching id and never deletes symlink
targets outside the directory.

### Dotfile linking

`linkProfileDotfiles` links only exact regular files from the S1-approved
allowlist (empty when S1 approved none), skips missing sources, rejects excluded
credential paths and symlink-escaping paths, and creates real intermediate
directories. Writes through a link reach the real user file.

### Environment construction

`buildProfileEnvironment` sets `HOME` to the profile, removes every variable in
`S1_BLOCKED_ENV_VARIABLES` (always including `HOME` redirects and the credential
state variables), retains unrelated host variables, and never falls back to real
HOME. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` is pinned in non-default-HOME
profile environments only (S8 result). `ProfileRuntimeManager.createStack`
passes `isDefaultHome: profile.builtin`, so the builtin `default` profile keeps
its OS keyring login under the real HOME, including under the `managed` scope
where `--gemini-dir` points at the plugin-managed Gemini root; named profiles
stay pinned to file-based token storage under the profile HOME.

## Settings Service and Dashboard RPC

`SettingsService.list` exposes all keys with effective value, default,
provenance (`default`/`user`/`project`), channel, applies, editable, risk, and
validation state. `save` validates against the registry and compaction parser,
rejects unknown/non-editable keys, requires `confirmRisky: true` for
`acp_auto_approve: true` or `acp_permission_fallback: "allow"`, writes user
config only through `writeUserConfig` at the resolved user config directory
(never the project directory), preserves unknown keys, drops obsolete keys,
and calls `markRestartPending` for changed spawn-time keys. `migrate`
rewrites with `reason: "explicit-migration"`, refuses invalid JSON, and never
writes the project file.

`AntigravityDashboardRpc` exposes `status`, `profiles`, `profileCreate`,
`profileSelect`, `profileSetDefault`, `profileDelete`, `profileRetryAfterReview`,
`profileLoginPrimaryStart`, `profileLoginPrimaryComplete`,
`profileLoginAuxiliaryStart`, `profileLoginAuxiliaryComplete`,
`profileLoginStatus`, `quotaGet`, `settingsList`, `settingsSave`,
`migrate`, and `doctor`. Outputs never include tokens, raw login identity, or
backup contents. Missing or unreadable profile homes fail explicitly without
creating directories, login completion failures return fixed stage-specific
messages rather than raw stderr, and auxiliary login failures in the TUI offer
the status recheck follow-up consistently. A start RPC keeps its spawned
`agy login --no-browser` child alive (one per `<stage>:<profileID>`) and the
matching complete pastes the authorization code into that same child; a
complete with no live pending child fails with an explicit "login session
expired; start again" message instead of spawning a new process. Pending-entry
cleanup checks entry identity so a superseded complete cannot kill a newer
start's replacement child. The start timeout is armed immediately after
spawning, and URL capture settles immediately on child `error`, `exit`, or
timeout (stopping extraction once settled), so a child that hangs or fails to
spawn returns a login failure rather than stalling the start RPC.

The `/antigravity` TUI command resolves the active session id from the host
router when it runs: on a session route the panels act on that session's
profile, elsewhere on the default profile. The `status` and `profileSelect`
inputs reject an empty session id, and the profiles panel refuses session
selection when no session is bound. Login RPC rejections surface
operation-named alerts with an optional status recheck instead of escaping
to the host.

The dashboard menu loops: before each render it refetches `rpc.status` inside a
per-action boundary, renders the six areas in contracted order plus a trailing
`Close` exit item, and returns to the menu after the chosen area completes or is
cancelled. Esc at the main menu exits the dashboard; `Close` exits. A failed
status fetch alerts `Fetch dashboard state failed` with the error text, keeps the
menu open, and renders an explicit `state unavailable` marker in the `Status`
option description via the `DashboardStatus` discriminated union (`{ available:
false }`, carrying no fabricated profile or login defaults). The `Status` option
description is live, reporting the
session profile (or the default profile when no session profile is bound), the
global default, the sign-in state, and the bench when present; the other area
descriptions stay stable.

No dashboard dialog ends in a dead end. A quota failure offers a direct
"Switch profile" select of the other profiles; choosing one re-runs `quotaGet`
for that profile, and cancelling returns to the dashboard menu without the
refresh confirm, with no automatic profile selection and no `profileSelect`
call from that path. A spawn-time settings save
reports the pending condition factually (the saved key stays pending until the
profile runtime is recreated) instead of instructing a restart. The doctor report
is rendered through a custom `dialog.show` surface backed by a repository-local
`showWideContent` helper (matching the shared helper semantics in
`~/.config/opencode/plugins/lib/tui-dashboard.ts`, which lives outside this
package and cannot be imported portably). The dialog content is a real OpenTUI
JSX element (`<box><text>…</text></box>`) from `src/tui/view.tsx`, never a bare
string, because OpenTUI rejects bare text at the dialog root; the package
declares `@opentui/solid` as an optional peer dependency supplied by the
OpenCode host, keeps `solid-js` as a runtime dependency, and compiles the view
through the `@opentui/solid` JSX import source. The view module loads lazily
when the dialog opens. Doctor states its snapshot timestamp and
staleness, and follows it with a direct follow-up select offering
"Open Settings", "Open Migrate", and "Close", plus a footer "Refresh" action
bound to `ctrl+r` that re-collects diagnostics while letter keys stay available
for select search. Dashboard toasts use explicit variants (`success` for
verified RPC outcomes and `info` for progress and cancel notices), with progress
toasts emitted before primary and auxiliary login starts, quota reads, and
doctor collection.

End-to-end coverage note: the packaged OpenCode harness
(`script/test-opencode-package.mjs`) drives the real plugin entrypoint through
concurrent permission requests and the 429 degrade-retry with the synthetic
agent. The dashboard settings-save path itself is not drivable headlessly in
that harness (`NOT PERFORMED`: TUI/dashboard RPC interaction); its write-target
contract is covered by the SettingsService regression tests that use distinct
config and project directories.

## Hooks Adapter Shim (`src/plugin/deid/shim-core.ts`, `src/plugin/deid/shim.ts`)

The hooks-adapter shim runs as a spawned executable: argv `pre`/`post`, one
stdin JSON payload, decision JSON on stdout, always exit 0.

`buildShimEngine` builds a `DeidEngine` per invocation from `DEID_VAULT_PATH`
(read-only) plus `DEID_SHIM_STATE`. Before building, the vault JSON is
structurally validated against the real `Vault` shape (`isVault` from
`vault.ts`); an unreadable or malformed vault throws `DeidVaultError`, which
`shim.ts` wraps as the documented fail-open residual: an empty-object decision
`{}` on stdout, exit code 0, and an incremented `error` heartbeat counter.
Payload content is never written to disk.

`isPlainObject` is defined once in `shim-core.ts` and imported by `shim.ts`.
Bad argv and bad-JSON stdin both take the same fail-open path. Successful
PreToolUse handling records a `pre` heartbeat and successful PostToolUse
handling records a `post` heartbeat (in addition to the `error` heartbeat on
the fail-open residual). Heartbeat records are counter-only (`version: 1`,
ISO `lastEventAt`, `pre`/`post`/`deny`/`error` counts) and never contain
payloads.

`provisionHooksBundle` (`src/plugin/deid/provision.ts`) creates `<geminiRoot>/config/plugins/deid-adapter/`
and the shim data dir (`DEID_SHIM_STATE`/`DEID_SHIM_HEARTBEAT` home) at mode 0700, writes
`plugin.json` (`{ "name": "deid-adapter" }`) and `hooks.json` (PreToolUse/PostToolUse, matcher `*`,
single-quoted `DEID_VAULT_PATH`/`DEID_SHIM_STATE`/`DEID_SHIM_HEARTBEAT`/`node` baked values, timeout 25)
for the `sh -c` inline-env form, and resolves the shim via `resolveShimJsPath` (`dist/src/plugin/deid/shim.js`
nearest the package.json ancestor of `import.meta.url`) and the root via `resolveGeminiRoot`
(`acp_gemini_dir` for the custom scope; `managedGeminiDir()` —
$XDG_DATA_HOME/opencode/antigravity-acp/gemini, fallback
~/.local/share/opencode/antigravity-acp/gemini, one persistent root shared
across profiles — for the managed scope; `isolated`/`inherit` are rejected).
createDeidActivation accepts an optional shimJsPath; when provided it is used
verbatim (activation tests inject a stub so they never depend on the dist build
artifact), otherwise resolveShimJsPath resolves dist/src/plugin/deid/shim.js.
Rewrite is idempotent and byte-identical. Activation tests are hermetic twice
over: the capability test pins a fixture vault via DEID_VAULT_PATH (a clean
runner has no ambient vault) on top of the stub shim.

## V2 Provider Registration (`src/v2.ts`)

`AntigravityV2Plugin` (id `opencode-antigravity-acp`) registers only provider
`antigravity-acp`. Setup loads config, sets the child registry limit, probes agy
presence, wires `runStartup`, builds the profile runtime manager, router, health
service, quota/auth/settings services, and registers the dashboard RPC. Model
catalog loading stays lazy. No native provider, OAuth method, native model
transform, `google_search`, or `ctx.aisdk.hook("google")` is registered.

## Config Schema v2

Keys: `config_version`, `profiles`, `default_profile`, `max_profiles`,
`acp_aux_requests`, `acp_auto_compact_override`, `agy_path`, `acp_min_version`,
`acp_sandbox`, `acp_idle_ms`, `acp_permission_fallback`, `acp_auto_approve`,
`acp_mcp_scope`, `acp_gemini_dir`, `acp_mcp_include`, `acp_mcp_exclude`,
`acp_max_concurrent_children`, `acp_thought_level`, `acp_tool_narration`, `acp_deid_integration`, `acp_deid_mode`, `debug`.

`profiles`, `default_profile`, and `max_profiles` are user-config only.
`max_profiles` defaults to 5 (range 1-10) and counts named profiles only;
`default` is always present, uses real `$HOME`, cannot be deleted, and is not
counted. `acp_aux_requests` is `agy` or `skip` (default `agy`).
`acp_auto_compact_override` defaults to `85%`. `acp_tool_narration` is
`summary`/`full`/`off` (default `summary`). `debug` defaults false.

The generated schema (`assets/antigravity.schema.json`) and settings table
(`docs/SETTINGS.md`) are produced from `SETTINGS` in `src/plugin/config/schema.ts`
by `npm run build:schema` and `npx tsx script/build-settings-docs.ts`.

## Migration, Doctor, and Startup

Legacy `antigravity-accounts.json` is deleted only after a verified `0600` backup
and valid effective config; failures preserve the original and backups are never
deleted automatically. `collectDoctorReport` reports config diagnostics,
ignored keys, provenance, stale session mappings, benched profiles, legacy
backups and artifacts, tool-part mode, rename warnings, and deid activation/vault/hook state, with no secrets. Deid hook entries carry an optional `geminiRoot` — omitted when no persistent root resolves (isolated/inherit scope, with the diagnostic reason retained) — plus `provisioned` and `heartbeat`; collection is read-only and never provisions or writes.
`runStartup` loads config, runs legacy cleanup once when usable, and starts the
agy capability probe without awaiting it so startup never blocks on agy.
Doctor builds a fresh report on demand through collectDoctorReport (spec 5.3:
reads current config, calls the agy presence probe once, and reports current
agy reachability, ACP availability, and tool-part mode rather than a startup
snapshot). runStartup reports a successful probe through the same onDiagnostic
channel, so the startup snapshot is populated on success as well as on failure;
the probe remains fire-and-forget and never blocks or fails startup.

## Model Catalog

`ACP_STATIC_CATALOG` keeps only agy 1.6.0-verified ids (the `gemini-helium-*`
family) and retains the orchestrator models (`gemini-pro-orchestrator-neon`,
`gemini-pro-orchestrator`) visible by default; `gemini-pro-orchestrator-argon`
is dropped. `acpModelLimits(modelId, compactionPlan)` advertises the plan's
`advertisedWindow` from ACP-owned base context windows, without native account
definitions.

`ACP_BASE_WINDOWS` carries the base context window and output cap per tierless
model id: hydrogen and neon at 1M/262,144, helium at 1M/65,536 (per Google's
Helium announcement and models.dev's google entry), and the Claude 5.5 pair at
200K/64,000. Ids without an entry fall to the 200K/64,000 fallback window, so
every family meant for real traffic needs a row here.

## Key Functions Reference

- `AntigravityV2Plugin.setup(ctx)` — provider registration and lifecycle.
- `loadConfigState(directory, env?)` — provenance-aware v2 config load.
- `loadConfig(directory, env?)` — convenience wrapper returning `loadConfigState(directory, env).config`.
- `writeUserConfig(input)` — atomic user-config write with backup.
- `ProfileRequestRouter.fetch(input, init?)` — per-profile request dispatch.
- `ProfileRuntimeManager.getStack(profile)` — lazy per-profile ACP stack.
- `ProfileHealthService.retryAfterReview(profileID)` — clears a bench.
- `QuotaService.get(profileID, { force? })` — on-demand cached quota.
- `SettingsService.save(input)` — validated settings write.
- `collectDoctorReport(input)` — aggregated diagnostics report.
- `selectToolDisplay(input)` — native vs narration mode selection.
- `deriveCompactionPlan(input)` — compaction env and window derivation.

Dead native-era exports and constants (OAuth client identity, `initLogger`,
`DEFAULT_COMPACTION_OVERRIDE`, and unused config, compaction, model, quota,
doctor, and logger exports) were pruned from the source surface; no documented
behavior or public API changed.

Code style across the whole source tree follows the ACP core convention:
2-space indentation, double quotes, no trailing semicolons, extensionless
relative imports, and `import type` for type-only imports.

## Debugging

- `createLogger("module-name")` for structured logging; `console.log` only for
  CLI/user-facing output.
- Doctor report (`/antigravity` -> Doctor) surfaces config diagnostics, stale
  mappings, benches, legacy artifacts, and tool-part mode without secrets
  through `formatDoctorReport` and a custom `dialog.show` surface with a
  snapshot/staleness line. It is followed by a direct follow-up select offering
  "Open Settings", "Open Migrate", and "Close", plus a footer "Refresh" action
  bound to `ctrl+r` that loops to re-collect diagnostics. The on-demand
  collection
  omits optional fields whose value is undefined, since the RPC JSON encoder
  rejects explicitly-undefined keys. Every dashboard RPC handler output passes
  through the same JSON round-trip at registration, so no handler can emit an
  explicitly-undefined key.
- `settings doctor` and `settings migrate` are available through the dashboard.
