# Agy ACP Integration Design Spec: Sessions, Permissions, MCP, Thinking, and Questions

- Date: 2026-12-16
- Repository: `opencode-antigravity-auth` (OpenCode plugin; the `antigravity-acp` provider drives the official `agy` CLI over ACP)
- Status: design for review; no code changed yet
- Related:
  - `docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md` (feasibility report, probes 1-28)
  - `docs/superpowers/specs/2026-12-12-antigravity-acp-transport-design.md` (ACP transport that shipped)
  - `docs/superpowers/specs/2026-12-15-acp-tool-execution-design.md` and `docs/analysis/2026-12-15-acp-tool-execution-spike.md` (model fidelity, `acp_auto_approve`)
  - `docs/superpowers/plans/2026-12-14-acp-child-lifecycle-hardening.md` (child lifecycle that shipped)

## 1. Problem

The `antigravity-acp` provider already lets an OpenCode session talk to an `agy` model, but it is a thin chat bridge rather than an integrated backend:

1. **Sessions are not stable.** The transport keys an agy session by model id plus a SHA-256 of the first user content, keeps the map in memory, and never reads `x-opencode-session-id`. A restart, a title request, or a compaction request can therefore start a new agy session, and multi-turn work loses its agy-side context.
2. **Permissions are not bridged.** `session/request_permission` is answered by a static fallback (`acp_permission_fallback`, default `deny`) and never reaches OpenCode's permission rules. Separately, the plugin answers with a flat `{ optionId }` shape that agy treats as a denial (see section 5), so even an explicit allow could not grant execution.
3. **MCP servers are not mirrored.** `session/new` and `session/load` send `mcpServers: []`, so agy models cannot use the MCP servers OpenCode has enabled for the location.
4. **Thinking is emitted in the wrong shape.** `SseSynthesizer` emits `{ thinking }` instead of the Gemini-native `{ text, thought: true }`, and the final usage frame omits `thoughtsTokenCount`, so reasoning is not persisted or accounted for correctly.
5. **Questions fall back to text.** The elicitation capability is not advertised, so agy asks numbered text questions and ends the turn instead of using an OpenCode form.
6. **Prompt overhead is large.** OpenCode appends a full system prompt, including skill and tool guidance that agy cannot use, on top of the ACP prompt. Measured overhead is about 19.6k input tokens per turn.

The user's constraint is that OpenCode remains the only environment they work in and the only conversation store. `agy` is a model backend, not a second UI.

## 2. Goals

1. **Session continuity.** One OpenCode session maps to one agy session for its whole life, persisted across process restarts and restored with `session/load`.
2. **Permission bridge.** Every agy tool request is evaluated by OpenCode's permission rules, and the answer actually grants or denies execution in agy.
3. **MCP mirror.** Each agy session receives the MCP servers enabled for that OpenCode location, with an optional include/exclude filter.
4. **Thinking fidelity.** Reasoning streams as native Gemini thought parts, is stored as OpenCode reasoning, is counted in usage, and is never replayed to agy.
5. **Question bridge.** agy `elicitation/create` maps to an OpenCode form, including single-select, multi-select, and free-text answers, with a clean headless fallback.
6. **Prompt adaptation.** OpenCode guidance that agy cannot use is trimmed, AGENTS.md and environment instructions are kept, and a compact agy overlay describes agy's own tools.
7. **SDD routing.** SDD controller sessions stay on native models; ACP models are workers. The overlay and documentation state this explicitly.
8. **No regression.** The native Antigravity provider, its headers, and its request path remain untouched. Existing ACP tests keep passing.

## 3. Non-goals

- Multi-account rotation and quota pooling. Only a `CredentialSource` seam is introduced.
- agy-native subagents as SDD controllers, and agy subagent history in OpenCode.
- Exposing other OpenCode tools (`subagent`, `skill`, `execute`, internal commands) to agy. Only `question` is bridged.
- A sidecar service, cross-machine access, or several OpenCode clients sharing one runtime.
- MCP health checks, duplicate probing spawns, or changing the MCP list of a running agy session.
- Aggressive system prompt rewriting beyond known OpenCode instruction keys.
- A guarantee that agy emits thought chunks on every turn.
- Retention or cleanup of old agy conversations.
- Redesigning tool-call narration beyond the current text format; this spec only fixes thinking frames.
- Optimising the regenerate/truncate replay path beyond measuring it.

## 4. Confirmed decisions

