# Architecture Guide

**Last Updated:** April 2026

This document explains how the Antigravity plugin works: request/response flow, Claude-specific handling, and session recovery.

---

## Overview

```
┌─────────────────────────────────────────────────────────────────┐
│  OpenCode ──▶ Plugin ──▶ Antigravity API ──▶ Claude/Gemini      │
│     │           │              │                   │            │
│     │           │              │                   └─ Model     │
│     │           │              └─ Google's gateway (Gemini fmt) │
│     │           └─ THIS PLUGIN (auth, transform, recovery)      │
│     └─ AI coding assistant                                      │
└─────────────────────────────────────────────────────────────────┘
```

The plugin intercepts requests to `generativelanguage.googleapis.com`, transforms them for the Antigravity API, and handles authentication, rate limits, and error recovery.

---

## Module Structure

```
src/
├── index.ts                 # Plugin exports
├── plugin.ts                # Main entry, fetch interceptor
├── constants.ts             # Endpoints, headers, config
├── antigravity/
│   └── oauth.ts             # OAuth token exchange
└── plugin/
    ├── auth.ts              # Token validation & refresh
    ├── request.ts           # Request transformation (main logic)
    ├── request-helpers.ts   # Schema cleaning, thinking filters
    ├── thinking-recovery.ts # Turn boundary detection, crash recovery
    ├── recovery.ts          # Session recovery (tool_result_missing)
    ├── quota.ts             # Quota checking (API usage stats)
    ├── cache.ts             # Auth & signature caching
    ├── cache/
    │   └── signature-cache.ts # Disk-based signature persistence
    ├── config/
    │   ├── schema.ts        # Zod config schema
    │   ├── loader.ts        # Provenance-aware config loading with fail-soft validation
    │   └── writer.ts        # Atomic v2 config writes, verified private backups, and the OBSOLETE_CONFIG_KEYS set
    ├── migration/
    │   └── legacy-accounts.ts   # Verified legacy antigravity-accounts.json cleanup
    ├── paths.ts             # Plugin state/config path resolution ($XDG_STATE_HOME/opencode-antigravity-acp)
    ├── accounts.ts          # Multi-account management
    ├── reset-time.ts        # Local-timezone reset stamps for user-facing output
    ├── server.ts            # OAuth callback server
    └── debug.ts             # Debug logging
```

### Configuration writes, backups, and legacy account cleanup

`src/plugin/paths.ts` resolves plugin state at `$XDG_STATE_HOME/opencode-antigravity-acp`
(`~/.local/state/opencode-antigravity-acp` fallback) with `legacy-backups/`
(mode `0700`) and `profiles/` subdirectories, plus the OpenCode user config dir
and `antigravity.json` path. `env` and `home` are injected and never mutated.

`src/plugin/config/writer.ts` holds the single authoritative
`OBSOLETE_CONFIG_KEYS` set (imported by `loader.ts` instead of being
duplicated), `withPluginLock` (proper-lockfile on a state-adjacent lock target,
so concurrent plugin instances serialize), `backupPrivateFile` (mode `0600`
copy into `legacy-backups/` with size and SHA-256 verification before it is
returned; an unverified backup that fails the size/SHA-256 check is removed,
while a verified backup is never deleted), and `writeUserConfig` (atomic `0600` temp-file-plus-rename write
with fsync, preserves unknown keys, drops obsolete keys, forces
`config_version: 2`, validates before writing, creates exactly one backup
before the first rewrite of v1/legacy-key/unknown-key content and none on a
normal v2 save, and leaves the original untouched on invalid JSON or failed
validation).

`src/plugin/migration/legacy-accounts.ts` provides `cleanupLegacyAccounts`:
absent is a no-op; present files are copied to `legacy-backups/`, verified by
size and SHA-256, and only then unlinked. The account file is never parsed or
logged, backups are never deleted, and any failure preserves the original with
a reason.

`src/plugin/startup.ts` provides `runStartup`: it loads the effective config
through `loadConfigState`, runs `cleanupLegacyAccounts` once when the config is
usable (skipping it and returning `usable: false` on invalid JSON), reports
cleanup failures without throwing, and starts the agy capability probe
fire-and-forget so startup never blocks or fails on agy; probe errors are
caught and reported through `onDiagnostic`. `src/v2.ts` wires `runStartup` into
plugin setup with the resolved `PluginPaths` and exposes the last doctor report
through `getDoctorReport` for the dashboard service.

`src/plugin/doctor.ts` provides `collectDoctorReport` (read-only collection of
the agy path, version, reachability and error, ACP capabilities, the active
profile with its ownership class, benches, config diagnostics, ignored keys and
provenance, migration backups, legacy artifacts, compaction configured value,
effective override and bounds plus diagnostic, tool-part mode and narration,
stale session mappings, and incidents) and `listLegacyArtifacts`. Doctor never
writes, repairs, or deletes during collection, never reads backup contents, and
never emits secrets, tokens, emails, or raw identity in
`JSON.stringify(report)`.

### Profiles: HOME validation, ownership, and safe dotfiles

`src/plugin/profiles/home.ts` validates named profile HOME paths: `/`, the real
HOME and its ancestors, system directories (`/usr`, `/etc`, `/var`, `/bin`,
`/boot`, `/proc`, `/sys`, `/dev`), symlinked final paths, paths duplicate of or
nested inside another profile home, and relative paths are rejected with codes
`reserved-path`, `system-path`, `symlink-path`, `duplicate-path`, `nested-path`,
or `invalid-path`. Managed homes are created under
`paths.profilesDir/<id>/home` with mode `0700` and a
`.opencode-antigravity-acp-owner.json` marker containing
`{ version: 1, profileId }`; pre-existing custom directories are accepted as
user-owned and never marked. `inspectProfileOwnership` and `removeProfileHome`
enforce the marker contract and never follow symlinks while removing.

`src/plugin/profiles/dotfiles.ts` keeps `SAFE_DOTFILE_ALLOWLIST` empty (S1
approved no dotfiles), defines `S1_BLOCKED_ENV_VARIABLES` with `HOME` and the
credential/state redirect variables, and provides `linkProfileDotfiles` (link
only exact allowlisted regular files and directories; skip missing, excluded
credential, and symlinked sources; create real intermediate directories; never
copy file contents) and `buildProfileEnvironment` (set `HOME` to the profile
home, remove every blocked variable, retain unrelated host variables, never fall
back to the real HOME).

`src/plugin/profiles/store.ts` provides `createSessionProfileStore`, which
persists one versioned map (`profile/session-bindings`) in the OpenCode session
store: `get`/`set`/`remove` for a single session, `bindings` for the whole map,
and `removeProfileBindings` to clear every session bound to a deleted profile
and return their session ids. Writes are serialized per store instance, and a
malformed stored value falls back to an empty map.

`src/plugin/profiles/service.ts` provides `ProfileService`, built on
`PluginPaths`, `loadState`, `writeUserConfig`, `SessionProfileStore`, and an
activity probe (`hasLiveRuntime`/`hasLiveTurn`):

- `list()` returns the built-in `default` profile (real HOME, ownership
  `builtin`, never counted against `max_profiles`, never deletable) plus named
  profiles with ownership from `inspectProfileOwnership` and the current default
  flag.
- `create()` rejects reserved (`default`) and invalid ids, duplicate ids, and
  creation past `max_profiles` (named profiles only), prepares the home through
  `prepareNamedProfileHome`, and writes only `profiles.<id>.home` to the user
  config via `writeUserConfig`.
- `setDefault()` persists `default_profile` and rejects missing ids.
- `resolveForSession()` binds the current default to new sessions, keeps an
  existing binding after the default changes, and on a stale binding (bound
  profile deleted) removes the stale binding, binds the current default, and
  calls `onDiagnostic`.
- `bindSession()` binds a session to a profile and returns the previous binding.
- `deleteProfile()` rejects the built-in default, the current `default_profile`,
  and profiles with a live runtime or turn; it deletes the config entry,
  clears dormant bindings only after deletion, and removes or retains the home
  per Task 5 ownership and `deleteHome` (`removed`/`retained`/`not-owned`).
  `default_profile` changes only through an explicit prior `setDefault`.

All create/delete mutations are wrapped in `withPluginLock`, the config is
re-read on every call and never mutated in memory, and project config is never
written.

### Profiles: per-profile ACP runtime routing

`src/plugin/profiles/runtime-manager.ts` provides `ProfileRuntimeManager`, which
keeps one lazy `ProfileStack` (an `AcpTransport` plus its `AcpRuntime`) per
profile. Each stack is built with a profile-specific child environment from
`buildProfileEnvironment` (`HOME` set to the profile home, every variable in
`S1_BLOCKED_ENV_VARIABLES` removed, `AGY_CLI_DISABLE_AUTO_UPDATE` always added,
real HOME never merged back) and a namespaced ACP session store
`createOpencodeSessionStore(storage, profile.id)` prefixing keys with
`acp/session/<profile-id>/`. Host gateways (permission, MCP catalog, forms) and
the global `childRegistry` are shared across stacks, so
`acp_max_concurrent_children` remains a single process-wide concurrency boundary.
Stacks are created lazily on first use; the agy child is only spawned on a
profile's first turn. `getStack`, `hasLiveRuntime`, `hasLiveTurn`,
`hasStoredSession` (no child spawn), `clearSession`, `clearProfile`, and
`dispose` manage per-profile lifecycle, and `dispose` closes every stack and
releases its registry slots.

`src/plugin/profiles/router.ts` provides `ProfileRequestRouter`, which routes
ACP `fetch` calls to the selected profile's stack only. It reads the
`x-opencode-session-id` header: an unmapped session is bound to the current
`default_profile` via `ProfileService.resolveForSession`, headerless requests run
on the built-in `default` profile without persisting a binding, and every
request dispatches to its bound profile's stack -- there is never a silent
fallback to another profile. `ensureDefaultConnection()` primes the default
stack. `selectSessionProfile(sessionID, profileID)` gates switching: before any
stored history it succeeds and moves subsequent requests; after stored history it
succeeds only when context replay into a fresh agy session on the target profile
is supported (spike S6), clearing the old in-memory and persisted mappings for
the session so the next turn replays the full OpenCode transcript on the new
stack; when replay is unsupported it returns `replay-required`, keeps the
previous binding, and does not dispatch. An unknown profile returns
`profile-not-found`.

In `src/v2.ts`, the provider-scoped `ctx.aisdk.hook("sdk")` injects
`router.fetch` as the SDK fetch (replacing direct `acpTransport.fetch`), model
enabled/disabled is derived from the agy presence probe only, and disposal runs
through `router.dispose()`. The direct `acpTransport.getFlags()` model disabling
is removed.

### Profiles: persistent notice benches

`src/plugin/profiles/health.ts` provides `createProfileHealthStore`, a versioned
`profile/health` map in the OpenCode session store with serialized updates, and
`ProfileHealthService`. A TOS, verification, or license notice benches a profile
persistently: the bench record (`kind: "tos_disabled" | "verification_required"
| "license_required"`, `message`, optional `appealUrl`, `recordedAt`) survives
restarts and is cleared only by an explicit `retryAfterReview` -- never by a
plugin restart, a successful status probe, or clock passage. Only the bench
record is stored; no full user prompt and no raw identity is persisted.

