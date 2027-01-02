# Design Specification: Stock Upstream OpenCode Full Parity (`v0.2.0`)

- **Date:** 2027-01-02
- **Status:** Approved
- **Target Release:** `v0.2.0`
- **Minimum Host Floor:** OpenCode `2.7.0+`
- **Path:** Architectural (single unified specification, staged implementation plan)

## 1. Purpose, Goals, and Non-Goals

### 1.1 Problem Statement

On OpenCode fork builds exposing `ctx.session.toolPart`, `ctx.session.tool`, `ctx.session.shadow`, and `ctx.mcp`, `opencode-antigravity-provider` delivers native display-only tool parts with structured edit diffs, progressive mid-turn usage, loopback host-tool/Code Mode bridging, interactive question forms, and live cache-state badges.

On stock upstream OpenCode (`anomalyco/opencode` `v2.7.0+`), those fork-only host APIs are absent:
- Tool calls fall back to `[tool]` text narration (`acp_tool_narration`), with no native tool cards in TUI, Web, or Desktop.
- Host-tool and Code Mode bridging (`acp_tool_expose`, `acp_native_subagent_guard`, `acp_native_shell_guard`) is locked because `ctx.session.tool.{execute,definitions}` is unavailable.
- Emitting AI SDK `providerExecuted: true` tool parts without cross-provider history sanitization triggers provider-switch and compaction failures tracked upstream in `anomalyco/opencode#57044`.

### 1.2 Goals

1. **Native tool cards on stock upstream OpenCode `2.7.0+`** via OpenCode's standard `ctx.aisdk.hook("language", ...)` contract (`LanguageModelV3`), with unified diff output for `edit` calls, ASCII checklists for `todowrite`, and a clean config escape hatch (`acp_tool_display`).
2. **Action-aware tool narration and true live turn-scoped reload** for `acp_tool_narration` (`summary` vs `full` vs `off`) and `acp_tool_display`, fixing the bug where distinct tools (`read_file`, `write_file`, `edit_file`) narrated identical `[tool] File <path>` lines and where switching `acp_tool_narration` mid-session did not take effect until restart.
3. **Zero regression on OpenCode fork hosts** via automatic dual-path routing: fork hosts continue using `http.request` Gemini SSE + `ctx.session.toolPart` + direct `ctx.session.tool`.
4. **Cross-provider and auxiliary safety (`#57044`)** via an unscoped global history sanitizer on `context`, `compaction`, `title`, and `generate` hooks that converts Antigravity `providerExecuted` tool parts into bounded text summaries before handing history to other providers or auxiliary requests.
5. **Stock upstream host-tool and Code Mode bridging** by reusing `LocalToolBridgeServer`, `opencode-tools`, `allowlist`, `HARD_DENYLIST`, and `policy-enforcer` through a suspended-HTTP round-trip adapter (`finishReason: "tool-calls"`) with deterministic anti-deadlock guarantees.
6. **Honest host-capability reporting** across `SettingsService`, `DoctorReport`, the `Upgrade to Fork` TUI notice, and repository documentation, raising the documented OpenCode floor to `2.7.0+`.

### 1.3 Non-Goals

- No Desktop (Rune) or Web custom dashboard UI surfaces (TUI remains the dashboard surface).
- No modifications to OpenCode core packages.
- No unification/removal of the fork `http.request` Gemini SSE path (fork progressive mid-turn usage and display-only `ctx.session.toolPart` stay intact).
- No automatic failover, credential pooling, or non-`agy` inference paths.

## 2. Host Classification & Dual-Path Architecture

```mermaid
flowchart TD
    Host["OpenCode 2.7.0+ Host"] --> Detect{"Has ctx.session.toolPart OR ctx.session.tool?"}
    Detect -- "Yes (Fork Host)" --> ForkPath["Fork Path (Unchanged): http.request + SseSynthesizer + ctx.session.toolPart + Direct SessionToolAPI"]
    Detect -- "No (Stock Upstream)" --> DisplayCheck{"acp_tool_display == 'narration' AND stock bridge inactive?"}
    DisplayCheck -- "Yes (Escape Hatch)" --> FallbackSSE["Fallback Path: http.request + SseSynthesizer (Text Narration)"]
    DisplayCheck -- "No (Default)" --> StockV3["Stock Path: ctx.aisdk.hook('language') -> AcpLanguageModelV3"]
    StockV3 --> Router["ProfileRequestRouter.resolveTurnStack()"]
    ForkPath --> RouterFetch["ProfileRequestRouter.fetch()"]
    FallbackSSE --> RouterFetch
    Router --> Runtime["AcpTransport.startStructuredTurn() -> AcpRuntime.startTurn()"]
    RouterFetch --> Runtime
```

### 2.1 Dual-Path Selection Rules (`src/v2.ts`)