| # | Decision | Value |
|---|----------|-------|
| D1 | Provider position | `antigravity-acp/*` stays a separate provider; the native Antigravity provider is unchanged. `agy` is not used as a UI. |
| D2 | Release scope | Persistent sessions, permission bridge, MCP mirror, thinking capture plus replay filter, full `elicitation/create` form bridge, and prompt policy. |
| D3 | MCP source | Mirror every enabled OpenCode MCP server per session through `mcpServers`, from a managed gemini-dir with no legacy registry, with an optional allow/deny filter. Slow or unhealthy servers are accepted with a preload warning. |
| D4 | Permission policy | Map agy requests to OpenCode categories (`read`, `edit`, `bash`, `webfetch`, `mcp`) with a generic `acp` fallback; existing OpenCode allow/ask/deny rules decide. |
| D5 | Authentication | One account delegated to `agy login`; an internal credential/account seam is prepared for future multi-account work. |
| D6 | Headless questions | Reject elicitation for non-interactive sessions so agy falls back to a numbered text question and ends the turn. |
| D7 | Thinking | Store reasoning in OpenCode history; never replay it to agy; strip it from outgoing prompts and fingerprints. |
| D8 | Prompt strategy | Trim OpenCode skill and tool guidance that agy cannot use, keep AGENTS.md and environment instructions, add a compact agy tool overlay. |
| D9 | Process topology | One `agy acp` child per OpenCode location, multiplexing sessions; `session/load` on restart; the existing child registry cap stays. |
| D10 | Session persistence | Store `openCodeSessionID -> agySessionID/model/fingerprints` in OpenCode plugin storage; restore with `session/load` and the same `mcpServers`; remove the mapping when the OpenCode session is deleted. |
| D11 | Permission mapping | Explicit table in section 11, including the `acp` fallback for unknown tools. |
| D12 | MCP filtering | `acp_mcp_include` and `acp_mcp_exclude` server-name arrays; empty include means all enabled servers; exclude always wins. |
| D13 | Activation | The provider and its models appear automatically when `agy` is present and meets the minimum version; no child is spawned until an ACP model is used. |
| D14 | SDD routing | SDD controllers run on native models; implementer and reviewer subagents may use `antigravity-acp/*`. |
| D15 | Architecture | Adapter-based ACP runtime: protocol layer plus runtime orchestrator behind narrow ports, host adapters under `src/plugin/acp/host/`. |
| D16 | Permission response | Use the ACP schema shape `{ outcome: { outcome: "selected", optionId } }`; the flat `{ optionId }` shape is a defect and is replaced. |
| D17 | Session mode | Never switch agy to `auto` or spawn `--dangerously-skip-permissions` implicitly. The session stays in `default` mode so every tool asks, and `acp_auto_approve` remains the explicit escape hatch. |

## 5. Evidence, including the permission-shape correction

All probes ran on this host with agy 1.5.30 and an eligible account. Logs live under `~/.local/state/opencode-report/agy-opencode-integration/`.

**5.1 Session and MCP facts (probes 1-18).** `session/new` accepts `mcpServers` per session and one child serves several sessions with independent MCP lists; `session/load` restores a session with a new `mcpServers` list; `session/set_model` uses `modelId` and changes the model; `session/set_config_option` uses `configId`; the session mode list is `default`, `accept-edits`, `auto`, `plan`.

**5.2 Permission facts (probes 16, 29-33).**

| Probe | Setup | Result |
|-------|-------|--------|
| 16 | MCP `call_mcp_tool` with flat answer | Permission request answered `allow_once`, tool never reached the MCP server |
| 29 | Modes `default`, `accept-edits`, `auto`; flat answer | `default` and `accept-edits`: `run_command` failed; `auto`: command completed with no permission request |
| 30 | `auto` mode, destructive command; `accept-edits`, file write | `auto`: `rm` completed with zero permission requests; `accept-edits`: `write_file` completed with zero permission requests |
| 31 | `auto` mode, `git reset --hard HEAD~1` in a throwaway repo | Completed with zero permission requests; the repo lost a commit |
| 32 | `default` and `accept-edits`, ACP-spec response shape | `run_command` completed, exit 0, output captured |
| 33 | `default`, `reject_once` and `cancelled` outcomes | Both blocked execution; the tool ended `failed` |

