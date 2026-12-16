# agy <-> OpenCode Integration Feasibility: Live Probe Report

Date: 2026-12-15
Status: Follow-up probes complete; implementation decisions pending
Scope: answering the six initial questions plus the second-round questions (hook header propagation, concurrent session-scoped MCP, gateway coverage, settings symlink writes, prompt-size cost, thinking capture/history, exploring old OpenCode sessions from agy, and tasks requiring the question tool).

Environment:
- agy CLI 1.5.30 (`/usr/bin/agy` -> `/usr/lib/antigravity-cli/agy`), account authenticated and eligible (Google AI Pro tier reported by ACP `session/new`).
- OpenCode 2.5.1 (`~/.opencode/bin/opencode`), `@opencode/plugin` 2.2.7 in plugin dependencies, plugin checkout at `main` commit `a535c11` (v2.5.0).
- All probes used isolated runtime directories under `/tmp/opencode/agy-oc-probe/` and temporary `--gemini-dir` roots. No user config or authentication state was edited; global `~/.gemini/antigravity-cli/settings.json` and `~/.gemini/config/mcp_config.json` mtimes stayed unchanged (`19:54` and `Okt 6 13:21`). Every probe killed its agy process tree; no stray `agy acp` or marker processes remained.
- Probe scripts: `~/.local/state/opencode-work/agy-opencode-integration-probe/`.
- Evidence logs: `~/.local/state/opencode-report/agy-opencode-integration/`.

---

## 1. Answers at a glance

| # | Question | Answer |
|---|---|---|
| 1 | Does agy honor `mcpServers` in `session/new`, or always use the registry file? | It honors BOTH. Agy preloads session-scoped `mcpServers` from `session/new` and merges them with the registry at `<gemini-dir>/config/mcp_config.json`. `mcpServers: []` does NOT suppress registry servers. |
| 2 | Does agy support remote MCP (`serverUrl`) to the local gateway, and does the handshake work? | Yes. `mcp_config.json` with `serverUrl` completes a full MCP Streamable HTTP handshake (initialize, notifications/initialized, tools/list), and the real OpenCode gateway (`http://127.0.0.1:4190/mcp/fetcher`) logged a session opened by `antigravity-client`. |
| 3 | Where does agy store sessions with `--gemini-dir` elsewhere? | Under `<gemini-dir>/antigravity-cli/conversations/<sessionId>.db` (plus logs and other app data). No files were written to `~/.gemini/antigravity-cli`. `session/load` works across agy processes with the same gemini-dir and fails with `-32002 Session not found` under a different gemini-dir. |
| 4 | Does OpenCode 2.5.1 expose `sessionID` in the request/provider hook path? | Yes, through the documented session hooks (`ctx.session.hook("prompt" | "context" | "model.request" | "http.request")`) and the event stream. It is NOT present in `ctx.aisdk.hook("sdk")` events, which is the hook the current ACP transport sits behind (the C1 ruling). |
| 5 | Does agy follow symlinks for config files and not rewrite via rename? | It reads through symlinks, but it does NOT preserve them on write. On boot, agy replaced a symlinked `config/config.json` with a new regular file (inode changed, target untouched). Mutable config files must not be symlinked. |
| 6 | Does AGENTS.md in `systemInstruction` reach and get honored by agy 1.5.30? | Yes. Direct ACP `_meta.antigravity.systemPrompt.append` was honored (codeword returned), and a real OpenCode turn returned the workspace AGENTS.md codeword. The appended system prompt is large: the instruction part containing AGENTS.md was 77,047 characters. |

---

## 2. Question 1: MCP sources at `session/new`

### Method
Three variants with marker stdio MCP servers (a `/bin/sh -c "sleep 20; : <tag>"` command so the spawned child carries a unique argv string), observing agy descendants after `session/new`:
- V1: registry `<gemini-dir>/config/mcp_config.json` with marker, `session/new` `mcpServers: []`.
- V2: empty registry, `mcpServers: [marker]`.
- V3: registry marker plus `mcpServers: [different marker]`.
- V2b/V3b repeated with a real minimal stdio MCP server (`mini-mcp-stdio.mjs`) that answers `initialize` and `tools/list`.

### Evidence
- V1: registry marker spawned (`RESULT registryMarkerSpawned=true paramMarkerSpawned=false`).
- V2/V3 with the non-responsive `sleep` marker: agy log showed `Preloading 1 MCP servers of the session` followed 15 seconds later by `Failed to preload the session's MCP servers: context deadline exceeded`, while `session/new` was created after the timeout. This proves agy parsed and attempted the param servers.
- V2b: empty registry + param mini server: `session/new` returned in 1,575 ms, mini server spawned and received `server/discover`, `initialize`, and further requests (`miniHandshake=true`).
- V3b: registry marker + param mini server: both children spawned (`registryMarkerSpawned=true miniServerSpawned=true miniHandshake=true`), so the sources are merged.
- `initialize` advertises `mcpCapabilities: { http: true }`.

### Conclusion and implications
- Session-level `mcpServers` is a working per-session MCP injection point. A single agy child can receive different `mcpServers` per `session/new` (subject to a concurrency check not yet run).
- Effective MCP set = registry file ∪ session param. To mirror exactly the OpenCode-selected set, use a managed gemini-dir with NO `<gemini-dir>/config/mcp_config.json` (avoid inheriting user registry servers) and pass servers through the `mcpServers` param.
- A broken or slow MCP server in `mcpServers` blocks `session/new` for about 15 seconds before agy continues with a warning. Session creation must account for this latency (health-check or accept the delay).
- This is simpler than the earlier per-profile agy-child design sketched in the feasibility analysis.

---

## 3. Question 2: remote MCP over HTTP

### Method
- Started a local mock MCP HTTP server that logs every request and answers JSON-RPC `initialize` and `tools/list`; configured `mcp_config.json` with `{ "mcpServers": { "probe-remote": { "serverUrl": "<url>" } } }`; spawned agy with a fresh `--gemini-dir`.
- Repeated with the real OpenCode MCP gateway endpoint `http://127.0.0.1:4190/mcp/fetcher`.

### Evidence
- Mock server received: `server/discover` (protocol `2026-07-28`), `initialize` (protocol `2025-11-25`), `notifications/initialized`, GET `/mcp` (SSE attempt, answered 405), `tools/list`, OAuth well-known GET probes, and `notifications/roots/list_changed`. `session/new` succeeded in 1,299 ms.
- Real gateway probe: `session/new` succeeded in 1,484 ms; `journalctl --user -u opencode-mcp-gateway` recorded `session 64103497 opened on fetcher` from the probe.
- Evidence files: `probe-2-remote-mcp-http.log`, `probe-2b-gateway-mcp.log`.

