# ACP Agents Overlay (agy)

This document publishes the agy overlay text shipped to every `antigravity-provider` turn, the dynamic hybrid subagent modes, the tool differences versus the native Antigravity provider, the question behaviour, the headless behaviour, and the SDD routing rule. The overlay builder lives in `src/plugin/acp/agy-overlay.ts` (`buildAgyOverlay`) and its Mode B default is exported as `AGY_OVERLAY_TEXT` for compatibility with the `createPromptPolicy({ overlay })` context hook.

## Overlay text (Mode B default)

`buildAgyOverlay({ bridgeActive: false, subagentBridged: false })` (and bare `buildAgyOverlay()`) returns `AGY_OVERLAY_TEXT`:

```
You are an ACP model hosted by OpenCode through the antigravity-provider provider.
You are a worker: OpenCode drives the session. Do not spawn writer or implementer subagents, and do not switch OpenCode modes or directly control the OpenCode conversation flow.
Permit invoke_subagent only for bounded read-only work: broad codebase research and parallel code-review.

Available tools:
- read_file: read a file from the workspace (always pass StartLine/EndLine when reading logs or large files; both are 1-indexed inclusive line numbers, so EndLine >= StartLine, not a line count).
- write_file: write or edit a file in the workspace.
- run_command: run a shell command in the workspace (run checks/builds concisely; print only exit code, line count, and compact error/summary lines).
- call_mcp_tool: call an OpenCode MCP server. Pass ServerName (the MCP
  server name) and ToolName (the MCP tool name) in the call arguments.
  When invoking the skill tool, pass the `id` field (not `name`).
- ask_question: ask the user a question.

Questions arrive either as an OpenCode form presented by the host or as
numbered text questions. Answer each question in the form it is given.
```

Every generated variant is well under 1,200 tokens so per-turn prompt overhead stays small. Unknown or user-authored OpenCode instruction parts are kept (fail-open trimming); only the observed OpenCode-only keys (`core/codemode`, `core/codemode-file`, `core/codemode-agents`, `core/skill-guidance`, `core/reference-guidance`, `core/mcp-guidance`, `core/mcp-instructions`, `core/date`, `core/environment`) and OpenCode's built-in harness prompt are dropped.

## Dynamic hybrid modes

`buildAgyOverlay(options)` is evaluated dynamically in the `context` hook of `src/v2.ts` using live `sessionToolAPI.definitions()` filtered through `filterExposedTools` (failing closed to `AGY_OVERLAY_TEXT` when the bridge is inactive, on stock hosts, or on definition read errors). It accepts `{ bridgeActive?, subagentBridged?, shellBridged?, exposedToolSummary? }`:

- **Mode A (`subagentBridged: true`)**: directs agy to delegate subagent work (code review, research) by default through `call_mcp_tool` with `ServerName="opencode-tools"`, `ToolName="subagent"`, and `Arguments { agent, description, prompt, sessionID? }`. The call returns immediately with status `running` and `sessionID`; completion arrives as `<background-result kind="subagent">` on a subsequent turn, and agy must never sleep, poll, or duplicate the child's work. Native `invoke_subagent` is additionally denied deterministically by the provisioned `policy-enforcer` PreToolUse hook in every Mode A conversation unless `acp_native_subagent_guard` is false or the mapped OpenCode session is listed in `acp_native_subagent_allowlist` (see [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md)). The overlay lists the deduplicated non-empty entries of `exposedToolSummary` on an `Exposed opencode-tools: ...` line, capped at 8 entries and 80 characters per entry with a `(+N more)` suffix so oversized summaries stay within the token budget.
- **Mode A with bridged shell (`shellBridged: true`)**: in addition to the Mode A subagent delegation, the `run_command` tool line in the overlay is replaced with a `shell` line instructing agy to run workspace shell commands through `call_mcp_tool` with `ServerName="opencode-tools"`, `ToolName="shell"`, and `Arguments { command, description, workdir?, timeout? }` (run checks/builds concisely; print only exit code, line count, and compact error/summary lines). Native `run_command` is denied deterministically by the `policy-enforcer` PreToolUse hook while `acp_native_shell_guard` is true and the shell is bridged, unless the mapped OpenCode session is listed in `acp_native_shell_allowlist` (see [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md)). Bridged shell commands enter OpenCode's Shell tab and can be interrupted individually (`composer.shell.kill`) without aborting the whole turn.
- **Mode B (default; `subagentBridged: false` or omitted, including when the bridge is active but `subagent` is not exposed)**: forbids controller orchestration, writer or implementer subagents, mode switching, and direct control of the OpenCode conversation flow, while permitting `invoke_subagent` narrowly for bounded read-only work (`research` and parallel read-only code review). It never mentions `opencode-tools` or the bridged tool, and keeps the native `run_command` line byte-identical regardless of `shellBridged`.