**5.3 Correction.** The earlier conclusion that an ACP permission answer can never grant execution was wrong. The plugin answered `{ "optionId": "..." }`, while the ACP schema requires `{ "outcome": { "outcome": "selected", "optionId": "..." } }` (or `{ "outcome": { "outcome": "cancelled" } }`). agy treats the unrecognised shape as a denial, which matches the ACP rule that an agent must not treat an unrecognised outcome as approval. With the schema shape, `allow_once` grants and `reject_once` denies.

**5.4 Consequences for this design.**

- The permission bridge is viable and is the only mechanism that lets OpenCode gate agy tool calls. The transport must send the schema shape.
- agy must stay in `default` mode. `auto` and `accept-edits` reduce oversight without a user action, and `auto` executes destructive commands without any request, so the runtime never switches mode.
- `acp_auto_approve` stays as an explicit escape hatch for users who want ungated execution. It is not the default path and is not implied by the bridge.
- Current user-facing text is inaccurate: `CHANGELOG.md` and `README.md` state that the ACP answer "never grants internal permission". This change corrects that documentation.

**5.5 Question facts (probes 19-27).** Without an elicitation capability agy emits a pending `ask_question` tool call, a numbered text question, and `end_turn`; the next prompt answers it. With `clientCapabilities.elicitation = { form: {} }` agy sends `elicitation/create` with `requestedSchema`; accept content uses option `const` values, multi-select uses arrays, cancel and decline complete the tool as skipped, and a JSON-RPC error makes agy fall back to the text question.

**5.6 OpenCode host facts (probes 21, 27, 28).** The runtime exposes `ctx.session.form` (`list`, `create`, `get`, `reply`, `cancel`), `ctx.permission.assert`, and `ctx.event.subscribe`. `opencode run` auto-cancels a pending form with `Cancelled a request for input this run cannot answer: ...`. The `context` hook exposes `e.system` as mutable parts with `experimental.instructions: { key, text }` metadata, so trimming can target parts instead of parsing a concatenated prompt.

## 6. Architecture

### 6.1 Layers

The change separates the ACP protocol from the host integration, and keeps the existing streaming code where it belongs.

| Layer | Module | Responsibility |
|-------|--------|----------------|
| Protocol | `src/plugin/acp/connection.ts` | JSON-RPC over stdio, `initialize`, `session/new`, `session/load`, `session/fork`, `session/prompt`, `session/set_model`, update notifications, server requests. Gains `mcpServers` parameters, the `elicitation` capability, and the schema-shaped permission answer. |
| Runtime | `src/plugin/acp/runtime.ts` (new) | Child lifecycle, session map, model resolution, turn planning (delta, load, fork, replay), notice classification, per-session serialisation, calls into the ports. No `@opencode/plugin` import. |
| Entry | `src/plugin/acp/transport.ts` | `fetch` interceptor. Reads the OpenCode session header, parses the Gemini body, delegates to the runtime, synthesises SSE through `SseSynthesizer`. Keeps header handling and stream framing. |
| Ports | `src/plugin/acp/ports.ts` (new) | Interface declarations listed in 6.2. |
| Host adapters | `src/plugin/acp/host/*.ts` (new) | OpenCode implementations of the ports, wired from `v2.ts`. |
| Wiring | `src/v2.ts` | Builds adapters from `ctx`, constructs the runtime, registers hooks scoped to `antigravity-acp`. |

### 6.2 Ports

```ts
export interface SessionIdentity {
  resolve(input: { headers: Headers; modelId: string; body: unknown }): SessionKey
}

export interface SessionStore {
  load(openCodeSessionID: string): Promise<AcpSessionRecord | undefined>
  save(record: AcpSessionRecord): Promise<void>
  delete(openCodeSessionID: string): Promise<void>
}

export interface PermissionGateway {
  request(request: AcpPermissionRequest): Promise<"allow" | "deny" | "cancel">
}

export interface McpCatalog {
  list(): Promise<AcpMcpServer[]>
  signature(servers: AcpMcpServer[]): string
}

export interface FormGateway {
  request(request: AcpElicitationRequest, meta: { openCodeSessionID: string }): Promise<AcpElicitationResult>
  dispose(openCodeSessionID: string): Promise<void>
}

export interface PromptPolicy {
  systemParts(parts: AcpSystemPart[]): AcpSystemPart[]
  filterContents(contents: GeminiContent[]): GeminiContent[]
  fingerprint(contents: GeminiContent[]): string
}

export interface CredentialSource {
  describe(): Promise<{ accountId?: string; label?: string }>
}
```