### Conclusion and implications
- Remote HTTP MCP via `serverUrl` is supported and works with the existing shared gateway. Routing agy MCP through gateway endpoints avoids spawning duplicate stdio MCP servers per agy process and aligns with the OpenCode gateway-as-shared-daemon architecture.
- Gateway coverage was proven on `fetcher`; other gateway servers should be checked per-name before relying on them wholesale.

---

## 4. Question 3: session storage and cross-process resume

### Method
- Created session under `--gemini-dir /tmp/.../gemini-g1`, ran one tiny prompt (`STORAGE_OK`), killed agy.
- Compared conversation directories under G1 and `~/.gemini/antigravity-cli/conversations`.
- Spawned new agy processes with G1 and with fresh G2, calling `session/load` for the same session ID.

### Evidence
- `STORAGE G1 conversations=["484df7c9-9588-4ef0-9c6b-8fa4bc178610.db"]`, `STORAGE G1 has session db=true`.
- `STORAGE home conversations before=171 after=171 new=[]`: nothing was written to the user's real gemini root.
- `LOAD same-dir OK sessionId=... models=20` (new agy process).
- `LOAD other-dir ERROR Error: -32002: Session not found: ...` (fresh G2).
- Agy logs confirm `ACP app data directory: <gemini-dir>/antigravity-cli`.
- Evidence files: `probe-3-session-storage.log`, `probe-3-G1-agy.log`.

### Conclusion and implications
- A persistent `--gemini-dir` is a complete, self-contained agy environment: conversations, logs, settings, and app data all follow it, while credentials stay in the fixed `$HOME/.config/antigravity` location.
- `acp_mcp_scope: isolated` creates a temp directory and deletes it on close/respawn (`transport.ts:599-608, 651-654`). Any agy session created there cannot be resumed after that directory is removed. Persistent 1-to-1 OpenCode <-> agy mapping requires a persistent managed gemini-dir (custom scope or a new managed scope), not `isolated`.

---

## 5. Question 4: OpenCode 2.5.1 session identity in hooks

### Method
Built a probe plugin registering `ctx.session.hook("prompt" | "context" | "model.request" | "http.request")`, `ctx.aisdk.hook("sdk")`, `ctx.tool.hook("execute.before")`, and the event stream; ran a real `opencode run --model antigravity-acp/gemini-4-hydrogen-high` with isolated XDG dirs and logged hook payload shapes.

### Evidence (`probe-6-opencode-hooks.log`)
- `session.prompt` fired with keys `["sessionID","messageID","prompt","metadata","delivery"]`, `sessionID: "ses_d86118b73ffepRlrEE4Q468RdA"`.
- `session.model.request` fired for both auxiliary (`kind: "title"`) and primary requests with keys `["sessionID","agent","model","kind","baseURL","headers"]`; headers included `x-opencode-session-id`, `x-session-affinity`, `X-Session-Id`, `x-opencode-project`, `x-opencode-session`, `x-opencode-client`.
- `session.context` fired with keys `["sessionID","model","system","messages","options","agent","tools"]`; system had 4 parts, the instruction part (`metadata.experimental`) was 77,047 chars and contained the workspace AGENTS.md codeword; `toolCount: 12`.
- `aisdk.sdk` keys were `["model","package","options","sdk"]`; `hasSessionID: false`.
- Event stream events all carried `sessionID` (for example `session.step.started`, `session.text.delta`, `session.instructions.updated`).

### Conclusion and implications
- The C1 limitation was specific to the `aisdk` hook event. OpenCode 2.5.1 exposes `sessionID` on session hooks and events, so true session-keyed mapping is feasible without relying on content fingerprints.
- The clean bridge to the ACP transport is to capture `sessionID` in a session hook (`model.request` runs immediately before each request and carries mutable `headers`, or `http.request` receives the outgoing `Request`). Whether a custom header set in `model.request` reaches the ACP transport's fetch unmodified is a short follow-up check.
- Fixed `forgetSession(sessionID)` mismatch can be eliminated at the same time: map keys become real OpenCode session IDs instead of `modelId + sha256(first user content)`.

---

## 6. Question 5: symlinks for config files

### Method
- Symlinked `<gemini-dir>/config/mcp_config.json` and `<gemini-dir>/antigravity-cli/settings.json` to files in a shared directory, then ran agy `session/new`, `session/set_model`, and a prompt.
- Separately symlinked `<gemini-dir>/config/config.json` to a shared target, because agy writes `config/config.json` during boot migration.

### Evidence
- Symlinked `config/mcp_config.json`: read worked; the registry marker MCP child spawned (`SYMLINK_READ registryMarkerSpawned=true`); symlink and target were unchanged afterwards.
- Symlinked `antigravity-cli/settings.json`: symlink stayed intact, target content unchanged; agy did not write settings during `session/new`, `set_model`, or the prompt in this flow.
- Symlinked `config/config.json`: BEFORE `isSymlink=true` (link inode 295226, target inode 295225). AFTER `isSymlink=false` (inode 295333, size 105); target stayed size 59 with old content. Agy replaced the symlink with a regular file when it seeded plugin enablement on boot.

### Conclusion and implications
- Agy reads through symlinks but writes via replacement (new inode), which silently breaks symlinks and diverges shared targets. Mutable agy config files cannot be symlinked into a shared environment directory.
- Safe uses of symlinks: read-only shared assets (for example skill directories referenced from `skills.json`, or read-only templates). Mutable files (`config.json`, `antigravity-cli/settings.json`, generated `mcp_config.json`) must be owned/generated by an adapter in the app's own directory.

---

## 7. Question 6: AGENTS.md delivery and honoring

### Method
- Direct ACP: `session/new` with `_meta.antigravity.systemPrompt.append` containing codeword `AMBER-LYNX-482`; prompt asked for the codeword.
- End-to-end OpenCode: workspace `AGENTS.md` contained codeword `COBALT-OTTER-917`; isolated OpenCode config with this checkout and default `acp_auto_approve=false`; `opencode run --model antigravity-acp/gemini-4-hydrogen-high`.

