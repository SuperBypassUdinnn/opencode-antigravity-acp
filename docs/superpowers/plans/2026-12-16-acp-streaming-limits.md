# ACP Streaming, Model Limits, and Reasoning Effort Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the `antigravity-acp` provider stream responses progressively, advertise the same model limits as the native provider, and expose agy's reasoning effort as a plugin setting.

**Architecture:** The transport keeps parsing requests and assembling SSE, but it now returns the response before the turn completes and pushes frames into the stream as agy emits them. The runtime exposes a start-and-subscribe contract so the prompt runs in the background while per-session serialisation still waits for turn completion. Model limits are derived from the native provider's model definitions, and the reasoning effort is applied through agy's own `session/set_config_option`.

**Tech Stack:** TypeScript (strict, ESM, extensionless relative imports), Node 20+, Vitest, `@opencode/plugin` 2.x host APIs, agy CLI 1.5.30 over ACP.

**Spec:** `.planning/03-acp-streaming-limits.md` and `docs/backlog/features/F-003-acp-streaming-limits.md`
**Issue:** [#28](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth/issues/28)

## Global Constraints

- The ACP permission answer must keep the schema shape `{ "outcome": { "outcome": "selected", "optionId": "<id>" } }`; cancellation uses `{ "outcome": { "outcome": "cancelled" } }`.
- The agy session stays in `default` mode; never call `session/set_mode` and never spawn with `--dangerously-skip-permissions` unless `acp_auto_approve` is explicitly true.
- The native Antigravity provider, its headers and its request path must not change; all new hooks stay registered with `providerID: "antigravity-acp"`.
- Runtime and protocol modules must not import `@opencode/plugin` or `@opencode/schema`; only `src/plugin/acp/host/*` may touch host types.
- Never log credentials, tokens, prompt bodies or full command output.
- TypeScript style: strict, 2-space indent, double quotes, no semicolons, named exports, `import type` for type-only imports, extensionless relative imports, no `as any`, no ts-ignore, and no `as unknown as` double casts as a substitute for a real type.
- Every non-trivial file starts with the architecture header: `Purpose`, `Data & Logic Flow`, `Key Components`.
- Formal technical English in code, tests and documentation; no emojis.
- CodeGraph is initialised for this repository: run `codegraph explore -p /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-auth "<symbols>"` before grep or broad reading.
- Never dispatch subagents from an implementer; never run `worktree_land`, `git merge` or a rebase onto `main`; commit only on the current branch.
- Verification commands: `npx vitest run <file>`, `npm run typecheck`, `npm test`, `npx knip`, `python3 scripts/doc_drift_check.py`, `python3 scripts/verify_pipeline.py --fast`, `python3 scripts/verify_pipeline.py`.

## Review Focus

Inputs the spec implies but no single task's tests cover, ordered by how likely they are to bite:

1. A turn fails after the response started. The client must see a closed stream carrying the error, never an open stream that hangs the session.
2. A second turn for the same OpenCode session starts while the first is still streaming. The two prompts must not interleave inside one agy session.
3. The agy child dies mid-turn. The stream must close, the idle timer must still fire, and the next turn must recover through `session/load`.
4. The ACP model id has no matching native definition. The advertised limit must fall back to the same default the native provider uses, never to zero.
5. agy rejects `session/set_config_option`. The turn must still succeed and the rejection must be logged, not propagated.

---

### Task 1: Progressive ACP delivery

**Files:**
- Modify: `src/plugin/acp/synthesizer.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/transport.ts`
- Test: `src/plugin/acp/synthesizer.test.ts`
- Test: `src/plugin/acp/runtime.test.ts`
- Test: `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: the existing `AcpUpdate`, `AcpTurnResult` and `AcpPermissionOption` types, the `AcpSessionMap` planner, and the `fake-agy` test double.
- Produces:
  - `SseSynthesizer.fail(error: Error): void`, which pushes a final frame and closes the stream.
  - `SseSynthesizer.stream(): ReadableStream<Uint8Array>` that delivers frames pushed after the stream was created, buffering frames pushed before it.
  - `AcpRuntime.startTurn(input: AcpTurnInput, sink: AcpTurnSink): Promise<AcpTurnHandle>` with
    ```ts
    export interface AcpTurnSink { onUpdate(update: AcpUpdate): void }
    export interface AcpTurnHandle { done: Promise<AcpTurnOutcome> }
    ```
    where `startTurn` resolves once the agy session is established and the prompt is dispatched, and `done` settles when the turn ends.
  - `AcpTransport.fetch` returns the response before the turn completes.

- [ ] **Step 1: Write the failing synthesizer test**

Add to `src/plugin/acp/synthesizer.test.ts` a test named "delivers frames pushed after the stream was created" that creates the synthesizer, calls `stream()`, reads the first chunk, then pushes a text delta and asserts the next chunk arrives without closing the stream. Add a test named "closes the stream with an error frame" that calls `fail(new Error("boom"))` and asserts the stream ends and the last frame carries the error.

- [ ] **Step 2: Write the failing runtime and transport tests**

Add to `src/plugin/acp/runtime.test.ts` a test named "resolves startTurn before the prompt completes" that starts a turn against the fake agy, asserts the returned handle arrives while the fake agy has not finished, and asserts the updates reach the sink. Add a test named "serialises the next turn on turn completion" that starts a second turn for the same session before the first finishes and asserts the fake agy received the second prompt only after the first ended.

Add to `src/plugin/acp/transport.test.ts` a test named "returns the response before the turn completes" that reads the first body chunk while the fake agy is still working.

- [ ] **Step 3: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/acp/synthesizer.test.ts src/plugin/acp/runtime.test.ts src/plugin/acp/transport.test.ts
```

Expected: FAIL with the missing methods and the late first chunk.

- [ ] **Step 4: Make the synthesizer incremental**

In `src/plugin/acp/synthesizer.ts`:

- keep the frame buffer for `chunks()`, and add a controller that is attached when `stream()` starts;
- push every frame to the buffer and, when a controller is attached, to the controller;
- add `fail(error: Error): void` that pushes a final frame the Google SDK surfaces as an error and closes the controller;
- verify the exact error frame shape against the installed `@ai-sdk/google` stream parser; if that parser cannot represent a mid-stream error, emit the error as a text part with `finishReason: "STOP"` and log a warning. Pin the chosen behaviour in the test.

- [ ] **Step 5: Add the start-and-subscribe contract to the runtime**

In `src/plugin/acp/runtime.ts`:

- rename the current turn entry point to `startTurn(input, sink)`: await session establishment, dispatch `conn.prompt(...)` without awaiting it, resolve with `{ done }`, and push every update into `sink.onUpdate`;
- keep the per-session queue serialising on turn completion, so the next turn waits for `done`, not only for the start;
- keep `beginActivity` and `endActivity` spanning the background prompt;
- reject `startTurn` when session establishment fails, and reject `done` when the prompt fails.

- [ ] **Step 6: Return the response early from the transport**

In `src/plugin/acp/transport.ts`:

- create the synthesizer, call `runtime.startTurn(...)`, and return `new Response(synthesizer.stream(), { headers })` as soon as the handle is available;
- attach `handle.done.then((outcome) => synthesizer.onTurnDone(outcome)).catch((error) => synthesizer.fail(error))`;
- keep the non-streaming `generateContent` path on the buffered `chunks()` route;
- remove the now-unused synchronous turn entry point only when nothing else calls it.

- [ ] **Step 7: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/acp
npm run typecheck
```

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/plugin/acp/synthesizer.ts src/plugin/acp/synthesizer.test.ts \
        src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts \
        src/plugin/acp/transport.ts src/plugin/acp/transport.test.ts
git commit -m "feat(acp): stream ACP responses progressively"
```

### Task 2: Advertise the native model limits for ACP models

**Files:**
- Create: `src/plugin/acp/model-limits.ts`
- Modify: `src/v2.ts`
- Test: `src/plugin/acp/model-limits.test.ts`
- Test: `src/v2.test.ts`

**Interfaces:**
- Consumes: the native model definitions built by `buildAccountModelDefinitions` in `src/plugin/config/models-v2.ts`, whose limits already come from the Antigravity catalog with a `{ context: 200000, output: 64000 }` fallback.
- Produces:
  ```ts
  export interface AcpModelLimits { context: number; output: number }
  export function acpNativeModelKey(acpModelId: string): string
  export function acpModelLimits(acpModelId: string, definitions: V2ModelDefinitions): AcpModelLimits
  ```
  `acpNativeModelKey("gemini-4-hydrogen-high")` returns `"antigravity-gemini-4-hydrogen"`: prefix `antigravity-` and drop a trailing tier (`low`, `medium`, `high`, `xhigh`). `acpModelLimits` returns the native definition's limit when it exists and the native fallback otherwise.

- [ ] **Step 1: Write the failing tests**

Create `src/plugin/acp/model-limits.test.ts` with:

- a test asserting `acpNativeModelKey("gemini-4-hydrogen-high") === "antigravity-gemini-4-hydrogen"` and the same for `claude-opus-5-5-medium`;
- a test asserting `acpModelLimits` returns the limit of the matching native definition;
- a test asserting an unknown model id falls back to `{ context: 200000, output: 64000 }`.

Add to `src/v2.test.ts` a test named "registers the ACP models with the native limits" that boots the plugin, reads the registered ACP models, and asserts every model advertises the same `limit` as the native definition for its family.

- [ ] **Step 2: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/acp/model-limits.test.ts src/v2.test.ts
```

Expected: FAIL with the missing module and the default limits.

- [ ] **Step 3: Implement the mapping and apply it**

Create `src/plugin/acp/model-limits.ts` with the two exported functions and the architecture header. In `src/v2.ts`, set `limit` on every ACP model inside the existing `editor.models.update(ACP_PROVIDER_ID, ...)` call, using `acpModelLimits(modelInfo.modelId, modelDefinitions)` where `modelDefinitions` is the native definition map already built for the native provider.

- [ ] **Step 4: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/acp/model-limits.test.ts src/v2.test.ts
npm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/model-limits.ts src/plugin/acp/model-limits.test.ts src/v2.ts src/v2.test.ts
git commit -m "fix(acp): advertise the native model limits for ACP models"
```

### Task 3: Configurable reasoning effort for ACP sessions

**Files:**
- Modify: `src/plugin/config/schema.ts`
- Modify: `src/plugin/acp/connection.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/v2.ts`
- Test: `src/plugin/config/schema.test.ts`
- Test: `src/plugin/acp/connection.test.ts`
- Test: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: agy's `session/set_config_option` request, verified in probes 11, 15 and 18b, which accepts `{ sessionId, configId, value }`.
- Produces:
  - `acp_thought_level: "low" | "medium" | "high" | "xhigh"` in the configuration schema, defaulting to `"high"`, which is agy's own default.
  - `AcpConnection.setConfigOption(sessionId: string, configId: string, value: string): Promise<void>`.
  - `AcpRuntimeOptions.thoughtLevel: "low" | "medium" | "high" | "xhigh"`, applied after every `session/new`, `session/load` and `session/fork`.

- [ ] **Step 1: Write the failing tests**

Add to `src/plugin/config/schema.test.ts` a test asserting the default is `"high"` and that an invalid value is rejected. Add to `src/plugin/acp/connection.test.ts` a test asserting `setConfigOption` sends `{ sessionId, configId, value }`. Add to `src/plugin/acp/runtime.test.ts` a test named "applies the thought level after every session creation path" that asserts the fake agy recorded `session/set_config_option` with `configId: "thought_level"` after `session/new`, and a test named "keeps the turn alive when the option is rejected" that makes the fake agy reject the option and asserts the turn still succeeds.

- [ ] **Step 2: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/config/schema.test.ts src/plugin/acp/connection.test.ts src/plugin/acp/runtime.test.ts
```

Expected: FAIL with the missing key and method.

- [ ] **Step 3: Implement the setting**

In `src/plugin/config/schema.ts` add the key with its default and update the defaults object. In `src/plugin/acp/connection.ts` add `setConfigOption`. In `src/plugin/acp/runtime.ts` apply the option after each session creation path, swallow a rejection with a warning, and never fail a turn because of it. In `src/v2.ts` pass the configured value into the runtime options.

- [ ] **Step 4: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/config/schema.test.ts src/plugin/acp/connection.test.ts src/plugin/acp/runtime.test.ts
npm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/config/schema.ts src/plugin/config/schema.test.ts \
        src/plugin/acp/connection.ts src/plugin/acp/connection.test.ts \
        src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts src/v2.ts
git commit -m "feat(acp): make the ACP reasoning effort configurable"
```

### Task 4: Live suites and documentation

**Files:**
- Modify: `script/test-acp-engine.ts`
- Modify: `script/test-acp-integration.mjs`
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: the live agy binary, the isolated OpenCode harness, and the three implementation tasks above.
- Produces: a `streaming` engine check, an end-to-end scenario for the compaction trigger, and the user-facing documentation for the new configuration key and the isolation rules.

- [ ] **Step 1: Add the live engine checks**

In `script/test-acp-engine.ts` add a `streaming` check that runs one turn and asserts the first body chunk arrives materially before the turn ends, and extend the `thinking` check to report the applied `thought_level`.

- [ ] **Step 2: Add the end-to-end scenarios**

In `script/test-acp-integration.mjs` add a scenario that reads the session context usage endpoint and asserts the compaction trigger is derived from the advertised limit of the selected model, and a scenario that asserts the stored message has `time.firstToken` materially before `time.streamed`.

- [ ] **Step 3: Run the live suites**

```bash
npm run build
npx tsx script/test-acp-engine.ts permission session-reuse mcp question thinking streaming
npm run test:e2e:acp
```

Expected: every check passes, or reports `NOT PERFORMED` with the exact blocker.

- [ ] **Step 4: Update the documentation**

- `README.md`: the `acp_thought_level` row in the configuration table, a note that the user's own agy CLI settings do not reach ACP sessions because the provider always runs with `--gemini-dir`, and the corrected description of the streaming behaviour.
- `CHANGELOG.md`: an entry for the progressive delivery, the corrected model limits and the new configuration key.
- `docs/ARCHITECTURE.md`: the streaming contract of the runtime and the synthesizer, the limit derivation, and the reasoning-effort application.
- `AGENTS.md`: the helper-script note must list every engine check, including `streaming`.

- [ ] **Step 5: Run the full verification pipeline**

```bash
python3 scripts/doc_drift_check.py
python3 scripts/verify_pipeline.py
python3 scripts/sync_backlog_status.py --check
```

Expected: all PASS.

- [ ] **Step 6: Update the feature log and commit**

Mark every checklist item in `docs/backlog/features/F-003-acp-streaming-limits.md` as done, fill the verification matrix with the measured results, then commit:

```bash
git add script/test-acp-engine.ts script/test-acp-integration.mjs \
        README.md CHANGELOG.md docs/ARCHITECTURE.md AGENTS.md \
        docs/backlog/features/F-003-acp-streaming-limits.md
git commit -m "test(acp): cover progressive delivery and document the ACP fixes"
```
