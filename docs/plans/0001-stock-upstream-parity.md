# Stock Upstream OpenCode Full Parity (`v0.2.0`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `.agents/skills/subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver native `LanguageModelV3` tool cards, action-aware tool narration, zero-cache-miss Tier 1 live config reload, global `#57044` history sanitization, and suspended-MCP round-trip host-tool bridging on stock upstream OpenCode `2.7.0+` with zero regression on OpenCode fork hosts.

**Architecture:** Dual-path host routing keeps OpenCode fork hosts (`ctx.session.toolPart` / `ctx.session.tool`) on the existing `http.request` Gemini SSE path while routing stock upstream OpenCode `2.7.0+` hosts through `ctx.aisdk.hook("language")` -> `AcpLanguageModelV3` -> a direct structured turn seam (`ProfileRequestRouter.resolveTurnStack` + `AcpTransport.startStructuredTurn`). Stock host-tool bridging reuses `LocalToolBridgeServer`, `allowlist`, `HARD_DENYLIST`, and `policy-enforcer` by injecting `RoundTripSessionToolAdapter` (`SessionToolAPI`) backed by a fail-closed `RoundTripCoordinator`.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`, extensionless relative imports, no semicolons), Zod v4, `@opencode/plugin` (`2.7.0+`), `@ai-sdk/provider` (`LanguageModelV3`), Vitest 3, Node.js `http` loopback bridge.

**Spec:** `docs/specs/2027-01-02-stock-upstream-parity-design.md`

## Global Constraints

- Minimum supported OpenCode host floor is `2.7.0+`; no modifications to OpenCode core packages.
- Strict TypeScript (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `import type`), named exports only, extensionless relative imports, 2-space indent, double quotes, no semicolons, zero `as any` / `@ts-ignore` / `@ts-expect-error` / empty `catch {}` / `console.log(` in `src/`.
- Never run `npm run build` or modify `dist/` during active implementation sessions (owner build gate).
- Fork hosts (`toolPartAPI !== undefined || sessionToolAPI !== undefined`) must stay on `http.request` + `SseSynthesizer` + `ctx.session.toolPart` + direct `ctx.session.tool` with zero behavioral regression.
- All repo artifacts use formal technical English with zero local-only paths, zero decorative icons/emojis, and zero secrets.
- Every config registry change keeps `src/plugin/config/registry.ts`, `docs/SETTINGS.md`, and `assets/antigravity.schema.json` in exact parity (`python3 scripts/doc_drift_check.py --check`).

## Review Focus

1. **Sparse `tool_call_update` name/title drift:** An `agy` `tool_call_update` arrives without `name`/`rawInput` or with a mutated `title` after the initial `tool_call` -> `AcpV3StreamAdapter` must keep the locked canonical `toolName` per `toolCallId` (avoiding OpenCode's `Tool input name changed` panic) and `SseSynthesizer` `full` narration must preserve the original action/target (pinned in Task 3 and Task 5).
2. **Mid-round-trip user interrupt followed by a new user prompt:** OpenCode never invokes `doStream()` with matching `tool-result` after the user interrupts a running host tool -> `RoundTripCoordinator.tryResume` detects prompt mismatch, tears down the orphaned `TurnStreamBridge`, rejects pending HTTP calls, and calls `handle.cancel?.()` before starting the new turn (pinned in Task 8).
3. **Mixed `providerExecuted: true` session history:** A session contains both Antigravity `providerExecuted: true` tool parts and another provider's native server tool (`providerExecuted: true` with foreign `providerMetadata`) -> global `#57044` sanitizer strips/summarizes only Antigravity-originated or canonical untagged ACP parts and preserves foreign native server tools untouched (pinned in Task 7).
4. **Long-running interactive/subagent host tool (> 30 s) on loopback `POST /tools/call`:** `LocalToolBridgeServer` keeps `BRIDGE_HEADERS_TIMEOUT_MS` (10 s) and body read bounds, then clears the response socket timeout (`res.setTimeout(0)`) after body parsing so 5-minute interactive round-trips are governed strictly by the coordinator watchdog rather than severed at 30 s (pinned in Task 9).
5. **Mid-session Tier 1 vs Tier 2/3 setting saves:** Saving any Tier 1 key (`acp_tool_display`, `acp_tool_narration`, `acp_permission_fallback`, `acp_compaction_strategy`, `acp_thought_level`, `acp_aux_requests`, `acp_max_concurrent_children`, `acp_revert_*`, `acp_subagent_shadow_sessions`, `acp_native_*_guard/allowlist`) applies on the very next turn via `LiveConfigRef` with zero `restartPending` and zero child respawn, while Tier 2/3 saves mark `restartPending` and never silently recycle warm sessions (pinned in Task 2 and Task 10).

---

## Wave 0: Contract-First Governance

### Task 1: Update `GLOSSARY.md` with canonical `v0.2.0` domain terms

**Files:**
- Modify: `GLOSSARY.md`

**Interfaces:**
- Consumes: `docs/specs/2027-01-02-stock-upstream-parity-design.md` (Section 7)
- Produces: Canonical domain vocabulary referenced by all subsequent tasks (`AISDK LanguageModelV3 path`, `History sanitizer`, `Round-trip tool bridge`, `Tool display mode`, `Tier 1 live config reload`)

- [ ] **Step 1: Add the five canonical terms to `GLOSSARY.md`**

Add concise, unambiguous definitions matching the existing bold-term style in `GLOSSARY.md`:
- **AISDK LanguageModelV3 path** (`ctx.aisdk.hook("language")` stock upstream adapter)
- **History sanitizer** (unscoped global `#57044` guard converting Antigravity `providerExecuted` parts to bounded text summaries)
- **Round-trip tool bridge** (`LocalToolBridgeServer` + suspended HTTP + `finishReason: "tool-calls"` execution on stock upstream)
- **Tool display mode (`acp_tool_display`)** (`"auto"` / `"native"` / `"narration"` control distinct from `acp_tool_narration`)
- **Tier 1 live config reload** (`LiveConfigRef` zero-cache-miss per-turn reload of client/policy settings vs Tier 2/3 `restartPending`)

- [ ] **Step 2: Run documentation drift check**

Run: `python3 scripts/doc_drift_check.py --check`
Expected: `All documented contracts, links, and parity checks passed.` (exit 0)

- [ ] **Step 3: Commit**

```bash
git add GLOSSARY.md
git commit -m "docs(glossary): define v0.2.0 LanguageModelV3, sanitizer, and round-trip bridge terms"
```

---

## Wave 1: Config, Tier 1 `LiveConfigRef`, Action-Aware Narration & Direct Runtime Seam

### Task 2: Add `acp_tool_display` config key, schema/docs parity, and `LiveConfigRef`

**Files:**
- Create: `src/plugin/config/live-config.ts`
- Create: `src/plugin/config/live-config.test.ts`
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/config/registry.test.ts`
- Modify: `src/tui/setting-metadata.ts`
- Modify: `docs/SETTINGS.md`
- Regenerate: `assets/antigravity.schema.json`

**Interfaces:**
- Consumes: `loadConfigState`, `AntigravityConfig`, `SettingKey` (`src/plugin/config/`)
- Produces:
  - `acp_tool_display: "auto" | "native" | "narration"` (default `"auto"`) in `AntigravityConfigSchema` and `SETTINGS`
  - `TIER1_HOT_RELOAD_KEYS: ReadonlySet<SettingKey>` in `src/plugin/config/live-config.ts`
  - `LiveConfigRef` interface (`current(): AntigravityConfig`, `refresh(): AntigravityConfig`, `subscribe(listener: (next: AntigravityConfig, prev: AntigravityConfig) => void): () => void`)
  - `createLiveConfigRef(opts: { directory: string; env?: NodeJS.ProcessEnv; initial?: AntigravityConfig }): LiveConfigRef`

- [ ] **Step 1: Write failing tests for `acp_tool_display` registry parity and `LiveConfigRef`**

In `src/plugin/config/registry.test.ts`, assert `DEFAULT_CONFIG.acp_tool_display === "auto"`, valid enum values `["auto", "native", "narration"]`, and `settingDefinition("acp_tool_display")` metadata (`channel: "acp-config"`, `applies: "turn"`, `scope: "both"`).
In `src/plugin/config/live-config.test.ts`, write tests asserting:
- `current()` returns updated Tier 1 values (`acp_tool_display`, `acp_tool_narration`, `acp_permission_fallback`, `acp_compaction_strategy`, `acp_thought_level`, `acp_aux_requests`, `acp_max_concurrent_children`, `acp_revert_*`, `acp_subagent_shadow_sessions`, `acp_native_*`) immediately after user config file modification (mtime change) or explicit `refresh()`.
- Unchanged file mtime avoids redundant disk reads (`loadCount === 1`).
- `TIER1_HOT_RELOAD_KEYS` excludes Tier 2/3 keys (`acp_tool_expose`, `acp_mcp_transport`, `acp_deid_mode`, `agy_path`, `acp_sandbox`, `acp_gemini_dir`).
- `subscribe` fires only when effective config changes and stops after unsubscribe.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/config/registry.test.ts src/plugin/config/live-config.test.ts`
Expected: FAIL (`acp_tool_display` missing, `live-config.ts` missing)

- [ ] **Step 3: Implement `acp_tool_display`, regenerate schema, update `docs/SETTINGS.md` + `src/tui/setting-metadata.ts`, and implement `src/plugin/config/live-config.ts`**

- Add `acpToolDisplaySchema = z.enum(["auto", "native", "narration"]).default("auto")` to `src/plugin/config/registry.ts` and `SETTINGS`.
- Run `npm run build:schema` to update `assets/antigravity.schema.json`.
- Document `acp_tool_display` in `docs/SETTINGS.md` and add label/choices metadata in `src/tui/setting-metadata.ts`.
- Implement `createLiveConfigRef` tracking `(userPath, projectPath)` `mtimeMs` + `size` via `statSync` (fail-open on missing/unreadable files) and calling `loadConfigState` only when changed or on explicit `refresh()`.

- [ ] **Step 4: Run tests and doc-drift parity check**

Run: `npx vitest run src/plugin/config/ src/tui/setting-metadata.test.ts && python3 scripts/doc_drift_check.py --check`
Expected: PASS (exit 0)

- [ ] **Step 5: Commit**

```bash
git add src/plugin/config/ src/tui/setting-metadata.ts docs/SETTINGS.md assets/antigravity.schema.json
git commit -m "feat(config): add acp_tool_display and Tier 1 LiveConfigRef hot-reload"
```

### Task 3: Action-aware tool narration across all tool families (`tool-display`, `dialect`, `ports`, `synthesizer`)

**Files:**
- Modify: `src/plugin/acp/ports.ts`
- Modify: `src/plugin/acp/tool-display.ts`
- Modify: `src/plugin/acp/dialect.ts`
- Modify: `src/plugin/acp/synthesizer.ts`
- Modify: `src/plugin/acp/tool-display.test.ts`
- Modify: `src/plugin/acp/dialect.test.ts`
- Modify: `src/plugin/acp/synthesizer.test.ts`

**Interfaces:**
- Consumes: `mapToolForDisplay`, `redactInput`, `extractDiffs`, `normalizeTodoInput`, `formatTodoOutput`, `extractTextContent` (`src/plugin/acp/tool-display.ts`)
- Produces:
  - `AcpToolCallObservation.kind?: string` (`src/plugin/acp/ports.ts`)
  - `ResolvedToolNarrationIdentity` (`{ canonicalName: string; target: string; spec: NativeToolSpec }`)
  - `resolveToolNarrationIdentity(observation: AcpToolCallObservation): ResolvedToolNarrationIdentity` (`src/plugin/acp/tool-display.ts`)
  - `formatStructuredToolNarration(observation: AcpToolCallObservation, mode: AcpToolNarrationMode, prior?: ResolvedToolNarrationIdentity): string | undefined` (`src/plugin/acp/tool-display.ts`)
  - `formatStructuredToolFailure(observation: AcpToolCallObservation, prior?: ResolvedToolNarrationIdentity): string` (`src/plugin/acp/tool-display.ts`)

- [ ] **Step 1: Write failing tests covering distinct file tools, all mapped families, `summary` vs `full`, and sparse `tool_call_update` identity retention**

Add tests in `src/plugin/acp/tool-display.test.ts` and `src/plugin/acp/synthesizer.test.ts`:
- `write_file`, `read_file` (with and without `StartLine`/`EndLine`), and `edit_file` all sharing generic `title: "File ../../tmp/dummy.txt"` produce distinct narration lines:
  - `[tool] write ../../tmp/dummy.txt`
  - `[tool] read ../../tmp/dummy.txt` (or `(L1-20)`)
  - `[tool] edit ../../tmp/dummy.txt`
- Distinct clear labels for `shell`, `grep`, `glob`, `websearch`, `webfetch`, `subagent`, `call_mcp_tool` (`mcp <server>/<tool>`), `list_resources`, `read_resource`, `todowrite` (`todowrite (N items)`), `question`, `manage_subagents`, `manage_task`, `swarm`, `schedule`, `define_subagent`, `send_message`, `run_workflow`, and unmapped tools.
- `full` mode emits `(in_progress)` and `(completed)` status transitions per `toolCallId`, appends `+add/-del` diff summary on `edit` completion, checklist preview on `todowrite`, and bounded (`<= 200` chars) output/error excerpt on `shell`/errors.
- Review Focus #1 test: sparse `tool_call_update` (`{ toolCallId: "c1", status: "completed" }`, no `name`/`rawInput`) retains `edit` identity from initial `tool_call`, AND two sequential calls with identical `title` + `status` but different `toolCallId`s are NOT deduplicated away in `full` mode.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/dialect.test.ts src/plugin/acp/synthesizer.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `kind` forwarding, `formatStructuredToolNarration`, and `SseSynthesizer` per-`toolCallId` identity + dedup**

- Add optional `kind?: string` to `AcpToolCallObservation` in `src/plugin/acp/ports.ts`.
- Implement `resolveToolNarrationIdentity`, `formatStructuredToolNarration`, and `formatStructuredToolFailure` in `src/plugin/acp/tool-display.ts` (stripping redundant `"File "` prefix when path is extracted; capping `summary` lines at 100 chars and `full` detail excerpts at 200 chars).
- Keep `formatToolNarration` in `src/plugin/acp/dialect.ts` working for legacy callers.
- In `src/plugin/acp/synthesizer.ts`: capture `u.update["kind"]`, cache `ResolvedToolNarrationIdentity` per `toolCallId` in a turn-scoped `Map`, key `full`-mode deduplication on `${callKey}\0${statusStr ?? ""}`, and pass full observation + cached identity into `formatStructuredToolNarration` / `formatStructuredToolFailure`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/dialect.test.ts src/plugin/acp/synthesizer.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/ports.ts src/plugin/acp/tool-display.ts src/plugin/acp/dialect.ts src/plugin/acp/synthesizer.ts src/plugin/acp/tool-display.test.ts src/plugin/acp/dialect.test.ts src/plugin/acp/synthesizer.test.ts
git commit -m "fix(acp): format action-aware tool narration across all tools and fix full-mode dedup"
```

### Task 4: Direct structured turn seam & Tier 1 live config plumbing (`router`, `transport`, `active-router`)

**Files:**
- Modify: `src/plugin/acp/active-router.ts`
- Modify: `src/plugin/acp/active-router.test.ts`
- Modify: `src/plugin/profiles/router.ts`
- Modify: `src/plugin/profiles/router.test.ts`
- Modify: `src/plugin/acp/transport.ts`
- Modify: `src/plugin/acp/transport.test.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`

**Interfaces:**
- Consumes: `LiveConfigRef` (Task 2), `AcpRuntime.startTurn`, `AcpTurnSink`, `AcpTurnHandle`
- Produces:
  - `StructuredTurnParams` (`{ modelId: string; contents: GeminiContent[]; systemPrompt?: string; headers: Headers; body?: Record<string, unknown>; signal?: AbortSignal }`)
  - `StructuredTurnSession` (`{ handle: AcpTurnHandle; key: AcpSessionKey; sessionID?: string; requestKind: AcpRequestKind; isCompaction: boolean; modelId: string; promptEstimateTokens: number; toolDisplay: "auto" | "native" | "narration"; toolNarration: AcpToolNarrationMode; recordVerifiedWindow: (modelId: string, window: VerifiedWindow) => void; notifyParentTurnEnd: (outcome: "completed" | "cancelled" | "failed") => void }`)
  - `AcpTransport.startStructuredTurn(params: StructuredTurnParams, sink: AcpTurnSink): Promise<StructuredTurnSession>`
  - `ProfileRequestRouter.resolveTurnStack(sessionID: string | undefined, modelId: string): Promise<{ profile: ProfileInfo; stack: ProfileStack }>`
  - `setActiveTurnResolver` / `activeTurnResolver` in `src/plugin/acp/active-router.ts`

- [ ] **Step 1: Write failing tests for `resolveTurnStack`, `startStructuredTurn`, and live Tier 1 config reload per turn**

Add tests in `router.test.ts`, `transport.test.ts`, and `active-router.test.ts`:
- `ProfileRequestRouter.resolveTurnStack(sessionID, modelId)` enforces zero-account refusal, binds unmapped sessions to default account, rejects benched accounts, and resolves the per-model stack identically to `fetch()`.
- `AcpTransport.startStructuredTurn` enforces `acp_aux_requests: "skip"` (re-read live from `resolveTurnConfig`!), resolves `thoughtLevel`/`mode`/`compactionEpoch`/`cwdForSession`, starts `runtime.startTurn`, and invokes `recordVerifiedWindow` / `notifyParentTurnEnd`.
- Changing `resolveTurnConfig` between Turn 1 (`toolNarration: "summary"`) and Turn 2 (`toolNarration: "full"`, `auxRequests: "skip"`) takes effect on Turn 2 without recreating `AcpTransport` or respawning `agy`.
- `activeTurnResolver(locationKey)` respects reload generation scoping and fails with `DISPOSED_MESSAGE` after clear.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/acp/active-router.test.ts src/plugin/profiles/router.test.ts src/plugin/acp/transport.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `resolveTurnStack`, `startStructuredTurn`, `activeTurnResolver`, and `resolveTurnConfig` plumbing**

- Extract shared turn-establishment helper in `src/plugin/acp/transport.ts` so both `fetch()` and `startStructuredTurn()` call it with zero duplication.
- Add optional `resolveTurnConfig?: () => { toolDisplay?: "auto" | "native" | "narration"; toolNarration?: AcpToolNarrationMode; auxRequests?: "agy" | "skip"; compactionStrategy?: "in-place" | "aux"; thoughtLevel?: string; permissionFallback?: "deny" | "allow"; revertCheckpoints?: number; revertMaxForksPerProcess?: number; revertPruneOnRecycle?: boolean; subagentShadowSessions?: boolean }` to `AcpTransportConfig` and wire it through `ProfileRuntimeManager` so `SseSynthesizer` and `AcpRuntime` read fresh Tier 1 values on every turn.
- Add `resolveTurnStack` on `ProfileRequestRouter` and location-scoped `setActiveTurnResolver`/`activeTurnResolver` on `active-router.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/acp/active-router.test.ts src/plugin/profiles/router.test.ts src/plugin/acp/transport.test.ts src/plugin/profiles/runtime-manager.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/active-router.ts src/plugin/acp/active-router.test.ts src/plugin/profiles/router.ts src/plugin/profiles/router.test.ts src/plugin/acp/transport.ts src/plugin/acp/transport.test.ts src/plugin/profiles/runtime-manager.ts
git commit -m "feat(acp): add direct structured turn seam and per-turn Tier 1 config resolution"
```

---

## Wave 2: `AcpLanguageModelV3` Adapter & Global `#57044` History Sanitizer

### Task 5: Implement `prompt-converter.ts` and `stream-adapter.ts`

**Files:**
- Create: `src/plugin/acp/aisdk/prompt-converter.ts`
- Create: `src/plugin/acp/aisdk/prompt-converter.test.ts`
- Create: `src/plugin/acp/aisdk/stream-adapter.ts`
- Create: `src/plugin/acp/aisdk/stream-adapter.test.ts`

**Interfaces:**
- Consumes: `LanguageModelV3Prompt`, `LanguageModelV3StreamPart` (`@ai-sdk/provider`), `GeminiContent` (`src/plugin/acp/session-map.ts`), `mapToolForDisplay`, `redactInput`, `extractDiffs`, `normalizeTodoInput`, `formatTodoOutput`, `extractTextContent`, `formatStructuredToolNarration`, `formatStructuredToolFailure` (`src/plugin/acp/tool-display.ts`), `resolveTurnUsage`, `diffStepUsage`, `hasUsageAdvanced`, `clampOccupancyPromptTokens` (`src/plugin/acp/turn-usage.ts`), `BridgedCallTracker` (`src/plugin/expose/host-server.ts`)
- Produces:
  - `convertV3PromptToGemini(prompt: LanguageModelV3Prompt): { systemPrompt?: string; contents: GeminiContent[] }`
  - `extractTrailingToolResults(prompt: LanguageModelV3Prompt): Map<string, { toolName: string; output: unknown; isError: boolean }>`
  - `ACP_TOOL_PROVIDER_METADATA = { antigravity: { acpTool: true } } as const`
  - `AcpV3StreamAdapter` (`start()`, `markPromptWritten()`, `onUpdate(update)`, `onTurnDone(result)`, `fail(error)`, `stream()`, `cancel()`)

- [ ] **Step 1: Write failing unit tests for `prompt-converter.ts` and `stream-adapter.ts`**

In `prompt-converter.test.ts`:
- Converts `system`, `user` (text + `Uint8Array`/base64 file -> `inlineData`), `assistant` (text + reasoning -> `thought: true` + `tool-call` -> `functionCall`), and `tool` (`tool-result` -> `functionResponse`) into deterministic `GeminiContent[]`.
- `extractTrailingToolResults` extracts matching `toolCallId` results (text, json, content, error-text, error-json) from the prompt tail and returns empty map when prompt ends with `role: "user"`.

In `stream-adapter.test.ts`:
- Emits `text-start`/`text-delta`/`text-end` and `reasoning-start`/`reasoning-delta`/`reasoning-end`, closing open blocks cleanly before block switches, tools, or `finish`.
- Emits `tool-input-start`, `tool-input-end`, `tool-call`, and `tool-result` with `providerExecuted: true` and `providerMetadata: { antigravity: { acpTool: true } }`.
- Formats `edit` diffs via `extractDiffs()` directly into `tool-result.result` and `todowrite` as ASCII checklist via `formatTodoOutput()`.
- Review Focus #1 test: sparse/mutated `tool_call_update` carrying a different `name`/`title` for an open `toolCallId` reuses the locked `toolName` from the first observation so `toolName` never changes mid-call.
- Suppresses wrapper `call_mcp_tool(opencode-tools, ...)` when `bridgedCalls.consumeHandled(...)` is true, while surfacing pre-bridge errors.
- Compaction turns suppress all tool parts and narration; `toolDisplayMode === "narration"` emits action-aware narration text deltas instead of `providerExecuted` tool parts.
- `onTurnDone` auto-closes any dangling `tool-input-start` with synthetic terminal `tool-call`/`tool-result`, invokes `onVerifiedWindow`, and emits `finish` with exact occupancy-derived `usage` (`inputTokens`, `outputTokens`, `cacheRead`, `cacheWrite`, `reasoning`).
- `ReadableStream.cancel()` invokes `onCancel()` once and drops subsequent updates cleanly.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/acp/aisdk/prompt-converter.test.ts src/plugin/acp/aisdk/stream-adapter.test.ts`
Expected: FAIL (modules missing)

- [ ] **Step 3: Implement `prompt-converter.ts` and `stream-adapter.ts`**

Keep `AcpV3StreamAdapter` cleanly factored so `RoundTripCoordinator` (Task 8) can attach/detach stream controllers or emit `tool-call (providerExecuted: false)` + `finishReason: "tool-calls"` steps without duplicating text/reasoning/usage accounting.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/acp/aisdk/prompt-converter.test.ts src/plugin/acp/aisdk/stream-adapter.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/aisdk/prompt-converter.ts src/plugin/acp/aisdk/prompt-converter.test.ts src/plugin/acp/aisdk/stream-adapter.ts src/plugin/acp/aisdk/stream-adapter.test.ts
git commit -m "feat(aisdk): add LanguageModelV3 prompt converter and ACP stream adapter"
```

### Task 6: Implement `AcpLanguageModelV3` (`src/plugin/acp/aisdk/language-model.ts`)

**Files:**
- Create: `src/plugin/acp/aisdk/language-model.ts`
- Create: `src/plugin/acp/aisdk/language-model.test.ts`

**Interfaces:**
- Consumes: `convertV3PromptToGemini` & `AcpV3StreamAdapter` (Task 5), `StructuredTurnSession` & `activeTurnResolver` (Task 4), optional `RoundTripSessionHook` (implemented in Task 8)
- Produces:
  - `AcpLanguageModelDeps` (`{ modelId: string; resolveTurnStack: (sessionID: string | undefined, modelId: string) => Promise<{ stack: { transport: Pick<AcpTransport, "startStructuredTurn"> } }>; bridgedCalls?: BridgedCallTracker; onToolsObserved?: (sessionID: string, tools: LanguageModelV3CallOptions["tools"]) => void; roundTrip?: RoundTripModelHook; onDiagnostic?: ... }`)
  - `createAcpLanguageModelV3(deps: AcpLanguageModelDeps): LanguageModelV3`

- [ ] **Step 1: Write failing tests for `createAcpLanguageModelV3`**

In `src/plugin/acp/aisdk/language-model.test.ts`:
- `specificationVersion === "v3"`, `provider === "antigravity-provider"`, `modelId` matches requested ID.
- `doStream(options)` converts `options.prompt`, forwards `options.headers` (`x-opencode-session-id`, `x-opencode-acp-kind`, `x-opencode-model-variant`, `x-opencode-agent`) and `options.providerOptions`, calls `onToolsObserved` when `options.tools` is present, starts turn via `resolveTurnStack` + `startStructuredTurn`, streams parts, and returns `{ stream }`.
- `doStream` delegates to `roundTrip.tryResume(...)` first when wired, returning the resumed stream without starting a duplicate `agy` turn.
- Cancelling the returned `ReadableStream` calls `handle.cancel?.()`.
- `doGenerate(options)` collects `doStream` into `{ content, finishReason, usage, warnings }`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/acp/aisdk/language-model.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/plugin/acp/aisdk/language-model.ts`**

Build `Headers` from `options.headers`, build synthetic `body` carrying `providerOptions` (so `resolveAcpThoughtLevel` fallback works identically), invoke `startStructuredTurn`, wire `markPromptWritten()` immediately after `startStructuredTurn` resolves, and wire `handle.done` -> `adapter.onTurnDone` / `adapter.fail`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/acp/aisdk/language-model.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/aisdk/language-model.ts src/plugin/acp/aisdk/language-model.test.ts
git commit -m "feat(aisdk): implement AcpLanguageModelV3 over structured ACP turn seam"
```

### Task 7: Implement global `#57044` history sanitizer (`src/plugin/acp/aisdk/history-sanitizer.ts`)

**Files:**
- Create: `src/plugin/acp/aisdk/history-sanitizer.ts`
- Create: `src/plugin/acp/aisdk/history-sanitizer.test.ts`

**Interfaces:**
- Consumes: `SessionRequestMessage` (`@opencode/plugin`), `ACP_TOOL_PROVIDER_METADATA` (Task 5), `mapToolForDisplay` (`src/plugin/acp/tool-display.ts`)
- Produces:
  - `SanitizeHistoryOptions` (`{ targetProviderID: string; acpProviderID: string; kind: "primary" | "compaction" | "title" | "generate" }`)
  - `SanitizeHistoryResult` (`{ mutated: boolean; sanitizedCalls: number; removedEmptyToolMessages: number }`)
  - `sanitizeProviderExecutedHistory(messages: SessionRequestMessage[], opts: SanitizeHistoryOptions): SanitizeHistoryResult`

- [ ] **Step 1: Write failing tests covering fast path, cross-provider switch, aux turns, and Review Focus #3**

In `src/plugin/acp/aisdk/history-sanitizer.test.ts`:
- Zero-cost fast path: returns `{ mutated: false, sanitizedCalls: 0, removedEmptyToolMessages: 0 }` without mutating array or message objects when no `providerExecuted === true` part exists.
- Primary turn staying on `antigravity-provider`: leaves `providerExecuted: true` parts untouched (`mutated: false`).
- Switching to `"anthropic"` / `"openai"` / `"google"`: replaces Antigravity-tagged (`providerMetadata.antigravity.acpTool === true` or `native.antigravity.acpTool === true`) `tool-call` + `tool-result` pairs with bounded text `[Previous tool: <name>(<brief <= 120>) -> <status>: <summary <= 300>]`, strips original `providerExecuted` parts, and removes emptied `role: "tool"` messages.
- Auxiliary requests (`compaction`, `title`, `generate`): sanitizes Antigravity `providerExecuted` parts even when `targetProviderID === "antigravity-provider"`.
- Review Focus #3 test: when history contains BOTH an Antigravity `providerExecuted: true` `read` part AND an Anthropic native `providerExecuted: true` `web_search` part (carrying foreign `providerMetadata: { anthropic: { serverTool: true } }`), targeting `"anthropic"` sanitizes ONLY the Antigravity part and leaves Anthropic's native `web_search` part completely intact; regular OpenCode `providerExecuted !== true` tool calls/results remain untouched.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/acp/aisdk/history-sanitizer.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `src/plugin/acp/aisdk/history-sanitizer.ts`**

Implement fast-path check, surgical matching (`isSanitizableProviderExecutedPart`), result indexing by `toolCallId`, bounded text summary builder (redacting non-allowlisted fields via `mapToolForDisplay` + `redactInput`), and in-place pruning of empty `role: "tool"` messages.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/acp/aisdk/history-sanitizer.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/aisdk/history-sanitizer.ts src/plugin/acp/aisdk/history-sanitizer.test.ts
git commit -m "feat(aisdk): add global #57044 history sanitizer for providerExecuted tool parts"
```

---

## Wave 3: Stock Round-Trip Bridge & Anti-Deadlock State Machine

### Task 8: Implement `RoundTripCoordinator` and `RoundTripSessionToolAdapter`

**Files:**
- Create: `src/plugin/acp/aisdk/round-trip-coordinator.ts`
- Create: `src/plugin/acp/aisdk/round-trip-coordinator.test.ts`
- Create: `src/plugin/acp/aisdk/round-trip-adapter.ts`
- Create: `src/plugin/acp/aisdk/round-trip-adapter.test.ts`

**Interfaces:**
- Consumes: `SessionToolAPI`, `SessionToolDefinition`, `SessionToolExecuteResult` (`src/plugin/expose/host-server.ts`), `AcpV3StreamAdapter` & `extractTrailingToolResults` (Task 5), `RoundTripModelHook` (Task 6)
- Produces:
  - `ROUND_TRIP_TIMEOUT_MS = 300_000`, `ROUND_TRIP_COALESCE_MS = 25`, `ROUND_TRIP_MAX_BATCH = 8`, `ROUND_TRIP_MAX_BUFFERED_UPDATES = 256`
  - `RoundTripCoordinator` (`registerTurn(...)`, `tryResume(sessionID, prompt)`, `suspendCall(sessionID, call)`, `onStreamCancel(sessionID)`, `abortSession(sessionID, reason)`, `dispose()`)
  - `RoundTripToolCatalog` (`recordContextTools(sessionID, tools)`, `recordModelTools(sessionID, tools)`, `definitions(sessionID?)`)
  - `createRoundTripSessionToolAdapter(opts: { catalog: RoundTripToolCatalog; coordinator: RoundTripCoordinator }): SessionToolAPI`

- [ ] **Step 1: Write failing tests for suspend/resume, micro-batching, and all anti-deadlock failure modes (F1-F3, F5 + Review Focus #2)**

In `round-trip-coordinator.test.ts`:
- Single call suspend -> `tool-call (providerExecuted: false)` + `finishReason: "tool-calls"` -> `tryResume` with matching `tool-result` resolves suspended Promise and streams remaining `agy` turn to `finishReason: "stop"`.
- Parallel calls within 25 ms coalesce into one batch (up to 8); call arriving after stream closes queues in `queuedCalls` and emits on the next resumption step.
- `AcpUpdate` frames arriving while suspended buffer up to 256 entries and drain in order on step #2 attach.
- F1: `onStreamCancel` during active stream (when `!closingForRoundTrip`) immediately rejects pending/queued calls and invokes `handle.cancel?.()`.
- F2a (Review Focus #2): User interrupts host tool and sends a new `role: "user"` prompt -> `tryResume` returns `undefined` after rejecting all pending calls and calling `handle.cancel?.()` on the orphaned turn.
- F2b: `abortSession(sessionID, "Session closed")` rejects pending calls and cancels `agy`.
- F2c: Watchdog timeout (injected 20 ms in test) rejects suspended call with timeout error and cancels `agy`.
- F3: `agy` `handle.done` rejecting/resolving mid-suspension immediately rejects pending calls.
- F5: `dispose()` aborts all active sessions cleanly.

In `round-trip-adapter.test.ts`:
- `recordContextTools` normalizes `event.tools` (`Record<string, { description, input }>`) into `SessionToolDefinition[]` (extracting MCP `namespace` when present) before `doStream()` runs.
- `recordModelTools` refreshes definitions from `LanguageModelV3CallOptions["tools"]`.
- `adapter.execute(...)` delegates to `coordinator.suspendCall` and returns `SessionToolExecuteResult`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/acp/aisdk/round-trip-coordinator.test.ts src/plugin/acp/aisdk/round-trip-adapter.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `round-trip-coordinator.ts` and `round-trip-adapter.ts`**

Ensure every timer (coalesce timer and per-call watchdog) is unref'd or cleared on every exit path so Vitest and production processes never leak handles.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/acp/aisdk/round-trip-coordinator.test.ts src/plugin/acp/aisdk/round-trip-adapter.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/acp/aisdk/round-trip-coordinator.ts src/plugin/acp/aisdk/round-trip-coordinator.test.ts src/plugin/acp/aisdk/round-trip-adapter.ts src/plugin/acp/aisdk/round-trip-adapter.test.ts
git commit -m "feat(aisdk): add fail-closed RoundTripCoordinator and SessionToolAPI adapter"
```

### Task 9: Wire stock round-trip into `LocalToolBridgeServer`, `bridge-plan.ts`, and `src/v2.ts`

**Files:**
- Modify: `src/plugin/expose/host-server.ts`
- Modify: `src/plugin/expose/host-server.test.ts`
- Modify: `src/plugin/expose/bridge-plan.ts`
- Modify: `src/plugin/expose/bridge-plan.test.ts`
- Modify: `src/v2.ts`
- Modify: `src/v2.test.ts`

**Interfaces:**
- Consumes: `LiveConfigRef` (Task 2), `setActiveTurnResolver` (Task 4), `createAcpLanguageModelV3` (Task 6), `sanitizeProviderExecutedHistory` (Task 7), `RoundTripCoordinator` & `createRoundTripSessionToolAdapter` (Task 8)
- Produces:
  - `BridgePlanInput.roundTripBridgeAvailable?: boolean` (`src/plugin/expose/bridge-plan.ts`)
  - Complete dual-path stock/fork wiring in `src/v2.ts` (including unscoped `#57044` sanitizer hooks, `LiveConfigRef` subscription updating `childRegistry.setLimit` and `policy-enforcer` state, and `session.deleted`/`session.archived`/`cleanup()` round-trip teardown)

- [ ] **Step 1: Write failing tests covering F4 socket timeout, stock `bridge-plan`, and `src/v2.ts` dual-path + sanitizer + live reload**

In `host-server.test.ts` (Review Focus #4):
- `POST /tools/call` clears response socket timeout (`res.setTimeout(0)`) after parsing the request body while preserving `server.headersTimeout === BRIDGE_HEADERS_TIMEOUT_MS`.

In `bridge-plan.test.ts`:
- On stock upstream (`sessionToolAvailable: false`, `roundTripBridgeAvailable: true`):
  - `transport: "auto"` resolves to `effectiveTransport: "native"`, `startServer: true` when `toolExposeEnabled && allowlist.length > 0`.
  - `transport: "bridge"` resolves to `effectiveTransport: "bridge"`, `startServer: true`, `mcpSurfaces: ["tools"]`, `degraded: true`, `failClosedReason: undefined`.
- Without either `sessionToolAvailable` or `roundTripBridgeAvailable`, explicit `"bridge"` still fails closed with `missing_session_tool`.

In `src/v2.test.ts`:
- Fork host (`ctx.session.toolPart` or `ctx.session.tool` present): does NOT register `ctx.aisdk.hook("language")`; `http.request` path works unchanged.
- Stock host (`toolPart` and `session.tool` absent):
  - Registers `ctx.aisdk.hook("language", ..., { providerID: "antigravity-provider" })` returning `AcpLanguageModelV3` by default (`acp_tool_display: "auto"`).
  - Escape hatch: when `acp_tool_display: "narration"` and bridge is inactive, `language` hook leaves `event.language` unset (falling back to `http.request` SSE narration).
  - Registers unscoped `context`, `compaction`, `title`, and `generate` hooks running `sanitizeProviderExecutedHistory` on foreign providers and aux requests.
  - Captures `event.tools` in `context` hook into `RoundTripToolCatalog` and starts `LocalToolBridgeServer` backed by `RoundTripSessionToolAdapter` when `acp_tool_expose: true` with allowlist (or `acp_mcp_transport: "bridge"`).
  - `session.deleted`, `session.archived`, and `cleanup()` abort active round-trip sessions.
  - Updating a Tier 1 setting triggers `LiveConfigRef.refresh()`, calling `childRegistry.setLimit` and syncing `policy-enforcer` state without restarting.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/expose/bridge-plan.test.ts src/plugin/expose/host-server.test.ts src/v2.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement updates in `host-server.ts`, `bridge-plan.ts`, and `src/v2.ts`**

- In `host-server.ts`: call `res.setTimeout(0)` inside `handleToolsCall` immediately after `readJsonBody` completes.
- In `bridge-plan.ts`: accept `roundTripBridgeAvailable?: boolean` and allow stock `acp_tool_expose` and explicit `"bridge"` tools-only mode while keeping `"auto"` -> `"native"` when `!sessionToolAvailable`.
- In `src/v2.ts`: wire `LiveConfigRef`, `setActiveTurnResolver`, `RoundTripToolCatalog`, `RoundTripCoordinator`, `RoundTripSessionToolAdapter`, `ctx.aisdk.hook("language")`, unscoped `#57044` sanitizer hooks, and teardown hooks.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/expose/bridge-plan.test.ts src/plugin/expose/host-server.test.ts src/v2.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/expose/host-server.ts src/plugin/expose/host-server.test.ts src/plugin/expose/bridge-plan.ts src/plugin/expose/bridge-plan.test.ts src/v2.ts src/v2.test.ts
git commit -m "feat(v2): wire dual-path LanguageModelV3, global #57044 sanitizer, and stock round-trip bridge"
```

---

## Wave 4: Settings, Doctor, TUI Notice, Documentation & Live E2E Verification

### Task 10: Unlock stock settings, extend `DoctorReport`, and update `Upgrade to Fork` TUI notice

**Files:**
- Modify: `src/plugin/settings-service.ts`
- Modify: `src/plugin/settings-service.test.ts`
- Modify: `src/plugin/doctor.ts`
- Modify: `src/plugin/doctor.test.ts`
- Modify: `src/tui/panels.ts`
- Modify: `src/tui/panels.test.ts`
- Modify: `src/v2.ts` (pass `languageModelBridge` and `onSaved` into `SettingsService` / `collectDoctorReport`)

**Interfaces:**
- Consumes: `TIER1_HOT_RELOAD_KEYS` (Task 2), `DoctorReport` (`src/plugin/doctor.ts`)
- Produces:
  - `HostCapabilities.languageModelBridge?: boolean` and `SettingsServiceDeps.onSaved?: (keys: SettingKey[]) => void` (`src/plugin/settings-service.ts`)
  - `DoctorReport.toolParts.provider: "tool-part" | "aisdk-v3" | "narration"` and `DoctorReport.toolParts.displaySetting: "auto" | "native" | "narration"`
  - `DoctorReport.expose.executionMode: "direct" | "round-trip" | "unavailable"`

- [ ] **Step 1: Write failing tests for stock unlocks, Tier 1 vs Tier 2/3 `restartPending` (Review Focus #5), Doctor fields, and fork notice copy**

In `settings-service.test.ts`:
- On stock host (`sessionTool: false, toolPart: false, languageModelBridge: true`): `acp_tool_expose`, `acp_tool_expose_allowlist`, `acp_native_subagent_guard`, `acp_native_subagent_allowlist`, `acp_native_shell_guard`, `acp_native_shell_allowlist`, and `acp_mcp_transport: "bridge"` are unlocked (`editable: true`), while `acp_subagent_shadow_sessions` stays locked.
- Review Focus #5 test: saving a Tier 1 key (`acp_tool_display`, `acp_tool_narration`, `acp_permission_fallback`, `acp_aux_requests`, `acp_max_concurrent_children`) invokes `onSaved` and sets `restartPending: false`; saving a Tier 2/3 key (`acp_tool_expose`, `acp_mcp_transport`, `agy_path`, `acp_sandbox`) sets `restartPending: true`.

In `doctor.test.ts` and `panels.test.ts`:
- `collectDoctorReport` reports `toolParts: { mode: "native", provider: "aisdk-v3", displaySetting: "auto", narration: "summary" }` and `expose.executionMode: "round-trip"` on stock `2.7.0+` hosts, and `provider: "tool-part"` / `executionMode: "direct"` on fork hosts.
- `UPSTREAM_FORK_NOTICE` and `showForkUpgrade` reflect the remaining fork-only features accurately (structured edit diff cards, progressive mid-turn usage, MCP resources/prompts, interactive question forms, shadow subagents, live cache badge) without claiming stock lacks native tool cards or tool bridging.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/plugin/settings-service.test.ts src/plugin/doctor.test.ts src/tui/panels.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement `SettingsService`, `DoctorReport`, `v2.ts` callback wiring, and `panels.ts` updates**

Keep Doctor card width at `medium` (60 cols) and `DEFAULT_DOCTOR_PAGE_SIZE = 20`, and preserve `paddingTop={1}` + `textWarning` styling on the stock fork notice.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/plugin/settings-service.test.ts src/plugin/doctor.test.ts src/tui/panels.test.ts src/tui.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/plugin/settings-service.ts src/plugin/settings-service.test.ts src/plugin/doctor.ts src/plugin/doctor.test.ts src/tui/panels.ts src/tui/panels.test.ts src/v2.ts
git commit -m "feat(ui,doctor): unlock stock bridge settings, report aisdk-v3 mode, and refresh fork notice"
```

### Task 11: Update OpenCode `2.7.0+` floor and architecture documentation

**Files:**
- Modify: `docs/COMPATIBILITY.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: Final implemented behavior from Tasks 1-10
- Produces: Synchronized public docs reflecting OpenCode `2.7.0+` floor, dual-path `LanguageModelV3`, action-aware narration, Tier 1 live reload, `#57044` sanitizer, and stock round-trip bridge

- [ ] **Step 1: Update `docs/COMPATIBILITY.md`, `docs/ARCHITECTURE.md`, `README.md`, and `CHANGELOG.md`**

- Raise minimum OpenCode host version from `2.6.7+` to `2.7.0+`.
- Document the stock `aisdk-v3` native tool cards, `acp_tool_display`, action-aware narration, Tier 1 live config reload, `#57044` sanitizer, and stock round-trip bridge alongside the remaining fork-only advantages.
- Ensure zero local-only paths, zero emojis, and valid internal Markdown links.

- [ ] **Step 2: Run full documentation drift check**

Run: `python3 scripts/doc_drift_check.py --check`
Expected: PASS (exit 0)

- [ ] **Step 3: Commit**

```bash
git add docs/COMPATIBILITY.md docs/ARCHITECTURE.md README.md CHANGELOG.md
git commit -m "docs: update compatibility floor to OpenCode 2.7.0+ and document v0.2.0 parity"
```

### Task 12: Live E2E smoke verification (stock `v2.7.0` + fork `v2.7.0-fork.6`) and full verification pipeline

**Files:**
- Modify: `script/test-opencode-package.mjs` (or add stock `v0.2.0` smoke assertions if appropriate without modifying `dist/`)

**Interfaces:**
- Consumes: Complete branch state from Tasks 1-11
- Produces: Executed verification evidence for full governance pipeline + live stock `opencode v2.7.0` and fork `opencode v2.7.0-fork.6` smoke runs recorded in `docs/plans/0001-stock-upstream-parity-ledger.md`

- [ ] **Step 1: Run full verification pipeline**

Run: `python3 scripts/verify_pipeline.py --no-cache`
Expected: PASS (`npm test`, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, doc drift, ledger validation, `npm audit` 0 critical)

- [ ] **Step 2: Run live stock upstream `opencode v2.7.0` E2E checks (using isolated temp copy/build outside repo `dist/` so active session `dist/` stays untouched)**

Verify against real stock `opencode v2.7.0` + real `agy`:
1. Native tool cards rendered via `aisdk-v3` (no `[tool]` narration lines) and unified diff in `edit` output.
2. Escape hatch `acp_tool_display: "narration"` produces distinct action-aware `write` / `read` / `edit` narration lines, and switching `acp_tool_narration` `summary` -> `full` applies live on the next turn without restart.
3. Stock round-trip host tool execution (`acp_tool_expose: true`) completes end-to-end; mid-round-trip abort/cancel leaves zero orphaned `agy` child processes.
4. `#57044` history sanitization verified across compaction/title/provider-switch simulation.

- [ ] **Step 3: Run fork regression check on `opencode v2.7.0-fork.6`**

Verify fork path (`http.request` + `ctx.session.toolPart` + direct `ctx.session.tool` + live `sessionCacheState`) stays 100% green.

- [ ] **Step 4: Record verification evidence in `docs/plans/0001-stock-upstream-parity-ledger.md` and run `python3 scripts/check_ledger.py --all`**

Run: `python3 scripts/check_ledger.py --all`
Expected: `OK: 1 ledger(s) valid.` (exit 0)

