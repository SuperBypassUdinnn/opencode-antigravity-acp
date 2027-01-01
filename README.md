# opencode-antigravity-acp

ACP-only Google Antigravity provider for OpenCode: profile-isolated `agy` inference,
quota, and profile dashboard over the Agent Client Protocol (ACP).

The plugin has a single inference path through Google's official `agy` binary over
ACP. Credentials, token refresh, model catalog, tools, and the conversation loop
belong to `agy`. The native fetch interceptor, OAuth flow, request transformation,
account rotation, and `google_search` are removed.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## Install

Requires OpenCode **2.6.7+** and Node.js **20+**, plus the `agy` CLI on the server
host. The `2.6.7+` floor is required for `http.request` `event.response` support.

Add the plugin to `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@SuperBypassUdinnn/opencode-antigravity-acp@3.0.0"]
}
```

The local package and plugin id is `opencode-antigravity-acp`; the provider id,
config filename, and commands stay unchanged (`antigravity-acp`,
`antigravity.json`, `/antigravity`, `/ag`).

For a local checkout, run `npm ci && npm run build` and replace the package name
above with the checkout's absolute path. Install runs a fail-open `prepare`
script that rebuilds `dist/` when it is missing or stale, so a fresh clone or
update always ships the compiled plugin (including the deid shim used by the
agy hooks adapter).

Sign in through `agy` under the profile's home:

```sh
agy login
```

or for a named profile:

```sh
HOME=<profile home> agy login --no-browser
```

Then select an `antigravity-acp/*` model in the model picker, for example
`antigravity-acp/gemini-4-neon`.

## Credential ownership and profile isolation

Credentials and agy state are owned by `agy` and isolated per profile under
`<profile home>/.gemini`. Login, status, and logout commands run with
`HOME=<profile home>` and file-token storage pinned
(`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`), so each profile signs in and stores its
token under its own home. Quota runs `agy usage --json` in a temporary `HOME`
that symlinks only the profile's credential state and omits `.gemini/config`, so
usage never loads the mirrored global MCP configuration. On agy 1.6.4, file-token storage plus
`--gemini-dir <profile home>/.gemini` redirects both state and credential lookup;
ACP runtime children therefore keep the real user `HOME` so shell tools resolve
`~`, `$HOME`, and shared caches normally while credentials, conversations, brain,
and plugin state stay isolated per profile. `XDG_CACHE_HOME`, `UV_CACHE_DIR`, and
`NPM_CONFIG_CACHE` default to the real user cache locations unless the host
environment overrides them, and `REAL_HOME` always names the real user home. An
explicit `acp_gemini_dir` wins for any profile. The built-in `default` profile
runs under the real `HOME` and keeps its configured scope (managed default,
OS keyring login).

Two profiles never share credentials, runtime children, conversation mapping,
health state, or auxiliary sessions. There is no credential pooling across users
or profiles: one set of per-user credentials per server instance. The plugin never
copies, exports, imports, or pools credentials, never logs tokens or account
identifiers, and never writes backup contents to logs. Backups are mode `0600` in
a `0700` directory.

## Profiles and isolated homes

The built-in `system` account uses the real user `$HOME` and cannot be deleted.
Named accounts use plugin-managed directories under the plugin state dir, or
validated custom absolute paths. Account ids match `^[a-z0-9][a-z0-9_-]{0,31}$`;
`default` is reserved. There is no saved-account cap; `acp_max_concurrent_children`
(default 4) bounds concurrent `agy acp` children instead.

Dotfile linking writes only exact regular files from the allowlist, skips
missing sources, rejects excluded credential paths and paths that escape through
symlinks, and never follows symlinks when removing a profile home. Writes
through a dotfile link reach the real user file.

OpenCode auth records and the user's real-home `agy` credential files are never
modified.

## Config v3: provenance, user-only keys, backups

All settings live in `antigravity.json` (user or project config). Precedence is
schema defaults, then user config, then project config. `accounts` and
`default_account` are user-config only: present in a project config they are
ignored with a doctor diagnostic while other valid project keys still apply.
There is no saved-account cap; `acp_max_concurrent_children` (default 4) bounds
concurrent `agy acp` children instead. Project configs are never auto-written by
the plugin.