Host classification reuses the existing structural detection in `src/v2.ts`:
- `isForkHost = toolPartAPI !== undefined || sessionToolAPI !== undefined`
- On **fork hosts** (`isForkHost === true`):
  - `ctx.aisdk.hook("language", ...)` is NOT registered.
  - Requests continue through `ctx.session.hook("http.request", ...)` -> `ProfileRequestRouter.fetch()` -> `SseSynthesizer`.
  - `acp_tool_display` is respected if set to `"narration"` (forcing narration instead of `ctx.session.toolPart`), while `"auto"` and `"native"` preserve existing native `ctx.session.toolPart` behavior.
- On **stock upstream hosts** (`isForkHost === false`):
  - The provider keeps `package: "@opencode/ai/providers/google"` so OpenCode's built-in `runSDK` resolves normally without adding runtime dependencies, and `ctx.aisdk.hook("language", ...)` (scoped to `{ providerID: ACP_PROVIDER_ID }`) attaches `AcpLanguageModelV3` whenever `useLanguageModelV3` is true.
  - `useLanguageModelV3` is true when `acp_tool_display !== "narration"` OR the stock round-trip bridge server is active.
  - When `acp_tool_display === "narration"` and the stock round-trip bridge is inactive, `ctx.aisdk.hook("language", ...)` leaves `event.language` untouched so requests fall back cleanly to `http.request` + `SseSynthesizer` (full escape hatch).
  - When `acp_tool_display === "narration"` and the stock round-trip bridge IS active, `AcpLanguageModelV3` runs the round-trip bridge for exposed host tools while rendering `agy`'s own tools as text narration (`acp_tool_narration`).

### 2.2 Direct Runtime Seam (`src/plugin/profiles/router.ts`, `src/plugin/acp/transport.ts`)

To avoid double-serialization (converting `LanguageModelV3Prompt` to fake Gemini JSON and re-parsing synthetic SSE), we add a direct structured turn seam shared by both paths:

- **`ProfileRequestRouter.resolveTurnStack(sessionID: string | undefined, modelId: string)`**:
  - Executes the exact same profile resolution (`resolveProfile`), persistent bench enforcement (`throwIfBenched`), and per-model stack lookup (`manager.getStackForModel`) as `fetch()`, returning `{ profile, stack }`.
  - Exposed through `active-router.ts` via location-scoped registration alongside `activeFetch`, preserving hot-reload generation safety.
- **`AcpTransport.startStructuredTurn(params: StructuredTurnParams, sink: AcpTurnSink)`**:
  - Accepts parsed `{ modelId, contents, systemPrompt, headers, signal }` and runs the shared turn setup: `identity.resolve`, `acp_aux_requests === "skip"` rejection, `composeAcpModelId`, `resolveAcpThoughtLevel`, `resolveAcpMode`, `parseCompactionEpochHeader`, `cwdForSession`, `runtime.startTurn`, `recordVerifiedWindow`, and `subagentSessions?.onParentTurnEnd`.
  - Returns `{ handle, key, requestKind, isCompaction, modelId, promptEstimateTokens, recordVerifiedWindow }`.
  - `AcpTransport.fetch()` delegates to this same helper so business logic is never duplicated.

## 3. `AcpLanguageModelV3` Adapter & Native Tool Display (`src/plugin/acp/aisdk/`)

### 3.1 Module Layout

New cohesive directory `src/plugin/acp/aisdk/` (all modules host-free except where explicitly consuming `@ai-sdk/provider` types):
- `prompt-converter.ts`: Converts `LanguageModelV3Prompt` into `{ systemPrompt?: string; contents: GeminiContent[] }`.
- `stream-adapter.ts`: Translates `AcpUpdate` notifications and turn outcomes into `LanguageModelV3StreamPart` events on a `ReadableStream`.
- `language-model.ts`: Implements `LanguageModelV3` (`specificationVersion: "v3"`, `provider: "antigravity-provider"`, `modelId`, `supportedUrls`, `doStream`, `doGenerate`).
- `history-sanitizer.ts`: Pure surgical sanitizer for `anomalyco/opencode#57044`.
- `round-trip-coordinator.ts`: Per-session turn-bridge state machine managing suspended host-tool calls, micro-batch coalescing, resume matching, and fail-closed teardown.
- `round-trip-adapter.ts`: Implements `SessionToolAPI` (`definitions()` + `execute()`) backed by live session tool snapshots and `RoundTripCoordinator`.

### 3.2 Prompt Conversion (`prompt-converter.ts`)

