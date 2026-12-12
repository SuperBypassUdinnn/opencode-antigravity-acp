# Antigravity ACP Transport Design (`antigravity-acp`)

- Date: 2026-12-12
- Repository: `opencode-antigravity-auth` (branch `feat/acp-transport`, base `main` @ `3aee842`)
- Target version: 2.4.0
- Status: design spec, awaiting review before implementation planning
- Method: source review of T3 Code / Orca / Herdr, live protocol spike against
  `agy` 1.5.29, grill-me interview with the account owner (12 decisions,
  all settled 2026-12-12)

## 1. Summary

Add a second, opt-in transport to the plugin that delegates the entire Google
client identity to Google's official Antigravity CLI (`agy`). The plugin spawns
`agy acp` (the Agent Client Protocol stdio server built into the official CLI),
translates OpenCode model requests into ACP sessions, and synthesizes Gemini
SSE responses from ACP session updates. On this transport the plugin performs
**zero** requests to Google endpoints: the only client Google observes is the
official binary with its own OAuth login. The existing wire transport
(`generativelanguage.googleapis.com` interception) remains the default and is
unchanged.

The transport is exposed as a separate OpenCode provider, `antigravity-acp`,
with a model catalog sourced live from `agy`. The user opts in per model by
selecting `antigravity-acp/<modelId>` in the model picker.

## 2. Background and motivation

### 2.1 Why a second transport

The wire transport impersonates the first-party Antigravity client at the
Cloud Code endpoint (`daily-cloudcode-pa.googleapis.com/v1internal:*`): forged
Hub User-Agent, transformed envelope, plugin-managed OAuth tokens. The repo's
own risk analysis (`docs/analysis/2026-12-12-account-verification-tos-risk.md`)
documents the resulting enforcement ladder on this machine: 75 license benches,
then 8 identity-verification challenges, then account-level `TOS_VIOLATION`
disables that killed all 27 pooled accounts between 2026-12-08 and 2026-12-11.
The analysis concludes that the account-pool topology, not any single header,
is the dominant risk, and that the durable fix is to stop pooling product
logins.

Upstream issue NoeFabris/opencode-antigravity-auth#634 recommends three
alternatives that avoid the impersonation surface entirely: T3 Code
(`pingdotgg/t3code`), Orca (`stablyai/orca`), and Herdr (`herdrdev/herdr`).
Source review (2026-12-12) verified their integration shapes:

| Project | Integration | Auth | Touches Gemini wire API |
| --- | --- | --- | --- |
| T3 Code | spawns official `agy`, speaks ACP (`effect-acp`) | agy's own Google sign-in, Gemini API key, Vertex/ADC | 0 hits |
| Orca | spawns `agy acp` per host, ACP dialect layer | `agy acp --login` relay; per-account `--gemini-dir` homes | 2 hits, only to validate a pasted API key |
| Herdr | runs real `agy` in a terminal pane, screen-scrapes TUI state | agy's own login | 0 hits |

T3 and Orca prove the pattern this spec adopts: delegate the client identity
to the official binary over ACP. Herdr's screen-scraping pattern is not
applicable to a plugin that needs structured model access.

### 2.2 Spike evidence (agy 1.5.29, 2026-12-12)

Probes in `~/.local/state/opencode-work/agy-acp-spike/` (scripts `probe-acp.mjs`,
`probe-prompt.mjs`, `probe-e2e.mjs`; report:
`~/.local/state/opencode-report/agy-acp-spike/SPIKE-REPORT.md`). Full findings:

- `agy acp` is a newline-delimited JSON-RPC 2.0 stdio server (ACP protocol
  version 1).
- `initialize` returns agentCapabilities: `loadSession`, promptCapabilities
  `image`/`audio`/`embeddedContext`, sessionCapabilities
  `resume`/`close`/`load`/`list`/`additionalDirectories`/`fork`, mcpCapabilities
  `http`, auth `logout`, and `_meta.antigravity` with `tier`,
  `systemPrompt.append`, `autoReview`.
