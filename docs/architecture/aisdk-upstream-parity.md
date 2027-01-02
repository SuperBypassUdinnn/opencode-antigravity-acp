# Stock Upstream Dual Path & AISDK LanguageModelV3 (`v0.2.0`)

Deep-dive companion to [docs/ARCHITECTURE.md](../ARCHITECTURE.md) documenting the
dual-path host architecture, the direct structured turn seam, the
`src/plugin/acp/aisdk/` adapter modules, action-aware tool narration, and Tier 1
zero-cache-miss live config reload.

## Dual-Path Host Selection

At setup the plugin classifies the OpenCode host by structural detection of
`ctx.session.toolPart` and `ctx.session.tool`:

- **Fork hosts** (either API present): stay on the existing `http.request` +
  `SseSynthesizer` path through `ProfileRequestRouter.fetch()` with
  `ctx.session.toolPart` native parts and direct `ctx.session.tool` execution.
  `acp_tool_display: "narration"` forces text narration instead; `"auto"` and
  `"native"` preserve native behavior.
- **Stock upstream OpenCode `2.7.0+` hosts** (neither API present): register
  `aisdk:opencode-antigravity-provider` and route model requests through
  `ctx.aisdk.hook("sdk" / "language", ...)` scoped to
  `{ providerID: "antigravity-provider" }`, which attaches `AcpLanguageModelV3`
  when `acp_tool_display` is not `"narration"` or the stock round-trip bridge is
  active. `acp_tool_display: "narration"` with an inactive bridge keeps
  `@opencode/ai/providers/google` and falls back to `http.request` +
  `SseSynthesizer` text narration.

## Direct Structured Turn Seam

To avoid double-serializing prompts (converting `LanguageModelV3Prompt` to fake
Gemini JSON and re-parsing synthetic SSE), both paths share a direct structured
turn seam:

- `ProfileRequestRouter.resolveTurnStack(sessionID, modelId)` runs the same
  profile resolution, persistent bench enforcement, and per-model stack lookup
  as `fetch()`, returning `{ profile, stack }`, and is exposed through
  `active-router.ts` (`setActiveTurnResolver` / `activeTurnResolver`) alongside
  `activeFetch`.
- `AcpTransport.startStructuredTurn(params, sink)` accepts parsed
  `{ modelId, contents, systemPrompt, headers, signal }` and runs the shared
  turn setup (`identity.resolve`, `acp_aux_requests === "skip"` rejection,
  `composeAcpModelId`, `resolveAcpThoughtLevel`, `resolveAcpMode`,
  `parseCompactionEpochHeader`, `cwdForSession`, `runtime.startTurn`,
  `recordVerifiedWindow`, `subagentSessions?.onParentTurnEnd`), returning the
  structured turn session. `AcpTransport.fetch()` delegates to this helper so
  business logic is never duplicated.

## `src/plugin/acp/aisdk/` Modules

- `prompt-converter.ts`: `convertV3PromptToGemini` converts a
  `LanguageModelV3Prompt` into `{ systemPrompt?, contents: GeminiContent[] }`,
  handling `system`/`user`/`assistant`/`tool` roles, `file` parts as
  `inlineData`, `reasoning` parts as `thought: true`, and `tool-call` /
  `tool-result` parts as `functionCall` / `functionResponse` so
  `AcpSessionMap` fingerprints stay stable across turn strategies.
- `stream-adapter.ts`: `AcpV3StreamAdapter` owns the per-step
  `LanguageModelV3StreamPart` emission lifecycle: text/reasoning blocks with
  deterministic monotonic IDs, native tool parts (`providerExecuted: true`) with
  per-`toolCallId` name locking, retained `rawInput`/`spec` across sparse
  `tool_call_update` frames, bridged-call deduplication, unified diff patches
  via `buildDiffMetadata` for `edit` calls, ASCII checklists for `todowrite`,
  and occupancy-derived usage on turn completion.
- `language-model.ts`: `createAcpLanguageModelV3` implements `LanguageModelV3`
  (`specificationVersion: "v3"`, `provider: "antigravity-provider"`), wrapping
  `doStream`/`doGenerate` over the structured turn seam, handing off buffered
  early updates to live `onUpdate` delivery, and wiring `ReadableStream.cancel()`
  to `handle.cancel?.()`.
- `history-sanitizer.ts`: `sanitizeProviderExecutedHistory` is the pure
  surgical sanitizer for `anomalyco/opencode#57044`, registered unscoped across
  `context`, `compaction`, `title`, and `generate` hooks. It converts
  Antigravity `providerExecuted` tool parts into bounded text summaries on
  cross-provider switches and auxiliary requests while leaving regular OpenCode
  tool calls and foreign provider native server tools untouched.
- `round-trip-coordinator.ts`: `RoundTripCoordinator` is a per-session
  turn-bridge state machine managing suspended host-tool calls, 25 ms
  micro-batch coalescing (max 8 calls), 256-frame update buffering, resume
  matching, and fail-closed teardown across the five anti-deadlock failure modes
  (stream cancel, orphaned user prompt, session delete/archive, 5-minute
  watchdog timeout, `agy` turn failure, and plugin disposal).
- `round-trip-adapter.ts`: `createRoundTripSessionToolAdapter` implements
  `SessionToolAPI` (`definitions()` + `execute()`) backed by live session tool
  snapshots (`RoundTripToolCatalog`, splitting MCP namespaces strictly on `"__"`)
  and `RoundTripCoordinator`.

## Action-Aware Tool Narration

`formatStructuredToolNarration` (with `formatStructuredToolFailure`) produces
distinct action + target lines per `toolCallId` (`[tool] read <path>`,
`[tool] write <path>`, `[tool] edit <path>`, `[tool] shell <command>`,
`[tool] mcp <server>/<tool>`, `[tool] todowrite (<N> items)`, etc.) for both
`summary` (one concise line per call, capped at 100 chars) and `full` (every
distinct `toolCallId`/`status` transition with bounded detail) modes. A
per-`toolCallId` identity cache retains the canonical action across sparse
`tool_call_update` frames so distinct tools sharing a generic `File <path>`
title never narrate identically and `full`-mode deduplication never drops
distinct calls.

## Tier 1 Zero-Cache-Miss Live Config Reload

`src/plugin/config/live-config.ts` provides `createLiveConfigRef`, a
`LiveConfigRef` (`current()`, `refresh()`, `subscribe()`) that tracks user and
project config file fingerprints (`mtimeMs` + `size`) and calls
`loadConfigState` only when changed or on explicit `refresh()`. `src/v2.ts`
refreshes it immediately on `SettingsService.save()` (via `onSaved`). All Tier 1
keys (`acp_tool_display`, `acp_tool_narration`, `acp_permission_fallback`,
`acp_compaction_strategy`, `acp_thought_level`, `acp_aux_requests`,
`acp_max_concurrent_children`, `acp_revert_*`, `acp_subagent_shadow_sessions`,
`acp_native_*_guard/allowlist`) apply on the next turn with zero restart, zero
`agy` respawn, and zero prompt-cache-miss risk. Tier 2/3 keys continue marking
`restartPending` in `SettingsService`.