`convertV3PromptToGemini(prompt: LanguageModelV3Prompt)` produces `{ systemPrompt?: string; contents: GeminiContent[] }`:
- `role: "system"`: joined with `"\n\n"` into `systemPrompt`.
- `role: "user"`: converts `text` parts to `{ text }` and `file` parts (`Uint8Array` or base64 string) to `{ inlineData: { mimeType, data } }`.
- `role: "assistant"`: converts `text` parts to `{ text }`, `reasoning` parts to `{ text, thought: true }`, and `tool-call` / `tool-result` parts into deterministic `GeminiPart` representations (`functionCall` / `functionResponse`) so `AcpSessionMap` fingerprints stay stable across `delta`, `replayFresh`, and `freshCompaction`.
- `role: "tool"`: converts `tool-result` parts into `user` role `functionResponse` parts matching Gemini wire conventions, ensuring `AcpSessionMap` turn planning behaves identically to the HTTP path.
- Variant and headers: `options.headers` (carrying `x-opencode-session-id`, `x-opencode-acp-kind`, `x-opencode-model-variant`, `x-opencode-agent`) and `options.providerOptions` flow directly into `AcpTransport.startStructuredTurn`.

### 3.3 Stream Translation & Tool Display (`stream-adapter.ts`)

`AcpV3StreamAdapter` owns the per-step `LanguageModelV3StreamPart` emission lifecycle:
- **Text & reasoning blocks:** Opens `text-start` / `reasoning-start` lazily with deterministic monotonic block IDs (`text-0`, `reasoning-0`, ...), streams `text-delta` / `reasoning-delta`, and closes any open block (`text-end` / `reasoning-end`) before switching block types, emitting tool events, or finishing.
- **Native tool parts (`providerExecuted: true`):** Active when `!isCompaction && toolDisplayMode === "native"`.
  - **Tool name stability invariant:** On first observation of a `toolCallId`, resolves `spec = mapToolForDisplay(name, kind)` and locks `spec.name` in an in-turn map (`lockedToolNames.set(callId, spec.name)`). Every subsequent event for that `callId` reuses the locked name, preventing OpenCode's `Tool input name changed` runtime panic.
  - **Bridged-call deduplication:** When `bridgedCalls?.consumeHandled(sessionID, rawName)` matches a `call_mcp_tool(opencode-tools, ...)` call that was dispatched to the round-trip bridge, the wrapper ACP tool card is suppressed so the user sees only OpenCode's native tool card for the host tool. Pre-bridge failures (tool denied or errored before reaching `LocalToolBridgeServer`) remain visible.
  - **Event sequence:**
    1. First observation: emits `tool-input-start { id: callId, toolName, providerExecuted: true, providerMetadata: ACP_TOOL_METADATA }`.
    2. Terminal status (`completed`, `failed`, `error`): emits `tool-input-end { id: callId }`, `tool-call { toolCallId: callId, toolName, input: JSON.stringify(redactedInput ?? {}), providerExecuted: true, providerMetadata: ACP_TOOL_METADATA }`, and `tool-result { toolCallId: callId, toolName, result: formattedOutput, isError, providerExecuted: true, providerMetadata: ACP_TOOL_METADATA }`.
  - **Output formatting (`#70022` compensation):**
    - `edit` family (`spec.diff === true`): formats unified diff blocks from `extractDiffs(observation.content)` directly into `result` text (falling back to `extractTextContent` when no diff blocks are present).
    - `todowrite` / `update_steps` (`spec.todo === true`): formats normalized checklist output via `normalizeTodoInput` and `formatTodoOutput`.
    - All other tools: bounded redacted output via `extractTextContent(observation.content)` (falling back to title/status).
  - **Provider metadata tag:** Every plugin-emitted `providerExecuted` stream part carries `providerMetadata: { antigravity: { acpTool: true } }` so the global `#57044` sanitizer can identify plugin-originated tool parts surgically.
- **Narration mode inside `AcpLanguageModelV3`:** When `isCompaction` is true (forced narration `"off"`) or `acp_tool_display === "narration"` (while round-trip bridge keeps `AcpLanguageModelV3` active), `agy` tool calls emit `text-delta` lines via `formatToolNarration` (matching `SseSynthesizer` newline-separation rules) and never emit `providerExecuted` tool parts.
- **Turn completion, usage, and errors:**
  - Tracks occupancy and cumulative `turnUsage` using the shared accounting helpers (`resolveTurnUsage`, `diffStepUsage`, `hasUsageAdvanced`, `clampOccupancyPromptTokens`).
  - On `onTurnDone`: closes any still-open `tool-input-start` blocks with synthetic terminal `tool-call`/`tool-result` (`isError: true` if cancelled/incomplete), closes open text/reasoning blocks, records `verifiedWindow` (when `!isCompaction`), and emits `finish` with `{ finishReason: { unified: "stop", raw: stopReason }, usage: { inputTokens: { total, noCache, cacheRead, cacheWrite }, outputTokens: { total, text, reasoning } } }`.
  - On `fail(error)`: closes open blocks and emits `{ type: "error", error }` before closing the stream.
  - On `doGenerate`: collects the stream from `doStream` into a `LanguageModelV3GenerateResult` for non-streaming callers.
- **Cancellation:** Because OpenCode `2.7.0`'s `aisdk.ts` cancels turns by breaking `for await` and calling `ReadableStream.cancel()` (rather than populating `options.abortSignal`), the `ReadableStream`'s `cancel()` callback is wired directly to `handle.cancel?.()` and `RoundTripCoordinator.onStreamCancel()`.

