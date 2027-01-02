# opencode-antigravity-provider

[![npm version](https://img.shields.io/npm/v/opencode-antigravity-provider)](https://www.npmjs.com/package/opencode-antigravity-provider)
[![CI](https://github.com/SuperBypassUdinnn/opencode-antigravity-provider/actions/workflows/ci.yml/badge.svg)](https://github.com/SuperBypassUdinnn/opencode-antigravity-provider/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenCode](https://img.shields.io/badge/OpenCode-v2.7.0%2B-18181b)](https://opencode.ai)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933)](https://nodejs.org)

Use your Google Antigravity models inside [OpenCode](https://opencode.ai) through
Google's official **`agy acp`** Agent Client Protocol runtime, with isolated
multi-account management, a native TUI dashboard, on-demand quota tracking,
in-place compaction, and a single-owner MCP bridge.

[Quick Start](#quick-start) · [Features](#features) · [Stock OpenCode vs. Fork](#stock-opencode-vs-opencode-fork) · [Commands](#commands-and-tui-dashboard) · [Configuration (`SETTINGS.md`)](docs/SETTINGS.md) · [Multi-Account](docs/MULTI-ACCOUNT.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Credits](docs/CREDITS.md)

<p align="center">
  <img src="docs/assets/dashboard-preview.png" alt="opencode-antigravity-provider TUI Dashboard Preview" width="602" />
</p>

> [!TIP]
> **Best experience on the OpenCode fork:** This plugin works out of the box on
> official upstream OpenCode `2.7.0+`, which now renders native tool cards
> (`LanguageModelV3`), applies `#57044` cross-provider history safety, supports
> action-aware narration (`acp_tool_display`), reloads Tier 1 settings live, and
> offers opt-in host-tool round-trip bridging. The companion OpenCode fork
> ([`SuperBypassUdinnn/opencode`](https://github.com/SuperBypassUdinnn/opencode) ·
> [latest releases](https://github.com/SuperBypassUdinnn/opencode/releases/latest))
> still unlocks the additional host-level capabilities: structured edit diff
> cards, progressive mid-turn usage, MCP resources and prompts, interactive
> question forms, shadow subagents, and live cache-state badges.
> See [Stock OpenCode vs. Fork](#stock-opencode-vs-opencode-fork) for details.

## Why ACP-Only?

This plugin delegates **100% of inference, authentication, token refresh, and
built-in tool execution** to your locally installed official `agy` binary over
stdio JSON-RPC (`agy acp`). It never extracts or pools OAuth tokens, never
spoofs headers, and never sends direct HTTP requests to private Google endpoints.

```mermaid
flowchart LR
    OC["OpenCode v2 Host & TUI (/ag)"] -->|"http.request intercept"| PLUG["opencode-antigravity-provider"]
    PLUG -->|"ACP JSON-RPC (stdio)"| AGY["Official agy acp (per-account --gemini-dir)"]
    PLUG -.->|"Loopback MCP bridge (fork) or native MCP (stock)"| AGY
    AGY -->|"Official agy sign-in & transport"| G["Google Antigravity"]
```

## Quick Start

### Prerequisites

- **[OpenCode](https://opencode.ai)** `2.7.0+` (required for `http.request` `event.response`)
- **Node.js** `20+`
- **[Google Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/acp/)** `1.5.22+` (`1.6.5+` recommended for bridged MCP, `--gemini-dir` isolation, and revert checkpoints)

### 1. Install the Plugin in OpenCode

Add the plugin through the OpenCode CLI:

```bash
opencode plugin add opencode-antigravity-provider
```

<details>
<summary>Manual configuration in opencode.json / local checkout</summary>

Add `opencode-antigravity-provider` to your OpenCode user config (`$XDG_CONFIG_HOME/opencode/opencode.json` or `.jsonc`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-antigravity-provider@0.1.1"]
}
```

For a local source checkout, compile first and reference the directory path:

```bash
git clone https://github.com/SuperBypassUdinnn/opencode-antigravity-provider.git
cd opencode-antigravity-provider
npm ci && npm run build
```

Then point `"plugins"` at the absolute checkout path and restart OpenCode.

</details>

### 2. Sign In to an Account

Restart OpenCode, then run **`/ag`** (or **`/antigravity`**), open
**Accounts**, and press **`ctrl+g`** to add an account.

The login card opens the Google sign-in URL in your browser (with one-key copy
fallback for headless/SSH machines), completes `agy login --no-browser` inside an
isolated account home (`0700` / `0600`), and binds the account automatically.

> You can also run `agy login` directly in your terminal if you prefer the
> legacy real-HOME escape hatch (`acp_mcp_scope: "inherit"`).

### 3. Pick a Model

Open `/models` and choose any **`antigravity-provider/*`** model (for example
`antigravity-provider/gemini-4-neon#high` or `antigravity-provider/claude-sonnet-5-5`).

## Features

- **Isolated Multi-Account Management (Config v3):** Add and switch accounts
  from `/ag` or `/ag-account` with isolated `--gemini-dir` roots, SHA-256
  offline duplicate-email detection, single-login auxiliary sessions
  (`--cli_dir_name aux`), and persistent notice benching (`retry after review`).
  See [docs/MULTI-ACCOUNT.md](docs/MULTI-ACCOUNT.md).
- **Native TUI Dashboard & Reactive Footer:** Manage Status, Accounts, Quota,
  Settings, and Doctor inside centered OpenTUI cards, with clickable email-first
  and 5h/1w quota footer segments.
- **MCP Transport (`auto` Default):** Automatically selects the single-owner
  loopback `opencode-tools` bridge (`tools`, `resources`, `prompts`) on OpenCode
  hosts exposing `ctx.session.tool`, and falls back cleanly to `native` MCP
  mirroring on stock upstream OpenCode.
- **In-Place Compaction & Revert Checkpoints:** Reuses warm primary sessions for
  compaction behind a pre-compaction reverse-fork snapshot and three-layer
  tool-free guardrail, with OpenCode-managed compaction
  (`AGY_CLI_AUTO_COMPACT_OVERRIDE="99%"`) and proactive revert checkpoints.
- **Live Session Cache State:** Tracks warm/cold lifecycle transitions and a
  5-minute inactivity TTL, pushing live updates (`warm` / `cold · ttl|idle|...`)
  to compatible hosts without extra turns or restarts.
- **Security & Policy Guardrails:** Single-use `allow_once`/`reject_once`
  permissions with target-mutation cancellation, `0600`/`0700` atomic writes,
  `timingSafeEqual` loopback bearer auth, fail-open `policy-enforcer` hooks, and
  optional external de-identification vault integration.

## Stock OpenCode vs. OpenCode Fork

`opencode-antigravity-provider` works out of the box on stock upstream OpenCode
`2.7.0+`. For the best experience, pair it with the companion OpenCode fork
([`SuperBypassUdinnn/opencode`](https://github.com/SuperBypassUdinnn/opencode) ·
[latest releases](https://github.com/SuperBypassUdinnn/opencode/releases/latest)),
which unlocks additional host-level capabilities:

| Capability | Stock Upstream OpenCode (`2.7.0+`) | Companion OpenCode Fork |
| --- | --- | --- |
| ACP inference, multi-account isolation, `/ag` dashboard, quota, Doctor | Supported | Supported |
| OpenCode MCP servers (`acp_mcp_transport: "auto"`) | Automatic `"native"` MCP mirroring; explicit `"bridge"` tools-only via round-trip adapter | Single-owner loopback `"bridge"` (`tools`, `resources`, `prompts`) |
| Tool call rendering | Native tool cards via `LanguageModelV3` (`providerExecuted: true`) with `acp_tool_display` narration escape hatch | Native display-only tool cards with minimal unified diffs |
| Interactive `ask_question` forms | Automatic numbered text fallback | Native OpenCode interactive form prompts |
| Live session cache state (`warm` / `cold · reason`) | Standard historical `% cached` | Reactive live sidebar & footer labels (no new turn required) |
| Subagent shadow sessions & Mode A `policy-enforcer` guards | Mode A native subagent guard unlocked via round-trip bridge; shadow subagent sessions locked | Supported (`ctx.session.tool` + read-only external sessions) |
| `/auth` & `/models` account picker hooks | Standard `/ag` & `/ag-account` commands | Native `/auth`, `/models` `filterModel`, and `ui.model.set` |

When running on stock upstream OpenCode, the main `/ag` dashboard displays a
read-only **Upgrade to Fork** guide (hidden automatically on the fork). See
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for the full compatibility matrix.

## Commands and TUI Dashboard

| Slash Command | Alias | Command Palette Title | Action |
| --- | --- | --- | --- |
| `/ag` | `/antigravity` | `Antigravity dashboard` | Open the main dashboard (Status, Accounts, Quota, Settings, Doctor) |
| `/ag-account` | `/antigravity-account` | `Switch Antigravity account` | Open the quick account picker with cached 5h/1w quota summaries |
| `/ag-quota` | `/antigravity-quota` | `Check Antigravity quota` | View on-demand `agy usage` quota windows (60s cache + manual refresh) |

- **Doctor & Config Migration:** Open `/ag` -> **Doctor** for read-only
  diagnostics (`r` refresh, `c` copy full report, `s` jump to Settings). The
  `m` (**Migrate**) action appears automatically only when an older user config
  schema (`< v3`) or obsolete keys are detected on disk, and stays hidden once
  your config is on v3.
- **Footer Badge:** Displays `ag: <email> · 5h <pct>% · 1w <pct>%` (shortening
  to local-part below 96 columns, hiding quota below 72 columns). Clicking the
  account segment opens the quick account picker; clicking the quota segment
  opens Quota.

## Configuration

All settings live in `antigravity.json` (user config at
`$XDG_CONFIG_HOME/opencode/antigravity.json`, optional project overrides at
`<project>/.opencode/antigravity.json`) and can be edited safely from `/ag` ->
**Settings** with provenance tags, validation, and risky-save confirmation.

> **Full Settings Reference:** See **[docs/SETTINGS.md](docs/SETTINGS.md)** for
> all **37 settings**, their **TUI Dashboard names**, defaults, minimum `agy`
> versions, scopes, risk flags, and descriptions.

Minimal example (`$XDG_CONFIG_HOME/opencode/antigravity.json`):

```json
{
  "config_version": 3,
  "acp_mcp_transport": "auto",
  "acp_compaction_strategy": "in-place",
  "acp_footer_show_email": true,
  "acp_footer_show_quota": true
}
```

## Terms of Service, Security, and Privacy

- **Official binary boundary:** Only Google's official unmodified `agy` CLI
  communicates with Google endpoints. You remain responsible for complying with
  the [Google Antigravity Terms of Service](https://antigravity.google/terms)
  and [FAQ](https://antigravity.google/docs/faq).
- **No credential pooling or extraction:** Each account uses its own isolated
  directory (`0700` dir, `0600` files). The plugin never reads, copies, exports,
  or logs OAuth tokens or account secrets, and never rotates accounts
  automatically on quota errors.
- **Safe defaults:** Destructive or risky confirmations default focus to
  `Cancel`; Doctor and `Upgrade to Fork` are strictly read-only.

## Platform Support

| Platform | Status | Notes |
| --- | --- | --- |
| **Linux (x64 / arm64)** | Verified | Full unit suite, live `agy` engine checks, Wayland/X11 clipboard and browser helpers |
| **macOS** | Best-effort | POSIX-compatible (`open` / `pbcopy`, POSIX quoting); untested live |
| **Windows** | Experimental | `win32` hook quoting implemented and unit-tested; paths and symlinks unverified live |

## Documentation

| Document | Contents |
| --- | --- |
| [docs/SETTINGS.md](docs/SETTINGS.md) | Complete 37-key settings reference with TUI Dashboard labels and defaults |
| [docs/MULTI-ACCOUNT.md](docs/MULTI-ACCOUNT.md) | Config v3 account lifecycle, isolated homes, and bench recovery |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | Stock upstream vs. fork capability matrix and measured versions |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Common `agy` ACP, login, MCP transport, and Doctor diagnostics |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Architecture overview and topic deep-dives (`docs/architecture/`) |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | Verification policy, pipeline gates, and verify-once cache |
| [GLOSSARY.md](GLOSSARY.md) | Canonical domain terminology and glossary contract |
| [docs/MIGRATION.md](docs/MIGRATION.md) | Migrating from legacy `opencode-antigravity-auth` / Config v2 to v3 |
| [docs/CREDITS.md](docs/CREDITS.md) | Attribution, upstream OpenCode issues/PRs, and ecosystem references |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

## License

MIT — see [LICENSE](LICENSE).
