# Feature Log: F-003 ACP Streaming, Model Limits, and Reasoning Effort

- **Parent Plan**: [`.planning/03-acp-streaming-limits.md`](../../../.planning/03-acp-streaming-limits.md)
- **Target Issue**: [#28](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth/issues/28)
- **Status**: In Progress
- **Author**: AI Agent / Developer

## 1. Problem Statement & Scope

Three defects in the `antigravity-acp` provider make the ACP path diverge from the native Antigravity provider in ways the user can see in the OpenCode UI.

- **No progressive delivery.** `AcpTransport.fetch` awaits the whole agy turn before it returns a response and `SseSynthesizer` buffers every frame into one batch. A measured turn delivered its whole body at one instant, 3726 ms after the request started. OpenCode computes the rate as `output / (streamed - firstToken)`, so the window collapses to milliseconds and the UI shows `13333.3 tok/s` and `65000.0 tok/s`. The answer also appears only after the turn ends.
- **Wrong advertised limits.** The ACP models are registered with OpenCode defaults (`context: 200000`, `output: 32000`) while the native provider advertises `context: 1048576`, `output: 262144` for the same family. With an ACP model selected, the session window becomes `limit: 200000`, `reserve: 20000`, `compactionTrigger: 180000`, so a session with a measured context of 326316 compacts on nearly every turn; one observed session reached 20 compactions and showed "Compaction was interrupted" at roughly 300K of context.
- **No reasoning-effort control.** agy exposes `thought_level` (`low`, `medium`, `high`, `xhigh`, default `high`) as a session configuration option, but the plugin never sets it. The user's own agy CLI settings never reach ACP sessions because the plugin always runs `agy acp --gemini-dir <managed dir>`, which relocates the whole CLI settings directory.

## 2. Implementation Checklist

- [ ] Deliver ACP frames to the client as agy emits them, with the usage and finish frames last.
- [ ] Keep the first-byte failure path unchanged and define the mid-turn failure shape so the stream never hangs.
- [ ] Keep per-session serialisation on turn completion rather than turn start.
- [ ] Register ACP models with the limits the native provider advertises for the same family.
- [ ] Add `acp_thought_level` to the configuration schema and apply it through `session/set_config_option` on new, loaded and forked sessions.
- [ ] Extend the live engine suite with a progressive-delivery check and the end-to-end harness with a compaction-trigger check.
- [ ] Update `README.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md` and the helper-script note in `AGENTS.md`.

## 3. Objective Verification Matrix

| Command | Result | Notes |
| :--- | :--- | :--- |
| `python3 scripts/verify_pipeline.py` | PENDING | 1783 tests plus the new cases, typecheck, knip, doc drift |
| `python3 scripts/sync_backlog_status.py --check` | PENDING | Planning and backlog parity verified |
| `npx tsx script/test-acp-engine.ts permission session-reuse mcp question thinking streaming` | PENDING | The streaming check must show the first frame before the turn completes |
| `npm run build && npm run test:e2e:acp` | PENDING | The harness must show a compaction trigger derived from the real context limit |
