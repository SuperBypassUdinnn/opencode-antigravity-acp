# AGENTS.md

Guidance for AI agents working with this repository.

## Overview

OpenCode plugin for Google Antigravity over the Agent Client Protocol (ACP).
Delegates all inference to Google's official `agy` binary over ACP; registers only
the `antigravity-provider` provider. The native fetch interceptor, OAuth flow, request
transformation, account rotation, and `google_search` are removed.

## Build & Test Commands

```bash
npm install                          # Install dependencies
npm run build                        # Compile (tsc -p tsconfig.build.json)
npm run typecheck                    # Type-check only (tsc --noEmit)
npm test                             # Run all tests (vitest run)
npx vitest run src/plugin/auth.test.ts          # Single test file
npx vitest run -t "test name here"              # Single test by name
npx vitest --watch src/plugin/auth.test.ts      # Watch mode, single file
npm run test:coverage                # Coverage report
```

## Live Acceptance (owner-driven)

`script/test-acp-integration.mjs` verifies the Agy ACP integration against the real `agy` binary. Live, signed-in runs are owner-driven; the harness never copies credentials.

1. Create a persistent harness HOME (mode 0700) outside the repository, and run `agy login` inside it yourself (file-based token storage; no credential copying).
2. Run the harness with that HOME wired in: `ACP_INTEGRATION_PROFILE_HOME=<home> node script/test-acp-integration.mjs`. Setting it makes the harness create the `live` profile, align `acp_gemini_dir = <home>/.gemini`, and force `acp_mcp_scope: "inherit"` (under `managed` scope `acp_gemini_dir` is ignored).
3. Single-stage login inside the profile HOME (`agy login --no-browser`). Auxiliary connections share the profile's single primary login via `--cli_dir_name aux` and isolate deny-all settings under `<home>/.gemini/antigravity-cli/aux/settings.json` (no `aux-home` second login is required).
4. Useful env vars: `ACP_INTEGRATION_PROFILE_HOME` (above), `KEEP_ACP_INTEGRATION_FIXTURE=1` (keep the fixture config dir), `ACP_INTEGRATION_AGY` (agy binary, default `/usr/bin/agy`), `OPENCODE_BIN`, `OPENCODE_SERVER_PASSWORD`.

Live verification 2026-12-25 (agy 1.6.3): the engine-level `question` check PASSES (elicitation/create is sent and completes on the accept path), and the interactive question flow also completes end-to-end under `opencode run` (the run client auto-cancels the created form; the elicitation is answered with an error and agy falls back to its numbered text question). The TUI rendering of plugin-created forms stays owner-verified only: an unrendered form used to hang the whole turn, which the five-minute form wait now bounds into the same text fallback. The headless question scenario is still NOT VERIFIED LIVE (agy turn duration/variability exceeds practical verification windows); treat its NOT PERFORMED as a known limitation, not a regression.

No linter or formatter is configured. Style is enforced by convention (see below).

## TypeScript Configuration

- `strict: true` with extra strictness: `noUncheckedIndexedAccess`, `noImplicitOverride`, `noFallthroughCasesInSwitch`
- `verbatimModuleSyntax: true` — use `import type` for type-only imports
- `target: ESNext`, `module: Preserve`, `moduleResolution: bundler` — relative imports are written WITHOUT file extensions (the dominant repo convention; `allowImportingTsExtensions` is enabled but extensionless is canonical, see `CODING_STANDARDS.md`)
- No path aliases — all imports are relative

## Code Style

### Imports
- Use `import type { ... }` for type-only imports (enforced by `verbatimModuleSyntax`)
- Named imports only — no default imports in src/
- Relative paths WITHOUT extensions: `import { foo } from "./plugin/accounts"` (matches the dominant repo convention)
- Order: node builtins > external packages > local modules

### Exports
- Named exports only in src/ — no default exports
- Barrel files (index.ts) for module surfaces

### Naming
- `camelCase` for functions, variables, parameters
- `PascalCase` for types, interfaces, classes, enums
- `UPPER_SNAKE_CASE` for constants
- `kebab-case` for file names (e.g., `request-helpers.ts`, `thinking-recovery.ts`)
- Test files: `*.test.ts` colocated with source

### Types
- No `I` prefix on interfaces, no `Type` suffix
- Use `z.infer<typeof Schema>` for Zod-derived types
- Extract to `types.ts` when shared, inline when local
- Discriminated unions preferred over boolean flags
- Never use `as any`, `@ts-ignore`, or `@ts-expect-error`

### Functions
- `export function` for public APIs
- Arrow functions for callbacks, factories, and inline closures
- Async functions with targeted try/catch (not blanket)

