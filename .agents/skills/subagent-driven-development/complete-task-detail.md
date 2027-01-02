# references/complete-task-detail.md

What it is: Full "Complete the task" mechanics: structured completion fields, ledger validation, and wave integration checks.
When to read it: When a task passes review and is ready to be recorded complete.
SKILL.md section: "5. Complete the task"

When the review comes back clean — or every open finding is parked with a ruling at the cap — **run your independent controller check** (if not already run) and append the completion entry to `docs/plans/NNNN-name-ledger.md` using the required structured fields:

- `- Task <N>: runtime_verified=yes|no | verdict=PASS|WAIVED | controller_check=<summary> | evidence=<paths> | model=<value>` (for docs-only tasks, mark `docs-only` in the summary and record a lightweight check; for `WAIVED`, include `Ruling: <what>; <why>; <cost if wrong>` in the same line). Task numbering follows the plan's flat `### Task N:` headings.

Then validate the ledger before moving on or committing:

- Run `python3 scripts/check_ledger.py docs/plans/NNNN-name-ledger.md` (or `python3 scripts/check_ledger.py --all` at a wave boundary). The validator rejects malformed headers, wave, or task lines, and any `verdict=WAIVED` line without `Ruling:` in the same line.

**Wave Integration Check (at each Wave/Milestone boundary):** before starting the first task of Wave `W+1` (or the next subsystem/dependency tier when waves are not declared), run the live engine suite plus a cross-task integration smoke covering the completed wave, and record in `docs/plans/NNNN-name-ledger.md`:
`- Wave <W>: wave-check PASS|FAIL | cmd="<cmd>" | evidence=<paths>`.
A `wave-check FAIL` blocks the next wave until fixed and re-verified (`PASS`).

Then mark the todo complete and move on. Never move to the next task while the review has open Critical/Important issues, failed ledger validation, failed `wave-check`, or uninspected visual output.