`src/plugin/profiles/runtime-manager.ts` passes each profile's bench callback
into its `AcpRuntime` stack via `onNotice`, so when a runtime surfaces a
benching notice it is persisted through the health store. `AcpRuntime`
(`src/plugin/acp/runtime.ts`) sets a `licenseRequired` bench flag alongside the
existing `tosDisabled` and `verificationRequired` flags and calls `onNotice`
with every classified notice; auth, quota, and security notices are reported
but never bench a profile.

`src/plugin/profiles/router.ts` enforces the bench before dispatch: its
`throwIfBenched` reads the stored bench via `healthService.get(profile.id)`
before `getStack`, so a benched profile is never spawned or dispatched to and
every turn on it fails immediately with the stored message and appeal URL. A
notice on one profile leaves every other profile usable. `retryAfterReview`
clears only the named bench, disposes only that profile's stack, and clears its
stored session records so the next turn starts fresh; other profiles are
untouched.

### Profiles: on-demand quota and profile-scoped auth

`src/plugin/profiles/command-runner.ts` provides `runCommand`, which spawns an
agy admin subprocess with stdin ignored, a bounded timeout that kills the child,
and a nonzero exit returned as a result (code plus sanitized streams) instead of
throwing. Command output is captured but never logged, so no token or credential
material reaches plugin logs. Paths are passed as argv entries, so paths with
spaces are safe when the caller builds `args` as an array.

`src/plugin/profiles/quota.ts` provides `parseAgyUsageJson` and `QuotaService`.
Quota is fetched on demand via `agy usage --json` under the profile child
environment, cached for exactly `QUOTA_CACHE_TTL_MS` (60 seconds) using an
injected clock, and never polled in the background (no `setInterval`, no
background task). The structured `command.data.groups[].buckets[]` payload is
parsed first and always wins over a defensive text fallback from the top-level
`response` field; malformed or missing data returns an error shape, never a
throw. No raw login identity is returned or persisted -- only bucket summaries.

`src/plugin/profiles/auth.ts` provides `createAgyAuthService`, which exposes
`status` (`agy login --status`) and `login` (`agy login`) scoped to a profile's
child environment. Status returns only signed-in state plus a generic message --
never the raw identity stream. Login rechecks status after a successful login
and, on failure or timeout, returns the exact manual
`HOME="<quoted profile home>" agy login --no-browser` command as the degraded
fallback. For named profiles (non-default HOMEs) the child environment pins
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` so agy resolves tokens through file-based
storage under the profile HOME rather than an OS credential manager that ignores
HOME (spike S8 shipped). Default-HOME sessions are byte-identical to before.

---

## Request Flow

### 1. Interception (`plugin.ts`)

```typescript
fetch() intercepted → isGenerativeLanguageRequest() → prepareAntigravityRequest()
```

- Account selection (round-robin, rate-limit aware)
- Token refresh if expired
- Endpoint fallback (daily → autopush → prod)

### 2. Request Transformation (`request.ts`)

| Step | What Happens |
|------|--------------|
| Model detection | Detect Claude/Gemini from URL |
| Thinking config | Add `thinkingConfig` for thinking models |
| Thinking strip | Remove ALL thinking blocks (Claude) |
| Tool normalization | Convert to `functionDeclarations[]` |
| Schema cleaning | Remove unsupported JSON Schema fields |
| ID assignment | Assign IDs to tool calls (FIFO matching) |
| Wrap request | `{ project, model, request: {...} }` |

### 3. Response Transformation (`request.ts`)

| Step | What Happens |
|------|--------------|
| SSE streaming | Real-time line-by-line TransformStream |
| Signature caching | Cache `thoughtSignature` for display |
| Format transform | `thought: true` → `type: "reasoning"` |
| Envelope unwrap | Extract inner `response` object |

---

## Claude-Specific Handling

### Why Special Handling?

Claude through Antigravity requires:
1. **Gemini format** - `contents[].parts[]` not `messages[].content[]`
2. **Thinking signatures** - Multi-turn needs signed blocks or errors
3. **Schema restrictions** - Rejects `const`, `$ref`, `$defs`, etc.
4. **Tool validation** - `VALIDATED` mode requires proper schemas

### Thinking Block Strategy (v2.0)

**Problem:** OpenCode stores thinking blocks, but may corrupt signatures.

**Solution:** Strip ALL thinking blocks from outgoing requests.

```
Turn 1 Response: { thought: true, text: "...", thoughtSignature: "abc" }
                 ↓ (stored by OpenCode, possibly corrupted)
Turn 2 Request:  Plugin STRIPS all thinking blocks
                 ↓
Claude API:      Generates fresh thinking
```

**Why this works:**
- Zero signature errors (impossible to have invalid signatures)
- Same quality (Claude sees full conversation, re-thinks fresh)
- Simpler code (no complex validation/restoration)

### Thinking Injection for Tool Use

Claude API requires thinking before `tool_use` blocks. The plugin:

1. Caches signed thinking from responses (`lastSignedThinkingBySessionKey`)
2. On subsequent requests, injects cached thinking before tool_use
3. Only injects for the **first** assistant message of a turn (not every message)

**Turn boundary detection** (`thinking-recovery.ts`):
```typescript
// A "turn" starts after a real user message (not tool_result)
// Only inject thinking into first assistant message after that
```

---

## Session Recovery

### Tool Result Missing Error

When a tool execution is interrupted (ESC, timeout, crash):

```
Error: tool_use ids were found without tool_result blocks immediately after
```

**Recovery flow** (`recovery.ts`):

1. Detect error via `session.error` event
2. Fetch session messages via `client.session.messages()`
3. Extract `tool_use` IDs from failed message
4. Inject synthetic `tool_result` blocks:
   ```typescript
   { type: "tool_result", tool_use_id: id, content: "Operation cancelled" }
   ```
5. Send via `client.session.prompt()`
6. Optionally auto-resume with "continue"

### Thinking Block Order Error

```
Error: Expected thinking but found text
```

**Recovery** (`thinking-recovery.ts`):

1. Detect conversation is in tool loop without thinking at turn start
2. Close the corrupted turn with synthetic messages
3. Start fresh turn where Claude can generate new thinking

---

## Schema Cleaning

Claude rejects unsupported JSON Schema features. The plugin uses an **allowlist approach**:

**Kept:** `type`, `properties`, `required`, `description`, `enum`, `items`

**Removed:** `const`, `$ref`, `$defs`, `default`, `examples`, `additionalProperties`, `$schema`, `title`

**Transformations:**
- `const: "value"` → `enum: ["value"]`
- Empty object schema → Add placeholder `reason` property

---

## Payload Sanitization (Competing-Client Fingerprints)

Google's Antigravity filter rejects requests whose prose carries fingerprints of competing coding-agent clients (for example `tools.opencode.*` namespaces or "You are opencode" identity claims). The plugin strips these from outgoing requests via `sanitizeCompetingClientFingerprints()` in `plugin/request.ts`, using the same six regex families in every scope:

- **Scope `system`** (function-level default): Sanitize `systemInstruction` text only. This is the legacy, narrow behavior; callers that do not pass a scope keep it.
- **Scope `all`** (config default `sanitize_payload_scope: "all"`): Also sanitize `systemInstruction[].parts[].text`, `tools[].functionDeclarations[].description`, and `contents[].parts[].text`. Tool `name`s are never touched, and thinking parts (`thought: true`, which carry `thoughtSignature`) are never mutated anywhere, including `systemInstruction` parts.

### Compact System Prompt (`compact_system_prompt`)

Default `false`. When enabled, `compactSystemInstruction()` rebuilds `systemInstruction.parts` as `[identity, truncatedRest]`: the Antigravity identity block is preserved verbatim, and the remaining instruction text is truncated at the last newline to `compact_system_prompt_chars` (default 8000, range 1000-100000) with an explicit `[... truncated ...]` marker. Opt-in because it changes what the model reads; the identity is never truncated.

### Native-Shaped Envelope (`native_envelope`)

Default `false` (experimental). When enabled, the outbound envelope aligns with the native Antigravity client: `request.sessionId` becomes a deterministic negative int64 derived from `sha256(signatureSessionKey)` (`toNativeWireSessionId`), `requestId` becomes `agent/<clientInstanceId>/<timestampMs>/<trajectoryId>/<step>` (`buildNativeRequestId`) with a per-conversation step counter, and Gemini tools are emitted one `functionDeclaration` per tool object instead of one aggregated object. `labels` is intentionally unset: native `model_enum` values are unknown internal placeholders, so emitting them would be guessing.

**Limits common to all three surfaces:** tool `name`s are never rewritten, thought parts (`thought: true`, carrying `thoughtSignature`) are never mutated, and none of these surfaces changes auth, rotation, or enforcement behavior, including an existing `TOS_VIOLATION` account disable, which none of them fixes.

The sanitizer walks the top-level payload and the nested `request` envelope, matching where Google's filter reads. It never logs or asserts real emails or tokens. Full config detail for all three surfaces is in Configuration.

---

## Multi-Account Load Balancing

### How It Works

1. **Sticky selection** - Same account until rate limited (preserves cache)
2. **Per-model-family** - Claude/Gemini rate limits tracked separately
3. **Single quota (Gemini)** - Antigravity pool only (the legacy Gemini CLI pool was removed)
4. **Automatic failover** - On 429, switch to next available account

### Account Storage

Location: `~/.config/opencode/antigravity-accounts.json`

Contains OAuth refresh tokens - treat as sensitive.

### Account Enforcement Model (2026-12-07)

Google enforces account-level sanctions through distinct 403 shapes, and the
plugin treats each deterministically:

| Signal | Marker | Selection behavior |
| --- | --- | --- |
| 403 `TOS_VIOLATION` ("This service has been disabled in this account for violation of Terms of Service") | `tosBlockedAt` + `tosBlockReason`, account set `enabled=false` | Hard-stop: the turn fails immediately with no rotation unless `rotate_on_risk_signal` is true. Permanently excluded; no auto-recovery; the response points at the appeal flow (`https://antigravity.google.com/appeal`). |
| 403 `SUBSCRIPTION_REQUIRED` / Code Assist eligibility | `licenseBlockedUntil` per family (12 h bench) | Benched for the family until the bench expires or limits are cleared. Benches cap at 3 accounts per turn (`MAX_LICENSE_BENCH_ACCOUNTS`); once the cap is hit the turn fails with a synthetic quota-exhausted error and no eligible account remains. |
| 403 `VALIDATION_REQUIRED` ("Verify your account to continue") | `verificationRequired` + 10 min cooldown | Excluded from selection while the flag is set. The `verify` probe is diagnostic only: it reports whether the browser challenge is complete but does NOT clear the flag or re-enable the account. Re-enabling requires `confirm: true` after completing the browser challenge. |
| 429 / 403 quota exhaustion | `rateLimitResetTimes` per quota key | Rotated with backoff; returns automatically at reset. |

Bench lifetimes are manual-only: `clearLimits` (accounts RPC) releases the
markers, and for TOS the response message points at the appeal flow
(`https://antigravity.google.com/appeal`). When every eligible account is
TOS-disabled the no-candidate path fails with the appeal remediation instead of
cycling the pool.

**Risk signals stop the turn.** With `rotate_on_risk_signal` false (default),
the first TOS_VIOLATION or VALIDATION_REQUIRED 403 ends the turn: the
rejection reaches the SDK caller instead of rotating to another account. Set
`rotate_on_risk_signal` to true to restore the legacy rotation behavior.

