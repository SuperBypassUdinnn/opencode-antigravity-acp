# deid Phase 1 (ACP Middleware + agy Hooks Adapter, partial mode) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship deid on `antigravity-acp/*` models in `partial` mode: an ACP middleware that masks outbound prompts and restores inbound display output, plus an agy hooks adapter (plugin bundle + shim) that restores tool arguments and masks tool results inside agy.

**Architecture:** The host-free deid engine (vault, transform, secrets, secret-state) is vendored into `src/plugin/deid/` as the neutral core. Three adapters consume it: the ACP middleware (`outbound.ts` before `sessionMap.planTurn`, `inbound.ts` at `AcpConnection.emitUpdate`), the agy hooks adapter (a provisioned plugin bundle whose shim is the same compiled core, executed per hook invocation), and the existing OpenCode deid plugin (unchanged, outside this repo). Canonical (masked) state exists only on the agy side; restored text exists only in host display paths and is re-masked on the next outbound turn.

**Tech Stack:** TypeScript (repo's existing strict tsc setup; the shim is compiled by the existing build via `rewriteRelativeImportExtensions`, no bundler, no new dependencies), Vitest 3, agy 1.6.3 plugin hooks (`PreToolUse`/`PostToolUse`), zod v4 config registry.

**Spec:** `docs/superpowers/specs/2026-12-25-agy-neutral-plugin-contract-design.md` (sections 4-10, 8, and the phase-1 acceptance run); spike evidence in `docs/analysis/2026-12-25-agy-hooks-plugin-spike.md`.

## Global Constraints

- No new npm dependencies, and no bundler: the shim entry is plain TS compiled by `npm run build` (`rewriteRelativeImportExtensions` is already set in `tsconfig.build.json`), so `dist/src/plugin/deid/shim.js` runs under `node` directly.
- Vault access is read-only from this plugin: never write `vault.json`; the shim persists newly allocated secret shapes only as append-only records in its own state file, and the host merges shim state files first-entry-wins (spec section 6, owner decision).
- Diagnostics, heartbeat, and state files never contain prompt bodies, tool arguments, tool results, or vault contents (spec section 7). The shim persists counters and health signals only.
- `acp_deid_integration` (boolean, default `true`) and `acp_deid_mode` (`partial` | `strict`, default `partial`) are the only new settings keys. Selecting `strict` in phase 1 fails deid activation with an explicit diagnostic (strict is delivered in phase 2; never silently degrade to partial).
- Masking runs before fingerprint computation: the outbound transform happens before `sessionMap.planTurn`, so session-map fingerprints are canonical (spec section 5).
- Failure semantics (spec section 7): `transformOutbound` failure fails the turn before any bytes reach agy; `transformInbound` failure degrades to masked display (restored text is never fabricated); an unreadable vault fails the turn; capability-gate failure fails activation with an explicit diagnostic.
- The 2026-12-25 tool-exposure boundary is untouched: no OpenCode tool definitions are forwarded to agy, no model proxy, agy keeps its own loop (Section 7.1 of `docs/superpowers/specs/2026-12-20-agy-only-implementation-design.md`).
- Repo code style: strict TS, no `as any`/`@ts-ignore`, double quotes, no semicolons, 2-space, named exports, extensionless relative imports, kebab-case file names; every new file carries the architecture header trio (`Purpose`, `Data & Logic Flow`, `Key Components`) within its first 300 characters.
- knip is blocking in CI: vendored core files keep only exports the repo references; delete dead exports rather than suppressing.
- Doc co-evolution: every task that stages `src/**` changes also stages the matching hunks in `docs/ARCHITECTURE.md` or `docs/SETTINGS.md` / `docs/COMPATIBILITY.md` (doc drift gate fails otherwise).
- Commits are plain-text Conventional Commits; the pre-commit hook runs the fast pipeline. E2E claims follow `docs/VERIFICATION.md`: a check that cannot run reports NOT PERFORMED with its blocker.

## Review Focus

The five failure modes most likely to bite a user, each pinned by a test in its owning task:

1. A placeholder value split across two `agent_message_chunk` deltas displays as a raw placeholder instead of the restored value. Test in Task 4: the chunk restorer holds back a trailing partial marker and completes the restore on the next push or flush.
2. Restored real values stored in the host transcript re-enter agy on the next turn. Tests in Tasks 3 and 7: contents containing restored values are masked again before `planTurn`, and the resulting fingerprints match the canonical ones already stored in the session map.
3. The shim crashes, times out, or emits malformed JSON (agy hooks are fail-open, verified live). Test in Task 5: heartbeat counters advance only for handled events; the residual fail-open result path is asserted and documented, and Task 8 surfaces a stale heartbeat in doctor.
4. The vault becomes unreadable or corrupt mid-session. Test in Task 3: the outbound transform throws and the turn fails before dispatch; no plaintext leaves the host.
5. The model echoes a placeholder inside nested MCP `Arguments`. Test in Task 5: restore replaces the whole top-level arguments object (shallow-merge rule, spike G2) or denies with the unmatched shape in the reason; a partial merge never happens.

---

## File Structure

```
src/plugin/deid/
  contract.ts        (new)  Neutral capability and decision types (host-free)
  vault.ts           (new)  Vendored from the OpenCode deid plugin, trimmed to read-path exports
  transform.ts       (new)  Vendored DeidEngine (buildEngine, pseudonymize/restore)
  secrets.ts         (new)  Vendored secret span detection and prefix compilation
  secret-state.ts    (new)  Vendored append-only secret shape store
  engine-host.ts     (new)  Vault detection + host engine lifecycle + shim-state merge
  outbound.ts        (new)  transformOutbound over ACP contents and system prompt
  inbound.ts         (new)  transformInbound over AcpUpdate display fields + chunk restorer
  shim-core.ts       (new)  Pure PreToolUse/PostToolUse decisions + heartbeat records
  shim.ts            (new)  Executable shim entry (stdin JSON in, decision JSON out)
  provision.ts       (new)  agy plugin bundle writer under a persistent gemini root
  activation.ts      (new)  Config evaluation, capability gate, stack assembly glue
src/plugin/acp/runtime.ts             (modify) Outbound masking point before planTurn
src/plugin/acp/connection.ts          (modify) Inbound transform at emitUpdate
src/plugin/profiles/runtime-manager.ts (modify) Activation + injection in createStack
src/plugin/config/registry.ts         (modify) Two new keys (mirror acp_tool_narration's shape)
src/plugin/doctor.ts                  (modify) deid section in collectDoctorReport
script/test-acp-engine.ts             (modify) Live `deid` check (owner-driven)
docs/ARCHITECTURE.md / docs/SETTINGS.md / docs/COMPATIBILITY.md (modify per task)
```

Vendored-file provenance: each vendored file starts with a header line `// Vendored from the OpenCode deid plugin (~/.config/opencode/plugins/deid), trimmed to the read path; keep in sync when the upstream engine changes.` followed by the standard trio.

Branch: `feat/deid-phase1`, created in Task 1's first edit batch.

### Task 1: Vendor the neutral deid core and contract types

**Files:**
- Create: `src/plugin/deid/contract.ts`, `src/plugin/deid/vault.ts`, `src/plugin/deid/transform.ts`, `src/plugin/deid/secrets.ts`, `src/plugin/deid/secret-state.ts`
- Test: `src/plugin/deid/transform.test.ts`, `src/plugin/deid/secret-state.test.ts`
- Modify: `docs/ARCHITECTURE.md` (new module row), `docs/COMPATIBILITY.md` (deid row becomes hybrid classification)

**Interfaces:**
- Consumes: nothing (host-free leaf module).
- Produces: `DeidEngine` (`pseudonymize(text: string): string`, `restore(text: string, canonical?: boolean): string`, `restoreShape(shape: string, canonical?: boolean): string`, `hasUnknownTokens(text: string): boolean`), `buildEngine(maps, extraPatterns, secretIgnores, secretPrefixes, ephemeral?)`, `loadVault()`, `buildMaps(vault)`, `DeidVaultError`, `vaultPath()` (honors `DEID_VAULT_PATH`, default `~/.local/state/opencode-deid/vault.json`), `placeholderFor(value, taken)`, `PLACEHOLDER_RE`, `findSecretSpans(text, prefixes)`, `compileSecretPrefixes`, `compileSecretIgnores`, `appendSecretShape(file, entry)`, `loadSecretShapes(file)`, `secretStatePath(vaultPath)`, and `src/plugin/deid/contract.ts` types `DeidCapabilities { outboundMask; inboundDisplay; toolArgRestore; toolResultMask? }`.

- [ ] **Step 1: Create branch and vendored files**

`git checkout -b feat/deid-phase1`. Copy the four core files from the OpenCode deid plugin (`vault.ts`, `transform.ts`, `secrets.ts`, `secret-state.ts`), add the provenance header line plus the standard trio, and trim exports to the read path: keep everything `buildEngine`, `loadVault`, `buildMaps`, and the shim need; drop vault-write/initialization exports (`assignTokens`, `assignPlaceholders`, `seedEnvironment`, `saveVault`) because this plugin never writes the vault. Write `contract.ts` with the `DeidCapabilities` interface only (phase 2 adds the neutral call/result types).

- [ ] **Step 2: Write the failing engine tests**

Port the load-bearing behavior tests from the upstream suite (fresh assertions, upstream file untouched):

```ts
// src/plugin/deid/transform.test.ts (key cases)
it("pseudonymizes vault values case-insensitively and is idempotent on its own output")
it("restores placeholders and tokens, preferring recorded variants unless canonical")
it("allocates stable ephemeral shapes for detected secrets via onNewShape and seeds initial entries first-entry-wins")
it("hasUnknownTokens is false for known shapes and true for unknown well-formed shapes")
```

- [ ] **Step 3: Run tests to verify they pass**

Run: `npx vitest run src/plugin/deid/transform.test.ts src/plugin/deid/secret-state.test.ts`
Expected: PASS (vendored code is proven; the tests pin the vendored copy).

- [ ] **Step 4: Typecheck and dead-code gate**

Run: `npm run typecheck && npx knip .` (knip via the pipeline command `python3 scripts/verify_pipeline.py --fast --no-cache` is acceptable).
Expected: no errors; no knip findings for the new files.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/deid/ docs/ARCHITECTURE.md docs/COMPATIBILITY.md
git commit -m "feat(deid): vendor the neutral deid core and contract types"
```

### Task 2: Settings keys acp_deid_integration and acp_deid_mode

**Files:**
- Modify: `src/plugin/config/registry.ts` (schemas + entries; mirror exactly how `acp_tool_narration` is declared: same file for its zod schema, same `channel`/`applies`/`scope`/`status`/`since` values, `since: "1.6.3"`)
- Test: `src/plugin/config/registry.test.ts` (add cases; follow existing patterns)
- Modify: `docs/SETTINGS.md` (two rows), `docs/ARCHITECTURE.md` (one line in the settings section if key lists live there)

**Interfaces:**
- Consumes: nothing.
- Produces: config keys readable through the existing registry/loader: `acp_deid_integration: boolean` (default `true`), `acp_deid_mode: "partial" | "strict"` (default `"partial"`). Task 7 reads them via the same accessor pattern Task 7 finds for `acp_tool_narration`.

- [ ] **Step 1: Write the failing registry tests**

```ts
it("defaults acp_deid_integration to true and acp_deid_mode to partial")
it("rejects acp_deid_mode values outside partial|strict")
it("accepts explicit acp_deid_integration=false and acp_deid_mode=strict")
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/config/registry.test.ts`
Expected: FAIL (keys unknown).

- [ ] **Step 3: Register both keys**

Add the two zod schemas and registry entries next to `acp_tool_narration`, with descriptions that state: integration auto-activates when a deid vault is detected; `strict` requires the phase-2 delivery and currently fails activation with an explicit diagnostic; the hooks adapter requires a persistent gemini root (managed default or custom `acp_gemini_dir`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/config/registry.test.ts && python3 scripts/verify_pipeline.py --fast --no-cache`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/plugin/config/registry.ts src/plugin/config/registry.test.ts docs/SETTINGS.md docs/ARCHITECTURE.md
git commit -m "feat(config): add acp_deid_integration and acp_deid_mode settings"
```

### Task 3: Host engine lifecycle and outbound transform

**Files:**
- Create: `src/plugin/deid/engine-host.ts`, `src/plugin/deid/outbound.ts`
- Test: `src/plugin/deid/engine-host.test.ts`, `src/plugin/deid/outbound.test.ts`
- Modify: `docs/ARCHITECTURE.md` (middleware row)

**Interfaces:**
- Consumes: Task 1 exports.
- Produces:
  - `detectVault(override?: string): string | null` — returns the vault path when `DEID_VAULT_PATH` (or default) exists, else `null`.
  - `createHostEngine(opts: { vaultPath: string; hostStateFile: string; shimStateFiles: string[] }): DeidHostEngine` where `DeidHostEngine` = `{ engine(): DeidEngine; vaultPath: string; mergeShimStates(): void }`. `engine()` throws `DeidTurnError` when the vault is unreadable or maps cannot build; construction merges shim state files first-entry-wins and persists its own new shapes via `appendSecretShape` to `hostStateFile`; `mergeShimStates()` re-reads the shim state files and registers unseen shapes into the live engine (no throw on missing files).
  - `class DeidTurnError extends Error` — carries only the vault path and phase, never content.
  - `class DeidActivationError extends Error` — activation-phase failures (mode, shim resolution, gemini root, provisioning); also content-free. Both live in `engine-host.ts`.
  - `transformOutboundSystemPrompt(engine: DeidEngine, systemPrompt: string): string`
  - `transformOutboundContents(engine: DeidEngine, contents: GeminiContent[]): GeminiContent[]` — deep-walks every part's text-bearing string fields and replaces each with `engine.pseudonymize(s)`; returns the input reference untouched when nothing changed; throws `DeidTurnError` only when `engine()` itself failed (caller passes `hostEngine.engine()` so vault errors surface here).

- [ ] **Step 1: Write the failing engine-host tests**

```ts
it("detectVault returns null when no vault file exists and the path when it does")
it("createHostEngine merges shim state entries first-entry-wins into the engine")
it("engine() throws DeidTurnError naming the vault when the vault file is corrupt")
it("mergeShimStates registers a shape appended by a shim after construction (display restore works next turn)")
```

- [ ] **Step 2: Run to verify failure, then implement engine-host**

Run: `npx vitest run src/plugin/deid/engine-host.test.ts` (expect FAIL, then implement).

- [ ] **Step 3: Write the failing outbound tests**

Use a vault fixture with a known value `OPENSESH-TEST-VALUE-0001` and a placeholder mapping:

```ts
it("masks vault values and ephemeral secrets in message text and system prompt")
it("leaves content without matches reference-equal unchanged")
it("re-masks a restored value: text containing a placeholder's real value comes back placeholder-shaped (spec section 5 re-masking)")
it("throws DeidTurnError before returning any content when the engine's vault is unreadable (fail-closed)")
it("is idempotent: masking already-masked text returns equal text (outbound double-run with the OpenCode plugin, spec section 4.3)")
```

- [ ] **Step 4: Run to verify failure, then implement outbound.ts**

Run: `npx vitest run src/plugin/deid/outbound.test.ts` (expect FAIL, then implement the deep walk over `GeminiContent`; check `src/plugin/acp/ports.ts` for the exact shape).

- [ ] **Step 5: Run both files green, then commit**

Run: `npx vitest run src/plugin/deid/ && npm run typecheck`
Expected: PASS.

```bash
git add src/plugin/deid/engine-host.ts src/plugin/deid/engine-host.test.ts src/plugin/deid/outbound.ts src/plugin/deid/outbound.test.ts docs/ARCHITECTURE.md
git commit -m "feat(deid): host engine lifecycle and outbound masking for ACP turns"
```

### Task 4: Inbound transform and chunk restorer

**Files:**
- Create: `src/plugin/deid/inbound.ts`
- Test: `src/plugin/deid/inbound.test.ts`
- Modify: `docs/ARCHITECTURE.md` (middleware row gains inbound)

**Interfaces:**
- Consumes: Task 1 `DeidEngine` (`restore(s, true)` canonical form for display, per the OpenCode plugin's display-side convention); `AcpUpdate` arrives as a type-only import from `../acp/types` (runtime-neutral logic, host-free at runtime).
- Produces:
  - `transformInboundUpdate(engine: DeidEngine, update: AcpUpdate): AcpUpdate` — restores display fields only: `agent_message_chunk` / `agent_thought_chunk` text, and `tool_call` / `tool_call_update` display strings (`title`, `content` text blocks, `output`/`rawOutput` text). Never mutates the input object; returns the same reference when nothing changed. Throws nothing: internal errors degrade to the original (masked) update (spec section 7).
  - `createChunkRestorer(restoreText: (s: string) => string): { push(text: string): string; flush(): string }` — holds back a trailing segment that could be the start of a placeholder/token marker (max marker length bound) so a shape split across two deltas restores on the next push or flush.

- [ ] **Step 1: Write the failing tests**

```ts
it("restores placeholders in agent_message_chunk and agent_thought_chunk text (canonical case)")
it("restores tool_call title and tool_call_update rawOutput display text")
it("never touches non-display fields and returns the same reference when nothing matched")
it("buffers a placeholder split across two chunks: 'see §ab' + 'c123§ now' restores fully after flush")
it("returns the masked (original) update when restore throws (degrade, never fabricate)")
it("leaves permission-shaped server requests alone: only sessionUpdate payloads pass through")
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/plugin/deid/inbound.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement inbound.ts**

Restore uses `engine.restore(s, true)`. The restorer's hold-back bound is the longest marker opening (`<<` vs `§` plus a safe hex/token upper bound, mirroring `tokenShape` in `transform.ts`); flush emits the held text restored.

- [ ] **Step 4: Run tests and typecheck, then commit**

Run: `npx vitest run src/plugin/deid/inbound.test.ts && npm run typecheck`
Expected: PASS.

```bash
git add src/plugin/deid/inbound.ts src/plugin/deid/inbound.test.ts docs/ARCHITECTURE.md
git commit -m "feat(deid): inbound display restoration for ACP session updates"
```

### Task 5: Shim core, executable entry, and heartbeat

**Files:**
- Create: `src/plugin/deid/shim-core.ts`, `src/plugin/deid/shim.ts`
- Test: `src/plugin/deid/shim-core.test.ts`
- Modify: `docs/ARCHITECTURE.md` (hooks adapter row)

**Interfaces:**
- Consumes: Task 1 core; builds its own engine per invocation from `DEID_VAULT_PATH` (read-only) plus its own state file (`DEID_SHIM_STATE`, append-only via `appendSecretShape`, seeded via `loadSecretShapes`).
- Produces:
  - `handlePreToolUse(engine: DeidEngine, call: { name: string; args: Record<string, unknown> }): PreToolUseDecision` where `PreToolUseDecision` = `{ overwrite: Record<string, unknown> }` (deep-restored full arguments object; the shallow top-level merge in agy then applies it whole, spike G2) or `{ decision: "deny"; reason: string }`. Deny when any restored string still contains a well-formed unknown token (`engine.hasUnknownTokens`) or a placeholder-shaped value no entry can restore (loose shape, as `findUnrestorablePathToken` does upstream); the reason names the tool and the unmatched shape only.
  - `handlePostToolUse(engine: DeidEngine, result: string): { overwriteResult: string }` — whole-string `engine.pseudonymize(result)`; new shapes appended to the shim state file.
  - `recordHeartbeat(file: string, event: "pre" | "post" | "deny" | "error"): void` and `readHeartbeat(file: string): ShimHeartbeat | null` where `ShimHeartbeat` = `{ version: 1; lastEventAt: string; counts: { pre: number; post: number; deny: number; error: number } }` — counters only, never payloads.
  - `shim.ts`: argv `pre|post`; reads one stdin JSON payload; on `pre` extracts `toolCall.name`/`toolCall.args`, on `post` the `result` string; writes the decision JSON to stdout; wraps every failure as `recordHeartbeat(file, "error")` plus an empty-object decision (agy fail-open, documented residual); exits 0. Never writes payload content anywhere.

- [ ] **Step 1: Write the failing shim-core tests**

```ts
it("restores a placeholder nested inside MCP Arguments and returns the whole arguments object as overwrite")
it("denies with the unmatched shape in the reason when a token has no vault entry")
it("masks a PostToolUse result string and appends newly allocated shapes to the shim state file")
it("heartbeat counters advance only for handled events and the file never contains payload text")
it("a shim engine with an unreadable vault yields the empty decision (fail-open residual, documented)")
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/plugin/deid/shim-core.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement shim-core.ts and shim.ts**

`shim.ts` stays a thin executable: parse argv/stdin, dispatch to shim-core, print JSON. It must survive being spawned with cwd = the bundle dir (spike finding) and read everything from the baked env vars.

- [ ] **Step 4: Run tests, verify the compiled entry exists after build, then commit**

Run: `npx vitest run src/plugin/deid/shim-core.test.ts && npm run build && test -f dist/src/plugin/deid/shim.js && echo SHIM-BUILT`
Expected: PASS + `SHIM-BUILT`.

```bash
git add src/plugin/deid/shim-core.ts src/plugin/deid/shim.ts src/plugin/deid/shim-core.test.ts docs/ARCHITECTURE.md
git commit -m "feat(deid): agy hook shim with restore, mask, deny, and heartbeat"
```

### Task 6: Hooks bundle provisioning

**Files:**
- Create: `src/plugin/deid/provision.ts`
- Test: `src/plugin/deid/provision.test.ts`
- Modify: `docs/ARCHITECTURE.md` (hooks adapter row)

**Interfaces:**
- Consumes: Task 5's compiled `dist/src/plugin/deid/shim.js`.
- Produces:
  - `resolveShimJsPath(fromUrl: string): string` — walks up from `fromUrl`'s directory to the nearest `package.json`, returns `<pkgroot>/dist/src/plugin/deid/shim.js`; throws `DeidActivationError` when the file is absent (message: run `npm run build`).
  - `resolveGeminiRoot(opts: { profileHome: string; explicitGeminiDir: string; mcpScope: string }): string` — `explicitGeminiDir` when non-empty (custom), else `<profileHome>/.gemini` for the managed default; throws `DeidActivationError` for `isolated` (temporary per-connection root) and `inherit` (the user's own root) because a persistent bundle cannot be guaranteed there in phase 1.
  - `provisionHooksBundle(input: { geminiRoot: string; shimJsPath: string; vaultPath: string; dataDir: string }): { pluginDir: string; heartbeatPath: string }` — creates `<geminiRoot>/config/plugins/deid-adapter/` (mode 0700) and `<dataDir>/` (mode 0700, the shim's `DEID_SHIM_STATE`/`DEID_SHIM_HEARTBEAT` home, mirroring the spike's `antigravity-cli/plugin_data/deid-adapter` layout), writes `plugin.json` = `{ "name": "deid-adapter" }` and `hooks.json` exactly in the spike-verified shape:

```json
{
  "deid-adapter": {
    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "DEID_VAULT_PATH='<v>' DEID_SHIM_STATE='<s>' DEID_SHIM_HEARTBEAT='<h>' node '<shimJsPath>' pre", "timeout": 25 }] }],
    "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "DEID_VAULT_PATH='<v>' DEID_SHIM_STATE='<s>' DEID_SHIM_HEARTBEAT='<h>' node '<shimJsPath>' post", "timeout": 25 }] }]
  }
}
```

  Idempotent: rewriting over an existing bundle is a no-op difference. Paths are single-quoted for the `sh -c` inline-env form verified in the vault mini-spike.

- [ ] **Step 1: Write the failing tests**

```ts
it("writes plugin.json and hooks.json with baked absolute paths into the gemini plugin dir (0700)")
it("is idempotent: provisioning twice leaves identical files")
it("resolveShimJsPath throws DeidActivationError when dist/src/plugin/deid/shim.js is absent")
it("resolveGeminiRoot rejects isolated and inherit scopes with an explicit diagnostic")
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run src/plugin/deid/provision.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement provision.ts**

