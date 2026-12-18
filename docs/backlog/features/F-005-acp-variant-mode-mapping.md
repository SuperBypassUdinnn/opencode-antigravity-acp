# Feature Log: F-005 ACP Variant and Session Mode Mapping

- **Parent Plan**: [`.planning/05-acp-variant-mode-mapping.md`](../../../.planning/05-acp-variant-mode-mapping.md)
- **Target Issue**: - (feature branch `acp-variant-mode`)
- **Status**: Done
- **Author**: AI Agent / Developer

## 1. Problem Statement & Scope

The `antigravity-acp` provider advertised every thinking tier as a separate model, and the plugin applied `thought_level` once per agy session from `acp_thought_level`, whose zod default was `"high"`. A user who picked an `xhigh` (or `low`/`medium`) model in OpenCode therefore got `high` instead. agy's third per-session config option, `mode`, was never set, so the OpenCode `plan` agent did not reach agy.

In scope: the ACP model catalog, the per-turn `thought_level` application, the agent-to-mode mapping, the configuration default, and the documentation. Out of scope: the native `antigravity` provider, the F-004 `[tool]` narration contract, and any change to the permission path.

## 2. Implementation Checklist

- [x] Group the tiered ACP catalog into one OpenCode model per family with native variants (`xhigh` on the `XHIGH_TIER_BUDGET = 65536` budget sentinel, as the native path does).
- [x] Take the selected variant from the model reference the `model.request` hook receives and forward it as `x-opencode-model-variant`; keep the request body's thinking configuration as a fallback.
- [x] Apply `thought_level` per turn from the variant, sending only the difference from the last applied value per agy session; a rejected option never fails the turn and retries next turn.
- [x] Make `acp_thought_level` an optional override with no default; regenerate the published JSON schema.
- [x] Map the OpenCode `plan` agent to agy's `plan` mode for primary requests; never send `accept-edits` or `auto`.
- [x] Co-evolve the affected unit and integration assertions without weakening them.
- [x] Update `README.md`, `CHANGELOG.md`, `docs/ARCHITECTURE.md`, the plan, the parent plan, and this feature log.

## 3. Objective Verification Matrix

| Command | Result | Notes |
| :--- | :--- | :--- |
| `npm run typecheck` | PASS | Strict TypeScript, no `as any`. |
| `npm test` | PASS | 1862 tests across 81 files. |
| `python3 scripts/verify_pipeline.py --fast` | PASS | typecheck, knip, doc drift, schema parity. |
| `python3 scripts/sync_backlog_status.py --check` | PASS | Plan and backlog parity verified. |
| Live variant probe (stock OpenCode 2.6.3 + real agy 1.5.32) | PASS | `--model=antigravity-acp/gemini-4-neon#low` made agy receive `session/set_config_option` and switch to `Gemini 4 Neon (Low)`; `#high` switched to `Gemini 4 Neon (High)`. |
| `node script/test-acp-integration.mjs` | 13 passed, 1 failed, 3 not performed | Same profile as the recorded baseline: the single failure is the model-driven headless-question scenario (agy backend stream stalls silently, reproducible on the base commit), and the three not performed are the auto-allow permission environment and the non-elicited single-select question. No assertion was weakened or deleted. |

## 4. Rulings

- **Variant source.** The selected variant does not reach the request body on stock OpenCode 2.6.3 (live probe: `providerOptions` null, `generationConfig` without a thinking config for both the base model and `#low`), because the core resolves a variant into `model.settings`/`model.body`, which the AI SDK google provider does not turn into a REST-body thinking config. The `model.request` hook does see `event.model.variant`, so the hook forwards it as `x-opencode-model-variant` and the transport resolves the tier header-first, with the body as a fallback. Cost if wrong: one extra header and a fallback branch, both inert on hosts that ignore them.
- **Tier value set.** `thought_level` is limited to agy's advertised values (`low`, `medium`, `high`, `xhigh`). Any other variant id is ignored, so an unknown tier never sends an invalid value to agy. Cost if wrong: a family that publishes another tier keeps agy's default level.
- **Mode mapping is deliberately narrow.** Only the exact agent id `plan` maps to agy's `plan` mode. `accept-edits` and `auto` are excluded because they approve edits inside agy without asking OpenCode, which would bypass the permission gateway; a custom OpenCode agent named `auto` therefore still resolves to no mode. Cost if wrong: a user expecting agy's auto-approval must enable `acp_auto_approve` explicitly.
- **Per-session diffing.** The runtime tracks the last applied values per agy session and sends only the difference, so a reused session whose variant changes mid-session gets exactly one `session/set_config_option`. The tracking entries are cleared when the agy sessions die (identity invalidation, connection replacement or death, runtime dispose), and a rejected option clears its own entry so the next turn retries. Cost if wrong: one redundant `session/set_config_option` after a rejected option.
