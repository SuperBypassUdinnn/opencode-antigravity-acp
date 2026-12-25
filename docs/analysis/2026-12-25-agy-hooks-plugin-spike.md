# agy Hooks and Plugin Spike Findings

Date: 2026-12-25
Status: complete; initial gates and the G2-G4 follow-up spike executed live on agy 1.6.3
Scope: evidence for the provider-neutral plugin design (deid on agy models) discussed on 2026-12-25; verifies whether agy lifecycle hooks and plugin bundles work inside `agy acp` sessions and what they can transform
Environment: agy 1.6.3 at `/usr/bin/agy`, OpenCode v2.6.7, isolated `--gemini-dir` roots under `/tmp/opencode`, default profile credentials. No user config or credentials were modified. All `agy acp` children were terminated after each run and the runtime directories were removed.

## Summary

| Question | Result | Evidence |
| --- | --- | --- |
| Do hooks load from `<gemini-dir>/config/hooks.json` in ACP mode? | YES | Phase 1: global hooks under the managed gemini dir fired for `PreToolUse` and `PreInvocation` inside `agy acp`. |
| Do workspace `.agents/hooks.json` hooks fire in ACP mode? | YES | Phases 2 and 3 fired from the workspace root. |
| Can `PreToolUse` rewrite tool arguments before execution? | YES | `overwrite` on `CommandLine` (`run_command`) and `Path` (`read_file`) changed the executed call and the transcript title. |
| Can `PreToolUse` deny a call? | YES | `{"decision":"deny"}` failed the call; the model saw `tool call denied by pre-tool hook: <reason>`. |
| Are user/workspace hooks fail-open on error? | YES | A hook exiting 1 did not block the tool; it executed normally. |
| Does `PreInvocation` fire before every model call? | YES | `invocationNum` advanced 0, 1, ... within a turn; payload includes `lastUserInput`, `modelName`, `transcriptPath`. |
| Does `PostToolUse` see the original tool result? | YES | agy 1.6.3 sends a `result` field, contradicting the bundled `hooks.md` for this release. |
| Can `PostToolUse` mask the result before the model sees it? | YES | `overwriteResult` masked a canary; the model replied with the masked value and the ACP `tool_call_update` carried the masked text. |
| Do plugin bundle hooks work under `--gemini-dir`? | YES | `<gemini-dir>/config/plugins/deid-spike/plugin.json` plus a root `hooks.json` fired, with `PLUGIN_ROOT` and `PLUGIN_DATA` set and cwd at the plugin dir. |

## Method

Probe driver: `~/.local/state/opencode-work/agy-hooks-spike/spike-agy-hooks.mjs`
Hook shim: `~/.local/state/opencode-work/agy-hooks-spike/hook.mjs`
PostToolUse retest: `~/.local/state/opencode-work/agy-hooks-spike/post-mask.mjs` and `post-mask2.mjs`
Evidence log: `~/.local/state/opencode-report/agy-hooks/spike-agy-hooks.log`, `post-mask.log`, `post-mask2.log`
Raw hook payloads: copied to `~/.local/state/opencode-report/agy-hooks/logs/`

Each phase spawned a fresh `agy acp` child with an isolated `--gemini-dir`, answered `session/request_permission` with the plugin's ACP outcome shape, and prompted the model to run or read a marker. Hook shims logged the full stdin payload as JSONL and answered with label-specific JSON.

## Findings

### 1. Hook discovery under `--gemini-dir`

- `<gemini-dir>/config/hooks.json` is loaded for ACP sessions. Phase 1 logged `PreToolUse` and `PreInvocation` payloads with `cwd` set to the hooks directory and `conversationId` matching the ACP session id.
- Workspace `<work>/.agents/hooks.json` is also loaded. Phases 2 and 3 fired from the workspace root while the gemini dir stayed isolated.
- Both sources can coexist; the probe kept them in separate phases.

### 2. `PreToolUse` overwrite

- Payload: `toolCall: { id, name, args }` plus common fields (`conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`, `stepIdx`).
- `overwrite` performs a shallow top-level merge into the tool arguments:
  - `run_command`: `CommandLine` rewritten from `echo HOOKTEST_ONE` to `echo GLOBAL_OVERWRITE`; the executed command and the model's reply used the rewritten value.
  - `read_file`: `Path` rewritten from `original.txt` to `decoy.txt`; the executed read and the model's reply used the decoy content.