**Conservative traffic defaults (2.2.0).** `request_jitter_max_ms` 0 -> 750,
`max_requests_per_account_per_hour` 0 -> 30, `switch_on_first_rate_limit`
true -> false, `free_tier_first` true -> false, `thinking_warmup` new/false,
per-request attempt budget 120 -> 6, bare-429 cap 24 -> 3. The attempt budget
and bare-429 cap are tunable via `OPENCODE_ANTIGRAVITY_MAX_ATTEMPTS` and
`OPENCODE_ANTIGRAVITY_MAX_BARE_429S`.

Enforcement events (`tos_block`, `verification_required`, `license_bench`, `verification_probe_passed`) are
appended to `~/.config/opencode/antigravity-logs/incidents-YYYY-MM.jsonl` by
`src/plugin/incident-log.ts` - one JSONL line per event with timestamp, account
index, email, and appeal URL, so Google-side escalation ladders are visible
after the fact.

### Pool Parking (prune flag, 2026-12-07)

`park`/`unpark` (accounts RPC update actions) mark an account as a prune
candidate without removing it: a parked account is excluded from selection
(`isParked` gate alongside the TOS/verification/license filters) but keeps
being swept, so its quota recovery stays observable in reports - including a
cooldown that proves shorter than the weekly window. `unpark` is the manual
lift (the analog of clearLimits for this flag); `park` derives a default
reason from the account state (tos-appeal-pending, verification-pending,
disabled, manual) or takes an explicit one. `clearLimits` does not touch the
park state: the two are separate decisions. The accounts `list` payload omits
`parkedReason` entirely when unset - the RPC response encoder rejects
undefined values. The `/antigravity` TUI dashboard (src/tui.ts, alias `/ag`, plugin id
`opencode-antigravity-acp`) replaces the account menu. Opening the command
shows a six-area menu - Status, Profiles, Quota, Settings, Doctor, Migrate -
rendered with host dialogs and toasts only (no JSX, no web UI, no client-side
credentials). Every action calls the Task 13 dashboard RPC methods through
`ctx.client.rpc(AntigravityDashboardRpc)`; router refusals such as
`replay-required` are displayed verbatim with no silent retry or fallback.

- **Status**: session profile, global default, runtime, login, and bench
  state; the bench shows its message and appeal URL and clears only through
  the explicit retry-after-review action.
- **Profiles**: create, select for the current session, set global default,
  login, retry after review, and delete. Deleting a plugin-owned home asks a
  second confirmation before `profileDelete({ deleteHome: true })`; deletion
  is blocked while the profile has a live runtime or turn.
- **Quota**: opens on demand with `force: false`, refreshes with `force:
  true`, honors the 60-second cache, and offers an advisory profile switch
  that requires confirmation and never selects automatically.
- **Settings**: editable registry keys with provenance (default/user/project,
  project read-only), validation and restart-pending status; risky keys such
  as `acp_auto_approve=true` show the concrete security consequence and write
  only after confirmation; cancel writes nothing.
- **Doctor**: diagnostics with copy-only commands and links to Settings and
  Migrate; never repairs state silently.
- **Migrate**: requires confirmation and reports the backup path, removed
  keys, and preserved unknown keys.

The login flow renders the extracted sign-in URL, accepts the pasted code,
polls profile login status without printing raw identity, and falls back to
the exact `HOME="<profile home>" agy login --no-browser` manual command.

---

### Stall-Wave Circuit Breaker (2026-12-08)

Google occasionally stops sending response headers pool-wide for 30-90
minutes (observed 2026-12-08: 92 header-stalls in one session, 2-4 per
minute, across carbon/high/xhigh tiers alike - and on pre-sweep-cache code
the day before, so not a plugin regression). Account rotation cannot help:
fresh accounts stall identically. `src/plugin/stall-wave.ts` records every
header-phase stall (`error.phase === "headers"`; body-phase stalls keep
their own bounded retry path) and, once 4 stalls accumulate inside a 3-minute
window, the retry loop fails fast with a stall-wave message instead of paying
30s per attempt across the pool. The breaker re-opens on its own when the
window ages out - no timer, no manual reset. Trips are recorded as
`stall_wave` events in the incidents log.

---

### Quota Sweep Sharing and Pacing (2026-12-07)

Every location (and hot-reloaded setup) used to run its own full network sweep,
so N locations starting together produced N x pool-size quota calls seconds
apart. `src/plugin/quota-sweep-cache.ts` fixes the burst shape:

- **Shared cache**: sweep results are published per account (keyed by email)
  into a `globalThis`-attached store that survives module reimports. Callers
  pass `maxAgeMs` (the `quota_refresh_interval_minutes` TTL) and serve fresh
  entries without network calls.
- **Single-flight slot**: concurrent callers join the owner's sweep and receive
  its collected entries; only accounts with no fresh entry are fetched.
- **Pacing**: two workers with `quota_sweep_jitter_ms` between account fetches
  (no tail sleep) instead of four back-to-back workers.
- **Force path**: the manual "Check quotas" RPC passes `force: true`, which
  neither reads nor writes the shared cache.

The persisted `cachedQuota` store keeps the reduced per-group shape (it feeds
soft-quota selection); the shared cache keeps the full `QuotaSummary` with the
model catalog, which is why the two are separate layers.

### Per-Account Request Cap (soft, opt-in)

`max_requests_per_account_per_hour` (default 30) is a preference
layer above the selection strategy: when the strategy's pick has reached the
rolling-hour cap recorded by `markAccountUsed`, the least-recently-used
eligible account under the cap is preferred, falling back to the capped pick
when no under-cap account exists. A `[SelectionSummary]` debug line every 25
requests shows the per-account traffic distribution.

### Client Identity on the Wire

The only identity sent to Google is the Hub User-Agent, resolved at call time
from the live Hub update manifest (`plugin/version.ts`). The Hub version disk
cache lives under the user config directory (`getConfigDir()`, override via
`OPENCODE_CONFIG_DIR`); tests for it must isolate that override to a temp
directory rather than relying on the developer machine's existing config
directory. The darwin/arm64
platform claim mirrors the only build channel the updater publishes
(`latest-arm64-mac.yml`; linux/mac/generic channels return 404 as of
2026-12-07). The earlier per-account device-fingerprint bookkeeping
(`fingerprint.ts`) was removed: its deviceId/sessionToken/clientMetadata were
never sent on the wire, and synthetic per-account device identities read as
evasion tooling. Legacy `fingerprint`/`fingerprintHistory` keys in
`antigravity-accounts.json` are ignored on load and stripped by the v3-to-v4
migration. The TUI "Re-authenticate / refresh token" flow (src/tui.ts) listens
on the redirect port during login (reusing src/plugin/server.ts) and
auto-captures Google's callback, so the browser lands on an
"Authentication Successful" page instead of a dead localhost port; the manual
code prompt remains as the fallback when the port is busy or the listener
times out. The listener itself is a newest-wins singleton
(src/plugin/server.ts): starting a new login closes any abandoned listener
(rejecting its pending callback with "a newer login attempt took over"),
a timed-out listener stops holding the redirect port, and close() destroys
tracked sockets so the port releases deterministically - together these
prevent an abandoned login from turning into a zombie that answers later
callbacks with "Invalid state parameter".

The same degradation covers every OAuth surface. The V2 credential
authorize() (src/v2.ts, native connect) falls back to the manual code prompt
when the redirect port is already held by another OpenCode surface instead of
failing the account addition, and its instructions tell the user to paste a
full error-page address. A state-mismatched callback is served a recovery
page (src/plugin/server.ts mismatchResponse) that displays the callback URL
for copy-paste rather than a plain-text dead end. The /connect auto flow
(src/plugin.ts) waits up to 5 minutes for the redirect - aligned with the
listener's own timeout - so a real sign-in (profile pick, password, 2FA) does
not race a 30-second cutoff.

### Account-Scoped Signature Session Keys

The signature session key (`buildSignatureSessionKey` in `plugin/request.ts`)
is scoped to the selected Google account so a mid-conversation account
rotation cannot replay thinking signatures generated under a previous
account's wire session id.

Key format:

```
<sessionId>:<modelKey>:<projectPart>:<conversationPart>[:<accountKey>]
```

The fifth `:<accountKey>` segment is appended only when a non-empty
`accountKey` is provided, keeping the historical 4-part key (and every
existing cache entry) valid for accounts without a key. `accountKey` flows
from `PrepareRequestOptions.accountKey` into all three
`buildSignatureSessionKey` call sites in `prepareAntigravityRequest`.

In `plugin.ts` the account key is computed once per attempt, next to the
`prepareAntigravityRequest` call:

```
account.id?.trim() || sha256(account.parts.refreshToken).slice(0, 16)
```

The account id is preferred; the email is never used. When an account has no
id, the first 16 hex characters of the SHA-256 of its refresh token provide
a stable, opaque per-account identifier. The wire `sessionId`
(`toWireSessionId`) and the internal signature cache namespace are both
derived from this key, so every account gets its own session key, its own
wire session id, and its own signature-cache namespace.

---

## Configuration

### Environment Variables

| Variable | Purpose |
|----------|---------|
| `OPENCODE_ANTIGRAVITY_DEBUG` | `1` or `2` for file debug logging |
| `OPENCODE_ANTIGRAVITY_DEBUG_TUI` | `1` or `true` for TUI log panel debug output |
| `OPENCODE_ANTIGRAVITY_QUIET` | Suppress toast notifications |

`debug` and `debug_tui` are independent sinks: `debug` controls file logs, while `debug_tui` controls TUI logs.

### Config File

Location: `~/.config/opencode/antigravity.json`

```json
{
  "session_recovery": true,
  "auto_resume": true,
  "resume_text": "continue",
  "keep_thinking": false,
  "sanitize_payload_scope": "all",
  "compact_system_prompt": false,
  "compact_system_prompt_chars": 8000,
  "native_envelope": false
}
```

`sanitize_payload_scope` (`"system"` | `"all"`, default `"all"`): scope of competing-client fingerprint sanitization. `"system"` covers `systemInstruction` only; `"all"` also covers tool descriptions and contents text, never tool names or thinking parts. Config file only, no environment variable override.

`compact_system_prompt` (boolean, default `false`): rebuilds the upstream system prompt as the preserved Antigravity identity plus a truncated instruction block, so a large upstream manual is not re-sent on every request while the Antigravity identity stays intact. Opt-in because it changes what the model reads. When enabled, the non-identity text is truncated to `compact_system_prompt_chars` (default 8000, range 1000-100000) at the last newline with an explicit `[... truncated ...]` marker. Config file only, no environment variable override.

`native_envelope` (boolean, default `false`): aligns the outbound envelope with the native Antigravity client when enabled. `request.sessionId` becomes a deterministic negative int64 derived from `sha256(signatureSessionKey)` (`toNativeWireSessionId`) so the same conversation plus account keeps a stable wire session id across accounts, `requestId` becomes `agent/<clientInstanceId>/<timestampMs>/<trajectoryId>/<step>` (`buildNativeRequestId`) with a per-conversation step counter, and Gemini tools are emitted one `functionDeclaration` per tool object instead of one aggregated object. Opt-in because it changes the wire envelope. `labels` is intentionally unset (native `model_enum` values are internal placeholders). Config file only, no environment variable override.

