# Coding Standards — opencode-antigravity-provider

Canonical repository coding standards evaluated during the `code-review` **Standards** axis and human code review.

- **Mode**: `standalone`
- **Active Stacks**: `ts`

## Scope and Non-Duplication Rule

- Reserve this document for **judgement calls**, cross-file consistency, architectural conventions, and explicit overrides that automated tools cannot verify.
- Do **not** duplicate mechanical formatting, import-order, or syntax rules already enforced by `scripts/verify_pipeline.py` and stack linters. If a recurring mistake can be caught deterministically, add a linter rule or CI check instead of prose here.
- Verification policy (events, pipeline gates, cache, bypass, documentation gates) lives in [`docs/VERIFICATION.md`](docs/VERIFICATION.md); this document covers judgement calls only.
- Register new domain terms in [`GLOSSARY.md`](GLOSSARY.md) before using them in code, and keep code names aligned with the glossary.

## Cross-Stack Standards

### 1. Naming and Intent
- Name functions, types, modules, and error codes after the domain concept they represent.
- Avoid vague catch-all names (`util`, `helper`, `misc`, `common`, `data`) when a specific responsibility exists.

### 2. Module Boundaries and Dependencies
- Respect the domain boundaries in `docs/ARCHITECTURE.md` and `.agents/rules/architecture.md`.
- Keep transport/UI layers decoupled from core domain logic and persistence implementations.

### 3. Error Handling and Observability
- Handle errors explicitly with actionable context; never swallow errors silently.
- Emit structured, machine-readable error codes (`ERR_...`) at API boundaries and keep secrets and PII out of logs and error messages.

### 4. Testing Expectations
- Cover happy paths, boundary/error paths, and bug regressions for behavioral changes.
- Keep unit tests deterministic and isolated; assert observable behavior rather than private implementation details.

### 5. Change Discipline and Scope
- Keep changes surgical and scoped to the task; avoid speculative abstractions (KISS/YAGNI).
- Do not mix unrelated formatting sweeps or refactors into feature or bugfix commits.

### 6. Single Source of Truth for Critical Calculations
- Fees, taxes, proration, currency conversion, and crypto envelope math live in one tested canonical function; the function that runs must be the one that is tested.
- A duplicate inline copy of such math anywhere else is a blocking Standards-axis finding: extract and invoke the canonical function instead.

## Stack-Specific Standards

### TypeScript / Node

- Keep strict types across API, state, and component boundaries; avoid `any` escapes without a documented rationale.
- Validate untrusted external inputs (HTTP payloads, env vars, storage) at module boundaries before passing them deeper.
- Keep side effects, async lifecycles, and error states explicit rather than relying on implicit fallbacks.
- Keep shared types and contracts centralized; avoid duplicating request/response shapes across layers.

### Repo-Specific Conventions (not tool-enforced)

Nothing below is caught by `scripts/verify_pipeline.py`; the convention lives here because no formatter/linter is configured:

- **Formatting**: 2-space indent, double quotes, trailing commas in multiline constructs, NO semicolons. Do not reformat untouched code into a different style.
- **Imports**: relative paths WITHOUT file extensions (`import { foo } from "./plugin/accounts"`). This matches the dominant convention (147+ extensionless vs 29 with `.ts` at adoption time); note that older prose may still claim `.ts` extensions - this document wins.
- **Logging**: `createLogger("module-name")` for structured logging; `console.log` only for CLI/user-facing output; `debugLogToFile` for retry-loop diagnostics that must survive into the debug file.

### Plugin-House Semantics (blocking when violated)

- **Quota and rate-limit errors rotate accounts; they never fail the request** unless the whole pool is exhausted. Deterministic rejections (license, eligibility, TOS) bench the account persistently instead of paying for another attempt.
- **Enforcement benches never auto-recover**: `tosBlockedAt`/`licenseBlockedUntil` lift only through the manual clear-limits action after the user fixes the cause. Do not add timers that resurrect a benched account.
- **No synthetic per-account device identities**: the wire identity is the Hub User-Agent only. Random deviceIds, session tokens, client-metadata blocks, or any per-account identity rotation read as evasion tooling and are blocking findings; the 2026-12-07 fingerprint retirement is the precedent.
- **Instrumentation must not break the request path**: incident logging, toasts, and debug writes are fire-and-forget with targeted `catch` that comments why the failure is non-critical.
- **Persistent account state changes must hit disk in the same action** (`requestSaveToDisk()`), so a restart cannot resurrect a disabled account into the retry loop.

### Dead-Code Gate Rationale (knip.json)

This repository is consumed by the OpenCode plugin host, which loads entries dynamically; static analysis cannot see that consumption. The knip entry list (`index.ts`, `tui.ts`, `src/plugin.ts`, `src/v2.ts`) names those loader surfaces on purpose - it is a consumption declaration, not a suppression. The `script/fixtures/**` ignore was dropped because knip 6 reports it as unnecessary: the path-copied fixture (`script/test-opencode-package.mjs` copies `script/fixtures/fake-agy.mjs` by file path and never imports it) is not listed as an unused file today. Re-add the ignore with that rationale if a future knip version starts listing the path-copied fixture. Remaining `unused export` findings are real cleanup targets: fix by removing the `export` keyword or wiring real usage; never widen the ignore list to silence them.

Two narrow `ignoreIssues` entries remain, each for a category the unused-export rule does not cover:

- `src/plugin/acp/**` ignores `exports` and `types`: the ACP transport modules are a self-contained subsystem whose surface is consumed by the ACP tests and the plugin wiring, and its exports are intentionally module-scoped rather than package-scoped.
- `src/tui.ts` ignores `duplicates`: the published `./tui` module exposes the same plugin definition under a named export and the default export, because the host consumes the default export (`import tui from "opencode-antigravity-provider/tui"`) while existing consumers use the named one. The alias is part of the public contract and must not be collapsed.

## Fowler Smell Baseline Overrides

`code-review` applies a Fowler code-smell baseline heuristic by default. Document deliberate repository patterns here when a smell warning should be suppressed:

| Smell | Permitted Context / Rationale |
| :--- | :--- |
| *(none yet)* | Add explicit overrides as architecture decisions require them. |
