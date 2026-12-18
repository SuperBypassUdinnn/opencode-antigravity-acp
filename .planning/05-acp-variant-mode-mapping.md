# Plan 05: ACP Variant and Session Mode Mapping

- **Target Issues**: - (feature branch `acp-variant-mode`)
- **Status**: Done
- **Primary Stack**: TypeScript (OpenCode plugin), agy CLI over ACP

## 1. Context & Objectives

The `antigravity-acp` provider advertises every thinking tier as a separate model (`gemini-4-neon-high`, `gemini-4-neon-low`, ...). The OpenCode core has a native model-variant mechanism that the native `antigravity` provider already uses: one model per family plus `variants` that carry the thinking configuration.

Two problems followed from the tiered ACP catalog:

1. The plugin applied `thought_level` once per agy session from its own `acp_tool_narration`-sibling setting `acp_thought_level`, whose zod default was `"high"`. That silently overrode the tier the user picked in OpenCode.
2. agy advertises a third per-session config option, `mode` (`default`/`accept-edits`/`auto`/`plan`), which the plugin never set; sessions were pinned to `default` regardless of the OpenCode agent.

The objective: register the ACP catalog as family models with native variants, drive agy's `thought_level` from the selected variant per turn, and map the OpenCode `plan` agent to agy's `plan` mode.

## 2. Design Summary

- **Catalog**: tiered ACP ids are grouped per family (grammar `-(minimal|low|medium|high|xhigh)$`); each family registers one OpenCode model whose `variants` carry the tier (`xhigh` rides the `XHIGH_TIER_BUDGET = 65536` budget sentinel, as the native path does).
- **Variant source**: the selected variant is taken from the model reference the plugin's `model.request` hook receives and forwards as `x-opencode-model-variant`. The request body's thinking configuration remains a fallback. A live probe against stock OpenCode 2.6.3 showed that a variant selection never reaches the body (`providerOptions` null, `generationConfig` without a tier), while the hook sees the selected variant.
- **Per-turn application**: `AcpRuntime` tracks the last applied `{ thoughtLevel, mode }` per agy session and sends only the difference, so a reused session whose variant changes mid-session gets exactly one `session/set_config_option`. A rejected option never fails the turn and retries on the next turn.
- **Mode mapping**: agent `plan` maps to agy mode `plan` for primary requests only. `accept-edits` and `auto` are never sent: they would approve edits inside agy without asking OpenCode, bypassing the permission gateway.

## 3. Verification

- Unit: family grouping, tier extraction (both body shapes and the `xhigh` sentinel), header-first variant resolution, per-turn diffing, rejection retry, mode mapping.
- Live (stock OpenCode 2.6.3 + real agy 1.5.32): a new session with `--model=antigravity-acp/gemini-4-neon#low` made agy receive `session/set_config_option` and switch to `Gemini 4 Neon (Low)`; the same with `#high` switched to `Gemini 4 Neon (High)`.
- Full integration suite: profile identical to the recorded baseline (13 PASS, 1 known model-driven flake, 3 NOT PERFORMED).

Feature log: [`docs/backlog/features/F-005-acp-variant-mode-mapping.md`](../docs/backlog/features/F-005-acp-variant-mode-mapping.md)

Parent plan: [`02-agy-acp-integration.md`](./02-agy-acp-integration.md)
