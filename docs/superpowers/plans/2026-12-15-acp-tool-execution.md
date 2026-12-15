# ACP Tool Execution & Model Fidelity — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the `antigravity-acp` transport honor the model selected in OpenCode (`session/set_model`) and add an opt-in switch (`acp_auto_approve`, default `false`) that lets agy execute its own tools inside the workspace, while keeping the default behavior chat-only and unchanged.

**Architecture:** Two independent changes on the ACP transport. (1) Model fidelity: after every `session/new` (and after respawn, `session/load`, `session/fork`), call `session/set_model` with the model id parsed from the OpenCode request URL, falling back silently if agy rejects it. (2) Tool execution: a new config key `acp_auto_approve` (default `false`) adds `--dangerously-skip-permissions` to the spawn arguments; the ACP permission answer keeps using `acp_permission_fallback` and does not grant internal permission.

**Tech Stack:** TypeScript 5 (strict), Node 20+, Vitest 3, zod v4 config schema, no new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-15-acp-tool-execution-design.md` — the spec is binding, including its evidence appendix and the proposed-decisions table (D1-D5).

## Global Constraints

- Default behavior must not change: with the shipped defaults, ACP models stay chat-only (no `--dangerously-skip-permissions`), the ACP permission answer stays `acp_permission_fallback` (default `deny`), and the wire path (`src/plugin.ts`, `src/plugin/request.ts`, `src/plugin/transform/**`) is untouched.
- No new runtime dependencies; Node built-ins only.
- The safety switch is opt-in and documented: `acp_auto_approve: true` means agy may run arbitrary commands in the workspace; the README and ARCHITECTURE must state this plainly.
- Repository style: 2-space indent, double quotes, no semicolons, named exports, extensionless relative imports.
- Tests first in every task; `npm test`, `npm run typecheck`, `npx knip`, and `python3 scripts/verify_pipeline.py` green before each commit.
- Written artifacts, comments, and commit messages in English; plain-text Conventional Commit messages.
- Never read, write, or delete anything under the user's real `~/.gemini` tree; the isolated scope directory from v2.5.0 is the only one the plugin may create and remove.

## Review Focus

- Model fidelity must apply on every session-establishment path (fresh, respawn+load, fork), and a rejected `set_model` must not break the turn.
- The auto-approve flag must never be set by default, must be visible in the spawn arguments in tests, and must be documented as workspace-command-execution risk.
- Permission semantics must stay honest: the ACP answer never grants internal permission; docs must not imply otherwise.
- Live evidence is mandatory for both features: a real `agy acp` session showing `set_model` taking effect, and a real turn through OpenCode where an ACP model executes a command (side-effect file created) with `acp_auto_approve: true`, and is denied with the default.

### Review focus coverage

| Review focus item | Where it is pinned |
|--------------------|--------------------|
| set_model on fresh/respawn/fork paths, graceful rejection | Task 2 tests in `src/plugin/acp/connection.test.ts` + `transport.test.ts` |
| auto-approve flag only when configured | Task 3 spawn-argument test in `connection.test.ts` |
| default behavior unchanged | Task 3 test asserting the flag is absent by default; existing transport tests stay green |
| docs state the risk plainly | Task 4 README + ARCHITECTURE rows, reviewed on the Standards axis |
| live E2E through OpenCode | Task 2 and Task 3 live probes recorded in the task reports |

---

## File Map

| Path | Responsibility after this plan |
|------|--------------------------------|
| `src/plugin/acp/connection.ts` | `setModel(sessionId, modelId)` method; spawn args gain `--dangerously-skip-permissions` when `autoApprove` is set |
| `src/plugin/acp/transport.ts` | `AcpTransportConfig.autoApprove`; call `setModel` after every session establishment; parse the model id from the request URL |
| `src/plugin/config/schema.ts` | New key `acp_auto_approve: boolean` (default `false`) plus defaults entry |
| `src/v2.ts` | Pass the new config value into the transport |
| `README.md`, `docs/ARCHITECTURE.md` | Config table row with the risk warning; ACP transport section notes |
| `CHANGELOG.md` | Entry folded into the unpublished 2.5.0 (D5) or a new 2.5.1 |

---

### Task 1: Spike — pin the remaining ACP facts

**Files:**
- Create: `docs/analysis/2026-12-15-acp-tool-execution-spike.md` (findings only; no production code)
- Test: none (probe scripts live under `~/.local/state/opencode-work/agy-acp-tool-spike/`)

**Interfaces:**
- Consumes: the spec's evidence appendix; the live `agy` 1.5.30 binary on this host.
- Produces: a written answer to four questions, each with command + output:
  1. Does `session/set_model` actually change the model used? Verify via `session/list` (or the `session_info_update` `_meta`), not `session/state` (not implemented by agy): compare a turn's model before/after `set_model` to `gemini-4-hydrogen-high` vs the default.
  2. Do file tools (read/write/edit) send `fs/*` client requests when `fs.readTextFile/writeTextFile` are advertised `true`? If yes, list the methods; if no, agy uses its own file access and we keep the capabilities `false`.
  3. Does agy accept permission grants through `session/set_config_option` (so scoped grants could replace the global `--dangerously-skip-permissions`)? Test one scoped grant and see whether `run_command` then completes without the flag.
  4. Does `--dangerously-skip-permissions` change any other observable behavior over ACP (permission requests still sent? statuses?)? Record the exact notification sequence.

- [ ] **Step 1:** Write the four probes as small ndjson scripts under the durable work dir, run them against `agy acp`, capture outputs.
- [ ] **Step 2:** Write `docs/analysis/2026-12-15-acp-tool-execution-spike.md` with a verdict per question and a recommendation for D1 (global flag vs scoped grants) and D4 (capabilities).
- [ ] **Step 3:** Commit the analysis document (`docs(analysis): record the ACP tool execution spike`).

### Task 2: Model fidelity via `session/set_model`

**Files:**
- Modify: `src/plugin/acp/connection.ts` (`setModel` method issuing `session/set_model`)
- Modify: `src/plugin/acp/transport.ts` (parse the model id from the request URL; call `setModel` after every `newSession`/`loadSession`/`forkSession`, including respawn and replay paths; swallow a rejected set_model)
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpConnection.request`; the model id from the `models/<id>:streamGenerateContent` URL parse in `fetch`.
- Produces: `async setModel(sessionId: string, modelId: string): Promise<void>` on `AcpConnection`; the transport calls it with the request's model id on every session establishment and ignores a JSON-RPC error result.

- [ ] **Step 1:** Write the failing test: the fake ACP server records `session/set_model` calls; assert the transport issues one with the request's model id after `session/new`.
- [ ] **Step 2:** Run the test to verify it fails.
- [ ] **Step 3:** Implement `setModel` and the transport call sites (fresh, respawn+load, fork, replay).
- [ ] **Step 4:** Run the tests to verify they pass, then `npm test && npm run typecheck`.
- [ ] **Step 5:** Live evidence: a real `agy acp` session where `set_model` to `gemini-4-hydrogen-high` is followed by evidence the turn used it (per Task 1's verification method); record in the report.
- [ ] **Step 6:** Commit (`feat(acp): apply the OpenCode-selected model to the agy session`).

### Task 3: Opt-in tool execution (`acp_auto_approve`)

**Files:**
- Modify: `src/plugin/acp/connection.ts` (spawn args), `src/plugin/acp/transport.ts` (`AcpTransportConfig.autoApprove`)
- Modify: `src/plugin/config/schema.ts` (new key, default `false`), `src/v2.ts` (pass it through)
- Modify: `README.md`, `docs/ARCHITECTURE.md` (config row with the risk warning)
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpConnectionOptions.autoApprove: boolean` (required field); spawn args become `["acp", ...(autoApprove ? ["--dangerously-skip-permissions"] : []), ...(sandbox ? ["--sandbox"] : []), ...(geminiDir ? ["--gemini-dir", geminiDir] : []), "--disable-telemetry"]`.
- Produces: config key `acp_auto_approve: z.boolean().default(false)`; README/ARCHITECTURE rows stating plainly that `true` lets agy run arbitrary commands in the workspace.

- [ ] **Step 1:** Write the failing tests: with `autoApprove: true` the recorded spawn args contain `--dangerously-skip-permissions`; with `false` (and by default) they do not.
- [ ] **Step 2:** Run the tests to verify they fail.
- [ ] **Step 3:** Implement the flag end to end (schema, defaults, v2 wiring, transport config, connection options, spawn args).
- [ ] **Step 4:** Run the tests, then `npm test && npm run typecheck && npx knip && python3 scripts/verify_pipeline.py`.
- [ ] **Step 5:** Live E2E through real OpenCode: with `acp_auto_approve: true`, an `antigravity-acp/*` model runs a command that creates a side-effect file in the workspace and reports the output; with the default config the same prompt ends in a denied/failed tool and no side effect. Record both runs (commands, narration, side-effect check) in the report.
- [ ] **Step 6:** Commit (`feat(acp): opt-in agy tool execution via acp_auto_approve`).

### Task 4: Documentation and release note

**Files:**
- Modify: `CHANGELOG.md`, `docs/ARCHITECTURE.md` (ACP transport section: model fidelity, tool execution policy, permission semantics), `README.md` (config table)

**Interfaces:**
- Consumes: Tasks 2 and 3's shipped behavior.
- Produces: a CHANGELOG entry folded into the unpublished 2.5.0 (D5) or a new 2.5.1; documentation that states: ACP models run inside agy and cannot use OpenCode-side tools; `acp_auto_approve` risk; `acp_permission_fallback` answers the ACP handshake only and never grants internal permission.

- [ ] **Step 1:** Write the docs and changelog entries after Tasks 2-3 land.
- [ ] **Step 2:** Verify `python3 scripts/doc_drift_check.py --check` and the full pipeline pass.
- [ ] **Step 3:** Commit (`docs(acp): document ACP model fidelity and opt-in tool execution`).

---

## Out of Scope

- OpenCode-side tools for ACP models (impossible by design; documented instead).
- Interactive per-command approval in the OpenCode UI.
- Terminal/fs client capability implementations, unless Task 1 shows agy needs them.
- Scoped permission grants via `session/set_config_option` or the isolated settings.json, unless Task 1 shows they work and are safer than the flag (then D1 switches to them).

## Execution Notes

- Commit the spec and this plan before the first implementation task (the repository's superpowers gate).
- Use `subagent-driven-development` for execution: four tasks, sequential (Tasks 2 and 3 both touch `connection.ts`/`transport.ts`). Task 1 is a read-only spike that may run first and alone.
- Live verification requires the eligible `agy` account on this host; every runtime task records command + artifact + probe + side-effect check in its report.
- One feature branch, one pull request per task, merged in order.

