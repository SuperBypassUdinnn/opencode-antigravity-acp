# Verification Policy — opencode-antigravity-acp

Canonical verification policy for this repository. All wording is
machine-agnostic: the commands themselves live in `scripts/verify_pipeline.py`,
`.githooks/pre-commit`, and the TypeScript checks; this document states when
each event runs, what the cache covers, how to bypass the hook, and which
documentation gates apply.

## Verification Events

### Per-task verification

Run `python3 scripts/verify_pipeline.py --fast` on every task. The pre-commit
hook performs this same invocation on every commit. Fast mode runs the
TypeScript typecheck, the knip dead-code scan (warnings only), and the
documentation drift gate; it skips the test suite and the E2E suite.

### Pre-commit hook

`.githooks/pre-commit` runs `python3 scripts/verify_pipeline.py --fast` and
consumes the verify-once cache: identical inputs are served from the cache
(`[PASS] Cached verification result (inputs unchanged): <key8>`), while any
input change forces a real run. A corrupt or unreadable cache file is ignored
with a warning and the pipeline runs for real.

### Full run

Run `python3 scripts/verify_pipeline.py` (full mode) only at branch-finish,
before opening a pull request, and again after review-driven changes. Full mode
adds the package test suite (`npm test`, bounded at 900 s), turns knip findings
blocking, and auto-runs any detected E2E suite; suites under `tests/e2e/`,
`playwright.config.*`, and `scripts/e2e_test.sh` are detected but skipped under
`--fast`. CI (`.github/workflows/ci.yml`) runs this same full pipeline on every
push and pull request to `main`, so knip findings block in CI as well.

## Pipeline Gates

- TypeScript checks: every `package.json` outside `node_modules` and `.git`
  runs `typecheck` in both modes (this repository standardizes on
  `tsc --noEmit` as the static gate; no linter is configured) and `npm test`
  in full mode only, selected npm-first with bun as fallback.
- Dead-code detection: knip scans unused declarations and exports; findings
  warn in `--fast` and block in full mode. Scope the gate via `ignorePatterns`
  in `knip.json` with rationale comments.
- Documentation drift: `python3 scripts/doc_drift_check.py --check` enforces
  the contract map at `docs/contracts/doc-contracts.json`.
- E2E detection: `tests/e2e/`, `playwright.config.*`, and
  `scripts/e2e_test.sh` are auto-detected and executed in full mode only.

## Verification Cache

The cache key covers HEAD plus the working tree (tracked diffs and untracked,
non-ignored files), so any committed or uncommitted content change invalidates
the entry and forces a real run. Entries are stored in `verify-cache.json`
inside the git directory (`git rev-parse --git-path verify-cache.json`), i.e.
git-dir storage outside the working tree. PASS entries are subject to an
8-entry PASS cap: storing a ninth entry evicts the oldest one, and a failing
run evicts its own entry. Pass `--no-cache` to ignore the cache and force a
real verification run.

## Bypass

Bypass the pre-commit hook entirely with `git commit --no-verify`. Reserve
this for cache or transient environment failures; never use it as a substitute
for fixing a failing check.

## Documentation Gates

- Documentation drift: `python3 scripts/doc_drift_check.py --check` (enforced
  by the pre-commit hook through the pipeline's documentation drift check).
- Backlog parity (run manually when touching feature execution logs):
  `python3 scripts/sync_backlog_status.py --check`.
