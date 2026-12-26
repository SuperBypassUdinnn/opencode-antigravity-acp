# Compatibility: agy-only OpenCode plugin

This document classifies `opencode-antigravity-acp` against OpenCode host
capabilities, records the measured OpenCode/agy versions tested during
implementation, documents the upstream tool-part anomaly status, and states
the known limits and remote/server deployment posture.

## Measured versions (actual binaries, not guesses)

| Component | Version | How measured |
| --- | --- | --- |
| OpenCode CLI / server | `v2.6.6` | `opencode --version` |
| agy | `1.6.0` | `agy --version` |
| OpenCode plugin host | `@opencode/plugin ^2.1.2` | package.json dependency |
| Zod | `^4.6.7` | package.json dependency |

The plugin loads under OpenCode `v2.6.6` and drives `agy 1.6.0` over ACP.
`agy --login --status` reports a signed-in Google OAuth account at real HOME
in this environment; no credentials are copied or logged by the plugin.

## Plugin class: runtime provider (ACP)

`opencode-antigravity-acp` is a **runtime provider** in the OpenCode plugin
classification: it provides a model provider (`antigravity-acp`) plus an
external agent runtime (`agy acp`) and its protocol boundary. It is
provider-bound to OpenCode's host contracts (session hooks, SDK hook, model
transform, RPC, tool-part detection) and does not claim universal
provider-neutral compatibility.

| Aspect | Coverage |
| --- | --- |
| Provider registration | `antigravity-acp` only (no native `google` provider) |
| Model hooks | `model.request`, `model.transform` scoped to `antigravity-acp` |
| Context hook | `context` applies the ACP prompt policy |
| SDK hook | `ctx.aisdk.hook("sdk")` routes through the ACP transport fetch |
| Tool-part detection | `ctx.session.toolPart` detected structurally at runtime |
| Native OAuth / `ctx.integration` | Not registered (removed in the agy-only release) |
| `ctx.tool.transform` | Not called (no OpenCode tool definitions forwarded to agy) |

## Tool display: native tool-part preference with narration fallback

The plugin detects a public display-only tool-part capability on the OpenCode
plugin host (tracked upstream by `anomalyco/opencode#73708`) through
`detectToolPartAPI`, which validates the `ctx.session.toolPart` shape and
guards against `__proto__` and non-function capability shapes.

| Host exposes `ctx.session.toolPart` | Active mode | Narration |
| --- | --- | --- |
| Yes | Native (display-only tool parts) | Forced off; tool calls render as native parts, excluded from model context |
| No | Narration | Controlled by `acp_tool_narration`: `summary` (default), `full`, `off` |

Native tool parts are preferred automatically whenever detected; narration is
the supported fallback and upstream availability is not a release prerequisite.

The pure L2 mapping table (`src/plugin/acp/tool-display.ts`) translates agy
tool names and kinds into native display names and input fields
(read/shell/edit/write/grep/glob/webfetch/websearch family,
invoke_subagent/manage_subagents passthrough, diff extraction, todo status
normalization, unmapped-name collision avoidance). It is **display-only**:
it never mutates requests and never forwards OpenCode tool definitions to agy.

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

## Known limits

- No native provider fallback: once the native path is removed, sessions that
  selected the removed native provider remain in history and fail as a missing
  provider; Doctor warns and points to `antigravity-acp`.
- Old native-provider sessions fail as a missing provider and point to
  `antigravity-acp`; there is no silent fallback to another provider, model, or
  profile.
- No automatic profile failover on quota exhaustion and no silent profile
  switching; benches clear only through explicit `retry after review`.
- Remote/headless server deployment is supported-but-unverified until spike S9
  evidence exists (see the remote row below).
- The npm package name `opencode-antigravity-acp` is taken by an unrelated
  plugin; any future publish uses a scoped name decided at Task 16, and the two
  plugins must not be installed together.

## Remote / server deployment row

| Deployment element | Server host (`opencode serve`) | Connecting client |
| --- | --- | --- |
| Provider registration | Runs here (`antigravity-acp`) | Not applicable |
| ACP runtimes / agy children | Spawned here; `agy` must be installed and signed in | Not applicable |
| Profile services + health/quota | Runs here; per-user credentials, no pooling | Not applicable |
| Dashboard RPC | Served here; reachable over `--server` | Calls RPC methods (`status`, `profiles`, `settings`, `doctor`, …) |
| TUI panel (`/antigravity`, `/ag`) | Not applicable | Renders here via host dialogs/toasts |
| Requirement on server | `agy` installed and signed in; no desktop session needed | None beyond network reachability |
| Login | Headless: dashboard shows sign-in URL over RPC; user completes on their own device; pasted code verified server-side | N/A |
| S9 evidence | Supported-but-unverified: no localhost two-process `opencode serve` + `--server` simulation completed in this environment | Documented as supported-but-unverified in this release |

Doctor explicitly reports the agy state of the server host (resolved path,
version, reachability) so "agy not found" is attributable to the server host,
not the connecting client. One set of per-user credentials per server
instance; sharing, pooling, or reselling entitlements across multiple users
remains prohibited.

## Acceptance evidence

- `npx vitest run src/tui src/plugin src/v2.test.ts` passes.
- `npm run typecheck` and `npm run build` pass.
- `python3 scripts/verify_pipeline.py --fast` passes.
- `npx tsx script/test-agy-only-e2e.ts` executed; per-criterion results recorded
  in `task-15-report.md` (live checks that cannot run report
  `NOT PERFORMED: <blocker>`, never PASS).
