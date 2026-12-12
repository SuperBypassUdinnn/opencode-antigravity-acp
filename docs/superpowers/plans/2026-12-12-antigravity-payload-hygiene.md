# Antigravity Payload Hygiene Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce the non-native payload signals the plugin sends to Google (client fingerprints in tool text and contents, oversized hybrid system prompt, divergent envelope shapes) without changing tool routing, thinking-signature behavior, or default agent behavior.

**Architecture:** Three opt-in-gated changes layered on the existing request pipeline: (1) extend `sanitizeCompetingClientFingerprints` from `systemInstruction`-only to tool descriptions and contents text; (2) an optional compact system-prompt rebuild that keeps the Antigravity identity and truncates the OpenCode manual; (3) an optional native envelope shape (`requestId`, negative-int64 `sessionId`, one functionDeclaration per tool object). The `labels` block is explicitly out of scope.

**Tech Stack:** TypeScript (strict), Vitest 3, no new dependencies.

**Spec:** `docs/analysis/2026-12-12-account-verification-tos-risk.md` sections 5.4 and 5.5, and the deferred "payload hygiene" scope recorded during the grill session. Prerequisite: the enforcement-hardening plan (`2026-12-12-antigravity-enforcement-hardening.md`) lands first; Task 3 here consumes its `accountKey` work.

## Global Constraints

- Same style rules as the enforcement plan: strict TypeScript, no `as any`/`@ts-ignore`, no semicolons, double quotes, 2-space, `import type`, extensionless relative imports.
- Tool NAMES are never rewritten on the wire: renaming breaks model-to-tool routing. The sanitizer touches prose (descriptions, contents text) only.
- Parts with `thought === true` (Gemini-style thinking, carrying `thoughtSignature`) are never mutated by the sanitizer.
- New config keys registered in `AntigravityConfigSchema` + `DEFAULT_CONFIG` in `src/plugin/config/schema.ts` and asserted in `src/plugin/config/schema.test.ts`:
  - `sanitize_payload_scope`: enum `"system" | "all"`, default `"all"`.
  - `compact_system_prompt`: boolean, default `false`.
  - `compact_system_prompt_chars`: number (min 1000, max 100000), default `8000`.
  - `native_envelope`: boolean, default `false`.
