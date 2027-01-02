# Compatibility: agy-only OpenCode plugin

This document classifies `opencode-antigravity-provider` against OpenCode host
capabilities, records the measured OpenCode/agy versions tested during
implementation, documents the upstream tool-part anomaly status, and states
the known limits and remote/server deployment posture.

## Measured versions (actual binaries, not guesses)

| Component | Version | How measured |
| --- | --- | --- |
| OpenCode CLI / server | `v2.7.0` | `opencode --version` |
| agy | `1.6.7` | `agy --version` |
| OpenCode plugin host | `@opencode/plugin ^2.7.0` | package.json dependency |
| Zod | `^4.6.7` | package.json dependency |

The plugin loads under OpenCode `v2.7.0` and drives `agy 1.6.7` over ACP.
`agy --version` reports the agy version and `agy login --status` reports
sign-in state in this environment; no credentials are copied or logged by the
plugin.

## Plugin class: runtime provider (ACP)

`opencode-antigravity-provider` is a **runtime provider** in the OpenCode plugin
classification: it provides a model provider (`antigravity-provider`) plus an
external agent runtime (`agy acp`) and its protocol boundary. It is
provider-bound to OpenCode's host contracts (session hooks, SDK hook, model
transform, RPC, tool-part detection) and does not claim universal
provider-neutral compatibility.

| Aspect | Coverage |
| --- | --- |
| Provider registration | `antigravity-provider` only (no native `google` provider) |
| Model hooks | `model.request`, `model.transform` scoped to `antigravity-provider` |
| Context hook | `context` applies the ACP prompt policy |
| HTTP transport hook | `ctx.session.hook("http.request")` short-circuits `@opencode/ai/providers/google` requests through `activeFetch()` |
| Tool-part detection | `ctx.session.toolPart` detected structurally at runtime |
| Tool-execution bridge | `ctx.session.tool.{execute,definitions}` detected structurally at runtime (`detectSessionToolAPI`); absent on stock hosts (fails closed to local capabilities only and Mode B overlay) |
| Native OAuth / `ctx.integration` | Not registered (removed in the agy-only release) |
| `ctx.tool.transform` | Not called (no OpenCode tool definitions forwarded to agy) |

## Tool display: native tool-part preference with narration fallback

The plugin detects a public display-only tool-part capability on the OpenCode
plugin host (tracked upstream by `anomalyco/opencode#73708`) through
`detectToolPartAPI`, which validates the `ctx.session.toolPart` shape and
guards against `__proto__` and non-function capability shapes.

| Host exposes `ctx.session.toolPart` | Active mode | Narration |
| --- | --- | --- |
| Yes (fork host) | Native (display-only tool parts) | Forced off; tool calls render as native parts, excluded from model context |
| No (stock upstream 2.7.0+) | Native tool cards via `ctx.aisdk.hook("language")` `LanguageModelV3` (`providerExecuted: true`); falls back to narration only when `acp_tool_display` is `"narration"` and the round-trip bridge is inactive | Controlled by `acp_tool_narration`: `summary` (default), `full`, `off` |

Native tool parts are preferred automatically whenever detected. On stock
upstream OpenCode `2.7.0+` without `ctx.session.toolPart`, `AcpLanguageModelV3`
renders native tool cards (`providerExecuted: true`, unified diff output for
`edit`, ASCII checklists for `todowrite`) through `ctx.aisdk.hook("language")`;
the escape hatch `acp_tool_display: "narration"` bypasses it and falls back to
text narration controlled by `acp_tool_narration`. Narration is the supported
fallback and upstream availability is not a release prerequisite.

The pure L2 mapping table (`src/plugin/acp/tool-display.ts`) translates agy
tool names and kinds into canonical OpenCode display names and the canonical
input keys the TUI renderers read (PascalCase agy rawInput aliases such as
`Path`, `CommandLine`, and `Content` normalize to `path`, `command`, and
`content`; read/shell/edit/write/grep/glob/webfetch/websearch family,
`invoke_subagent` mapped to the `subagent` card with `manage_subagents`
passthrough, diff extraction, todo status normalization, unmapped-name collision
avoidance). Tool content extraction joins both flat text blocks and agy's
nested `content` blocks for displayed output. It is **display-only**: it never
mutates requests and never forwards OpenCode tool definitions to agy.

## Provider-neutral vs provider-bound vs runtime-provider matrix

