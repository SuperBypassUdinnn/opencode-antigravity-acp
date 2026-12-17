# Plan 04: ACP Tool Narration

- **Target Issues**: #30 (fork tracker)
- **Status**: In Progress
- **Primary Stack**: TypeScript (OpenCode plugin), agy CLI over ACP

## 1. Context & Objectives

The `antigravity-acp` provider narrates every tool execution into the OpenCode transcript as assistant text. The current renderer emits one line per status change and repeats the raw command in full:

```
[tool] touch /tmp/opencode/acp-tool-proof-default && echo DONE in_progress
[tool] touch /tmp/opencode/acp-tool-proof-default && echo DONE pending
[tool] touch /tmp/opencode/acp-tool-proof-default && echo DONE completed
```

One tool call therefore produces three long lines, which buries the assistant answer and the thinking blocks in the transcript.

Two root causes live in the plugin:

1. `src/plugin/acp/synthesizer.ts` deduplicates the narration by `(title, status)`, so every status transition of the same tool call emits a new line.
2. `src/plugin/acp/dialect.ts` renders the raw agy `title` (the complete command line) without truncation.

agy sends a tool-call id, a status, the raw title and a `rawInput` object that can carry a human-readable `toolSummary` (for example `"Echo test string"`). Neither the id nor the summary is used today.

Tracking issue: [#30](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth/issues/30)

Feature log: [`docs/backlog/features/F-004-acp-tool-narration.md`](../docs/backlog/features/F-004-acp-tool-narration.md)

Parent plan: [`02-agy-acp-integration.md`](./02-agy-acp-integration.md)

## 2. Architectural Boundaries & Decisions

- The ACP protocol contract and the Gemini SSE frame shape stay unchanged. The tool call still reaches the OpenCode transcript as assistant text, because the Gemini stream carries no tool-call part type.
- The narration is a presentation concern of the transport path: `dialect.ts` renders the text, `SseSynthesizer` decides when a line is emitted.
- The agy tool-call id becomes the identity of a tool call, so a call that reports several statuses produces one line. The identity is read from the ACP `toolCallId` field, which is what agy sends on the wire, with `id` accepted as a fallback.
- The label prefers agy's `toolSummary` and falls back to the tool title, truncated to 60 characters.
- A failure is never hidden by the shorter narration: a call that ends in a failed, errored or cancelled status gets one extra line that names the failure.
- The previous behaviour stays reachable through `acp_tool_narration: "full"`, and `acp_tool_narration: "off"` removes the narration entirely.
- The native Antigravity provider is untouched; it produces no tool narration.

## 3. Implementation Steps

- [ ] Task 1: Render the narration text in the dialect (label, truncation, failure status, modes).
- [ ] Task 2: Emit one narration line per tool call in the synthesizer.
- [ ] Task 3: Add `acp_tool_narration` and wire it from the configuration to the synthesizer.
- [ ] Task 4: Co-evolve the live engine and end-to-end suites and update the documentation.

## 4. Verification Gate

```bash
python3 scripts/verify_pipeline.py
python3 scripts/sync_backlog_status.py --check
npm run build && npm run test:e2e:acp
npx tsx script/test-acp-engine.ts permission
```
