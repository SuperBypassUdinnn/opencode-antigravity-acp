# opencode-antigravity-provider

The domain glossary for opencode-antigravity-provider. It holds the shared
vocabulary used across code, documentation, and discussion to name the same
concepts.

## Language

**ACP (Agent Client Protocol)**: The JSON-RPC protocol between OpenCode and an
external agent runtime; this plugin speaks it to `agy acp` over stdio.
_Avoid_ "the transport protocol" in prose; ACP is the name.

**agy**: Google's official Antigravity CLI binary; owns credentials, the model
loop, and the built-in tools. _Avoid_ "the CLI" or "Antigravity" when the
binary is meant.

**Antigravity**: Google's product surface that `agy` signs in to. _Avoid_ using
it for the binary or for this plugin.

**Account**: A login-created or migrated Antigravity identity stored under
`accounts` in Config v3 with an opaque internal ID (lowercase UUIDv4 for new
accounts, existing slug IDs for migrated accounts) and an isolated home
directory under `<profilesDir>/<storageId>/home` (or `<profilesDir>/builtin/home`
for migrated `system`). Email is used only in memory for display; there is no
saved-account cap, and accounts (including migrated `system` outside
`legacyMode`) can be deleted down to zero. Replaces the user-facing "profile"
concept from Config v2. _Avoid_ storing plaintext email addresses as account IDs.

**Email hash**: The lowercase hexadecimal SHA-256 digest of a normalized account
email (`email.trim().toLowerCase()`), computed by `hashAccountEmail` and stored
in `ctx.storage` under `account/email-hashes` (`{ v: 1, hashes }`). Enables
offline duplicate detection during **Add account...** without persisting
plaintext emails on disk. _Avoid_ writing raw `accountEmail` to config, storage,
or logs.

**Staging home**: The temporary isolated directory
`<profilesDir>/.staging-<stagingID>/home` (mode `0700`) created during
`accountAddStart` to run `agy login --no-browser` without disturbing existing
accounts. On `accountAddComplete`, it is either promoted atomically to
`<profilesDir>/<stagingID>` for a new account, stripped of
`antigravity-oauth-token*` files via atomic `renameSync` into an existing
account home on duplicate email, or deleted without following symlinks on
failure, timeout, or cancellation.

**Profile**: Legacy Config v2 name for an **Account** scope. Retained only in
internal TypeScript module/type identifiers (such as `src/plugin/profiles/` and
`ProfileService`) and legacy storage migration keys (`profile/session-bindings`,
`profile/health`). _Avoid_ "profile" in new user-facing prose, docs, or RPC
names; use **Account**.

**Built-in profile (`system`)**: Legacy Config v2 concept. Under Config v3 with
derived roots (`acp_mcp_scope: "managed"` and empty `acp_gemini_dir`), migrated
`system` is a regular, deletable **Account** backed by
`<profilesDir>/builtin/home` (mode `0700`, v2 owner marker) with pinned
file-token storage and `--gemini-dir <builtinHome>/.gemini`. `legacyMode: true`
remains solely as an internal escape hatch for explicit `acp_gemini_dir`,
non-`managed` `acp_mcp_scope`, or a failed legacy managed-root migration. The
legacy id `"default"` (`RESERVED_LEGACY_PROFILE_ID`) is still aliased to
`"system"` at read time for legacy config, bindings, and health records.

**Profile root**: The derived `<account.home>/.gemini` directory passed via
`--gemini-dir` for derived accounts, isolating per-account credentials,
`conversation_summaries.db`, `aux/`, and hook state while keeping the real user
`HOME` for child shells.

**Home mirror**: Idempotent symlinks created by `ensureHomeMirror` inside each
derived profile root for entries listed in `acp_home_mirror` (default
`config/skills.json` and `config/mcp_config.json`), pointing to the real user
`.gemini` files so edits take effect immediately while credential and state
paths stay deny-listed. Writes by `agy` through a mirrored link modify the
user's original file.

**Shared conversations**: The plugin-managed directory
(`$XDG_STATE_HOME/opencode-antigravity-provider/shared/conversations`) symlinked into
each eligible profile's `<geminiRoot>/antigravity-cli/conversations` so
switching profiles continues the same `agy` session via `session/load` while
credentials, `conversation_summaries.db`, `aux/`, and hook state remain isolated
per profile. _Avoid_ storing credentials or summaries in this directory.