### Evidence
- Direct ACP: initialize advertised `systemPrompt.append=true`; response text was exactly `AMBER-LYNX-482` (`SYSTEM_PROMPT_HONORED=true`, stopReason `end_turn`).
- OpenCode E2E: final text was exactly `COBALT-OTTER-917`; `session.context` hook showed the workspace instruction part containing the codeword (77,047 characters); no tool execution was needed (`acp_auto_approve=false`, `toolCount: 12`).
- Evidence files: `probe-4-symlink-system-prompt.log`, `probe-6-opencode-run.jsonl`, `probe-6-opencode-hooks.log`.

### Conclusion and implications
- OpenCode's systemInstruction, including the full AGENTS.md instructions, reaches agy and is honored via the existing transport `systemPrompt.append` path. Delivery is not the problem.
- The current AGENTS.md mixes OpenCode-harness-specific tool instructions (for example CodeGraph MCP tool usage, `memory_search`, `session_log`, shell/tool conventions) with general rules. Agy models receive those conflicting/orphan tool names; splitting shared tool-agnostic rules from per-harness overlays is justified.
- The full appended instruction payload is large (77k chars in this setup). Token cost and prompt conflicts should be measured/tuned when splitting.

---

## 8. Updated feasibility assessment

| Original idea | Updated verdict |
|---|---|
| 1. Inventory + backup agy config | Feasible, low risk. Back up config + encrypted credentials only; exclude 3.4 GB runtime state. |
| 2. Shared environment directory with symlinks | Feasible for read-only shared assets (skills, templates); NOT for mutable config files (proved symlink replacement). Use generated per-app configs from a single source of truth. |
| 3. Full integration, OpenCode primary | More feasible than before: sessionID is available via OpenCode session hooks; agy supports persistent sessions per gemini-dir and session-level MCP injection plus remote HTTP MCP through the shared gateway. Main work: session map persistence/keying, managed persistent gemini-dir, MCP translation. |
| 4. AGENTS.md usable by agy models | Feasible and already delivered; work is content restructuring (shared core vs harness overlay), not transport work. |

---

## 9. Initial recommended development phases

Note: this section records the first-round recommendations. Section 11 below supersedes it with the second-round findings (header-based session identity, session-scoped MCP parameter shape, `session/load` with `mcpServers`, permission bridge, and thinking capture).

### Phase 0: backup and inventory
- Produce a config inventory and an encrypted backup entry set for `~/.gemini/config/{config,mcp_config,skills}.json`, `~/.gemini/settings.json`, `~/.gemini/antigravity-cli/settings.json`, `~/.config/antigravity/credential-user-scope`, `~/.gemini/google_accounts.json`. Exclude conversations, logs, Chromium profile, IDE extensions, backups.

### Phase 1: session identity and persistence
1. In the antigravity plugin setup, register `ctx.session.hook("model.request")` (or `http.request`) to capture OpenCode `sessionID` for inbound turns and get it into the ACP transport (verify custom-header pass-through or equivalent correlation).
2. Replace the content-fingerprint map key with OpenCode sessionID; persist `{agySessionId, fingerprints, modelId, geminiDir}` to a plugin state file; on resume call `session/load`; on model change call `setModel`; on `session.deleted`/`session.archived` delete the entry (fixes the current key mismatch).
3. Introduce a managed persistent gemini-dir (under plugin state, one per profile) and use it instead of `isolated` whenever persistent sessions are enabled. Keep `isolated` as the explicit ephemeral/chat-only option.
4. Verify session/load with changed cwd, missing DB fallback to fresh session, and concurrent sessions on one agy child.

### Phase 2: OpenCode-primary MCP mirror
1. Materialize a managed gemini-dir with no registry `mcp_config.json`; pass the OpenCode-enabled MCP set per `session/new` in the ACP `mcpServers` param (format `{name, command, args, env:[{name,value}]}`).
2. Translate OpenCode config: local `command: [...]` + env to stdio entry; remote `url` to `serverUrl` entry, preferring gateway HTTP endpoints to avoid duplicate stdio server processes.
3. Align with `mcp-profiles` (currently per-project profile shared by sessions of a location; true per-session MCP selection does not exist in OpenCode today). Mirror the location profile first; per-session differences can map directly to `mcpServers` once OpenCode exposes per-session state.
4. Account for the 15 s preload timeout on unhealthy MCP servers (validate/liveness-check or surface as a warning).
5. Verify whether `session/load` needs the same `mcpServers` list to restore session tools.

### Phase 3: shared environment source of truth
- One directory/repo for shared read-only assets (skills, prompt fragments, MCP definitions). Symlink only read-only paths; generate mutable config files per app; keep credentials in fixed home paths and out of git.

### Phase 4: AGENTS.md split
- Split rules into core tool-agnostic guidance (language, clean text, working discipline) and harness overlays (OpenCode tools vs agy tools). Wire the appropriate selection per provider; consider OpenCode `session.context` hook as a place to tailor system parts for `antigravity-acp` models or maintain a separate agy instruction file. Measure prompt size after the split.

---

## 10. Follow-up probes, second round (2026-12-15, later session)

