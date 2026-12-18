# Design: ACP Variant Mapping and Session Mode Mapping

- **Date**: 2026-12-18
- **Parent audit**: `docs/analysis/2026-12-18-agy-config-mapping-audit.md` (findings 2.1 and 2.2)
- **Scope**: plugin-only changes on the `antigravity-acp` path. No OpenCode core dependency; everything works on a stock core.
- **Status**: design, pending approval.

## 1. Problem

1. The ACP catalog exposes every thinking tier as a separate model (`gemini-4-neon-high`, ...), while OpenCode has a native model-variant mechanism. The native `antigravity` provider already collapses tiered ids into one model per family with `variants: { thinkingLevel }` (`buildAccountModelDefinitions`), and the selected variant reaches the request as a Google thinking config that `extractVariantThinkingConfig` reads. The ACP path ignores this mechanism.
2. Because `applyThoughtLevel` always runs after `session/set_model` with `acp_thought_level`'s zod default `"high"`, selecting a non-high tier model in OpenCode is silently forced back to `high`.
3. agy advertises a third per-session config option, `mode` (`default`/`accept-edits`/`auto`/`plan`), which the plugin never sets; sessions are pinned to `default`.

## 2. Goals

- G1: one OpenCode model per tiered ACP family, using OpenCode's native variants for the tiers.
- G2: the selected variant drives agy's `thought_level` per turn; `acp_thought_level` becomes an explicit override only (no default).
- G3: the OpenCode agent drives agy's session `mode`, with a safe, narrow mapping.
- G4: mid-session changes (variant or agent switch between turns) take effect on the next turn without respawning the agy session.

## 3. Non-goals

- Mapping agy's `accept-edits`/`auto` modes (see 6.3 - permission-bypass risk).
- Any change to the native `antigravity` provider path.
- Mapping any other agy configuration from the audit (sections 3 and 4 there).

## 4. Catalog: native variants for ACP families

Today `ACP_STATIC_CATALOG` and the live agy discovery list tiered ids, and `v2.ts` registers each as its own OpenCode model. The design keeps the wire catalog tiered (it mirrors what agy advertises) and changes registration:

- Group tiered ids by family with the existing suffix grammar (`-(minimal|low|medium|high|xhigh)`; reuse `CATALOG_TIER_SUFFIX`/`TIER_ORDER` by exporting them from `models-v2.ts` or a small shared helper).
- Register one model per family under `antigravity-acp`: id = family base (`gemini-4-neon`), name = display name without the tier label, limits from a representative tier (prefer `high`, same rule as the native path), and
  `variants: { [tier]: { thinkingLevel: tier } }` for every tier observed in discovery (or in the static catalog when discovery is unavailable).
- Ids whose suffix is not a thinking tier (Orchestrator `neon`/`carbon`/`argon`, bare bases) stay separate models without variants.
- The static catalog stays tiered; grouping happens only at registration time, so discovery merging is unchanged.

## 5. Request flow: variant to thought_level

1. The selected variant is read from the model reference the plugin's `model.request` hook receives (`event.model.variant`, through a targeted feature-detect cast) and forwarded to the transport as the `x-opencode-model-variant` header. This is the authoritative source: a live probe against stock OpenCode 2.6.3 showed that a variant selection never reaches the request body (the core resolves a variant into `model.settings`/`model.body`, which the AI SDK google provider does not turn into a REST-body thinking config), while the hook sees the selected variant.
2. The transport resolves the tier header-first: a header value is accepted only when it is one of agy's advertised values (`low`, `medium`, `high`, `xhigh`), and any other variant id is ignored so an unknown tier never sends an invalid value. The request body stays a fallback: `extractVariantThinkingConfig(providerOptions, generationConfig)` (existing helper), then `thinkingLevel ?? budgetToGemini3Level(thinkingBudget)`, where the budget channel maps the native path's `xhigh` sentinel (`XHIGH_TIER_BUDGET = 65536`) back to `xhigh`.
3. The resolved tier travels to the runtime as part of the turn input (new optional field `thoughtLevel` on `AcpTurnInput`).
4. `AcpRuntime` tracks, per agy session id, the last applied `{ thoughtLevel, mode }`. Before prompting (every establishment and reuse path), it applies `session/set_config_option` only for values that differ from what the session last received. A rejected option is swallowed with the existing warning policy; a rejection also clears the tracking entry so the next turn retries.
5. `session/set_model` receives the base family id (which is now the URL model id). The existing one-shot full-id fallback stays for robustness but is no longer on the tiered-id path.
6. Precedence: variant-derived tier wins; `acp_thought_level` overrides it only when explicitly configured. With neither present, agy's own default (`high`) applies and the plugin sends nothing. `acp_thought_level`'s zod default is removed (`.optional()`); existing configs that set it keep working.

