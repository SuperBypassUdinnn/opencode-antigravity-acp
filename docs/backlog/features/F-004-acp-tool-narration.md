# Feature Log: F-004 ACP Tool Narration

- **Parent Plan**: [`.planning/04-acp-tool-narration.md`](../../../.planning/04-acp-tool-narration.md)
- **Target Issue**: [#30](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth/issues/30)
- **Status**: Done
- **Author**: AI Agent / Developer

## 1. Problem Statement & Scope

Tool execution in the `antigravity-acp` provider is narrated in the OpenCode transcript as assistant text, one line per status change, with the raw command repeated in full:

```
[tool] touch /tmp/opencode/acp-tool-proof-default && echo DONE in_progress
[tool] touch /tmp/opencode/acp-tool-proof-default && echo DONE pending
[tool] touch /tmp/opencode/acp-tool-proof-default && echo DONE completed
```

One tool call therefore produces three long lines, which buries the assistant answer and the thinking blocks in the transcript.

Two root causes live in the plugin:

1. `src/plugin/acp/synthesizer.ts` deduplicates the narration by `(title, status)`, so every status transition of the same tool call emits a new line.
2. `src/plugin/acp/dialect.ts` renders the raw agy `title` (the complete command line) without truncation.

agy sends a tool-call id, a status, the raw title and a `rawInput` object that can carry a human-readable `toolSummary` (for example `"Echo test string"`). Neither the id nor the summary is used today. The id arrives in the ACP `toolCallId` field, as observed in the live agy probe.

Out of scope: the ACP protocol contract, the way OpenCode renders tool parts (the ACP path still reports tools as assistant text because the Gemini SSE stream carries no tool-call part type), and the native `antigravity` provider, which produces no tool narration.

## 2. Implementation Checklist

- [x] Render the narration text from the agy tool-call id, the `toolSummary` and the title, with the label truncated to 60 characters.
- [x] Emit exactly one narration line per tool call instead of one line per status change.
- [x] Report a failed, errored or cancelled tool call with one extra line that names the failure.
- [x] Add `acp_tool_narration` to the configuration schema with the values `summary`, `full` and `off`, and the default `summary`.
- [x] Keep the previous per-status narration reachable through `acp_tool_narration: "full"`.
- [x] Update the live engine and end-to-end suites to the new contract, without deleting or weakening assertions.
- [x] Update `README.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md`, the plan and this feature log.

## 3. Objective Verification Matrix

| Command | Result | Notes |
| :--- | :--- | :--- |
| `python3 scripts/verify_pipeline.py` | PASS | typecheck, knip, doc drift, and vitest all green |
| `python3 scripts/sync_backlog_status.py --check` | PASS | plan and backlog status parity verified |
| `npx tsx script/test-acp-engine.ts permission` | PASS | exactly one `[tool]` narration occurrence, no failure word, `acp-engine-ok` marker present against real agy 1.5.30 |
| `npx tsx script/test-acp-engine.ts question` | PASS | one summary narration line named the `ask_question` call with no failure word, the stub accepted the first option, and the turn ended with the selected value against real agy 1.5.30 |
| `npm run build:schema && npx vitest run src/plugin/config/schema.test.ts` | PASS | the generated `assets/antigravity.schema.json` now carries every configuration key, including all 12 `acp_*` keys; a parity test fails when the asset and the zod schema diverge |
| `npm run build && npm run test:e2e:acp` | 14 passed, 0 failed, 3 not performed | Summary mode PASS (one narration line, label <= 60 chars); off mode PASS (no narration, output arrives); full mode PASS (4 narration occurrences with status words); permission allow PASS; MCP include/exclude PASS. Not performed: permission deny and ask/wait (default auto-allow, no rule-creation endpoint), question single-select (agy did not elicit a question). No scenario assertion was weakened or deleted. |

## 4. Follow-up Fix: One Narration Line Per Tool Call

The narration was emitted as text deltas without a separator, so consecutive tool calls rendered as one stacked run (`[tool] a[tool] b[tool] c`) instead of one line each. `SseSynthesizer` now emits every narration and failure line through `enqueueNarrationLine`, which newline-terminates the line, so each tool call occupies its own line and a following answer starts on its own line. The unit suite pins the separator (`synthesizer.test.ts`, "puts each narration line on its own line"), and the live integration harness now fails a scenario when two narration markers share a line (`script/test-acp-integration.mjs`, `narrationStacked`).

## 5. Rulings

- **Failure-line contract.** When a tool call's first observed status is already a failure status (`failed`, `error`, `cancelled`), only the failure line `[tool] <label> <status>` is emitted; when the failure arrives after a non-failure status, the summary line `[tool] <label>` is emitted first and one extra failure line follows. Reason: a call that fails immediately must not print a redundant summary line above its failure line. Cost if wrong: a failing call shows one line instead of two, but the failure is still named. This matches the implementation in `src/plugin/acp/synthesizer.ts` and `src/plugin/acp/dialect.ts`.
- **Id-less degradation.** The narration identity chain is `toolCallId`, then `id`, then the title, then the status. Without an id, two calls that share a title collapse into one narration line; every payload that carries an id (the real agy wire) keeps one line per call.
- **End-to-end server password fallback.** The harness keeps the `process.env.OPENCODE_SERVER_PASSWORD` fallback in `startServer`: the controller proved the normal path (the `server password <token>` line in the serve log) works on this machine, and the fallback only makes the harness resilient when the environment suppresses that line. It cannot weaken an assertion.
