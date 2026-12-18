# Route-3 Experiment: Display-Only Tool Parts via a Host API

Status: prototype, verified end to end, not upstreamed. This document records
what was built, the evidence, and the open questions for turning the route-3
experiment into an OpenCode core proposal.

## Objective

After PR #32, agy ACP tool calls (`tool_call` / `tool_call_update`) are only
visible in OpenCode as synthesized `[tool]` text narration (feature F-004).
Route 3 asks for a first-class path: a host API in the OpenCode core that lets
a plugin publish tool parts that are displayed in the transcript like any tool
part but never sent back to the model. This experiment prototypes and verifies
that path.

## Core prototype (pristine OpenCode v2.6.3 clone)

All core changes live in the experiment clone at
`~/.local/state/opencode-work/acp-tool-parts/opencode` (uncommitted). The
clone was pinned at tag `v2.6.3` (`af61279c`) and left untouched except for the
changes below.

1. Schema marker: optional `displayOnly` on `AssistantTool`
   (`packages/schema/src/session-message.ts`) and on `Tool.Input.Started`
   (`packages/schema/src/session-event.ts`). Optional additions only; no
   durable-version bump, old journals and old readers are unaffected.
2. Publisher: `createStreamEventPublisher` gained a `displayTool` handle with
   idempotent `start` / `complete` / `fail` methods
   (`packages/core/src/session/runner/publish-stream-event.ts`). They reuse the
   canonical `Tool.Input.Started` (with the marker) -> `Tool.Called`
   (`executed: false`) -> `Tool.Success` / `Tool.Failed` event sequence, track
   state in the same `tools` map, refuse ids that collide with a provider tool
   call, and are excluded from `needsContinuation` so a display part never
   triggers another step.
3. Active-step registry: new location-scoped service `SessionToolParts`
   (`packages/core/src/session/tool-parts.ts`) maps `sessionID` to the step
   that is currently writing its assistant message. `SessionStep.attempt`
   registers its publisher for the attempt scope, so a part can only attach to
   a live message; after the attempt ends the API fails with
   `SessionToolPart.NoActiveStepError` instead of writing into a settled
   message. Display calls are serialized through a semaphore because they
   arrive from out-of-band plugin fibers.
4. Step settlement: when a step ends normally, `failUnsettledDisplayTools`
   settles any part its host channel left open
   (`packages/core/src/session/runner/step.ts`). Interruption sweeps
   (`failUnsettledTools`) already cover display parts through the shared map.
5. Model history: `to-llm-message` drops `displayOnly` tool parts before
   building model messages (`packages/core/src/session/runner/to-llm-message.ts`),
   so Gemini-style lowering never sees them in assistant content.
6. Projection: `message-updater` propagates the marker from the
   `input.started` event into the stored part; part-row and inline writers
   preserve it on updates.
7. Host API: `ctx.session.toolPart.{start,complete,fail}` in
   `packages/core/src/plugin/host.ts`, resolving the session's Location like
   `ctx.session.form`. Promise-plugin domain types were added in
   `packages/plugin/src/{effect,promise}/session.ts` and wired in
   `packages/plugin/src/promise/adapter.ts` (direct host-method adapter; there
   is no HTTP endpoint by design).

## Plugin changes (this repository)

- `src/plugin/acp/ports.ts`: `ToolPartGateway` port plus
  `AcpToolCallObservation` (toolCallId, name, title, status, rawInput, text
  content chunks).
- `src/plugin/acp/host/opencode-tool-part-gateway.ts`: the adapter. It maps
  pending/in-progress statuses to `start`, `completed` to `start`+`complete`
  with the joined text content as output, and failed/cancelled statuses to
  `fail`. It never throws; every host failure resolves `false` and is logged
  as a debug diagnostic. `detectToolPartAPI` feature-detects
  `ctx.session.toolPart` at runtime, so the plugin keeps loading on cores
  without the API.
- `src/plugin/acp/synthesizer.ts`: with a gateway wired, every tool_call
  notification is reflected into the host and the `[tool]` narration is
  suppressed for calls the host displayed; a refused reflection falls back to
  the exact F-004 narration path (now factored into `narrateToolCall`). Without
  a gateway the narration behavior is byte-identical to before.
- `src/plugin/acp/transport.ts` + `src/v2.ts`: the gateway is optional config
  (`toolParts`), bound to the OpenCode session id from the request headers;
  no gateway is wired when the header or the host API is missing.
