# agy Neutral Plugin Contract Design

- Date: 2026-12-25
- Status: Owner decisions recorded 2026-12-25 through a contract review grill; no implementation started; hook feasibility verified live in `docs/analysis/2026-12-25-agy-hooks-plugin-spike.md`
- Related: `docs/analysis/2026-12-25-agy-hooks-plugin-spike.md` (agy hooks evidence), `docs/analysis/2026-12-25-acp-tool-exposure-spike.md` (bridge mechanism evidence), `docs/COMPATIBILITY.md` (plugin classification), `docs/research/2026-12-20-agy-only-architecture.md` Section 11.3

## 1. Problem

Provider-neutral plugins such as `deid` protect content at OpenCode boundaries: semantic session hooks mask outbound prompts, `http.request` and `http.response` mask transport bodies and restore displayed output, and `tool.execute.before` plus `shell.create.before` restore placeholders before OpenCode executes a tool. When the selected model is `antigravity-acp/*`, those host hooks cover only the OpenCode side of the boundary:

- agy owns the agent loop and calls Google directly, so transport hooks never observe the model request.
- agy executes its own tools inside its runtime, so OpenCode tool and shell hooks never fire for them.
- No provider-neutral model-output hook exists, so display restoration has no hook surface.

Without an explicit contract, such plugins either run with silently reduced coverage or must refuse to run. Both outcomes need to be deliberate and visible.

## 2. Goals

1. A runtime-neutral plugin contract expressed as capabilities, not host hooks.
2. An ACP middleware layer inside `opencode-antigravity-acp` that implements the contract for outbound prompts and inbound display output.
3. An agy-side adapter built on agy's native plugin and lifecycle hooks for tool-argument restore and tool-result masking.
4. Fail-closed semantics: a plugin whose declared capabilities cannot be delivered must not run silently.
5. A canonical-versus-presentation state split so restored display text never reaches agy or Google.

## 3. Non-goals

- Rewriting the agy loop, replacing agy built-in tools by default, or proxying model traffic; the 2026-12-25 tool exposure boundary spec governs that surface.
- Binary or structured-result masking guarantees before spike evidence exists.
- Loading existing OpenCode plugins unmodified; plugins adopt the neutral-core-plus-adapters pattern.
- OpenCode core changes; display-only tool parts remain tracked by `anomalyco/opencode#73708`.

## 4. Contract

### 4.1 Neutral core

A plugin ships a pure core with no host imports:

```ts
interface NeutralPlugin {
  id: string
  capabilities: {
    outboundMask: boolean
    inboundDisplay: boolean
    toolArgRestore: boolean
    toolResultMask?: boolean
  }
  transformOutbound(input: OutboundInput): Promise<OutboundInput>
  transformInbound(update: InboundUpdate): Promise<InboundUpdate>
  beforeToolCall?(call: ToolCall): Promise<ToolCallDecision>
  afterToolResult?(result: ToolResult): Promise<ToolResultDecision>
}
```

`OutboundInput` covers system parts and message text. `InboundUpdate` covers assistant text chunks, thought chunks, and tool-call display fields. `ToolCallDecision` is allow-with-overwrites or deny-with-reason. `ToolResultDecision` is passthrough or replacement text.

### 4.2 Capability negotiation

The runtime publishes the surfaces it can enforce for the selected mode; the plugin declares the capabilities it requires. A session starts only when every required capability is covered:

- `partial` mode (default): agy built-ins stay active. Requires `outboundMask`, `inboundDisplay`, and `toolArgRestore`; `toolResultMask` is optional and reported.
- `strict` mode: additionally requires `toolResultMask` plus layered deny rules over sensitive built-in tools, because hook failures fail open (verified 2026-12-25).

An uncovered requirement fails the session or the provider registration with an explicit diagnostic; doctor reports the active mode and any uncovered capabilities.

Activation follows the deid OpenCode plugin's own behavior (owner decision 2026-12-25): when a deid vault is detected, the middleware activates automatically in `partial` mode. `acp_deid_integration` (boolean, default on) disables it entirely, and `acp_deid_mode` (`partial` | `strict`, default `partial`) selects the mode. `strict` additionally requires the hooks adapter to be provisioned; without it the session fails closed rather than silently degrading.

### 4.3 Adapters