`SessionKey` is a discriminated union: `{ kind: "primary"; openCodeSessionID }` or `{ kind: "aux"; openCodeSessionID; requestKind }`. `AcpSessionRecord` is the persisted record described in section 7.3. `AcpSystemPart` is `{ text: string; key?: string }`: the host adapter flattens OpenCode's `SystemPart` plus its `experimental.instructions.key` into that shape, so the runtime never imports OpenCode types.

### 6.3 Turn flow

1. OpenCode sends a Gemini-shaped request to the `antigravity-acp` provider with `x-opencode-session-id` and, for non-primary requests, `x-opencode-acp-kind`.
2. `AcpTransport.fetch` parses the model id from the path, parses `body.contents`, and calls `runtime.turn({ key, modelId, contents, stream })`.
3. The runtime resolves the session record, applies the prompt policy (filter reasoning, compute a fingerprint), and decides the transport action:
   - no record: `session/new` with the trimmed system prompt and the MCP list;
   - record with a matching fingerprint prefix: send the delta only;
   - record with a diverged prefix (regenerate or truncate): `session/fork` when the parent mapping exists, otherwise `session/new` plus a visible-transcript replay;
   - record but no live child: `session/load` with the same MCP list.
4. The runtime applies the selected model through `session/set_model`, sends `session/prompt`, and forwards updates to `SseSynthesizer`.
5. Server requests are routed to the adapters: `session/request_permission` to `PermissionGateway`, `elicitation/create` to `FormGateway`, anything else to a method-not-found error.
6. On turn completion the runtime updates the record (agy session id, model, fingerprint history, MCP signature) and persists it. Persistence failure logs a warning and keeps the in-memory state.
7. `SseSynthesizer` emits text, native thought parts, tool narration, and a final usage frame with `thoughtsTokenCount`.

### 6.4 Boundary rules

- `runtime.ts`, `ports.ts`, and `dialect.ts` must not import `@opencode/plugin` or `@opencode/schema`; they operate on the plugin's own ACP types.
- Host adapters are the only modules that touch `ctx`.
- `v2.ts` registers the `context` and `model.request` hooks with `providerID: "antigravity-acp"` so the native provider path is unaffected.
- `AcpTransport` is constructed with a runtime. The previous constructor is replaced, not kept as a second code path.

## 7. Session identity, persistence, and lifecycle

### 7.1 Identity

- Primary key: the `x-opencode-session-id` request header. It must be a non-empty string with the `ses_` prefix; a stricter shape check would risk rejecting valid ids across OpenCode versions.
- Fallbacks, in order: `x-opencode-session`, then a content fingerprint. The fingerprint fallback exists for callers outside OpenCode and is never persisted as a primary key.
- Request kind: the `model.request` hook adds `x-opencode-acp-kind` with `primary`, `title`, `compaction`, or `generate`. Missing header means `primary`.
- Keys:
  - `primary:<openCodeSessionID>` for the agent loop;
  - `aux:<openCodeSessionID>:<kind>` for one-shot requests.
- Aux requests always use a fresh agy session, are not persisted, and never touch the primary record. A title or compaction request therefore cannot pollute the main agy conversation.
- When `x-opencode-parent-session-id` is present and the parent has a record, a fork uses `session/fork` from the parent agy session and then continues with the delta. Otherwise the fork starts as a new session.

### 7.2 Serialisation

Each OpenCode session has a promise queue in the runtime. A primary prompt and an aux request for the same session run in order; different sessions run concurrently on the same child. The queue is keyed by `openCodeSessionID`, not by agy session id, so it also covers the window before a session exists.

### 7.3 Persisted record

Stored through `ctx.storage` (`get`, `set`, `remove`) under `acp/session/<openCodeSessionID>`:

```ts
interface AcpSessionRecord {
  v: 1
  openCodeSessionID: string
  agySessionID: string
  modelID: string
  fingerprints: string[]
  mcpServers: string[]
  mcpSignature: string
  updatedAt: string
}
```

- Written after a successful turn and after `session/new`, `session/load`, and `session/fork`.
- `fingerprints` keeps the ordered hashes of user-visible turns used for delta planning; reasoning parts are filtered before hashing.
- `mcpServers` stores server names only. Environment variables, headers, and URLs are never persisted, so secrets cannot leak into plugin storage.
- A record with an unknown `v` is ignored and rebuilt.
- Storage failures degrade to in-memory state with a warning; the turn still completes.

### 7.4 Lifecycle

