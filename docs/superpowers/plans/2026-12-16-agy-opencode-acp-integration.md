# Agy ACP Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the `antigravity-acp` provider from a stateless chat bridge into a persistent OpenCode-hosted backend with stable sessions, an OpenCode-owned permission gate, mirrored MCP servers, native thinking, and a full question form bridge.

**Architecture:** The ACP protocol layer (`AcpConnection`) stays responsible for JSON-RPC, and the turn orchestration moves into a new `AcpRuntime` that depends only on narrow ports (`SessionIdentity`, `SessionStore`, `PermissionGateway`, `McpCatalog`, `FormGateway`, `PromptPolicy`, `CredentialSource`). OpenCode implementations of those ports live under `src/plugin/acp/host/` and are wired in `src/v2.ts`; `AcpTransport` keeps only header parsing and SSE synthesis.

**Tech Stack:** TypeScript (strict, ESM, extensionless relative imports), Node 20+, Vitest 4, `@opencode/plugin` 2.x host APIs, `zod` 4 config schema, agy CLI 1.5.30 over ACP (JSON-RPC over stdio).

**Spec:** `docs/superpowers/specs/2026-12-16-agy-opencode-acp-integration-design.md`

**Analysis:** `docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md` (probes 1-28 plus the 2026-12-16 addendum for probes 29-34)

## Global Constraints

- The ACP permission answer must use the schema shape `{ "outcome": { "outcome": "selected", "optionId": "<id>" } }`; cancellation uses `{ "outcome": { "outcome": "cancelled" } }`. The flat `{ "optionId": ... }` shape is a defect and must not be reintroduced.
- The agy session stays in `default` mode. Never call `session/set_mode` or `session/set_config_option` to reduce oversight, and never spawn `--dangerously-skip-permissions` unless `acp_auto_approve` is explicitly `true`.
- The native Antigravity provider, its headers, and its request path must not change. All new hooks are registered with `providerID: "antigravity-acp"`.
- Runtime and protocol modules must not import `@opencode/plugin` or `@opencode/schema`. Only `src/plugin/acp/host/*` may touch `ctx`.
- Reasoning parts are stored in OpenCode and never sent to agy. They are filtered before fingerprinting and before every prompt.
- MCP server names may be persisted. Environment variables, headers, and URLs must never be written to plugin storage or logs.
- The ACP stdio MCP environment uses `{ name, value }` entries. The `KEY=VALUE` string form is accepted by agy and silently ignored, so it must never be used.
- Repository artifacts, code comments, commit messages, and documentation are written in formal technical English, with no emojis.
- TypeScript style: strict mode, 2-space indent, double quotes, no semicolons, named exports only, `import type` for type-only imports, extensionless relative imports, no `as any`, no `@ts-ignore`, no `@ts-expect-error`.
- Logging uses `createLogger("<module-name>")`. Never log credentials, tokens, prompt bodies, or full command output.
- Tests are colocated as `src/**/*.test.ts` and use Vitest (`describe`, `it`, `expect`, `vi.fn()`).
- Verification commands: `npx vitest run <file>`, `npm run typecheck`, `npm test`, `npx knip`, `python3 scripts/verify_pipeline.py --fast` (pre-commit) and `python3 scripts/verify_pipeline.py` (full).
- Git: work on a feature branch created in Task 0; commit per task with a concise Conventional Commit message; never `git push` or open a pull request unless the user asks in the current turn.
- Live probes must use an isolated `XDG_DATA_HOME` and a temporary `--gemini-dir`. Never point a probe at the user's real `~/.config/antigravity` or `~/.local/share/opencode/antigravity-acp`.

## Review Focus

Inputs and conditions the spec implies but no single task's tests cover, ordered by how likely they are to bite:

1. A permission request arrives for a session the runtime does not know (auxiliary title request, child respawn mid-turn, deleted OpenCode session). The turn must not hang: the request is answered `cancelled` and the failure is logged.
2. A reasoning part from a previous turn is still present in `body.contents`. It must be filtered before the prompt is built and before the fingerprint is computed, otherwise agy receives model reasoning as user text and every later delta is mis-planned.
3. An MCP server carries an API key in its environment or headers. The value must not reach plugin storage, the diagnostic log, or the persisted session record.
4. Two turns for the same OpenCode session overlap (a user message while a turn is still running, or a compaction request during a primary turn). They must serialise into one agy session with no interleaved prompts and no second agy session for the same OpenCode session.
5. A question arrives in a headless `opencode run`. No form may stay pending, the turn must end with the numbered text question, and the run must terminate instead of waiting for input that cannot arrive.

## Task Map

| Task | Deliverable | Primary test surface |
|------|-------------|----------------------|
| 0 | Branch, approved spec and plan committed, baseline green | `python3 scripts/verify_pipeline.py --fast` |
| 1 | Schema-shaped permission answer | `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts` |
| 2 | Ports and shared ACP types | `src/plugin/acp/ports.test.ts` |
| 3 | Session identity and session store adapters | `src/plugin/acp/host/*.test.ts` |
| 4 | `AcpRuntime` extraction, transport stays thin | `src/plugin/acp/runtime.test.ts` |
| 5 | Persistent sessions, load after respawn, deletion cleanup | `src/plugin/acp/runtime.test.ts` |
| 6 | MCP mirror, filters, managed gemini-dir | `src/plugin/acp/mcp-mirror.test.ts`, `src/plugin/config/schema.test.ts` |
| 7 | Permission bridge to `ctx.permission.assert` | `src/plugin/acp/permission-map.test.ts`, `src/plugin/acp/runtime.test.ts` |
| 8 | Elicitation to OpenCode form bridge | `src/plugin/acp/elicitation.test.ts`, `src/plugin/acp/runtime.test.ts` |
| 9 | Prompt policy and agy overlay | `src/plugin/acp/prompt-policy.test.ts` |
| 10 | Native thinking frames and usage accounting | `src/plugin/acp/synthesizer.test.ts` |
| 11 | Wiring in `v2.ts` and documentation | `src/v2.test.ts` |
| 12 | Live end-to-end verification of the acceptance criteria | `script/test-acp-integration.mjs` |

---

### Task 0: Preflight, branch, and approved artifacts

**Files:**
- Create: none
- Modify: none
- Test: none

**Interfaces:**
- Consumes: the approved spec `docs/superpowers/specs/2026-12-16-agy-opencode-acp-integration-design.md` and this plan.
- Produces: a feature branch with the spec and plan committed, and a recorded green baseline.

- [ ] **Step 1: Create the feature branch**

```bash
git switch -c feat/agy-acp-integration
git branch --show-current
```

Expected: `feat/agy-acp-integration`.

- [ ] **Step 2: Install the repository hooks once**

```bash
bash scripts/install_git_hooks.sh
git config core.hooksPath
```

Expected: `.githooks`.

- [ ] **Step 3: Commit the approved spec and plan**

```bash
git add docs/superpowers/specs/2026-12-16-agy-opencode-acp-integration-design.md \
        docs/superpowers/plans/2026-12-16-agy-opencode-acp-integration.md
git diff --cached --stat
git commit -m "docs(superpowers): add agy ACP integration spec and plan"
```

Expected: the commit contains exactly the two files above. The analysis document stays untracked until Task 11.

- [ ] **Step 4: Record the baseline**

```bash
python3 scripts/verify_pipeline.py --fast > /tmp/opencode/acp-baseline.log 2>&1; echo "exit=$?"
```

Expected: `exit=0`. If the baseline is red, stop and report the failing check before writing code.

---

### Task 1: Schema-shaped ACP permission answer