- `session/new` works without prior auth and returns the full model catalog
  (Gemini 4 Neon/Carbon/Hydrogen at low/medium/high/xhigh, three Orchestrator
  variants, Claude Opus 5.5 and Sonnet 5.5 at low/medium/high), execution
  modes (default/accept-edits/auto/plan), and config options including
  `thought_level`.
- A text turn streams `agent_message_chunk` deltas plus `usage_update`
  notifications; the turn result carries full token usage (input, output,
  thought, cached read/write tokens) and `stopReason`.
- Tool execution: `tool_call`/`tool_call_update` notifications carry
  `rawInput` with a PascalCase `CommandLine` field (the same quirk T3's
  schema handles). The server sends a server-to-client request
  `session/request_permission` with options such as
  `{optionId: "allow", kind: "allow_once"}` and
  `{optionId: "deny", kind: "reject_once"}`; answering with an `optionId`
  executes or rejects the tool call.
- `session/load` replays the full conversation as notifications (resume path).
- `session/fork` accepts `{sessionId, cwd}` and returns a new `sessionId` with
  the model catalog: native branch semantics exist. Truncate-point control
  (fork excluding the last turn) is unverified.
- A TOS-disabled account surfaces its disable **in-band**: the official client
  receives the disable notice as plain text inside `agent_message_chunk` with
  an appeal URL, and the turn ends `end_turn`. Account-state classification
  must therefore parse message text, not just error codes (this matches
  Orca's dialect design).
- agy scans host customizations: `available_commands_update` streams slash
  commands including user skills from this machine.

### 2.3 Plugin integration facts

- The plugin already exposes models through `ctx.provider.transform` /
  `ctx.model.transform` and injects a per-model fetch via
  `ctx.aisdk.hook("sdk")` (`src/v2.ts:743-757`); interception is scoped by
  `ownsModel(event.model.id)`, so a synthetic fetch for new model ids requires
  no HTTP listener and does not touch the existing wire path.
- The v2 plugin API surface includes `permission`, `session`, `tool`,
  `command`, and `event` domains in addition to the domains already used.
- Plugin config is declared in Zod (`src/plugin/config/schema.ts`) and loaded
  from `~/.config/opencode/antigravity.json` and `.opencode/antigravity.json`
  (`src/plugin/config/loader.ts`).

## 3. Decision log

All decisions were settled with the account owner during the grill-me
interview (2026-12-12). Recorded here with their rationale.

| # | Decision | Choice | Rationale |
| --- | --- | --- | --- |
| D1 | Transport positioning | Opt-in parallel transport | Wire path stays default and unchanged; the user picks the transport by picking a model. Preserves the merged v2.2/v2.3 work. |
| D2 | agy acquisition | PATH-only | The machine already runs agy 1.5.29; a managed runtime download (~1.25 GiB, platform matrix) is deferred. |
| D3 | Tool execution | agy executes its own tools; permissions relayed to OpenCode approval | The pattern T3/Orca use; the honest shape of the delegation. OpenCode tools are not used on this path. |
| D4 | Session mapping | Append-only deltas for normal turns; `session/fork` (probe-verified) for regenerate/fork with new-session+prefix-replay fallback | Fork is proven native; truncate-point semantics are not, so the fallback is mandatory. |
| D5 | Model namespace | Separate provider `antigravity-acp` | Total isolation from wire models and their account state; the user selects the transport by selecting a model. |
| D6 | Dialect actions | Fail the turn with a clear message and persist an account flag | Reuses the existing risk taxonomy (`verificationRequired`, TOS bench); keeps broken accounts out of selection until a manual re-probe. |
| D7 | System prompt | Append OpenCode's system prompt via `_meta.antigravity.systemPrompt.append` | Keeps repo/agent instructions working; agy keeps its base identity. Requires a one-time validation probe during implementation. |
| D8 | Tool activity display | Compact text narration lines in the chat stream | Tool cards native to OpenCode are impossible on synthesized SSE; narration shows what agy executes without faking structure. |
| D9 | Sandbox | Off by default; `acp_sandbox` config opt-in | Default matches running agy manually; the permission relay remains the main gate. |
| D10 | Auth UX | Turn fails with instructions to run `agy login` | Simplest v1; an in-plugin login relay (Orca-style) is an optional follow-up, not v1. |
| D11 | Process topology | Lazy singleton `agy acp` child, sessions multiplexed over one stdio connection, idle shutdown, crash restart | One ACP connection carries many sessions; lowest latency and resource use; per-session processes waste startup time. |
| D12 | Multi-account | No rotation, no automated switching (non-goal). Manual account switching at the agy level is compatible; the plugin detects account identity changes and rebuilds session state. | The account owner's stated requirement ("no multi-account rotation needed"). Manual switching guidance: small N, per-account homes, keep the Pro account out of the cycle. |

## 4. Goals and non-goals

### 4.1 Goals

1. Model requests routed to `antigravity-acp/*` run end-to-end through the
   official `agy` CLI over ACP, with zero plugin-originated Google traffic.
2. Streaming parity with the wire path from OpenCode's point of view: text
   deltas, token usage, clear failure messages.
3. Tool calls executed by agy appear as compact narration; permission
   requests surface through OpenCode's approval flow.
4. OpenCode session semantics (resume, regenerate, fork) map onto ACP
   sessions with defined, testable behavior.
5. Account-state problems (TOS disable, verification required, quota
   exhaustion, logged-out state) fail the turn with actionable messages and
   are persisted so broken accounts stop being selected.
6. The wire transport and its account machinery remain untouched.

### 4.2 Non-goals (v1)

- Multi-account rotation or any automated account switching. Manual switching
  at the agy level is supported implicitly (see D12 and section 10).
- Managed runtime download of agy (T3-style); the user installs agy on PATH.
- Quota UI backed by agy's local SQLite; in-band `usage_update` suffices.
- In-plugin login relay (`agy acp --login` orchestration).
- Payload hygiene features on this path; they are wire-specific by design.
- The Herdr screen-scraping pattern; not applicable to structured transport.
- Audio prompt content; image content is supported, audio is accepted by agy
  but OpenCode does not produce it.

## 5. Architecture

### 5.1 Component overview

```text
OpenCode (AI SDK, provider "antigravity-acp")
  └─ ctx.aisdk.hook("sdk") injects a synthetic fetch for owned models
       └─ AcpTransport (singleton, lazy child process `agy acp`)
            ├─ AcpConnection        ndjson JSON-RPC 2.0 over stdio
            ├─ SessionMap           openCodeSessionKey -> agy sessionId + delta index
            ├─ AcpDialect           notice classification, quirk mapping
            └─ SseSynthesizer       ACP session/update -> Gemini SSE chunks
```

New code lives under `src/plugin/acp/` (transport, session map, dialect,
synthesizer, catalog) with registration in `src/v2.ts` next to the existing
provider/model/aisdk wiring. No changes to `src/plugin.ts` request
transformation or any wire-path module.

### 5.2 Model and provider surface

- Register provider `antigravity-acp` via `ctx.provider.transform`; models
  are exposed with ids equal to agy's `modelId` values
  (for example `antigravity-acp/gemini-4-neon-high`). agy already encodes
  thinking level in its model ids, so no separate variant mapping is needed.
- Catalog: dynamic, from the first successful `session/new` (or
  `session/load`) response, cached in plugin storage under a new key; static
  fallback list in `src/plugin/acp/catalog.ts` matching the probe-observed
  20 models, used when agy is unreachable at registration time.
- Model availability does NOT depend on wire accounts, account flags, or
  wire quota state. Catalog refresh happens when the transport spawns or
  restarts, not on wire quota sweeps.
- The synthetic fetch returns responses in Gemini
  `streamGenerateContent?alt=sse` shape so OpenCode's Google provider driver
  consumes them unchanged.

### 5.3 AcpTransport and process lifecycle

- One child `agy acp` per OpenCode instance, spawned lazily on the first
  ACP-model request with args: `--gemini-dir` untouched (agy default home),
  plus `--sandbox` when `acp_sandbox` is true. Environment inherits
  `AGY_CLI_DISABLE_AUTO_UPDATE=true` (version drift is handled by the pin
  below, not by silent auto-update mid-session).
- Multiplexing: all OpenCode sessions share the connection; requests are
  correlated by ACP request id; notifications are routed by `sessionId`.
- Idle shutdown: if no active turn and no open session for `acp_idle_ms`
  (default 600000), the child is killed and the connection marked dormant;
  the next request respawns it and rebuilds session state via
  `session/load` (5.4).
- Crash handling: child exit marks all live sessions stale; the next request
  respawns the child, and sessions are recovered with `session/load` where
  possible, else rebuilt as fresh sessions with prefix replay.
- Version gate: read `agy --version` at spawn. Below `acp_min_version`
  (default "1.5.22", the floor T3 documents as required) the turn fails with
  an install/upgrade message and a link to
  `https://antigravity.google/docs/getting-started`. The probe-verified
  version is 1.5.29.

### 5.4 SessionMap and state mapping

- Key: the OpenCode session identifier as seen in the request context.
  Value: agy `sessionId`, the number of history messages already sent, and
  the agy model id selected for that session.
- Normal turns: diff the incoming message list against the sent index and
  send only the new messages as one `session/prompt`. OpenCode histories are
  append-dominant; a shrinking or rewritten tail is treated as a fork
  request (below), never silently re-sent into the live session.
- Regenerate/fork/branch (history rewritten or truncated): call
  `session/fork` on the mapped agy session; remap the OpenCode session to
  the returned new `sessionId` and reconcile the sent index. If fork fails
  or is unavailable, fall back to a fresh `session/new` plus replay of the
  prefix as user/assistant text blocks.
- Resume after idle/crash: `session/load` with the stored agy sessionId
  replays history as notifications; the transport consumes the replay to
  rebuild the sent index, then continues with deltas. If `session/load`
  fails, fall back to fresh session + prefix replay.
- Account identity change (manual switch at the agy level): the dialect
  detects identity changes (section 6.3). On detection, all SessionMap
  entries are invalidated, live sessions are closed, and the next request
  rebuilds state under the new account. Stale sessions are never silently
  continued across an account boundary.
- Session close: when OpenCode disposes a session (event domain), send
  `session/unload`-equivalent close if supported, else drop the mapping and
  let idle shutdown reap the child.

## 6. Request and response translation

### 6.1 Request translation (OpenCode -> ACP)

- System prompt: OpenCode's compiled system prompt is appended to agy's own
  instruction via the `_meta.antigravity.systemPrompt.append` mechanism
  (capability verified in `initialize`). D7. A one-time validation probe
  during implementation confirms the exact parameter shape on 1.5.29; if the
  append path rejects the payload, the transport degrades to agy's own
  prompt and logs a clear one-time warning.
- New user/assistant messages: text blocks map to ACP
  `{type: "text", text}` content; image parts map to ACP image content
  blocks (promptCapabilities `image: true`). Assistant history is replayed
  as plain text blocks; thinking parts are skipped.
- Tools: NOT forwarded. agy runs its own tools (D3). OpenCode tool
  declarations in the request are ignored on this path.
- Model selection: the model id after the `antigravity-acp/` prefix selects
  agy's model (session model update or session creation parameter,
  whichever the dialect confirms at implementation time); thinking level is
  already encoded in the id.