## 6. Agent to mode mapping

### 6.1 Agent transport

The `model.request` hook (which already injects `x-opencode-session-id` and `x-opencode-acp-kind`) additionally injects `x-opencode-agent` from `event.agent`, feature-detected at runtime (the pinned `@opencode/plugin` types may not declare it; use the same loose-cast pattern as the other host bridges). The transport reads it next to the session id.

### 6.2 Mapping rule

- Agent id `plan` maps to agy mode `plan`.
- Every other agent (including unknown/custom ids and a missing header) maps to `default`.
- Aux request kinds (`title`, `compaction`, `generate`) never set a mode: their aux agy sessions stay at agy's default, so plan semantics do not leak into title generation.

### 6.3 Why `accept-edits`/`auto` are excluded

Both modes make agy approve file edits (and, for `auto`, safe commands) without asking. That would bypass the plugin's permission gateway, which answers every agy tool request from OpenCode's permission rules - the security boundary of the ACP path. Mode therefore only carries intent semantics (`plan`), never approval semantics; approvals stay exclusively with the permission gateway. `acp_auto_approve` remains the only explicit full-bypass knob.

## 7. Compatibility

- Saved selections of old tiered ids (`antigravity-acp/gemini-4-hydrogen-high`) stop resolving once the ids collapse; users re-select the model once. A CHANGELOG migration note documents this. Disabled alias models were considered and rejected (unclear picker semantics for an extra surface).
- Persisted `AcpSessionRecord.modelID` may hold old tiered ids; the field is informational and every turn re-issues `set_model` from the current request, so stale values are harmless.
- Removing the `acp_thought_level` default is invisible to users who never set it (agy's own default is also `high`) and fixes tier selection for everyone else.

## 8. Verification

- Unit (fake agy, which already records `setConfigOptionCalls`):
  - Family grouping of discovered tiered ids into models with variants; non-tier ids untouched.
  - Tier extraction from both body shapes (`providerOptions.google` overlay and `generationConfig.thinkingConfig`), including the `xhigh` budget sentinel.
  - Per-turn config application: variant switch between turns on a reused session issues exactly one `set_config_option` with the new value; a rejection clears tracking and retries next turn.
  - Mode mapping: `plan` agent sets `plan`; other agents and missing headers set `default`; aux kinds set nothing; `accept-edits`/`auto` are never sent.
- Live E2E (`script/test-acp-integration.mjs` scenarios against real agy, stock core): a turn with a variant model and a turn under the plan agent; assert agy's ACP server log records the `thought_level` / `mode` config switches; existing narration, permission, MCP, thinking, and streaming scenarios stay green.
- Regression: full Vitest suite, `verify_pipeline.py --fast`, and the F-004 narration contract.

## 9. Rollout

1. Commit A: catalog collapse + variant-derived `thought_level` (G1, G2, G4) including the `acp_thought_level` default change.
2. Commit B: agent-to-mode mapping (G3) behind the same per-turn application point.
Both are plugin-only; each is independently verifiable with the harnesses above.