| Hook class | Covers semantic prompt/context on ACP? | Covers agy-executed tools? | Notes |
| --- | --- | --- | --- |
| Provider-neutral (prompt/context semantic hooks) | Partial — can mask semantic prompt/context requests on ACP | No | Detected and consumed when present; not implemented by this plugin |
| Provider-bound (transport/tool/shell hooks) | No | No | Do not cover agy-executed tools; agy runs its own loop |
| Runtime provider (this plugin, `agy acp`) | Yes — ACP prompt policy via `context` hook | Yes — agy executes its own tools; OpenCode never forwards tool definitions | Single inference path through `agy acp` |
| Deid engine (`src/plugin/deid/`) | Yes — neutral read path: masks outbound, restores inbound | Yes — agy shim restores tool args and masks tool results | Hybrid: host-free vendored core consumed by the ACP middleware and the agy hooks shim; never writes the vault |

## Upstream anomaly: `anomalyco/opencode#73708`

Status: **OPEN**. No release dependency. The tool-part host API tracked by this
issue is not guaranteed to be present in any OpenCode version, so the plugin
treats native tool parts as an optional enhancement and narration as the
supported fallback. Doctor reports the tool-part mode (`native` vs `narration`)
and the configured narration value so operators can see which is active.

## Dual-path host architecture (stock upstream 2.7.0+ vs fork)

The plugin classifies each OpenCode host at setup by structural feature
detection of `ctx.session.toolPart` and `ctx.session.tool`:

- **Fork hosts** (either `ctx.session.toolPart` or `ctx.session.tool` present):
  stay on the existing fork path unchanged — `ctx.session.hook("http.request")`
  short-circuits to `activeFetch()`, `SseSynthesizer` streams Gemini SSE, and
  tool calls render through `ctx.session.toolPart` native display-only parts
  plus direct `ctx.session.tool` execution. `acp_tool_display` set to
  `"narration"` forces text narration instead; `"auto"` and `"native"` preserve
  native behavior.

- **Stock upstream OpenCode `2.7.0+` hosts** (neither host API present): route
  model requests through `ctx.aisdk.hook("language", ...)` scoped to
  `{ providerID: "antigravity-provider" }`, which attaches `AcpLanguageModelV3`
  (an `@ai-sdk/provider` `LanguageModelV3` adapter) whenever `acp_tool_display`
  is not `"narration"` or the stock round-trip bridge is active.
  `AcpLanguageModelV3` uses the direct structured turn seam
  (`ProfileRequestRouter.resolveTurnStack` + `AcpTransport.startStructuredTurn`)
  so there is no double serialization of prompts. Native tool cards render with
  `providerExecuted: true`, including unified diff output for `edit` calls and
  ASCII checklists for `todowrite`. The escape hatch `acp_tool_display:
  "narration"` bypasses `LanguageModelV3` entirely (when the bridge is
  inactive) and falls back to `http.request` + `SseSynthesizer` text narration.

Cross-cutting on both paths:

- The global unscoped `#57044` history sanitizer runs on `context`,
  `compaction`, `title`, and `generate` hooks and converts Antigravity
  `providerExecuted` tool parts into bounded text summaries before history
  reaches another provider or an auxiliary request.

- Stock host-tool and Code Mode bridging uses `RoundTripSessionToolAdapter`
  (implementing `SessionToolAPI`) backed by `RoundTripCoordinator`. It reuses
  `LocalToolBridgeServer`, `allowlist`, `HARD_DENYLIST`, and `policy-enforcer`,
  unlocking `acp_tool_expose` and the native guards on stock hosts.
  `acp_mcp_transport: "auto"` stays `"native"` for external MCP on stock
  upstream; explicit `"bridge"` runs tools-only in degraded mode. Resources and
  prompts remain unavailable through the bridge on stock hosts.

### Capabilities that remain fork-only

The following capabilities require fork-only host APIs and stay locked on stock
upstream OpenCode `2.7.0+`:

- Structured edit diff metadata (`anomalyco/opencode#70022`).
- Progressive mid-turn token usage updates.
- Zero-round-trip `ctx.session.tool` execution and MCP resources/prompts
  (`ctx.mcp`).
- Interactive question forms (`ctx.session.form`).
- Shadow subagent sessions (`ctx.session.shadow`).
- Live cache-state footer badge (`sessionCacheState`).

## Known limits

- No native provider fallback: once the native path is removed, sessions that
  selected the removed native provider remain in history and fail as a missing
  provider; Doctor warns and points to `antigravity-provider`.
