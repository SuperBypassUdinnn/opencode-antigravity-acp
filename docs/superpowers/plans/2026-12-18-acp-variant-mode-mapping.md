# ACP Variant Mapping and Session Mode Mapping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collapse tiered ACP models into native OpenCode variants whose selection drives agy's `thought_level` per turn, and map the OpenCode `plan` agent to agy's `plan` session mode.

**Architecture:** Pure grouping/extraction helpers (`model-families.ts`, transport tier resolver) feed two integration points: model registration in `v2.ts` (one model per family with `variants`) and a per-turn config applier in `AcpRuntime` (diffs `{ thoughtLevel, mode }` against the last applied values per agy session). Plugin-only; no core dependency.

**Tech Stack:** TypeScript (strict, ESM, no semicolons per repo convention), Vitest, the hand-rolled ACP wire client (`connection.ts`), fake-agy test double.

**Spec:** `docs/superpowers/specs/2026-12-18-acp-variant-mode-mapping.md`

## Global Constraints

- Plugin-only: no `@opencode/core` imports; host APIs stay runtime feature-detected with targeted casts (never `as any`).
- agy config option ids are exactly `thought_level` and `mode`; values lowercase.
- Never send agy mode `accept-edits` or `auto` from the mapping (permission-bypass rule, spec 6.3); the permission gateway stays the only approval path.
- Rejected `session/set_config_option` never fails a turn (existing swallow policy) and must retry on the next turn.
- Every task ends green on `npx vitest run` for touched files and `python3 scripts/verify_pipeline.py --fast` before its commit.

## Review Focus

- `xhigh` variant arrives serialized as a thinking-budget sentinel (`XHIGH_TIER_BUDGET = 65536`); a person expects the session to get `xhigh`, not a clamp to `high`. Pinned by Task 3's sentinel test.
- Switching the variant (or agent) between turns on a reused agy session must apply the new value exactly once on the next turn. Pinned by Task 4's two-turn diff test.
- A rejected config option must not fail the turn and must be retried next turn. Pinned by Task 4's rejection test.
- A custom OpenCode agent literally named `auto` or `accept-edits` must still map to `default` (only the exact id `plan` maps to `plan`). Pinned by Task 5's mapping test.
- Old saved tiered model ids stop resolving after the collapse; a person expects a clear migration note, not a silent break. Pinned by Task 7's CHANGELOG assertion.

---

### Task 1: ACP family grouping helper

**Files:**
- Create: `src/plugin/acp/model-families.ts`
- Modify: `src/plugin/config/models-v2.ts` (export `CATALOG_TIER_SUFFIX`, `TIER_ORDER`, `CatalogTier`, `TIER_LABEL`)
- Test: `src/plugin/acp/model-families.test.ts`

**Interfaces:**
- Consumes: `AcpModelInfo` (`src/plugin/acp/types.ts`), `XHIGH_TIER_BUDGET` (`src/plugin/config/models.ts`), tier grammar exported from `models-v2.ts`.
- Produces:
  - `groupAcpModelFamilies(models: ReadonlyArray<AcpModelInfo>): ReadonlyArray<AcpRegistrationModel>` where `AcpRegistrationModel = { modelId: string; name: string; tiers: readonly CatalogTier[] }` (tiers empty for non-family models).
  - `acpVariantSettings(tier: CatalogTier): { thinkingConfig: { includeThoughts: true; thinkingLevel: string } | { thinkingConfig: { includeThoughts: true; thinkingBudget: number } } }` - `xhigh` rides the `XHIGH_TIER_BUDGET` sentinel, every other tier rides `thinkingLevel`, mirroring the native path's `definition()`.

