# Plan 03: ACP Streaming, Model Limits, and Reasoning Effort

- **Target Issues**: #28 (fork tracker)
- **Status**: In Progress
- **Primary Stack**: TypeScript (OpenCode plugin), agy CLI over ACP

## 1. Context & Objectives

The `antigravity-acp` provider behaves differently from the native Antigravity provider in three measured ways, all of which the user can observe in the OpenCode UI:

1. ACP responses are not streamed progressively. `AcpTransport.fetch` waits for the whole turn and `SseSynthesizer` flushes every frame in one batch, so the answer appears at once and the tokens-per-second rate collapses into an implausible number.
2. ACP models are registered with OpenCode's default limits, so the session compaction trigger collapses from 943718 to 180000 and compaction fires repeatedly on a session whose real context is around 300K.
3. The reasoning effort of an ACP session is not configurable, and the user's own agy CLI settings never reach ACP sessions because the plugin always runs `agy acp --gemini-dir <managed dir>`.

Tracking issue: [#28](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth/issues/28)
Feature log: [`docs/backlog/features/F-003-acp-streaming-limits.md`](../docs/backlog/features/F-003-acp-streaming-limits.md)
Parent plan: [`02-agy-acp-integration.md`](./02-agy-acp-integration.md)

## 2. Architectural Boundaries & Decisions

- The ACP protocol layer keeps the JSON-RPC contract; the change is in how the transport hands the turn to the client.
- `AcpRuntime` exposes a start-and-subscribe contract: session establishment stays awaited, the prompt runs in the background, and every update is pushed to the caller as it arrives.
- `SseSynthesizer` becomes incremental: frames pushed before the client reads the stream are buffered, frames pushed afterwards are delivered immediately, and the finish frame is always last.
- A turn failure before the first byte keeps the current behaviour (the promise rejects). A failure after the first byte is delivered inside the stream, so the client never hangs on an open stream.
- Per-session serialisation is preserved: the next turn for a session waits for the previous turn to complete, not only for it to start.
- ACP model limits are derived from the same source as the native provider, so both providers advertise the same context and output limits for the same model family.
- The reasoning effort is a plugin configuration key applied through `session/set_config_option`, which is the only lever agy exposes over ACP.

## 3. Implementation Steps

- [x] Task 1: Stream ACP responses progressively, with a defined mid-turn failure shape.
- [x] Task 2: Register ACP models with the native provider limits for the same family.
- [x] Task 3: Add `acp_thought_level` and apply it to every ACP session.
- [x] Task 4: Extend the live engine suite and the end-to-end harness, and update the documentation.

## 4. Verification Gate

```bash
python3 scripts/verify_pipeline.py
python3 scripts/sync_backlog_status.py --check
npm run build && npm run test:e2e:acp
npx tsx script/test-acp-engine.ts permission session-reuse mcp question thinking streaming
```