- Workspace: the child runs with cwd set to the OpenCode project directory;
  `--add-dir` is not used in v1.

### 6.2 Response synthesis (ACP -> OpenCode SSE)

| ACP event | Synthesized SSE |
| --- | --- |
| `agent_message_chunk` (text) | Gemini SSE text part delta |
| `agent_thought_chunk` | Gemini SSE thought part delta (flagged as thinking) |
| `tool_call` / `tool_call_update` | Compact narration text line, e.g. `[tool] echo agy-spike-ok ... done` (D8). No synthetic tool cards. |
| `session_info_update` | Ignored (agy auto-titles its own session) |
| `usage_update` | Accumulated into the turn's usage metadata |
| Turn result (`stopReason`) | Final SSE chunk with `finishReason` and usage: input/output/thought tokens from the turn result (probe-verified field set) |
| `available_commands_update` | Ignored in v1 (agy slash commands are not OpenCode commands) |

Known reply variance (probe observation): the final agent text of a tool
turn may not arrive as an `agent_message_chunk` before `stopReason`. The
synthesizer must therefore never invent text, and the dialect's
classification must run on all text chunks regardless of position.

### 6.3 Permission relay and dialect

- `session/request_permission` (server-to-client request) is answered from
  OpenCode's approval flow: options are mapped to approve/deny
  (`allow_once` -> approve once, `reject_once` -> deny). If OpenCode denies,
  the tool call is rejected and agy continues its turn; the turn itself does
  not fail.