**Files:**
- Modify: `src/plugin/acp/connection.ts`
- Modify: `src/plugin/acp/transport.ts`
- Test: `src/plugin/acp/connection.test.ts`
- Test: `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: the existing `AcpServerRequest` handling in `AcpTransport.handleServerRequest` and `AcpConnection.respondToServerRequest`.
- Produces:
  - `AcpConnection.respondPermissionSelected(requestId: number | string, optionId: string): void`, which sends `{ "outcome": { "outcome": "selected", "optionId": optionId } }`.
  - `AcpConnection.respondPermissionCancelled(requestId: number | string): void`, which sends `{ "outcome": { "outcome": "cancelled" } }`.

- [ ] **Step 1: Write the failing connection test**

Add to `src/plugin/acp/connection.test.ts` a test named "responds to a permission request with the ACP outcome shape" that calls `respondPermissionSelected(7, "allow-once")` against the fake transport and asserts the emitted frame is exactly:

```json
{"jsonrpc":"2.0","id":7,"result":{"outcome":{"outcome":"selected","optionId":"allow-once"}}}
```

Add a second test named "responds to a permission request with the cancelled outcome" that calls `respondPermissionCancelled(8)` and asserts:

```json
{"jsonrpc":"2.0","id":8,"result":{"outcome":{"outcome":"cancelled"}}}
```

- [ ] **Step 2: Write the failing transport test**

Add to `src/plugin/acp/transport.test.ts` a test named "answers a permission request with the ACP outcome shape" that installs an approval handler returning `{ optionId: "allow-once" }`, drives one agy permission request through `fake-agy`, and asserts the recorded response frame contains `"outcome":{"outcome":"selected"` and does not contain a top-level `"optionId"`.

- [ ] **Step 3: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts
```

Expected: FAIL with "respondPermissionSelected is not a function" and a payload mismatch in the transport test.

- [ ] **Step 4: Implement the two response methods**

In `src/plugin/acp/connection.ts` add:

```ts
respondPermissionSelected(requestId: number | string, optionId: string): void {
  this.respondToServerRequest(requestId, { outcome: { outcome: "selected", optionId } })
}

respondPermissionCancelled(requestId: number | string): void {
  this.respondToServerRequest(requestId, { outcome: { outcome: "cancelled" } })
}
```

In `src/plugin/acp/transport.ts` replace the `conn.respondToServerRequest(req.id, answer)` call in `handleServerRequest` with `conn.respondPermissionSelected(req.id, answer.optionId)`, and use `conn.respondPermissionCancelled(req.id)` when no allow or deny option exists in the request.

- [ ] **Step 5: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts
```

Expected: PASS.

- [ ] **Step 6: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/connection.ts src/plugin/acp/transport.ts \
        src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts
git commit -m "fix(acp): answer permission requests with the ACP outcome shape"
```

### Task 2: ACP ports and shared types

**Files:**
- Create: `src/plugin/acp/ports.ts`
- Test: `src/plugin/acp/ports.test.ts`

**Interfaces:**
- Consumes: `GeminiContent` from `src/plugin/acp/session-map.ts` and `AcpPermissionOption` from `src/plugin/acp/types.ts`.
- Produces: the port interfaces and value types used by every later task:

```ts
export type AcpRequestKind = "primary" | "title" | "compaction" | "generate"

export type AcpSessionKey =
  | { kind: "primary"; openCodeSessionID: string }
  | { kind: "aux"; openCodeSessionID: string; requestKind: "title" | "compaction" | "generate" }

export interface AcpSessionRecord {
  v: 1
  openCodeSessionID: string
  agySessionID: string
  modelID: string
  fingerprints: string[]
  mcpServers: string[]
  mcpSignature: string
  updatedAt: string
}

export interface AcpSystemPart {
  text: string
  key?: string
}

export interface AcpMcpServer {
  name: string
  command?: string
  args?: string[]
  env?: { name: string; value: string }[]
  url?: string
  type?: "http"
  headers?: Record<string, string>
}

export interface AcpPermissionRequest {
  agySessionID: string
  toolName: string
  toolTitle?: string
  toolKind?: string
  args?: Record<string, unknown>
  options: AcpPermissionOption[]
}

export type AcpPermissionDecision = "allow" | "deny" | "cancel"

export interface AcpElicitationRequest {
  agySessionID: string
  message: string
  requestedSchema: Record<string, unknown>
}

export type AcpElicitationResult =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "cancel" }
  | { action: "error"; message: string }

export interface SessionIdentity {
  resolve(input: { sessionID?: string; requestKind: AcpRequestKind }): AcpSessionKey
}

export interface SessionStore {
  load(openCodeSessionID: string): Promise<AcpSessionRecord | undefined>
  save(record: AcpSessionRecord): Promise<void>
  remove(openCodeSessionID: string): Promise<void>
}

export interface PermissionGateway {
  request(request: AcpPermissionRequest): Promise<AcpPermissionDecision>
}

export interface McpCatalog {
  list(): Promise<AcpMcpServer[]>
  signature(servers: AcpMcpServer[]): string
}

export interface FormGateway {
  request(
    request: AcpElicitationRequest,
    meta: { openCodeSessionID: string; headless: boolean },
  ): Promise<AcpElicitationResult>
  cancelAll(openCodeSessionID: string): Promise<void>
}

export interface PromptPolicy {
  systemParts(parts: AcpSystemPart[]): AcpSystemPart[]
  filterContents(contents: GeminiContent[]): GeminiContent[]
  fingerprint(contents: GeminiContent[]): string
}

export interface CredentialSource {
  describe(): Promise<{ accountId?: string; label?: string }>
}

export function sessionKeyId(key: AcpSessionKey): string
export function isPrimaryKey(key: AcpSessionKey): boolean
```

- [ ] **Step 1: Write the failing test**

Create `src/plugin/acp/ports.test.ts` with:

```ts
import { describe, expect, it } from "vitest"
import { isPrimaryKey, sessionKeyId } from "./ports"

describe("session keys", () => {
  it("builds a stable id for a primary session", () => {
    expect(sessionKeyId({ kind: "primary", openCodeSessionID: "ses_1" })).toBe("primary:ses_1")
  })

  it("builds an id that separates auxiliary request kinds", () => {
    expect(sessionKeyId({ kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" })).toBe(
      "aux:ses_1:title",
    )
    expect(sessionKeyId({ kind: "aux", openCodeSessionID: "ses_1", requestKind: "compaction" })).toBe(
      "aux:ses_1:compaction",
    )
  })

  it("recognises primary keys", () => {
    expect(isPrimaryKey({ kind: "primary", openCodeSessionID: "ses_1" })).toBe(true)
    expect(isPrimaryKey({ kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" })).toBe(false)
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
npx vitest run src/plugin/acp/ports.test.ts
```

Expected: FAIL with a module-not-found error for `./ports`.

- [ ] **Step 3: Implement `src/plugin/acp/ports.ts`**

Write the interface block above verbatim, then add:

```ts
export function sessionKeyId(key: AcpSessionKey): string {
  return key.kind === "primary"
    ? `primary:${key.openCodeSessionID}`
    : `aux:${key.openCodeSessionID}:${key.requestKind}`
}

export function isPrimaryKey(key: AcpSessionKey): boolean {
  return key.kind === "primary"
}
```

- [ ] **Step 4: Run the test to verify it passes**

```bash
npx vitest run src/plugin/acp/ports.test.ts
```

Expected: PASS.

- [ ] **Step 5: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/ports.ts src/plugin/acp/ports.test.ts
git commit -m "feat(acp): define the ACP runtime ports"
```

### Task 3: Session identity and session store adapters

**Files:**
- Create: `src/plugin/acp/host/opencode-session-identity.ts`
- Create: `src/plugin/acp/host/opencode-session-store.ts`
- Test: `src/plugin/acp/host/opencode-session-identity.test.ts`
- Test: `src/plugin/acp/host/opencode-session-store.test.ts`

**Interfaces:**
- Consumes: `SessionIdentity`, `SessionStore`, `AcpSessionRecord` from `src/plugin/acp/ports.ts`; the OpenCode storage domain (`ctx.storage.get`, `ctx.storage.set`, `ctx.storage.remove`) and the event stream (`ctx.event.subscribe`) in `v2.ts`.
- Produces:
  - `createOpencodeSessionIdentity(): SessionIdentity`, which maps an OpenCode session id and request kind to a key.
  - `createOpencodeSessionStore(storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; remove(key: string): Promise<void> }): SessionStore`, which stores records under `acp/session/<openCodeSessionID>`. The prefix is a module-private constant; the end-to-end script uses the literal prefix `acp/session/`.

- [ ] **Step 1: Write the failing identity test**

Create `src/plugin/acp/host/opencode-session-identity.test.ts`:

```ts
import { describe, expect, it } from "vitest"
import { createOpencodeSessionIdentity } from "./opencode-session-identity"

describe("opencode session identity", () => {
  const identity = createOpencodeSessionIdentity()

  it("maps a primary request to a primary key", () => {
    expect(identity.resolve({ sessionID: "ses_abc", requestKind: "primary" })).toEqual({
      kind: "primary",
      openCodeSessionID: "ses_abc",
    })
  })

  it("maps auxiliary requests to isolated keys", () => {
    expect(identity.resolve({ sessionID: "ses_abc", requestKind: "title" })).toEqual({
      kind: "aux",
      openCodeSessionID: "ses_abc",
      requestKind: "title",
    })
  })

  it("falls back to a synthetic id when the session id is missing", () => {
    const key = identity.resolve({ requestKind: "primary" })
    expect(key.kind).toBe("primary")
    expect(key.openCodeSessionID.length).toBeGreaterThan(0)
  })
})
```

- [ ] **Step 2: Run the identity test to verify it fails**

```bash
npx vitest run src/plugin/acp/host/opencode-session-identity.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement the identity adapter**

Create `src/plugin/acp/host/opencode-session-identity.ts`:

```ts
import type { AcpRequestKind, AcpSessionKey, SessionIdentity } from "../ports"

export function createOpencodeSessionIdentity(): SessionIdentity {
  return {
    resolve(input) {
      const sessionID = input.sessionID?.trim()
      const openCodeSessionID = sessionID && sessionID.length > 0 ? sessionID : `unknown:${Date.now()}`
      if (input.requestKind === "primary") {
        return { kind: "primary", openCodeSessionID }
      }
      return { kind: "aux", openCodeSessionID, requestKind: input.requestKind }
    },
  }
}

export function requestKindFromHeader(value: string | undefined): AcpRequestKind {
  if (value === "title" || value === "compaction" || value === "generate") return value
  return "primary"
}
```

- [ ] **Step 4: Write the failing store test**

Create `src/plugin/acp/host/opencode-session-store.test.ts` with a fake storage object (`Map` based) and these cases:

```ts
it("round-trips a record", async () => {
  await store.save(record)
  expect(await store.load("ses_abc")).toEqual(record)
})

it("returns undefined for an unknown session", async () => {
  expect(await store.load("ses_missing")).toBeUndefined()
})

it("removes a record", async () => {
  await store.save(record)
  await store.remove("ses_abc")
  expect(await store.load("ses_abc")).toBeUndefined()
})

it("ignores a record with an unknown version", async () => {
  await store.save({ ...record, v: 99 } as unknown as AcpSessionRecord)
  expect(await store.load("ses_abc")).toBeUndefined()
})

it("keeps working when storage fails", async () => {
  const failing = createOpencodeSessionStore({
    get: async () => { throw new Error("storage down") },
    set: async () => { throw new Error("storage down") },
    remove: async () => { throw new Error("storage down") },
  })
  await expect(failing.save(record)).rejects.toThrow("storage down")
})
```

The last case pins that storage errors are surfaced to the caller, and Task 5 decides where they are caught. Adjust the expectation to match the implementation chosen in Step 6 if the store is designed to swallow errors; the test must state one behaviour, not both.

- [ ] **Step 5: Run the store test to verify it fails**

```bash
npx vitest run src/plugin/acp/host/opencode-session-store.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 6: Implement the store adapter**

Create `src/plugin/acp/host/opencode-session-store.ts`:

```ts
import type { AcpSessionRecord, SessionStore } from "../ports"

const ACP_SESSION_STORAGE_PREFIX = "acp/session/"

export interface OpencodeStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export function createOpencodeSessionStore(storage: OpencodeStorage): SessionStore {
  return {
    async load(openCodeSessionID) {
      const raw = await storage.get(`${ACP_SESSION_STORAGE_PREFIX}${openCodeSessionID}`)
      if (!raw || typeof raw !== "object") return undefined
      const record = raw as Partial<AcpSessionRecord>
      if (record.v !== 1) return undefined
      if (typeof record.agySessionID !== "string") return undefined
      return {
        v: 1,
        openCodeSessionID: record.openCodeSessionID ?? openCodeSessionID,
        agySessionID: record.agySessionID,
        modelID: record.modelID ?? "",
        fingerprints: Array.isArray(record.fingerprints) ? record.fingerprints : [],
        mcpServers: Array.isArray(record.mcpServers) ? record.mcpServers : [],
        mcpSignature: record.mcpSignature ?? "",
        updatedAt: record.updatedAt ?? new Date(0).toISOString(),
      }
    },
    async save(record) {
      await storage.set(`${ACP_SESSION_STORAGE_PREFIX}${record.openCodeSessionID}`, record)
    },
    async remove(openCodeSessionID) {
      await storage.remove(`${ACP_SESSION_STORAGE_PREFIX}${openCodeSessionID}`)
    },
  }
}
```

- [ ] **Step 7: Run both adapter tests to verify they pass**

```bash
npx vitest run src/plugin/acp/host
```

Expected: PASS.

- [ ] **Step 8: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/host
git commit -m "feat(acp): add OpenCode session identity and store adapters"
```

### Task 4: Extract `AcpRuntime` and keep the transport thin