- [ ] **Step 1: Write the failing tests** in `model-families.test.ts`:
  - grouping `ACP_STATIC_CATALOG` yields `gemini-4-neon` (tiers low..xhigh), `gemini-4-carbon` (low/medium/high), `gemini-4-hydrogen` (low..xhigh), `claude-opus-5-5` (low/medium/high), `claude-sonnet-5-5` (low/medium/high), and the three orchestrator ids unchanged with empty tiers.
  - names drop the tier label ("Gemini 4 Hydrogen (High)" -> "Gemini 4 Hydrogen"); non-family names pass through unchanged.
  - a synthetic `some-model-minimal` tier groups when its family has 2+ tiers and passes through alone.
  - `acpVariantSettings("xhigh")` equals `{ thinkingConfig: { includeThoughts: true, thinkingBudget: 65536 } }`; `acpVariantSettings("high")` equals `{ thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } }`.
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp/model-families.test.ts` - expected FAIL (module missing).
- [ ] **Step 3: Implement** the two exports in `model-families.ts` (parse with the exported grammar; a family exists only when 2+ tiers share a base; representative name = first tier model in `TIER_ORDER` order with the tier label stripped).
- [ ] **Step 4: Run** the test again - expected PASS.
- [ ] **Step 5: Commit** `feat(acp): group tiered ACP models into variant families`.

### Task 2: Register ACP models with native variants

**Files:**
- Modify: `src/v2.ts` (the `for (const modelInfo of acpModels)` registration loop, ~line 915)

**Interfaces:**
- Consumes: `groupAcpModelFamilies`, `acpVariantSettings` (Task 1); `acpModelLimits(modelId, modelDefinitions)` (existing).
- Produces: one `editor.models.update(ACP_PROVIDER_ID, ...)` per registration model; family models carry `variants: tiers.map((tier) => ({ id: tier, settings: acpVariantSettings(tier) }))`, name without the tier label, limits from the `high` representative tier (fall back to the first tier's id for `acpModelLimits`).

- [ ] **Step 1: Modify the loop** to iterate `groupAcpModelFamilies(acpModels)`; keep `enabled`/`package`/`Model.Info.default` assignment exactly as today, add the `variants` field for family models (the field exists on `Model.Info`, schema-validated).
- [ ] **Step 2: Run** `npm run typecheck` - expected PASS.
- [ ] **Step 3: Run** `npx vitest run src/plugin/acp/model-limits.test.ts src/plugin/acp/catalog.test.ts` - expected PASS (no regression in the surrounding registrations).
- [ ] **Step 4: Commit** `feat(acp): register ACP families as native OpenCode variant models`.

### Task 3: Resolve the selected tier from the request body

**Files:**
- Modify: `src/plugin/acp/transport.ts` (body parsing in `fetch`, ~line 215; `AcpTurnInput` in `runtime.ts`)

**Interfaces:**
- Consumes: `extractVariantThinkingConfig` (`src/plugin/request-helpers.ts:818`), `budgetToGemini3Level` (`src/plugin/transform/model-resolver.ts:420`).
- Produces: `resolveAcpThinkingTier(body: Record<string, unknown>): string | undefined` (exported from `transport.ts` for tests) - `thinkingLevel` direct, else `budgetToGemini3Level(thinkingBudget)`; and `AcpTurnInput.thoughtLevel?: string`, set by `fetch` from the parsed body and forwarded to `runtime.startTurn`.

> **Amendment (controller ruling, live-verified after the final review):** a variant selection does NOT reach the request body on stock OpenCode 2.6.3 - the core resolves a variant into `model.settings`/`model.body`, which the AI SDK google provider does not turn into a REST-body thinking config. The `model.request` hook does see `event.model.variant`. The authoritative variant source is therefore the hook, which forwards it as `x-opencode-model-variant`; the transport resolves the tier header-first (`low`, `medium`, `high`, `xhigh` only) and keeps the body extraction as a fallback.

- [ ] **Step 1: Write the failing test** in `transport.test.ts`: `resolveAcpThinkingTier({ generationConfig: { thinkingConfig: { thinkingLevel: "low" } } })` is `"low"`; `resolveAcpThinkingTier({ generationConfig: { thinkingConfig: { thinkingBudget: 65536, includeThoughts: true } } })` is `"xhigh"`; `{}` is `undefined`; `providerOptions.google.thinkingLevel` shape also resolves.
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp/transport.test.ts -t "resolveAcpThinkingTier"` - expected FAIL.
- [ ] **Step 3: Implement** `resolveAcpThinkingTier` and thread `input.thoughtLevel = resolveAcpThinkingTier(body)` into the `runtime.startTurn` call.
- [ ] **Step 4: Run** the test - expected PASS.
- [ ] **Step 5: Commit** `feat(acp): resolve the selected variant tier from the request body`.

### Task 3a: Take the selected variant from the model request hook (amendment)

**Files:**
- Modify: `src/v2.ts` (`model.request` hook), `src/plugin/acp/transport.ts`, `src/plugin/acp/transport.test.ts`, `README.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md`

**Interfaces:**
- Consumes: the model reference on the `model.request` hook event (`event.model.variant`), read through a targeted feature-detect cast (never `as any`).
- Produces: the `x-opencode-model-variant` request header, and a pure `resolveAcpThoughtLevel(variantHeader, body)` in `transport.ts` that returns the header's tier when it is one of agy's four advertised values and otherwise falls back to `resolveAcpThinkingTier(body)`.