- Child spawn is lazy: the first ACP turn starts the child. Idle shutdown closes the child but keeps records.
- The next turn after a respawn or idle close calls `session/load` with the record's `agySessionID`, the cwd, and an MCP list rebuilt from the recorded server names against the current catalog.
- A recorded server that no longer exists is omitted with a warning. A server whose definition changed is sent in its current form, and the difference is logged.
- If `session/load` fails, the runtime deletes the record, creates a new session, and replays the visible transcript through the existing replay path, logging a warning with both session ids.
- `session.deleted` from `ctx.event.subscribe` deletes the record and the in-memory entry, cancels pending forms, and releases the queue.
- Account identity signals (TOS, verification, auth failure) invalidate the record because an agy session must not cross accounts.
- Dispose closes the child, cancels pending forms, and releases the registry slot. Managed gemini-dir contents are not deleted.

## 8. MCP mirror

### 8.1 Source and filtering

- Server configurations come from a snapshot of `ctx.mcp.transform`; status comes from `ctx.mcp.list`. Only servers that are enabled and not `disabled` are mirrored.
- `acp_mcp_include` (array of names) limits the set; an empty array means all enabled servers.
- `acp_mcp_exclude` (array of names) always wins over include.
- The MCP list is resolved once per agy session and stored as names plus `mcpSignature`. A running session keeps its list; after an idle close, `session/load` rebuilds it from the recorded names and the current catalog (section 7.4). A configuration change therefore takes effect on the next new session or load, and the difference is logged.

### 8.2 Mapping

| OpenCode | ACP `mcpServers` entry |
|----------|------------------------|
| local `{ command, args, environment }` | `{ name, command, args, env: [{ name, value }] }` |
| remote `{ url }` | `{ name, type: "http", url }` |
| remote with headers | `{ name, type: "http", url, headers }` only when agy accepts the header shape; otherwise the server is skipped with a warning |

The stdio environment shape is verified by probe 34: agy passes `env: [{ name, value }]` entries to the MCP server, while the string form `["KEY=VALUE"]` is accepted by `session/new` but silently ignored. The probe evidence for the stdio and remote shapes is in the feasibility report (probes 1, 2, 2b, 16). The gateway endpoints (`http://127.0.0.1:4190/mcp/<name>`) need no headers.

### 8.3 Preload behaviour

- `session/new` and `session/load` block while agy preloads MCP servers. The measured budget is about 15 s, with `google-workspace` around 11 s.
- A slow or failing server does not fail the turn. The runtime logs a warning naming the server and the elapsed time, and continues with the remaining servers.
- No health check and no duplicate spawn are performed in v1.

### 8.4 Managed gemini-dir

- `acp_mcp_scope` gains `managed` as the default value, pointing at `$XDG_DATA_HOME/opencode/antigravity-acp/gemini` with `~/.local/share/...` as the fallback.
- The directory holds agy state only. It does not copy the user's MCP registry, skills, or settings.
- Credentials stay at the global `$HOME/.config/antigravity` location.
- `isolated` remains for tests and temporary sessions; `inherit` and `custom` are unchanged.
- Retention and cleanup of old conversations are out of scope; the directory is persistent and is not removed on idle.

## 9. Prompt policy

### 9.1 Hook

`ctx.session.hook("context", handler, { providerID: "antigravity-acp" })` receives `e.system` as an array of parts. Parts that carry `experimental.instructions: { key, text }` are classified by key; unclassified parts are kept.

### 9.2 Trim rules

| Instruction key | Action |
|-----------------|--------|
| `core/codemode` | drop |
| `core/skill-guidance` | drop |
| `core/reference-guidance` | drop |
| `core/mcp-instructions` | drop |
| base harness prompt, model info, environment, date | keep |
| workspace and AGENTS.md instructions | keep |
| unknown or user-authored parts | keep (fail open) |

The drop list is a fixed allowlist of observed instruction keys. A new key is added only after it is observed in a real context dump, and anything not on the list is kept, so user instructions cannot be lost by a heuristic.

The handler also appends one agy overlay part, targeted below 1,200 tokens, covering: available agy tools (`read_file`, `write_file`, `run_command`, `call_mcp_tool`, `ask_question`), how to call an OpenCode MCP server through `call_mcp_tool` with `ServerName` and `ToolName`, question behaviour (form or numbered text), and the SDD routing note that an ACP model is a worker, not a controller.

### 9.3 Scope

