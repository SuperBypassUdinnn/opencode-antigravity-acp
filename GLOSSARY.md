# opencode-antigravity-acp

The domain glossary for opencode-antigravity-acp. It holds the shared
vocabulary used across code, documentation, and discussion to name the same
concepts.

## Language

**ACP (Agent Client Protocol)**: The JSON-RPC protocol between OpenCode and an
external agent runtime; this plugin speaks it to `agy acp` over stdio.
_Avoid_ "the transport protocol" in prose; ACP is the name.

**agy**: Google's official Antigravity CLI binary; owns credentials, the model
loop, and the built-in tools. _Avoid_ "the CLI" or "Antigravity" when the
binary is meant.

**Antigravity**: Google's product surface that `agy` signs in to. _Avoid_ using
it for the binary or for this plugin.

**Profile**: A named account scope with its own `$HOME`, credentials, and
isolated `agy acp` children. _Avoid_ "account" for the profile concept.

**Bench**: A persisted health state that blocks a profile from serving
requests until an explicit `retry after review`. _Avoid_ "ban" or "disable".

**Auxiliary session**: An isolated agy session for `title`, `compaction`, or
`generate` that never executes tools. _Avoid_ "side session".

**Session map**: The plugin-side record binding an OpenCode session to an agy
session and its delivered prefix fingerprints. _Avoid_ "cache" for this
record.

**Tool part**: A transcript record rendering one tool call with name, input,
status, and output. _Avoid_ "tool card" interchangeably in documentation.

**Narration**: The text fallback that renders agy tool calls as `[tool]` lines
when the host lacks display-only tool parts. _Avoid_ "logging" for it.

**MCP mirror**: The copy of OpenCode MCP server configuration passed into agy
sessions. _Avoid_ "bridge" for the mirror; bridge is reserved for a future
tool-exposure path.