**Files:**
- Create: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/transport.ts`
- Test: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: `AcpConnection`, `AcpSessionMap`, `childRegistry`, `SseSynthesizer` (as a sink), and the port types from Task 2.
- Produces:

```ts
export interface AcpRuntimeOptions {
  config: AcpTransportConfig
  cwd: string
  spawnProcess?: SpawnAcpProcess
  registry?: ChildRegistry
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

export interface AcpTurnInput {
  key: AcpSessionKey
  modelId: string
  contents: GeminiContent[]
  systemPrompt?: string
}

export interface AcpTurnSink {
  onUpdate(update: AcpUpdate): void
}

export interface AcpTurnOutcome {
  sessionId: string
  modelId: string
}

export class AcpRuntime {
  constructor(opts: AcpRuntimeOptions)
  async turn(input: AcpTurnInput, sink: AcpTurnSink): Promise<AcpTurnOutcome>
  ensureConnection(): Promise<AcpConnection>
  isAlive(): boolean
  getFlags(): { tosDisabled: boolean; verificationRequired: boolean }
  markFlagged(flag: "tosDisabled" | "verificationRequired"): void
  forgetSession(openCodeSessionID: string): void
  beginActivity(): void
  endActivity(): void
  dispose(): Promise<void>
}
```

`AcpTransport` keeps `fetch` parsing, header reading, the Gemini body parse, and the SSE response assembly. It creates the `SseSynthesizer` and passes it to the runtime as the turn sink.

Later tasks extend `AcpRuntimeOptions` with `identity` and `store` (Task 5), `mcp` (Task 6), `permission` (Task 7), and `forms` (Task 8). Each extension is additive and keeps the existing options valid.

- [ ] **Step 1: Write the failing runtime test**

Create `src/plugin/acp/runtime.test.ts` with a test named "runs a turn through the fake agy and reports the session id" that builds a runtime with `createFakeAgy`, calls `runtime.turn({ key: { kind: "primary", openCodeSessionID: "ses_1" }, modelId: "gemini-4-neon-high", contents: [{ role: "user", parts: [{ text: "hello" }] }] }, sink)`, and asserts:

- `outcome.sessionId` is a non-empty string;
- the fake agy received one `session/new` and one `session/prompt`;
- the sink received at least one `agent_message_chunk` update.

Add a second test named "reuses one agy session across two turns" that performs two turns with the same key and asserts the fake agy recorded exactly one `session/new`.

- [ ] **Step 2: Run the test to verify it fails**

```bash
npx vitest run src/plugin/acp/runtime.test.ts
```

Expected: FAIL with a module-not-found error for `./runtime`.

- [ ] **Step 3: Move the orchestration into `src/plugin/acp/runtime.ts`**

Move from `src/plugin/acp/transport.ts` into the new class, unchanged in behaviour: the lazy child spawn and idle timer, the registry slot handling, `markFlagged` and the notice flags, `classifyNoticeText` handling inside the turn, the `AcpSessionMap` planning, `establishFreshSession` with the `systemPrompt.append` degradation, `enrichTurnFailure`, `beginActivity` and `endActivity`, and `dispose`.

The turn method follows this order:

1. Reject the turn when the TOS or verification flags are set, with the same messages as today.
2. `await this.ensureConnection()` and remember whether the child just respawned.
3. Plan the turn with `this.sessionMap.planTurn(sessionKeyId(input.key), input.contents)`.
4. Execute the plan (`session/new`, `session/fork`, `session/load`, or `session/prompt` for a delta), call `setModel` after every session creation path, and forward updates to `sink.onUpdate`.
5. Commit the delta to the session map and return `{ sessionId, modelId }`.

- [ ] **Step 4: Make `AcpTransport` delegate to the runtime**

In `src/plugin/acp/transport.ts`:

- construct the runtime in the constructor and keep the runtime's `config`, `cwd`, `spawnProcess`, and `registry` options;
- in `fetch`, replace the inline session establishment and prompt loop with a call to `runtime.turn({ key: { kind: "primary", openCodeSessionID: legacyFingerprintKey }, modelId, contents, systemPrompt }, { onUpdate: (update) => synthesizer.onUpdate(update) })`;
- keep the legacy fingerprint key until Task 5 replaces it;
- keep `forgetSession`, `getFlags`, `markFlagged`, `ensureConnection`, `beginActivity`, `endActivity`, and `dispose` as thin delegations to the runtime.

- [ ] **Step 5: Run the ACP test suite to verify it passes**

```bash
npx vitest run src/plugin/acp
```

Expected: PASS, including the pre-existing `transport.test.ts` cases.

- [ ] **Step 6: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts src/plugin/acp/transport.ts
git commit -m "refactor(acp): extract the ACP runtime from the transport"
```

### Task 5: Persistent sessions keyed by the OpenCode session id

**Files:**
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/transport.ts`
- Test: `src/plugin/acp/runtime.test.ts`
- Test: `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `SessionIdentity` and `SessionStore` from Task 3, `AcpSessionRecord` from Task 2.
- Produces: `AcpRuntimeOptions` gains `identity: SessionIdentity` and `store: SessionStore`; `AcpRuntime.turn` persists the record after every successful primary turn; `AcpRuntime.forgetSession(openCodeSessionID)` removes the persisted record and the in-memory entry.

- [ ] **Step 1: Write the failing runtime tests**

Add to `src/plugin/acp/runtime.test.ts`:

- "restores the agy session with session/load after a respawn": run one turn, simulate a child respawn (the fake agy helper used by `transport.test.ts` for respawn), run a second turn with the same key, and assert the fake agy recorded `session/load` with the first turn's `sessionId`.
- "persists the record after a turn": assert `store.save` was called with `{ v: 1, openCodeSessionID: "ses_1", agySessionID: <agy id>, modelID: "gemini-4-neon-high", fingerprints: [<one entry>], mcpServers: [], mcpSignature: "", updatedAt: <iso string> }`.
- "replays the visible transcript when session/load fails": make `session/load` fail, assert a new `session/new` is issued and that the replay prompt contains the earlier user text.
- "removes the persisted record when the session is forgotten": call `runtime.forgetSession("ses_1")` and assert `store.remove` was called with `"ses_1"`.
- "never persists an auxiliary request": run a turn with `{ kind: "aux", openCodeSessionID: "ses_1", requestKind: "title" }` and assert `store.save` was not called and the fake agy recorded a separate `session/new`.
- "serialises two concurrent turns for the same session": start two turns for the same key without awaiting the first, and assert the fake agy recorded the prompts in order, that only one `session/new` happened, and that the second prompt contains only the new content.
- "keeps storage failures from failing the turn": make `store.save` reject, run a turn, and assert the turn still resolves and one warning was logged.

- [ ] **Step 2: Run the runtime tests to verify they fail**

```bash
npx vitest run src/plugin/acp/runtime.test.ts
```

Expected: FAIL on the new cases.

- [ ] **Step 3: Implement persistence in the runtime**

In `src/plugin/acp/runtime.ts`:

- add `identity` and `store` to `AcpRuntimeOptions`;
- for a primary key, load the record with `store.load(openCodeSessionID)` before planning the turn, and use the record's `fingerprints` and `agySessionID` for the plan instead of the in-memory map alone;
- when the child was respawned and a record exists, call `conn.loadSession(record.agySessionID, cwd, onUpdate)`; on failure, `store.remove`, create a fresh session, and replay the visible transcript through the existing replay path;
- after a successful primary turn, write the updated record with the new fingerprints, the agy session id, and the model id;
- catch storage errors around `load`, `save`, and `remove`, log one warning per failure, and continue with the in-memory state.

Add a per-session serialisation queue in the runtime: a `Map<string, Promise<void>>` keyed by the OpenCode session id. Every turn appends to the queue of its own session and awaits the previous entry, so two turns for one session never interleave, while turns for different sessions stay concurrent. Release the entry in a `finally` block so a failed turn does not block the queue.

- [ ] **Step 4: Key turns by the OpenCode session id in the transport**

In `src/plugin/acp/transport.ts`:

- read `x-opencode-session-id`, then `x-opencode-session`, from the request headers;
- read `x-opencode-acp-kind` and map it with `requestKindFromHeader` from `src/plugin/acp/host/opencode-session-identity.ts`;
- build the key with `identity.resolve({ sessionID, requestKind })`;
- delete the legacy fingerprint key computation and its `createHash` import.

- [ ] **Step 5: Write the failing transport test**

Add to `src/plugin/acp/transport.test.ts` a test named "uses the OpenCode session id as the session key" that drives two requests with the header `x-opencode-session-id: ses_header` and asserts the fake agy recorded one `session/new` for both.

- [ ] **Step 6: Run the transport and runtime tests to verify they pass**

```bash
npx vitest run src/plugin/acp/transport.test.ts src/plugin/acp/runtime.test.ts
```

Expected: PASS.

- [ ] **Step 7: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts src/plugin/acp/transport.ts src/plugin/acp/transport.test.ts
git commit -m "feat(acp): persist and restore agy sessions per OpenCode session"
```

### Task 6: MCP mirror, filters, and managed gemini-dir

**Files:**
- Create: `src/plugin/acp/mcp-mirror.ts`
- Create: `src/plugin/acp/host/opencode-mcp-catalog.ts`
- Modify: `src/plugin/acp/connection.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/config/schema.ts`
- Test: `src/plugin/acp/mcp-mirror.test.ts`
- Test: `src/plugin/acp/host/opencode-mcp-catalog.test.ts`
- Test: `src/plugin/config/schema.test.ts`

**Interfaces:**
- Consumes: `McpCatalog` and `AcpMcpServer` from Task 2; the OpenCode MCP editor (`ctx.mcp.transform`) and status list (`ctx.mcp.list`).
- Produces:
  - `src/plugin/acp/mcp-mirror.ts`:
    ```ts
    export interface OpencodeMcpConfig {
      name: string
      type: "local" | "remote"
      command?: string
      args?: string[]
      environment?: Record<string, string>
      url?: string
      headers?: Record<string, string>
    }
    export interface McpMirrorResult {
      servers: AcpMcpServer[]
      skipped: { name: string; reason: string }[]
    }
    export function filterMcpServers(
      servers: OpencodeMcpConfig[],
      include: string[],
      exclude: string[],
    ): OpencodeMcpConfig[]
    export function toAcpMcpServers(servers: OpencodeMcpConfig[]): McpMirrorResult
    export function mcpSignature(servers: AcpMcpServer[]): string
    ```
  - `src/plugin/acp/host/opencode-mcp-catalog.ts`: `createOpencodeMcpCatalog(options: { transform: { list(): readonly [string, unknown][] }; list(): Promise<{ data: { status?: string; disabled?: boolean }[] }>; include: string[]; exclude: string[] }): McpCatalog`.
  - `AcpConnection.newSession(cwd: string, meta?: unknown, mcpServers: AcpMcpServer[] = [])`, `AcpConnection.loadSession(sessionId: string, cwd: string, onUpdate?: (update: AcpUpdate) => void, mcpServers: AcpMcpServer[] = [])`, `AcpConnection.forkSession(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = [])`.
  - Config keys `acp_mcp_include: string[]` and `acp_mcp_exclude: string[]` (default `[]`), and `acp_mcp_scope` gains `"managed"` and defaults to `"managed"`.
  - `managedGeminiDir(): string` in `src/plugin/config/schema.ts` or a sibling module, resolving `$XDG_DATA_HOME/opencode/antigravity-acp/gemini` with `~/.local/share/opencode/antigravity-acp/gemini` as the fallback.

- [ ] **Step 1: Write the failing mirror tests**

Create `src/plugin/acp/mcp-mirror.test.ts` with:

```ts
it("maps a local server to the agy stdio shape", () => {
  const result = toAcpMcpServers([
    { name: "local", type: "local", command: "node", args: ["server.mjs"], environment: { TOKEN: "secret" } },
  ])
  expect(result.servers).toEqual([
    { name: "local", command: "node", args: ["server.mjs"], env: [{ name: "TOKEN", value: "secret" }] },
  ])
})

it("maps a remote server to the agy http shape", () => {
  const result = toAcpMcpServers([{ name: "remote", type: "remote", url: "http://127.0.0.1:4190/mcp/memory" }])
  expect(result.servers).toEqual([
    { name: "remote", type: "http", url: "http://127.0.0.1:4190/mcp/memory" },
  ])
})

it("skips a remote server with headers and reports the reason", () => {
  const result = toAcpMcpServers([
    { name: "remote", type: "remote", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } },
  ])
  expect(result.servers).toEqual([])
  expect(result.skipped).toEqual([{ name: "remote", reason: "unsupported headers" }])
})

it("keeps only included servers when include is set", () => {
  const servers = [{ name: "a", type: "local" as const, command: "node" }, { name: "b", type: "local" as const, command: "node" }]
  expect(filterMcpServers(servers, ["a"], []).map((s) => s.name)).toEqual(["a"])
})

it("excludes win over include", () => {
  const servers = [{ name: "a", type: "local" as const, command: "node" }, { name: "b", type: "local" as const, command: "node" }]
  expect(filterMcpServers(servers, ["a", "b"], ["a"]).map((s) => s.name)).toEqual(["b"])
})

it("produces a stable signature that ignores ordering", () => {
  const a = [{ name: "a", command: "node" }, { name: "b", command: "node" }]
  const b = [{ name: "b", command: "node" }, { name: "a", command: "node" }]
  expect(mcpSignature(a)).toBe(mcpSignature(b))
})
```

- [ ] **Step 2: Run the mirror tests to verify they fail**

```bash
npx vitest run src/plugin/acp/mcp-mirror.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement `src/plugin/acp/mcp-mirror.ts`**

Implement the three exported functions. `toAcpMcpServers` maps the local environment to `env: [{ name, value }]` entries, because agy silently ignores the `["KEY=VALUE"]` form (probe 34). A remote server with headers is skipped with the reason `"unsupported headers"`, because the agy header shape is not verified.

- [ ] **Step 4: Write the failing catalog test**

Create `src/plugin/acp/host/opencode-mcp-catalog.test.ts` with a fake transform (`list()` returning `[["local", { type: "local", command: ["node", "server.mjs"], environment: { A: "1" } }], ["remote", { type: "remote", url: "http://127.0.0.1:4190/mcp/memory" }]]`) and a fake status list, and assert:

- the returned list contains both servers mapped through `toAcpMcpServers`;
- a server whose status is `"disabled"` is excluded;
- `include` and `exclude` are applied;
- `signature` returns the value of `mcpSignature` for the filtered list.

- [ ] **Step 5: Run the catalog test to verify it fails**

