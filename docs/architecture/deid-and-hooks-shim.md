# Deid Outbound Masking, Inbound Restore, and Hooks Adapter Shim

Detailed design reference extracted from [ARCHITECTURE.md](../ARCHITECTURE.md). Covers partial and strict deid modes, outbound/inbound transforms, strict-mode scanning, heartbeat watching, shim provisioning, and the JSONL diagnostics sink.

## Activation and modes

When `acp_deid_integration` is enabled and `detectVault` finds a deid vault, `ProfileRuntimeManager.createStack` runs `createDeidActivation` before constructing the transport/runtime (fail-closed: a `DeidActivationError` on provisioning failure prevents stack creation). Both `partial` and `strict` modes provision under the persistent gemini root and build the host engine whose `shim-state.jsonl` lives beside the heartbeat under `<geminiRoot>/antigravity-cli/plugin_data/deid-adapter/`.

In `strict` mode:
- `ProfileRuntimeManager` forwards `acp_deid_strict_media_extensions` (via `resolveStrictMediaList`) and `acp_deid_strict_deny_tools` into `createDeidActivation`.
- `transformInbound` composes `createChunkRestorer` hold-back (for message/thought chunks) with `createDeidScanner.restoreAndScan` (restored values stay readable; leaks outside restored spans are masked with `[REDACTED:deid]`; scanner failures degrade to restore-only with a once-per-session `warn` diagnostic).
- `capabilities()` reports `mode: "strict"`, `denyRulesArmed: true`, and `inboundScanActive: true` (`partial` leaves the scanner off and reports both strict flags `false`).

On turn completion, `AcpRuntime` invokes `postTurn` in a `finally` block with the agy session id and a sink emitter: `createDeidActivation` clears and flushes only that session's chunk restorers (so concurrent sessions on the same profile stack stay untouched), then advances the heartbeat watch.

## Outbound and inbound transforms

On every turn, `AcpRuntime.establishAndDispatch` applies the outbound transform immediately after `filterReasoningParts` and before session planning: system prompt and message contents (including string payloads inside `functionCall.args`, `functionResponse.response`, `fileData.fileUri`, and unrecognized part shapes, leaving binary `inlineData` untouched) are pseudonymized. An `engine()` throw fails the turn before `conn.prompt` is dispatched. Auxiliary turns pass through the same path.

Every emitted session update passes through the inbound transform inside `AcpConnection.emitUpdate` (covering SSE-sourced and connection-synthetic updates). It restores only display fields (`title`, `content` text, `output`/`rawOutput`, and recursive bounded-depth `rawInput`) and degrades to the original masked update with a diagnostic on failure; permission server requests never pass through it.

## Strict-mode scanner and heartbeat watch

Pure strict-mode defaults, `buildStrictPosture`, and list normalization live in `src/plugin/deid/strict-settings.ts` (`DEFAULT_STRICT_MEDIA_EXTENSIONS`, `BUILTIN_EXFIL_TOOL_NAMES`, `resolveStrictMediaList`, `normalizeStringList`). `DeidEngine.findValueSpans` exposes non-overlapping, sorted, case-insensitive vault value match spans; `DeidHostEngine.customPrefixes()` returns compiled vault custom prefixes.

`src/plugin/deid/scan.ts` (`DEID_REDACTION_MARKER = "[REDACTED:deid]"`, `createDeidScanner`) runs `restoreAndScan` in a single pure pass: it locates placeholder shapes via `src/plugin/deid/shape-patterns.ts` (shared with `shim-core.ts` and `transform.ts`), restores recognized shapes with `engine.restoreShape(shape, true)` while marking their intervals as protected spans, collects vault value spans, built-in/custom secret spans, and remaining unrestorable shapes on restored text, drops matches overlapping protected spans, merges remaining overlaps, and replaces them right-to-left with `[REDACTED:deid]`. Throws degrade to the original masked update (`onScanFailure` once per activation).

`src/plugin/deid/strict-watch.ts` (`createStrictWatch`) diffs counter-only shim heartbeat records in `postTurn()` to emit single-shot `warn` diagnostics when hook errors increase or tool calls occur without the `pre` counter advancing, while staying quiet on deny-only updates and missing files.

## Hooks adapter shim (`shim-core.ts`, `shim.ts`, `provision.ts`)

The shim runs as a spawned executable: argv `pre`/`post`, one stdin JSON payload, decision JSON on stdout, always exit `0`.

- `buildShimEngine` validates `DEID_VAULT_PATH` structurally via `isVault` (`vault.ts`) before building the engine from vault + `DEID_SHIM_STATE`. Unreadable/malformed vaults throw `DeidVaultError`, handled as the fail-open residual (`{}` on stdout, exit `0`, incremented `error` heartbeat counter). Payload content is never written to disk.
- `isPlainObject` is defined once in `shim-core.ts` and imported by `shim.ts`. Heartbeat records are counter-only (`version: 1`, ISO `lastEventAt`, `pre`/`post`/`deny`/`error` counts).
- In strict mode, `readShimDenyPolicy` parses `DEID_MEDIA_DENY` and `DEID_DENY_TOOLS` CSV env vars; a policy is armed whenever either env key is present (even empty). `handlePreToolCall` evaluates `staticDenyDecision` first (force-deny tool names, then media extensions recursively under `PATH_ARG_KEYS`) even when `engine` is `null` (`post` fails open immediately without an engine). When engine and policy are both present, `exfilDenyDecision` denies `BUILTIN_EXFIL_TOOL_NAMES` calls whose restored arguments contain unrestorable shapes or vault value spans. Deny reasons never include path or vault values.
- `provisionHooksBundle` creates `<geminiRoot>/config/plugins/deid-adapter/` and the shim data dir (mode `0700`), writes `plugin.json` and `hooks.json` (timeout 25, single-quoted env vars, omitting deny CSV keys in partial mode), resolves the shim via `resolveShimJsPath` (`dist/src/plugin/deid/shim.js`), and resolves the root via `resolveGeminiRoot` (`acp_gemini_dir` for `custom`; `managedGeminiDir()` for `managed`; `<profile.home>/.gemini` for non-builtin named profiles using `mcpScope: "inherit"`; `isolated` and builtin `inherit` are rejected). Rewrite is idempotent and byte-identical.

## Shared hook bundle ordering

The `deid-adapter`, `subagent-reporter`, and `policy-enforcer` bundles are provisioned side by side under `<geminiRoot>/config/plugins/`. Live agy 1.6.4 probes showed bundle evaluation order is deterministic (lexicographic by bundle name: `deid-adapter` before `policy-enforcer`), a `deny` always wins across bundles, and a deny from an earlier hook short-circuits later hooks. Separate bundles are therefore safe without a single orchestration shim. See [tool-display-and-bridge.md](tool-display-and-bridge.md) for the policy-enforcer guard contract.

## Diagnostics file sink

`configureFileSink` (`src/plugin/logger.ts`) wires an always-on JSONL diagnostics file at `<stateDir>/logs/diagnostics.log` (directory `0700`, file `0600`). Every `warn` and `error` entry is appended even when console and TUI logging are disabled; failed appends or unusable directories are dropped silently so logging never breaks requests.

## Live E2E checks

In `script/test-acp-engine.ts`:
- `deid` drives a real `agy acp` turn against a disposable vault and gemini root to verify outbound prompt masking, restored tool execution, masked tool result to the model, and restored display vs masked canonical transcript.
- `deid-strict` verifies masked text-file read, `.png` `read_file` denial with reason, and `[REDACTED:deid]` redaction of echoed raw canaries.