**Drift resync**: Staying on `delta` for the same `agy` session when a forward
turn has minor non-user/model/tool-part serialization drift earlier in the
transcript while the user-turn spine (`isForwardTurnWithIntactUserSpine`) stays
intact, resynchronizing stored fingerprints on commit instead of resetting with
`replayFresh`.

**Bench**: A persisted health state that blocks a profile from serving
requests until an explicit `retry after review`. _Avoid_ "ban" or "disable".

**Auxiliary session**: An isolated agy session for `title`, `generate`, or
fallback/override `compaction` that never executes tools. _Avoid_ "side session".

**Compaction strategy**: The `acp_compaction_strategy` setting controlling
where eligible compaction requests run: `"in-place"` (default) reuses the warm
loaded primary `agy` session with three-layer tool-free gating and automatic
fallback to an isolated auxiliary session; `"aux"` always uses the isolated
auxiliary session. `acp_aux_requests = "skip"` rejects all compaction requests
locally regardless of strategy.

**In-place compaction**: Running an eligible `compaction` turn directly on the
warm loaded primary `agy` session so Gemini prompt caching and internal
tool-output history stay intact. Tracked as `PendingInPlaceCompaction` until
the next primary turn commits a new `<conversation-checkpoint>` or rolls back.
Guarded by `IN_PLACE_NO_TOOLS_NOTE`, deny-all permission/elicitation replies,
and a `tool_call` tripwire.

**Reverse-fork snapshot**: A frozen copy of an active `agy` session captured
via `session/fork` while keeping the original warm session active so Gemini
prompt cache reads are not reset. Used both for revert checkpoints and as the
`preSnapshotID` rollback point before an in-place compaction prompt. _Avoid_
calling the snapshot the active branch.

**Session map**: The plugin-side record binding an OpenCode session to an agy
session and its delivered prefix fingerprints. _Avoid_ "cache" for this
record.

**Tool part**: A transcript record rendering one tool call with name, input,
status, and output. _Avoid_ "tool card" interchangeably in documentation.

**Narration**: The text fallback that renders agy tool calls as `[tool]` lines
when the host lacks display-only tool parts. _Avoid_ "logging" for it.

**MCP mirror**: The copy of OpenCode MCP server configuration passed into agy
sessions. _Avoid_ "bridge" for the mirror; bridge is reserved for a future
tool-exposure path.

**Capability adapter**: An object exposing one read-only capability
(`id`, `toolName`, `description`, `inputSchema`, `execute`) to the tool-exposure
aggregator. _Avoid_ "tool" for the adapter itself; the tool is the MCP surface
the adapter is registered as.

**Aggregator**: The stdio MCP server (`runAggregator`) that registers the
allowlisted capability adapters as MCP tools and answers `tools/call` over
newline-delimited JSON-RPC, converting adapter failures into protocol error
results.

**Bridge entry**: The `AcpMcpServer` descriptor (`buildBridgeEntry`) that points
OpenCode's MCP catalog at the aggregator over stdio with
`ACP_TOOL_EXPOSE_ALLOWLIST` baked into the server environment.

**Tool exposure**: The opt-in MCP-tool bridge (`acp_tool_expose` /
`acp_tool_expose_allowlist`) surfacing OpenCode tools and plugin capabilities as
MCP tools; default off, empty allowlist exposes nothing.

**Mode A**: The dynamic overlay state when the tool-exposure bridge is active
and OpenCode's `subagent` tool is exposed; subagent work routes through
`call_mcp_tool` on `opencode-tools` and the native subagent guard is active.
_Avoid_ using "exposed mode" for it.

**Mode B**: The default overlay state when the bridge is inactive or `subagent`
is not exposed; native `invoke_subagent` is permitted for bounded read-only use
and the native subagent guard is pass-through.

**Policy enforcer**: The shared agy hook bundle under
`<geminiRoot>/config/plugins/policy-enforcer/` plus plugin-written per-gemini-root
state and log (`antigravity-cli/plugin_data/policy-enforcer/`), evaluating
deterministic `PreToolUse` policy; currently the Mode A native subagent guard.

**Native subagent guard**: The policy-enforcer rule controlled by
`acp_native_subagent_guard` and `acp_native_subagent_allowlist` that denies agy
native `invoke_subagent` in every Mode A conversation with remediation to the
bridged `opencode-tools` `subagent` tool, except for an allowlisted mapped
conversation (never inherited by children).