- Old native-provider sessions fail as a missing provider and point to
  `antigravity-provider`; there is no silent fallback to another provider, model, or
  profile.
- No automatic profile failover on quota exhaustion and no silent profile
  switching; benches clear only through explicit `retry after review`.
- Remote/headless server deployment is supported-but-unverified (see the remote
  row below).
- Tool exposure is opt-in and default off: `acp_tool_expose` with a non-empty
  `acp_tool_expose_allowlist` injects a single `opencode-tools` bridge MCP
  server into primary agy sessions. `acp_mcp_transport` (`"auto"` default)
  resolves to `"bridge"` when the host exposes
  `ctx.session.tool.{execute,definitions}` (fork host) and to `"native"` on
  stock upstream OpenCode; explicit `"bridge"` fails closed on hosts without
  `ctx.session.tool`, and `"native"` is the legacy escape hatch. On fork hosts
  the plugin starts a loopback `LocalToolBridgeServer` (`127.0.0.1:0`, bearer
  token) and auto-allows the ACP hop for primary allowlisted non-denylisted
  `opencode-tools` calls so OpenCode's `permission.assert(...)` is the sole
  permission gate; duplicate `call_mcp_tool` cards are suppressed via
  `BridgedCallTracker` (pre-bridge failures remain visible). On stock upstream
  OpenCode hosts lacking `ctx.session.tool`, generic OpenCode tool bridging
  fails closed (no HTTP bridge server, Mode B overlay, Doctor notice), leaving
  only explicitly registered local capabilities eligible; fork-only settings
  (`acp_tool_expose`, `acp_tool_expose_allowlist`, `acp_native_subagent_guard`,
  `acp_native_subagent_allowlist`) are reported locked in the settings UI on
  upstream hosts. Auxiliary sessions
  always receive `[]` MCP servers (`mcp(*)` in the aux deny list) and the
  bridge rejects `isAux: true` calls with 403. An unavailable daemon or bridge
  peer fails closed as an MCP error rather than hanging a turn. In Mode A the
  policy-enforcer `PreToolUse` hook denies agy native `invoke_subagent` by
  default (`acp_native_subagent_guard: true`, per-conversation
  `acp_native_subagent_allowlist` exemptions) and fails open with `{}` and a
  bounded `policy.log` entry on missing/corrupt state.
- Named-profile ACP runtime children keep the real user `HOME` so shell `~` and
  shared caches resolve normally; credential isolation relies on
  `--gemini-dir <profile.home>/.gemini` with
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, verified on agy 1.6.4. Login, status,
  and quota commands keep `HOME=<profile home>`.
- The npm package name is scoped
  (`opencode-antigravity-provider`); the OpenCode plugin id
  remains `opencode-antigravity-provider`, and the two plugins must not be installed
  together (same provider id and command surface).

## Remote / server deployment row

| Deployment element | Server host (`opencode serve`) | Connecting client |
| --- | --- | --- |
| Provider registration | Runs here (`antigravity-provider`) | Not applicable |
| ACP runtimes / agy children | Spawned here; `agy` must be installed and signed in | Not applicable |
| Profile services + health/quota | Runs here; per-user credentials, no pooling | Not applicable |
| Dashboard RPC | Served here; reachable over `--server` | Calls RPC methods (`status`, `profiles`, `settings`, `doctor`, …) |
| TUI panel (`/antigravity`, `/ag`) | Not applicable | Renders here via host dialogs/toasts |
| Requirement on server | `agy` installed and signed in; no desktop session needed | None beyond network reachability |
| Login | Headless: dashboard shows sign-in URL over RPC; user completes on their own device; pasted code verified server-side | N/A |
| Remote evidence | Supported-but-unverified: no localhost two-process `opencode serve` + `--server` simulation completed in this environment | Documented as supported-but-unverified in this release |

Doctor explicitly reports the agy state of the server host (resolved path,
version, reachability) so "agy not found" is attributable to the server host,
not the connecting client. One set of per-user credentials per server
instance; sharing, pooling, or reselling entitlements across multiple users
remains prohibited.

## Acceptance evidence

- `npx vitest run src/tui src/plugin src/v2.test.ts` passes.
- `npm run typecheck` and `npm run build` pass.
- `python3 scripts/verify_pipeline.py --fast` passes.
- `npx tsx script/test-agy-only-e2e.ts` executed (live checks that cannot run
  report `NOT PERFORMED: <blocker>`, never PASS).
