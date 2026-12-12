# Antigravity ACP Transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in `antigravity-acp` provider that runs model turns through Google's official `agy` CLI over ACP (stdio JSON-RPC), with zero plugin-originated Google traffic, while leaving the wire transport untouched.

**Architecture:** A synthetic fetch injected via `ctx.aisdk.hook("sdk")` for provider `antigravity-acp` feeds an `AcpTransport` facade; the facade drives a lazy singleton `agy acp` child process (ndjson JSON-RPC over stdio), maps OpenCode session history onto ACP sessions (delta / fork / replay), classifies in-band account notices through a dialect layer, and synthesizes Gemini SSE responses from ACP session updates. Permission requests from agy are relayed to OpenCode approval when the plugin API allows it, else denied by default behind a config escape hatch.

**Tech Stack:** TypeScript strict (repo conventions: no semicolons, double quotes, 2-space, `import type`, extensionless relative imports, named exports), Zod v4 for config, Vitest 3 with an in-process fake ACP server (no new runtime dependencies).

**Spec:** `docs/superpowers/specs/2026-12-12-antigravity-acp-transport-design.md` (binding authority; this plan argues from it. Spike evidence: `~/.local/state/opencode-report/agy-acp-spike/SPIKE-REPORT.md`.)

## Global Constraints

- Zero network traffic to Google from the ACP path; the only outbound process is `agy acp` (spec 1, D2).
- No patching of `globalThis.fetch`; integration via `ctx.aisdk.hook("sdk", ..., { providerID: "antigravity-acp" })` mirroring `src/v2.ts:743-757`.
- The wire transport (`src/plugin.ts`, `src/plugin/request.ts`, wire config keys, account machinery) must remain byte-identical; existing suite (1525 tests) passes unchanged.
- knip delta-zero: 36 pre-existing findings at base; no NEW blocking findings (existing controller standard). If `src/plugin/acp/testing/fake-agy.ts` is flagged, add it to the knip ignore configuration in the same commit.
- Style: strict TS; no `as any`/`@ts-ignore`; no semicolons; double quotes; 2-space indent; `import type` for types; extensionless relative imports; named exports only; kebab-case files; tests colocated `*.test.ts`; no emojis anywhere.
- No new runtime dependencies. The fake ACP server uses `node:stream` `PassThrough` only.
- Config defaults pinned by spec 7: `agy_path: "agy"`, `acp_min_version: "1.5.22"`, `acp_sandbox: false`, `acp_idle_ms: 600000`; plus the escape hatch `acp_permission_fallback: "deny" | "allow"` (default `"deny"`, spec 11 risk item).
- No automatic retries of `session/prompt` on account-state failures; transient transport errors retry once (spec 8).
- Child env always includes `AGY_CLI_DISABLE_AUTO_UPDATE=true` (spec 5.3).
- Every commit: `git status --short` first, stage only files the task lists (never `git add -A`), plain-text Conventional Commit message, pre-commit fast pipeline passes.
- Version gate compares the version agy itself reports in `initialize` (`agentInfo.version`, probe-verified field) against `acp_min_version`; equivalent to spec 5.3's "read agy version at spawn" with one fewer process. Deviation noted here deliberately.

## Review Focus

Failure modes the spec implies that most easily bite a person using this transport; each is pinned by a test in the owning task.

1. **History rewrite is never re-sent into a live agy session.** A request whose contents are shorter or diverge from the sent prefix must trigger fork/replay, never a duplicate append. Test: Task 5.
2. **Regenerate (truncated history) must not fork** (fork would inherit the answer being regenerated; spec D4 "titik-potong tidak pas" clause) and must replay into a fresh session instead. Test: Task 5 + Task 8.
3. **A TOS notice arriving after partial text is still classified** (probe shows notices arrive as plain text mid-stream, possibly after deltas). Test: Task 6 + Task 7.
4. **Idle shutdown must not fire while a turn or a permission wait is active.** Test: Task 4.
5. **Child death during a pending request rejects that request promptly** instead of hanging the turn. Test: Task 2.

---

### Task 1: ACP config keys

**Files:**
- Modify: `src/plugin/config/schema.ts` (add keys near the existing transport-agnostic section, after line ~160)
- Test: `src/plugin/config/schema.test.ts` (extend; the file exists)