`assets/antigravity.schema.json` is the published JSON schema editors reference through `$schema`. It is generated from `AntigravityConfigSchema` by `npm run build:schema` and must be regenerated whenever a configuration key is added or removed; `src/plugin/config/schema.test.ts` guards parity by asserting the JSON schema property keys equal the zod schema keys, and the generated file must be committed with the code change.

### ACP Transport

#### Component map

```text
OpenCode (AI SDK, provider "antigravity-acp")
  └─ ctx.aisdk.hook("sdk") injects a synthetic fetch for owned models
       └─ AcpTransport (singleton, lazy child process `agy acp`)
            ├─ AcpConnection        ndjson JSON-RPC 2.0 over stdio
            ├─ SessionMap           OpenCode session key -> agy sessionId + fingerprint index
            ├─ AcpDialect           notice classification, permission option mapping
            └─ SseSynthesizer       ACP session/update -> Gemini SSE chunks
```

New code lives under `src/plugin/acp/` (transport, session map, dialect, synthesizer, catalog, family grouping) with registration in `src/v2.ts`. `src/plugin/acp/model-families.ts` groups tiered catalog model IDs into variant families (one registration per base ID carrying a variant per tier), maps each tier to its Antigravity thinking settings, and picks the representative wire id (`acpRepresentativeWireId`) whose native definition supplies the family's limits. No changes to `src/plugin.ts` request transformation or any wire-path module.

Every `antigravity-acp` provider and model declares `package` as the resolved `@ai-sdk/google` module (`aisdk:<file-url>`, the same value the wire provider uses). Core's model resolver rejects an empty package with `UnsupportedPackageError` before any request is made, so an ACP registration without it fails every turn with `Unsupported package for antigravity-acp/<model>`. The loaded SDK is never used to reach Google: the provider-scoped `ctx.aisdk.hook("sdk")` replaces it with an instance whose fetch is the transport, so the package declaration only satisfies resolver bookkeeping.

**Zero Google traffic from the plugin.** On this transport the plugin performs zero requests to Google endpoints: the only client Google observes is the official `agy` binary with its own OAuth login (`agy login`). Credentials never pass through the plugin; agy's own login is the credential, and the synthetic `fetch` injected for `antigravity-acp/*` models never performs network I/O. This is a design property of the transport boundary, not a safety guarantee: account risk on the agy side (TOS disable, verification challenge, quota exhaustion) is still possible and is surfaced as failed turns with persisted flags.

Turn failures are classified through the dialect on every path that can carry account notices: text chunks, prefix-replay updates, and rejections from session establishment or the prompt itself. Identity-signal notices (TOS disable, auth failure) invalidate the session map so no stale agy session survives an account boundary; TOS and verification notices persist their flags. The `systemPrompt.append` support probe reads the initialize capability `_meta.antigravity.systemPrompt.append`; a live turn against agy 1.5.29 confirmed the appended instruction is honored, not merely accepted.

### Transport boundary: what an ACP model is and is not

An `antigravity-acp` model runs inside `agy`, not inside OpenCode. The transport sends only the prompt content; OpenCode-side tools are never forwarded, so the model cannot use OpenCode plugins (for example a desktop-control plugin), OpenCode's LSP or web-search tools, or this plugin's own `google_search` tool. What the model can use is agy's own capability surface: its built-in tools, its MCP servers, and its plugins/customizations, all governed by `acp_mcp_scope` (`managed` default, `isolated`, `inherit`, `custom`). The initialize handshake advertises no client file or terminal capabilities (`fs.readTextFile`/`fs.writeTextFile: false`, `terminal: false`), so agy uses its own local file access and never issues client `fs/*` or `terminal/*` requests.

#### Question elicitation bridge

The initialize handshake advertises `clientCapabilities.elicitation = { form: {} }`, so agy asks questions through an `elicitation/create` server request carrying a `requestedSchema` instead of falling back to a numbered text question. The runtime routes `elicitation/create` to the `FormGateway` port (`src/plugin/acp/ports.ts`), implemented for OpenCode by `src/plugin/acp/host/opencode-form-gateway.ts`:

- `mapElicitationSchema` (`src/plugin/acp/elicitation.ts`) maps each property of `requestedSchema.properties` in declaration order: `oneOf` of `{ const, title }` becomes a `string` field whose options use the `const` value and the `title` label; `type: "array"` with `items.anyOf` becomes a `multiselect` field with the same options; any other `string` property becomes a plain `string` field; any other type reports `unsupported schema` instead of guessing. Properties listed in `requestedSchema.required` are marked `required`.
- The gateway asserts the `question` permission (`ctx.permission.assert({ action: "question", resources: ["*"] })`, parity with the built-in question tool), creates the form through `ctx.session.form.create` with metadata carrying the agy session id, and waits for `form.replied` / `form.cancelled` on the form event stream with no timeout bound, matching the built-in question tool: the wait ends when the user replies or cancels, the form event stream ends, or the session is deleted or the runtime is disposed.
- A reply maps back to elicitation `content`: single-select as the `const` string, multi-select as an array of `const` values, free text as-is. The runtime answers agy with `{ action: "accept", content }`, `{ action: "cancel" }`, or a JSON-RPC error (headless turn, denied permission, unsupported schema, gateway failure, or a form event stream that ends before settlement), which makes agy fall back to the numbered text question and end the turn.
- A turn is headless when the `x-opencode-client` request header is absent; headless turns never show a form. Pending forms are cancelled on OpenCode session deletion and on runtime dispose, and the pending-form entry is cleared on every exit path of the form request (including when the form event stream ends before the form settles), so an abandoned form is cancelled rather than left behind.

#### Tool call display bridge (route-3 experiment)

The `[tool]` text narration (feature F-004) is the fallback display for agy tool calls. When the OpenCode core exposes the display-only tool-part host API, tool calls render as native tool parts instead: `detectToolPartAPI` feature-detects `ctx.session.toolPart` at runtime and, when present, the transport wires the `ToolPartGateway` port (`src/plugin/acp/ports.ts`), implemented by `src/plugin/acp/host/opencode-tool-part-gateway.ts`, into the `SseSynthesizer` bound to the OpenCode session id from the request headers:

- The gateway maps each `tool_call` / `tool_call_update` notification onto `ctx.session.toolPart.{start,complete,fail}`: pending/in-progress (and unknown) statuses start a running part carrying agy's `rawInput` as the tool input and the ACP `name` as the tool name (fallback `tool`); `completed` starts (the first observation of a call may already be terminal) then settles the part with the joined `content[].text` output; failed/cancelled statuses settle it as an error with the content text or a derived message.
- Every host call is idempotent per tool call id, so agy's repeated status snapshots collapse in the host. The gateway never throws: a refused or failed reflection resolves `false` and is logged as a debug diagnostic, and the synthesizer then emits the F-004 narration for that call, so the transcript always shows the tool through one channel or the other.
- When the host displayed the call as a tool part, the synthesizer suppresses the `[tool]` narration for it; on cores without the API nothing is wired and the narration behaves exactly as before. Parts are display-only on the core side: they never reach the model's context, so no prompt-content rule is involved. No cleanup hook is needed for parts on session deletion or dispose: parts belong to the active model step, and an interrupted turn settles them through the step's own sweeps.
- The pure L2 mapping table in `src/plugin/acp/tool-display.ts` translates agy tool names and kinds into native OpenCode display names and allowlisted input fields (read/shell/edit/write/grep/glob/webfetch/websearch family, `invoke_subagent`/`manage_subagents` passthrough, diff extraction, todo status normalization, unmapped-name collision avoidance). It is display-only: it never mutates requests and never forwards OpenCode tool definitions to agy. `selectToolDisplay` (wired in `src/v2.ts`) returns native mode with narration forced off when `detectToolPartAPI` reports the capability, otherwise narration mode controlled by `acp_tool_narration`; the synthesizer carries the resulting display mode and suppresses model text for calls displayed as tool parts.

Model fidelity: the model chosen in OpenCode is applied to the agy session via `session/set_model` after every session establishment (fresh, respawn, fork, replay-fresh). The family id is sent directly (for example `antigravity-acp/gemini-4-neon`); agy canonicalizes the echoed id, and a rejected or failed `set_model` is swallowed without failing the turn — agy's default model applies and the turn keeps working.

Per-turn session config: the selected variant's thinking tier is applied per turn through `session/set_config_option("thought_level")`: the variant tier wins, the configured `acp_thought_level` is used only as an override when the variant carries no tier, and when neither is set nothing is sent so agy's own default applies. The OpenCode agent id is forwarded as the `x-opencode-agent` request header and resolved to an agy session mode by `resolveAcpMode` in `src/plugin/acp/transport.ts`; only the `plan` agent on a primary turn maps to agy's `plan` session mode, applied via `session/set_config_option("mode", "plan")`. Every other agent id, a missing header, and aux request kinds (`title`, `compaction`, `generate`) send nothing, so agy's default `default` mode applies. `accept-edits` and `auto` are never sent even when a custom OpenCode agent is literally named that way: agy's permission gateway is the only approval path, and those modes would approve edits inside agy without asking OpenCode. The value is tracked per agy session and re-sent only when it changes (`applyTurnConfig` in `src/plugin/acp/runtime.ts`).

Tool execution is opt-in and risky: `acp_auto_approve: true` spawns `agy acp` with `--dangerously-skip-permissions`, which lets agy's tools run without asking — the model may read and write files and execute processes in the workspace. Default `false` keeps `acp_permission_fallback` (default `deny`) as the fallback permission answer. Every agy `session/request_permission` is answered through OpenCode's permission rules (`ctx.permission.assert`) mapped to OpenCode categories (`read`, `edit`, `bash`, `webfetch`, `mcp`, `acp` fallback): an allow answer grants execution in agy, a deny or cancel blocks it. The session stays in `default` mode so every tool asks unless `acp_auto_approve` is explicitly enabled.