- The ACP transcript title updated to the overwritten value. The `rawInput.toolSummary` field kept the original summary text, so display code must not treat `toolSummary` as authoritative after an overwrite.
- Nested MCP arguments are not deep-merged; a bridge must replace the whole top-level object (for example the entire `Arguments` value of `call_mcp_tool`).

### 3. `PreToolUse` deny and fail-open

- `{"decision":"deny","reason":"..."}` blocked execution. The ACP tool call ended `failed` with `rawOutput: "tool call denied by pre-tool hook: <reason>"`, and the turn completed with the model explaining the block.
- A hook that exits 1 on `PreToolUse` did not block the tool. The command `echo FAIL_OPEN` executed normally. This confirms the documented fail-open behavior for user and workspace hooks.

### 4. `PreInvocation`

- Fires before every model call, not once per user message: one turn with a tool call produced `invocationNum` 0 and 1; a second turn restarted at 0.
- Payload includes `lastUserInput` (the raw user prompt), `modelName`, `transcriptPath`, and `artifactDirectoryPath`. A hook that transforms prompts must assume it can see user text on stdin.

### 5. `PostToolUse` sees and replaces results

- Payload includes `result` for the completed tool (for example the full `read_file` output) and `error` when the tool failed. The bundled `hooks.md` in agy 1.6.3 states the hook does not get the original result; the live behavior contradicts that for this release.
- `overwriteResult` replaces the result before the next model call:
  - A `read_file` result containing `SECRET_CANARY_VALUE` was masked to `MASKED_CANARY_VALUE` by the hook.
  - The model replied with the masked value.
  - The ACP `tool_call_update` carried `rawOutput` with the masked value, so the host transcript shows the masked result, not the original.

### 6. Plugin bundle hooks

- `<gemini-dir>/config/plugins/deid-spike/plugin.json` with a root `hooks.json` was discovered and enabled without a `config.json` entry.
- Hook environment included:
  - `PLUGIN_ROOT=/tmp/.../gemini/config/plugins/deid-spike`
  - `PLUGIN_DATA=/tmp/.../gemini/antigravity-cli/plugin_data/deid-spike`
- Hook cwd was the plugin directory. `PreToolUse` overwrite from the plugin changed the executed command, so plugin-shipped hooks behave like config hooks.

## Implications for the deid design

- Tool argument restore is implementable with `PreToolUse` `overwrite`. The restore logic must replace whole top-level argument objects and must not rely on `toolSummary`.
- Tool result masking before the model sees it is implementable with `PostToolUse` `overwriteResult` using the `result` field. This closes the tool-result gap identified in the 2026-12-25 design discussion without requiring an MCP tool gateway for text tools.
- Outbound prompt/system masking and display restoration still require the ACP middleware layer. Hooks cannot rewrite the trajectory or the model output stream, and `PreInvocation` can only inject messages.
- Fail-open hook behavior remains the main confidentiality caveat. A crashed, timed-out, or malformed hook lets the original tool result reach the model. A strict mode must treat this residual risk explicitly, for example by layering deny rules over sensitive tools or waiting for a fail-closed hook guarantee upstream.
- Hook payloads carry user text, tool arguments, and tool results through a child process stdin/stdout. The deid shim must never log them and must keep the vault in memory only.
- Shipping deid as an agy plugin bundle per managed profile is viable: the bundle path lives under the profile's gemini dir, and `PLUGIN_DATA` gives per-profile persistent state.

## Follow-up spike: MCP tools, structured and binary results, timeout, parallel calls

Driver: `~/.local/state/opencode-work/agy-hooks-spike/spike-agy-hooks2.mjs`
Hook shim: `~/.local/state/opencode-work/agy-hooks-spike/hook2.mjs`
Evidence: `~/.local/state/opencode-report/agy-hooks/spike-agy-hooks2.log` and payload logs `a-*.jsonl`, `b-*.jsonl`, `c-*.jsonl`, `d-*.jsonl` under `~/.local/state/opencode-report/agy-hooks/logs/`