**AISDK LanguageModelV3 path**: The stock upstream OpenCode inference path that
registers `AcpLanguageModelV3` through `ctx.aisdk.hook("language")` (scoped to
`{ providerID: ACP_PROVIDER_ID }`), converting `LanguageModelV3Prompt` into
Gemini contents and streaming ACP turn results as `LanguageModelV3StreamPart`
events. Active on stock upstream OpenCode `2.7.0+` when `acp_tool_display` is
not `"narration"` or the round-trip tool bridge is active; `"narration"` with
the bridge inactive bypasses it entirely for the `http.request` SSE escape
hatch. Coexists with the fork `http.request` Gemini SSE path, which fork hosts
keep unchanged with `ctx.session.toolPart` and direct `ctx.session.tool`.
_Avoid_ "the default path" or "the new adapter" when the path itself is meant;
name the AISDK LanguageModelV3 path.

**History sanitizer**: The unscoped global guard for `anomalyco/opencode#57044`
registered without a `providerID` filter on the `context`, `compaction`,
`title`, and `generate` hooks. When history targets a non-Antigravity provider
or an auxiliary request kind (`compaction`, `title`, `generate`), it converts
Antigravity `providerExecuted: true` tool parts into bounded text summaries
(`[Previous tool: <name>(<brief redacted input <= 120 chars>) -> <status>:
<truncated output <= 300 chars>]`) before handing history to other providers or
auxiliary sessions. The fast path returns immediately when no
`providerExecuted === true` part exists. Foreign provider native tool parts and
regular OpenCode tool calls (`providerExecuted !== true`) are never modified.
_Avoid_ "history cleaner" or "part stripper"; sanitizer is the contract term.

**Round-trip tool bridge**: The stock upstream host-tool execution path
reusing `LocalToolBridgeServer`, `allowlist`, `HARD_DENYLIST`, and
`policy-enforcer` through `RoundTripSessionToolAdapter` (`SessionToolAPI`) and
`RoundTripCoordinator`. Exposed host tools are bridged over suspended loopback
HTTP: `agy` posts to `LocalToolBridgeServer`, the call suspends with
`finishReason: "tool-calls"` while OpenCode executes the host tool natively,
and `tryResume` resolves the suspended promise with the tool result so `agy`
resumes the same ACP turn to `finishReason: "stop"`. Fail-closed anti-deadlock
guarantees cover mid-stream cancel, orphaned round-trips, session deletion,
watchdog timeout, `agy` child failure, HTTP socket timeout, and plugin disposal.
_Avoid_ "MCP mirror" for this path; the mirror passes MCP server configuration
into agy sessions, while the round-trip tool bridge executes exposed OpenCode
host tools.

**Tool display mode (`acp_tool_display`)**: The `acp_tool_display` setting
(`"auto"`, `"native"`, `"narration"`) selecting whether agy tool calls render
as native tool parts (`providerExecuted: true`) via `ctx.session.toolPart` on
fork hosts or `LanguageModelV3` on stock upstream, or as text narration through
`acp_tool_narration`. Distinct from `acp_tool_narration`, which controls
narration verbosity (`summary`/`full`/`off`) only; display mode chooses the
mechanism, narration controls the verbosity. `"narration"` on stock upstream
with the round-trip tool bridge inactive bypasses `LanguageModelV3` completely
and falls back to the `http.request` SSE path.
_Avoid_ conflating `acp_tool_display` with `acp_tool_narration`; they are
separate settings.

**Tier 1 live config reload**: The `LiveConfigRef` zero-cache-miss per-turn
hot-reload of client and policy settings
(`acp_tool_display`, `acp_tool_narration`, `acp_permission_fallback`,
`acp_compaction_strategy`, `acp_thought_level`, `acp_aux_requests`,
`acp_max_concurrent_children`, `acp_revert_*`, `acp_subagent_shadow_sessions`,
`acp_native_*_guard/allowlist`) applied immediately on `SettingsService.save()`
or user/project file mtime change. Tier 1 settings never alter `agy` spawn
flags, MCP tool declarations, or prompt prefixes, so they take effect on the
next turn with zero restart and zero prompt-cache-miss risk. Tier 2/3 settings
mark `restartPending` in `SettingsService` instead.
_Avoid_ "live reload" for Tier 2/3 settings that require a restart.
