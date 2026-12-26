# ACP OpenCode Tool Exposure Boundary Design

- Date: 2026-12-25
- Status: Approved policy; no implementation started; bridge feasibility spike required before implementation
- Supersedes: the blanket tool-forwarding prohibition in `docs/superpowers/specs/2026-12-20-agy-only-implementation-design.md` (Section 1 non-goals, Section 3 component boundary, Section 7.1 loop invariants, and Section 7.1.1 tool display note)
- Related: `docs/research/2026-12-20-agy-only-architecture.md` (Sections 3.2, 3.5, and 7.1), `docs/analysis/2026-12-15-agy-opencode-integration-feasibility.md`, and the local PR #68406 analysis

## 1. Context

The previous architecture treated two separate rules as one constraint:

1. agy must keep its own agent loop, built-in tools, and MCP mirror.
2. OpenCode tool definitions must never be forwarded into agy.

The second rule was conservative because the policy surface around tool exposure is a gray area. The policy research in this repository shows the more precise boundary:

- The Antigravity Additional Terms Section 6 permits wrapping the unmodified harness through ACP, calling it as a tool or subagent from another harness, and configuring it through supported extension mechanisms such as MCP servers, plugins, hooks, skills, and prompt extensions.
- Section 6(b) prohibits repurposing the harness as a raw model proxy for an external agent loop or inference backend.

The practical line is therefore ownership of the agent loop, not the mere presence of OpenCode tools inside agy. agy may receive additional tools through supported extension mechanisms while it continues to decide when and how to call them. OpenCode must not take over the loop and use agy only as an inference backend.

This decision does not by itself fix the observed question bridge, context accounting, cached-token reporting, governance rule duplication, or native tool display problems. Those remain separate engineering workstreams where they are not caused by tool exposure.

## 2. Decision

The blanket prohibition on forwarding OpenCode tool definitions into agy is replaced by the following policy.

### Allowed

- agy keeps its own agent loop, built-in tools (`read_file`, `write_file`, `run_command`, `ask_question`, and the rest of its native tool surface), and MCP mirror.
- OpenCode may expose additional tools to agy as MCP tools or through another supported ACP extension mechanism.
- Tool exposure is opt-in and allowlisted. It is disabled by default.
- The exposed set focuses on tools agy does not already provide, such as the OpenCode question tool, LSP tools, custom plugin tools, and other OpenCode-only capabilities.
- Every bridged tool call passes through the OpenCode permission and hook pipeline used for normal OpenCode tool execution.
- Bridged calls should appear as native OpenCode tool parts when the host executes them through the normal tool pipeline; agy-native tool calls use display-only tool parts when the host exposes the upstream capability (`anomalyco/opencode#73708`), with text narration as the fallback.
- MCP servers remain mirrored directly into agy with their enabled/disabled status respected.

### Forbidden

- Using agy as a raw model proxy for an OpenCode-driven agent loop, where OpenCode supplies tool definitions, executes tool calls, and uses agy only to generate model responses.
- Disabling, replacing, or bypassing agy's own agent loop or built-in tools as a default behavior of tool exposure.
- Bypassing OpenCode permissions, approval target binding, or auxiliary-session tool isolation.
- Forwarding duplicate implementations of agy built-ins by default in a way that leaves the model with two conflicting names for the same operation.
- Running workspace tools in auxiliary (`title`, `compaction`, `generate`) sessions.
- Shipping a tool bridge that relies on undocumented host internals or silently fails open when a permission check or host API is unavailable.

## 3. Invariants

- I1: agy owns the primary agent loop for every primary turn and executes the tool calls it decides to make.
- I2: OpenCode tools reach agy only through a supported extension boundary (MCP or a documented ACP extension), never by converting agy into a raw inference endpoint.
- I3: Tool exposure is configured by an explicit opt-in setting and an allowlist. An empty or missing configuration exposes no OpenCode tools.
- I4: A bridged tool call is authorized through the existing OpenCode permission gateway. A denied, cancelled, or timed-out decision must not execute the tool.
- I5: Auxiliary turns remain tool-free under the existing S7 enforcement regardless of tool exposure settings.
- I6: If the host cannot execute a bridged tool with normal session context, permissions, hooks, and transcript recording, the bridge must fail closed and report a diagnostic instead of calling internal tool execution bypasses.

## 4. Scope and Host Constraints

The implementation must account for these host facts:

