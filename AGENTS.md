# AGENTS.md

Guidance for AI agents working with this repository.

## Overview

OpenCode plugin for Google Antigravity OAuth. Intercepts `fetch()` calls to `generativelanguage.googleapis.com`, transforms them to Antigravity format, and handles auth, quota, recovery, and multi-account rotation.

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
npm run test:e2e:models              # E2E: model availability check
npm run test:e2e:regression          # E2E: regression suite
```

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
├── v2.ts                    # OpenCode V2 plugin registration & lifecycle
├── plugin.ts                # Main entry, fetch interceptor
├── constants.ts             # Endpoints, headers, API config, system prompts
├── antigravity/oauth.ts     # OAuth token exchange
└── plugin/
    ├── auth.ts              # Token validation & refresh
    ├── request.ts           # Request transformation (core logic)
    ├── request-helpers.ts   # Schema cleaning, thinking filters
    ├── thinking-recovery.ts # Turn boundary detection
    ├── recovery.ts          # Session recovery (tool_result_missing)
    ├── quota.ts             # Quota checking (API usage stats)
    ├── cache.ts             # Auth & signature caching
    ├── accounts.ts          # Multi-account management & storage
    ├── rotation.ts          # Account rotation & error parsing
    ├── stall-guard.ts       # Network header & stream body idle timers
    ├── discovery-gate.ts    # Concurrency gate for model discovery
    ├── storage.ts           # Persistent storage schemas (Zod)
    ├── project.ts           # Managed project context resolution
    ├── reset-time.ts        # Local-timezone reset stamps for user-facing output
    └── debug.ts             # Debug logging utilities
```

## Key Design Patterns

### 1. Request Interception
Plugin intercepts `fetch()` for `generativelanguage.googleapis.com`, transforms to Antigravity format. Two header styles: `antigravity` (Hub User-Agent) and `gemini-cli` (nodejs-client UA).

### 2. Claude Thinking Blocks
ALL thinking blocks are stripped from outgoing requests for Claude models. Claude generates fresh thinking each turn. This eliminates signature validation errors.

### 3. Session Recovery
When tool execution is interrupted (ESC/timeout), the plugin injects synthetic `tool_result` blocks to recover the session without starting over.

### 4. Schema Sanitization
Tool schemas are cleaned via allowlist. Unsupported fields (`const`, `$ref`, `$defs`) are removed or converted to Antigravity-compatible format.

### 5. Multi-Account Load Balancing
Accounts rotate on rate limits. Gemini has dual quota pools (Antigravity headers + Gemini CLI headers). Deterministic rejections (license, eligibility, TOS) bench accounts persistently instead of paying for another attempt.

### 6. Client Identity
The only identity on the wire is the Hub User-Agent (`antigravity/hub/<version> (aidev_client; os_type=darwin; arch=arm64; cl=<changelist>)`), resolved at call time from the live Hub update manifest. The darwin/arm64 platform claim mirrors the only build channel the Hub updater publishes (`latest-arm64-mac.yml`; the linux/mac/generic channels return 404 as of 2026-12-07). Do not introduce per-account synthetic device identities (random deviceIds, session tokens, client metadata): the earlier fingerprint bookkeeping was removed because it was never sent on the wire and reads as evasion tooling. Legacy `fingerprint`/`fingerprintHistory` keys in `antigravity-accounts.json` are ignored on load and stripped by the v3-to-v4 migration.

## Dependencies

- `zod ^4` — schema validation (NOT zod v3)
- `@opencode-ai/plugin` — OpenCode plugin interface
- `@openauthjs/openauth` — OAuth client
- `proper-lockfile` — file locking for concurrent access
- `xdg-basedir` — XDG directory resolution

## Testing

- Framework: **Vitest 3** with native ESM
- Config: `vitest.config.ts`
- Tests colocated: `src/plugin/foo.test.ts` next to `src/plugin/foo.ts`
- Use `describe`/`it`/`expect` — standard Vitest API
- Mock with `vi.fn()`, `vi.spyOn()`, `vi.mock()`

## Helper Scripts

- `scripts/measure-acp-processes.mjs` — Measures the ACP process footprint: the number of `agy acp` processes, their descendants, and the PSS of the `opencode serve` process tree. Reads `/proc` only (Node built-ins, no new dependencies). Run `node scripts/measure-acp-processes.mjs [--json]`; exits 0 always (measurement, not a gate). Field meanings and at-rest vs. loaded readings are documented in the "Measuring the ACP process footprint" recipe in `docs/ARCHITECTURE.md`.
- `script/test-acp-engine.ts` — Live engine smoke suite for the ACP transport: drives the real `agy acp` child through the plugin's own code and asserts observable outcomes. Run `npx tsx script/test-acp-engine.ts [check ...]`; exit code 0 when every requested check passes or is explicitly not performed, 1 when a requested check fails. Checks: `permission` (an allowed tool actually executes in agy), `session-reuse` (two turns with one `x-opencode-session-id` header share one agy session id), `mcp` (a mirrored local MCP server's echo tool completes through agy), `question` (agy elicitation maps to an OpenCode form and completes with the selected value), `thinking` (native Gemini thought parts stream with `thoughtsTokenCount` in the final usage; reports the applied `thought_level`), and `streaming` (the first body chunk arrives materially before the stream closes on a live turn). A check that cannot run (no `agy` binary or no session) reports NOT PERFORMED with the blocker instead of PASS.

## Documentation

- [README.md](README.md) — Installation & usage
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Detailed architecture guide
- [docs/ANTIGRAVITY_API_SPEC.md](docs/ANTIGRAVITY_API_SPEC.md) — API reference
- [CHANGELOG.md](CHANGELOG.md) — Version history
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — Canonical judgement-call standards for the code-review Standards axis

## Verification & Governance

### Verification Pipeline

- Install hooks once per clone: `bash scripts/install_git_hooks.sh` (sets `git config core.hooksPath .githooks`).
- Pre-commit hook: `python3 scripts/verify_pipeline.py --fast` — typecheck, knip dead-code warnings, documentation drift gate.
- Full verification: `python3 scripts/verify_pipeline.py` — adds `npm test` and turns knip findings blocking.
- Runner selection: `npm` is used when on `PATH`, falling back to `bun`; each package's declared `test` script runs via `npm test` (vitest run). Every check is bounded by a timeout — 900 s for the test step, 300 s for type check and knip, 120 s for the documentation drift gate — and a timeout fails the check with the elapsed limit instead of hanging the pipeline. Timeout messages render the limit accurately (numeric limit in seconds, or "unbounded" when no limit is set).
- Windows contributors: run the Python commands with `python` instead of `python3`; bash hooks require Git Bash or WSL.

### Pre-Commit Code Review

Run the two-axis `code-review` check and resolve blocking findings before committing implementation changes or technical contract documents (`docs/api/**`, `docs/decisions/**`, `CODING_STANDARDS.md`, `docs/contracts/doc-contracts.json`, `AGENTS.md`):

- **Standards axis**: against `CODING_STANDARDS.md` + `.agents/rules/`.
- **Spec axis**: against `.planning/`, `docs/backlog/features/`, or the originating issue/plan.

### Git & Operational Constraints

- No uninstructed git actions: never create commits, push branches, or open or merge pull requests unless the user commands it in the current turn.
- No PR to `main` for unfinished work: experimental or in-progress commits stay on their feature branches; a PR targeting `main` lands only when the referenced feature log or plan is fully resolved and verified end-to-end.
