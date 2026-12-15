# ACP Tool Execution & Model Fidelity — Design Spec

- Date: 2026-12-15
- Repository: `opencode-antigravity-auth` (plugin for OpenCode; the `antigravity-acp` transport drives the official `agy` CLI over ACP)
- Status: design for review; no code changed yet
- Related: `docs/superpowers/plans/2026-12-14-acp-child-lifecycle-hardening.md` (shipped in v2.5.0), PR #22 (PATH delimiter hotfix)

## 1. Problem

The user asked how flexible an `agy`-backed model is inside OpenCode. Live probing on this host (agy 1.5.30, eligible account) established the boundary and two concrete gaps:

**Boundary (by design, keep):** OpenCode-side tools are never forwarded to agy. The transport sends only `body.contents` over ACP; tool definitions from OpenCode (including plugins such as `operator`, and this plugin's own `google_search` tool) never reach the model. A live turn through OpenCode showed **zero OpenCode tool parts**; all tool activity came from agy and arrived as text narration (`[tool] ... in_progress -> failed`).

**Gap A — model fidelity:** the plugin calls `session/new` without a model, so agy always uses its default (`gemini-4-neon-high`), regardless of the model selected in OpenCode (`antigravity-acp/gemini-4-hydrogen-high`). agy supports `session/set_model` over ACP (returns `{}`); its effect is not yet verified (`session/state` is not implemented by agy).

**Gap B — tool execution never runs:** over ACP, agy's `run_command` tool ends `status=failed` with
`permission check failed for unsandboxed "...": user denied permission to run command`.
The ACP `session/request_permission` answer (our `acp_permission_fallback`) is **not** an internal grant: even when we answer `allow_once`, agy's own permission manager denies. The same command runs fine in agy's native CLI (`agy --print`), and over ACP it executes successfully only when agy is spawned with `--dangerously-skip-permissions` (verified: `status=completed`, `Command exited with code 0`, side-effect file created).

So today an ACP model in OpenCode is **chat-only**: text turns work, agy's tools never execute, and the model used is agy's default rather than the one selected in OpenCode.

## 2. Goals

1. **Model fidelity:** the model selected in OpenCode (`antigravity-acp/<modelId>`) is applied to the agy session via `session/set_model` after `session/new` (and after respawn/fork/load), so the turn runs on the chosen model.
2. **Opt-in tool execution:** a new configuration key `acp_auto_approve` (default `false`) spawns the agy child with `--dangerously-skip-permissions` when `true`, letting agy execute its own tools in the workspace. Default stays `false`: ACP models remain chat-only unless the user explicitly opts in. The ACP-level `acp_permission_fallback` keeps controlling the ACP handshake answer and is unchanged.
3. **No regression:** default behaviour (chat-only, permission fallback deny) must stay byte-identical; text turns, session mapping, and the wire path are untouched.

## 3. Non-goals

- Making OpenCode-side tools (plugins like `operator`, LSP, the plugin's `google_search`) available to ACP models — impossible by design; the transport forwards prompt content only.
- Interactive per-command approval relayed into OpenCode's UI (v1 has no bridge; the ACP callback lacks the sessionID/requestID the plugin permission API needs).
- Cross-instance child caps; host-side watcher cost; agy's MCP registry trimming (handled by the scope work in v2.5.0).
- Terminal/fs client capabilities: probes showed agy sends no `terminal/*` or `fs/*` requests for `run_command` even with those capabilities advertised; it executes locally in the child. A spike task will confirm whether file tools need client `fs/*` methods.

## 4. Confirmed decisions (user-approved 2026-12-15)

| # | Decision | Confirmed |
|---|----------|-----------|
| D1 | Tool execution policy | `acp_auto_approve: boolean`, default `false`; when `true` the child is spawned with `--dangerously-skip-permissions`. Task 1 additionally checks whether scoped grants via `session/set_config_option` work and are safer; if so they may replace the global flag in a later change. |
| D2 | Model fidelity | Always call `session/set_model` after `session/new` (and after respawn/load/fork) with the OpenCode-requested model id; a rejected id is ignored silently. |
| D3 | ACP permission answer | Unchanged: `acp_permission_fallback` (default `deny`) answers `session/request_permission`; it never grants internal permission. Documented explicitly. |
| D4 | Capability advertisement | Keep `terminal: false` and `fs` read/write `false` unless Task 1 shows agy needs them for file tools. |
| D5 | Release | Fold into 2.5.0 (not yet published to npm) by extending its CHANGELOG entry. |

## 5. Evidence (probes run 2026-12-15 on this host)

- Text turn over ACP through OpenCode: `OK` (works).
- Shell turn over ACP, default config: tool statuses `in_progress -> pending -> in_progress -> failed`; failure text `permission check failed for unsandboxed ... user denied permission to run command`; no side effect; zero OpenCode tool parts.
- Same with `session/set_model` accepted: identical failure (permission, not model, is the blocker).
- Same with client `terminal: true` advertised: agy sends no `terminal/*` requests; still failed.
- Same with `session/new` carrying `model`: `currentModelId` still reported `gemini-4-neon-high` (so `session/new`'s model param does not select; `session/set_model` is the lever).
- agy spawned with `--dangerously-skip-permissions`: tool `status=completed`, `Command exited with code 0`, output captured, side-effect file created, final text reports the command and output.
- agy native CLI (`agy --print`): command executes normally.
- ACP methods implemented by agy 1.5.30 include `session/set_model`, `session/set_mode`, `session/set_config_option`, `session/list`, `session/state` (latter returns method-not-found), `session/request_permission`, `session/questions`.