All second-round probes used isolated XDG roots (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`) and fresh `--gemini-dir` trees under `/tmp/opencode/agy-oc-probe/`. The user's live OpenCode server and config were not modified. Evidence logs are in `~/.local/state/opencode-report/agy-opencode-integration/` with `probe-7` through `probe-27` prefixes; probe scripts are in `~/.local/state/opencode-work/agy-opencode-integration-probe/`.

### 10.1 Answers at a glance

| Topic | Answer |
|---|---|
| Header from `session.hook("model.request")` reaches the ACP transport fetch | Yes. A header added in the hook arrived unmodified in `init.headers` at `AcpTransport.fetch`. OpenCode also already sends `x-opencode-session-id` and `x-opencode-session` on the SDK fetch; all reached the ACP transport unmodified. |
| Concurrent sessions on one agy child with different `mcpServers` | Supported. Each session started its own stdio MCP server, both stayed alive, and tool calls were scoped to each session's own server. Agy also runs separate sessions with separate servers on one child. |
| `session/load` with `mcpServers` after an agy restart | Accepted. Loading a session with its `mcpServers` array restarted the session-scoped server and returned the session. |
| Remote MCP in `session/new mcpServers` | Use `{ "name": ..., "type": "http", "url": ... }` (bare `{ name, url }` also works). `{ name, serverUrl }` is the registry-file key and did NOT connect as a session parameter. |
| Shared gateway compatibility across all 12 server names | All 12 endpoints answered `initialize` and `tools/list`. All return HTTP 400 for `server/discover`, which agy treats as non-fatal and falls back to `initialize`. `google-workspace` initialize took about 11 s, close to agy's 15 s preload time budget. |
| Symlinked `settings.json` writes | Session-level config changes (`session/set_config_option` with the correct `configId` parameter, and `session/set_model`) did not write either settings file; symlinks survived those calls. `config/config.json` boot migration still replaces symlinks, so mutable files remain non-symlinkable. |
| Prompt size and token cost | A real OpenCode ACP turn used about 28,965 input tokens versus about 9,340 input tokens for the same direct ACP prompt, an overhead of about 19.6k tokens (3.1x). The largest instruction blob was 65,311 chars of skill catalog text. |
| Thinking blocks in OpenCode and history | Feasible. Agy 1.5.30 emits `agent_thought_chunk` on some turns; the current synthesizer drops it because it emits `{ "thinking": ... }` instead of Gemini-native `{ "text": ..., "thought": true }`. With that frame fixed in an isolated plugin copy, OpenCode emitted a `reasoning` event, displayed it with `--thinking`, and stored it in the `session_part` table as type `reasoning`. Agy did not emit a thought chunk on every turn in the sample. |
| Exploring old OpenCode sessions with agy | Feasible with the recommended MCP mirror plus an AGENTS.md overlay and approval handling. In a live probe, agy called `call_mcp_tool` with `ServerName: "memory"`, `ToolName: "session_search"` on the shared gateway and returned real OpenCode session IDs and titles. |
| Tasks requiring the OpenCode `question` tool | Agy uses its own built-in `ask_question` tool, not OpenCode's. Without an elicitation bridge, agy falls back to a plain-text question with numbered options and ends the turn; the next user message answers the pending question. With `clientCapabilities.elicitation = { form: {} }`, agy instead sends an ACP `elicitation/create` form request that OpenCode can bridge to its form/question UI. |

### 10.2 Header propagation and session identity

Probe 13 built an isolated copy of the checkout, added a temporary header logger to `AcpTransport.fetch`, and ran a real `opencode run` with an isolated probe plugin that set `x-acp-probe-session` in `ctx.session.hook("model.request")`.

Evidence (`probe-13-transport-headers.log`):
- `initHeaderKeys` contained `x-acp-probe-session` with value `ses_d8602236bffePY3O0BJ97tssen`.
- It also contained OpenCode's built-in `x-opencode-session-id`, `x-opencode-session`, `x-session-affinity`, `x-session-id`, `x-opencode-project`, and `x-opencode-client`.
- The ACP path passes these headers through unmodified because `stripDisallowedControlHeaders` is only applied on the native Antigravity fetch path. If the native path ever needs session identity, use a non-stripped header name or allowlist the specific header.
- The `session.model.request` hook payload had mutable `headers` and fired for both `title` and `primary` request kinds before the SDK fetch.

Implication: the ACP transport can key sessions directly by the OpenCode session ID without relying on a custom hook or content fingerprints. Reading `x-opencode-session-id` from the incoming fetch headers is sufficient, with `session.hook("model.request")` as an explicit fallback if header naming changes.

### 10.3 Concurrent session-scoped MCP and session/load

Probe 16 and 16b (`probe-16-mcp-sessions.log`, `probe-16b-mcp-sessions-allow.log`) started one agy child with an empty registry, then created two sessions with different stdio `mcpServers` entries (`probe-a` exposing `tool_alpha`, `probe-b` exposing `tool_beta`).

Evidence:
- After session A, only server A's child process existed; after session B, both children existed with distinct PIDs.
- With `--dangerously-skip-permissions`, session A's prompt called `tool_alpha` and received `A:tool_alpha:from-session-A`; server A's log received `tools/call`, server B's log did not. Session B similarly called only `tool_beta`.
- Without automatic permission approval, the same tool call did not complete (`TURN_A text=""`), which shows that tool approval is a real gate for MCP use, not only for shell access.
- After killing agy and starting a new agy process with the same `--gemini-dir`, `session/load` with `mcpServers: [serverA]` succeeded, returned the same session, and spawned server A again.
- `session/new` result exposes `configOptions` (`model`, `thought_level`, `mode`) and `modes`; `session/set_config_option` uses `configId` (not `optionId`; the latter fails with `-32602: Unknown config option:`).

Implication: session-scoped MCP via `session/new` works on a shared agy child, so the integration does not need one agy child per MCP profile. `session/load` must be given the same `mcpServers` list when the session is restored so its MCP tools are available again.

### 10.4 Remote MCP parameter shape and gateway coverage

Probe 14 (`probe-14-remote-param.log`) tested three HTTP MCP entry shapes against a local mock HTTP MCP server:
- `{ name, type: "http", url }`: connected, full handshake (`server/discover`, `initialize`, initialized, `tools/list`).
- `{ name, url }`: connected, full handshake.
- `{ name, serverUrl }`: did not send any HTTP request (agy still logged `Preloading 1 MCP servers of the session`); `serverUrl` works in `<gemini-dir>/config/mcp_config.json` but not in the `session/new` parameter.

Probe 9 (`probe-9-gateway-http-compat.log`) checked all 12 gateway endpoints with an MCP client sequence matching agy (`server/discover`, `initialize`, `notifications/initialized`, `tools/list`):

| Server | Tools | Notes |
|---|---:|---|
| memory | 12 | Includes `memory_*`, `session_sync`, `session_search`, `session_fetch`, `session_log` |
| fetcher | 3 | |
| context7 | 2 | |
| tavily | 5 | |
| stocky | 3 | |
| tplink-readonly | 3 | |
| zte-readonly | 4 | |
| assets-3d | 4 | |
| media | 14 | |
| cloudflare-hub | 3 | |
| kaidah-id | 5 | |
| google-workspace | 118 | `initialize` took about 10.9 s |

All returned HTTP 400 to `server/discover` and HTTP 200 with tool lists to `initialize` + `tools/list`; agy 1.5.30 tolerates the 400 and proceeds, as proven by the `fetcher` registry probe and the `memory` session-param probe. Note that the Node built-in `fetch` refuses port 4190 with `bad port`; the probe used `node:http`. Bun fetch, curl, and agy's Go HTTP client connect fine. If a Node-based MCP client is ever pointed at the gateway, change the port or use a non-Node client.

### 10.5 Settings symlink write behavior

Probe 18/18b (`probe-18-settings-symlink.log`, `probe-18b-settings-symlink.log`) symlinked both `<gemini-dir>/antigravity-cli/settings.json` and `<gemini-dir>/settings.json` to shared targets and exercised `session/set_config_option` for `thought_level`, `model`, and `mode`, plus earlier probes exercised `session/set_model`.

Evidence:
- `session/set_config_option` with `configId` succeeded and returned updated `configOptions`; neither symlink was replaced and neither shared target changed. Session config options are ephemeral and do not write `settings.json`.
- `session/set_model` also left the settings symlinks and targets unchanged.
- The earlier `config/config.json` boot-migration write replaced the symlink with a regular file (inode changed, target untouched). That is the only proven write path, but it shows agy's config writer does not preserve symlinks.
- The CLI `/thinking` write path (`showThinking` saved to `settings.json`) was not exercised because it is an interactive CLI command. Treat all mutable settings as non-symlinkable until that write path is tested.

### 10.6 Prompt size and token cost

The isolated OpenCode E2E probe (`probe-13-thinking-e2e-attempt1.jsonl` plus `probe-13-transport-headers.log`) ran the same bat-and-ball prompt with the full OpenCode system prompt appended to agy (`systemPrompt.append`). OpenCode reported `input: 28981` tokens for that turn. Direct ACP runs with the same model and prompt (`probe-12-showthinking-matrix.log` and earlier probes) used about 9,320 to 9,350 input tokens. The difference is about 19,600 tokens per turn, roughly 3.1x input token cost.

The isolated OpenCode database for that run stored the instruction sources in `instruction_blob`:
- skill guidance blob: 65,311 chars (the skill catalog for OpenCode skills)
- CodeMode/automation tool description: 2,676 chars
- instructions blob: 994 chars in the isolated run (workspace/home instructions differ with configuration)
- environment/date blobs: about 330 chars

Implication: most of the appended payload is OpenCode's skill catalog and tool descriptions, which agy does not use directly and which duplicate agy's own tool guidance. Trimming the system prompt for ACP models can recover most of the ~20k token overhead. Short appended instructions still work: an earlier probe returned a codeword injected only through `_meta.antigravity.systemPrompt.append`, and a workspace `AGENTS.md` codeword was honored through OpenCode. A full behavioral comparison of trimmed vs full prompt was not run.

### 10.7 Thinking blocks: root cause and feasibility

This was tested in three layers.

1. Does agy emit thought updates at all? Probe 7 (`probe-7-thought-chunks.log`) used a fresh gemini-dir with no settings and captured zero `agent_thought_chunk` updates even though usage reported 239 `thoughtTokens`. Repeating with a root `<gemini-dir>/settings.json` containing `model` and `showThinking: true` produced a thought chunk in some runs (`probe-10b-show-thinking-root.log`, `probe-10b-rep1.log`) and not others (`probe-10b-rep2.log`, `probe-10b-rep3.log`). The matrix probe 12 (`probe-12-showthinking-matrix.log`) saw 1 of 3 default runs emit a thought chunk (about 301 chars) and 0 of 3 runs with `<gemini-dir>/antigravity-cli/settings.json` `showThinking: true` emit one. Probe 10c/10e (with `session/set_model` to medium) and `probe-10c-show-thinking-setmodel.log` also emitted none in their samples. The raw shape when emitted is:

```json
{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"..."},"messageId":"step-1"}
```

The CLI changelog says `/thinking` saves `showThinking` in `settings.json`; in these ACP samples it did not make thought chunks deterministic. The likely variable is the model/provider choosing to return a thought summary on that turn (some runs had much higher thought token counts and visible summary text). Treat thought chunks as intermittent but supported.

2. Does OpenCode's SDK parse the current synthesizer frame? Probe 8 (`probe-8-google-sdk-thinking-parse.log`) fed synthetic SSE frames through the same `@ai-sdk/google` package used by the plugin. The current frame `parts: [{ "thinking": "secret thought" }]` produced only `stream-start` and `finish`; `@ai-sdk/google` checks `"text" in part && part.text != null` and only then checks `part.thought === true`. The Gemini-native frame `parts: [{ "text": "secret thought", "thought": true }]` produced `reasoning-start`, `reasoning-delta`, and `reasoning-end`. With following text it produced both reasoning and text deltas.

3. End-to-end in OpenCode 2.5.1. An isolated copy of the plugin was patched so `SseSynthesizer.enqueueThinkingDelta` emits `{ text: thinking, thought: true }`, and an isolated OpenCode run used `--thinking --format json`. On a run where agy emitted a thought chunk (`probe-13-thinking-e2e-attempt1.jsonl`):
- JSON output contained a `reasoning` event with `part.type: "reasoning"` and the thought text (245 chars in the sample).
- The final answer text was `$0.05`.
- The isolated OpenCode database stored the reasoning part in `session_part` with `type = "reasoning"` and the text, alongside the final `type = "text"` part. This is the same storage shape as existing reasoning model history (for example `nvidia/kimi-k3` rows in the main database).
- `step_finish` still reported `tokens.reasoning: 0` because `SseSynthesizer.onTurnDone` does not include `thoughtsTokenCount` in `usageMetadata`; `@ai-sdk/google`'s usage schema reads `usageMetadata.thoughtsTokenCount`.

Answer: yes, thinking can be brought into OpenCode and its history. It requires two changes: emit Gemini-native `{ text, thought: true }` parts in the synthesizer, and ensure agy actually emits `agent_thought_chunk` (it does on some turns with Gemini 4 models; it is not deterministic per turn in the sample). The thought content is the model's visible thought summary, not raw hidden chain-of-thought. Add `thoughtsTokenCount` to the final usage frame so OpenCode's reasoning token accounting and history metadata are accurate. Update `synthesizer.test.ts` (currently asserts `{ thinking: "thinking text" }`).

Implementation cautions:
- OpenCode converts a stored reasoning part back into a Gemini part `{ text, thought: true }` on the next request. `session-map.ts` currently flattens all text parts and includes reasoning text in `contentFingerprint` and `geminiPartsToAcpBlocks` without preserving the `thought` flag; verify and filter thought parts from prompt replay/fingerprints to avoid feeding the model's own reasoning back as a plain user prompt block on replay/fork paths.
- Verify multi-turn behavior once reasoning parts are stored; the first-turn E2E probe proves display and history persistence, not replay across turns.

### 10.8 Can agy explore old OpenCode sessions?

Probe 17 (`probe-17-memory-session-explore.log`) connected agy to the shared gateway's `memory` MCP server through `session/new` `mcpServers` using `{ "name": "memory", "type": "http", "url": "http://127.0.0.1:4190/mcp/memory" }`, appended a short system instruction telling it to use `call_mcp_tool` with `ServerName: "memory"` and `ToolName: "session_search"` / `"session_fetch"`, and asked it to search sessions for "agy OpenCode integration".

Evidence:
- Agy emitted a `call_mcp_tool` tool call with `{"Arguments":{"limit":3,"query":"agy OpenCode integration"},"ServerName":"memory","ToolName":"session_search"}`.
- The final answer returned three real session IDs and titles from the OpenCode database (`ses_d962ec74cffe9jgzTJfXMV1YUz` "Final whole-branch review (ACP transport)", `ses_da820d9afffe2QUMh236Fm1N8S` "Implement Task 8: plugin integration", `ses_e47594807ffed77CX0EQdEnQqz` "Greeting").
- The gateway journal logged `session ... opened on memory`.
- A thought chunk was also emitted on that turn.
- The probe used `--dangerously-skip-permissions`; without automatic permission approval, the tool call does not run. The current transport's `AcpTransport.setApprovalHandler` is not wired in `v2.ts`, so the default `acp_permission_fallback: "deny"` blocks tool calls. This must be addressed for any real tool/MCP use.

To make this work as a normal OpenCode-primary workflow:
1. Mirror the OpenCode-enabled MCP set (including `memory`) into agy via the gateway `serverUrl`/`type: "http"` or session `mcpServers` param.
2. Adapt AGENTS.md: OpenCode tool names such as `memory_search` and `session_search` are not agy tool names. In agy they are reached through `call_mcp_tool` with `ServerName` and `ToolName`; the agy overlay must say so (or a future MCP tool adapter can expose direct names).
3. Wire permission approval to OpenCode's `ctx.permission` flow (or an explicit, scoped auto-approve policy) so agy can call MCP tools safely.
4. For raw session inspection beyond `session_search`/`session_fetch`, the existing read-only `opencode-session` CLI is available if agy's shell tool is permitted; the MCP route avoids shell access and is the cleaner integration.

### 10.9 Tasks that expect the OpenCode `question` tool / agy `ask_question`

Agy 1.5.30 ships its own built-in `ask_question` tool (tool arguments: `{ questions: [{ question, options: string[], is_multi_select?: boolean }] }`). OpenCode's `question` tool is a separate built-in tool on the OpenCode side; its tool definitions are not passed to agy through the ACP transport. When a task requires asking the user, agy calls its own `ask_question` tool.

#### Current behavior without a bridge

The current plugin initializes agy with only `fs` and `terminal` client capabilities (`probe-22-init-full.log`) and `AcpTransport.handleServerRequest` rejects everything except `session/request_permission` with method-not-found. For `ask_question`, agy's ACP server has two presentation paths: it first tries `askQuestionWithForm` (sends an ACP `elicitation/create` request when the client advertises form elicitation), and if the client does not support or rejects that, it calls `FallbackQuestionFormToChat`.

Observed chat fallback:
- Probe 19 (`probe-19-ask-question.log`), direct ACP with a prompt to use `ask_question`: agy emitted `tool_call` `ask_question` (status `in_progress`), then `tool_call_update` status `pending`, then an `agent_message_chunk` containing `"\nWhich option do you prefer?\n- [1] Alpha\n- [2] Beta\n"`, and ended the turn with `stopReason: "end_turn"`. No server-to-client JSON-RPC request was sent.
- Probe 21 (`probe-21-question-turn1.jsonl`), isolated OpenCode 2.5.1 E2E with `--format json`: OpenCode stored a single `text` part containing `[tool] Run ask_question in_progress[tool] Run ask_question pending\nWhich option do you prefer?\n- [1] Alpha\n- [2] Beta\n`. The tool narration prefix comes from `formatToolNarration` in `src/plugin/acp/dialect.ts`, and adjacent tool updates are concatenated without a separator. No OpenCode `question` tool call, permission request, or form was created.
- Probe 20 (`probe-20-ask-question-followup.log`), direct ACP second turn in the same agy session: the next `session/prompt` text is consumed as the answer to the pending `ask_question` call. Replying `"Alpha"`, `"1"`, or unrelated `"Actually skip the question, just reply SKIPPED."` all produced `tool_call_update` `in_progress` then `completed` and a final model answer (`"Alpha"` for both the label and number replies, `"SKIPPED"` for the unrelated reply). Thus chat fallback is a workable two-turn text Q/A when the same agy session continues.
- Probe 21 turn 2 used a separate `opencode run --session <sid>` invocation. Because the plugin server process did not retain the in-memory session map across invocations, a new agy session received the flattened transcript and answered `"Alpha"` from context; that matched in this sample but does not validate the pending-question path across restarts. Reliable behavior needs the persistent session identity and `session/load` work in Phase 1.
- In headless `opencode run`, agy's chat fallback leaves the question as the final assistant text and exits normally (probe 21 turn 1). OpenCode's own non-interactive question-tool auto-cancel message is not involved because agy did not call OpenCode's question tool.

#### Structured form path discovered in agy ACP

Probes 23-26 (`probe-23-elicit-cap.log`, `probe-24-elicit-accept.log`, `probe-25-elicit-cancel-multi.log`, `probe-26-elicit-multi-accept.log`) proved agy's structured question protocol:

1. Initialize with `clientCapabilities` including `"elicitation": { "form": {} }` (or `"form": true`; both make `SupportsForm` true). Passing `"elicitation": true` is rejected with `-32602: json: cannot unmarshal bool into Go struct field InitializeParams.clientCapabilities.elicitation of type schema.ClientElicitationCapabilities`. Without the elicitation capability agy goes straight to chat fallback and sends no request.
2. With the capability present, agy sends server-to-client JSON-RPC request `elicitation/create` during the turn. Example single-select request:
```json
{
  "sessionId": "<agy session id>",
  "toolCallId": "call_...",
  "mode": "form",
  "message": "The agent has a question.",
  "requestedSchema": {
    "type": "object",
    "properties": {
      "q1": {
        "type": "string",
        "title": "Which option do you prefer?",
        "oneOf": [
          { "const": "1", "title": "Alpha" },
          { "const": "2", "title": "Beta" }
        ]
      },
      "q1_other": {
        "type": "string",
        "title": "Other",
        "description": "Optional free-form answer to: Which option do you prefer?"
      }
    }
  }
}
```
For a multi-select question (`is_multi_select: true`), `q1` is `{ "type": "array", "title": "...", "items": { "anyOf": [{ "const": "1", "title": "Cheese" }, ...] } }` plus the same `q1_other` free-form property.
3. Reply with MCP-style elicitation result `{ "action": "accept", "content": { ... } }`. Single-select content values must be the option `const` strings (`"q1": "1"` -> Alpha), not the option titles (sending `"q1": "Alpha"` made agy report that the question was skipped). Free-form text goes in `"q1_other"`. Both can be sent together; probe 24 returned final model text `"Alpha, also called A"`. Multi-select uses an array of option consts (`"q1": ["1", "3"]`) and optional `q1_other`; probe 26 returned `"You chose: Cheese, Basil, and extra parsley."`.
4. On a valid accept, agy completes the `ask_question` tool call within the same turn (`pending` -> `in_progress` -> `completed`) and the model continues; there is no chat-fallback question text and no second user turn needed.
5. On valid `{ "action": "cancel" }` or `{ "action": "decline" }` (probe 25), agy also completes the tool call and the model continues with a skipped-question response. On a JSON-RPC error or method-not-found (probe 23), agy logs `elicitation/create rejected ... asking in chat instead` and falls back to the chat question path.

#### OpenCode form API availability

Probe 27 (`probe-27-opencode-plugin-context.log`, `probe-27-opencode-form-create.log`, `probe-27-opencode-form-headless-cancel.log`) inspected the OpenCode 2.5.1 plugin runtime in isolated runs:
- `ctx.session` exposes `form: { list, create, get, reply, cancel }` at runtime even though the installed `@opencode/plugin` 2.2.7 `SessionDomain` type omits it. `ctx.permission` likewise exposes `assert` at runtime in addition to the typed `hook/list/get/reply`. `ctx.event.subscribe` is available for events such as `form.replied` and `form.cancelled`.
- `ctx.session.form.create({ sessionID, title, fields })` returned `Form.Info` directly (`{ id: "frm_...", sessionID, title, fields }`); `ctx.session.form.get` returned `{ ..., state: { status: "pending" } }`. A form field supports `string` with `options: [{ value, label, description? }]` and `custom: true`, and `multiselect` fields, matching OpenCode's own question tool field shape.
- In non-interactive `opencode run`, a pending form is auto-cancelled by the run harness with the message `Cancelled a request for input this run cannot answer: Probe form` (emitted as an error event). A form bridge must account for non-interactive mode (and any cancelled form state) instead of leaving the question unanswered.

#### Solution options

1. **Minimal chat-fallback solution (works today):** accept agy's chat fallback as the question mechanism. Ensure Phase 1 session persistence so the next user message reaches the same agy session and completes the pending `ask_question`. Suppress or cleanly format `ask_question` tool narration in `SseSynthesizer.onUpdate` (the current `[tool] ...` text is noisy and concatenated). In the AGENTS.md agy overlay, state that questions appear as plain text with numbered options and replies are plain user messages. In headless `opencode run`, document that a question ends the run with the question text and the caller must answer in a follow-up turn.
2. **Full structured bridge to OpenCode forms (recommended target):**
   - In `connection.ts`, advertise `clientCapabilities.elicitation = { form: {} }` in ACP `initialize`.
   - In `AcpTransport.handleServerRequest`, handle `elicitation/create` instead of returning method-not-found: map `requestedSchema.properties` (`qN` with `oneOf`/`items.anyOf` -> OpenCode `string`/`multiselect` field options with `value` = `const`, `label` = `title`; `qN_other` -> free-form field; keep field title/description) and create an OpenCode form via `ctx.session.form.create` for the OpenCode session derived from `x-opencode-session-id`/session map. Await `form.replied`/`form.cancelled` (or poll `ctx.session.form.get`) and translate the form answer back into agy's `content`: single-select value as const string, multi-select as array of consts, free text as `qN_other`; reply `{ action: "accept", content }`. On form cancellation, reply `{ action: "cancel" }`; on timeout or unsupported client, reply with a JSON-RPC error so agy falls back to chat.
   - Consider gating the form with OpenCode's `question` permission assertion (`action: "question"`) for parity with the built-in question tool, and update the plugin typings (or wrap the runtime `ctx.session.form` surface) since 2.2.7 types do not yet declare it.
   - In non-interactive runs, either detect the non-interactive mode and reject elicitation so agy falls back to chat text (preferred for headless runs), or map the auto-cancelled form to `{ action: "cancel" }`; do not leave the form pending. Verify with an interactive OpenCode session and with an isolated `opencode serve` + form reply API end-to-end test.

---

## 11. Updated recommendations

### Phase 0: backup and inventory (unchanged)
- Back up configuration and credentials only, encrypted; exclude conversations, logs, Chromium profile, and IDE extensions.

### Phase 1: session identity, persistence, and MCP mirror
1. In the ACP transport, read the OpenCode session ID from incoming fetch headers (`x-opencode-session-id`, with `x-opencode-session` as a fallback). The header already reaches `AcpTransport.fetch` unmodified; a `ctx.session.hook("model.request")` handler is available as an explicit fallback if header names change. Keep the native provider's header stripping in mind and use a non-stripped header if a custom one is needed.
2. Replace the `modelId + sha256(first user content)` map key with the OpenCode session ID, persist `{ agySessionId, modelId, geminiDir, fingerprint history }` under plugin state, and fix `forgetSession(sessionID)` in `v2.ts` so it matches the new key.
3. Use a persistent managed gemini-dir (not `isolated`) for persistent sessions. `isolated` deletes the conversation DB on close/respawn, so it cannot support 1-to-1 resumable sessions.
4. On session restore, call `session/load` with the same `mcpServers` list that the session had; this was proven to work across agy restarts. Use a per-session MCP list on `session/new`; one agy child supports multiple sessions with independent MCP servers.
5. Session-config notes: `session/set_config_option` uses `configId` and currently exposes `model`, `thought_level`, and `mode`; these options are session-ephemeral, not persisted settings.

### Phase 2: MCP translation and gateway use
1. Generate a managed gemini-dir with no `<gemini-dir>/config/mcp_config.json` so the user registry is not inherited. Pass only the selected MCP servers through `session/new` `mcpServers`.
2. Param format for stdio: `{ name, command, args, env: [{ name, value }] }`. Param format for remote HTTP: `{ name, type: "http", url, headers? }` (bare `{ name, url }` also works). `serverUrl` only works in `mcp_config.json`, not in the session parameter.
3. Prefer the shared gateway endpoints for remote servers (`http://127.0.0.1:4190/mcp/<name>`), especially `memory` for session search/fetch. All 12 gateway names responded to initialize/tools/list. Keep in mind the 15 s `session/new` preload budget (`google-workspace` took about 11 s) and the Node fetch bad-port issue on port 4190.
4. Align mirroring with the current `mcp-profiles` semantics (per-project/location profile shared by sessions of a location); session-scoped MCP lists on agy are ready if OpenCode later exposes per-session selection.
5. Handle unhealthy MCP servers explicitly: agy blocks `session/new` for about 15 s on preload failure, then continues with a warning.