### 3.4 Action-Aware Tool Narration & Live Turn-Scoped Reload (`src/plugin/acp/tool-display.ts`, `dialect.ts`, `synthesizer.ts`, `stream-adapter.ts`)

Investigation of live narration sessions revealed three defects in the existing narration path that affect both `SseSynthesizer` and narration fallback inside `AcpLanguageModelV3`:
1. **Identical labels across distinct tools:** `agy` emits the generic title `"File <path>"` for `read_file`, `write_file`, and `edit_file`, while `SseSynthesizer` previously dropped `name`, `kind`, `rawInput`, and `content` when calling `formatToolNarration`, producing identical `[tool] File <path>` lines for create, read, and edit operations.
2. **Turn-scoped config frozen at startup:** `acp_tool_narration` is declared `applies: "turn"` in `registry.ts`, but `src/v2.ts` captured it once at plugin startup and baked it into `ProfileRuntimeManager`, so switching `summary` to `full` in `/ag -> Settings` had zero effect until OpenCode restarted.
3. **Sparse-update & cross-call deduplication bug in `full` mode:** `SseSynthesizer` deduplicated `full` mode by `(titleStr, statusStr)` instead of `(toolCallId, statusStr)` and did not remember the initial tool identity across sparse `tool_call_update` frames.

All three are fixed uniformly for both `SseSynthesizer` and `AcpV3StreamAdapter`:
- **Capture `kind` in `AcpToolCallObservation` (`src/plugin/acp/ports.ts`):** Forward `u.update["kind"]` alongside `name`, `title`, `status`, `rawInput`, and `content`, and pass `(name, kind)` to `mapToolForDisplay`.
- **Per-`toolCallId` identity cache:** Remember `{ canonicalName, targetLabel, redactedInput }` on the initial `tool_call` frame for each `toolCallId` so sparse `tool_call_update` frames (carrying only `toolCallId` + `status` + `content`) retain the exact action and target.
- **Canonical action + target formatting across all mapped and unmapped tools:**
  - `read`: `[tool] read <path>` (appending `(L<offset>-<end>)` when line bounds are present)
  - `write`: `[tool] write <path>`
  - `edit`: `[tool] edit <path>`
  - `shell`: `[tool] shell <command>` (or `toolSummary` when present)
  - `grep` / `glob`: `[tool] grep "<pattern>"` / `[tool] glob "<pattern>"` (plus `in <path>` when present)
  - `websearch` / `webfetch`: `[tool] websearch "<query>"` / `[tool] webfetch <url>`
  - `subagent`: `[tool] subagent (<agent>) <description>`
  - `call_mcp_tool`: `[tool] mcp <server>/<tool>`
  - `list_resources` / `read_resource`: `[tool] <name> <server>` (+ `<uri>` when present)
  - `todowrite`: `[tool] todowrite (<N> items)`
  - `question`: `[tool] question`
  - `manage_subagents` / `manage_task` / `swarm` / `schedule` / `define_subagent` / `send_message` / `run_workflow`: `[tool] <name> <action/primary redacted arg>`
  - Unmapped tools: `[tool] <canonicalName> <cleanTitle>` (stripping generic `"File "` duplication when a canonical path is already shown; never collapsing distinct tool names to bare `File <path>`).
- **Distinct `summary` vs `full` modes:**
  - `summary`: one concise line per `toolCallId` (`[tool] <action> <target>`, capped at 100 chars), plus a single failure line if the call transitions to a failure status.
  - `full`: emits every distinct `(toolCallId, status)` transition (`[tool] <action> <target> (<status>)`) without dropping distinct tool calls that share a title, and appends concise bounded detail on terminal updates (for `edit`: `+add/-del` summary or short unified diff excerpt; for `todowrite`: checklist preview; for `shell`/`call_mcp_tool`/errors: bounded single-line output or error excerpt <= 200 chars).
- **Zero-cache-miss Tier 1 live config hot-reload (`LiveConfigRef`):** `src/v2.ts` maintains a lightweight `LiveConfigRef` refreshed immediately on `SettingsService.save()` (via an `onSaved` hook) plus a cheap user/project file `mtimeMs` check at turn start. Every Tier 1 setting that does not alter `agy` spawn flags, MCP tool declarations, or prompt prefixes applies immediately on the very next turn with **0% prompt-cache-miss risk**: `acp_tool_display`, `acp_tool_narration`, `acp_permission_fallback`, `acp_compaction_strategy`, `acp_thought_level`, `acp_aux_requests`, `acp_max_concurrent_children` (calling `childRegistry.setLimit()`), `acp_revert_checkpoints`, `acp_revert_max_forks_per_process`, `acp_revert_prune_on_recycle`, `acp_subagent_shadow_sessions`, `acp_native_subagent_guard`, `acp_native_subagent_allowlist`, `acp_native_shell_guard`, and `acp_native_shell_allowlist` (updating the provisioned `policy-enforcer/state.json` atomically). Tier 2 (tool/MCP/deid surface changes that invalidate prompt caches) and Tier 3 (`agy` spawn flags) continue marking `restartPending` in `SettingsService` so changing them never triggers silent mid-session cache misses.