```bash
npx vitest run src/plugin/acp/host/opencode-mcp-catalog.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 6: Implement the catalog adapter**

Create `src/plugin/acp/host/opencode-mcp-catalog.ts`. Read the configurations from `transform.list()`, read the status from `list()`, keep only servers that are neither `disabled` nor reported as disabled, apply `filterMcpServers`, convert with `toAcpMcpServers`, and log one warning per skipped server through the injected `onDiagnostic` callback.

- [ ] **Step 7: Extend the connection to accept `mcpServers`**

In `src/plugin/acp/connection.ts`:

- `newSession(cwd, meta?, mcpServers: AcpMcpServer[] = [])` sends `{ cwd, mcpServers }`;
- `loadSession(sessionId, cwd, onUpdate?, mcpServers: AcpMcpServer[] = [])` sends `{ sessionId, cwd, mcpServers }`;
- `forkSession(sessionId, cwd, mcpServers: AcpMcpServer[] = [])` sends `{ sessionId, cwd, mcpServers }`.

Add a test to `src/plugin/acp/connection.test.ts` named "sends mcpServers on new, load, and fork" that asserts the recorded frames contain the server entry.

- [ ] **Step 8: Add the configuration keys**

In `src/plugin/config/schema.ts`:

```ts
acp_mcp_scope: z.enum(["managed", "isolated", "inherit", "custom"]).default("managed"),
acp_mcp_include: z.array(z.string()).default([]),
acp_mcp_exclude: z.array(z.string()).default([]),
```

Update the defaults object in the same file and add schema tests in `src/plugin/config/schema.test.ts` for the new default, the new enum member, and the two array defaults.

- [ ] **Step 9: Wire the catalog into the runtime**

In `src/plugin/acp/runtime.ts`:

- add `mcp: McpCatalog` to `AcpRuntimeOptions`;
- resolve the MCP list once per agy session and pass it to `session/new`, `session/load`, and `session/fork`;
- store the server names and `mcpSignature` in the persisted record, and never the environment values, headers, or URLs;
- on `session/load`, rebuild the list from the recorded names against the current catalog, log a warning for a name that no longer exists, and log a warning when the rebuilt signature differs from the recorded one.

Add to `src/plugin/acp/runtime.test.ts` a test named "persists only MCP server names" that mirrors a server whose environment contains `TOKEN=secret-value`, runs a turn, and asserts that the saved record contains the server name, that `JSON.stringify(record)` does not contain `secret-value`, and that no diagnostic message contains it.

- [ ] **Step 10: Resolve the managed gemini-dir**

In `src/plugin/acp/transport.ts`, when `config.mcpScope === "managed"`, resolve the managed directory (`managedGeminiDir()`), create it with `mkdirSync(path, { recursive: true })`, and pass it as `--gemini-dir`. Keep the existing `isolated`, `inherit`, and `custom` behaviour unchanged. The managed directory is never removed on dispose.

- [ ] **Step 11: Run the affected tests**

```bash
npx vitest run src/plugin/acp src/plugin/config/schema.test.ts
```

Expected: PASS.

- [ ] **Step 12: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/mcp-mirror.ts src/plugin/acp/mcp-mirror.test.ts \
        src/plugin/acp/host/opencode-mcp-catalog.ts src/plugin/acp/host/opencode-mcp-catalog.test.ts \
        src/plugin/acp/connection.ts src/plugin/acp/connection.test.ts \
        src/plugin/acp/runtime.ts src/plugin/config/schema.ts src/plugin/config/schema.test.ts
git commit -m "feat(acp): mirror OpenCode MCP servers into agy sessions"
```

### Task 7: Permission bridge to the OpenCode permission rules

**Files:**
- Create: `src/plugin/acp/permission-map.ts`
- Create: `src/plugin/acp/host/opencode-permission-gateway.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/transport.ts`
- Test: `src/plugin/acp/permission-map.test.ts`
- Test: `src/plugin/acp/host/opencode-permission-gateway.test.ts`
- Test: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: `PermissionGateway`, `AcpPermissionRequest`, `AcpPermissionDecision` from Task 2; `ctx.permission.assert` from the OpenCode host API.
- Produces:
  - `src/plugin/acp/permission-map.ts`:
    ```ts
    export interface AcpPermissionTarget {
      action: string
      resource: string
      metadata?: Record<string, unknown>
    }
    export function mapPermissionRequest(request: AcpPermissionRequest): AcpPermissionTarget
    export function selectPermissionOption(
      options: AcpPermissionOption[],
      decision: AcpPermissionDecision,
    ): AcpPermissionOption | undefined
    ```
  - `src/plugin/acp/host/opencode-permission-gateway.ts`:
    ```ts
    export function createOpencodePermissionGateway(options: {
      assert: (input: {
        sessionID: string
        action: string
        resources: string[]
        metadata?: Record<string, unknown>
      }) => Promise<void>
      fallback: "allow" | "deny"
      onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
    }): PermissionGateway
    ```
  - `AcpRuntimeOptions` gains `permission: PermissionGateway`.
  - `AcpTransport.setApprovalHandler` and `AcpTransport.getApprovalHandler` are removed.

- [ ] **Step 1: Write the failing mapping tests**

Create `src/plugin/acp/permission-map.test.ts` with:

```ts
it("maps a command tool to the bash action", () => {
  const target = mapPermissionRequest({
    agySessionID: "agy-1",
    toolName: "run_command",
    toolKind: "execute",
    args: { CommandLine: "ls -la" },
    options: [],
  })
  expect(target.action).toBe("bash")
  expect(target.resource).toContain("ls -la")
})

it("maps a file read to the read action", () => {
  const target = mapPermissionRequest({
    agySessionID: "agy-1",
    toolName: "read_file",
    toolKind: "read",
    args: { Path: "/tmp/x" },
    options: [],
  })
  expect(target.action).toBe("read")
})

it("maps an MCP call to the mcp action with server and tool", () => {
  const target = mapPermissionRequest({
    agySessionID: "agy-1",
    toolName: "call_mcp_tool",
    args: { ServerName: "memory", ToolName: "search" },
    options: [],
  })
  expect(target.action).toBe("mcp")
  expect(target.resource).toBe("memory/search")
})

it("falls back to the acp action for an unknown tool", () => {
  const target = mapPermissionRequest({
    agySessionID: "agy-1",
    toolName: "mystery_tool",
    options: [],
  })
  expect(target.action).toBe("acp")
  expect(target.resource).toBe("mystery_tool")
})

it("prefers allow_once and reject_once options", () => {
  const options = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "d", kind: "reject_once" },
  ]
  expect(selectPermissionOption(options, "allow")?.optionId).toBe("a")
  expect(selectPermissionOption(options, "deny")?.optionId).toBe("d")
  expect(selectPermissionOption(options, "cancel")).toBeUndefined()
})
```

- [ ] **Step 2: Run the mapping tests to verify they fail**

```bash
npx vitest run src/plugin/acp/permission-map.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement `src/plugin/acp/permission-map.ts`**

Map by tool name first and by tool kind second, in this order: `read_file`, `list_dir`, `grep`, `view`, or kind `read`/`search` to `read`; `write_file`, `edit`, or kind `edit` to `edit`; `run_command` or kind `execute` to `bash`; `call_mcp_tool` to `mcp` with the resource `ServerName/ToolName`; a webfetch or websearch tool to `webfetch`; anything else to `acp` with the tool name as the resource and the title and args in `metadata`.

`selectPermissionOption` returns the `allow_once` option for `allow` and the `reject_once` option for `deny`, falls back to `allow_always` or `reject_always` when the once-variants are missing, and returns `undefined` for `cancel`.

- [ ] **Step 4: Write the failing gateway test**

Create `src/plugin/acp/host/opencode-permission-gateway.test.ts` with:

- "allows when the assertion resolves": `assert` resolves, expect the decision `"allow"` and the assertion input to carry the mapped action and resource.
- "denies when the assertion rejects with a user rejection": `assert` rejects with an error whose message contains "denied", expect the decision `"deny"`.
- "applies the configured fallback when the assertion fails for another reason": `assert` rejects with a non-rejection error, expect the decision to equal the configured fallback (`"deny"` by default).
- "cancels when the request has no options": expect the decision `"cancel"`.

- [ ] **Step 5: Run the gateway test to verify it fails**

```bash
npx vitest run src/plugin/acp/host/opencode-permission-gateway.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 6: Implement the gateway adapter**

Create `src/plugin/acp/host/opencode-permission-gateway.ts`. Map the request with `mapPermissionRequest`, call `assert` with `{ sessionID, action, resources: [resource], metadata }`, and translate the outcome: a resolved assertion is `"allow"`; a rejection whose message indicates a user denial is `"deny"`; any other rejection is the configured fallback and logs a warning; a request without usable options is `"cancel"`.

- [ ] **Step 7: Route permission requests through the gateway**

In `src/plugin/acp/runtime.ts`:

- keep an in-memory map from agy session id to OpenCode session id, filled whenever a session is created, loaded, or forked;
- in the server-request handler, build an `AcpPermissionRequest` from the agy request, look up the OpenCode session id, and call `permission.request`;
- answer with `respondPermissionSelected` using `selectPermissionOption`, or `respondPermissionCancelled` when the decision is `"cancel"` or no option exists;
- when the agy session id is unknown, answer `cancelled` and log a warning (review focus item 1);
- bound the wait for the decision; when the bound is exceeded, answer `cancelled` and log a warning;
- keep the child activity count elevated while the decision is pending so the idle timer does not close the connection;
- never call `session/set_mode` or `session/set_config_option`, so the agy session stays in `default` mode.

Add to `src/plugin/acp/runtime.test.ts` the tests:

- "answers a permission request for an unknown session with cancelled": send a permission request for an agy session id that was never created, and assert the recorded response is `{ "outcome": { "outcome": "cancelled" } }` and that the turn still completes;
- "cancels a permission request that exceeds the wait bound": make the gateway never resolve, and assert the response is `cancelled` after the bound;
- "never changes the agy session mode": run a turn that triggers a permission request, and assert the fake agy recorded no `session/set_mode` and no `session/set_config_option` call.