| Key | Type | Default | Purpose |
|-----|------|---------|---------|
| `agy_path` | string | `"agy"` | The agy binary to spawn, resolved via PATH. Config file only, no environment variable override. |
| `acp_min_version` | string | `"1.5.22"` | Minimum agy CLI version; the transport refuses to spawn below it (version gate at spawn). Config file only, no environment variable override. |
| `acp_sandbox` | boolean | `false` | When true, the transport runs the agy child process with the `--sandbox` flag (terminal restrictions). It does not disable model calls. Config file only, no environment variable override. |
| `acp_idle_ms` | positive integer | `600000` | Idle timeout in milliseconds before the ACP transport session is closed. Config file only, no environment variable override. |
| `acp_permission_fallback` | `"deny" \| "allow"` | `"deny"` | Default permission decision when the ACP transport cannot determine the user's intent. Config file only, no environment variable override. |
| `acp_auto_approve` | boolean | `false` | Opt-in tool execution: spawns `agy acp` with `--dangerously-skip-permissions` so agy's tools run without asking the user. RISK: with `true`, agy may run arbitrary commands in the workspace — it can read and write files and execute processes without asking. Only enable when you trust the model and the workspace is disposable or isolated. Default `false` keeps `acp_permission_fallback` (default `deny`) as the only permission answer, so ACP models stay chat-only and no tool is ever granted implicitly. Config file only, no environment variable override. |
| `acp_mcp_scope` | `"managed" | "isolated" | "inherit" | "custom"` | `"managed"` | Scope of the agy child's Gemini root (MCP registry location). `managed` (default) uses a persistent shared directory at `managedGeminiDir()` (`$XDG_DATA_HOME/opencode/antigravity-acp/gemini`, fallback `~/.local/share/opencode/antigravity-acp/gemini`), created on spawn and never deleted on dispose, so agy conversation state and the mirrored MCP registry survive across sessions; `isolated` uses a fresh temp directory per connection and loads no MCP servers; `inherit` restores the user's own root; `custom` points at a directory of the user's choice. Config file only, no environment variable override. |
| `acp_mcp_include` | string[] | `[]` | MCP server names to include when mirroring OpenCode MCP servers into agy sessions; empty means every enabled server. Config file only, no environment variable override. |
| `acp_mcp_exclude` | string[] | `[]` | MCP server names to exclude; exclude always wins over include. Config file only, no environment variable override. |
| `acp_gemini_dir` | string | `""` | Gemini root used when `acp_mcp_scope` is `custom`; the directory must exist. Config file only, no environment variable override. |
| `acp_max_concurrent_children` | integer >= 1 | `4` | Maximum concurrent `agy acp` child processes across all host locations in this OpenCode process. Requests beyond the cap wait FIFO and are never failed fast. The cap is process-global (module-global `ChildRegistry`), shared by every location that loads the plugin. Config file only, no environment variable override. |
| `acp_tool_narration` | `"summary" | "full" | "off"` | `"summary"` | Tool narration mode of the ACP transport: `summary` (default) emits one `[tool]` line per tool call, `full` restores the previous per-status-change narration, and `off` disables tool narration entirely. Config file only, no environment variable override. |
| `acp_thought_level` | `"low" | "medium" | "high" | "xhigh"` | unset (no default) | Optional per-turn reasoning effort override applied through `session/set_config_option("thought_level")`. The selected variant's thinking tier wins; this key is used only when the variant carries no tier, and when neither is set nothing is sent so agy's own default applies. Config file only, no environment variable override. |

Tool narration is produced by `src/plugin/acp/dialect.ts` (`formatToolNarration`) and emitted by `src/plugin/acp/synthesizer.ts` for every `tool_call`/`tool_call_update` ACP update. Identity is the agy tool-call id read from the ACP `toolCallId` field (falling back to `id`, then title, then status), so one call reporting several statuses yields one line. `summary` (default) emits one short `[tool] <label>` line per call with the label truncated to 60 characters plus one failure line for failed, errored or cancelled calls; `full` restores per-status narration; `off` emits nothing. The identity chain is `toolCallId`, then `id`, then the title, then the status: without an id, two calls that share a title collapse into one narration line, while every payload that carries an id (the real agy wire) keeps one line per call. When a call's first observed status is already a failure status, only the failure line `[tool] <label> <status>` is emitted; when the failure arrives after a non-failure status, the summary line is emitted first and one extra failure line follows.

#### Auxiliary session isolation

OpenCode auxiliary requests (`title`, `compaction`, `generate`) run through agy in sessions that are isolated from the main agent turn. The `SessionMap` and session store key every turn by `sessionKeyId` (`primary:<openCodeSessionID>` for the main turn, `aux:<openCodeSessionID>:<kind>` for each auxiliary function), so primary, title, compaction and generate on one OpenCode session each get their own persisted agy session id. Calls to the same `(sessionID, function)` serialize through one queue; calls to different functions (for example title and generate) overlap independently.

Auxiliary sessions are tool-free by enforcement, not by instruction. Each profile stack owns a dedicated auxiliary `AcpConnection` (`src/plugin/acp/runtime.ts`) that is separate from the stack's primary connection: it is spawned with the profile's spawn environment (same `HOME`, same blocked-variable stripping) but its own plugin-managed `--gemini-dir`, and it is released with the stack on dispose, profile clear, and stack recreation. Primary turns keep using the primary connection untouched. The `AuxiliaryToolGuard` (`src/plugin/acp/aux-guard.ts`) is invoked after an auxiliary agy session is established and before `conn.prompt`, and only for non-primary keys. It verifies and, if needed, writes a deny-all `permissions.deny` (`command(*)`, `read_file(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`) into that same auxiliary `--gemini-dir` derived from the profile home, so the dedicated auxiliary connection shares the profile's `HOME` credentials while executing no workspace tools. The settings write is idempotent and re-verified if the gemini dir is recreated; no prompt contents are passed to or logged by the guard. Any `session/request_permission` arriving on the auxiliary connection is answered cancelled (deny-all means agy never asks and is never approved on aux). A guard failure rejects only that auxiliary turn; the primary turn continues unaffected.

Auxiliary requests carry no OpenCode tool definitions, so agy never executes OpenCode-side tools in these sessions. With `acp_aux_requests` set to `skip`, the transport rejects every auxiliary kind with a local error before any agy session is established or spawned; primary requests are unaffected. Auxiliary failures are reported locally and never abort or switch an unrelated main turn.

### ACP child Gemini scope (`acp_mcp_scope`, `acp_gemini_dir`)

The ACP transport spawns `agy acp` as a child process. By default (`managed`) it passes `--gemini-dir <managed dir>`, where the managed dir is `$XDG_DATA_HOME/opencode/antigravity-acp/gemini` (fallback `~/.local/share/opencode/antigravity-acp/gemini`), created with `mkdirSync(recursive)` and never deleted on dispose. The child loads the MCP servers mirrored through the catalog.

Four scopes:

- `managed` (default): a persistent shared Gemini root at `managedGeminiDir()`. Created on spawn, never removed on dispose or idle close, so agy conversation state and the mirrored MCP registry survive across sessions. The mirrored MCP servers are passed to `session/new`, `session/load`, and `session/fork`; only server names and an `mcpSignature` are persisted, never environment values, headers, or URLs. OpenCode passes local-server commands as arrays (`[command, ...args]`); the mirror sends them to agy as `command` (the first entry) plus `args` (the remaining entries), since agy requires `command` to be a string. If the MCP catalog cannot be resolved, the runtime logs a warning carrying the failure source and the elapsed time and degrades to an empty MCP list without failing the turn.
- `isolated`: a fresh temporary directory per connection, passed as `agy acp --gemini-dir <dir>`. Zero MCP descendants; the directory is removed on dispose. Authentication still works because credentials live in `$HOME/.config/antigravity`, which `--gemini-dir` does not relocate.
- `inherit`: no `--gemini-dir` at all; agy uses the user's own root, as today.
- `custom`: a user-configured directory, used as-is. A missing directory is rejected with an error naming the configured path; no silent fallback and no auto-fallback from `isolated` to `inherit`. A `custom` directory containing an `mcp_config.json` is allowed; the configured path is logged at debug level.

#### Prompt policy (`src/plugin/acp/prompt-policy.ts`)

OpenCode appends system guidance agy cannot use (skill catalogues, codemode hooks, reference and MCP guidance) — measured at roughly 19.6k input tokens per turn. `createPromptPolicy()` builds a `PromptPolicy` (declared in `ports.ts`) that trims the system parts before they reach agy:

- `trimSystemParts(parts, overlay?)` drops parts whose `key` is on the fixed observed-key allowlist (`core/codemode`, `core/skill-guidance`, `core/reference-guidance`, `core/mcp-instructions`), keeps every other part in order (base prompt, model info, environment, date, workspace and AGENTS.md instructions), and appends the agy overlay as a keyless part when supplied. Unknown keys are kept: trimming is fail-open so user instructions are never lost by a heuristic.
- `filterReasoningParts(contents)` drops every part with `thought === true` or a non-empty `thoughtSignature`. Reasoning is stored in OpenCode and never replayed to agy; it is filtered before the prompt is built and before the fingerprint is computed (`session-map.ts` gains `thought`/`thoughtSignature` on `GeminiPart`, and `runtime.ts` filters contents before `planTurn`).
- `fingerprintContents(contents)` hashes the reasoning-filtered contents with SHA-256 over each content's role, text parts, and inline data; contents with no visible parts contribute nothing.

The agy overlay (`src/plugin/acp/agy-overlay.ts`, `AGY_OVERLAY_TEXT`, approx. 183 tokens, under the 1,200-token budget) tells the model which agy tools exist (`read_file`, `write_file`, `run_command`, `call_mcp_tool`, `ask_question`), that an OpenCode MCP server is called through `call_mcp_tool` with `ServerName` and `ToolName`, that questions arrive as an OpenCode form or as numbered text, and that an ACP model is a worker, not an SDD controller.

The host adapter `src/plugin/acp/host/opencode-prompt-policy.ts` implements `toAcpSystemParts(system)` (reading `experimental.instructions.key` as the key, falling back to `experimental.instructions.text` for the text) and `applyPromptPolicy(system, policy)`, which converts the OpenCode parts, applies the policy, and replaces the array contents in place, keeping the original part objects for the parts that survive. The `context` hook is registered per provider with `providerID: "antigravity-acp"` in `src/v2.ts`, so `applyPromptPolicy` is active end-to-end for `antigravity-acp` turns. A failed trim degrades to the untrimmed prompt with a warning.