- `script/test-acp-tool-parts.mjs`: new E2E harness for the tool-part contract.

No cleanup hook is needed for tool parts on session deletion or dispose:
parts belong to the active step, and an interrupted turn settles them through
the step's own sweeps.

## Verification

- Core (clone): `bun run typecheck` clean; publisher display-tool lifecycle,
  service registry (register/relay/scope-end failure), and
  `to-llm-messages` exclusion tests pass, plus the adjacent
  session-step / session-step-duplicate-tool-id / session-projector suites.
- Plugin: `npm run typecheck`, `verify_pipeline.py --fast`, and the full Vitest
  suite (1836 tests, 80 files) pass, including new synthesizer gateway tests
  (suppress / fallback / rejection) and gateway adapter tests.
- E2E against real agy with the clone core (`script/test-acp-tool-parts.mjs`):
  2/2 PASS. The transcript contains a completed tool part
  (`name: "run_command"`, `executed: false`, `displayOnly: true`,
  `state.input.CommandLine` from agy's rawInput), no `[tool]` narration is
  emitted, a follow-up turn in the same session completes cleanly (history
  conversion does not break the request), and with `acp_tool_narration: "off"`
  the part is still displayed.
- F-004 regression E2E on a core without the tool-part API
  (`script/test-acp-integration.mjs`): 13/17 PASS, 3 NOT PERFORMED, 1 FAIL.
  Every scenario that exercises a touched path (narration summary/off/full,
  permission allow, MCP, thinking, compaction, streaming) passes. The one FAIL
  is the headless question scenario, which depends on agy's model choosing to
  elicit: the ACP child log shows the backend stream stalling silently after
  two `streamGenerateContent` requests with no update reaching the client, and
  a manual re-run without the harness reproduced the identical stall, so it is
  agy/backend-side model flakiness, not a plugin regression. The three NOT
  PERFORMED match the known environment limits (auto-allow permission
  environment; model-driven elicitation not offered).

## Findings and limitations

1. Display parts render through the existing canonical tool events, so every
   client (TUI live projection, DB replay, HTTP messages API) shows them
   without client changes. The public messages API even returns the
   `displayOnly` flag today because the schema addition flows through
   encoding; generated client types have not been regenerated for the
   prototype.
2. agy's completed `tool_call_update` carried no text content in the observed
   run, so the part's terminal output records `"(no output)"`. The gateway
   joins `content[].text` chunks when agy sends them; image and resource
   chunks are not representable in the current text-only `output` shape.
3. Ordering between display-tool events and provider stream events is
   best-effort: they publish from different fibers (host API via a semaphore,
   provider loop on its own). Consumers fold by tool id, and an ACP turn has
   no provider tool events at all, so no interleaving hazard was observed.
4. If the model stream fails retryably before any output, the step retries on
   the same assistant message and a display part from the abandoned attempt
   stays visible next to the retried step's parts. Rare, cosmetic, and
   documented here rather than fixed.
5. The host API is deliberately display-only. It cannot execute tools, forge
   permissions, or feed model context, which keeps the security surface small:
   the parts reuse the ordinary projection path and are filtered from model
   history exactly once, in `to-llm-message`.
6. Upstreaming needs decisions outside this prototype: the public event/DSL
   shape (`displayOnly` naming), whether the client SDK types should be
   regenerated, a stable error contract for `NoActiveStepError`, and whether
   `ctx.session.toolPart` should also expose progress/metadata updates.

## Where the pieces live

- Core prototype: the pristine `v2.6.3` clone work tree has been deleted to
  reclaim disk. The complete core diff survives as
  `~/.local/state/opencode-work/acp-tool-parts/core-route3.patch`; applying it
  to a fresh `anomalyco/opencode` checkout at tag `v2.6.3` (`af61279c`)
  reproduces the prototype (two of its test-layer files,
  `packages/core/test/session-step*.test.ts` and `packages/core/perf/snapshot.ts`,
  register `SessionToolParts.node` in their test layers; `packages/core/test/plugin/fixture.ts`
  and `packages/core/test/plugin/host.ts` do the same, so unit and plugin-host
  tests build).
- Plugin: this repository, merged to `main` (`e477b36`), with the new E2E
  harness at `script/test-acp-tool-parts.mjs` and the regression harness
  `script/test-acp-integration.mjs` unchanged.