Remove `setApprovalHandler` and `getApprovalHandler` from `src/plugin/acp/transport.ts` and update the transport tests that used them.

- [ ] **Step 8: Run the ACP tests to verify they pass**

```bash
npx vitest run src/plugin/acp
```

Expected: PASS.

- [ ] **Step 9: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/permission-map.ts src/plugin/acp/permission-map.test.ts \
        src/plugin/acp/host/opencode-permission-gateway.ts \
        src/plugin/acp/host/opencode-permission-gateway.test.ts \
        src/plugin/acp/runtime.ts src/plugin/acp/transport.ts src/plugin/acp/transport.test.ts
git commit -m "feat(acp): gate agy tool calls with OpenCode permission rules"
```

### Task 8: Elicitation to OpenCode form bridge

**Files:**
- Create: `src/plugin/acp/elicitation.ts`
- Create: `src/plugin/acp/host/opencode-form-gateway.ts`
- Modify: `src/plugin/acp/connection.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Test: `src/plugin/acp/elicitation.test.ts`
- Test: `src/plugin/acp/host/opencode-form-gateway.test.ts`
- Test: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: `FormGateway`, `AcpElicitationRequest`, `AcpElicitationResult` from Task 2; `ctx.session.form` and `ctx.event.subscribe` from the OpenCode host API.
- Produces:
  - `src/plugin/acp/elicitation.ts`:
    ```ts
    export interface AcpFormField {
      key: string
      type: "string" | "multiselect"
      title?: string
      description?: string
      required?: boolean
      options?: { value: string; label: string }[]
    }
    export function mapElicitationSchema(
      requestedSchema: Record<string, unknown>,
    ): { fields: AcpFormField[] } | { error: string }
    export function mapFormAnswer(
      fields: AcpFormField[],
      answer: Record<string, unknown>,
    ): Record<string, unknown>
    ```
  - `src/plugin/acp/host/opencode-form-gateway.ts`:
    ```ts
    export function createOpencodeFormGateway(options: {
      form: {
        create: (input: { sessionID: string; title: string; metadata?: Record<string, unknown>; fields: AcpFormField[] }) => Promise<{ id: string }>
        get: (input: { sessionID: string; formID: string }) => Promise<{ state: { status: string; answer?: Record<string, unknown> } }>
        cancel: (input: { sessionID: string; formID: string; message?: string }) => Promise<void>
      }
      events: AsyncIterable<{ type: string; data?: { formID?: string; form?: { id?: string }; answer?: Record<string, unknown> } }>
      assert: (input: { sessionID: string; action: string; resources: string[] }) => Promise<void>
      onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
    }): FormGateway
    ```
  - `AcpConnection.initialize` advertises `clientCapabilities.elicitation = { form: {} }`.
  - `AcpRuntimeOptions` gains `forms: FormGateway`.

- [ ] **Step 1: Write the failing schema mapping tests**

Create `src/plugin/acp/elicitation.test.ts` with:

```ts
it("maps a single-select question to a string field with options", () => {
  const result = mapElicitationSchema({
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Pick one",
        oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }],
      },
    },
    required: ["q1"],
  })
  expect(result).toEqual({
    fields: [
      {
        key: "q1",
        type: "string",
        title: "Pick one",
        required: true,
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ],
  })
})

it("maps an array question to a multiselect field", () => {
  const result = mapElicitationSchema({
    type: "object",
    properties: {
      q2: { type: "array", items: { anyOf: [{ const: "x", title: "X" }] } },
    },
  })
  expect(result.fields?.[0]?.type).toBe("multiselect")
})

it("maps the free-text companion key to an optional string field", () => {
  const result = mapElicitationSchema({
    type: "object",
    properties: { q3_other: { type: "string", title: "Other" } },
  })
  expect(result.fields?.[0]).toMatchObject({ key: "q3_other", type: "string" })
})

it("reports an unsupported schema instead of guessing", () => {
  const result = mapElicitationSchema({ type: "object", properties: { q4: { type: "number" } } })
  expect("error" in result).toBe(true)
})

it("maps a form answer back to the elicitation content", () => {
  const fields = [
    { key: "q1", type: "string" as const, options: [{ value: "a", label: "A" }] },
    { key: "q2", type: "multiselect" as const, options: [{ value: "x", label: "X" }] },
    { key: "q1_other", type: "string" as const },
  ]
  expect(mapFormAnswer(fields, { q1: "a", q2: ["x"], q1_other: "typed" })).toEqual({
    q1: "a",
    q2: ["x"],
    q1_other: "typed",
  })
})
```

- [ ] **Step 2: Run the mapping tests to verify they fail**

```bash
npx vitest run src/plugin/acp/elicitation.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement `src/plugin/acp/elicitation.ts`**

Map each property of `requestedSchema.properties` in declaration order: a property with `oneOf` becomes a `string` field whose options use the `const` value and the `title` label; a property of type `array` with `items.anyOf` becomes a `multiselect` field with the same option mapping; any other `string` property becomes a plain `string` field; a property with another type returns `{ error: "unsupported schema" }`. A property listed in `requestedSchema.required` is marked `required: true`.

`mapFormAnswer` copies the answer entries for the known field keys, keeps a multiselect answer as an array, and drops unknown keys.

- [ ] **Step 4: Pin the headless signal**

Run an isolated headless request and capture the `x-opencode-client` request header, then compare it with the value observed for an interactive session:

```bash
XDG_CONFIG_HOME=/tmp/opencode/acp-headless/config XDG_DATA_HOME=/tmp/opencode/acp-headless/data \
  opencode run --model antigravity-acp/gemini-4-neon-high "reply with OK" > /tmp/opencode/acp-headless/run.jsonl 2>&1
grep -o '"x-opencode-client":"[^"]*"' /tmp/opencode/acp-headless/run.jsonl | head -3
```

Record the observed values in the task report. The runtime marks a turn as headless when the `x-opencode-client` header is absent or equals the value observed for `opencode run`, and the gateway returns `{ action: "error" }` immediately for a headless turn, so agy falls back to the numbered text question and ends the turn.

- [ ] **Step 5: Write the failing gateway test**

Create `src/plugin/acp/host/opencode-form-gateway.test.ts` with:

- "creates a form and returns the accepted content": a fake `form.create` returns `{ id: "frm_1" }`, a fake event stream yields `{ type: "form.replied", data: { formID: "frm_1", answer: { q1: "a" } } }`, expect the result `{ action: "accept", content: { q1: "a" } }`.
- "returns cancel when the form is cancelled": the event stream yields `{ type: "form.cancelled", data: { formID: "frm_1" } }`, expect `{ action: "cancel" }`.
- "returns an error when the question permission is denied": `assert` rejects, expect `{ action: "error", message: ... }` and no form created.
- "returns an error for an unsupported schema": a request whose schema cannot be mapped expects `{ action: "error" }`.
- "returns an error without creating a form in a headless turn": the request meta sets `headless: true`, expect `{ action: "error" }` and no form created.

- [ ] **Step 6: Run the gateway test to verify it fails**

```bash
npx vitest run src/plugin/acp/host/opencode-form-gateway.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 7: Implement the form gateway**

Create `src/plugin/acp/host/opencode-form-gateway.ts`. The `request` method asserts the `question` permission first, returns `{ action: "error" }` when `meta.headless` is true, maps the schema, creates the form with the agy session id and tool call id in the metadata, then waits for the matching `form.replied` or `form.cancelled` event, with a `form.get` poll as the fallback when no event arrives. A timeout, a cancellation, or an unsupported schema returns the matching result and cancels the pending form.

`cancelAll(openCodeSessionID)` cancels every form that the gateway created for that session and clears its pending set.

- [ ] **Step 8: Advertise the elicitation capability and route the request**

In `src/plugin/acp/connection.ts`, add `elicitation: { form: {} }` to the `clientCapabilities` of the `initialize` request. Add a test in `src/plugin/acp/connection.test.ts` named "advertises the elicitation capability" that asserts the recorded `initialize` frame contains `"elicitation":{"form":{}}`.

In `src/plugin/acp/runtime.ts`, handle the `elicitation/create` server request: build an `AcpElicitationRequest`, call `forms.request`, and answer with `{ action: "accept", content }`, `{ action: "cancel" }`, or a JSON-RPC error when the result is `{ action: "error" }`, so agy falls back to the numbered text question.

- [ ] **Step 9: Run the ACP tests to verify they pass**

```bash
npx vitest run src/plugin/acp
```

Expected: PASS.

- [ ] **Step 10: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/elicitation.ts src/plugin/acp/elicitation.test.ts \
        src/plugin/acp/host/opencode-form-gateway.ts src/plugin/acp/host/opencode-form-gateway.test.ts \
        src/plugin/acp/connection.ts src/plugin/acp/connection.test.ts src/plugin/acp/runtime.ts