**Interfaces:**
- Consumes: existing Zod schema object in `src/plugin/config/schema.ts`.
- Produces: `acpConfigSchema` fields readable via the existing loader as `agy_path` (string, default `"agy"`), `acp_min_version` (string, default `"1.5.22"`), `acp_sandbox` (boolean, default `false`), `acp_idle_ms` (positive int, default `600000`), `acp_permission_fallback` (enum `"deny" | "allow"`, default `"deny"`). Later tasks read them via the same config object the wire keys use.

- [ ] **Step 1: Write the failing test** in `src/plugin/config/schema.test.ts`

```ts
it("defaults ACP transport keys", () => {
  const parsed = fullConfigSchema.parse({});
  expect(parsed.agy_path).toBe("agy")
  expect(parsed.acp_min_version).toBe("1.5.22")
  expect(parsed.acp_sandbox).toBe(false)
  expect(parsed.acp_idle_ms).toBe(600000)
  expect(parsed.acp_permission_fallback).toBe("deny")
})
it("rejects a non-positive acp_idle_ms", () => {
  expect(() => fullConfigSchema.parse({ acp_idle_ms: 0 })).toThrow()
})
```

(If the schema file exports a differently named root schema, use that name; mirror how existing tests in the file parse config.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/plugin/config/schema.test.ts`
Expected: FAIL, keys missing.

- [ ] **Step 3: Implement** the five keys in `src/plugin/config/schema.ts` following the file's existing key style.

- [ ] **Step 4: Run test to verify it passes** (`npx vitest run src/plugin/config/schema.test.ts`) and the full suite stays green (`npm test`).

- [ ] **Step 5: Commit** `feat(config): add antigravity-acp transport settings` staging only `src/plugin/config/schema.ts src/plugin/config/schema.test.ts`.

### Task 2: ACP types, fake server, connection core

**Files:**
- Create: `src/plugin/acp/types.ts`
- Create: `src/plugin/acp/testing/fake-agy.ts`
- Create: `src/plugin/acp/connection.ts`
- Test: `src/plugin/acp/connection.test.ts`

**Interfaces:**
- Produces (used by Tasks 3-9):

```ts
// types.ts
export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
export interface AcpModelInfo { modelId: string; name: string }
export interface AcpSessionInfo {
  sessionId: string
  models: { availableModels: AcpModelInfo[]; currentModelId: string }
}
export interface AcpUsageTokens {
  inputTokens: number; outputTokens: number; thoughtTokens: number
  cachedReadTokens: number; cachedWriteTokens: number; totalTokens: number
}
export interface AcpTurnResult { stopReason: string; usage?: AcpUsageTokens }
export interface AcpPermissionOption { optionId: string; name?: string; kind?: string }
export interface AcpServerRequest { id: number | string; method: string; params: unknown }
export type AcpUpdate = { sessionId: string; update: Record<string, unknown> }
export interface AcpInitializeInfo {
  protocolVersion: number
  agentInfo?: { name?: string; version?: string }
  agentCapabilities: Record<string, unknown>
  authMethods: Array<{ id: string; name: string; description?: string }>
}
```

```ts
// testing/fake-agy.ts
export type FakeAgyScenario =
  | "catalog" | "pong" | "tool-allow" | "tool-deny" | "fork"
  | "load-replay" | "tos-notice" | "tos-notice-mid-stream"
  | "verification-notice" | "quota-notice" | "auth-failure"
  | "security-warning" | "crash-mid-turn"
export function createFakeAgy(scenario: FakeAgyScenario, opts?: {
  catalog?: AcpModelInfo[]
  version?: string          // default "1.5.29"; "0.9.0" tests the version gate
  sessionCount?: number     // live sessions the fake accepts (default 1; Task 3 concurrency)
  sendFsRequest?: boolean   // mid-turn fs/read_text_file server request (Task 8 refusal test)
}): AcpProcess               // in-process AcpProcess over PassThrough streams
```

The fake speaks the server side of the probe-observed protocol: answers
`initialize` (protocolVersion 1, agentCapabilities with
`sessionCapabilities.fork/load`, `authMethods`, `agentInfo.version`), answers
`session/new` (sessionId `fake-session-1`, the catalog), streams
`session/update` notifications per scenario, and returns turn results with
usage. Scenario behavior mirrors the probe logs: `tool-allow` sends
`tool_call` then `session/request_permission` (options `allow`/`deny`) and,
after the client answers `allow`, `tool_call_update` and the turn result;
`tos-notice-mid-stream` sends one text chunk before the disable notice;
`crash-mid-turn` closes the streams after `session/prompt` without a result.
Keep the fake under ~250 lines; notification bodies reuse the exact JSON
shapes from `~/.local/state/opencode-work/agy-acp-spike/probe-e2e.log`.

```ts
// connection.ts
export interface AcpProcess {
  stdin: NodeJS.WritableStream
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  kill(): void
  exited(): Promise<void>
}
export type SpawnAcpProcess = (opts: {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv
}) => AcpProcess
export interface AcpConnectionOptions {
  command: string; minVersion: string; cwd: string; sandbox: boolean
  spawnProcess?: SpawnAcpProcess
  onServerRequest?: (req: AcpServerRequest) => void
}
export class AcpConnection {
  static async spawn(opts: AcpConnectionOptions): Promise<AcpConnection>
  // spawn: builds argv ["acp", sandbox??"--sandbox"], env with
  // AGY_CLI_DISABLE_AUTO_UPDATE=true, waits for initialize, enforces the
  // version gate from initialize's agentInfo.version vs minVersion
  // (numeric tuple compare; below-min rejects with an Error whose message
  // contains observed version, required version, and the docs URL).
  readonly initialize: AcpInitializeInfo
  async request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  respondToServerRequest(id: number | string, result: unknown): void
  failServerRequest(id: number | string, message: string): void
  isAlive(): boolean
  close(): Promise<void>
}
```

Implementation notes: ndjson framing is a line buffer over `stdout` (a
partial line without `\n` stays buffered); outgoing writes append `\n`.
Request/response correlation by numeric id; notifications (no `id`) go to a
session-keyed router that `prompt` will subscribe to; server-to-client
requests (have `id` + `method`) go to `onServerRequest` — the connection
must NOT auto-answer them. When the process exits, all pending requests
reject with an Error whose message includes `"agy exited"` (Review Focus 5).

- [ ] **Step 1: Write failing tests** in `src/plugin/acp/connection.test.ts`:
  initialize handshake returns `protocolVersion === 1` and `agentInfo.version === "1.5.29"` against fake `catalog`; version gate rejects `version: "0.9.0"` with observed+required+URL in the message; `request` resolves by id; process exit rejects a pending request with `"agy exited"`; a split (chunked) stdout frame is reassembled before parse; a spawn failure (spawnProcess that simulates ENOENT) rejects with a message naming `agy_path` and the install docs URL (spec 8 row 1); a non-JSON stdout line is a protocol violation: pending requests reject and the connection reports dead (spec 8 row "ndjson parse error").
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp/connection.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `types.ts`, `testing/fake-agy.ts`, `connection.ts` per the signatures above.
- [ ] **Step 4: Run** the connection tests — Expected: PASS. Then `npm test` — no regressions.
- [ ] **Step 5: knip delta check**: `npx knip` (or `npm run` script if defined). If `testing/fake-agy.ts` produces a NEW finding, add it to the knip ignore config in this commit. Expected: no new findings vs the 36-finding baseline.
- [ ] **Step 6: Commit** `feat(acp): add ACP connection core with in-process fake agy` staging `src/plugin/acp/types.ts src/plugin/acp/testing/fake-agy.ts src/plugin/acp/connection.ts src/plugin/acp/connection.test.ts` (+ knip config if touched).

### Task 3: Session operations on the connection

**Files:**
- Modify: `src/plugin/acp/connection.ts` (add session methods)
- Test: `src/plugin/acp/connection.test.ts` (extend)

**Interfaces:**
- Consumes: `AcpConnection` core from Task 2.
- Produces:

```ts
class AcpConnection {
  async newSession(cwd: string): Promise<AcpSessionInfo>
  async loadSession(sessionId: string, cwd: string): Promise<AcpSessionInfo>
  async forkSession(sessionId: string, cwd: string): Promise<AcpSessionInfo>
  async prompt(
    sessionId: string,
    blocks: AcpContentBlock[],
    onUpdate: (u: AcpUpdate) => void,
  ): Promise<AcpTurnResult>
  // prompt: routes session/update notifications whose params.sessionId
  // matches to onUpdate until the session/prompt response for this call
  // arrives; resolves with { stopReason, usage? }. Concurrent prompts for
  // different sessionIds on one connection are safe (per-session router).
}
```

- [ ] **Step 1: Write failing tests**: `newSession` returns `fake-session-1` and the fake catalog; `prompt("fake-session-1", [text "Reply PONG"], onUpdate)` against fake `pong` delivers one text update (`"PONG"`) then resolves `{stopReason: "end_turn"}` with usage totals; `forkSession` returns a DIFFERENT sessionId than the input; concurrent prompts on two fake sessions (fake must be constructed with two live sessions — accept a `sessionCount` option, default 1) resolve independently; `loadSession` replays `user_message_chunk`/`agent_message_chunk`/`tool_call` notifications through `onUpdate` before resolving.
- [ ] **Step 2: Run** — Expected: FAIL (methods missing).
- [ ] **Step 3: Implement** the five methods.
- [ ] **Step 4: Run** connection tests + `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(acp): session lifecycle over the ACP connection` staging the two files.

### Task 4: Transport singleton lifecycle

**Files:**
- Create: `src/plugin/acp/transport.ts` (lifecycle only in this task; turn logic arrives in Task 8)
- Test: `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpConnection.spawn` (with injectable `spawnProcess`), config values from Task 1.
- Produces (used by Task 8 and 9):

```ts
export interface AcpTransportConfig {
  agyPath: string; minVersion: string; sandbox: boolean
  idleMs: number; permissionFallback: "deny" | "allow"
}
export class AcpTransport {
  constructor(opts: { config: AcpTransportConfig; cwd: string; spawnProcess?: SpawnAcpProcess })
  ensureConnection(): Promise<AcpConnection>  // lazy spawn; memoized
  isAlive(): boolean
  markFlagged(flag: "tosDisabled" | "verificationRequired"): void
  getFlags(): { tosDisabled: boolean; verificationRequired: boolean }
  setApprovalHandler(handler: ((title: string, options: AcpPermissionOption[]) => Promise<{ optionId: string }>) | null): void
  getApprovalHandler(): ... | null
  async dispose(): Promise<void>
}
```

- Idle timer: after `ensureConnection` resolves, a timer of `idleMs` arms;
  ANY connection activity (a pending request, an active prompt, an
  unresolved approval handler invocation) resets it — Review Focus 4: a turn
  that takes longer than `idleMs` must NOT be killed mid-flight (test: fake
  scenario whose turn outlasts `idleMs: 50`, timer does not fire until the
  turn resolves).
- On idle fire: `connection.close()`, state back to cold; next
  `ensureConnection` respawns.
- On unexpected process exit: state to cold; pending turns already fail via
  the connection (Task 2); next request respawns.
- `dispose()` closes the connection and clears the timer; idempotent.
- Flag persistence (tosDisabled / verificationRequired) lives on the
  transport, survives respawn, and is the value registration later reads.

- [ ] **Step 1: Write failing tests**: lazy spawn (no process before first `ensureConnection`; exactly one process for two calls); idle shutdown after `idleMs` with no activity; idle does NOT fire during an active turn (fake `pong` with artificial delay > idleMs); crash respawn (kill the fake process between turns; second `ensureConnection` spawns a new process); flags survive respawn; dispose is idempotent.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the lifecycle in `transport.ts` (turn methods come later).
- [ ] **Step 4: Run** transport tests + `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(acp): lazy singleton transport lifecycle` staging the two files.

### Task 5: SessionMap and turn planning

**Files:**
- Create: `src/plugin/acp/session-map.ts`
- Test: `src/plugin/acp/session-map.test.ts`

**Interfaces:**
- Consumes: Gemini request `contents` shape (the synthetic fetch sees the
  Google provider request body). Define here:

```ts
export interface GeminiPart { text?: string; inlineData?: { mimeType: string; data: string } }
export interface GeminiContent { role: "user" | "model"; parts: GeminiPart[] }
export function contentFingerprint(c: GeminiContent): string
// JSON.stringify({role, textParts, images}) — cheap, stable
export function geminiPartsToAcpBlocks(parts: GeminiPart[]): AcpContentBlock[]
// text part -> {type:"text"}; inlineData -> {type:"image", data, mimeType};
// parts with neither are skipped (spec 6.1 image support)

export interface MappedSession { agySessionId: string; fingerprints: string[]; modelId: string }
export type TurnPlan =
  | { kind: "delta"; promptBlocks: AcpContentBlock[]; sentCount: number }
  | { kind: "forkAndContinue"; forkFrom: string; promptBlocks: AcpContentBlock[] }   // diverged history WITH new tail
  | { kind: "replayFresh"; promptBlocks: AcpContentBlock[]; prefixBlocks: AcpContentBlock[] } // truncate/regenerate
export class AcpSessionMap {
  planTurn(key: string, contents: GeminiContent[]): TurnPlan
  // longest common prefix (LCP) of contentFingerprint vs stored fingerprints
  // LCP === stored && contents longer  -> delta (prompt = contents.slice(stored))
  // LCP <  stored && contents longer than LCP -> forkAndContinue
  //   (forkFrom = mapped agySessionId; prompt = contents.slice(LCP))
  // contents.length <= LCP (regenerate/truncate) -> replayFresh:
  //   prefix = contents.slice(0, -1), prompt = contents[last]  (spec D4
  //   "titik-potong tidak pas" clause: fork would inherit the answer being
  //   regenerated, so replay into a fresh session instead)
  // first turn (no mapping) -> delta with prompt = all contents
  commitDelta(key: string, mapped: MappedSession, consumed: number): void
  commitFresh(key: string, agySessionId: string, modelId: string, contents: GeminiContent[]): void
  invalidateAll(): void        // account identity change (spec 6.3)
  get(key: string): MappedSession | undefined
  delete(key: string): void
}
```

- [ ] **Step 1: Write failing tests** pinning the decision table: first turn → `delta` with all contents; append → `delta` with only the new tail; diverge-with-append → `forkAndContinue` with prompt from LCP; regenerate (contents shorter than stored, e.g. stored `[u1, a1]`, incoming `[u1]`) → `replayFresh` with empty prefix and prompt `[u1]`; identical contents → `replayFresh` with prompt = last content (a no-new-message re-request still produces a turn); branch from an early point → `replayFresh`; `invalidateAll()` clears mappings; `geminiPartsToAcpBlocks` maps text and inlineData image parts and skips empty parts.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** + `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(acp): session map with delta, fork, and replay planning` staging the two files.

### Task 6: Dialect — notices, permissions, narration, identity change

**Files:**
- Create: `src/plugin/acp/dialect.ts`
- Test: `src/plugin/acp/dialect.test.ts`

**Interfaces:**
- Consumes: `AcpUpdate`, `AcpPermissionOption`, `AcpServerRequest` from Task 2.
- Produces:

```ts
export type AcpNoticeKind =
  | "tos_disabled" | "verification_required" | "quota_exhausted"
  | "security_warning" | "auth_failure" | "none"
export interface AcpNotice { kind: AcpNoticeKind; message: string; appealUrl?: string }
export function classifyNoticeText(text: string): AcpNotice
// case-insensitive anchors from the probe + Orca's word lists:
//  tos_disabled: "violation of terms of service" or "antigravity.google.com/appeal"
//    (appealUrl extracted when present)
//  verification_required: "verify your account"
//  quota_exhausted: "quota" + ("exhausted"|"limit reached"|"rate limit")
//  auth_failure: "sign in" || "not logged in" || "unauthenticated"
//  security_warning: "agy.security.warning"
//  order matters: TOS before verification before quota (a TOS notice may
//  contain overlapping words)
export function mapPermissionOptions(options: AcpPermissionOption[]): {
  allow?: AcpPermissionOption; deny?: AcpPermissionOption
}
// allow = first option with kind "allow_once" (fallback: name "Allow");
// deny = first with kind "reject_once" (fallback: name "Deny")
export function formatToolNarration(call: { title?: string; status?: string }): string
// `[tool] <title> ...` with a done/failed suffix from status; single line,
// no invented details (D8)
export function isAccountIdentitySignal(notice: AcpNotice): boolean
// true for auth_failure and tos_disabled — drives SessionMap invalidation
```

- [ ] **Step 1: Write failing tests**: each of the five classes matched from the exact probe strings (TOS string with appeal URL extracts `appealUrl: "https://antigravity.google.com/appeal"`); TOS anchor wins when a notice also contains "account"; `mapPermissionOptions` maps the probe's `allow`/`deny` pair; narration formats a title with done suffix and stays one line; `isAccountIdentitySignal` true only for `tos_disabled`/`auth_failure`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** + `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(acp): notice classification and permission mapping dialect` staging the two files.

### Task 7: SSE synthesizer

**Files:**
- Create: `src/plugin/acp/synthesizer.ts`
- Test: `src/plugin/acp/synthesizer.test.ts`

**Interfaces:**
- Consumes: `AcpUpdate`, `AcpTurnResult`.
- Produces:

```ts
export class SseSynthesizer {
  constructor(opts: { modelId: string })
  // Emits SSE frames matching the exact shape the wire path already returns
  // to OpenCode. Format authority: the SSE bodies built by the helpers in
  // src/v2.test.ts (sseOk()/tosBody()) and the response handling in
  // src/plugin.ts — CONFIRM the frame shape from those files in Step 3
  // before writing the emitter (one `data: ` JSON line per frame, Antigravity
  // envelope {response:{candidates:[...]}} as the existing tests use, with
  // finishReason "STOP" on the last frame).
  start(): void                      // resets accumulation for one turn
  onUpdate(u: AcpUpdate): void       // enqueues frames for the update kinds in spec 6.2
  onTurnDone(result: AcpTurnResult): void  // final frame with finishReason + usage; then terminator
  chunks(): string[]                 // accumulated `data: ...` lines (test + non-stream use)
  stream(): ReadableStream<Uint8Array>  // live stream for the streaming fetch path
}
```

Frame mapping (spec 6.2): `agent_message_chunk` text → text part delta;
`agent_thought_chunk` → thinking part delta; `tool_call`/`tool_call_update`
→ narration text delta via `formatToolNarration` (dedupe repeated
`tool_call_update` frames: emit narration only when title or status
changes); `usage_update` accumulated, not emitted per-notification;
`session_info_update` / `available_commands_update` ignored.

- [ ] **Step 1: Write failing tests**: a `pong` sequence produces exactly the frames the format authority uses for one text delta + final STOP frame with `usage` totals; thought chunk emits a thinking-flagged part; a tool call with two status updates emits exactly ONE narration line; mid-stream notice (`tos-notice-mid-stream` update sequence fed through `onUpdate`) still ends in the final frame (classification of notice text is NOT the synthesizer's job — assert it does not drop or invent text); `stream()` yields the same bytes as `chunks()`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Confirm the exact SSE frame shape** by reading `src/v2.test.ts` SSE helpers and `src/plugin.ts` response handling; note the confirmed shape in a one-line comment above the emitter.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** + `npm test` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(acp): synthesize Gemini SSE from ACP session updates` staging the two files.

### Task 8: Transport turn execution (the synthetic fetch)

**Files:**
- Modify: `src/plugin/acp/transport.ts` (add turn execution)
- Test: `src/plugin/acp/transport.test.ts` (extend)

**Interfaces:**
- Consumes: Tasks 2-7 in full.
- Produces:

```ts
class AcpTransport {
  // fetch-compatible surface for the aisdk hook:
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
  // 1. Parse model id from the URL path segment models/<id>:streamGenerateContent
  //    (or :generateContent) and the body JSON (init.body or Request body):
  //    { contents: GeminiContent[], systemInstruction?, ... }.
  // 2. Refuse to run when getFlags() has tosDisabled/verificationRequired set:
  //    reject with an Error carrying the stored notice message (+ appeal URL).
  // 3. ensureConnection(); plan the turn via AcpSessionMap (Task 5):
  //    delta     -> promptBlocks as-is on the mapped session
  //    forkAndContinue -> forkSession(forkFrom) then commitFresh on the new id,
  //                       prompt = plan.promptBlocks
  //    replayFresh    -> newSession(); replay prefixBlocks as one prompt first
  //                       (text blocks from prefix user/model contents), then
  //                       prompt = plan.promptBlocks; commitFresh
  // 4. Run prompt() with onUpdate -> SseSynthesizer; permission requests go
  //    through the approval handler when set (mapPermissionOptions + the
  //    handler's answer), else the acp_permission_fallback default answers
  //    deny (allow when configured). Activity keeps the idle timer alive.
  // 5. Account notices: classify every text chunk (dialect). A notice with
  //    kind != none/security_warning fails the turn: markFlagged when
  //    isAccountIdentitySignal, invalidateAll() on identity signal, and the
  //    returned promise REJECTS with an Error whose message is the notice
  //    text (+ appeal URL for TOS). No retry (spec 8).
  // 6. Success: Response with SSE headers, body = synthesizer.stream()
  //    (streaming) — or for :generateContent (non-stream), await the turn
  //    and return a JSON Response built from synthesizer.chunks().
  // 7. systemInstruction: sent via the agy systemPrompt.append mechanism per
  //    spec 6.1/D7 — on the first turn that carries a systemInstruction, run
  //    validateSystemPromptAppend once (cached per connection; unit tests fake
  //    both outcomes), pass the prompt in the confirmed shape, and on
  //    rejection degrade once to no-append with a single warning (spec 8).
  // 8. Server requests other than session/request_permission (fs/*,
  //    terminal/*) are answered with failServerRequest "method not found"
  //    and the turn continues (spec 6.3).
  forgetSession(key: string): void  // OpenCode session disposed: drop mapping
}
export async function validateSystemPromptAppend(
  conn: AcpConnection,
): Promise<{ supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" }>
// Tries the documented candidates against the given connection and returns
// which the running agy accepts; the transport caches the answer per
// connection. Unit tests fake both outcomes.
export async function validateSystemPromptAppend(
  conn: AcpConnection,
): Promise<{ supported: boolean; shape: "session-new-param" | "prompt-param" | "unsupported" }>
// One-time probe run at transport spawn against the real binary in dev/smoke:
// tries the documented candidates and records which the running agy accepts;
// the transport caches the answer per process. Unit tests fake both outcomes.
```

- [ ] **Step 1: Write failing tests** (fake-agy scenarios end-to-end through `transport.fetch`): PONG turn returns a Response whose body stream yields the synthesized frames; tool turn with approval handler set receives the narration and the handler's answer is sent (`tool-allow`); with NO approval handler and fallback `deny`, the fake's `tool-deny` scenario observes a deny answer and the turn completes; `fork` scenario: diverged history triggers `forkSession` and the turn succeeds on the new session id; regenerate: stored two-turn map then incoming `[u1]` runs `replayFresh` (NO fork call asserted via fake's fork counter); TOS notice (`tos-notice` and `tos-notice-mid-stream`) rejects the fetch with the appeal URL in the message and sets `tosDisabled`; after the flag, a subsequent fetch rejects with the stored message WITHOUT spawning a turn; auth failure invalidates the session map (next turn starts a fresh session); RESUME: after idle shutdown, a turn on a mapped session calls `loadSession` and continues with a delta (fake `load-replay`); a mid-turn `fs/read_text_file` server request (`sendFsRequest: true`) is answered method-not-found and the turn still completes; non-stream `:generateContent` returns JSON with the collected candidates; `forgetSession` drops the mapping so the next turn starts fresh.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** turn execution per the numbered behavior above.
- [ ] **Step 4: Run** transport tests + `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(acp): execute turns through the ACP transport` staging the two files.

### Task 9: Registration in v2 (provider, models, hook, permission fit)

**Files:**
- Create: `src/plugin/acp/catalog.ts`
- Modify: `src/v2.ts` (add registration next to the existing wiring, lines ~691-796)
- Test: `src/v2.test.ts` (extend) and `src/plugin/acp/catalog.test.ts`

**Interfaces:**
- Consumes: `AcpTransport` (Tasks 4/8), config keys (Task 1), existing
  registration patterns in `src/v2.ts` (`ctx.provider.transform`,
  `ctx.model.transform`, `ctx.aisdk.hook`, `ctx.storage`).
- Produces:

```ts
// catalog.ts
export const ACP_STATIC_CATALOG: AcpModelInfo[]
// the 20 probe-observed models (Neon/Carbon/Hydrogen x low/medium/high/xhigh
// with Carbon missing xhigh, 3 Orchestrator variants, Claude Opus/Sonnet 5.5
// x low/medium/high) — exact ids/names copied from probe-init.log
export function mergeCatalog(
  cached: AcpModelInfo[] | undefined,
  discovered: AcpModelInfo[] | undefined,
): AcpModelInfo[]   // discovered wins; static fallback when both missing
```

Registration behavior in `src/v2.ts` (mirror the existing google-provider
blocks; read `src/v2.ts:691-757` first and follow its shape):

1. Build one `AcpTransport` at setup from the Task 1 config keys
   (`agy_path`, `acp_min_version`, `acp_sandbox`, `acp_idle_ms`,
   `acp_permission_fallback`), cwd = OpenCode project directory.
2. `ctx.provider.transform`: register provider `antigravity-acp` with models
   from `mergeCatalog(storageCache, undefined)` — static fallback at
   registration; each model gets `ctx.model.transform` state like the wire
   models do (mirror the existing block).
3. `ctx.aisdk.hook("sdk", ..., { providerID: "antigravity-acp" })`: for owned
   models, set `event.sdk = createGoogleGenerativeAI({ ...event.options,
   fetch: (input, init) => acpTransport.fetch(input, init), apiKey: "acp-local",
   baseURL: "https://antigravity-acp.invalid/v1beta" })`. The dummy baseURL is
   never contacted (the synthetic fetch never performs network I/O).
4. After a successful transport spawn, write the discovered catalog into
   plugin storage (new key, e.g. `acp-model-catalog`) so the next
   registration picks it up (spec 5.2: refresh on spawn/restart, not on wire
   quota sweeps).
5. Permission fit (spec 11 open item — decision procedure): inspect
   `node_modules/@opencode/plugin/dist/promise/plugin.d.ts` `permission`
   domain. If it can express an interactive allow/deny answer for an external
   request, wire `transport.setApprovalHandler` to it. Otherwise set no
   handler and rely on `acp_permission_fallback` (default deny), and record
   the follow-up in the feature log. Whichever branch: one test pins it.
6. Flag propagation: when `transport.getFlags()` reports tosDisabled or
   verificationRequired, the provider's models are excluded from selection
   using the same mechanism the wire path uses for flagged accounts (mirror
   it; do not invent a new one).
7. Session dispose: subscribe to OpenCode session-disposal events (the
   domain the existing plugin already uses, `ctx.event` or `ctx.session` —
   mirror whichever the wire path uses) and call
   `transport.forgetSession(sessionKey)` so agy-side state is not leaked
   across deleted OpenCode sessions (spec 5.4 last bullet).
8. Dispose: hook the existing plugin disposal path to `transport.dispose()`.

- [ ] **Step 1: Write failing tests**: catalog merge (discovered overrides cached, static when both missing — exact 20 ids asserted); registration exposes `antigravity-acp` models in the host state (mirror how existing v2 tests assert model registration); a fetch routed through the registered sdk reaches the transport (inject a fake `spawnProcess` via test seam) and returns synthesized SSE; permission branch pinned (handler wired OR fallback deny recorded) — assert whichever the inspection decided; flagged transport excludes models from selection.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** `catalog.ts` + the registration block.
- [ ] **Step 4: Run** full suite + `npm run typecheck` — Expected: PASS.
- [ ] **Step 5: knip delta check** as in Task 2. Expected: no new findings.
- [ ] **Step 6: Commit** `feat(v2): register the antigravity-acp provider` staging `src/plugin/acp/catalog.ts src/plugin/acp/catalog.test.ts src/v2.ts src/v2.test.ts` (+ knip config if touched).

### Task 10: Docs, changelog, version 2.4.0

**Files:**
- Modify: `docs/ARCHITECTURE.md` (new "ACP transport" section: component map from spec 5.1, the zero-Google-traffic boundary, config keys, permission fallback behavior)
- Modify: `README.md` (short "Antigravity via official CLI (ACP)" subsection: install agy, `agy login`, pick `antigravity-acp/*` models, `acp_*` config keys)
- Modify: `CHANGELOG.md` (2.4.0 entry: ACP transport, what it changes about client identity, non-goals)
- Modify: `package.json` + `package-lock.json` (version 2.4.0)
- Test: none new (docs-only); the drift gate is the check

- [ ] **Step 1: Write the docs** (formal technical English, no emojis, no em dashes; state plainly that the ACP path sends nothing to Google from the plugin and that agy's own login is the credential). Include the manual account switching guidance from spec 10 (small N, per-account homes, paid account outside the cycle, no automation) in the README subsection.
- [ ] **Step 2: Verify gates**: `python3 scripts/doc_drift_check.py --check` (exit 0; `src/**` maps to ARCHITECTURE.md), `npm run typecheck`, `npm test`, and one live smoke when a healthy agy session is available: spawn the transport against the real binary via a scratch script, run a PONG turn and an echo tool turn (mirrors the spike checklist; NOT part of CI).
- [ ] **Step 3: Commit** `chore(release): 2.4.0 antigravity-acp transport` staging `docs/ARCHITECTURE.md README.md CHANGELOG.md package.json package-lock.json`.

## Execution notes

- Branch: `feat/acp-transport` (already contains the spec commit `889e2ed`).
- Live agy is 1.5.29 on PATH; the machine's currently logged-in agy account
  state may be healthy or not. Unit tests never use it (fake only). The
  Task 10 smoke and the D7 `validateSystemPromptAppend` probe need a healthy
  login; if unavailable at execution time, record `NOT PERFORMED` with the
  blocker per the E2E policy and rely on the fake-agy suite plus the manual
  checklist.
- Tasks 2-8 build one dependency chain (connection -> session ops ->
  lifecycle -> map -> dialect -> synthesizer -> facade); Tasks 1, 5, and 6
  are independent of the connection chain and could run early. Task 9
  depends on everything; Task 10 closes the branch.