- The policy applies when `session/new` builds the initial system prompt. A running agy session keeps its original prompt; a policy change applies to new sessions. This avoids a transcript replay on every policy change.
- The same policy applies to `title`, `compaction`, and `generate` requests on aux sessions.
- If the hook fails, the request proceeds with the untrimmed prompt and logs a warning.
- A token test compares the full and trimmed prompts and records the delta. The spec does not promise a fixed saving; the number is reported after measurement.

## 10. Thinking

- `SseSynthesizer.enqueueThinkingDelta` emits `{ text, thought: true }` parts, matching the Gemini native shape, instead of `{ thinking }`.
- `onTurnDone` adds `thoughtsTokenCount` from agy usage to `usageMetadata`, so `step_finish.tokens.reasoning` and the OpenCode history are accurate.
- `PromptPolicy.filterContents` removes every part with `thought === true` or a thinking signature before fingerprinting and before sending to agy. Reasoning stays in OpenCode as a `reasoning` part and is never replayed.
- Thought chunks are intermittent in agy 1.5.30. The UI shows thinking when agy emits it; the design does not claim deterministic emission.

## 11. Permission bridge

### 11.1 Request handling

`session/request_permission` carries the agy `sessionId`, a `toolCall` (name, title, kind, args), and `options`. The runtime maps the agy session id to the OpenCode session id through the record and calls `PermissionGateway.request`.

The response must use the ACP schema shape:

```json
{ "outcome": { "outcome": "selected", "optionId": "<id>" } }
```

Cancellation uses `{ "outcome": { "outcome": "cancelled" } }`. The flat `{ "optionId": "..." }` shape is removed.

### 11.2 Action mapping

| agy tool or kind | OpenCode action | Resource |
|------------------|-----------------|----------|
| `read_file`, `list_dir`, `grep`, view, kind `read`/`search` | `read` | affected path |
| `write_file`, edit, kind `edit` | `edit` | affected path |
| `run_command`, kind `execute` | `bash` | command line |
| `call_mcp_tool` | `mcp` | `server/tool`; falls back to `acp` when `mcp` is not a known action |
| webfetch or websearch tool | `webfetch` | URL |
| unknown tool | `acp` | tool name, with title and args in metadata |

### 11.3 Decision

- `ctx.permission.assert` evaluates the OpenCode rules and shows the normal prompt when the rule is `ask`.
- Allow answers `allow_once` (or `allow_always` when that is the only allow option offered).
- Deny answers `reject_once` (or `reject_always` when that is the only reject option).
- The session stays in `default` mode. The runtime never calls `session/set_mode` or `set_config_option` to reduce oversight.
- `acp_auto_approve: true` remains an explicit escape hatch that bypasses the bridge by spawning agy with `--dangerously-skip-permissions`. It is documented as risky and is never enabled implicitly.
- If `assert` fails for a reason other than a user decision, the runtime applies `acp_permission_fallback` (default `deny`) and logs a diagnostic. There is no implicit allow.
- A request with no session mapping, or one that exceeds the wait bound, is answered `cancelled` and logged.
- While a request is pending, the runtime keeps the child's activity count alive so the idle timer does not close the connection.
- The bridge never writes credentials, tokens, or full command output to the log.

## 12. Question bridge

### 12.1 Capability

`AcpConnection.initialize` advertises `clientCapabilities.elicitation = { form: {} }`. Without it, agy uses the numbered text fallback.

### 12.2 Schema mapping

| agy `requestedSchema` | OpenCode form field |
|-----------------------|---------------------|
| `qN` with `oneOf` of `{ const, title }` | `string` field with `options: [{ value: const, label: title }]` |
| `qN` of type array with `items.anyOf` | `multiselect` field with the same options |
| `qN_other` | optional `string` field for a free-text answer |
| `qN` required | `required: true` |
| `qN` title and description | field title and description |

All questions in one request become one form. The form title comes from `message`, and metadata carries `agySessionId` and `toolCallId`.

### 12.3 Flow

1. `FormGateway.request` calls `ctx.permission.assert({ action: "question", resources: ["*"] })` for parity with the built-in question tool. A denial answers `cancel` without creating a form.
2. The form is created with `ctx.session.form.create`.
3. The gateway waits for `form.replied` or `form.cancelled` through `ctx.event.subscribe`, with `form.get` polling as a fallback.
4. A reply maps back to `content`: single-select as the `const` string, multi-select as an array of `const` values, free text as `qN_other`.
5. A valid reply answers `{ action: "accept", content }`; agy completes `ask_question` inside the same turn.