- OpenCode adapter: maps the contract onto `ctx.session.hook` (`context`, `compaction`, `title`, `generate`), `http.request`/`http.response` when the host provides them, and `tool.execute.before`/`shell.create.before`. This is the existing `deid` behavior.
- ACP middleware adapter (this plugin): implements `transformOutbound` and `transformInbound` inside the ACP path, independent of the OpenCode host hooks.
- agy hooks adapter: provisions an agy plugin bundle per profile and maps `PreToolUse` to `beforeToolCall` and `PostToolUse` to `afterToolResult` through a local shim.

Hybrid plugins keep the neutral core in one place and add explicit adapters; they never ship as two independently auto-loaded plugins.

When the deid OpenCode plugin is also installed, outbound masking runs twice by design (owner decision 2026-12-25): its semantic hooks mask the OpenCode-side request, and the ACP middleware masks again before dispatch. Pseudonymize is idempotent (placeholders never match the value matchers), so the second pass is a no-op on already-masked text; both sides may allocate secret shapes and the merge is first-entry-wins. No presence detection is used, so coverage holds even when the OpenCode plugin is absent.

## 5. ACP middleware integration points

- Outbound: `AcpRuntime` transforms `systemPrompt` and prompt `contents` before `session/new`, `session/load`, `session/fork`, and `session/prompt`. Primary and auxiliary turns both pass through it. Masking runs before fingerprint computation, so the session map stores canonical (masked) fingerprints.
- Inbound: updates from `AcpConnection` pass through `transformInbound` before `SseSynthesizer`. Restoration applies to display fields only (assistant text, thought text, tool-call title, input, and output as displayed); canonical agy state is never rewritten. Strict-mode scanning must buffer across chunk boundaries the same way the SSE frame restorer does, so a value split across two updates is still matched.
- Re-masking: restored text stored in the host transcript is masked again on the next outbound turn. A vault change that makes a previously restored token unrestorable fails the turn with an explicit error instead of leaking.
- Establishment paths: `session/new`, `session/load`, `session/fork`, and replay all send canonical content.
- Permissions: permission-request resources are evaluated on canonical (masked) values; the tool-part or narration display path restores for the UI only.

## 6. agy hooks adapter

- Bundle: `<gemini-dir>/config/plugins/<plugin-dir>/plugin.json` plus a root `hooks.json` and shim scripts, provisioned per managed profile. `PLUGIN_DATA` holds per-profile state; verified live on agy 1.6.3.
- `PreToolUse` maps to `beforeToolCall`:
  - `overwrite` performs a shallow top-level merge, so MCP arguments must be replaced as a whole top-level `Arguments` object.
  - An unrestorable placeholder-shaped value denies the call with a reason (deid fail-closed posture), matching the live-verified deny path.
- `PostToolUse` maps to `afterToolResult`:
  - agy 1.6.3 delivers the original `result`; `overwriteResult` replaces it before the next model call, and the ACP transcript carries the masked value (verified live).
  - Replacement is a whole-string text operation; the masking itself stays in the plugin core.
  - Binary and media content does not travel through the result string (agy 1.6.3 sends a summary such as `Showing binary file of type image/png (MediaResolution=high)` and delivers the image as media), so text-result masking does not cover media.
- The shim process receives user text, tool arguments, and tool results on stdin. It must never log payload contents; only counters and health signals may be persisted to `PLUGIN_DATA`.
- Hook failure is fail-open (crash, timeout, malformed JSON; verified live). The adapter therefore records a per-event heartbeat in `PLUGIN_DATA` so doctor can surface a silent hook failure, and strict mode layers deny rules rather than trusting hooks alone.
- Vault access is resolved by environment, not by `$HOME`: inside a hook under a managed profile, `os.homedir()` points at the profile home and the default vault path does not exist (verified 2026-12-25). The adapter must bake an absolute `DEID_VAULT_PATH` into the provisioned hook command; inline env assignment in the command string reaches the shim (verified).
- The shim stays a plain per-invocation CLI: loading the real deid vault and building the engine costs about 16-18 ms in-process on agy 1.6.3 hook invocations (runner startup: bun ~2 ms, node ~28 ms), far below the default 30 s hook timeout. A resident daemon is unnecessary at current vault sizes.
- Vault topology (owner decision 2026-12-25): one vault shared by every profile, read through an absolute `DEID_VAULT_PATH` baked into the provisioned hook command. Shared topology keeps placeholders consistent across profiles and keeps host-side display restore correct regardless of which profile served the turn.
- Write ownership (owner decision 2026-12-25): the host process owns all writes to the main vault; the shim opens it read-only and persists newly allocated secret shapes as append-only records in its own state file under `PLUGIN_DATA`. The host merges shim state files when it builds its engine (first-entry-wins), so a shape allocated by a shim survives into the host's engine on the next turn.