## 4. Global `#57044` History Sanitizer (`src/plugin/acp/aisdk/history-sanitizer.ts`)

### 4.1 Hook Registration (`src/v2.ts`)

`src/v2.ts` registers unscoped (no `providerID` filter) `ctx.session.hook` listeners on `"context"`, `"compaction"`, `"title"`, and `"generate"`.

**Fast path:** If scanning `event.messages` finds zero parts with `providerExecuted === true`, the listener returns immediately with zero allocations and zero mutations.

### 4.2 Activation & Surgical Matching

`sanitizeProviderExecutedHistory(messages, { targetProviderID, kind })` runs when:
- `targetProviderID !== ACP_PROVIDER_ID` (the user switched to another provider such as Anthropic, OpenAI, or Google mid-session), **or**
- `kind !== "primary"` (`compaction`, `title`, or `generate` auxiliary requests).

When targeting a non-Antigravity provider, a `providerExecuted: true` part is sanitized if:
- it carries `providerMetadata?.antigravity?.acpTool === true` (or `native?.antigravity?.acpTool === true`), **or**
- it is a `providerExecuted: true` part whose `toolName` matches the plugin's canonical ACP tool family and carries no foreign provider-specific metadata (protecting sessions with historical untagged parts while avoiding stripping native server tools owned by the target provider itself, such as Anthropic `web_search` when staying on Anthropic).

Regular OpenCode-executed tool calls (`providerExecuted !== true`) are never modified.

### 4.3 Transformation Rules

1. Index all matching `providerExecuted: true` `tool-result` parts by `toolCallId` (whether inline inside `assistant` messages or in trailing `role: "tool"` messages).
2. For each matching `providerExecuted: true` `tool-call` part in an `assistant` message:
   - Render a bounded one-line text summary:
     `[Previous tool: <name>(<brief redacted input <= 120 chars>) -> <status>: <truncated output <= 300 chars>]`
   - Replace the `tool-call` (and any inline matching `tool-result`) with a standard `{ type: "text", text }` part in place (coalescing adjacent summary lines cleanly).
3. Remove all sanitized `providerExecuted: true` `tool-result` parts from `role: "tool"` messages.
4. Remove any `role: "tool"` message whose `content` array becomes empty after sanitization (preventing empty-tool-message rejections from target SDKs).
5. Preserve all non-matching parts, message ordering, and non-empty `assistant` messages intact.

## 5. Stock Round-Trip Host-Tool Bridge & Anti-Deadlock State Machine

### 5.1 Reusing `LocalToolBridgeServer` via `RoundTripSessionToolAdapter`

On stock upstream OpenCode (`sessionToolAPI === undefined`), the plugin does not introduce a second MCP bridge server. Instead, `src/v2.ts` constructs `RoundTripSessionToolAdapter` implementing the existing `SessionToolAPI` contract (`src/plugin/expose/host-server.ts`):

- **`definitions()`**:
  - Reads the live `SessionToolDefinition[]` catalog captured per OpenCode session from `event.tools` inside the `context` hook (which executes BEFORE `doStream` and `agy`'s `session/new` -> `tools/list` request) and refreshed from `options.tools` inside `doStream()`.
  - Normalizes each tool's `id`, `name`, optional `namespace` (derived from OpenCode's MCP tool naming convention), `description`, and `inputSchema`.
  - Passes through the exact existing `LocalToolBridgeServer` `filterExposedTools(allowlist)`, `HARD_DENYLIST`, and `selectMcpToolDefinitions` filters, plus `policy-enforcer` Mode A guards.
- **`execute({ sessionID, tool, input, callID })`**:
  - Delegates to `RoundTripCoordinator.suspendCall(sessionID, { callID, tool, input })`.
  - Auxiliary requests (`isAux: true`) and compacting sessions (`isSessionCompacting(sessionID)`) continue to be rejected at the `LocalToolBridgeServer` boundary with HTTP 403/error before reaching `execute()`.

### 5.2 Suspend / Resume Lifecycle (`RoundTripCoordinator`)