The dashboard writes user config only and treats project config as read-only
effective overrides. Explicit writes create a `0600` backup in a `0700`
`legacy-backups/` directory before replacing the file; obsolete native keys are
dropped and unknown keys are preserved. Load never auto-rewrites any file.

Keys marked `risky` (`acp_auto_approve`, `acp_permission_fallback` set to unsafe
values) require explicit confirmation before saving in the settings editor.

## Privacy notice

The plugin logs no tokens, account identifiers, credential backup contents, or raw
login identity. Doctor reports include the cached active-account email for TUI
display and otherwise contain only validation reasons, paths, and URLs; settings
views contain only validation reasons, paths, and URLs. Profile credentials stay
owned by `agy` and isolated per profile.

## Dashboard, quota, login, and bench workflow

Open `/antigravity` (or `/ag`) in OpenCode to reach the six dashboard areas:
status, accounts, quota, settings, doctor, migrate.

- **Status**: session profile, global default, runtime, and bench state.
- **Accounts**: add, list, select, set default, login, retry after review, and
  delete. Deleting the current `default_account` or an account with a live runtime
  or turn is blocked. Account deletion clears dormant session bindings only after
  deletion succeeds.
- **Quota**: `agy usage --json` runs on demand per profile, caches for exactly
  60 seconds, never polls in the background, and never switches profiles
  automatically. Refresh uses `force: true`. Rows mirror the `agy usage` shape:
  the `Gemini Models` and `Claude and GPT models` groups, each with their
  weekly and 5h tiers, remaining percent, and local reset time.
- **Settings**: list and save registry keys; risky saves require confirmation and
  display the concrete security consequence.
- **Doctor**: active account (cached email, falling back to short account ID),
  config diagnostics, stale session mappings, benched profiles with appeal URLs,
  legacy backups, tool-part mode, deid state (vault, mode, shim heartbeat), and
  tool-exposure state. Long reports paginate with explicit page actions. No
  secrets appear in the report.
- **Migrate**: explicit v2 migration write that creates a backup and reports
  removed and preserved keys; refuses on invalid JSON and never writes the project
  file.

Login runs in a single stage under the profile login environment
(`HOME=<profile home>`, file-token storage pinned) using `agy login --no-browser`.
Auxiliary connections (`title`, `generate`, and fallback/override `compaction`)
pass `--cli_dir_name aux` so they share that single primary login while isolating
deny-all settings under `<profile home>/.gemini/antigravity-cli/aux/settings.json`
(no second `aux-home` sign-in is required). Re-running Login on an already-signed-in
profile prompts to overwrite existing credentials without deleting them first;
cancelling leaves the existing login intact. Login uses bounded output capture,
sign-in URL extraction, pasted-code completion, and `agy login --status`
verification. A failed or cancelled login never deletes the profile home; home
removal happens only on explicit profile deletion. The manual command
`HOME=<profile home> agy login --no-browser` remains the degraded fallback.

A profile benched by a TOS, verification, or license notice stops without automatic
retry or fallback, shows the appeal URL, and clears only through explicit
`retry after review`. Benching one profile never affects another.

## OpenCode-managed compaction

`AGY_CLI_AUTO_COMPACT_OVERRIDE` is pinned to `"99%"` in the ACP runtime spawn
environment (`runtime-manager.ts`), overriding any inherited host value, so `agy`
does not auto-compact early at its internal ~50% threshold before OpenCode
triggers compaction. `acpModelLimits(modelId)` advertises each model's full base
context window directly, and `acp_auto_compact_override` remains retired in
`OBSOLETE_CONFIG_KEYS`. Compaction defaults to warm in-place execution on the
loaded primary session (`acp_compaction_strategy: "in-place"`); setting
`acp_compaction_strategy: "aux"` always isolates compaction, and
`acp_aux_requests: "skip"` remains a hard kill-switch.

## Tool display compatibility

