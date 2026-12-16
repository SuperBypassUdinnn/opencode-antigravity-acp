# Plan 02: Antigravity ACP Integration

- **Target Issues**: -
- **Status**: In Progress
- **Primary Stack**: TypeScript (OpenCode plugin), agy CLI over ACP

## 1. Context & Objectives
Turn the `antigravity-acp` provider from a stateless chat bridge into a persistent, OpenCode-hosted model backend. OpenCode remains the only environment and the only conversation store; the agy CLI stays a model backend reached over ACP.

Detailed design: [`docs/superpowers/specs/2026-12-16-agy-opencode-acp-integration-design.md`](../docs/superpowers/specs/2026-12-16-agy-opencode-acp-integration-design.md)
Detailed execution plan: [`docs/superpowers/plans/2026-12-16-agy-opencode-acp-integration.md`](../docs/superpowers/plans/2026-12-16-agy-opencode-acp-integration.md)

## 2. Architectural Boundaries & Decisions
- The ACP protocol layer (`AcpConnection`) owns JSON-RPC only; turn orchestration moves into `AcpRuntime`, which depends on narrow ports (`SessionIdentity`, `SessionStore`, `PermissionGateway`, `McpCatalog`, `FormGateway`, `PromptPolicy`, `CredentialSource`).
- OpenCode implementations of the ports live in `src/plugin/acp/host/`; runtime and protocol modules never import OpenCode host types.
- One agy child per OpenCode location, multiplexing sessions; session continuity survives restarts through `session/load` and a versioned record in plugin storage.
- OpenCode owns tool permissions: agy requests are mapped to OpenCode permission actions and answered with the ACP schema shape, because agy treats any other shape as a denial.
- agy sessions stay in `default` mode; the runtime never reduces oversight by switching mode or by spawning with `--dangerously-skip-permissions`.
- Reasoning is stored in OpenCode and never replayed to agy.
- OpenCode-only guidance is trimmed from the system prompt with a fixed allowlist of observed instruction keys; unknown parts are kept.

## 3. Implementation Steps
- [x] Task 1: Answer permission requests with the ACP outcome shape.
- [x] Task 2: Define the runtime ports and shared types.
- [x] Task 3: Add the session identity and store host adapters.
- [x] Task 4: Extract `AcpRuntime` and keep the transport thin.
- [x] Task 5: Persist and restore agy sessions per OpenCode session.
- [x] Task 6: Mirror OpenCode MCP servers into agy sessions.
- [x] Task 7: Gate agy tool calls with the OpenCode permission rules.
- [x] Task 8: Bridge agy questions to OpenCode forms.
- [x] Task 9: Trim OpenCode-only guidance and add the agy overlay.
- [x] Task 10: Emit native thinking frames and thought token usage.
- [x] Task 11: Wire the host adapters and update the documentation.
- [x] Task 12: Add the live end-to-end integration harness.

## 4. Verification Gate
```bash
python3 scripts/verify_pipeline.py
python3 scripts/sync_backlog_status.py --check
npm run build && npm run test:e2e:acp
npx tsx script/test-acp-engine.ts permission session-reuse mcp question thinking
```