```mermaid
sequenceDiagram
    participant OC as OpenCode Host (2.7.0+)
    participant V3 as AcpLanguageModelV3
    participant Coord as RoundTripCoordinator
    participant Bridge as LocalToolBridgeServer
    participant Agy as agy acp child

    OC->>V3: doStream #1 (user prompt)
    V3->>Coord: tryResume(sessionID) -> none
    V3->>Agy: startStructuredTurn() + TurnStreamBridge
    Agy-->>Bridge: POST /tools/call (opencode-tools: shell/subagent/execute/...)
    Bridge->>Coord: suspendCall(sessionID, call)
    Note over Coord: Coalesce parallel calls (25 ms, max 8)
    Coord->>V3: emit tool-call (providerExecuted: false) + finishReason: "tool-calls"
    V3-->>OC: close step #1 stream (closingForRoundTrip = true)
    OC->>OC: permission.assert() + native host tool execution
    OC->>V3: doStream #2 (prompt tail has tool-result)
    V3->>Coord: tryResume(sessionID, prompt) -> match callID(s)
    Coord->>V3: attach new stream controller + drain bufferedUpdates
    Coord-->>Bridge: resolve suspended Promise(s) with SessionToolExecuteResult
    Bridge-->>Agy: HTTP 200 JSON tool result
    Agy-->>V3: resume streaming same ACP turn -> finishReason: "stop"
    V3-->>OC: close final stream with occupancy-derived usage
```