- ACP client capabilities cover filesystem, terminal, and elicitation only; they do not provide arbitrary client tool definitions. Custom tools use MCP or another documented extension point.
- The installed OpenCode plugin API exposes `ctx.tool` transforms, registration lists, and execution hooks, but does not define a public API for executing a tool inside a live session with full context. A plugin-only bridge that calls a tool's internal `execute` directly would bypass session context, hooks, permission handling, and transcript consistency.
- Native display-only tool parts require the OpenCode core API tracked by `anomalyco/opencode#73708`. Stock cores do not expose `ctx.session.toolPart` and fall back to narration.
- A provider-stream bridge (emit OpenCode tool calls from the provider stream so the normal runner executes them) is demonstrated by the OpenChamber Antigravity plugin, but it depends on the unmerged upstream settlement and withdrawal hooks in `anomalyco/opencode#71839`. Stock OpenCode v2.6.7 lacks those hooks, so this is not a plugin-only path today.
- The unmerged OpenCode fork branch `acp-full-support` offers a core-native tool bridge, but it is not available to a plugin install. Any plugin implementation must not depend on that branch.
- Upstream execution API requests already exist: `anomalyco/opencode#47541` (request-scoped tool execution) and `anomalyco/opencode#71835`/`#71839` (provider-stream settlement and withdrawal). Add evidence to those requests instead of opening a duplicate.

## 5. Spike Plan Before Implementation

No bridge code is written until the following questions are answered with recorded evidence. Current results are recorded in `docs/analysis/2026-12-25-acp-tool-exposure-spike.md` (S1 passed; S2 blocked on stock host; S3, S5, and S6 findings recorded; S4 denial and target binding passed).

- S1 mechanism: verify a local MCP server or documented ACP extension path that lets `agy acp` call a bridged OpenCode tool, receive its result, and continue the same turn. Confirm behavior across `session/new`, `session/load`, and `session/fork`.
- S2 host execution: determine whether the plugin host can execute a selected OpenCode tool in the owning session with normal permissions, hooks, and transcript recording. If it cannot, define the minimal upstream host API needed and stop the plugin-only implementation path.
- S3 scope and naming: select the first allowlisted tool set, define collision avoidance against agy built-ins, and define how the agy overlay describes only the tools that are actually available in the current session.
- S4 permissions and isolation: verify that bridged calls respect the permission gateway, approval target binding, headless behavior, and auxiliary-session deny-all enforcement.
- S5 display: verify whether bridged tool calls appear as native OpenCode tool parts on the host, or only as narration, without fabricating execution events.
- S6 MCP coexistence: verify that exposing a bridged tool does not duplicate or conflict with mirrored OpenCode MCP servers, and confirm how enabled/disabled status is reflected when a session is reused.

### 5.1 Implementation staging decision

No plugin bridge is implemented on stock OpenCode v2.6.7. A narrow plugin-owned bridge has no useful first tool because the only plugin-owned interaction already exposed is the question flow through ACP elicitation. Generic OpenCode tool exposure waits on `anomalyco/opencode#47541` (request-scoped tool execution API) or `anomalyco/opencode#71839` (provider-stream settlement and withdrawal hooks); display-only tool parts wait on `anomalyco/opencode#73708`. The ACP use case and spike evidence were added to `anomalyco/opencode#47541`. Revisit when one of those upstream changes is available on a released OpenCode host.

## 6. Documentation and Implementation Follow-Up

Until an implementation lands, current runtime documentation remains accurate about existing behavior. When implementation starts, these surfaces must be updated together:

- `docs/ARCHITECTURE.md` tool display and request flow sections.
- `docs/ACP-AGENTS-OVERLAY.md` tool differences and available-tool wording.
- `docs/superpowers/specs/2026-12-20-agy-only-implementation-design.md` invariants already marked as superseded here.
- Configuration schema, generated settings docs, doctor report, and guardrail tests covering the allowed and forbidden boundaries.
- Upstream follow-up: add the ACP use case and spike evidence to `anomalyco/opencode#47541`; track `#71839` for provider-stream settlement and withdrawal and `#73708` for display-only tool parts. Do not open a duplicate execution API request.

Implementation acceptance requires an end-to-end test in which a primary agy turn calls one bridged OpenCode tool through the supported extension path, the call is permission-gated and visible in the transcript, and a second turn continues cleanly. It also requires negative tests proving that raw model-proxy behavior, unapproved bridged calls, and auxiliary workspace tool execution remain impossible.