- Other server-to-client requests (`fs/*`, `terminal/*`) are refused with
  method-not-found; client capabilities are declared false so agy should not
  send them (probe-verified with fs/terminal declared false).
- Notice classification runs on every text chunk and error payload:
  - TOS disable (message contains the disable text and/or appeal URL):
    fail the turn with the notice plus the appeal URL; persist a
    `tosDisabled` flag for the transport and stop model selection until the
    user re-probes manually.
  - Verification required: fail the turn with the notice; persist a
    verification flag with a cooldown, mirroring the wire path's
    `verificationRequired` semantics.
  - Quota exhaustion: fail the turn with a quota message and switch guidance
    (manual account switch is the user's lever, D12).
  - `agy.security.warning` frames: surfaced as a warning narration line.
  - Auth failure (not logged in / session expired): fail with the exact
    remedy: run `agy login` in a terminal, then retry.
- Account identity change detection: when an auth-related failure occurs on
  a previously working transport, or agy reports an account/auth change,
  the dialect invalidates the SessionMap (5.4) and re-reads the account
  identity at the next spawn. This is the hook that makes manual account
  switching safe mid-project.

## 7. Configuration

New keys in `antigravity.json` (Zod schema in `src/plugin/config/schema.ts`,
loaded by the existing loader):

| Key | Type / default | Meaning |
| --- | --- | --- |
| `agy_path` | string, `"agy"` | Binary to spawn; resolved via PATH. |
| `acp_min_version` | string, `"1.5.22"` | Minimum agy version; below it the transport refuses to spawn with an upgrade message. |
| `acp_sandbox` | boolean, `false` | Runs the child with `--sandbox` when true. |
| `acp_idle_ms` | number, `600000` | Idle shutdown timeout for the singleton child. |

Wire-path config keys are untouched. No ACP behavior is controlled by wire
keys and vice versa.

## 8. Error handling and failure modes

| Failure | Detection | Behavior |
| --- | --- | --- |
| agy not on PATH | spawn `ENOENT` | Turn fails: install agy, link to docs, mention `agy_path` config. |
| agy below min version | `--version` gate at spawn | Turn fails with observed vs required version and upgrade link. |
| agy not logged in | auth-classified failure on prompt/session | Turn fails with `agy login` remedy (D10). |
| TOS-disabled account | in-band notice (probe-verified shape) | Turn fails with notice + appeal URL; transport flagged until manual re-probe. |
| Verification challenge | in-band notice | Turn fails; verification flag persisted with cooldown. |
| Quota exhausted | in-band notice | Turn fails with quota message and manual-switch guidance. |
| Child crash mid-turn | process exit during active turn | Turn fails; child marked dead; next request respawns and rebuilds via `session/load`. |
| Fork unavailable/fails | error response to `session/fork` | Fall back to fresh session + prefix replay (D4). |
| `systemPrompt.append` rejected | error on first turn with append payload | One-time degradation to agy's own prompt + warning log; turn retried once without append. |
| ndjson parse error / protocol violation | connection layer | Child killed and respawned; turn fails if it was active. |
| History rewrite detected | delta diff | Treated as fork; never silently re-sent (5.4). |

No retry storms by design: the transport performs no automatic retries of
`session/prompt` on account-state failures. Transient transport errors
(spawn races, stdin backpressure) retry once, then fail the turn.

## 9. Testing strategy

- Sanctioned boundary (consistent with existing controller rulings): a
  scripted fake-agy ACP server (Node script speaking ndjson JSON-RPC over
  stdio, driven by fixtures from the real probe logs) runs in vitest. The
  plugin is tested against the fake for: initialize handshake, catalog
  mapping, delta-send, fork primary + replay fallback, `session/load`
  resume, permission relay (allow and deny), notice classification for all
  five classes, account identity change invalidation, idle shutdown, crash
  restart, and version gate.
- No live Google traffic in tests. Live probes against the real binary
  remain manual spike scripts under
  `~/.local/state/opencode-work/agy-acp-spike/`.
- Wire-path regression: the existing suite (1525 tests) must pass unchanged;
  the ACP work adds tests, it does not modify wire tests.
- E2E: one manual smoke checklist (spawn against real agy, PONG turn, echo
  tool turn with permission, fork turn) documented in the feature log;
  automated E2E stays at the fake-agy boundary.

## 10. Operational guidance (manual account switching)

Manual switching is performed by the user at the agy level (`agy login` /
`agy logout`, or per-account `--gemini-dir` homes). Guidance recorded from
the risk discussion with the account owner:

- Prefer a small number of accounts (2-5). The risk driver is the OAuth
  grant topology (one client, one network, N identities), not headers; low
  N reads as a person with several accounts, high N reconstructs the pool
  shape that Google already enforced on this machine.
- Keep the paid account outside the free-account cycle (separate home).
- Do not automate the switching; the plugin will never switch accounts.
- The plugin-side contract is section 6.3's identity-change detection:
  after a switch, session state rebuilds; nothing stale crosses the
  account boundary.
- Enforcement on this machine arrived about six weeks after provisioning;
  short-term quiet is weak evidence. The wire pool's outcome (27/27
  disabled within four days of the first challenge) remains the empirical
  anchor for what full pooling costs.