Key state-machine invariants inside `TurnStreamBridge` (one active bridge per `openCodeSessionID`):
1. **Micro-batch coalescing:** When the first `suspendCall` arrives while streaming `agy`, a 25 ms timer (capped at 8 calls per batch) collects concurrent parallel MCP calls issued in the same model step. When the timer fires or cap is reached, all calls in the batch are emitted as `tool-call { toolCallId, toolName, input: JSON.stringify(input ?? {}), providerExecuted: false }` followed by `finish { finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_STEP_USAGE }`.
2. **Overflow queuing:** If another `POST /tools/call` arrives after the step stream has already closed with `finishReason: "tool-calls"` (while OpenCode is executing the first batch), it is appended to `queuedCalls`. On the next `doStream()` resumption, `queuedCalls` are dispatched in the next round-trip batch after resolving the completed batch.
3. **Update buffering:** Any `AcpUpdate` frames emitted by `agy` while no stream controller is attached (between step #1 close and step #2 attach) are stored in `bufferedUpdates` (bounded FIFO cap: 256 updates; oldest non-usage text/progress dropped with diagnostic warning if exceeded) and flushed immediately upon step #2 attach.
4. **Result conversion:** `tryResume` parses matching `role: "tool"` `tool-result` parts from the prompt tail, converting `text`, `json`, `content`, `error-text`, and `error-json` outputs into `SessionToolExecuteResult` (`status: "completed"` or `status: "error"`).

### 5.3 Anti-Deadlock Failure-Mode Matrix

| Failure Mode | Trigger | Deterministic Fail-Closed Action |
| --- | --- | --- |
| **F1: Mid-stream cancel** | `ReadableStream.cancel()` fires while `closingForRoundTrip === false` | Immediately reject all `pendingCalls` and `queuedCalls` with `{ status: "error", error: { message: "Turn cancelled by user" } }`, invoke `handle.cancel?.()`, clear timers, remove `TurnStreamBridge`. |
| **F2a: Orphaned round-trip on new user prompt** | User interrupts OpenCode while host tool runs; next `doStream()` ends with `role: "user"` or mismatched `toolCallId`s | `tryResume` detects mismatch, tears down orphaned `TurnStreamBridge` (rejects pending calls + calls `handle.cancel?.()` + waits bounded cleanup) before starting the new turn. |
| **F2b: Session deleted/archived** | `ctx.event.subscribe` delivers `session.deleted` or `session.archived` | `coordinator.abortSession(sessionID, "Session closed")` immediately rejects pending calls, cancels `agy`, and removes bridge state. |
| **F2c: Host never resumes** | Per-call watchdog timer expires (default `ROUND_TRIP_TIMEOUT_MS = 300_000`, 5 minutes, injectable in tests) | Watchdog rejects suspended call with timeout error, sends `handle.cancel?.()`, and tears down `TurnStreamBridge` so neither the HTTP socket nor `agy` child can hang. |
| **F3: `agy` child crashes/errors while suspended** | `handle.done` settles while `pendingCalls` is non-empty | Reject all pending calls with `{ status: "error", error: { message: "ACP turn terminated before tool result delivery" } }`, emit `{ type: "error", error }` on attached controller if present, remove bridge state. |
| **F4: Loopback HTTP socket timeout** | Long interactive/subagent tool (> 30 s) inside `POST /tools/call` | `LocalToolBridgeServer` keeps `BRIDGE_HEADERS_TIMEOUT_MS` (10 s) for slow-header protection and caps body read time, while `/tools/call` response wait is governed by the 5-minute coordinator watchdog (`res.setTimeout(0)` after request body is fully parsed) instead of prematurely severing at 30 s. |
| **F5: Plugin disposal** | `cleanup()` runs on OpenCode reload/shutdown | `coordinator.dispose()` aborts all active `TurnStreamBridge` instances and rejects all pending Promises prior to `bridgeServer.close()`. |

## 6. Configuration, Settings, Doctor, and TUI Updates

### 6.1 Configuration Registry (`src/plugin/config/registry.ts`)

Add one Config v3 setting key:

| Key | Schema | Default | Channel | Applies | Scope | Risk |
| --- | --- | --- | --- | --- | --- | --- |
| `acp_tool_display` | `z.enum(["auto", "native", "narration"])` | `"auto"` | `acp-config` | `turn` | `both` | `normal` |

Behavior:
- `"auto"` (default): uses `ctx.session.toolPart` on fork hosts and `LanguageModelV3` native tool parts (`providerExecuted: true`) on stock upstream OpenCode `2.7.0+`.
- `"native"`: explicitly requests native tool parts (`ctx.session.toolPart` on fork, `LanguageModelV3` on stock); falls back to narration only if neither capability exists.
- `"narration"`: forces text narration (`acp_tool_narration`); on stock upstream with the round-trip bridge inactive, bypasses `LanguageModelV3` completely and uses the `http.request` SSE path.

Synchronize `docs/SETTINGS.md`, `assets/antigravity.schema.json` (`npm run build:schema`), and `src/tui/setting-metadata.ts` in the same change so the `settings-registry` doc-drift check stays green.

### 6.2 `SettingsService` & `planBridge` Capability Unlocks

- `HostCapabilities` (`src/plugin/settings-service.ts`) adds `languageModelBridge?: boolean` (true on stock upstream `2.7.0+` when `ctx.aisdk.hook` is available).
- On stock upstream `2.7.0+`:
  - **Unlocked:** `acp_tool_expose`, `acp_tool_expose_allowlist`, `acp_native_subagent_guard`, `acp_native_subagent_allowlist`, `acp_native_shell_guard`, `acp_native_shell_allowlist`.
  - **`acp_mcp_transport` (`src/plugin/expose/bridge-plan.ts`):**
    - `"auto"` continues to resolve to `"native"` on stock upstream (preserving stock OpenCode's native MCP mirroring for external MCP servers).
    - Explicit `"bridge"` now succeeds in **tools-only** degraded mode via `RoundTripSessionToolAdapter` (`surfaces: ["tools"]`, `degraded: true`, `missingHostApis: ["ctx.mcp"]`), instead of failing closed with `missing_session_tool`.
    - `acp_tool_expose: true` with non-empty `acp_tool_expose_allowlist` starts `LocalToolBridgeServer` backed by `RoundTripSessionToolAdapter` even when `acp_mcp_transport` resolves to `"native"`.
  - **Remains fork-only (locked on stock):** `acp_subagent_shadow_sessions` (requires `ctx.session.shadow`).

### 6.3 Doctor Diagnostics (`src/plugin/doctor.ts`) & TUI Notice (`src/tui/panels.ts`)

- `DoctorReport.toolParts` adds:
  - `provider: "tool-part" | "aisdk-v3" | "narration"`
  - `displaySetting: "auto" | "native" | "narration"`
- `DoctorReport.expose` adds:
  - `executionMode: "direct" | "round-trip" | "unavailable"`
- `UPSTREAM_FORK_NOTICE` and `showForkUpgrade` (`src/tui/panels.ts`) remain visible on stock upstream hosts (preserving the `paddingTop={1}` blank row and `textWarning` highlight), updated to accurately enumerate the capabilities that remain fork-only in `v0.2.0`:
  - structured edit diff cards (`anomalyco/opencode#70022`)
  - progressive mid-turn token usage updates
  - zero-round-trip `ctx.session.tool` execution and MCP resources/prompts (`ctx.mcp`)
  - interactive question forms (`ctx.session.form`)
  - shadow subagent sessions (`ctx.session.shadow`)
  - live cache-state footer badge (`sessionCacheState`)
- Documentation floor (`docs/COMPATIBILITY.md`, `README.md`, `docs/ARCHITECTURE.md`) updates from `2.6.7+` to `2.7.0+`.

## 7. Contract Impact Enumeration (Contract-First Gate)

Per repository contract-first governance, every governing contract is accounted for explicitly before planning or implementation:

| Contract | Impact | Required Action & Sequencing |
| --- | --- | --- |
| `docs/api/openapi.yaml` | **No change** | OpenAPI covers only the placeholder `/health` contract; no public HTTP endpoints are added or altered (loopback `LocalToolBridgeServer` is internal). |
| `docs/DATABASE_SCHEMA.md` | **No change** | No database schema file or new `ctx.storage` schema keys are added or altered. |
| `GLOSSARY.md` | **Update required** | Add canonical terms for **AISDK LanguageModelV3 path**, **History sanitizer**, **Round-trip tool bridge**, and **Tool display mode (`acp_tool_display`)** before dependent implementation tasks begin. |

## 8. Testing & Verification Strategy

### 8.1 Automated Vitest Suites (Unit & Integration)

Colocated `*.test.ts` suites covering:
- `src/plugin/acp/aisdk/prompt-converter.test.ts`: system/user/assistant/tool message conversion, image/file inlineData, reasoning parts, fingerprint determinism with `AcpSessionMap`.
- `src/plugin/acp/aisdk/stream-adapter.test.ts`: text/reasoning block lifecycle, `toolName` stability lock across mutating updates, `edit` unified diff formatting, `todowrite` ASCII checklist formatting, bridged-call suppression vs pre-bridge error visibility, `providerMetadata.antigravity.acpTool` tagging, usage accounting parity with `SseSynthesizer`, compaction tool suppression, and `narration` mode inside `AcpLanguageModelV3`.
- `src/plugin/acp/aisdk/language-model.test.ts`: `doStream` / `doGenerate`, header/variant forwarding, `ReadableStream.cancel()` propagation, error streaming.
- `src/plugin/acp/aisdk/history-sanitizer.test.ts`: zero-cost fast path, cross-provider switch sanitization, aux (`compaction`/`title`/`generate`) sanitization, preservation of regular OpenCode tool parts and foreign provider native `providerExecuted` tools, empty `role: "tool"` message removal.
- `src/plugin/acp/aisdk/round-trip-coordinator.test.ts` & `round-trip-adapter.test.ts`: single call suspend/resume, parallel micro-batch coalescing (25 ms / cap 8), overflow queuing, update buffering during suspension, result conversion (text/json/error), and all 5 anti-deadlock failure modes (F1 stream cancel, F2a orphaned prompt mismatch, F2b `session.deleted`/`session.archived`, F2c 5-minute watchdog timeout, F3 `agy` turn failure, F4 socket timeout, F5 `dispose()`).
- Updated suites: `src/plugin/acp/dialect.test.ts`, `src/plugin/acp/tool-display.test.ts`, `src/plugin/acp/synthesizer.test.ts` (distinct narration for `read`/`write`/`edit` and all tool families, `summary` vs `full` distinction, sparse update identity retention, per-`toolCallId` dedup), `src/plugin/expose/bridge-plan.test.ts`, `src/plugin/settings-service.test.ts`, `src/plugin/doctor.test.ts`, `src/tui/panels.test.ts`, `src/plugin/profiles/router.test.ts`, `src/plugin/acp/transport.test.ts` (dynamic per-turn `acp_tool_display` / `acp_tool_narration` reload), and `src/v2.test.ts` (dual-path routing, escape hatch, unscoped sanitizer hooks, fork non-regression).

### 8.2 Pipeline & Live E2E Acceptance

- **Governance pipeline:** `python3 scripts/verify_pipeline.py --no-cache` (Vitest, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, doc drift including `settings-registry` parity, ledger validation, `npm audit` 0 critical).
- **Live E2E on stock upstream `opencode v2.7.0`:**
  1. Native tool cards rendered via `aisdk-v3` (no `[tool]` narration lines) and unified diff present on `edit` tool results.
  2. Escape hatch `acp_tool_display: "narration"` reverts to narration without error.
  3. Round-trip host tool execution (`acp_tool_expose: true`) completes end-to-end; mid-round-trip abort/cancel exits cleanly with zero orphaned `agy` child processes.
  4. `#57044` history sanitization verified across compaction/title/provider-switch simulation.
- **Live regression on fork `opencode v2.7.0-fork.6`:**
  - Verify fork path stays on `http.request` + `ctx.session.toolPart` + direct `ctx.session.tool` + live `sessionCacheState` with zero regressions.

## 9. Implementation Phasing (Preview for Plan)

1. **Phase 0 (Contract-First):** Update `GLOSSARY.md` with canonical `v0.2.0` terms.
2. **Phase 1 (Dual-Path, `AcpLanguageModelV3`, Action-Aware Narration & Tier 1 `LiveConfigRef`):** Direct turn seam (`ProfileRequestRouter` + `AcpTransport`), `acp_tool_display` config + schema/docs parity, `LiveConfigRef` zero-cache-miss hot-reload for all Tier 1 turn/policy settings, action-aware narration formatter (`tool-display.ts` / `dialect.ts` / `synthesizer.ts`), `prompt-converter`, `stream-adapter`, `language-model`, and `v2.ts` dual-path hook registration.
3. **Phase 2 (`#57044` Global History Sanitizer):** `history-sanitizer.ts` and unscoped `context`/`compaction`/`title`/`generate` hook registration in `v2.ts`.
4. **Phase 3 (Stock Round-Trip Bridge & Anti-Deadlock):** `round-trip-coordinator.ts`, `round-trip-adapter.ts`, `LocalToolBridgeServer` long-response timeout guard, `bridge-plan.ts` stock bridge support, and `v2.ts` lifecycle wiring.
5. **Phase 4 (Settings, Doctor, TUI, Docs & E2E):** `SettingsService` unlocks, `DoctorReport` extensions, `Upgrade to Fork` copy refresh, `2.7.0+` floor documentation, full pipeline verification, and live stock + fork E2E runs.