### Error Handling
- Defensive try/catch with graceful degradation (fallback values, not crashes)
- Custom error classes with metadata when domain-specific
- Catch `unknown`, log, and convert to domain errors — never empty catch blocks
- Rate limit / quota errors trigger account rotation, not failure

### Formatting
- 2-space indentation
- Double quotes for strings
- Trailing commas in multiline constructs
- No semicolons (project convention)

### Logging
- `createLogger("module-name")` for structured logging
- `console.log` only for CLI/user-facing output

## Module Structure

```
src/
├── v2.ts                    # OpenCode V2 plugin registration & lifecycle (ACP only)
├── index.ts                 # Package entrypoint, exports AntigravityV2Plugin
├── tui.ts                   # /antigravity and /ag dashboard plugin
├── tui/panels.ts            # Dashboard areas and formatting helpers
├── release-invariants.test.ts
├── shims.d.ts
└── plugin/
    ├── acp/                 # ACP core: transport, runtime, session map, catalog, limits, tool display
    ├── compaction/          # override validation, alignment, soft-failure detection
    ├── config/              # registry, schema, loader, writer
    ├── dashboard-rpc.ts     # AntigravityDashboardRpc methods
    ├── doctor.ts            # collectDoctorReport
    ├── expose/              # capability adapters, stdio MCP aggregator, bridge entry builder, invariant guardrails
    ├── policy-enforcer/     # shared agy hook contract, atomic state, controller, executable, provisioner
    ├── logger.ts            # createLogger
    ├── migration/legacy-accounts.ts
    ├── paths.ts             # resolvePluginPaths
    ├── profiles/            # service, store, home, dotfiles, health, auth, command-runner, quota, router, runtime-manager
    └── settings-service.ts  # SettingsService (list/save/migrate)
```

## Key Design Patterns

### 1. Single ACP inference path
All model requests go through `agy acp`. The plugin performs zero direct requests to Google endpoints. The only client Google observes is `agy` with its own OAuth login (`agy login`). Model availability depends on the agy presence probe only; per-profile benches are enforced at request time.

### 2. Profile-isolated runtimes
`ProfileRuntimeManager` creates one lazy `ProfileStack` (transport + runtime) per profile. ACP runtime stacks use `buildProfileRuntimeEnvironment` (real user `HOME`, `REAL_HOME`, real cache defaults, blocked variables removed, named profiles pinned to file-token storage) and a namespaced session store; named profiles derive `mcpScope: "custom"` with `--gemini-dir <profile.home>/.gemini` (created on spawn) unless `acp_gemini_dir` is explicitly set, while login/auth/quota keep `buildProfileEnvironment` (`HOME=<profile home>`). The global child registry caps concurrent `agy acp` children at `acp_max_concurrent_children` (default 4).

### 3. Session binding and profile resolution
`ProfileRequestRouter.fetch` reads `x-opencode-session-id`, binds an unmapped session to the current default profile, dispatches to that profile's stack only, and leaves requests without a session header on the builtin default without persisting. Bindings persist in `ctx.storage` under `acp/session/<namespace>/<keyID>`.

### 4. Persistent notice benching
TOS, verification, and license notices bench the profile immediately. The bench is persisted under `profile/health` and clears only through explicit `retry after review`, which disposes that profile stack and clears its stale session records. Auth, quota, and security notices do not bench.

### 5. Full context windows and OpenCode-managed compaction
`acpModelLimits(modelId)` advertises each model's full base context window directly (e.g., `1,048,576` for 1M models). `AGY_CLI_AUTO_COMPACT_OVERRIDE` is pinned to `"99%"` in `spawnEnv` (overriding any inherited host value) so `agy` does not auto-compact early at its internal ~50% threshold before OpenCode triggers compaction. `acp_auto_compact_override` remains retired in `OBSOLETE_CONFIG_KEYS` (legacy-key diagnostic on load, dropped on save/migrate).

### 6. Session-map commit on success
`AcpSessionMap` commits only the delivered prefix on establishment. The current user message commits only in post-prompt bookkeeping on success; any prompt failure leaves the mapping unchanged or invalidated, never advanced.

### 7. Single-use permission replies
`selectPermissionOption` returns only `allow_once`/`reject_once`; `allow_always`/`reject_always` are never selected. A tool-call target change during a pending permission fails closed (`cancelled`).

### 8. Tool display: native or narration
`selectToolDisplay` returns native mode (narration off) when the host exposes the tool-part capability; otherwise narration mode (`summary`/`full`/`off`) per `acp_tool_narration`. The mapping table affects display only and never forwards OpenCode tool definitions into agy.

