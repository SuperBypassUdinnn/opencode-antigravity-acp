# Changelog

All notable changes to `opencode-antigravity-provider` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2027-01-02

### Changed
- **Release workflow:** replaced deprecated `actions/create-release@v1` with `gh release create --verify-tag` to eliminate Node 20 and `set-output` deprecation warnings, and switched npm publishing to OIDC Trusted Publishing (Node.js 22, no `NPM_TOKEN` secret).

## [0.1.0] - 2027-01-02

Initial standalone public release of `opencode-antigravity-provider` (plugin ID
`opencode-antigravity-provider`, provider ID `antigravity-provider`).

### Added
- **ACP-only inference transport:** delegates all model requests to Google's official `agy` CLI over the Agent Client Protocol (`agy acp`), with zero direct requests to private Google endpoints and zero OAuth token extraction.
- **Multi-account isolation (Config v3):** login-driven account onboarding (`Accounts`, press `ctrl+g`), isolated per-account `--gemini-dir` roots (`0700` / `0600` atomic writes), single-login auxiliary session isolation (`--cli_dir_name aux`), SHA-256 offline duplicate-email detection, and persistent notice benching (`retry after review`).
- **TUI dashboard and slash commands:** `/ag` (`/antigravity`) dashboard with Status, Accounts, Quota, Settings (37 registry keys with provenance and risky-save confirmation), Doctor (read-only diagnostics with copy/Settings links and schema-gated Migrate), `/ag-account` (`/antigravity-account`) quick account switcher with cached quota summaries, `/ag-quota` (`/antigravity-quota`), email-first reactive footer badge, and upstream-only `Upgrade to Fork` guidance card.
- **MCP transport modes (`auto` default, `bridge`, `native`):** `auto` selects the single-owner loopback `opencode-tools` bridge (`tools`, `resources`, `prompts` with per-session bearer tokens) on OpenCode hosts exposing `ctx.session.tool`, and falls back cleanly to `native` MCP mirroring on stock upstream OpenCode.
- **Tool display and interactive forms:** native display-only tool parts with minimal unified diffs when `ctx.session.toolPart` is available, with clean `summary`/`full`/`off` text narration fallback; interactive OpenCode question forms for `elicitation/create` bounded by a 5-minute timeout.
- **In-place compaction and reverse-fork checkpoints:** warm in-place compaction behind a pre-compaction reverse-fork snapshot and three-layer tool-free guardrail, plus proactive revert checkpoints and OpenCode-managed compaction (`AGY_CLI_AUTO_COMPACT_OVERRIDE="99%"`).
- **Live session cache-state tracking:** local warm/cold lifecycle and 5-minute inactivity TTL tracking pushed over RPC (`sessionCacheStateChanged`) with snapshot hydration (`sessionCacheState`) and reconnect resync for reactive TUI cache labels.
- **Policy enforcer and optional deid integration:** fail-open `PreToolUse` hook bundles for Mode A native `invoke_subagent` / `run_command` guards and optional external de-identification vault support.
- **Atomic build pipeline:** compiles into a staging directory before swapping `dist/`, preventing half-compiled ESM loads during live plugin reloads.