## 7. Failure semantics

- `transformOutbound` failure fails the turn before any bytes reach agy.
- `transformInbound` failure degrades to masked display; restored text is never fabricated.
- `beforeToolCall` deny blocks the tool inside agy; the model sees the denial reason.
- `afterToolResult` failure is the residual fail-open risk (owner decision 2026-12-25): `partial` mode accepts it with heartbeat and doctor visibility and documents the leak path; `strict` mode adds inbound masking defense-in-depth, scanning the model stream for vault values, known shapes, and secret patterns (full ephemeral detection) before anything reaches the transcript. Full detection also masks model-generated example keys; that false-positive trade-off is part of the strict contract.
- Diagnostics never contain prompt bodies, tool arguments, results, or vault contents.

## 8. deid mapping

| deid capability | Contract surface | agy implementation | Evidence |
| --- | --- | --- | --- |
| Mask system prompt and messages | `transformOutbound` | ACP middleware before dispatch | design; OpenCode semantic hooks already cover the host side |
| Restore displayed output | `transformInbound` | ACP middleware on session updates | design; replaces the `http.response` dependence |
| Restore tool arguments | `beforeToolCall` | `PreToolUse` overwrite | live 2026-12-25 |
| Restore or refuse shell commands | `beforeToolCall` | `PreToolUse` overwrite or deny | live 2026-12-25 |
| Mask tool results | `afterToolResult` | `PostToolUse` `overwriteResult` | live 2026-12-25 (text results) |
| Per-profile secret state | core | `PLUGIN_DATA` per managed profile | live 2026-12-25 (env present) |

With this contract `deid` is classified as a hybrid plugin: neutral core, OpenCode adapter, ACP/agy adapter.

## 9. Spike gates before implementation

- G1 (done): hooks fire inside ACP sessions from the managed gemini dir, workspace `.agents`, and plugin bundles; overwrite, deny, and fail-open behavior recorded. Evidence: `docs/analysis/2026-12-25-agy-hooks-plugin-spike.md`.
- G2 (done): `PreToolUse` replaced the whole top-level `Arguments` object on `call_mcp_tool`; the MCP server received only the overwritten arguments, and `PostToolUse` masked the MCP result before the model replied.
- G3 (done, one gap): multi-line JSON results mask end to end; binary files do not flow through `result` (agy sends a summary string and delivers the image as media), so text-result masking cannot scrub media content.
- G4 (done): a hook killed at its timeout leaves the tool running (fail-open); two tool calls in one turn interleave `PreToolUse`/`PostToolUse` per call with correct per-call result isolation.
- G5 (open): fail-closed hook class. Organization-required hooks are documented as fail-closed; live verification needs org policy, so otherwise file an upstream request. Strict mode must layer deny rules until then.
- Deferred decision (owner, 2026-12-25): strict-mode handling of media and binary reads (deny via shim, accept a documented gap, or layered) is decided when the strict phase starts. It does not block the partial delivery.

## 10. Documentation and implementation follow-up

Delivery is phased (owner decision 2026-12-25): phase 1 ships the ACP middleware, the hooks adapter, and `partial` mode through the acceptance run below; phase 2 adds `strict` mode, including the inbound masking defense and the deferred media decision, after phase 1 is verified end-to-end.

When implementation starts, update together: `docs/COMPATIBILITY.md` (deid row and hybrid classification), `docs/ARCHITECTURE.md` (middleware and hooks adapter modules), settings schema for the plugin mode and allowlist, doctor report (active mode, uncovered capabilities, hook heartbeat health), and guardrail tests (masking before dispatch, canonical fingerprints, restored text never re-sent, auxiliary turns masked, strict mode refuses without coverage).

Acceptance requires an end-to-end run where a masked prompt reaches agy, a tool call is restored and executes on real values, the tool result is masked before the model sees it, and the display shows restored text without the restored form re-entering any agy payload.