git commit -m "feat(acp): bridge agy questions to OpenCode forms"
```

### Task 9: Prompt policy and agy overlay

**Files:**
- Create: `src/plugin/acp/prompt-policy.ts`
- Create: `src/plugin/acp/agy-overlay.ts`
- Create: `src/plugin/acp/host/opencode-prompt-policy.ts`
- Modify: `src/plugin/acp/session-map.ts`
- Test: `src/plugin/acp/prompt-policy.test.ts`

**Interfaces:**
- Consumes: `PromptPolicy` and `AcpSystemPart` from Task 2; `GeminiContent` from `src/plugin/acp/session-map.ts`.
- Produces:
  - `src/plugin/acp/prompt-policy.ts`:
    ```ts
    export const ACP_DROPPED_INSTRUCTION_KEYS: string[]
    export function createPromptPolicy(options?: { overlay?: string }): PromptPolicy
    export function trimSystemParts(parts: AcpSystemPart[], overlay?: string): AcpSystemPart[]
    export function filterReasoningParts(contents: GeminiContent[]): GeminiContent[]
    export function fingerprintContents(contents: GeminiContent[]): string
    ```
  - `src/plugin/acp/agy-overlay.ts`: `export const AGY_OVERLAY_TEXT: string`.
  - `src/plugin/acp/host/opencode-prompt-policy.ts`:
    ```ts
    export function toAcpSystemParts(system: SystemPart[]): AcpSystemPart[]
    export function applyPromptPolicy(system: SystemPart[], policy: PromptPolicy): void
    ```
  - `GeminiPart` in `src/plugin/acp/session-map.ts` gains `thought?: boolean` and `thoughtSignature?: string`.

- [ ] **Step 1: Write the failing policy tests**

Create `src/plugin/acp/prompt-policy.test.ts` with:

```ts
it("drops the known OpenCode-only instruction parts", () => {
  const parts = [
    { text: "codemode rules", key: "core/codemode" },
    { text: "skill rules", key: "core/skill-guidance" },
    { text: "base prompt" },
    { text: "workspace rules", key: "workspace" },
  ]
  expect(trimSystemParts(parts).map((p) => p.text)).toEqual(["base prompt", "workspace rules"])
})

it("keeps unknown parts", () => {
  const parts = [{ text: "user instruction", key: "user/custom" }]
  expect(trimSystemParts(parts)).toHaveLength(1)
})

it("appends the agy overlay once", () => {
  const parts = trimSystemParts([{ text: "base" }], AGY_OVERLAY_TEXT)
  expect(parts.filter((p) => p.text === AGY_OVERLAY_TEXT)).toHaveLength(1)
})

it("removes reasoning parts from the outgoing contents", () => {
  const contents = [
    { role: "user" as const, parts: [{ text: "hello" }] },
    { role: "model" as const, parts: [{ text: "reasoning", thought: true }, { text: "answer" }] },
  ]
  expect(filterReasoningParts(contents)[1]?.parts).toEqual([{ text: "answer" }])
})

it("removes parts that carry a thinking signature", () => {
  const contents = [{ role: "model" as const, parts: [{ text: "signed", thoughtSignature: "sig" }] }]
  expect(filterReasoningParts(contents)[0]?.parts).toEqual([])
})

it("keeps the fingerprint stable across reasoning-only differences", () => {
  const a = [{ role: "user" as const, parts: [{ text: "hello" }] }]
  const b = [
    { role: "user" as const, parts: [{ text: "hello" }] },
    { role: "model" as const, parts: [{ text: "reasoning", thought: true }] },
  ]
  expect(fingerprintContents(filterReasoningParts(b))).toBe(fingerprintContents(filterReasoningParts(a)))
})
```

- [ ] **Step 2: Run the policy tests to verify they fail**

```bash
npx vitest run src/plugin/acp/prompt-policy.test.ts
```

Expected: FAIL with a module-not-found error.

- [ ] **Step 3: Implement `src/plugin/acp/prompt-policy.ts`**

`trimSystemParts` drops a part whose `key` is in `ACP_DROPPED_INSTRUCTION_KEYS` (`core/codemode`, `core/skill-guidance`, `core/reference-guidance`, `core/mcp-instructions`), keeps every other part in order, and appends the overlay as a part with no key when an overlay is supplied.

`filterReasoningParts` drops every part with `thought === true` or a non-empty `thoughtSignature`, and returns the content objects unchanged when nothing was removed.

`fingerprintContents` hashes the filtered contents with SHA-256 over the JSON of each content's role, text parts, and inline data, and returns the hex digest.

`createPromptPolicy` returns a `PromptPolicy` whose `systemParts` calls `trimSystemParts` with the configured overlay, whose `filterContents` calls `filterReasoningParts`, and whose `fingerprint` calls `fingerprintContents`.

- [ ] **Step 4: Write the overlay text**

Create `src/plugin/acp/agy-overlay.ts` exporting `AGY_OVERLAY_TEXT`: a plain-text block, under 1,200 tokens, that states which agy tools exist (`read_file`, `write_file`, `run_command`, `call_mcp_tool`, `ask_question`), that an OpenCode MCP server is called through `call_mcp_tool` with `ServerName` and `ToolName`, that questions arrive as an OpenCode form or as numbered text, and that an ACP model is a worker and not an SDD controller.

- [ ] **Step 5: Implement the host adapter**

Create `src/plugin/acp/host/opencode-prompt-policy.ts`. `toAcpSystemParts` maps each OpenCode system part to `{ text, key }`, reading the key from `experimental.instructions.key` and falling back to `experimental.instructions.text` when `text` is absent. `applyPromptPolicy` converts the OpenCode parts, calls `policy.systemParts`, and replaces the array contents in place with the trimmed texts, keeping the original part objects for the parts that survive.

- [ ] **Step 6: Extend the Gemini part type and use the policy in the runtime**

In `src/plugin/acp/session-map.ts`, add `thought?: boolean` and `thoughtSignature?: string` to `GeminiPart`. In `src/plugin/acp/runtime.ts`, filter the incoming contents with `filterReasoningParts` before planning the turn and before computing fingerprints, so reasoning is never replayed.

- [ ] **Step 7: Run the policy tests to verify they pass**

```bash
npx vitest run src/plugin/acp/prompt-policy.test.ts src/plugin/acp/session-map.test.ts
```

Expected: PASS.

- [ ] **Step 8: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/prompt-policy.ts src/plugin/acp/prompt-policy.test.ts \
        src/plugin/acp/agy-overlay.ts src/plugin/acp/host/opencode-prompt-policy.ts \
        src/plugin/acp/session-map.ts src/plugin/acp/runtime.ts
git commit -m "feat(acp): trim OpenCode-only guidance from the agy system prompt"
```

### Task 10: Native thinking frames and usage accounting

**Files:**
- Modify: `src/plugin/acp/synthesizer.ts`
- Test: `src/plugin/acp/synthesizer.test.ts`

**Interfaces:**
- Consumes: `AcpTurnResult` and `AcpUsageTokens` from `src/plugin/acp/types.ts`.
- Produces: thinking frames shaped `{ text: string; thought: true }` and a final usage frame whose `usageMetadata` includes `thoughtsTokenCount`.

- [ ] **Step 1: Write the failing synthesizer test**

Add to `src/plugin/acp/synthesizer.test.ts` a test named "emits thinking as a native thought part" that feeds an `agent_thought_chunk` update and asserts the emitted frame contains a part with `text` equal to the thought text and `thought === true`, and no part with a `thinking` property.

Add a second test named "reports thought tokens in the usage frame" that finishes a turn with `usage.thoughtTokens = 12` and asserts the final frame contains `usageMetadata.thoughtsTokenCount === 12`.

- [ ] **Step 2: Run the tests to verify they fail**

```bash
npx vitest run src/plugin/acp/synthesizer.test.ts
```

Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement the native thought frame**

In `src/plugin/acp/synthesizer.ts`, change `enqueueThinkingDelta` to emit a part `{ text: thinking, thought: true }`. In `onTurnDone`, add `thoughtsTokenCount: result.usage?.thoughtTokens ?? 0` to `usageMetadata`.

- [ ] **Step 4: Run the tests to verify they pass**

```bash
npx vitest run src/plugin/acp/synthesizer.test.ts
```

Expected: PASS.

- [ ] **Step 5: Verify the type check and commit**

```bash
npm run typecheck
git add src/plugin/acp/synthesizer.ts src/plugin/acp/synthesizer.test.ts
git commit -m "feat(acp): emit native thinking frames and thought token usage"
```

### Task 11: Wire the host adapters and update the documentation

**Files:**
- Modify: `src/v2.ts`
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `docs/ARCHITECTURE.md`
- Create: `docs/ACP-AGENTS-OVERLAY.md`
- Modify: `src/v2.test.ts`

**Interfaces:**
- Consumes: every adapter factory from Tasks 3, 6, 7, 8, and 9; the OpenCode host API (`ctx.session.hook`, `ctx.permission.assert`, `ctx.mcp`, `ctx.storage`, `ctx.event.subscribe`).
- Produces: the wiring that makes the provider behave as the spec describes, plus the user-facing documentation.

- [ ] **Step 1: Write the failing wiring test**

Add to `src/v2.test.ts` a test named "registers the ACP session and context hooks" that boots the plugin with a fake context and asserts:

- a `model.request` hook is registered with `providerID: "antigravity-acp"`;
- a `context` hook is registered with the same provider id;
- no hook is registered for the native provider id with the ACP handler.

- [ ] **Step 2: Run the test to verify it fails**

```bash
npx vitest run src/v2.test.ts
```

Expected: FAIL because no ACP session hooks are registered.

- [ ] **Step 3: Build the adapters and the runtime in `src/v2.ts`**

