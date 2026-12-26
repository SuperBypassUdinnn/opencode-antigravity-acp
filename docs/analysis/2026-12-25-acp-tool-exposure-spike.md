# ACP Tool Exposure Spike Findings

Date: 2026-12-25
Status: S1 passed; S2 blocked on stock host (provider-stream alternative requires unmerged upstream PR #71839); S3, S5, and S6 findings recorded; S4 denial and target binding passed, headless and auxiliary isolation verified by code inspection; upstream evidence posted to `anomalyco/opencode#47541` (comment 8068678677); no bridge implementation on stock host
Scope: feasibility probes for `docs/superpowers/specs/2026-12-25-acp-tool-exposure-boundary-design.md` (Sections 5 and 6)
Environment: agy 1.6.3 at `/usr/bin/agy`, OpenCode v2.6.7, `@opencode/plugin` 2.1.2, isolated `--gemini-dir` under `/tmp/opencode`, default profile credentials. No user config or credentials were modified. All `agy acp` and MCP child processes were terminated after each run.

## Summary

| Gate | Result | Evidence |
| --- | --- | --- |
| S1 mechanism | PASS | A session-scoped stdio MCP server proxies a tool call from agy to a host HTTP endpoint and returns its result in the same turn across `session/new`, `session/load`, and `session/fork`. |
| S2 host execution | BLOCKED on stock host | The installed plugin API exposes tool definitions and their raw `execute` functions but no public API to execute a tool in a live session with normal permission, hook, and transcript behavior. A provider-stream bridge pattern exists in the OpenChamber Antigravity plugin, but it depends on the unmerged upstream settlement/withdrawal hooks in `anomalyco/opencode#71839`; stock OpenCode v2.6.7 lacks those hooks. |
| S3 scope and naming | PARTIAL | agy namespaces MCP tools under the server name, disambiguates duplicate server names with a `_<suffix>` suffix, and materializes descriptors under `<gemini-dir>/antigravity-cli/mcp/<server>/<tool>.json`. The model calls `call_mcp_tool` with `{ ServerName, ToolName, Arguments }`. A unique bridge server name avoids collision; the first allowlist and overlay wording remain to choose. |
| S4 permissions | PASS for denial and target binding | A `reject_once` permission answer prevented the MCP server and host bridge from being called and the tool call ended `failed` while the turn completed. Permission and tool-call payloads are identical for name, kind, title, rawInput, args, and toolCallId, so approval target binding matches. Headless behavior uses the existing permission gateway; auxiliary isolation is enforced by deny-all settings including `mcp(*)`. |
| S5 display | PARTIAL | Bridged calls arrive as agy `call_mcp_tool` notifications, not OpenCode tool parts. Current display mapping leaves `call_mcp_tool` unmapped and redacts its input, so narration shows the generic title. Display-only parts via `anomalyco/opencode#73708` would need a bridge mapping; a provider-stream bridge would produce native OpenCode tool parts but requires #71839. |
| S6 MCP coexistence | PASS for coexistence and load updates | A bridge server and a user MCP server coexist in one session and both are callable. Duplicate server names are disambiguated by agy. `session/load` can add a server that was absent at creation and remove one that was present. The plugin's current MCP cache and `rebuiltMcpServers` path must include the bridge server on every establishment path and record it; in-process session reuse does not pick up changes until reload or respawn. |

## S1: MCP bridge mechanism

### Method

Probe script: `~/.local/state/opencode-work/acp-tool-exposure-spike/spike-s1-mcp-bridge.mjs`
MCP server: `~/.local/state/opencode-work/acp-tool-exposure-spike/mini-bridge-mcp.mjs`
Evidence log: `~/.local/state/opencode-report/acp-tool-exposure/spike-s1.log`

The probe started a local HTTP endpoint on `127.0.0.1` that stood in for the OpenCode plugin host. It registered a session-scoped stdio MCP server in `session/new` `mcpServers` with `BRIDGE_URL` and `BRIDGE_TOKEN` environment entries. The MCP server exposed `opencode_bridge_echo`; on `tools/call` it posted `{ tool, arguments }` to the host endpoint with the token header and returned the host's content array as the MCP result.

The agy child ran without `--dangerously-skip-permissions`, so the permission flow was exercised. The client answered `session/request_permission` with the ACP outcome shape used by the plugin (`{ outcome: { outcome: "selected", optionId } }`).

Three turns were run:

1. `session/new` with `mcpServers: [server]`.
2. Process restart, `session/load` with the same `sessionId` and `mcpServers: [server]`.
3. `session/fork` with `mcpServers: [server]`, followed by a prompt on the forked session.

Each prompt asked the model to call `opencode_bridge_echo` with a unique token and reply with the tool output.

### Evidence

- `session/new`, `session/load`, and `session/fork` all completed with `stopReason: "end_turn"`.
- Host endpoint received three calls:
  - `new:S1PASS` -> `HOST_OK[1] tool=opencode_bridge_echo text=new:S1PASS`
  - `load:S2PASS` -> `HOST_OK[2] tool=opencode_bridge_echo text=load:S2PASS`
  - `fork:S3PASS` -> `HOST_OK[3] tool=opencode_bridge_echo text=fork:S3PASS`
- Each turn's final assistant text contained the exact host-returned token, proving the result re-entered the agy turn and the model continued after the tool call.
- A `session/request_permission` request arrived before each MCP call with `allow_once` and `reject_once` options; the allow path completed the call.
- MCP log confirmed `BRIDGE_URL` and the token environment entries reached the child (`hasToken=true`).
- Tool names are not exposed directly: agy first called its built-in `read_file` on `<gemini-dir>/antigravity-cli/mcp/opencode-bridge/opencode_bridge_echo.json`, then called `call_mcp_tool` with title `MCP Tool opencode_bridge_echo`.
- agy sent MCP `server/discover` (protocol `2026-07-28`) before `initialize`; an error response to `server/discover` was tolerated and `initialize` (`2025-11-25`) followed.
- `tools/call` carries `_meta` including `antigravity.google/conversation_id` (the agy conversation id), `root_conversation_id`, `artifacts_dir`, and a `progressToken`. A host bridge can use the conversation id to resolve the owning OpenCode session through the plugin's existing agy-to-OpenCode session map.
- `session/load` spawned a fresh MCP child process; `session/fork` reused the loaded child process and passed the forked conversation id in `_meta`.

### Verdict

S1 PASS. A plugin-hosted local MCP bridge is a viable supported extension mechanism for exposing tools to agy while agy keeps its own loop. The bridge must be reachable from the agy child (localhost HTTP or stdio proxy), and every session establishment path must pass the same `mcpServers` list.

## S2: Host execution of OpenCode tools

### Method

Inspection of the installed host surface:

- `@opencode/plugin` 2.1.2 `Context` (`node_modules/@opencode/plugin/dist/promise/plugin.d.ts`) exposes `session`, `permission`, and `tool`, among others.
- `SessionDomain` (`.../promise/session.d.ts`) exposes `SessionApi` methods plus `session.hook`. `SessionApi` in `@opencode/client` has no tool-execution operation.
- `ToolDomain` (`.../promise/tool.d.ts`) exposes `transform`, `reload`, `list`, and `hook` only. `list()` returns tool definitions whose `execute` function is wrapped by the promise adapter (`.../promise/adapter.js`).
- The adapter's `promiseExecutor` only runs the tool's own Effect with converted `progress`; it does not assert permissions, emit tool events, or run `execute.before`/`execute.after` hooks.
- Tool hooks are registered separately on the host (`ctx.tool.hook("execute.before" | "execute.after")`), and session transcript events (`session.tool.*`) are core runner outputs. There is no public plugin API to execute a tool in a live session or publish those events.
- The client/OpenAPI surface exposes no tool execution endpoint.

### Verdict

S2 BLOCKED for generic OpenCode tool execution. Calling `ctx.tool.list()[id].execute(...)` directly would invoke the tool body with a synthesized context and bypass the permission assertion, execution hooks, approval target binding, and transcript/tool-part recording. That violates invariant I6 and must be rejected.

A plugin-only bridge can still expose narrow capabilities that the plugin itself owns (for example form-backed question handling through `ctx.session.form`, or another domain API the host documents), but it cannot generically forward arbitrary OpenCode, LSP, or third-party plugin tools with normal semantics.

### Upstream landscape

The repository owner's upstream issue `anomalyco/opencode#73708` requests a plugin API for display-only tool parts from external agent runtimes. It is open with one maintainer-bot reply and covers display, not tool execution. Related upstream requests found during this spike:

- `anomalyco/opencode#47541`: request-scoped tool execution for provider plugins, with a proposed `ProviderToolRuntime.execute({ id, name, input, signal })` that runs through the normal pipeline. This is the closest existing request to the generic execution API needed here.
- `anomalyco/opencode#71835` and draft PR `anomalyco/opencode#71839`: provider-stream tool settlement and withdrawal hooks for an ACP provider plugin that exposes OpenCode tools to Antigravity through MCP. The PR is open and unmerged as of 2026-12-25.
- `anomalyco/opencode#66032`: session-scoped tool invocation for user-triggered plugin actions.
- `anomalyco/opencode#70022`: metadata on provider-executed tool results for ACP diff views.

### Provider-stream bridge alternative

The OpenChamber Antigravity plugin (`mattv8/openchamber-plugins`, `plugins/antigravity`) demonstrates a different bridge pattern that avoids a generic `ctx.session.tool.execute` API:

1. It starts a local HTTP MCP server with a random server name (`opencode-<hex>`) and bearer token, and passes it to agy as an HTTP MCP server.
2. `tools/list` returns the OpenCode tools from the current provider request.
3. On `tools/call`, it emits a `tool-call` stream part for the real OpenCode tool name and input, so OpenCode's normal runner executes the tool with permissions, hooks, and transcript recording.
4. It attaches per-call settlement and withdrawal controls through symbols from PR #71839 so it can reply to the pending MCP request when that specific tool finishes or expires.

This pattern is attractive because it yields native OpenCode tool parts and uses the normal tool pipeline without a new execution API. However, it is not available to a plugin install on stock OpenCode v2.6.7: `@opencode/plugin` 2.1.2 has no settlement or withdrawal exports, and the installed OpenCode binary contains neither `@opencode/plugin/tool-settlement` nor `@opencode/plugin/tool-withdrawal`. Without those hooks, a provider plugin cannot reliably settle individual MCP tool calls while the provider stream is open, especially with concurrent calls or approval timeouts. It also depends on the provider stream being able to emit tool calls and receive their results within the same turn.

### Minimal upstream host API needed

A core host API is required before generic tool exposure can ship safely. Minimal shape:

```ts
ctx.session.tool.execute({
  sessionID: string
  tool: string
  input: unknown
  callID?: string
}): Promise<{
  status: "completed" | "error"
  content?: string | Array<{ type: "text"; text: string }>
  metadata?: Record<string, unknown>
  error?: { message: string }
}>
```

The call must execute inside the owning session runner so it:

1. resolves the tool after all transforms and verifies it is available to that session/agent,
2. evaluates the normal permission rules and waits for a decision like any other tool call,
3. runs `execute.before` and `execute.after` hooks,
4. emits the canonical `session.tool.*` events and projects the tool part into the transcript,
5. supplies the real `ToolContext` (`sessionID`, `agent`, `messageID`, `callID`, `signal`, `progress`),
6. returns a structured result or error without leaking internal Effect types.

Until that API exists (or core ships native ACP tool bridging, or PR #71839 lands and the provider-stream path is verified on a released host), the plugin bridge must fail closed for generic tool forwarding. Do not open a duplicate execution API request: add the ACP use case and evidence to `anomalyco/opencode#47541` and reference `#73708` for display-only parts.

## S3: Scope and naming

### Method

Probe script: `~/.local/state/opencode-work/acp-tool-exposure-spike/spike-s3-s5-s6.mjs`
MCP server: `~/.local/state/opencode-work/acp-tool-exposure-spike/mini-mcp-echo.mjs`
Evidence log: `~/.local/state/opencode-report/acp-tool-exposure/spike-s3-s5-s6.log`
Event dump: `~/.local/state/opencode-report/acp-tool-exposure/spike-s3-s5-s6-events.json`

The probe registered two stdio MCP servers in one `session/new`: `spike-bridge` exposing `bridge_echo` and `spike-user` exposing `user_echo`. It prompted the model to call each tool and inspected the descriptor files under `<gemini-dir>/antigravity-cli/mcp/`. A second phase registered two servers both named `dup` exposing `dup_one` and `dup_two`.

### Evidence

- Both servers were callable in the same session; each call returned its own prefix (`BRIDGE:A:B`, `USER:A:U`).
- Descriptor files were materialized per server and tool:
  - `antigravity-cli/mcp/spike-bridge/bridge_echo.json`
  - `antigravity-cli/mcp/spike-user/user_echo.json`
- The model does not call MCP tool names directly. It calls agy's built-in `call_mcp_tool` with `rawInput` `{ ServerName, ToolName, Arguments }`, `kind: "execute"`, and title `MCP Tool <tool>`.
- With duplicate server names, agy renamed the second server to `dup_bbb76a85` and stored its descriptor under `antigravity-cli/mcp/dup_bbb76a85/dup_two.json`. The permission request and tool call used the disambiguated `ServerName`, and only the second server received the call.

### Verdict

S3 PARTIAL. MCP tools are namespaced by server name and do not collide with agy built-in tool names. A bridge server should still use a unique name (for example `opencode-<hex>`) so agy never disambiguates it and permission resources keep the configured server name. The first allowlisted tool set and overlay wording remain design choices.

## S4: Permission denial and target binding

### Method

Probe script: `~/.local/state/opencode-work/acp-tool-exposure-spike/spike-s4-deny.mjs`
Evidence log: `~/.local/state/opencode-report/acp-tool-exposure/spike-s4-deny.log`

Same MCP bridge setup as S1, but the client answered `session/request_permission` with `reject_once`.

### Evidence

- One permission request arrived with `allow_once,reject_once`.
- The host endpoint received zero calls (`hostCallCount: 0`).
- The MCP log contained no `tools/call`.
- The `call_mcp_tool` tool call ended with status `failed`; the turn still ended with `stopReason: "end_turn"` and empty assistant text.
- The permission request payload and the subsequent `tool_call` notification carried identical `name` (`call_mcp_tool`), `kind` (`execute`), `title` (`MCP Tool bridge_echo`), `rawInput` (`{ ServerName, ToolName, Arguments }`), `args`, and `toolCallId`. The existing approval-target binding guard compares these normalized fields and will not false-cancel a bridged call.
- `mapPermissionRequest` maps the call to action `mcp` with resource `<ServerName>/<ToolName>`.
- Headless behavior uses the same OpenCode permission gateway (`ctx.permission.assert`) as existing agy tool calls; no separate bridge permission path is introduced. Live headless verification was not re-run in this spike.
- Auxiliary isolation is enforced by the existing auxiliary guard, whose deny-all settings include `mcp(*)`, and by the auxiliary connection answering every permission request cancelled. The bridge server should still be omitted from auxiliary sessions as defense in depth.

### Verdict

S4 PASS for denial and target binding. The ACP permission request gates the MCP tool call before it reaches the MCP server or host bridge. Denial prevents execution, and approval target binding matches the notification payload. Headless and auxiliary behavior rely on the existing permission gateway and auxiliary guard; live headless verification remains open.

## S5: Display

### Method

Probe script: `~/.local/state/opencode-work/acp-tool-exposure-spike/spike-s5-notifications.mjs`
Evidence log: `~/.local/state/opencode-report/acp-tool-exposure/spike-s5-notifications.log`
Event dump: `~/.local/state/opencode-report/acp-tool-exposure/spike-s5-tool-updates.json`

The probe captured the full `tool_call` and `tool_call_update` notifications for a bridged MCP call and compared them with the permission request payload.

### Evidence

- agy first emitted a `read_file` call for the cached descriptor `<gemini-dir>/antigravity-cli/mcp/spike-bridge/bridge_echo.json`.
- The bridged call itself arrived as:
  - `sessionUpdate: "tool_call"`, `name: "call_mcp_tool"`, `kind: "execute"`, `title: "MCP Tool bridge_echo"`, `status: "pending"`, `rawInput: { ServerName: "spike-bridge", ToolName: "bridge_echo", Arguments: { text: "S5:HELLO" } }`
  - followed by `tool_call_update` with `status: "in_progress"` and then `status: "completed"`, `rawOutput: "BRIDGE:S5:HELLO"`, and a content block carrying the same text.
- The permission request's `toolCall` object matched the notification on `name`, `kind`, `title`, `rawInput`, `args`, and `toolCallId`.
- Current `mapToolForDisplay("call_mcp_tool")` has no entry for `call_mcp_tool`, so display-only parts would use the generic name with all input redacted; narration shows the title `MCP Tool bridge_echo`.
- A provider-stream bridge would emit a real OpenCode tool call instead, producing a native OpenCode tool part with the actual tool name and input, but that path requires upstream PR #71839.

### Verdict

S5 PARTIAL. Bridged MCP calls are visible only as agy `call_mcp_tool` notifications on stock hosts. Display-only parts via `anomalyco/opencode#73708` would need a bridge-specific mapping to show the real tool name and arguments; native OpenCode tool parts require the provider-stream path and its upstream host support.

## S6: MCP coexistence and session updates

### Method

Same probe script and evidence log as S3. Phase A registered a bridge server and a user MCP server in one session. Phase C created a session with server A only, restarted agy, loaded the session with servers A and B, then restarted and loaded it with server A only.

### Evidence

- Phase A: both `spike-bridge` and `spike-user` were callable in the same session; each server received only its own call.
- Phase B: duplicate server names were disambiguated by agy (`dup` and `dup_bbb76a85`); both MCP child processes started, and the call reached only the disambiguated server.
- Phase C:
  - `session/new` with server A only: `a_echo` call succeeded (`A:C:A1`).
  - `session/load` with servers A and B: `b_echo` call succeeded (`B:C:B1`), so a server absent at creation can be added on load.
  - `session/load` with server A only after B had been used: the model replied `TOOL_UNAVAILABLE` and server B received no new call. The descriptor file for B remained on disk under the shared gemini dir, but the loaded session no longer exposed the tool.
- Current plugin behavior to account for:
  - `resolvedMcpServers()` caches the catalog list for the connection lifetime and resets only on respawn.
  - `rebuiltMcpServers()` filters the recorded server names against the current catalog, so a plugin-owned bridge server must be synthesized into both the resolved and rebuilt lists and recorded in the session record.
  - In-process session reuse does not call `session/load`; enabling the bridge for an existing session requires a reload/respawn path or establishing the session with the bridge server present.

### Verdict

S6 PASS for coexistence and load updates. A bridge server can coexist with mirrored OpenCode MCP servers and can be added or removed through `session/load`. Implementation must include the bridge server in every establishment path (`session/new`, `session/load`, `session/fork`), persist its name in the session record, and handle the connection-level cache and in-process reuse limitation.

## Implementation decision

No plugin bridge is implemented on stock OpenCode v2.6.7:

- A narrow plugin-owned bridge has no useful first tool. The only plugin-owned interaction the plugin already exposes is the question flow through ACP elicitation (`ask_question` and forms), which does not need an MCP bridge.
- Generic OpenCode tool exposure waits on `anomalyco/opencode#47541` (request-scoped tool execution API) or `anomalyco/opencode#71839` (provider-stream settlement and withdrawal hooks).
- Display-only tool parts wait on `anomalyco/opencode#73708`.
- The ACP use case and spike evidence were added to `anomalyco/opencode#47541` in comment `8068678677` (`https://github.com/anomalyco/opencode/issues/47541#issuecomment-8068678677`). No duplicate execution API issue was opened.

Revisit the bridge design when one of those upstream changes is available on a released OpenCode host.

## Open follow-ups

- S3: choose the first allowlisted tool set and update the overlay wording so it describes `call_mcp_tool` server/tool arguments only for servers actually exposed.
- S4: run a live headless permission test against OpenCode when the bridge implementation is wired; keep auxiliary sessions free of the bridge server as defense in depth.
- S5: choose between display-only mapping for `call_mcp_tool` (requires `anomalyco/opencode#73708`) and the provider-stream native tool-part path (requires `anomalyco/opencode#71839`).
- S6: design bridge server naming (unique `opencode-<hex>` or reserved name checked against the catalog), record persistence, and reload behavior for existing sessions.
- S2: track `#47541` for the request-scoped execution API, `#71839` for provider-stream settlement and withdrawal, and `#73708` for display-only tool parts.

## Reproduction notes

The probe scripts and evidence live outside the repository under `~/.local/state/opencode-work/acp-tool-exposure-spike/` and `~/.local/state/opencode-report/acp-tool-exposure/`. Runtime directories under `/tmp/opencode/acp-tool-exposure-spike*` are disposable. The probes made no repository code changes and used fresh `--gemini-dir` roots for every run. The OpenChamber Antigravity plugin reference was inspected read-only from `mattv8/openchamber-plugins` (`plugins/antigravity/src/plugin/bridge/index.ts`, `language-model.ts`, `bridge/guidance.ts`) and copied only to `/tmp/opencode/openchamber-antigravity-ref/` for reading.