The ACP transport core lives under `src/plugin/acp/`. `types.ts` defines the wire types (`AcpContentBlock`, `AcpModelInfo`, `AcpSessionInfo`, `AcpTurnResult`, `AcpPermissionOption`, `AcpServerRequest`, `AcpUpdate`, `AcpInitializeInfo`). `ports.ts` declares the runtime ports and shared value types (`AcpSessionKey`, `AcpSessionRecord`, `SessionIdentity`, `SessionStore`, `PermissionGateway`, `McpCatalog`, `FormGateway`, `PromptPolicy`, `CredentialSource`, plus `sessionKeyId`/`isPrimaryKey` helpers) that Tasks 3-11 implement against; the `SessionIdentity` and `SessionStore` host adapters are implemented in `src/plugin/acp/host/` (Tasks 3-4) and the remaining ports are wired in later tasks. `connection.ts` implements `AcpConnection`, which spawns the `agy acp` stdio process (args `["acp", "--sandbox?", "--gemini-dir?"]`, env `AGY_CLI_DISABLE_AUTO_UPDATE=true`), performs the ndjson-framed `initialize` handshake, enforces the `acp_min_version` version gate against `agentInfo.version`, correlates requests/responses by id, routes notifications by sessionId, and exposes `respondToServerRequest`/`failServerRequest` for server-to-client requests without auto-answering them. Session lifecycle methods `newSession`, `loadSession`, `forkSession` and `prompt` issue `session/new`, `session/load`, `session/fork` and `session/prompt`; `prompt` subscribes a per-session `onUpdate` callback so `session/update` notifications route to the matching concurrent call. `testing/fake-agy.ts` provides an in-process `AcpProcess` over `node:stream` PassThrough streams that mirrors the probe-observed ACP protocol for tests, including an `elicit-accept` scenario that sends `elicitation/create` during `session/prompt` and records the runtime's answer for the elicitation routing tests. Early child spawn errors (e.g. ENOENT on `agy_path`) race the initialize handshake and reject `AcpConnection.spawn` with a message naming `agy_path` and the install docs URL, cleaning up the dead child. `runtime.ts` implements `AcpRuntime`, which owns turn execution: the lazy `AcpConnection` lifecycle (`ensureConnection`, spawn, memoized in-flight spawn promise, `acp_idle_ms` idle timer, respawn on unexpected process exit, idempotent `dispose()`/`close()` removing the isolated Gemini directory when `isolated`), a per-OpenCode-session-id serialisation queue so turns for one session never interleave while sessions stay concurrent (the queued promise is cleared with a single handler attached for both fulfilment and rejection, so a failed turn never leaves an unhandled rejection or deadlocks the queue), the `AcpSessionMap`, account flags (`tosDisabled`, `verificationRequired`) persisted across respawns, identity-keyed session keys (`SessionIdentity` resolved from the `x-opencode-session-id` / `x-opencode-session` / `x-opencode-acp-kind` request headers), `establishFreshSession` with the `systemPrompt.append` degradation path, notice classification via `classifyNoticeText`, `enrichTurnFailure`, persistence of a versioned `AcpSessionRecord` through the `SessionStore` port after every successful primary turn, and `setModel` after every session establishment. Identity-level invalidation drops both the in-memory map and every persisted record. `transport.ts` implements `AcpTransport` as a thin delegate: it parses `models/<id>:streamGenerateContent` (or `:generateContent`) from the URL, reads `x-opencode-session-id` (falling back to `x-opencode-session`) plus `x-opencode-acp-kind`, builds the key via `identity.resolve({ sessionID, requestKind })`, builds the `SseSynthesizer`, calls `runtime.startTurn({ key, modelId, contents, systemPrompt }, { onUpdate: synthesizer.onUpdate })` per request, and returns `new Response(synthesizer.stream(), { "content-type": "text/event-stream" })` as soon as the turn handle is available — before the turn completes; `handle.done` then runs `synthesizer.onTurnDone(result)` (final `finishReason: "STOP"` frame carrying agy's turn-result `usageMetadata`) or `synthesizer.fail(error)` on failure, so a mid-turn failure is delivered inside the stream and the stream closes. Because the response returns before the turn completes, identity-signal failures (TOS disable, verification required, auth failure) that surface during prompt dispatch or completion follow the same in-stream path: they set the account flags (`tosDisabled`, `verificationRequired`) and deliver the failure inside the stream instead of rejecting `fetch`. Session-record persistence failures in `commitTurn` are propagated so `handle.done` rejects and the stream closes on failure rather than leaving the client hanging. The non-streaming `:generateContent` path still awaits `handle.done` and assembles the buffered `chunks()` into one JSON response; `forgetSession(openCodeSessionID)` deletes both the persisted record and the in-memory entry. The legacy `sha256(firstUserContentFingerprint)` key and its `createHash` import were removed. `session-map.ts` implements `AcpSessionMap`, a pure turn planner: `contentFingerprint` hashes Gemini contents, `geminiPartsToAcpBlocks` converts parts to wire blocks, and `planTurn` decides between `delta` (append), `forkAndContinue` (diverged history), and `replayFresh` (regenerate/truncate, never forking a regenerated answer) using the longest common prefix of stored fingerprints; `commitDelta(key, mapped, newTail)` appends `newTail`'s fingerprints to the stored mapping so each delta advances past already-sent messages; `commitFresh`, `get`, `delete`, and `invalidateAll` manage the OpenCode-session-to-agy-session mapping. `dialect.ts` implements the ACP dialect layer: `classifyNoticeText` classifies server notice text into `AcpNoticeKind` (`tos_disabled`, `verification_required`, `quota_exhausted`, `security_warning`, `auth_failure`, `none`) using ordered, case-insensitive anchors with appeal-URL extraction, `mapPermissionOptions` selects allow/deny permission options by kind, `formatToolNarration` renders single-line tool narration in `full`, `summary`, and `off` modes with a 60-character label limit, and `formatToolFailure` renders the failure line; `isAccountIdentitySignal` flags notices (`tos_disabled`, `auth_failure`) that drive session invalidation. `synthesizer.ts` implements `SseSynthesizer`, which consumes `AcpUpdate`/`AcpTurnResult` and emits SSE `data: ...` frames in the native generativelanguage shape (`{"candidates":[...]}` at top level, which is what `@ai-sdk/google` parses; the wire path's Antigravity `{response:{...}}` envelope is unwrapped by its streaming transformer, so reusing it here made the SDK see zero candidates and fail every turn with an unknown finish reason): text part deltas for `agent_message_chunk`, native Gemini thought parts (`{ text, thought: true }`) for `agent_thought_chunk`, `formatToolNarration` tool narration for `tool_call`/`tool_call_update` honoring the constructor `toolNarration` mode (`summary` default, `full`, `off`), emitted through `enqueueNarrationLine` so every narration line is newline-terminated and consecutive tool calls occupy one line each: `summary` emits one narration line per tool call keyed by the agy toolCallId (falling back to id, then title, then status) and reports a failure once per call even across several failed status updates; `full` emits per-status narration deduplicated by consecutive title/status; `off` emits no narration text. The narration label is the agy `rawInput.toolSummary` when present, falling back to the title, truncated at 60 characters; accumulated `usage_update` totals (not emitted per notification), and a final `finishReason: "STOP"` frame carrying usage from the turn result; `thoughtsTokenCount` reads the turn result's `AcpUsageTokens.thoughtTokens` and falls back to the accumulated `thoughtTokens` when the turn result carries no usage, matching `promptTokenCount`, `candidatesTokenCount`, and `totalTokenCount`; `session_info_update` and `available_commands_update` are ignored. `stream()` returns a `ReadableStream<Uint8Array>` that flushes frames buffered before the stream was created and delivers frames pushed afterwards as they arrive, staying open until `onTurnDone(result)` or `fail(error)` closes it; `fail(error)` emits a final `finishReason: "STOP"` text part carrying the error message and closes the stream (the `@ai-sdk/google` stream parser cannot surface a mid-stream error envelope, so the failure is delivered as a final text part with a warning log; the warning uses the plugin's structured logger, `createLogger("acp-synthesizer")`, loaded lazily inside `fail()` to avoid the circular `logger → debug → storage` module evaluation at load time, so logging is best-effort and never takes the turn down).

#### Host adapters (`src/plugin/acp/host/`)

Host adapters are the only modules that touch OpenCode host types (`ctx.storage`, `ctx.event`, `ctx.permission`, `ctx.session`, `ctx.mcp`); the runtime and protocol modules never import `@opencode/plugin` or `@opencode/schema`.

- `opencode-session-identity.ts` implements `SessionIdentity` from `ports.ts`. `createOpencodeSessionIdentity()` maps an OpenCode session id and request kind to an `AcpSessionKey`: primary requests resolve to `{ kind: "primary", openCodeSessionID }`, while title/compaction/generate requests resolve to `{ kind: "aux", openCodeSessionID, requestKind }` so aux sessions never share the primary agy conversation. When the session id is missing it falls back to a synthetic `unknown:<timestamp>` id that is never treated as a primary key. `requestKindFromHeader` normalizes the `x-opencode-acp-kind` header to an `AcpRequestKind`, defaulting to `primary` for any unrecognized value.
- `opencode-session-store.ts` implements `SessionStore` from `ports.ts`. `createOpencodeSessionStore(storage)` takes an injectable `OpencodeStorage` surface (`get`/`set`/`remove`, matching `ctx.storage`) so it is testable without OpenCode. Records are persisted under the module-private prefix `acp/session/<openCodeSessionID>` (the end-to-end script uses the literal prefix `acp/session/`). `load` returns `undefined` for missing records, rejects any record whose `v` is not `1` or whose `agySessionID` is not a string, and coerces absent fields to safe defaults. `save` and `remove` operate on the prefixed key. Storage errors surface to the caller rather than being swallowed; the caller decides whether to degrade to memory.

**Permission bridge.** `session/request_permission` is answered through the `PermissionGateway` port (`src/plugin/acp/host/opencode-permission-gateway.ts`), which maps each agy request to OpenCode categories (`read`, `edit`, `bash`, `webfetch`, `mcp`, `acp` fallback) via `mapPermissionRequest` (`src/plugin/acp/permission-map.ts`) and calls `ctx.permission.assert` for the OpenCode session mapped to the agy session. A resolved assertion answers `allow` (`allow_once`, or `allow_always` when that is the only allow option); a user denial answers `deny` (`reject_once`, or `reject_always`, detected by denial markers `denied`, `deny`, `rejected`, `declined` in the assertion error, case-insensitively); any other assertion failure applies `acp_permission_fallback` (default `"deny"`) and logs a warning. A request with no usable options, an unmapped agy session, or one that exceeds the wait bound is answered `cancelled`. Every answer uses the ACP schema shape `{ "outcome": { "outcome": "selected", "optionId": "<id>" } }` for a selected option or `{ "outcome": { "outcome": "cancelled" } }`; the flat `{ "optionId" }` shape is a defect and is never sent. The runtime keeps the child's activity count elevated while a decision is pending so the idle timer does not close the connection, and never calls `session/set_mode` (the session stays in `default` mode and every tool asks unless `acp_auto_approve` is explicitly enabled), and applies the configured reasoning effort via `session/set_config_option` with `configId: "thought_level"` right after every `session/set_model`; a rejected option is reported through `onDiagnostic("warn")` and never fails a turn. `AcpTransport` accepts an optional `permission` gateway; when none is wired (as in `src/v2.ts`) it applies `acp_permission_fallback` (default `"deny"`) by default, which is pinned by `src/v2.test.ts`. The wire path's account rotation and enforcement machinery are untouched.

### Model fidelity (`session/set_model`)

`AcpConnection` exposes `async setModel(sessionId, modelId, availableModels?): Promise<void>`, which issues `session/set_model` with `{ sessionId, modelId }` against the agy session. The transport calls it after every session establishment so the model the user selected in OpenCode (`antigravity-acp/gemini-4-hydrogen-high`) actually applies instead of agy's default (`gemini-4-neon-high`), passing the session's `models.availableModels`:

- fresh `session/new` (`transport.ts` `establishFreshSession`),
- respawn + `session/load` (`wasRespawned` branch),
- `session/fork` (`forkAndContinue` plan),
- replay-fresh (`replayFresh` plan, after `establishFreshSession`).

The OpenCode model id is sent as given first (e.g. `gemini-4-hydrogen-high`). If agy
rejects it, or when the session's `availableModels` is known and does not contain the
requested id, `setModel` retries once with the base id — the id with its trailing tier
suffix stripped (`-minimal|-low|-medium|-high|-xhigh`, e.g. `gemini-4-hydrogen`). When
the requested id has no tier suffix, the base id equals it, so only a single attempt is
made (no redundant identical retry). When `availableModels` is unknown, the full id is
always tried first and the base id only on rejection. A rejected or failed `set_model`
is swallowed and never fails the turn: agy's default model applies and the turn keeps
working. agy normalizes the echoed form (`config_option_update.currentValue` becomes
`gemini-4-hydrogen`), so the plugin does not rely on the echoed value matching the id sent.

The wire path (`src/plugin.ts` request transformation, `src/plugin/transform/**`, `src/plugin/request-helpers.ts`) is untouched by model fidelity; no spawn-argument, permission-semantics, or config-schema changes are made here.

### Reasoning effort (`session/set_config_option`)

