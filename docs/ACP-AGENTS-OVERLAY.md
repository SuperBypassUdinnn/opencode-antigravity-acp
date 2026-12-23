# ACP Agents Overlay (agy)

This document publishes the agy overlay text shipped to every `antigravity-acp` turn, the tool differences versus the native Antigravity provider, the question behaviour, the headless behaviour, and the SDD routing rule. The overlay text itself lives in `src/plugin/acp/agy-overlay.ts` (`AGY_OVERLAY_TEXT`) and is appended to the trimmed OpenCode system prompt on each new agy session.

## Overlay text

```
You are an ACP model hosted by OpenCode through the antigravity-acp provider.
You are a worker, not an SDD controller: OpenCode drives the session. Do not
attempt to switch modes, spawn subagents, or control the OpenCode conversation.

Available tools:
- read_file: read a file from the workspace.
- write_file: write or edit a file in the workspace.
- run_command: run a shell command in the workspace.
- call_mcp_tool: call an OpenCode MCP server. Pass ServerName (the MCP
  server name) and ToolName (the MCP tool name) in the call arguments.
- ask_question: ask the user a question.

Questions arrive either as an OpenCode form presented by the host or as
numbered text questions. Answer each question in the form it is given.
```

The overlay is under 1,200 tokens so per-turn prompt overhead stays small. It is added by `createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })` via the `context` hook registered with `providerID: "antigravity-acp"`. Unknown or user-authored OpenCode instruction parts are kept (fail-open trimming); only the observed OpenCode-only keys (`core/codemode`, `core/skill-guidance`, `core/reference-guidance`, `core/mcp-instructions`) are dropped.

## Tool differences

The `antigravity-acp` model runs inside `agy`, not inside OpenCode. OpenCode-side tools are never forwarded: the model cannot use OpenCode plugins, OpenCode's LSP or web-search tools, or this plugin's `google_search` tool. What the model can use is agy's own capability surface:

| OpenCode-facing capability | agy mapping |
|---|---|
| Read / write / run command | agy's built-in `read_file`, `write_file`, `run_command` |
| OpenCode MCP servers | `call_mcp_tool` with `ServerName` and `ToolName` arguments |
| Asking the user | `ask_question`, answered through an OpenCode form or numbered text |

Only `question` is bridged to OpenCode; no other OpenCode tools are exposed to agy. The model chosen in OpenCode is applied to the agy session via `session/set_model`; agy canonicalizes the echoed id (for example `gemini-4-hydrogen-high` is echoed as `gemini-4-hydrogen`).

## Question behaviour

The initialize handshake advertises `clientCapabilities.elicitation = { form: {} }`, so agy asks questions through an `elicitation/create` server request instead of falling back to a numbered text question. The runtime routes `elicitation/create` to the `FormGateway` port:

- `mapElicitationSchema` maps single-select (`oneOf` of `{ const, title }`) to a `string` field with options, multi-select (`type: "array"` with `items.anyOf`) to a `multiselect` field, and other string properties to plain `string` fields; required properties are marked required.
- The gateway asserts the `question` permission (`ctx.permission.assert({ action: "question", resources: ["*"] })`, parity with the built-in question tool), creates the form through `ctx.session.form.create` tagged with `metadata.kind = "question"` and the agy session id, and waits without a timeout for `form.replied` / `form.cancelled` on the form event stream. An `opencode run` client auto-cancels the form with its non-interactive message; the gateway recognizes that cancellation and answers an elicitation error so agy falls back to its numbered text question.
- A reply maps back to elicitation content: single-select as the `const` string, multi-select as an array of `const` values, free text as-is. The runtime answers agy with `{ action: "accept", content }`, `{ action: "cancel" }`, or a JSON-RPC error, which makes agy fall back to the numbered text question and end the turn.

## Headless behaviour

A non-interactive `opencode run` client cancels a pending question form instead of answering it. The plugin recognizes that cancellation, answers the elicitation with an error so agy falls back to the numbered text question and ends the turn, and leaves no form pending. Ordinary interactive turns still show the form, and pending forms are cancelled on OpenCode session deletion, archival, or runtime dispose.

## SDD routing rule

An `antigravity-acp` model is a worker, not an SDD controller. SDD controller sessions stay on native models; implementer and reviewer subagents may use `antigravity-acp/*`. The overlay states this explicitly: "You are a worker, not an SDD controller: OpenCode drives the session. Do not attempt to switch modes, spawn subagents, or control the OpenCode conversation." The agy session stays in `default` mode; `session/set_mode` and `set_config_option` are never called, so every tool asks unless `acp_auto_approve: true` is explicitly enabled.
