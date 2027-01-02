# references/example-workflow.md

What it is: Worked example of the full SDD loop executed end-to-end on a sample plan.
When to read it: When you want to see the full SDD loop applied to a plan.
SKILL.md section: "Example Workflow"

```text
You: I'm using Subagent-Driven Development to execute this plan.

[Preconditions: spec approved; plan approved and committed before Task 1]
[Setup: isolation verified; scratch workspace prepared]
[Ledger created at docs/plans/0002-feature-plan-ledger.md with line 1 naming docs/plans/0002-feature-plan.md]
[Read plan file once: docs/plans/0002-feature-plan.md]
[Write suitability table and pre-flight conflict scan to the ledger; record rulings]
[Create todos for all tasks]

Task 1: Hook installation script

[Extract Task 1 brief; dispatch implementer with brief + report paths + context]

Implementer: "Before I begin - should the hook be installed at user or system level?"

You: "User level (the user's home directory)"

Implementer: [Later]
  - Implemented install-hook command
  - Added tests, 5/5 passing
  - Self-review: Found I missed --force flag, added it
  - Committed

[Record BASE = previous HEAD; build review package BASE..HEAD; dispatch task reviewer with the package path]
Task reviewer: Spec pass - all requirements met, nothing extra.
  Strengths: Good test coverage, clean. Issues: None. Task quality: Approved.

[Ledger: Task 1: runtime_verified=yes | verdict=PASS | controller_check=<summary> | evidence=<paths> | model=<value>]

Task 2: Recovery modes

[Extract Task 2 brief; dispatch implementer with brief + report paths + context]

Implementer: [No questions]
  - Added verify/repair modes
  - 8/8 tests passing
  - Committed

[Record BASE; build review package BASE..HEAD; dispatch task reviewer with the package path]
Task reviewer: Spec fail:
  - Missing: Progress reporting (spec says "report every 100 items")
  Issues (Important): Magic number (100)

[Fix round 1: resume the implementer with both findings]
Implementer: Added progress reporting, extracted PROGRESS_INTERVAL constant.
  Re-ran test/recovery.test.js - 10/10 passing. Fix report appended.

[Build fix diff FIX_BASE..HEAD; dispatch scoped re-review]
Re-reviewer: Missing progress reporting - ADDRESSED (src/recovery.js:41).
  Magic number - ADDRESSED (src/recovery.js:7). New breakage: none.
  Verdict: all findings addressed.

[Ledger: Task 2: fix round 1/5 (2 addressed, 0 open; commits d4e5f6a..b7c8d9e)]
[Ledger: Task 2: runtime_verified=yes | verdict=PASS | controller_check=<summary> | evidence=<paths> | model=<value>]

...

[After all tasks]
[Build final whole-branch package MERGE_BASE..HEAD; dispatch final reviewer on the most capable available model]
Final reviewer: All requirements met. Deferred minors triaged: none block merge.

[Validate ledger with scripts/check_ledger.py; collect every ruling; delete the plan scratch workspace]

Done! Finish the branch through the team workflow.
```
