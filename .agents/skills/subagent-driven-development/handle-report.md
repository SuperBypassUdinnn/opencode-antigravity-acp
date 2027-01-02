# references/handle-report.md

What it is: "Handle the report" and output-cap dispatch discipline.
When to read it: When you need the full details of the four implementer statuses, review-package creation, and dispatch discipline for capped models.
SKILL.md section: "2. Handle the report"

Implementer subagents report one of four statuses. Handle each appropriately:

**DONE:** Build the review package before dispatching the reviewer. Verify the reported commit matches `git rev-parse HEAD` and the working tree is clean, write the diff and stat from BASE to HEAD into a review-package file under `<workspace>` (for example `<workspace>/task-N-review.diff`), and dispatch the task reviewer with the printed package path. BASE is the commit you recorded before dispatching the implementer — never `HEAD~1`, which silently drops all but the last commit of a multi-commit task.

**DONE_WITH_CONCERNS:** The implementer completed the work but flagged doubts. Read the concerns before proceeding. If the concerns are about correctness or scope, address them before review. If they're observations (e.g., "this file is getting large"), note them and proceed to review.

**NEEDS_CONTEXT:** The implementer needs information that wasn't provided. Provide the missing context and re-dispatch.

**BLOCKED:** The implementer cannot complete the task. Assess the blocker:
1. If it's a context problem, provide more context and re-dispatch with the same model
2. If the task requires more reasoning, re-dispatch with a more capable model
3. If the task is too large, break it into smaller pieces
4. If the plan itself is wrong, rule on the correction, ledger it, and re-dispatch with the ruling carried in the dispatch

**Never** ignore an escalation or force the same model to retry without changes. If the implementer said it's stuck, something needs to change.

If the implementer asks questions — before starting or mid-task — answer clearly and completely, provide additional context if needed, and don't rush it into implementation.

**Output-cap dispatch discipline:** when dispatching to a model with a small max-output cap, prevent truncation instead of waiting for it. Require: (a) small incremental edits, one hunk or short block per edit call; (b) long file writes and test additions split across sequential edits with a `<!-- CONTINUE -->` marker; (c) a hard line cap on the completion reply (the report file carries the detail); (d) report files written in 2-3 sections, never one giant write. Reviewer dispatches need the same treatment: instruct the reviewer to cap its reply (verdicts one line each with file:line) instead of re-reading the diff to grow the report.