`AcpConnection` exposes `async setConfigOption(sessionId, configId, value): Promise<void>`, which issues `session/set_config_option` with `{ sessionId, configId, value }` against the agy session (`configId`, not `optionId`). `AcpRuntime.applyTurnConfig` runs on every session establishment and reuse path and applies `session/set_config_option` only for values that differ from what the agy session last received, tracked per agy session id in a private `appliedConfig` map. The effective `thought_level` is the turn's variant tier (`AcpTurnInput.thoughtLevel`) unless `acp_thought_level` is explicitly configured, in which case the configured value wins; when neither is present, nothing is sent and agy's own default applies. `AcpTurnInput.mode` is carried through the same mechanism. A rejection is caught and logged as a warning (`{ agySessionID, error }`, no prompt or credential content); the turn stays alive, and the rejected value's tracking entry is cleared so the next turn retries. `appliedConfig` is cleared whenever every agy session of the connection may have died: identity-level invalidation (`invalidateAllSessions`), connection respawn/replacement (`spawnConnection`), the unexpected child-exit path, and `dispose`; `forgetSession` drops the single session's entry. `src/v2.ts` reads the optional `acp_thought_level` from the config schema (no default) and passes it into the transport config.

Per-turn, the transport resolves the selected variant's thinking tier as `AcpTurnInput.thoughtLevel` passed to `runtime.startTurn`. The authoritative source is the `x-opencode-model-variant` header, which the `model.request` hook in `src/v2.ts` forwards from the selected model ref's `variant` field; when the header names one of agy's advertised tiers (`low`, `medium`, `high`, `xhigh`) it wins outright, and any other variant id is ignored so an unknown tier never sends an invalid value to agy. When the header is absent or names no advertised tier, the request body's thinking config is the fallback via `resolveAcpThinkingTier(body)` (`thinkingLevel` directly, else `budgetToGemini3Level(thinkingBudget)`; the `xhigh` variant arrives as the `XHIGH_TIER_BUDGET = 65536` sentinel, so the budget channel maps back to `xhigh` and is never clamped to `high`; an empty body yields `undefined`). `resolveAcpThoughtLevel(variantHeader, body)` (exported from `src/plugin/acp/transport.ts`) performs this resolution and is unit-tested directly. `applyTurnConfig` in `src/plugin/acp/runtime.ts` prefers the resolved tier over the optional configured `acp_thought_level`, and sends nothing when neither is present so agy's own default applies.

### ACP child lifecycle hardening

The `agy acp` child process is now spawned detached on POSIX (`detached: true`, making it the process group leader) so its whole process group can be signalled on teardown, preventing MCP server grandchildren from outliving the transport; Windows keeps the plain child kill. `AcpConnection.kill()` delegates to `createProcessTerminator(child)`, which sends `SIGTERM` to the child's process group, escalates to `SIGKILL` after 2000 ms if the child has not exited, and clears the kill timer whether the child exits normally or abnormally (so a rejected `exited()` never escapes as an unhandled rejection). The group-kill target is injectable (`groupKill`) so tests can observe it without signalling a real process group. `AcpProcess` exposes the child's `pid`.

The child is always spawned with `--disable-telemetry` (`AcpConnectionOptions.disableTelemetry`, passed through from `AcpTransportConfig.disableTelemetry`, and set to `true` by `src/v2.ts`).

Close and dispose failures are no longer swallowed. `AcpTransport` accepts an `onDiagnostic(level, message, fields?)` callback (`"warn"` or `"debug"`). In `onIdle()` and `dispose()`/`close()`, the connection close is awaited: a successful close reports `debug "ACP child closed"`; a rejected close reports `warn "ACP child close failed"` with `{ error }`.

After the first successful `session/new` on a connection, `countDescendants(childPid)` (in `src/plugin/acp/child-monitor.ts`) counts the processes whose `/proc` parent chain reaches the child. It returns 0 immediately on non-Linux platforms and never throws: a malformed or vanished `/proc` entry yields 0. When the count is above zero, `onDiagnostic("warn", "agy started child processes while the isolated scope is active", { descendants: count })` is reported once per connection. The isolated scope (`--gemini-dir` fresh dir) expects zero descendants; `scripts/measure-acp-processes.mjs` reports `agy acp` process and descendant counts for live verification.

Concurrent `agy acp` children are capped process-global by `ChildRegistry` (`src/plugin/acp/child-registry.ts`). The registry holds a FIFO queue of pending acquirers and an `active` counter; `acquire()` grants a slot immediately when under the limit and otherwise queues the request (never failed fast), `release()` frees exactly one granted slot and is idempotent, and `setLimit()` lowers the limit for future acquisitions without revoking active slots. The module-global `childRegistry` defaults to limit 4 (`acp_max_concurrent_children`). `src/v2.ts` calls `childRegistry.setLimit(acpConfig.acp_max_concurrent_children)` during setup and passes the value into `AcpTransportConfig.maxConcurrentChildren`. Each `AcpTransport` acquires a slot before spawning its `agy acp` child and releases it on every exit path — spawn failure, dispose, idle close, and unexpected child exit — so the queue can never deadlock and no orphan children accumulate.

### ACP session-map and permission hardening (spec 7.1.1)

The ACP core adopts four hardening invariants from design spec section 7.1.1; none of them relaxes section 7.1 and none forwards OpenCode tool definitions to agy.

- **Commit-only-on-success session mapping.** The `AcpSessionMap` records content as delivered to an agy session only after the corresponding `session/prompt` settled successfully. The establishment paths (`forkAndContinue`, `replayFresh`, and the respawned `session/load` replay) commit only the delivered prefix; the current user message advances only in `commitTurn` on prompt success. Any prompt failure leaves the mapping unchanged or invalidated, never advanced, so a failed prompt is re-sent on the next turn (`commitFresh` in `src/plugin/acp/session-map.ts` records exactly the contents it is given; `commitTurn` in `src/plugin/acp/runtime.ts` commits establishment paths on success).

- **Single-use permission replies.** `selectPermissionOption` (`src/plugin/acp/permission-map.ts`) answers `session/request_permission` only with `allow_once` or `reject_once`; `allow_always` and `reject_always` are never selected. A decision with no matching single-use option resolves to cancellation.

- **Approval target binding.** While a permission request is pending for an agy session, a `tool_call`/`tool_call_update` for that session whose normalized target (kind, name, locations, rawInput, diffs) diverges from the pending request's target fails closed: the permission is answered `cancelled` and the tool update is dropped so no unapproved work is narrated (`normalizeToolTarget`/`targetsEqual` and the pending-permission guard in `src/plugin/acp/runtime.ts`).

- **Connection caps.** `AcpConnection.spawn` (`src/plugin/acp/connection.ts`) bounds the initialize handshake with an abortable 60-second cap (`AbortSignal.timeout` raced with the handshake; on timeout the child is killed and a clear setup-timeout error is thrown) and treats a single ndjson line larger than 16 MB as a fatal protocol violation (child killed, all pending requests rejected). The existing early-child-error race and `acp_min_version` gate are preserved.

- **Bounded handoff.** A replay or fresh-establishment prompt is bounded to a 32,000-byte budget with newest-message preservation and UTF-8-safe trimming that never splits a surrogate pair, reserving a 16,000-character carve-out for compaction checkpoints (the checkpoint format arrives later; only the constant is reserved). `boundedPrefixBlocks()`/`utf8TrimToBytes()` in `src/plugin/acp/session-map.ts` walk the transcript prefix newest-to-oldest, keep whole blocks that fit, trim the boundary block to the remaining bytes, and drop the oldest overflow; `planTurn` applies it to `replayFresh.prefixBlocks` (`BOUNDED_HANDOFF_BUDGET_BYTES = 32_000`, `CHECKPOINT_CARVE_OUT_CHARS = 16_000`).

- **Verified per-model windows.** `usage_update` carries context occupancy (`used`, `size`) against the model window, not token counters (token counters come from the turn result). Observed occupancy is recorded against the model window and persisted under per-model storage keys (`acp/verified-window/<namespace>/<modelId>` via `src/plugin/acp/verified-window.ts`) so concurrent sessions for different models never clobber each other; `AcpRuntime.recordVerifiedWindow()` merges peaks (max used/size) and `ProfileRuntimeManager` wires a per-profile store. Verified windows refine alignment inputs only; the advertised catalog window is never sourced from `usage_update` (S3).

- **Turn-attribution gating.** A `usage_update` is attributed to a turn only after that turn's `session/prompt` frame was written (`SseSynthesizer.markPromptWritten()`, wired in `src/plugin/acp/transport.ts` after `startTurn` resolves) and the turn produced output (text, reasoning, or tool call). `usage_update` arriving before the prompt is written, or after the prompt but before any output, is dropped; setup/resume notifications are never attributed. The attributed peak occupancy is reported through `onVerifiedWindow` to the runtime's per-model store on `onTurnDone`.

## Settings service and dashboard RPC (`src/plugin/settings-service.ts`, `src/plugin/dashboard-rpc.ts`)

The dashboard layer exposes configuration and profile operations through an RPC surface so the dashboard can operate without importing native account modules.

`src/plugin/settings-service.ts` provides `SettingsService`, a stateless service that re-reads configuration through `loadConfigState` on every call:

- `list()` returns every registry key with its effective value, default, provenance (`default`/`user`/`project`), source path, validation state (`valid`/`invalid-fallback`), channel, applies, editable flag, risk tier, description, and any project override shown read-only with its source path.
- `save({ updates, confirmRisky })` validates keys against the registry and the compaction parser, rejects unknown and non-editable keys, requires `confirmRisky: true` for `acp_auto_approve: true` or `acp_permission_fallback: "allow"` (returning `confirmation-required` naming those keys), writes user config only through `writeUserConfig`, preserves unknown keys, drops obsolete keys, and calls `markRestartPending` for changed spawn-time keys.
- `migrate()` performs the same backed-up rewrite with no setting change (`reason: "explicit-migration"`), refuses invalid-JSON user config, and never writes the project file.

`src/plugin/dashboard-rpc.ts` defines `AntigravityDashboardRpc` (`id: "antigravity.dashboard"`) with Zod-validated input/output for `status`, `profiles`, `profileCreate`, `profileSelect`, `profileSetDefault`, `profileDelete`, `profileRetryAfterReview`, `profileLogin`, `profileLoginStatus`, `quotaGet`, `settingsList`, `settingsSave`, `migrate`, and `doctor`. Every method routes to its backing service (`ProfileService`, `ProfileRequestRouter`, `ProfileHealthService`, `QuotaService`, `AgyAuthService`, `SettingsService`, `getDoctorReport`) with parsed input. Router refusals (`replay-required`, `profile-not-found`) pass through unchanged; confirmation passes through; outputs never include tokens, raw login identity, or backup contents. `registerDashboardRpc(ctx, services)` wires it into `src/v2.ts` setup and disposes it on plugin disposal.

`profileLogin` runs the adopted L1 interactive flow (spec 7.1.1): `agy login --no-browser` under the profile environment with bounded 64 KB output capture, sign-in URL extraction, pasted-code completion, and `agy login --status` verification before the profile is committed; an uncommitted plugin-owned profile directory is removed on failure or cancel, and the exact manual `HOME="<quoted path>" agy login --no-browser` command remains the degraded fallback. The authorization code (plus newline) is written to stdin only when a code is provided, and stdin EOF is always delivered (`child.stdin.end()`), so a no-code login exits through agy's own exit instead of hanging until the completion timeout.

