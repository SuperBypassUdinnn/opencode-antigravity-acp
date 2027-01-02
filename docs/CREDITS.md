# Credits and References

`opencode-antigravity-provider` builds on open-source standards, prior community
work, and upstream OpenCode discussions. This file acknowledges the projects,
issues, pull requests, and references that shaped its architecture.

## Heritage and License

- **[NoeFabris/opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth)** (MIT, `Copyright (c) 2025 Jens`): original project lineage before the standalone ACP-only rewrite that removed direct OAuth token extraction, private HTTP endpoints, and automatic account rotation.

## Core Runtime, Protocol, and Host Platform

- **[Google Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/acp/)**: official local runtime and ACP server providing model inference, authentication, quota reporting, and tool execution.
- **[Agent Client Protocol (ACP)](https://agentclientprotocol.com/)**: JSON-RPC stdio protocol connecting OpenCode and `agy acp`.
- **[OpenCode (`anomalyco/opencode`)](https://github.com/anomalyco/opencode)**: V2 plugin host, TUI framework, and SDK packages (`@opencode/plugin`, `@opencode/client`, `@opencode/ai`, `@opencode/schema`, `@opentui/solid`).
- **[Companion OpenCode Fork (`SuperBypassUdinnn/opencode`)](https://github.com/SuperBypassUdinnn/opencode)**: maintains the additive, provider-neutral host APIs (PRs #2-#16: display-only tool parts, request-scoped session tool execution, MCP resources/prompts APIs, read-only shadow sessions, `experimental.providerUi`, and live `sessionCacheState`).

## Upstream OpenCode Issues and Pull Requests

The following public `anomalyco/opencode` discussions and proposals directly
informed the host-capability boundaries, fail-closed fallbacks, and fork API
design of this plugin:

| Reference | Topic | Relevance to This Project |
| --- | --- | --- |
| [anomalyco/opencode#47541](https://github.com/anomalyco/opencode/issues/47541) | Request-scoped tool execution for provider plugins | Motivated the loopback `opencode-tools` bridge and `ctx.session.tool` capability detection |
| [anomalyco/opencode#57044](https://github.com/anomalyco/opencode/issues/57044) | Provider switch and compaction failures on provider-executed tool results | Validated keeping display-only tool parts excluded from cross-provider model history |
| [anomalyco/opencode#65419](https://github.com/anomalyco/opencode/issues/65419) | Built-in Antigravity provider over `antigravity-acp` | Context on upstream maintainer direction and why a standalone community plugin remains essential |
| [anomalyco/opencode#66354](https://github.com/anomalyco/opencode/issues/66354) | ACP client mode in OpenCode | Architectural discussion on turn-level ACP agent boundaries and child session needs |
| [anomalyco/opencode#68406](https://github.com/anomalyco/opencode/pull/68406) | External ACP agents as turn backends in core | Reference architecture for core ACP lifecycle, permissions, streaming, and recovery |
| [anomalyco/opencode#70022](https://github.com/anomalyco/opencode/issues/70022) | Metadata on provider-executed tool results for edit/write diffs | Motivated minimal unified diff metadata (`buildDiffMetadata`) on display-only edit parts |
| [anomalyco/opencode#71839](https://github.com/anomalyco/opencode/pull/71839) | Provider tool-call withdrawal and incremental results | Highlighted the trade-offs of `LanguageModelV3` multi-step tool round-trips vs. direct host execution |
| [anomalyco/opencode#73708](https://github.com/anomalyco/opencode/issues/73708) | Plugin API for display-only tool parts from external runtimes | Upstream proposal corresponding to `ctx.session.toolPart` and narration fallback |

## Prior Art and Community ACP Ecosystem

- **[T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code)** and **[Orca (`stablyai/orca`)](https://github.com/stablyai/orca)**: demonstrated clean delegation to the official unmodified `agy acp` binary and `--gemini-dir` account isolation without credential spoofing.
- **Community OpenCode ACP plugins** whose public designs, READMEs, and issue trackers informed compatibility testing and benchmarking:
  - [`system1970/opencode-antigravity-acp`](https://github.com/system1970/opencode-antigravity-acp)
  - [`bukanpeneliti/opencode-agy-client`](https://github.com/bukanpeneliti/opencode-agy-client)
  - [`JoseGalRe/opencode-plugin-antigravity-acp`](https://github.com/JoseGalRe/opencode-plugin-antigravity-acp)
  - [`vec4me/opencode-agy-acp`](https://github.com/vec4me/opencode-agy-acp)
  - [`sidkang/agy-acp`](https://github.com/sidkang/agy-acp)
  - [`shynlee04/hmoc-steward-acp`](https://github.com/shynlee04/hmoc-steward-acp)

## Policy and Specification References

- [Google Antigravity Terms of Service](https://antigravity.google/terms)
- [Google Antigravity FAQ](https://antigravity.google/docs/faq)
- [Antigravity CLI ACP Documentation](https://antigravity.google/docs/cli/acp/)

## Core Runtime Dependencies

- [`solid-js`](https://github.com/solidjs/solid) and `@opentui/solid` — reactive TUI card components and footer badges
- [`zod`](https://github.com/colinhacks/zod) — Config v3 registry validation and JSON Schema generation
- [`proper-lockfile`](https://github.com/moxystudio/node-proper-lockfile) — safe concurrent file access
- [`xdg-basedir`](https://github.com/sindresorhus/xdg-basedir) — XDG directory resolution