### 9. Auxiliary session isolation and in-place compaction
`title` and `generate` run in isolated agy ACP sessions per function spawned with `--cli_dir_name aux` (sharing the profile's single primary login while isolating deny-all settings under `<profile.home>/.gemini/antigravity-cli/aux/settings.json`, no `aux-home` second login), persist separate ACP sessions, execute no tools, and fail locally when `acp_aux_requests` is `skip`. `compaction` defaults to warm in-place execution on the loaded primary session (`acp_compaction_strategy: "in-place"`) behind a pre-compaction reverse-fork snapshot (`preSnapshotID`), transport side-effect suppression, and a three-layer tool-free guardrail (`IN_PLACE_NO_TOOLS_NOTE`, deny-all permission/elicitation handling, `tool_call` tripwire), falling back to isolated `aux:<id>:compaction` when ineligible or on non-abort/non-benching-notice failure. Setting `acp_compaction_strategy: "aux"` always isolates compaction, and `acp_aux_requests: "skip"` remains a hard kill-switch.

### 10. Config v2 provenance
`loadConfigState` parses each key against its registry schema, merges defaults then user then project, skips user-only keys from project config, and reports diagnostics without auto-rewriting. Explicit writes go through `writeUserConfig` (atomic rename, mode `0600`, `0700` backup dir).

## Dependencies

- `zod ^4` — schema validation (NOT zod v3)
- `@opencode-ai/plugin` — OpenCode plugin interface
- `@opencode/ai`, `@opencode/client`, `@opencode/plugin` — OpenCode host packages
- `proper-lockfile` — file locking for concurrent access
- `xdg-basedir` — XDG directory resolution

## Testing

- Framework: **Vitest 3** with native ESM
- Config: `vitest.config.ts`
- Tests colocated: `src/plugin/foo.test.ts` next to `src/plugin/foo.ts`
- Use `describe`/`it`/`expect` — standard Vitest API
- Mock with `vi.fn()`, `vi.spyOn()`, `vi.mock()`

## Helper Scripts

- `scripts/measure-acp-processes.mjs` — Measures the ACP process footprint: the number of `agy acp` processes, their descendants, and the PSS of the `opencode serve` process tree. Reads `/proc` only (Node built-ins, no new dependencies). Run `node scripts/measure-acp-processes.mjs [--json]`; exits 0 always (measurement, not a gate).
- `script/test-acp-engine.ts` — Live engine smoke suite for the ACP transport: drives the real `agy acp` child through the plugin's own code and asserts observable outcomes. Run `npx tsx script/test-acp-engine.ts [check ...]`; exit code 0 when every requested check passes or is explicitly not performed, 1 when a requested check fails. Checks: `permission` (an allowed tool actually executes in agy), `session-reuse` (two turns with one `x-opencode-session-id` header share one agy session id), `mcp` (a mirrored local MCP server's echo tool completes through agy), `question` (agy elicitation maps to an OpenCode form and completes with the selected value), `thinking` (native Gemini thought parts stream with `thoughtsTokenCount` in the final usage; reports the applied `thought_level`), `streaming` (the first body chunk arrives materially before the stream closes on a live turn), `usage-cache` (the final usage frame carries numeric `cachedContentTokenCount` and `promptTokenCount` with `0 <= cached <= prompt <=` the model base context window, occupancy-derived rather than cumulative), `fs-client` (with `clientCapabilities.fs.readTextFile` advertised, agy still executes file tools locally and sends zero `fs/*` server requests; a failure means the closed option (a-fs) verdict must be re-evaluated; target file configurable via `ACP_ENGINE_FS_TARGET`), `native-subagent-guard` (provisions the policy-enforcer bundle under a disposable gemini root, runs a live turn that attempts native `invoke_subagent`, verifies the Mode A deny remediation naming the config key and mapped OpenCode session id, then verifies `call_mcp_tool(opencode-tools, subagent)` reaches the host `subagent` tool over the loopback bridge), `profile-runtime-home` (runs a live shell command through the runtime environment and verifies real `HOME`/`REAL_HOME`, real cache paths, and `~` resolution; with `ACP_ENGINE_PROFILE_HOME` set it drives the signed-in named-profile `.gemini` variant), and `aux-single-login` (drives `AcpTransport` with `--cli_dir_name aux` on the signed-in `agy` binary and verifies the auxiliary turn succeeds on the single primary login with no `aux-home` created, `read_file` on a canary file is blocked, and `mcp(*)` does not execute a canary MCP server). A check that cannot run (no `agy` binary or no session) reports NOT PERFORMED with the blocker instead of PASS. The permission and question checks wire tool decisions through `createOpencodePermissionGateway`.

## Documentation

- [README.md](README.md) — Installation & usage
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Detailed architecture guide
- [docs/ANTIGRAVITY_API_SPEC.md](docs/ANTIGRAVITY_API_SPEC.md) — API reference
- [CHANGELOG.md](CHANGELOG.md) — Version history
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — Canonical judgement-call standards for the code-review Standards axis