## V2 Provider Registration (`src/v2.ts`)

### `antigravity-acp` provider

`src/v2.ts` registers a second provider, `antigravity-acp`, alongside the existing `google` Antigravity OAuth provider. It is registered in `AntigravityV2Plugin.setup()` with:

- **`ctx.provider.transform`**: Adds the `antigravity-acp` provider record with models from `groupAcpModelFamilies(mergeCatalog(storageCache, undefined))` — the static 20-model fallback at registration. Each family model (two or more published tiers) is registered once per base ID via `Model.Info.default(acpProviderID, modelId)` with the tier label stripped from its name, a `variants` array of one `{ id, settings }` per tier from `acpVariantSettings`, and the `limit` derived from the model's compaction plan rather than a native definition: `src/plugin/acp/model-windows.ts` owns the ACP base context windows (Gemini 4: `{ context: 1048576, output: 262144 }`; Claude 5.5: `{ context: 200000, output: 64000 }`) without native account definitions, and `src/plugin/acp/model-limits.ts` re-exports `acpModelLimits(modelId, plan)`, which advertises `plan.advertisedWindow` as the context limit and the base window's output. `src/plugin/compaction/alignment.ts` derives one plan per model from `deriveCompactionPlan(modelWindow, overrideText)`: the validated `acp_auto_compact_override` (integer `50%`–`95%` or an absolute token count ≥ `128K`) sets `envValue` (`AGY_CLI_AUTO_COMPACT_OVERRIDE`, applied only through the profile stack spawn environment, never process-wide) and `advertisedWindow`; with no effective override the plan follows the measured agy default threshold (`891289` tokens, 85% of the 1M window) minus a `65536`-token safety margin, guaranteeing `triggerTokens <= advertisedWindow <= modelWindow`. Soft compaction failures returned as assistant text (e.g. `maxMessageTokens must be positive, got 0`) are detected by `src/plugin/compaction/soft-errors.ts` and rejected as agy/plugin errors instead of being synthesized as model text. IDs without a tier family pass through unchanged with no `variants`, exactly as before. When `acpTransport.getFlags()` reports `tosDisabled` or `verificationRequired`, ACP models are marked `enabled: false` (same exclusion mechanism used for flagged wire accounts).
- **Variant registration contract**: the advertised model id is the family base id, never a tiered wire id; `Model.Info.variants` lists one entry per published tier (`id` is the bare tier name, `settings` rides `thinkingLevel` for all tiers except `xhigh`, which rides the `XHIGH_TIER_BUDGET` numeric sentinel with `includeThoughts: true`). The registration is verified by `src/v2.test.ts` ("registers the static ACP catalog models when the agy CLI is available", "registers the ACP models with the native limits", "registers antigravity-acp provider with static catalog models") and `src/plugin/acp/model-families.test.ts` ("acpRepresentativeWireId").
- **`ctx.model.transform`**: Sets `enabled` on each ACP model from the current transport flags, so flagged providers are excluded from selection after registration.
- **`ctx.aisdk.hook("sdk", ..., { providerID: "antigravity-acp" })`**: For owned models, replaces `event.sdk` with `createGoogleGenerativeAI({ ...event.options, fetch: (input, init) => acpTransport.fetch(input, init), apiKey: "antigravity-acp-oauth", baseURL: "https://antigravity-acp.invalid/v1beta" })`. The dummy `baseURL` is never contacted — the synthetic `fetch` never performs network I/O; every request is handled by `AcpTransport.fetch`.
- **Permission fit**: The `PermissionGateway` port (`src/plugin/acp/host/opencode-permission-gateway.ts`) bridges `session/request_permission` to `ctx.permission.assert` via `mapPermissionRequest` and `selectPermissionOption`, answering with the ACP schema shape (`selected`/`cancelled`); the flat `{ "optionId" }` shape is a defect and is never sent. `src/v2.ts` builds the gateway from `ctx.permission.assert` and passes it to the transport, so OpenCode's allow/ask/deny rules decide agy tool calls. Interactive approval through `PermissionDomain.reply` remains a non-goal for v1 because its `sessionID`/`requestID` signature cannot be bridged without synthesizing a session/request context. The wire path's account rotation and enforcement machinery are untouched.
- **Catalog refresh**: Deferred until the first ACP model request (the provider-scoped `aisdk` hook), never at plugin boot: spawning `agy acp` at setup made every booted location spawn one agy process (each dragging in its own MCP server tree), which dominated OpenCode's startup cost. Before any model is advertised, `probeAgentPresence` (in `src/plugin/acp/agent-presence.ts`) resolves `agy_path` on `PATH`, runs `agy --version` at most once per process (cached under resolved path + mtime, so an install or upgrade invalidates it), and gates the catalog on the result. A bare command name is resolved by splitting `PATH` on the platform **delimiter** (`:` on POSIX), not the path separator; splitting on the separator makes an installed CLI look absent and hides every ACP model. When `agy` is missing or below `acp_min_version`, the `antigravity-acp` provider is registered with no models and one line names the missing command or the minimum vs. observed version, so the model list stays clean without errors; when available, the static catalog is registered as today. Requests trigger at most one background discovery attempt per process; discovered models from `conn.newSession()` are written to plugin storage under `acp-model-catalog` so the next registration uses discovered models instead of the static fallback. Accounts flagged TOS-disabled or verification-required keep their models registered but disabled.
- **Session disposal**: Subscribes to `ctx.event` for `session.deleted` and `session.archived` events; for each, calls `acpRuntime.forgetSession(sessionID)` to remove the persisted record and in-memory entry, and `formGateway.cancelAll(sessionID)` to cancel pending forms, so agy-side state is not leaked across deleted or archived OpenCode sessions.
- **Credential seam**: The `CredentialSource` port (`src/plugin/acp/ports.ts`) is wired from the agy account state and `describe()` is invoked once per process; its result is used only for a debug diagnostic naming the active account label. No credential value is logged or persisted, preserving the current single-account behaviour while keeping the multi-account seam in place.
- **Dispose**: `acpTransport.dispose()` is called in the plugin cleanup path alongside the existing `transport.dispose()`.

The `acp-model-catalog` storage key is distinct from the existing `model-catalog` key used by the Google OAuth provider.

#### Measuring the ACP process footprint

`scripts/measure-acp-processes.mjs` captures the ACP process baseline by walking `/proc`: it reports the number of `agy acp` processes, the number of descendants of those processes, and the PSS (proportional set size) plus process count of the `opencode serve` tree. It is Node built-ins only, reads nothing from the plugin, and always exits 0 (a measurement, not a gate).

```bash
node scripts/measure-acp-processes.mjs
node scripts/measure-acp-processes.mjs --json
```

- `agy acp processes`: count of `agy acp` children (agy binary with an `acp` argument). At rest this is typically 0; during an ACP request it rises to one per active antigravity-acp location, each dragging in its MCP server tree.
- `descendants of agy acp processes`: transitive descendant count of those `agy acp` roots (MCP servers and their children).
- `opencode serve tree PSS` / `opencode serve tree process count`: summed PSS and total process count of the `opencode serve` root and all its descendants, in MB. At rest this measures OpenCode's baseline footprint; comparing against a loaded ACP turn quantifies the child-process cost the hardening targets.

**Process footprint acceptance criteria** (verified with `scripts/measure-acp-processes.mjs`): zero ACP children at rest, at most one ACP child with zero descendants during a request, and process-tree PSS below 2 GB.

`--json` emits the same fields as a JSON object so two runs can be diffed.

---

## Key Functions Reference

### `request.ts`

| Function | Purpose |
|----------|---------|
| `prepareAntigravityRequest()` | Main request transformation; applies `native_envelope` request shaping when opted in |
| `sanitizeCompetingClientFingerprints()` | Strips competing-client fingerprints from system instruction, tool descriptions, and contents text |
| `toNativeWireSessionId()` | Deterministic negative int64 wire session id from sha256(signatureSessionKey), used when native_envelope is on |
| `buildNativeRequestId()` | `agent/<clientInstanceId>/<ts>/<trajectoryId>/<step>` native request id, used when native_envelope is on |
| `compactSystemInstruction()` | Rebuilds systemInstruction.parts as [identity, truncatedRest] when compact_system_prompt is on, preserving the Antigravity identity and truncating the rest at the last newline with an explicit marker |
| `transformAntigravityResponse()` | SSE streaming, format conversion |
| `ensureThinkingBeforeToolUseInContents()` | Inject cached thinking |
| `createStreamingTransformer()` | Real-time SSE processing |

### `request-helpers.ts`

| Function | Purpose |
|----------|---------|
| `deepFilterThinkingBlocks()` | Recursive thinking block removal |
| `cleanJSONSchemaForAntigravity()` | Schema sanitization |
| `transformThinkingParts()` | `thought` → `reasoning` format |

### `thinking-recovery.ts`

| Function | Purpose |
|----------|---------|
| `analyzeConversationState()` | Detect turn boundaries, tool loops |
| `needsThinkingRecovery()` | Check if recovery needed |
| `closeToolLoopForThinking()` | Inject synthetic messages |

### `recovery.ts`

| Function | Purpose |
|----------|---------|
| `handleSessionRecovery()` | Main recovery orchestration |
| `createSessionRecoveryHook()` | Hook factory for plugin |

---

## Debugging

### Enable Logging

```bash
export OPENCODE_ANTIGRAVITY_DEBUG=2      # Verbose file logs
export OPENCODE_ANTIGRAVITY_DEBUG_TUI=1  # TUI log panel output
```

### Log Location

`~/.config/opencode/antigravity-logs/`

### What To Check

1. Is `isClaudeModel` true for Claude models?
2. Are thinking blocks being stripped?
3. Are tool schemas being cleaned?
4. Is session recovery triggering?

---

## Module Export Surface

The published package surface is small and deliberate: `index.ts` exposes the V2 plugin, the legacy server plugin under both `AntigravityCLIOAuthPlugin` and its historical alias `GoogleOAuthPlugin`, the OAuth helpers, and their types; `tui.ts` exposes the TUI plugin as both a named export and the default export the host imports. Everything else is module-scoped.

Internal modules export only what another module actually imports. Helpers that exist for one module stay private to it, barrel files re-export only what their consumers use, and types that appear in an exported declaration are either exported with that declaration or written structurally so declaration emit can name them. The dead-code gate (`npx knip`) enforces this: `python3 scripts/verify_pipeline.py` runs it in blocking mode, so an unused export fails full verification. The two narrow exceptions and their rationale live in `CODING_STANDARDS.md` under "Dead-Code Gate Rationale".

---

## Troubleshooting

| Error | Cause | Solution |
|-------|-------|----------|
| `invalid signature` | Corrupted thinking block | Update plugin (strips all thinking) |
| `Unknown field: const` | Schema uses `const` | Plugin auto-converts to `enum` |
| `tool_use without tool_result` | Interrupted execution | Session recovery injects results |
| `Expected thinking but found text` | Turn started without thinking | Thinking recovery closes turn |
| `429 Too Many Requests` | Rate limited | Plugin auto-rotates accounts |

---

## See Also

- [ANTIGRAVITY_API_SPEC.md](./ANTIGRAVITY_API_SPEC.md) - API reference
- [README.md](../README.md) - Installation & usage
