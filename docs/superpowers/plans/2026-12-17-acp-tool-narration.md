# ACP Tool Narration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the repeated, untruncated tool-execution narration in the `antigravity-acp` transcript with one short line per tool call, and make the level of detail configurable.

**Architecture:** The narration lives only in the ACP transport path. `SseSynthesizer` turns agy's `tool_call` and `tool_call_update` notifications into assistant text parts, and `formatToolNarration` in `dialect.ts` renders the text. The change keeps the ACP JSON-RPC contract and the Gemini SSE frame shape untouched. The synthesizer gains a per-tool-call identity (the agy tool-call id), a narration mode, and a truncated label, so a call that reports several status changes produces one line instead of one line per status.

**Tech Stack:** TypeScript (strict, ESM, extensionless relative imports), Node 20+, Vitest, agy CLI 1.5.30 over ACP, OpenCode 2.x host APIs.

**Spec:** `.planning/04-acp-tool-narration.md` and `docs/backlog/features/F-004-acp-tool-narration.md`

**Issue:** [#30](https://github.com/SuperBypassUdinnn/opencode-antigravity-auth/issues/30)

## Global Constraints

- The narration contract is exact and must not drift:
  - Summary line: `[tool] <label>`.
  - Failure line: `[tool] <label> <status>`.
  - The label is at most 60 characters; a longer label is cut to 57 characters and gets `...` appended, so the result is exactly 60 characters.
  - The label is agy's `rawInput.toolSummary` when it is a non-empty string, otherwise the tool title.
  - Failure statuses are `failed`, `error`, `cancelled` and `canceled`, compared case-insensitively.
- The configuration key is `acp_tool_narration` with the values `summary`, `full` and `off`. The default is `summary`.
- The tool-call identity is read from the ACP `toolCallId` field, which is the field agy sends on the wire (the live probe reads `u.toolCallId` and prints values such as `call_1356091057675505452`). `id` is accepted as a fallback for agents that use that name.
- `full` mode keeps the previous narration byte-for-byte (`[tool] <title> <status>` per status change, deduplicated by the consecutive title and status pair), so a user who opts in sees no behaviour change.
- `off` mode emits no tool narration at all.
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

1. Two different tool calls with the same title. They must not collapse into one narration line.
2. A tool call that reports a failure after its first status. The failure must reach the transcript, and the successful-call invariant must still hold for the calls that did not fail.
3. An agy payload without a tool-call id. The narration must degrade to something deterministic instead of merging unrelated calls.
4. The `off` mode. No tool narration may reach the transcript, and the answer text must still arrive unchanged.
5. The live engine and end-to-end suites. Their assertions currently expect the literal `completed` in a tool line; they must be updated to the new contract, never weakened or deleted.

---

### Task 1: Narration formatting in the dialect

**Files:**
- Modify: `src/plugin/acp/dialect.ts`
- Test: `src/plugin/acp/dialect.test.ts`

**Interfaces:**
- Consumes: the existing `formatToolNarration` helper and the `AcpNotice` types in the same module.
- Produces:
  ```ts
  export type AcpToolNarrationMode = "summary" | "full" | "off"
  export const TOOL_NARRATION_LABEL_LIMIT = 60
  export function toolNarrationLabel(call: { title?: string; toolSummary?: string }): string
  export function toolFailureStatus(status: string | undefined): boolean
  export function formatToolNarration(
    call: { title?: string; status?: string; toolSummary?: string },
    mode: AcpToolNarrationMode,
  ): string | undefined
  export function formatToolFailure(
    call: { title?: string; status?: string; toolSummary?: string },
  ): string
  ```

- [ ] **Step 1: Write the failing dialect tests**

Add to `src/plugin/acp/dialect.test.ts`:

- a test named "keeps the previous narration in full mode" that calls `formatToolNarration({ title: "echo hi", status: "completed" }, "full")` and expects `"[tool] echo hi completed"`;
- a test named "returns no narration in off mode" that expects `formatToolNarration({ title: "echo hi", status: "completed" }, "off")` to be `undefined`;
- a test named "prefers the agy tool summary for the summary label" that calls `formatToolNarration({ title: "echo hi", status: "execute", toolSummary: "Echo test string" }, "summary")` and expects `"[tool] Echo test string"`;
- a test named "falls back to the title when no tool summary is present" that expects `"[tool] echo hi"`;
- a test named "truncates a long label to 60 characters" that builds a title of 80 characters and expects the narration to be `"[tool] " + title.slice(0, 57) + "..."`, with the label exactly 60 characters long;
- a test named "treats failed, error, cancelled and canceled as failure statuses" that expects `toolFailureStatus` to be `true` for those four values and `false` for `"completed"`, `"execute"`, `"pending"` and `undefined`;
- a test named "renders the failure line with the label and the status" that expects `formatToolFailure({ title: "echo hi", status: "failed" })` to be `"[tool] echo hi failed"`.

- [ ] **Step 2: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/acp/dialect.test.ts
```

Expected: FAIL with the missing exports.

- [ ] **Step 3: Implement the narration helpers**

In `src/plugin/acp/dialect.ts`:

- add the `AcpToolNarrationMode` type and the `TOOL_NARRATION_LABEL_LIMIT` constant with the value `60`;
- implement `toolNarrationLabel` so it returns the trimmed `toolSummary` when it is a non-empty string and the trimmed title otherwise, then truncates the result to the limit: keep the first `TOOL_NARRATION_LABEL_LIMIT - 3` characters and append `...` when the untruncated label is longer than the limit;
- implement `toolFailureStatus` so it compares the status case-insensitively against `failed`, `error`, `cancelled` and `canceled`;
- implement `formatToolNarration` so that `off` returns `undefined`, `full` returns the existing `"[tool] <title> <status>"` text, and `summary` returns `"[tool] " + toolNarrationLabel(call)`;
- implement `formatToolFailure` so it returns `"[tool] " + toolNarrationLabel(call) + " " + status`, with the status omitted when it is absent;
- keep the module's existing exports and behaviour unchanged.

- [ ] **Step 4: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/acp/dialect.test.ts
npm run typecheck
```

Expected: PASS.

---

### Task 2: One narration line per tool call in the synthesizer

**Files:**
- Modify: `src/plugin/acp/synthesizer.ts`
- Modify: `src/plugin/acp/testing/fake-agy.ts`
- Test: `src/plugin/acp/synthesizer.test.ts`

**Interfaces:**
- Consumes: `formatToolNarration`, `formatToolFailure`, `toolFailureStatus` and `AcpToolNarrationMode` from `src/plugin/acp/dialect.ts` (Task 1).
- Produces:
  ```ts
  export class SseSynthesizer {
    constructor(opts: { modelId: string; toolNarration?: AcpToolNarrationMode })
  }
  ```
  The mode defaults to `"summary"`.

- [ ] **Step 1: Write the failing synthesizer tests**

Add to `src/plugin/acp/synthesizer.test.ts`:

- a test named "emits one narration line for a tool call with several status changes" that feeds the synthesizer a `tool_call` and two `tool_call_update` notifications that carry the same `id` and different statuses, then asserts that the synthesised text contains exactly one `[tool]` line;
- a test named "keeps one narration line per distinct tool call id" that feeds two tool calls with different ids and the same title, then asserts two narration lines;
- a test named "reads the tool call id from the ACP toolCallId field" that feeds two tool calls that carry `toolCallId` (the field agy sends on the wire) with different values and the same title, then asserts two narration lines;
- a test named "reports a failure that arrives after the first status" that feeds a `tool_call` and then a `tool_call_update` with status `failed` for the same id, then asserts that the second narration line names the failure;
- a test named "emits no narration in off mode" that constructs the synthesizer with `toolNarration: "off"`, feeds a tool call, and asserts that no `[tool]` text was produced;
- a test named "keeps the per-status narration in full mode" that constructs the synthesizer with `toolNarration: "full"`, feeds a tool call and a status change, and asserts that both `[tool] echo hi execute` and `[tool] echo hi completed` are present;
- a test named "uses the agy tool summary for the narration label" that feeds a tool call whose `rawInput` carries `toolSummary` and asserts that the narration line carries the summary instead of the raw title.

- [ ] **Step 2: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/acp/synthesizer.test.ts
```

Expected: FAIL with the repeated narration lines and the unknown constructor option.

- [ ] **Step 3: Implement the per-tool-call narration**

In `src/plugin/acp/testing/fake-agy.ts`:

- send the tool-call id under the ACP field name `toolCallId` (the field the live agy probe observed), so the test double matches the wire protocol it documents itself as mirroring.

In `src/plugin/acp/synthesizer.ts`:

- accept `toolNarration?: AcpToolNarrationMode` in the constructor options, default it to `"summary"`, and store it;
- reset the narration state in `start()`, including the set of seen tool calls and the set of tool calls whose failure was already reported;
- in the `tool_call` and `tool_call_update` branch of `onUpdate`, read the tool-call identity from `toolCallId` and fall back to `id`, read the `title`, the `status` and the `toolSummary` from `rawInput` (only when `rawInput` is an object with a string `toolSummary`);
- in `off` mode, return without producing any text;
- in `full` mode, keep the current behaviour exactly: deduplicate by the consecutive title and status pair and emit `formatToolNarration(call, "full")`;
- in `summary` mode, derive the key from the tool-call `id` when it is a non-empty string, otherwise from the title, otherwise from the status; skip the update when no key can be derived;
  - when the key is new, remember it and emit the failure line when the status is a failure status, otherwise the summary line;
  - when the key is already known, emit the failure line only when the status is a failure status that has not been reported for that key yet;
- keep the assistant text, thinking text and usage handling unchanged.

- [ ] **Step 4: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/acp/synthesizer.test.ts src/plugin/acp/dialect.test.ts
npm run typecheck
```

Expected: PASS.

---

### Task 3: Configuration plumbing for the narration mode

**Files:**
- Modify: `src/plugin/config/schema.ts`
- Modify: `src/plugin/acp/transport.ts`
- Modify: `src/v2.ts`
- Test: `src/plugin/config/schema.test.ts`
- Test: `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpToolNarrationMode` from `src/plugin/acp/dialect.ts` (Task 1) and the synthesizer option from Task 2.
- Produces:
  ```ts
  // src/plugin/config/schema.ts
  acp_tool_narration: z.enum(["summary", "full", "off"]).default("summary")

  // src/plugin/acp/transport.ts
  export interface AcpTransportConfig {
    // ...
    toolNarration?: AcpToolNarrationMode
  }
  ```

- [ ] **Step 1: Write the failing configuration and transport tests**

Add to `src/plugin/config/schema.test.ts` a test named "defaults acp_tool_narration to summary" that parses an empty configuration and expects `acp_tool_narration` to be `"summary"`, plus a test named "rejects an unknown acp_tool_narration value" that expects the parse to fail for `"verbose"`.

Add to `src/plugin/acp/transport.test.ts` a test named "passes the configured narration mode to the synthesizer" that builds an `AcpTransport` whose config carries `toolNarration: "off"`, runs a turn against the fake agy that emits a tool call, and asserts that the response body carries no `[tool]` text. Add a second test named "uses the summary narration by default" that builds a transport without the option, runs the same turn, and asserts that the body carries exactly one `[tool]` line.

- [ ] **Step 2: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/config/schema.test.ts src/plugin/acp/transport.test.ts
```

Expected: FAIL with the unknown configuration key and the repeated narration lines.

- [ ] **Step 3: Add the configuration key**

In `src/plugin/config/schema.ts`:

- add `acp_tool_narration: z.enum(["summary", "full", "off"]).default("summary")` next to the other `acp_*` keys, with a doc comment that names the three modes, the default and the fact that `full` restores the previous per-status narration;
- add `acp_tool_narration: "summary"` to `DEFAULT_CONFIG`.

- [ ] **Step 4: Wire the mode through the transport**

In `src/plugin/acp/transport.ts`:

- add `toolNarration?: AcpToolNarrationMode` to `AcpTransportConfig`;
- read the mode from `opts.config.toolNarration ?? "summary"` in the transport and pass it to `new SseSynthesizer({ modelId, toolNarration })`;
- leave the runtime untouched.

In `src/v2.ts`:

- add `toolNarration: acpConfig.acp_tool_narration` to `acpTransportConfig`.

- [ ] **Step 5: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/config/schema.test.ts src/plugin/acp/transport.test.ts
npm run typecheck
npm run build
```

Expected: PASS.

---

### Task 4: End-to-end co-evolution, live engine check, and documentation

**Files:**
- Modify: `script/test-acp-engine.ts`
- Modify: `script/test-acp-integration.mjs`
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `.planning/04-acp-tool-narration.md`
- Modify: `docs/backlog/features/F-004-acp-tool-narration.md`

**Interfaces:**
- Consumes: the summary narration contract from Tasks 1 to 3.
- Produces: the live evidence that the new contract holds against a real agy session and a real OpenCode server.

- [ ] **Step 1: Update the live engine permission check**

In `script/test-acp-engine.ts`, the `permission` check currently requires the literal `completed` inside a `[tool]` line, which the summary contract removes. Change it to the new contract:

- extract every narration line with `/^\[tool\].*$/gm` from the response body;
- assert that exactly one narration line is present;
- assert that the line carries no failure word (`failed`, `error`, `cancelled`);
- assert that the marker `acp-engine-ok` appears in the body, so the tool really ran;
- keep the `NOT PERFORMED` path for a missing agy binary and report `FAIL` when the narration contract does not hold.

- [ ] **Step 2: Update and extend the end-to-end harness**

In `script/test-acp-integration.mjs`:

- change `scenarioPermissionAllow`, which currently requires `/\[tool\][^\[]*completed/i`, to the new contract: exactly one narration line for the tool call, no failure word in it, and the marker still present in the transcript;
- add a scenario named "tool narration: the summary mode emits one short line per tool call" that starts the server with the default configuration, runs a turn that asks agy to run exactly one command, and asserts that exactly one narration line is present, that the label after the `[tool] ` prefix is at most 60 characters, and that the command output reached the transcript;
- add a scenario named "tool narration: the off mode emits no narration" that starts a second server with `acp_tool_narration: "off"` and asserts that no narration line is present while the answer text still arrives;
- add a scenario named "tool narration: the full mode keeps one line per status change" that starts a third server with `acp_tool_narration: "full"` and asserts that at least two narration lines are present and that they carry a status word;
- report `NOT PERFORMED` with the exact blocker when the environment does not let the tool run, instead of failing the scenario.

- [ ] **Step 3: Run the live suites**

```bash
npm run build
npx tsx script/test-acp-engine.ts permission
npm run test:e2e:acp
```

Expected: the engine `permission` check reports PASS under the new contract, and the end-to-end harness reports the three narration scenarios as PASS, or `NOT PERFORMED` with the exact blocker.

- [ ] **Step 4: Update the documentation**

- `README.md`: add `acp_tool_narration` to the configuration table with the three values and the default, and describe the narration output shape;
- `CHANGELOG.md`: add an entry under the current release section stating that the ACP provider now emits one short narration line per tool call by default, that the old behaviour is available through `acp_tool_narration: "full"`, and that the raw command is truncated to 60 characters;
- `docs/ARCHITECTURE.md`: describe where the narration is produced, the per-tool-call identity, the three modes and the failure line;
- `.planning/04-acp-tool-narration.md`: mark the implementation steps as done and the status as `Done`;
- `docs/backlog/features/F-004-acp-tool-narration.md`: tick the implementation checklist and fill the objective verification matrix with the commands that were run and their results, including the exact blocker for any `NOT PERFORMED` item.

- [ ] **Step 5: Run the full verification**

```bash
python3 scripts/verify_pipeline.py
python3 scripts/sync_backlog_status.py --check
```

Expected: PASS.

