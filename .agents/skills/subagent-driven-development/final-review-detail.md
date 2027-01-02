# references/final-review-detail.md

What it is: Full "Final Review" mechanics: final whole-branch review package, read-only snapshot, live E2E requirement, and fix-wave handling.
When to read it: Before dispatching the final whole-branch review.
SKILL.md section: "Final Review"

The final whole-branch review gets a validated package and a read-only snapshot guard too: build the review package from MERGE_BASE to HEAD (MERGE_BASE = the commit the branch started from, e.g. `git merge-base main HEAD`), verify the working tree is clean and the expected task reports exist in `<workspace>`, and record `git status --porcelain` plus `git rev-parse HEAD` before dispatch and compare on return. Include the package diff path plus live E2E evidence paths (and the ledger's deferred-minor and parked lines) in the final review dispatch, so the final reviewer reads one file instead of re-deriving the branch diff with git commands. Dispatch on the most capable available model (per Model Guidance), using the two-axis review process from `.agents/skills/code-review/SKILL.md` (parallel sub-agents when available, or the degraded self-review rule).

For runtime-facing branches, the final whole-branch review MUST verify live E2E execution (engine suite + full product or pipeline run + visual `read` inspection), not only unit tests and lint. Also validate the final ledger with `python3 scripts/check_ledger.py docs/plans/NNNN-name-ledger.md`.

If the final whole-branch review returns findings, dispatch ONE fix subagent with the complete findings list — not one fixer per finding. Per-finding fixers each rebuild context and re-run suites. Then run exactly one scoped re-review of the fix wave (the fix-range diff package from FIX_BASE to HEAD). Adjudicate any residual findings as in the task loop's breaker: park with rulings, or rule on the load-bearing ones and ledger what you decided. Only the four stop classes stop you here. There is no second fix wave — residual load-bearing findings surface to your human partner when the branch is finished.