## Verification & Governance

### Agent Session Lifecycle

Session Start (mandatory): read this contract, then `docs/VERIFICATION.md` for
the verification events and the verify-once cache, and `GLOSSARY.md` before
naming domain concepts; update the glossary when a term crystallises. Follow
the Karpathy behavioral rules: think before coding, simplicity first
(KISS/YAGNI), surgical edits, and goal-driven verification loops.

Session End: confirm every check required for the change passes per
`docs/VERIFICATION.md` (fast pre-commit run or full run) and record the
verification evidence in the task report before handing off.

### Verification Pipeline

- Install hooks once per clone: `bash scripts/install_git_hooks.sh` (sets `git config core.hooksPath .githooks`).
- Pre-commit hook: `python3 scripts/verify_pipeline.py --fast` — typecheck (`src/` and `script/`), source hygiene check (`scripts/check_source_hygiene.py`), knip dead-code warnings, documentation drift gate, and staged-only ledger validation (`scripts/check_ledger.py`).
- Ledger validation gate: `python3 scripts/check_ledger.py --all` — validates execution ledgers under `docs/plans/NNNN-name-ledger.md` (blocking in full mode; runs in `--fast` when `docs/plans/` paths are staged).
- Release hygiene: `src/release-invariants.test.ts` scans `script/` and `scripts/` (`.ts`, `.mjs`, `.js`, `.sh`) for OAuth client credential and legacy Cloud Code endpoint literals, and `.github/` for upstream-fork or legacy `opencode-antigravity-auth` references. Legacy quota, Raspberry Pi, and spike helper scripts were removed; do not reintroduce them.
- Source hygiene gate: `python3 scripts/check_source_hygiene.py` — zero-dependency check blocking `as any`, `@ts-ignore`, `@ts-expect-error`, empty `catch {}`, and `console.log(` in `src/`.
- Script typecheck: `npm run typecheck:scripts` (`tsconfig.scripts.json`) — checks `script/**/*.ts` in both fast and full pipeline modes.
- Documentation drift gate: contracts in `docs/contracts/doc-contracts.json` (v2) map narrow contract-boundary code paths to governing docs (`severity: "block"` fails pre-commit; `severity: "warn"` is advisory; git timestamp lag runs only when `checkTimestamp: true`, so routine bugfixes/refactors do not force edits to `docs/ARCHITECTURE.md`). Deterministic checks run on every `--check`: `prohibitedStaleReferences`, relative internal Markdown links (`linkCheckDocs`), and `settings-registry` parity (`src/plugin/config/registry.ts` vs `docs/SETTINGS.md`). `excludePaths` (e.g. `*.test.ts`) removes test files from contract triggers.
- Full verification: `python3 scripts/verify_pipeline.py` — adds `npm test`, turns knip findings blocking, and runs `npm audit --json` (blocking on `critical`, warning with root packages on lower severities; bypass with `--skip-vuln`).
- Runner selection: `npm` is used when on `PATH`, falling back to `bun`; each package's declared `test` script runs via `npm test` (vitest run). Every check is bounded by a timeout — 900 s for the test step, 300 s for type check and knip, 120 s for the documentation drift gate — and a timeout fails the check with the elapsed limit instead of hanging the pipeline. Timeout messages render the limit accurately (numeric limit in seconds, or "unbounded" when no limit is set).
- Windows contributors: run the Python commands with `python` instead of `python3`; bash hooks require Git Bash or WSL.

### Pre-Commit Code Review

Run the two-axis `code-review` check and resolve blocking findings before committing implementation changes or technical contract documents (`docs/api/**`, `docs/decisions/**`, `CODING_STANDARDS.md`, `docs/contracts/doc-contracts.json`, `AGENTS.md`):

- **Standards axis**: against `CODING_STANDARDS.md` + `.agents/rules/`.
- **Spec axis**: against the originating issue or plan.

### Git & Operational Constraints

- No uninstructed git actions: never create commits, push branches, or open or merge pull requests unless the user commands it in the current turn.
- Branch naming: use descriptive Conventional prefixes (`feat/<slug>`, `fix/<slug>`, `chore/<slug>`, `docs/<slug>`, `refactor/<slug>`) off `main`; never commit feature work directly to `main`.
- One-problem PR scope and issue tracking: each PR addresses exactly one problem or approved plan and links its tracking issue (or `Fixes #<id>` when closing one); split unrelated changes into separate branches and PRs.
- No PR to `main` for unfinished work: experimental or in-progress commits stay on their feature branches; a PR targeting `main` lands only when the referenced feature log or plan is fully resolved and verified end-to-end.
