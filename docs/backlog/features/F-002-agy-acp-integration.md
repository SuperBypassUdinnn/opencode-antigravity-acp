# Feature Log: F-002 Antigravity ACP Integration

- **Parent Plan**: [`.planning/02-agy-acp-integration.md`](../../../.planning/02-agy-acp-integration.md)
- **Target Issue**: -
- **Status**: In Progress
- **Author**: AI Agent / Developer

## 1. Problem Statement & Scope
The `antigravity-acp` provider was a stateless chat bridge: sessions were keyed by a content hash and lost on restart, agy tool calls were answered by a static fallback instead of the OpenCode permission rules, MCP servers were never mirrored, thinking used a non-native frame shape, questions degraded to numbered text, and the OpenCode system prompt carried roughly 19.6k unusable input tokens per turn.

This feature turns the provider into a persistent backend hosted by OpenCode while keeping the native Antigravity provider and the agy CLI as they were.

## 2. Implementation Checklist
- [x] Split the ACP protocol layer from the turn orchestration behind narrow ports.
- [x] Key sessions by the OpenCode session id and persist them in plugin storage.
- [x] Restore a session with `session/load` after a child restart and replay the visible transcript when the load fails.
- [x] Mirror the enabled MCP servers into each agy session with include and exclude filters and a managed gemini-dir.
- [x] Answer agy permission requests with the ACP outcome shape and evaluate them through the OpenCode permission rules.
- [x] Bridge agy elicitation to OpenCode forms, with a headless fallback that leaves no pending form.
- [x] Trim OpenCode-only system guidance with a fixed allowlist and publish a compact agy overlay.
- [x] Emit native thought frames with thought token usage and never replay reasoning to agy.
- [x] Add a live engine smoke suite and a live end-to-end harness in an isolated OpenCode.

## 3. Objective Verification Matrix
| Command | Result | Notes |
| :--- | :--- | :--- |
| `python3 scripts/verify_pipeline.py` | PASS | 1783 tests, typecheck, knip, doc drift |
| `python3 scripts/sync_backlog_status.py --check` | PASS | Planning and backlog parity verified |
| `npx tsx script/test-acp-engine.ts permission session-reuse mcp question thinking` | PASS | Four checks pass against live agy; the thinking check is not performed when agy emits no thought chunk |
| `npm run build && npm run test:e2e:acp` | PASS | 13 scenarios: 11 passed, 0 failed, 2 not performed (the permission deny and ask paths need a permission-rule API this OpenCode build does not expose) |

## 4. Rulings
- **No form timeout.** The elicitation form waits until the user replies, cancels, or the session ends, matching the built-in question tool; the earlier 30-second bound was removed because a slow reply must not silently fail the question. Cleanup still runs on session deletion, runtime dispose, and an event stream that ends before settlement (the pending form is cancelled and agy receives the error so it falls back to the numbered text question). Pinned by `src/plugin/acp/host/opencode-form-gateway.test.ts` ("waits past the former 30-second bound until the user replies").