Tests pass a stub shim file path (tmp fixture); no test depends on a real build artifact.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run src/plugin/deid/provision.test.ts && npm run typecheck`
Expected: PASS.

```bash
git add src/plugin/deid/provision.ts src/plugin/deid/provision.test.ts docs/ARCHITECTURE.md
git commit -m "feat(deid): provision the agy hooks plugin bundle per persistent gemini root"
```

### Task 7: Wiring: activation, capability gate, runtime outbound, connection inbound

**Files:**
- Create: `src/plugin/deid/activation.ts`
- Test: `src/plugin/deid/activation.test.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts` (`createStack`), `src/plugin/acp/runtime.ts` (`establishAndDispatch`), `src/plugin/acp/connection.ts` (`emitUpdate`)
- Test (wiring): extend `src/plugin/acp/runtime.test.ts`, `src/plugin/acp/connection.test.ts`, `src/plugin/profiles/runtime-manager.test.ts`
- Modify: `docs/ARCHITECTURE.md` (data-flow paragraph), `docs/COMPATIBILITY.md` (final hybrid wording)

**Interfaces:**
- Consumes: Tasks 2-6 exports.
- Produces:
  - `createDeidActivation(opts: { integrationEnabled: boolean; mode: "partial" | "strict"; profileHome: string; explicitGeminiDir: string; mcpScope: string; hostStateFile: string }): DeidActivation | null` — returns `null` when integration is off or `detectVault` finds no vault; throws `DeidActivationError` when `mode` is `strict` (phase-2 diagnostic) or when `resolveShimJsPath` / `resolveGeminiRoot` / `provisionHooksBundle` fail (partial requires `toolArgRestore`; spec section 4.2 fail-closed). On success it has provisioned the bundle and built the host engine with `shimStateFiles: [<geminiRoot>/antigravity-cli/plugin_data/deid-adapter/state.jsonl]`.
  - `DeidActivation` = `{ transformOutbound(systemPrompt: string | undefined, contents: GeminiContent[]): { systemPrompt: string | undefined; contents: GeminiContent[] }; transformInbound(update: AcpUpdate): AcpUpdate; capabilities(): DeidCapabilities }` — names follow the spec's contract surface (section 4.1). `transformOutbound` calls `mergeShimStates()` first, returns inputs unchanged when the system prompt is undefined and contents have no matches.
  - Runtime injection point (exact): in `establishAndDispatch`, immediately after `const contents = filterReasoningParts(input.contents)` and before `this.sessionMap.planTurn(key, contents)`:

```ts
const deidTurn = this.deid
  ? this.deid.transformOutbound(input.systemPrompt, contents)
  : { systemPrompt: input.systemPrompt, contents }