Native tool parts activate automatically when the OpenCode host exposes the
tool-part capability (upstream `anomalyco/opencode#73708`, OPEN, no release
dependency); text narration (`acp_tool_narration`: `summary`/`full`/`off`) is the
fallback when the capability is absent. The mapping table affects display only and
never forwards OpenCode tool definitions into agy. See `docs/COMPATIBILITY.md` for
the compatibility matrix.

## Question forms (elicitation)

When agy asks the user a question (`elicitation/create`), the plugin bridges it
to a native OpenCode form with a 5-minute wait; headless runs (`opencode run`)
keep the numbered-text fallback. A plain `<base>_other` text companion that agy
sends alongside an options field is folded into that field as an inline custom
row (`custom: true`), so the free-text answer stays on the same question screen,
and custom answers route back to `<base>_other` for agy. Declined or timed-out
questions always close the elicitation so the agy turn never hangs.

## Deid secret masking (partial and strict modes)

When a deid vault is detected, the ACP middleware masks outbound prompts before
dispatch and restores display text inbound; the provisioned agy hooks adapter
restores tool arguments and masks text tool results inside agy
(`PreToolUse`/`PostToolUse`). `acp_deid_integration` (default on) disables the
integration entirely, and `acp_deid_mode` (`partial` | `strict`, default
`partial`) selects the mode.

In `partial` mode agy hook failures are fail-open, the adapter records a shim
heartbeat for doctor, and media/binary content (delivered outside the result
string) is a documented masking gap.

In `strict` mode the hooks adapter additionally enforces static deny rules
inside agy before tool execution: a tool call whose path argument ends with a
configured media extension (`acp_deid_strict_media_extensions`, default
images/binaries/archives such as `.png` and `.pdf`) is denied with a reason, and
force-denied tool names (`acp_deid_strict_deny_tools`) and built-in exfil tools
carrying vault values or unrestorable placeholder shapes are denied. Built-in
exfil names are pinned against the agy 1.6.x native tool set (`search_web`,
`read_url_content`) plus OpenCode-style aliases (`web_search`, `web_fetch`,
`browser_open`, `read_url`, `open_url`). The host
adds a defense-in-depth inbound scanner after display restore: raw vault values,
unrestorable placeholder shapes, built-in credential patterns, and custom
`secret_prefixes` matches in model/tool display text are replaced with
`[REDACTED:deid]` (restored display values stay readable; placeholder-marker
prefixes split across stream chunks are buffered, while raw secrets split across
separate stream chunks remain a residual gap). The runtime watches the shim heartbeat
per turn and emits once-per-occurrence diagnostics through the plugin diagnostic
log sink for hook errors or silent hooks; doctor reports the strict posture
(`denyRulesArmed`, `mediaListSource`, `mediaExtensionCount`, `inboundScan`) and
shim heartbeat counters. Residual gap: shell commands that redirect into media
paths bypass the path-argument deny rule. The shim never logs payload contents.

## Tool exposure bridge and Mode A native subagent guard

`acp_tool_expose` (default off) injects a local `opencode-tools` stdio MCP
aggregator into agy's MCP resolution, and `acp_tool_expose_allowlist` selects
which OpenCode tools and local capabilities it serves. When the bridge is active
and `subagent` is exposed (Mode A), the plugin provisions the shared
`policy-enforcer` agy hook bundle under the profile's persistent gemini root and
a per-root state file under
`<gemini root>/antigravity-cli/plugin_data/policy-enforcer/state.json` (mode
`0600`).

- `acp_native_subagent_guard` (boolean, default `true`) denies agy's native
  `invoke_subagent` in every Mode A conversation (including bridged child and
  shadow conversations). Mode B, when no `subagent` bridge is active, is always
  pass-through.
- `acp_native_subagent_allowlist` (string[] of OpenCode session IDs, default
  `[]`) permits native `invoke_subagent` only for the conversation mapped to a
  listed OpenCode session; the exemption is never inherited by bridged child or
  shadow conversations.
- The deny reason names both config keys and the mapped OpenCode session id and
  directs the model to
  `call_mcp_tool(ServerName="opencode-tools", ToolName="subagent", Arguments={ agent, description, prompt, sessionID? })`.