- [ ] **Step 1: Write the failing test** for `resolveAcpThoughtLevel`: header `"low"` -> `"low"`; header `"xhigh"` -> `"xhigh"`; header `"minimal"` / empty / unknown -> the body tier (or `undefined`); header present with a different body tier -> the header wins.
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp/transport.test.ts -t "resolveAcpThoughtLevel"` - expected FAIL.
- [ ] **Step 3: Implement** the hook forwarding and the header-first resolution; remove the temporary controller diagnostics.
- [ ] **Step 4: Run** the test, the full suite, the typecheck, and `verify_pipeline.py --fast` - all PASS.
- [ ] **Step 5: Commit** `fix(acp): take the selected variant from the model request hook`.

### Task 4: Per-turn config application in the runtime

**Files:**
- Modify: `src/plugin/acp/runtime.ts` (replace `applyThoughtLevel`, ~line 1175, and its 5 call sites; `AcpTurnInput`), `src/plugin/config/schema.ts:305` (default removal), regenerate `assets/antigravity.schema.json`
- Test: `src/plugin/acp/transport.test.ts` (fake-agy already records `setConfigOptionCalls`)

**Interfaces:**
- Consumes: `AcpTurnInput.thoughtLevel` (Task 3), `acpConfig.acp_thought_level` (now optional).
- Produces: `private applyTurnConfig(conn: AcpConnection, sessionId: string, input: { thoughtLevel?: string; mode?: string }): Promise<void>` - computes the effective `thought_level` as `input.thoughtLevel ?? acpConfig.acp_thought_level` (unset -> send nothing), diffs against `appliedConfig` (Map keyed by agy session id), applies diffs via `conn.setConfigOption`, clears a value's tracking entry on rejection so the next turn retries. `AcpTurnInput.mode?: string` is carried now and applied by the same mechanism (populated by Task 5). `forgetSession` drops the session's tracking entry.

- [ ] **Step 1: Write the failing test** (fake-agy, two turns, one session): turn 1 with a body carrying `thinkingLevel: "low"` records exactly one `("thought_level", "low")`; turn 2 with the same body records nothing new; turn 3 with the `xhigh` sentinel records one `("thought_level", "xhigh")`; with `setConfigOptionError` set, the turn still completes and the next turn retries the call.
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp/transport.test.ts -t "config option"` - expected FAIL.
- [ ] **Step 3: Implement** `applyTurnConfig` + the tracking map; delete `applyThoughtLevel`; change `acp_thought_level` to `z.enum([...]).optional()` and drop the defaults-table entry; run `npm run build:schema`.
- [ ] **Step 4: Run** `npx vitest run src/plugin/acp/transport.test.ts src/plugin/config/schema.test.ts` - expected PASS (schema parity included).
- [ ] **Step 5: Commit** `feat(acp): drive agy thought_level from the selected variant per turn`.

### Task 5: Agent-to-mode mapping

**Files:**
- Modify: `src/v2.ts` (`model.request` hook, ~line 928), `src/plugin/acp/transport.ts` (header read next to `sessionID`), `src/plugin/acp/runtime.ts` (`AcpTurnInput.mode` population)
- Test: `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `applyTurnConfig` (Task 4); `requestKindFromHeader` (existing).
- Produces: `resolveAcpMode(agentHeader: string | undefined, kind: AcpRequestKind): string | undefined` (exported from `transport.ts`) - `plan` only when `agentHeader === "plan"` AND `kind === "primary"`; every other agent or aux kind yields `undefined` (send nothing; agy default applies). The hook sets `event.headers["x-opencode-agent"] = event.agent` via a targeted feature-detect cast.

- [ ] **Step 1: Write the failing test**: header `"plan"` + primary kind resolves `"plan"`; header `"auto"`, `"accept-edits"`, `"build"`, and missing header resolve `undefined`; `"plan"` with kind `"title"` resolves `undefined`.
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp/transport.test.ts -t "resolveAcpMode"` - expected FAIL.
- [ ] **Step 3: Implement** the resolver, the hook header, and the `input.mode` population.
- [ ] **Step 4: Run** the test - expected PASS; then `npx vitest run src/plugin/acp/transport.test.ts` whole file - expected PASS.
- [ ] **Step 5: Commit** `feat(acp): map the plan agent to agy's plan session mode`.

### Task 6: Live regression and docs

**Files:**
- Modify: `script/test-acp-integration.mjs` (`ACP_MODEL` becomes the base family id `antigravity-acp/gemini-4-neon`), `README.md` (`acp_thought_level` row + variant note), `docs/ARCHITECTURE.md` (config table + per-turn application description), `CHANGELOG.md` (migration note: tiered ACP model ids are replaced by family ids with native variants; re-select the model once)

**Interfaces:**
- Consumes: everything above, already merged on the working branch.

- [ ] **Step 1: Update** `ACP_MODEL` and the docs rows; add the CHANGELOG migration note naming one old->new example (`antigravity-acp/gemini-4-hydrogen-high` -> `antigravity-acp/gemini-4-hydrogen` + variant `high`).
- [ ] **Step 2: Run** `python3 scripts/verify_pipeline.py --fast` - expected PASS (includes the doc drift gate and schema parity).
- [ ] **Step 3: Run** `node script/test-acp-integration.mjs` against real agy - expected: the narration, permission, MCP, thinking, and streaming scenarios stay green with the base-id model (same pass/fail profile as the recorded baseline: 13 passed, 3 not performed, 1 model-driven flake).
- [ ] **Step 4: Commit** `docs(acp): variant model migration and per-turn config documentation`.

## Execution notes

- Tasks 3-5 share `transport.ts`/`runtime.ts`; execute sequentially, not in parallel.
- Live variant-tier E2E: `opencode run` has no verified variant-selection syntax, so the variant path is pinned by the Task 3/4 wire-contract tests (the same body shapes the native path sees in production). An optional manual check during Task 6: select the variant in the TUI model picker and confirm agy's ACP server log records the `thought_level` switch.