### 12.4 Failure and headless behaviour

- A cancelled form, a timeout, an unsupported schema, or a non-interactive session answers with a JSON-RPC error. agy then falls back to the numbered text question and ends the turn, which satisfies D6.
- `opencode run` may emit its own cancellation event for a pending form. The turn still ends with the text question, and the plugin does not leave a pending form behind.
- Pending forms are cleaned up on runtime dispose, session deletion, and timeout.
- A reliable headless detector is not proven yet. The implementation uses the available client signal (`x-opencode-client`) and treats an immediately cancelled form as headless; the exact detector is pinned in the implementation plan.

## 13. Error handling

| Failure | Behaviour | Signal |
|---------|-----------|--------|
| Child crash or respawn | Keep the record; next turn calls `session/load` | warning with session ids |
| `session/load` rejected | Delete the record, create a session, replay the visible transcript | warning naming both ids |
| Storage unavailable | Continue in memory | warning once per session |
| Unknown record version | Ignore and rebuild | debug |
| Account identity signal | Invalidate the record; do not reuse the agy session | existing notice classification |
| MCP server slow or failed preload | Continue without it | warning with name and duration |
| Unmapped or timed-out permission | Answer `cancelled` | warning |
| Permission assertion error | Apply `acp_permission_fallback` | warning |
| Elicitation unsupported or cancelled | JSON-RPC error so agy falls back to text | debug |
| Form timeout | Cancel the form and answer the error | warning |
| Prompt hook failure | Send the untrimmed prompt | warning |
| Two prompts for one session | Serialise through the queue | none |

Logging uses `createLogger("acp-runtime")`. Credentials, tokens, and prompt bodies are never logged.

## 14. Configuration

| Key | Type | Default | Change |
|-----|------|---------|--------|
| `acp_mcp_scope` | `"managed" \| "isolated" \| "inherit" \| "custom"` | `"managed"` | Default changes from `"isolated"` |
| `acp_mcp_include` | `string[]` | `[]` | New |
| `acp_mcp_exclude` | `string[]` | `[]` | New |
| `acp_permission_fallback` | `"allow" \| "deny"` | `"deny"` | Unchanged; still the last-resort answer |
| `acp_auto_approve` | `boolean` | `false` | Unchanged; explicit escape hatch, documented as risky |

`acp_mcp_scope: "managed"` is required for session persistence because `isolated` deletes agy conversation state on close. Users who need the old behaviour select `isolated` explicitly.

## 15. Testing

### 15.1 Unit tests

- Identity: header priority, fallback order, primary versus aux keys.
- Session store: round trip, version rejection, storage failure.
- Prompt policy: trim by instruction key, fail-open for unknown parts, overlay content, reasoning filter, fingerprint stability.
- Permission mapping: every row of the table in 11.2, plus the `acp` fallback.
- Permission response: schema shape for allow, deny, and cancelled.
- Elicitation mapping: single-select, multi-select, `qN_other`, cancel.
- MCP mapping: local, remote, include, exclude, disabled, header handling.
- Synthesizer: `{ text, thought: true }` frames and `thoughtsTokenCount`.
- Connection: `mcpServers` on new, load, and fork; elicitation capability; `set_model` after each session creation path.

### 15.2 Integration tests with `fake-agy`

- Multi-turn delta on one agy session.
- Load after a simulated respawn.
- Fork from a parent mapping.
- Aux request isolation (title and compaction do not touch the primary session).
- Permission allow, deny, and cancel.
- Elicitation accept, cancel, and error.
- MCP list per session and signature change.

### 15.3 End-to-end tests with an isolated OpenCode

1. Two primary turns reuse one agy session and send only the delta.
2. Server restart followed by `session/load`.
3. Question form: single-select, multi-select, cancel, and headless fallback in `opencode run`.
4. Permission: allow, deny, and an OpenCode rule that asks; the tool outcome matches the decision.
5. Thinking: rendered, stored as reasoning, counted in usage, absent from the outgoing prompt.
6. MCP: a real gateway server is callable through `call_mcp_tool`, and include/exclude filters work.
7. Title and compaction requests do not appear in the primary agy conversation.
8. SDD controller on a native model with an ACP worker subagent.
9. Session deletion removes the record and cancels pending forms.

### 15.4 Regression and measurement