- With every flag at its default, the outbound body must remain byte-identical to today's behavior except for the prose sanitization enabled by `sanitize_payload_scope: "all"` (which only rewrites the six known competing-client patterns outside `systemInstruction`).
- `labels` is not implemented: native `model_enum` values (for example `MODEL_PLACEHOLDER_M298`) are internal Google placeholders whose mapping is unknown; a wrong value is worse than an absent field.
- Version target 2.3.0 (follows the enforcement plan's 2.2.0). Four commits, one per task.

## Review Focus

- Tool routing must never break: a renamed or missing tool name means the model calls a tool the harness does not know. Test: Task 1, "leaves tool names byte-identical".
- Thinking-signature validation must never fail because the sanitizer mutated a thought part. Test: Task 1, "leaves thought parts untouched".
- The compact prompt must always keep the Antigravity identity as the first text and must truncate at a deterministic boundary; a prompt that loses the identity or ends mid-sentence with no marker fails silently for the model. Test: Task 2, "keeps the identity and marks the truncation".
- The native envelope must be deterministic per conversation and per account: same conversation + same account -> same sessionId and a monotonically increasing step; different account -> different sessionId (consumes `accountKey` from the enforcement plan Task 3). Test: Task 3.
- Every flag off must reproduce today's bytes; the existing `prompt-sanitizer.test.ts` test that pins `contents[]`/`tools[]` byte-identity must be updated intentionally, not deleted. Test: Task 1, "defaults: scope all sanitizes prose; names still untouched".

---

### Task 1: Sanitizer scope extension

**Files:**
- Modify: `src/plugin/request.ts:897-942` (`sanitizeCompetingClientFingerprints`)
- Modify: `src/plugin/config/schema.ts` (add `sanitize_payload_scope`)
- Modify: `src/plugin.ts` (~2462 call site: pass `sanitizePayloadScope: config.sanitize_payload_scope`)
- Test: `src/plugin/prompt-sanitizer.test.ts`, `src/plugin/config/schema.test.ts`

**Interfaces:**
- Consumes: `COMPETING_CLIENT_PATTERNS` (unchanged, six families).
- Produces: `PrepareRequestOptions.sanitizePayloadScope?: "system" | "all"`; `sanitizeCompetingClientFingerprints(bodyText, scope = "system")`.

- [ ] **Step 1: Write the failing tests in `src/plugin/prompt-sanitizer.test.ts`**

```ts
it("sanitizes tool descriptions when scope is all", () => {
  // tools: [{ functionDeclarations: [{ name: "bash", description: "Uses ~/.config/opencode harness rules. tools.opencode.read too." }] }]
  // scope "all": description becomes "Uses ~/.config/opencode harness rules. tools.read too."
  // expect: name "bash" unchanged; description no longer contains "tools.opencode"
})

it("leaves tool names byte-identical", () => {
  // tool named "tools.opencode.read" (adversarial) stays exactly that
  // expect: name unchanged under scope "all"
})

it("sanitizes contents text but leaves thought parts untouched", () => {
  // contents: [{ role: "user", parts: [{ text: "run tools.opencode.session_move" }] },
  //            { role: "model", parts: [{ thought: true, text: "tools.opencode.read", thoughtSignature: "sig" }] }]
  // scope "all": user text -> "run tools.session_move"; thought text unchanged
})

it("scope system keeps contents and tools byte-identical (legacy default of the old test)", () => {
  // the existing "sanitizes string-typed systemInstruction and leaves contents[] and tools[] byte-identical"
  // test moves under a scope "system" case; "all" is the new schema default
})
```

Update the schema default assertion in `src/plugin/config/schema.test.ts`: `sanitize_payload_scope: "all"`.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/plugin/prompt-sanitizer.test.ts`
Expected: FAIL (sanitizer visits only `systemInstruction` today).

- [ ] **Step 3: Implement**

- `sanitizeCompetingClientFingerprints(bodyText: string, scope: "system" | "all" = "system")`. Keep the early return when the body lacks `"systemInstruction"` only for scope `"system"`; scope `"all"` proceeds when the body contains `"tools"` or `"contents"` too.
- Extend `visit` with a second walker for scope `"all"`:
  - `tools[]` (top-level and under `request`): for every `functionDeclarations[]` entry, sanitize `description` (string) only. Never touch `name`, `parameters`.
  - `contents[]` (top-level and under `request`): for every `parts[]` entry, if `part.thought === true`, skip; else sanitize `part.text`.
- Thread `scope` from `PrepareRequestOptions.sanitizePayloadScope` through the call at `src/plugin.ts` (~1762 is inside `prepareAntigravityRequest`; the scope travels via the existing `options` parameter).
- Schema: `sanitize_payload_scope: z.enum(["system", "all"]).default("all")` + `DEFAULT_CONFIG` + docstring.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run src/plugin/prompt-sanitizer.test.ts src/plugin/config/schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/request.ts src/plugin/config/schema.ts src/plugin/config/schema.test.ts src/plugin.ts src/plugin/prompt-sanitizer.test.ts
git commit -m "feat(plugin): extend competing-client sanitizer to tools and contents prose"
```

---

### Task 2: Compact system prompt

**Files:**
- Modify: `src/plugin/request.ts` (new exported helper + call after `prependAntigravitySystemInstruction`, ~1733-1736)
- Modify: `src/plugin/config/schema.ts` (`compact_system_prompt`, `compact_system_prompt_chars`)
- Modify: `src/plugin.ts` (~2462: pass both options)
- Test: `src/plugin/request.test.ts`, `src/plugin/config/schema.test.ts`

**Interfaces:**
- Consumes: `ANTIGRAVITY_SYSTEM_INSTRUCTION` (`src/constants.ts:281`).
- Produces: `compactSystemInstruction(requestPayload: Record<string, unknown>, maxChars: number): void` in `src/plugin/request.ts` — rebuilds `requestPayload.systemInstruction.parts` as exactly two parts: `[identity, truncatedRest]`, where `identity.text === ANTIGRAVITY_SYSTEM_INSTRUCTION` and `truncatedRest` is the concatenation of every other part's text (identity prefix stripped from the former first part) truncated to `maxChars` at the last newline, with `"\n\n[... truncated ...]"` appended when truncation happened.
- Produces: `PrepareRequestOptions.compactSystemPrompt?: boolean`, `PrepareRequestOptions.compactSystemPromptChars?: number`.

- [ ] **Step 1: Write the failing tests in `src/plugin/request.test.ts`**

```ts
it("keeps the identity and marks the truncation", () => {
  // build a request whose systemInstruction.parts[0].text = ANTIGRAVITY_SYSTEM_INSTRUCTION + "\n\n" + "A".repeat(20000)
  // compactSystemInstruction(payload, 8000)
  // expect: parts.length === 2
  // expect: parts[0].text === ANTIGRAVITY_SYSTEM_INSTRUCTION
  // expect: parts[1].text.length <= 8000 + marker length
  // expect: parts[1].text.endsWith("[... truncated ...]")
})

it("is a no-op when the prompt already fits", () => {
  // short prompt -> parts unchanged, no marker
})
```

Add schema assertions: `compact_system_prompt` false, `compact_system_prompt_chars` 8000.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/plugin/request.test.ts -t "compact"`
Expected: FAIL (helper does not exist).

- [ ] **Step 3: Implement**

- Add `compactSystemInstruction` in `src/plugin/request.ts` per the Produces contract above. Strip the `ANTIGRAVITY_SYSTEM_INSTRUCTION` prefix from the former first part before joining; skip parts that are not plain text.
- In `prepareAntigravityRequest`, call it immediately after `prependAntigravitySystemInstruction(requestPayload)` (~line 1734) when `options?.compactSystemPrompt === true`, passing `options?.compactSystemPromptChars ?? 8000`.
- Thread the two options from `src/plugin.ts` (~2462): `compactSystemPrompt: config.compact_system_prompt`, `compactSystemPromptChars: config.compact_system_prompt_chars`.
- Schema: add both keys with defaults and docstrings ("compact_system_prompt: rebuild the upstream system prompt as identity + a truncated instruction block; opt-in because it changes what the model reads").

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run src/plugin/request.test.ts src/plugin/config/schema.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/request.ts src/plugin/config/schema.ts src/plugin/config/schema.test.ts src/plugin.ts src/plugin/request.test.ts
git commit -m "feat(plugin): optional compact system prompt with preserved identity"
```

---

### Task 3: Native envelope shape

**Files:**
- Modify: `src/plugin/request.ts` (`toWireSessionId` sibling, `requestId` at ~1746, sessionId at ~1752)
- Modify: `src/plugin/transform/gemini.ts:553-563` (tool shape in `wrapToolsAsFunctionDeclarations`)
- Modify: `src/plugin/config/schema.ts` (`native_envelope`), `src/plugin.ts` (~2462 options threading)
- Test: `src/plugin/request.test.ts`, `src/plugin/transform/gemini.test.ts` (create if absent), `src/plugin/config/schema.test.ts`

**Interfaces:**
- Consumes: `signatureSessionKey` (already account-scoped after the enforcement plan Task 3), `PLUGIN_SESSION_ID`.
- Produces:
  - `toNativeWireSessionId(signatureSessionKey: string): string` — deterministic negative int64 string: take 15 bytes of sha256(key) as BigInt, force the sign bit, return `String(bigint)`.
  - `buildNativeRequestId(requestType: "agent", clientInstanceId: string, trajectoryId: string, step: number): string` — `` `${requestType}/${clientInstanceId}/${Date.now()}/${trajectoryId}/${step}` ``.
  - Per-conversation step counter: `Map<signatureSessionKey, number>` in `src/plugin/request.ts`, incremented once per prepared request when `native_envelope` is on.
  - `PrepareRequestOptions.nativeEnvelope?: boolean`.

- [ ] **Step 1: Write the failing tests**

In `src/plugin/request.test.ts`:

```ts
it("native envelope: emits a negative int64 sessionId and an agent/<...> requestId", () => {
  // options.nativeEnvelope = true, two prepares with the same signatureSessionKey inputs
  // expect: body.request.sessionId matches /^-\d+$/
  // expect: wrappedBody.requestId matches /^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/\d+$/
  // expect: second call's step index is the first call's + 1
})

it("native envelope: one functionDeclaration per object", () => {
  // gemini path, three tools, options.nativeEnvelope = true
  // expect: body.request.tools has three objects, each with exactly one declaration
})
```

Default-off test: with `nativeEnvelope` unset, `sessionId` stays the RFC 4122 UUID and `requestId` stays `agent-<uuid>`.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run src/plugin/request.test.ts -t "native envelope"`
Expected: FAIL.

- [ ] **Step 3: Implement**

- `toNativeWireSessionId` next to `toWireSessionId` (same sha256 input, different encoding). Select between them at the sessionId assignment (~1752) based on the option.
- `clientInstanceId`: derive once per process from `PLUGIN_SESSION_ID` as a UUID-shaped string (sha256 -> 8-4-4-4-12 hex); `trajectoryId`: sha256(signatureSessionKey) -> same UUID shape. `step`: process-local counter map keyed by `signatureSessionKey`, starting at 1.
- `requestId` assignment (~1746): when the option is on, use `buildNativeRequestId("agent", clientInstanceId, trajectoryId, step)`; else keep `agent-` + `crypto.randomUUID()`.
- `wrapToolsAsFunctionDeclarations`: add an options param `oneDeclarationPerObject?: boolean`; when true, `finalTools = functionDeclarations.map(decl => ({ functionDeclarations: [decl] }))` followed by `passthroughTools`. Thread the flag from `applyGeminiTransforms` <- `prepareAntigravityRequest` options.
- Schema: `native_envelope: z.boolean().default(false)` + docstring ("experimental; aligns requestId/sessionId/tool shape with the native Antigravity client").

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run src/plugin/request.test.ts src/plugin/transform`
Expected: PASS, including the default-off tests.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/request.ts src/plugin/transform/gemini.ts src/plugin/config/schema.ts src/plugin/config/schema.test.ts src/plugin.ts src/plugin/request.test.ts src/plugin/transform
git commit -m "feat(plugin): optional native-shaped envelope for antigravity requests"
```

---

### Task 4: Docs, release, full verification

**Files:**
- Modify: `package.json` (2.2.0 -> 2.3.0), `CHANGELOG.md`, `docs/ARCHITECTURE.md` ("Client Identity on the Wire" + payload sections), `docs/ANTIGRAVITY_API_SPEC.md` (envelope notes)

- [ ] **Step 1: Document the three opt-in surfaces**

For each of `sanitize_payload_scope`, `compact_system_prompt`, `native_envelope`: what it changes, the default, and the known limits (labels omitted; `model_enum` unknown; tool names never rewritten).

- [ ] **Step 2: Bump version and CHANGELOG**

`package.json` 2.3.0; CHANGELOG entry at top.

- [ ] **Step 3: Full verification**

Run: `npm run typecheck && npm test`
Expected: exit 0.

Run: `python3 scripts/verify_pipeline.py`
Expected: exit 0.

- [ ] **Step 4: Commit**

```bash
git add package.json package-lock.json CHANGELOG.md docs/ARCHITECTURE.md docs/ANTIGRAVITY_API_SPEC.md
git commit -m "chore(release): 2.3.0 payload hygiene"
```

---

## Notes for executors

- Branch: run AFTER the enforcement plan. Create `feat/payload-hygiene` from `feat/enforcement-hardening` before the first commit of this plan (the two plans are stacked because Task 3 consumes `accountKey`). The repository has remotes (`origin`, `upstream`): never push and never open a PR.
- Execution order: enforcement plan first, then this plan. Task 3 depends on `accountKey` existing in `signatureSessionKey`; without it, native session IDs would not be per-account.
- Everything in this plan reduces non-native signals; none of it is expected to fix an existing `TOS_VIOLATION` (see analysis doc section 5.9). Keep that expectation out of CHANGELOG wording.