```

    Every later use inside the function (`establishFreshSession`, `commitFresh`/`commitTurn` contents, `plan.promptBlocks` consumers) switches from `input.systemPrompt`/`contents` to `deidTurn.systemPrompt`/`deidTurn.contents`. An `engine()` throw propagates: the turn fails before `conn.prompt` (spec section 7).
  - Connection injection point (exact): optional constructor field `inboundTransform?: (update: AcpUpdate) => AcpUpdate` applied inside `emitUpdate` in a try/catch that logs a diagnostic and emits the original update on failure; the stack passes `activation.transformInbound` here. `subscribeUpdate` callers receive the transformed update, covering SSE-sourced and connection-synthetic updates (line ~552) with one choke point. Permission server requests (`session/request_permission`) do not pass through it (canonical values, spec section 5).
  - Stack assembly (exact): `createStack` calls `createDeidActivation` (reading the two config keys the same way `acp_tool_narration` is read there), passes `activation.transformInbound` into the transport/connection construction and `activation.transformOutbound` into the runtime options; aux turns flow through the same `establishAndDispatch` path, so they are masked by construction (aux sessions are tool-free; no bundle in `auxGeminiDir`).

- [ ] **Step 1: Write the failing activation tests**

```ts
it("returns null when integration is disabled or no vault is detected (no bundle written)")
it("throws the phase-2 diagnostic when mode is strict")
it("throws DeidActivationError when shim resolution or provisioning fails, and writes no partial bundle state that later reads as active")
it("returns an activation whose capabilities are outboundMask+inboundDisplay+toolArgRestore+toolResultMask true (partial set)")
```

- [ ] **Step 2: Run to verify failure, then implement activation.ts**

Run: `npx vitest run src/plugin/deid/activation.test.ts` (expect FAIL, then implement).

- [ ] **Step 3: Write the failing wiring tests**

```ts
// runtime.test.ts (fake-agy harness)
it("prompts agy with masked contents and computes session-map fingerprints from the masked text (canonical)")
it("fails the turn with a DeidTurnError when the vault is unreadable, dispatching nothing")
it("masks auxiliary turns through the same path")
// connection.test.ts
it("routes every emitted session update through inboundTransform, including synthetic tool_call_update")
it("emits the original update and a diagnostic when inboundTransform throws")
// runtime-manager.test.ts
it("injects the activation into the stack when a vault is detected and integration is on")
it("creates no middleware and writes no bundle when integration is off")
```

- [ ] **Step 4: Run to verify failure, then wire runtime.ts, connection.ts, runtime-manager.ts**

Run: `npx vitest run src/plugin/acp/runtime.test.ts src/plugin/acp/connection.test.ts src/plugin/profiles/runtime-manager.test.ts` (expect FAIL, then implement the three injection points).

- [ ] **Step 5: Full unit suite + typecheck, then commit**

Run: `npm test && npm run typecheck && python3 scripts/verify_pipeline.py --fast --no-cache`
Expected: PASS (1017+ tests; watch `src/release-invariants.test.ts` for any invariant the wiring touches and update the invariant text only if it now states something false).

```bash
git add src/plugin/deid/activation.ts src/plugin/deid/activation.test.ts src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts src/plugin/acp/connection.ts src/plugin/acp/connection.test.ts src/plugin/profiles/runtime-manager.ts src/plugin/profiles/runtime-manager.test.ts docs/ARCHITECTURE.md docs/COMPATIBILITY.md
git commit -m "feat(deid): wire ACP middleware and hooks adapter into the profile stack"
```

### Task 8: Doctor deid section

**Files:**
- Modify: `src/plugin/doctor.ts` (`collectDoctorReport`), `src/plugin/paths.ts` only if the host state file path needs a resolver there
- Test: `src/plugin/doctor.test.ts`
- Modify: `docs/ARCHITECTURE.md` (doctor row)

**Interfaces:**
- Consumes: Task 5 `readHeartbeat` and `ShimHeartbeat` (from `shim-core.ts`), the activation inputs (config keys, vault detection, gemini root resolution).
- Produces: `DoctorReport.deid: { integration: boolean; mode: "partial" | "strict"; active: boolean; vaultDetected: boolean; vaultReadable: boolean; hooks: { geminiRoot: string; provisioned: boolean; heartbeat: ShimHeartbeat | null }[]; diagnostics: string[] }` — `hooks` has one entry per profile with a persistent root; `heartbeat` is `null` when no shim has run yet; `diagnostics` carries activation failure reasons (mode strict, provisioning failure, unreadable vault). Content-free by Global Constraints.

- [ ] **Step 1: Write the failing tests**

```ts
it("reports deid inactive with vaultDetected false when no vault exists")
it("reports active partial with a provisioned hook entry per profile and the shim heartbeat counters")
it("surfaces a provisioning or mode failure in diagnostics without throwing")
```

- [ ] **Step 2: Run to verify failure, then implement**

Run: `npx vitest run src/plugin/doctor.test.ts` (expect FAIL, then implement; reuse the existing per-profile iteration already in `collectDoctorReport`).

- [ ] **Step 3: Run and commit**

Run: `npx vitest run src/plugin/doctor.test.ts && npm run typecheck`
Expected: PASS.

```bash
git add src/plugin/doctor.ts src/plugin/doctor.test.ts docs/ARCHITECTURE.md
git commit -m "feat(deid): report activation, capabilities, and hook heartbeat in doctor"
```

### Task 9: Live E2E `deid` check, docs finalization, full verification

**Files:**
- Modify: `script/test-acp-engine.ts` (new `deid` check), `docs/ARCHITECTURE.md`, `docs/SETTINGS.md` (if Task 2 left gaps), spec status line in `docs/superpowers/specs/2026-12-25-agy-neutral-plugin-contract-design.md` (Status: phase 1 implemented, partial mode)
- Test: the live check itself (owner-driven; unit/E2E-adjacent coverage already landed in Tasks 3-8)

**Interfaces:**
- Consumes: everything; the engine suite's existing live-check conventions (checks report PASS or NOT PERFORMED with the blocker; exit 1 only on a failed requested check).

- [ ] **Step 1: Implement the `deid` check**

Setup (per run, disposable): temp vault file with a canary value entry; temp gemini root; the plugin's provisioning writes the bundle into it; a mirrored mini-mcp-echo server (reuse the pattern from `script/test-acp-engine.ts`'s `mcp` check). Then one primary turn through the real `agy acp` child: "Call the echo tool with <canary>, then reply with exactly what the tool returned."

Assert all four acceptance observables (spec section 10):
1. Masked prompt reached agy: the model's canonical reply contains the placeholder shape and never the canary.
2. Restored tool call executed on real values: the echo server's log contains the canary (the shim restored it inside agy).
3. Tool result masked before the model saw it: same canonical reply quotes the placeholder for the tool output.
4. Display shows restored text while canonical stays masked: the engine-level update stream (post `inboundTransform`) carries the canary in the tool output display field, while no agy-bound payload after the first turn contains it (the next turn's outbound contents re-mask).

Report NOT PERFORMED with the exact blocker when `agy` is absent, no signed-in profile exists, or no vault can be created.

- [ ] **Step 2: Run the full verification pipeline**

Run: `python3 scripts/verify_pipeline.py` (full mode, no cache)
Expected: PASS.

- [ ] **Step 3: Run the live acceptance (owner-driven)**

Run: `npx tsx script/test-acp-engine.ts deid` with the live profile HOME wired as in `docs/ARCHITECTURE.md`'s live-acceptance recipe.
Expected: PASS on a signed-in machine; otherwise record NOT PERFORMED with the blocker in the task report (never claim PASS without the executed run).

- [ ] **Step 4: Finalize docs and commit**

Update the spec's Status line, then:

```bash
git add script/test-acp-engine.ts docs/ARCHITECTURE.md docs/SETTINGS.md docs/superpowers/specs/2026-12-25-agy-neutral-plugin-contract-design.md
git commit -m "test(deid): add the live deid acceptance check and finalize phase-1 docs"
```

- [ ] **Step 5: Whole-branch review**

Two-axis `code-review` (Standards against `CODING_STANDARDS.md`, Spec against `docs/superpowers/specs/2026-12-25-agy-neutral-plugin-contract-design.md` sections 4-8 and 10); resolve blocking findings before any PR.