- Full native Antigravity suite, `npm test`, `npm run typecheck`, the repository verification pipeline, and the documentation drift gate.
- Token accounting before and after trimming, reported as measured numbers.

## 16. Migration and compatibility

- Existing `acp_mcp_scope` values stay valid. The default change to `managed` is recorded in `CHANGELOG.md` and `README.md`.
- No in-memory mapping is migrated; the first turn after upgrade starts one new agy session. No OpenCode data is lost.
- Records are versioned. Unknown versions are ignored and rebuilt.
- The native Antigravity provider and its request path are untouched.
- Documentation corrections: `README.md`, `CHANGELOG.md`, and `docs/ARCHITECTURE.md` must stop claiming that the ACP permission answer never grants execution, and must describe the `default`-mode policy and the bridge.
- The ACP overlay for AGENTS.md is added to the documentation set, including the SDD routing note and the headless question behaviour.

## 17. Risks and open items

| # | Risk | Mitigation |
|---|------|------------|
| 1 | Headless detection is unproven | Pin the detector in the implementation plan; treat an immediately cancelled form as headless |
| 2 | Form bridge has not run end to end | Dedicated E2E task before release; protocol and form API are already probed separately |
| 3 | Remote MCP header shape is unverified | Skip with a warning when unsupported; gateway endpoints need none |
| 4 | Prompt trimming may change model behaviour | Fail open, keep AGENTS.md, verify on real tasks, report measured tokens |
| 5 | Thought chunks are intermittent | No determinism claim; store and display when present |
| 6 | agy behaviour may change between versions | Keep the minimum-version gate and record the verified version in the docs |
| 7 | Permission option kinds vary | Prefer `allow_once`/`reject_once`, fall back to `allow_always`/`reject_always`, otherwise cancel |
| 8 | Storage API availability across OpenCode versions | Degrade to memory with a warning; feature-detect at wiring time |
| 9 | `session/load` semantics after an agy upgrade | Treat a load failure as a fresh session with replay and a warning |
| 10 | Multi-account need arrives early | `CredentialSource` seam only; full rotation is a later change |

## 18. Acceptance criteria

- One OpenCode session keeps one agy session across turns, across an OpenCode restart, and across an idle child close, verified by agy session ids in the logs.
- A permission allow makes the tool execute; a deny or cancel blocks it; an OpenCode `ask` rule surfaces a prompt. Verified live, not only in unit tests.
- agy never runs in `auto` mode and never receives `--dangerously-skip-permissions` unless `acp_auto_approve` is explicitly true.
- An enabled MCP server is callable through `call_mcp_tool`, and the include/exclude filters behave as specified.
- Thinking appears in the OpenCode transcript, `step_finish.tokens.reasoning` is non-zero when agy reports thoughts, and no reasoning part appears in the outgoing prompt.
- A single-select, multi-select, and free-text question complete inside one turn in an interactive session; a headless run ends with a numbered text question and no pending form.
- Title and compaction requests do not modify the primary agy conversation.
- The native provider tests and the full verification pipeline pass.
- Documentation no longer states that the permission answer cannot grant execution.

## 19. Implementation outline

The implementation plan will detail tasks, files, and tests. The intended order:

1. Protocol fixes in `AcpConnection`: schema-shaped permission answer, `mcpServers` parameters, elicitation capability, `set_model` on every session path.
2. Ports, runtime skeleton, and host adapters, with the existing behaviour preserved and tests green.
3. Session identity, persistence, and lifecycle.
4. MCP mirror and managed gemini-dir.
5. Permission bridge, wired to `ctx.permission.assert`.
6. Question bridge, wired to `ctx.session.form`.
7. Prompt policy and agy overlay.
8. Thinking frames and usage.
9. Documentation, configuration defaults, and the full E2E suite.

## Appendix: evidence paths

- Feasibility report: `docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md`
- Tool execution spike: `docs/analysis/2026-12-15-acp-tool-execution-spike.md`
- Probe logs: `~/.local/state/opencode-report/agy-opencode-integration/probe-*.log`
- Permission-shape probes added for this spec: `probe-29-modes.log`, `probe-29b-modes.log`, `probe-30-mode-permissions.log`, `probe-31-destructive.log`, `probe-32-permission-shape.log`, `probe-33-permission-deny.log`
- MCP environment shape probe added for this spec: `probe-34-mcp-env-shape.log`
- Probe scripts: `~/.local/state/opencode-work/agy-opencode-integration-probe/`