In the `setup` function, after the ACP configuration is loaded:

```ts
const acpIdentity = createOpencodeSessionIdentity()
const acpStore = createOpencodeSessionStore(ctx.storage)
const acpPermission = createOpencodePermissionGateway({
  assert: (input) =>
    ctx.permission.assert({
      sessionID: Session.ID.make(input.sessionID),
      action: input.action,
      resources: input.resources,
      metadata: input.metadata,
    }),
  fallback: acpConfig.acp_permission_fallback,
  onDiagnostic,
})
const acpMcp = createOpencodeMcpCatalog({
  transform: ctx.mcp.transform,
  list: () => ctx.mcp.list(),
  include: acpConfig.acp_mcp_include,
  exclude: acpConfig.acp_mcp_exclude,
  onDiagnostic,
})
const acpForms = createOpencodeFormGateway({
  form: ctx.session.form,
  events: ctx.event.subscribe({ signal: lifetime.signal }),
  assert: (input) =>
    ctx.permission.assert({
      sessionID: Session.ID.make(input.sessionID),
      action: input.action,
      resources: input.resources,
    }),
  onDiagnostic,
})
```

Construct the `AcpRuntime` with `identity`, `store`, `permission`, `mcp`, and `forms`, and keep the `AcpTransport` as the thin fetch layer that receives the runtime. The transport reads the `x-opencode-client` request header and passes it to the runtime, which marks the turn as headless when the value is absent or equals the value pinned in Task 8. Build the prompt policy with `createPromptPolicy({ overlay: AGY_OVERLAY_TEXT })`.
- [ ] **Step 4: Register the hooks**

```ts
registrations.push(
  await ctx.session.hook(
    "model.request",
    async (event) => {
      event.headers["x-opencode-session-id"] = event.sessionID
      event.headers["x-opencode-acp-kind"] = event.kind
    },
    { providerID: "antigravity-acp" },
  ),
)
registrations.push(
  await ctx.session.hook(
    "context",
    async (event) => {
      try {
        applyPromptPolicy(event.system, acpPromptPolicy)
      } catch (error) {
        onDiagnostic("warn", "ACP prompt policy failed; using the untrimmed prompt", {
          error: String(error),
        })
      }
    },
    { providerID: "antigravity-acp" },
  ),
)
```

The context hook must never throw: a failed trim degrades to the untrimmed prompt with a warning.

- [ ] **Step 5: Wire the credential seam**

Build the `CredentialSource` port from the agy account state and call `describe()` once per process. Use its result only for a debug diagnostic that names the active account label; no credential value is logged or persisted. This keeps the multi-account seam in the code without changing the current single-account behaviour.

- [ ] **Step 6: Handle session deletion and cleanup**

Extend the existing event subscription so that both `session.deleted` and `session.archived` call `acpRuntime.forgetSession(event.data.sessionID)` and `acpForms.cancelAll(event.data.sessionID)`. In `cleanup`, call `acpForms.cancelAll` for every known session before disposing the runtime.

- [ ] **Step 7: Run the wiring test to verify it passes**

```bash
npx vitest run src/v2.test.ts
```

Expected: PASS.

- [ ] **Step 8: Update the documentation**

- `README.md`: add the `acp_mcp_include` and `acp_mcp_exclude` rows to the configuration table, change the documented default of `acp_mcp_scope` to `managed`, and replace the sentence claiming that the ACP permission answer never grants execution with the bridge behaviour and the `default` mode policy.
- `CHANGELOG.md`: add an entry for the persistent sessions, the permission bridge, the MCP mirror, the thinking frames, the question bridge, the prompt policy, the new configuration keys, and the corrected permission semantics.
- `docs/ARCHITECTURE.md`: describe the runtime and port split, the session lifecycle, the MCP mirror, the permission bridge, the question bridge, and the prompt policy.
- `docs/ACP-AGENTS-OVERLAY.md`: publish the agy overlay text from `src/plugin/acp/agy-overlay.ts`, the tool differences, the question behaviour, the headless behaviour, and the SDD routing rule.

- [ ] **Step 9: Run the documentation drift gate and the full pipeline**

```bash
python3 scripts/doc_drift_check.py
python3 scripts/verify_pipeline.py --fast
```

Expected: both exit 0.

- [ ] **Step 10: Commit the wiring and the documentation**

```bash
git add src/v2.ts src/v2.test.ts README.md CHANGELOG.md docs/ARCHITECTURE.md \
        docs/ACP-AGENTS-OVERLAY.md docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md
git commit -m "feat(acp): wire the ACP host adapters and document the integration"
```

### Task 12: Live end-to-end verification of the acceptance criteria

**Files:**
- Create: `script/test-acp-integration.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: the built plugin (`npm run build`), the OpenCode CLI, the local `agy` binary, and a logged-in agy account.
- Produces: `npm run test:e2e:acp`, a script that exercises the acceptance criteria against an isolated OpenCode and writes its observations to a log.

- [ ] **Step 1: Write the harness skeleton**

Create `script/test-acp-integration.mjs` modelled on `script/test-opencode-v2.mjs`:

- create a temporary directory with `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_STATE_HOME` inside it, plus a temporary workspace;
- write an `antigravity.json` into the OpenCode config directory with `agy_path`, `acp_min_version`, `acp_mcp_scope: "managed"`, and `acp_permission_fallback: "deny"`;
- install the plugin through the loader package pattern used by `script/test-opencode-v2.mjs`;
- start `opencode serve` with the isolated environment, wait for the server to answer, and fail the run if it does not;
- stop the server and remove the temporary directory in a `finally` block.

The script must never touch the user's real OpenCode configuration, and it must never write to the real `~/.local/share/opencode/antigravity-acp`.

- [ ] **Step 2: Implement the session and aux isolation checks**

Against the running server:

- create a session, send two prompts, and assert that the agy session id logged by the plugin is identical for both turns;
- request a title for the same session and assert that the logged agy session id differs from the primary one;
- delete the session and assert that the persisted record under `acp/session/<sessionID>` is gone from the isolated data directory.

- [ ] **Step 3: Implement the restart check**

Stop the server, start it again with the same isolated data directory, send one more prompt to the same OpenCode session, and assert that the plugin logged a `session/load` for the recorded agy session id.

- [ ] **Step 4: Implement the permission checks**

With a rule that allows `bash`, ask the model to run `echo acp-e2e-ok` and assert that the transcript contains the command output. With a rule that denies `bash`, ask the same and assert that the tool failed and the file or output is absent. With a rule that asks, assert that the run waits for a permission reply rather than failing immediately.

- [ ] **Step 5: Implement the question checks**

In an interactive session through the server API, ask the model to use `ask_question` with a single-select question, reply through the form API, and assert the turn completes with the selected value. Repeat with a multi-select question. In a headless `opencode run`, assert that the run ends with a numbered text question, that no form stays pending, and that the run terminates.

- [ ] **Step 6: Implement the thinking and MCP checks**

Assert that a turn that produces reasoning records a non-zero `tokens.reasoning` in the step finish event and that the reasoning part is not present in the next outgoing prompt. Assert that an enabled MCP server can be called through `call_mcp_tool` and that `acp_mcp_exclude` removes it from the mirrored set.

- [ ] **Step 7: Register the script and run it**

Add to `package.json`:

```json
"test:e2e:acp": "node script/test-acp-integration.mjs"
```

Then run:

```bash
npm run build
npm run test:e2e:acp > /tmp/opencode/acp-e2e.log 2>&1; echo "exit=$?"
```

Expected: `exit=0` with every scenario reported as passed. If a scenario cannot run because the agy account is unavailable, report it as `NOT PERFORMED` with the exact blocker instead of passing it.

- [ ] **Step 8: Run the full verification pipeline**

```bash
python3 scripts/verify_pipeline.py
```

Expected: exit 0.

- [ ] **Step 9: Commit the end-to-end harness**

```bash
git add script/test-acp-integration.mjs package.json
git commit -m "test(acp): add the live end-to-end integration harness"
```

---

## Appendix: evidence and probe references

| Fact | Source |
|------|--------|
| Permission response shape grants execution | `~/.local/state/opencode-report/agy-opencode-integration/probe-32-permission-shape.log` |
| Deny and cancelled block execution | `probe-33-permission-deny.log` |
| `auto` mode executes destructive commands without a request | `probe-30-mode-permissions.log`, `probe-31-destructive.log` |
| `session/set_config_option` uses `configId` and has no scoped permission grant | `probe-29b-modes.log`, `docs/analysis/2026-12-15-acp-tool-execution-spike.md` |
| MCP stdio environment uses `{ name, value }` entries | `probe-34-mcp-env-shape.log` |
| MCP per session and `session/load` with servers | `probe-16-mcp-sessions.log` |
| Elicitation capability and answer semantics | `probe-23-elicit-cap.log`, `probe-24-elicit-accept.log`, `probe-25-elicit-cancel-multi.log`, `probe-26-elicit-multi-accept.log` |
| OpenCode form API and headless auto-cancel | `probe-27-opencode-form-create.log`, `probe-27-opencode-form-headless-cancel.log` |
| Mutable system parts in the context hook | `probe-28-context-shape.log` |
| Full prompt overhead of about 19.6k input tokens per turn | `docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md` section 9 |