| Gate | Result | Evidence |
| --- | --- | --- |
| G2 MCP overwrite and masking | PASS | `PreToolUse` replaced the whole top-level `Arguments` object on `call_mcp_tool`; the MCP server log received `MCP_OVERWRITTEN` and never `MCP_ORIGINAL`. `PostToolUse` masked `MCPECHO:MCP_OVERWRITTEN` to `MCPECHO:MASKED` before the model replied. |
| G3 structured and binary | PASS with one gap | A multi-line JSON result masked end to end (model reply and ACP `rawOutput` showed `MASKED_KEY_CANARY`, no leak). A PNG read produced only the summary string `Showing binary file of type image/png (MediaResolution=high)` in `result`; the image itself reaches the model as media outside the hook payload, so text-result masking cannot scrub media content. |
| G4 timeout | PASS | A hook killed at `timeout: 2` (start logged, end record absent) left the tool running normally; fail-open on timeout is confirmed live. |
| G4 multiple calls per turn | PASS | Two `run_command` calls in one turn interleaved two `PreToolUse` events 2 ms apart and two `PostToolUse` events with distinct results; each result was masked individually (`MASKED_ONE`, `MASKED_TWO`). The model repeated the command names from the prompt, but the tool outputs themselves were masked. |

Design consequences: whole-object replacement is required for MCP arguments (already specified in the contract design); text-result masking is confirmed for `read_file`, `run_command`, and MCP tools; media and binary content is a documented masking gap that strict mode must handle by denying media-returning tools or awaiting upstream support.

## Mini-spike: vault path resolution and hook latency

Driver: `~/.local/state/opencode-work/agy-hooks-spike/spike-vault-latency.mjs`
Shims: `vault-probe.mjs` (S1, node), `latency-probe.mjs` (S2, bun, loads the real deid core read-only)
Evidence: `~/.local/state/opencode-report/agy-hooks/spike-vault-latency.log` and payload logs `bench.jsonl`, `s1a.jsonl`, `s1b.jsonl`, `s2.jsonl`

| Question | Result | Evidence |
| --- | --- | --- |
| Does the default deid vault path resolve inside a hook under a managed profile? | NO | With `HOME=<profile-home>`, `os.homedir()` returned the profile home and the default path `<profile-home>/.local/state/opencode-deid/vault.json` did not exist; the real vault stayed readable via an absolute path (6170 bytes). |
| Does baking `DEID_VAULT_PATH` into the hook command reach the shim? | YES | Inline env assignment passed through `sh -c`; the shim saw the override and the file as existing and readable. |
| What does loading the real deid vault and building the engine cost per hook invocation? | ~16-18 ms in-process | Local bench (10 fresh bun processes, real 4.1 KB parsed vault): total p50 16.5 ms (vault load 0.7 ms, maps 0.1 ms, engine 0.6 ms). Two real in-hook invocations on agy measured 16.8 ms and 17.6 ms. |
| Which runner startup dominates? | node ~28 ms, bun ~2 ms | Five timed empty runs per runner. |

Design consequences: a plain per-invocation CLI shim is fast enough (tens of milliseconds against a 30 s hook timeout), so no resident daemon is required at current vault sizes. Vault access must go through an absolute `DEID_VAULT_PATH` baked into the provisioned hook command. Vault topology (one shared vault versus one per profile) and read/write ownership between host and shim remain open decisions for the contract review.

## Open follow-ups

- Check whether an organization-managed or plugin-level hook can be made fail-closed, or file an upstream request for a fail-closed hook class; strict mode must layer deny rules until then.
- Media and binary tool content bypasses the `result` string entirely; a media-masking path (deny rules for media-returning tools or an upstream hook) is required for full confidentiality.
- Verify `overwriteResult` against remaining tool families with unusual text shapes (very large or streamed outputs) during implementation.

## Reproduction notes

The probe scripts and evidence live outside the repository under `~/.local/state/opencode-work/agy-hooks-spike/` and `~/.local/state/opencode-report/agy-hooks/`. Runtime directories under `/tmp/opencode/agy-hooks*` and `/tmp/opencode/agy-vault-spike` are disposable and were removed after the runs. The follow-up driver `spike-agy-hooks2.mjs` with shim `hook2.mjs` covers the G2-G4 gates; its payload logs sanitize tool results to a length plus a control-character-stripped preview. The vault/latency mini-spike adds `spike-vault-latency.mjs` with `vault-probe.mjs` and `latency-probe.mjs`; it logs only paths, sizes, booleans, and timings, never vault contents. The probes made no repository code changes and used fresh `--gemini-dir` roots for every phase. Hook payload logs contain only probe markers and canary text, no real secrets.