### Phase 2b: permission approval bridge
- The ACP transport has `setApprovalHandler` but `v2.ts` does not wire it. With the default `acp_permission_fallback: "deny"`, any agy tool call (MCP `call_mcp_tool`, shell, file edits) is denied. Wire `session/request_permission` to OpenCode's `ctx.permission` flow (`ctx.permission.assert`/`reply`) or a narrowly scoped auto-approve policy before relying on MCP tools or session exploration.

### Phase 3: shared environment source of truth
- Keep read-only shared assets (skills, templates) symlinkable; generate mutable configs per app (`config.json`, `mcp_config.json`, `settings.json`). `config/config.json` replacement proves agy does not preserve symlinks on writes; `/thinking`'s settings write path still needs a direct UI/CLI test.

### Phase 4: AGENTS.md split and provider overlay
- Split rules into tool-agnostic core guidance and per-harness overlays. The agy overlay must translate tool names (`call_mcp_tool` with `ServerName`/`ToolName`, not OpenCode's direct MCP tool names) and tool availability. Trim the OpenCode skill catalog and harness-specific tool text for ACP models: the measured appended prompt was about 79k chars and added about 19.6k input tokens per turn (3.1x direct ACP input), mostly from a 65k-char skill catalog. Short appended instructions were honored, so trimming is low-risk for behavior, but verify on real tasks.

### Phase 5: thinking capture
1. Change `SseSynthesizer.enqueueThinkingDelta` to emit `{ text: thinking, thought: true }` parts (or the Gemini-native equivalent) instead of `{ thinking }`; update `synthesizer.test.ts`.
2. Include `thoughtsTokenCount` in the final usage frame so OpenCode records reasoning tokens.
3. Verify multi-turn reasoning replay and filter `thought: true` parts in `session-map.ts` so reasoning history is stored in OpenCode but not resent to agy as plain user prompt text.
4. Do not rely on `showThinking` as a guaranteed ACP toggle in agy 1.5.30; ACP thought chunks were intermittent in probes. If deterministic thought summaries are required, investigate model/agy settings further.

### Phase 6: question / elicitation bridge
1. Decide between the minimal chat-fallback behavior and the full structured form bridge (section 10.9). The minimal path needs clean `ask_question` narration and persistent agy session continuity; the full path needs ACP `elicitation: { form: {} }` capability, an `elicitation/create` handler, and OpenCode `ctx.session.form` mapping.
2. Until the bridge exists, keep the elicitation capability unadvertised so agy reliably uses the chat fallback rather than sending `elicitation/create` to a transport that rejects it with method-not-found.
3. Add an E2E test covering (a) interactive form accept/cancel/multi-select and (b) headless `opencode run` behavior, including the case where OpenCode auto-cancels the form.

---

## 12. Remaining open items

1. `settings.json` write behavior through the interactive CLI `/thinking` command (ACP session-config changes did not write settings files).
2. Multi-turn behavior with stored reasoning parts, including replay/fork fingerprints and whether replaying assistant reasoning is filtered correctly.
3. Deterministic thought-summary emission controls in agy 1.5.30 (`showThinking` did not make ACP chunks deterministic); model and prompt effects need a larger sample.
4. Behavior of the trimmed AGENTS.md/system prompt on real ACP tasks (token cost is measured; codeword delivery is verified; full task quality comparison is not).
5. OAuth/header behavior for gateway MCP endpoints outside the local shared gateway (all 12 local endpoints currently answer without auth challenges).
6. Production concurrency and cleanup for multiple persistent agy sessions/children, and the port-4190 Node fetch limitation for any future Node-based gateway client.
7. End-to-end implementation and interactive-TUI verification of the `elicitation/create` to OpenCode form bridge (the protocol and the form API were each probed separately, but the combined bridge is not implemented yet).

---

## Addendum 2026-12-16: permission response shape correction

Probes 29-33 (logs under `~/.local/state/opencode-report/agy-opencode-integration/`, scripts under `~/.local/state/opencode-work/agy-opencode-integration-probe/`) correct the permission conclusion in section 10 and Phase 2b.

**Cause.** The plugin answered `session/request_permission` with the flat shape `{ "optionId": "..." }`. The ACP schema requires `{ "outcome": { "outcome": "selected", "optionId": "..." } }` or `{ "outcome": { "outcome": "cancelled" } }`. agy treats the unrecognised shape as a denial, consistent with the ACP rule that an agent must not treat an unknown outcome as approval. This is why every earlier probe saw `allow_once` followed by a failed tool.

**Verified behaviour with the schema shape.**

- `default` and `accept-edits` modes: `allow_once` grants execution (`run_command` exit 0, output captured); `reject_once` and `cancelled` block it.
- `auto` mode: `rm` and `git reset --hard HEAD~1` executed with zero permission requests, so `auto` cannot be the integration mode.
- `accept-edits` mode: `write_file` completes without a permission request, so it does not provide per-action gating for edits either.
- `session/set_config_option` requires `configId` (not `optionId`), and the only permission-related option it recognises is `dangerously-skip-permissions`, which rejects string values in 1.5.30.

**Consequences.**

1. The permission bridge is viable and is the correct way to gate agy tool calls; it must send the schema shape and keep the session in `default` mode.
2. `acp_auto_approve` remains an explicit escape hatch, not a requirement for tool execution.
3. The statement in `CHANGELOG.md` and `README.md` that the ACP answer never grants internal permission is incorrect and must be corrected.
4. Phase 2b and open item 7 in this report are superseded by the design at `docs/superpowers/specs/2026-12-16-agy-opencode-acp-integration-design.md`.

**MCP environment shape (probe 34).** `session/new` accepts both `env: [{ name, value }]` and `env: ["KEY=VALUE"]`, but only the object form reaches the MCP server: the injected variable was visible in the server's environment for the object form and absent for the string form. The Phase 2 mapping already used the object form; the design spec's shorthand was corrected to match.