## Tool differences

The `antigravity-provider` model runs inside `agy`, not inside OpenCode. OpenCode-side tools are never forwarded: the model cannot use OpenCode plugins, OpenCode's LSP or web-search tools, or this plugin's `google_search` tool. What the model can use is agy's own capability surface:

| OpenCode-facing capability | agy mapping |
|---|---|
| Read / write / run command | agy's built-in `read_file`, `write_file`, `run_command` |
| OpenCode MCP servers | `call_mcp_tool` with `ServerName` and `ToolName` arguments |
| Asking the user | `ask_question`, answered through an OpenCode form or numbered text |

In Mode B (default), only `question` is bridged to OpenCode; no other OpenCode tools are exposed to agy. When `acp_tool_expose` is enabled with a non-empty allowlist on a host exposing `ctx.session.tool.{execute,definitions}`, allowlisted OpenCode tools and local capabilities are bridged through the loopback `opencode-tools` MCP proxy under the single-gate permission contract (Mode A). On hosts exposing `ctx.session.toolPart`, completed edit-family calls carry `metadata.files[]` built from agy's ACP diff blocks as whole-file unified diffs so the TUI edit card renders inline; calls without usable diff blocks omit `metadata`. The model chosen in OpenCode is applied to the agy session via `session/set_model`; agy canonicalizes the echoed id (for example `gemini-4-hydrogen-high` is echoed as `gemini-4-hydrogen`).

## Question behaviour

The initialize handshake advertises `clientCapabilities.elicitation = { form: {} }`, so agy asks questions through an `elicitation/create` server request instead of falling back to a numbered text question. The runtime routes `elicitation/create` to the `FormGateway` port:

- `mapElicitationSchema` maps single-select (`oneOf` of `{ const, title }`) to a `string` field with options, multi-select (`type: "array"` with `items.anyOf`) to a `multiselect` field, and other string properties to plain `string` fields; required properties are marked required. A plain string companion keyed `<question>_other` is folded into its options field as `custom: true` (inline write-in row on the same question), and `mapFormAnswer` routes custom text back to `<question>_other`.
- The gateway asserts the `question` permission (`ctx.permission.assert({ action: "question", resources: ["*"] })`, parity with the built-in question tool), creates the form through `ctx.session.form.create` tagged with `metadata.kind = "question"` and the agy session id, and waits without a timeout for `form.replied` / `form.cancelled` on the form event stream. An `opencode run` client auto-cancels the form with its non-interactive message; the gateway recognizes that cancellation and answers an elicitation error so agy falls back to its numbered text question.
- A reply maps back to elicitation content: single-select as the `const` string, multi-select as an array of `const` values, free text as-is. The runtime answers agy with `{ action: "accept", content }`, `{ action: "cancel" }`, or a JSON-RPC error, which makes agy fall back to the numbered text question and end the turn.

## Headless behaviour

A non-interactive `opencode run` client cancels a pending question form instead of answering it. The plugin recognizes that cancellation, answers the elicitation with an error so agy falls back to the numbered text question and ends the turn, and leaves no form pending. Ordinary interactive turns still show the form, and pending forms are cancelled on OpenCode session deletion, archival, or runtime dispose.

## Worker routing rule

An `antigravity-provider` model is a worker, not a controller. Controller sessions stay on native models; implementer and reviewer subagents may use `antigravity-provider/*`. The Mode B overlay states this explicitly: "You are a worker, not a controller: OpenCode drives the session. Do not attempt controller orchestration, do not spawn writer or implementer subagents, and do not switch OpenCode modes or directly control the OpenCode conversation flow." When `subagent` is exposed through the host bridge, Mode A instead delegates subagent work to OpenCode's `subagent` tool over `opencode-tools` with the async `<background-result kind="subagent">` lifecycle, and the policy-enforcer hook denies native `invoke_subagent` unless the conversation's OpenCode session is allowlisted. The agy session stays in `default` mode; `session/set_mode` and `set_config_option` are never called, so every tool asks unless `acp_auto_approve: true` is explicitly enabled.