- The hook fails open with `{}` on missing/corrupt state or hook error and logs
  one synchronous JSON line to the bounded
  `<gemini root>/antigravity-cli/plugin_data/policy-enforcer/policy.log`.
  Separate agy hook bundles are evaluated lexicographically (`deid-adapter`
  before `policy-enforcer`); deny always wins.

The bridge never forwards OpenCode tool definitions into agy, and generic
in-session execution of OpenCode tools stays parked on upstream
`anomalyco/opencode#47541` and `#71839`.

## MCP transport: auto (default), bridge, native

`acp_mcp_transport` (`"auto"` default, `"bridge"`, `"native"`) selects how OpenCode
MCP capabilities reach `agy`:

- `auto` (default): resolves to `"bridge"` when the OpenCode host exposes
  `ctx.session.tool.{execute,definitions}` (fork host), and to `"native"` on
  stock upstream OpenCode so OpenCode MCP servers work out of the box without
  manual configuration.
- `bridge`: all OpenCode MCP tools, resources, and prompts reach `agy` only
  through the single `opencode-tools` loopback bridge (one `opencode-tools`
  MCP server per host process, owned by OpenCode). In bridge mode:
  - `config/mcp_config.json` is ignored in `acp_home_mirror` with a doctor
    diagnostic; only plugin-owned mirror symlinks are removed from derived
    profile roots, while foreign symlinks and regular files are preserved with
    warnings.
  - ACP `mcpServers` carries no native OpenCode MCP server definitions; derived
    profiles spawn no native MCP children from the plugin (`agy usage --json`
    stays MCP-free).
  - MCP exposure works independently of `acp_tool_expose`: with
    `acp_tool_expose: false` the bridge still exposes selected MCP tools,
    resources, and prompts through `opencode-tools`, while built-in/local
    OpenCode tool exposure stays gated by `acp_tool_expose` plus
    `acp_tool_expose_allowlist`.
  - On older hosts without `ctx.session.tool` the bridge fails closed (no native
    MCP fallback); hosts with `ctx.session.tool` but without the resources and
    prompts `ctx.mcp` methods degrade to tools-only with a doctor warning.
  - Per-session bearer tokens bind `resources/*` and `prompts/*` requests to
    the owning non-aux `openCodeSessionID` when `agy` omits `_meta`; `tools/call`
    and the global token continue to require `_meta["antigravity.google/conversation_id"]`,
    and aux sessions stay tool-free.
- `native` (escape hatch): legacy behavior — `acp_home_mirror` symlinks user-level
  Gemini config assets (including `config/mcp_config.json`) into each derived
  profile root, and `createOpencodeMcpCatalog` mirrors enabled OpenCode MCP
  servers into each `agy acp` session as native `mcpServers`.

Whether `agy` exposes MCP prompts to the model (beyond protocol `prompts/list`
and `prompts/get`) remains unverified; `script/test-acp-integration.mjs` carries
the scripted bridge scenarios.

## Platform support

- **Linux**: verified. The plugin and `agy` run natively; hook command quoting
  follows POSIX shell rules.
- **macOS**: POSIX-compatible, best-effort. Hook command quoting follows POSIX
  rules, and XDG-style paths resolve under the user home.
- **Windows**: experimental and unverified. Hook command quoting is handled for
  `win32` (double-quoted paths), but symlinks and XDG-style paths may require
  Developer Mode, and some POSIX assumptions in the runtime environment may not
  hold.

## Downgrade and uninstall

Uninstall by removing the plugin entry from `opencode.json` and removing the
package from the local checkout or npm cache. There is no runtime fallback to a
native path. Account data stays under each profile home and is owned by `agy`;
removing the plugin does not delete credentials. To remove an account entirely,
delete it through Accounts in the dashboard.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Full acceptance (requires `agy` and OpenCode on this machine):

```sh
python3 scripts/verify_pipeline.py
npx tsx script/test-agy-only-e2e.ts
node script/test-acp-integration.mjs
```

Verification events, pipeline gates, and the verify-once cache are documented
in [`docs/VERIFICATION.md`](docs/VERIFICATION.md). Register new domain terms in
[`GLOSSARY.md`](GLOSSARY.md) and keep code names aligned with it.