## 11. Risks and open items

| Risk | Status | Mitigation |
| --- | --- | --- |
| Fork truncate-point semantics unknown | Open | Fork-first with replay fallback (D4); refine after a healthy-account probe of fork-with-exclusion if agy ever exposes it. |
| Reply-notice variance on tool turns | Probe-observed | Synthesizer never invents text; classification runs on all chunks (6.2). |
| `systemPrompt.append` shape unverified on 1.5.29 | Open, validation probe planned | One-time probe during implementation; graceful degradation defined (8). |
| agy ACP surface drift across versions | Structural | Version gate + capability negotiation + fixtures updated from probe logs when a new agy is adopted. |
| OpenCode plugin `permission` domain fit for relay | To confirm at implementation | The v2 API exposes a permission domain; if its shape cannot express allow/deny for an external request, fall back to narration + deny-by-default with a config escape hatch, recorded as a follow-up. |
| Multi-provider `ctx.provider.transform` coexistence | To confirm at implementation | Facts show provider registration is a plugin-level call; a second provider id is expected to register independently. Verified by the first integration test. |

## 12. References

- Risk analysis: `docs/analysis/2026-12-12-account-verification-tos-risk.md`
- Spike report: `~/.local/state/opencode-report/agy-acp-spike/SPIKE-REPORT.md`
- Probe scripts and logs: `~/.local/state/opencode-work/agy-acp-spike/`
- T3 Code Antigravity sources: `pingdotgg/t3code`
  `apps/server/src/provider/` (provider, ACP protocol, auth support, usage
  reader, CLI release manifest), fetched 2026-12-12
- Orca Antigravity sources: `stablyai/orca` `src/main/antigravity/`,
  `src/main/acp/acp-dialects/antigravity-dialect.ts`, fetched 2026-12-12
- Upstream issue: NoeFabris/opencode-antigravity-auth#634 (alternatives
  recommendation and ACP hypothesis)



