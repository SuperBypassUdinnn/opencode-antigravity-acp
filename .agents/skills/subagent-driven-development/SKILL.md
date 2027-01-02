---
name: subagent-driven-development
description: "Use when executing an approved implementation plan under docs/plans/ in opencode-antigravity-provider with independent tasks in the current session: fresh implementer per task, two-axis task review after each, and a final whole-branch review"
---

# Subagent-Driven Development (opencode-antigravity-provider)

- **Target Stacks**: `ts`

Execute an approved plan from `docs/plans/` by dispatching a fresh implementer subagent per task, a task review (spec compliance + code quality) after each, and a broad whole-branch review at the end. The plan's execution record is the per-plan ledger at `docs/plans/NNNN-name-ledger.md`.

**Core principle:** Fresh subagent per task + task review (spec + quality) + broad final review = high quality, fast iteration

**Rulings, not stalls.** A running plan does not wait on a human. Decide conflicts, ambiguities, plan defects, and caps. The spec under `docs/specs/` is the binding authority; the plan argues from it. Record every decision in the ledger as `Ruling: <what>; <why>; <cost if wrong>`.

Four things stop you, and only these: an irreversible or destructive operation; a security-sensitive action; a side effect outside the isolated branch that norms say you ask about first (a merge, a push, a publish); and a plan so broken that every path forward is a guess.

## Preconditions: Approval Gates

Both human approval gates precede Task 1:

- **Spec approval** — the written spec under `docs/specs/` is approved before plan authoring begins. Spec approval only permits invoking `.agents/skills/writing-plans/SKILL.md`.
- **Plan approval** — the written plan at `docs/plans/NNNN-name.md` is approved before execution starts. Plan approval only permits invoking this skill, and the approved spec and plan are committed together before Task 1 begins.

Do not start Task 1 when the plan has no recorded plan approval, or when its spec has no recorded spec approval. Stop and send the human partner back through `.agents/skills/brainstorming/SKILL.md` and `.agents/skills/writing-plans/SKILL.md` until both gates are satisfied.

## When to Use

**subagent-driven-development** is the default for medium and larger work with an approved plan. Inline execution is the exception: a small change or very few tasks where dispatch overhead exceeds the work; a task needing reasoning beyond the model you were provided; a harness with no subagent tool (follow the Inline Degraded Path below); or the human partner's explicit inline choice, which always wins.

See references/process-flow.md for the When to Use decision diagram.

## Inline Degraded Path

When your harness has no subagent tool, the controller executes the tasks itself inline and applies the SAME gates as the subagent path:

- Run the pre-flight suitability table with `Executor` set to `inline`, and pass the same pre-flight conflict scan and rulings. Record every task line in the ledger with `model=<value>` naming the model that actually did the work.
- Hold every task to the four live-evidence classes, including the controller independent check, and record the result in `controller_check=<summary>`.
- Obtain the task review from a second pass over the diff against the brief and spec, or from the human partner. The implementer's self-review never replaces the task review, and a controller acting as implementer still needs that second pass.
- Keep the fix loop, round caps, rulings-not-stalls, the 2-death rule, and the final whole-branch review with live E2E verification unchanged.

The executor changing never lowers the gates: task review, live evidence, ledger entries, and the final whole-branch review are required whether a subagent or the controller did the work. Note in the ledger that the run used the inline degraded path.

## The Process

See references/process-flow.md for the full process flow diagram.

High level: Setup -> per-task loop (dispatch implementer -> implement -> task review -> fix loop -> complete) -> final whole-branch review -> finish. Each task gets its own fresh subagent and its own review gate. Fix-loop rounds 1-3 resume the original implementer; rounds 4-5 use a fresh implementer on a more capable model; five rounds maximum, then adjudicate.

## Setup and Isolation

Use the isolation mechanism your harness provides: a per-session worktree, a plain feature branch, or no isolation when the repository is local-only and the human partner accepts working in place. Never start implementation on a main/master branch without the human partner's explicit consent. Identify the execution repository (the working tree where the work happens) and keep the plan and spec reachable from it.

Each plan owns a git-ignored scratch workspace (`<workspace>`) inside the execution repository, for example `.sdd/<plan-stem>/`, holding task briefs, implementer reports, review packages, and read-only snapshots. The ledger is tracked in the repository at `docs/plans/NNNN-name-ledger.md`, not in the scratch workspace. Another plan's workspace is never yours to read or write.

**Ledger recovery:** at skill start, check `docs/plans/NNNN-name-ledger.md`. If its first line names your plan file, tasks with a completion line are DONE — do not re-dispatch them; resume at the first task without one. A task whose last line is a fix round is mid-loop: resume the loop at the next round. A ledger whose first line names a different plan file is another plan's progress: leave it in place and create your own ledger. Conversation memory does not survive compaction; track progress in the ledger, not only in todos. The ledger is your recovery map: the commits it names exist in git even when your context no longer remembers creating them.

Read the plan once, note its context and Global Constraints, and create a todo per task. If the plan names a Spec under `docs/specs/`, read that too: the spec is the authority the plan argues from, and conflicts inside the plan resolve against it. A plan with no reachable spec gets a ledger note saying so — rulings made without one are provisional.

## Pre-Flight: Task-Suitability Table and Wave Integration

**Ledger Format (`docs/plans/NNNN-name-ledger.md`):** the project's `scripts/check_ledger.py` validates these exact shapes:

- Line 1 must start with `# SDD ledger — plan: <relative plan path>` (the em dash is literal).
- Wave-check lines must start with a `- ` bullet: `- Wave <W>: wave-check PASS|FAIL | cmd="<cmd>" | evidence=<paths>` (an optional scope in parentheses after `<W>`, such as `- **Wave <W> (<scope>):** wave-check PASS|FAIL | ...`, is also accepted).
- Task ledger lines use `- Task <N>: ...` with structured `key=value` fields: `runtime_verified=yes|no`, `verdict=PASS|WAIVED`, `controller_check=<summary>`, `model=<value>`. `verdict=WAIVED` requires an explicit `Ruling:` in the same line. Task numbering follows the plan's flat `### Task N:` headings.
- Validate with `python3 scripts/check_ledger.py docs/plans/NNNN-name-ledger.md` (or `python3 scripts/check_ledger.py --all` for every non-archived ledger) before completing a task.

**Pre-Flight Task-Suitability Table (mandatory):** write it to the ledger with one row per task and five columns:

| Task | Visual/Spatial? | Executor | Model Tier | Required Live Evidence |
| --- | --- | --- | --- | --- |
| Task N | yes / no | subagent / inline | team-default / escalated (exception) | exact CLI/render/probe/visual check (or `docs-only`) |

**Contract-First**: A spec must enumerate its impact on `docs/api/openapi.yaml`, `docs/DATABASE_SCHEMA.md`, and `GLOSSARY.md`, and the plan must sequence contract updates before dependent implementation tasks; never write business logic before updating these contracts. During the pre-flight scan, flag any task that depends on a contract update scheduled after it and rule on the ordering before execution starts.

**Pre-flight conflict scan:** Before dispatching Task 1, scan the plan once for conflicts, writing down what you checked as you check it:

- tasks that contradict each other or the plan's Global Constraints
- anything the plan explicitly mandates that the review rubric treats as a defect (a test that asserts nothing, verbatim duplication of a logic block)

The scan's output is a table, not a verdict. One row for every pair of tasks that share a file or an interface: the two tasks, what one produces against what the other consumes, and what you found. One row for every task: whether its own text agrees with itself — the tests it specifies against the code it specifies, the files it creates against the files it later touches. "The scan is clean" without those rows is not a scan you ran. Write the table to the ledger. Rule on everything you find before execution begins and record each ruling in the ledger.

**Engine Suite & Wave Integration Requirement:** any plan that touches runtime behavior, native CLIs, renderers, audio, or visual output MUST include (or define before Task 1) an opt-in live engine smoke suite (for example `@pytest.mark.engine`). Run it first to record the red baseline, and require all affected live engine checks to pass before dependent tasks proceed. At every declared Wave/Milestone boundary (or natural subsystem boundary), run the engine suite plus a cross-task integration smoke before starting the next wave, and record in the ledger:
`- Wave <W>: wave-check PASS|FAIL | cmd="<cmd>" | evidence=<paths>`.
Docs-only plans are exempt.

## Model Guidance

Use the subagent model your team or harness provides. Escalate deliberately for work that needs more capability than the default you were given — integration and judgment tasks, architecture and design, the final whole-branch review, and fix-loop rounds 4-5 — and record the model actually used in the ledger on every task (`model=<value>`). No specific provider or model identifier belongs in this skill.

## Live Evidence Standard & Controller Check

Every runtime-facing task report MUST provide all four live-evidence classes before review or completion (unit tests or mocks alone are never sufficient):

1. **Exact command(s) run** (against the real CLI, runtime, or renderer),
2. **Produced artifact path** (kept under a durable state directory; metadata/hashes in the repo ledger),
3. **Automated probe result** (`ffprobe`, frame-diff, `volumedetect`, JSON schema/keyframe inspection, PIL non-blank stats, etc.),
4. **Visual inspection note** via file read on the rendered PNG / rasterized PDF / extracted video frame whenever the task produces visual or spatial output.

- **Test wrapper:** run test suites bounded via the project's `scripts/verify_pipeline.py` (for example `python3 scripts/verify_pipeline.py --fast` while iterating and `python3 scripts/verify_pipeline.py` before committing). Record any suite run outside the pipeline in the ledger.

**Controller Independent Check:** for every subagent task, the controller runs one independent check not copied from the implementer's report (docs-only: lightweight check of file existence, diff scope, link/path validity). If `runtime_verified=no`, an independent controller live check (or written waiver `Ruling:`) is mandatory before completion. Record the check command, result, and artifact path in the ledger via `controller_check=<summary>`.

**Live Verification Rules:**
- A unit or mocked test is never live evidence for a native CLI, adapter, renderer, or audio path.
- `--version` or `commands` smoke checks are never live evidence for an adapter.
- A spec failure or missing live evidence can never be logged complete without a fix and re-review, or a written `Ruling:` at the loop cap.
- The final whole-branch review must verify live E2E execution (command, artifact, probe, visual read), not only unit tests and lint.
- The controller must inspect at least one command or artifact per task.

## The Task Loop

**Batch small same-shape work.** When several tasks are each a small, independent edit of the same kind, compose ONE dispatch brief listing every file and its change, send the whole batch to a single subagent, and review its diff as one unit. Reserve one-dispatch-per-task for work that needs its own judgment, its own tests, or its own review surface.

**Waiting on dispatched subagents:** never poll with short timeouts, and never sit in one silent, open-ended wait. While you have local work, keep working; child results arrive on their own. When genuinely idle, wait in bounded stretches (five to ten minutes), and between stretches post one line of status and reconcile your live children.

## 1. Dispatch the implementer

See references/dispatch-implementer-detail.md for full implementer dispatch mechanics, task-brief rules, report-file contract, and the implementer identity rule.

The implementer writes its full report to `<workspace>/task-N-report.md` with YAML frontmatter (`status`, `runtime_verified: yes|no`, and a concrete `runtime_reason` when `no`) plus the four live-evidence classes, then returns only status, commits, a one-line test summary, concerns, and the report path.

## 2. Handle the report

See references/handle-report.md for the four implementer statuses (DONE, DONE_WITH_CONCERNS, NEEDS_CONTEXT, BLOCKED) and output-cap dispatch discipline.

**Report-file contract:** the implementation report file persists across fix rounds and is the implementer's memory. Setting `runtime_verified=no` requires a concrete `runtime_reason` and flags the task for a mandatory controller live check before completion.

**Subagent Resilience (2-death rule):** covers any consecutive subagent failures on the same task (truncation, quota/rate limit, transport timeout, silent completion without `<workspace>/task-N-report.md` after bounded waiting):

- **After death #1:** inspect `git status --short` and `git diff`. Preserve valid partial edits (keep clean committed progress or save `<workspace>/task-N-partial-1.patch`), record `- Task <N>: subagent failure 1/2 (<cause>, partial_work=<preserved|none>)` in the ledger, and re-dispatch once with adjusted framing.
- **After two consecutive deaths on the same task:** stop dispatching identical subagents. Audit and preserve any partial work (`git diff` / `<workspace>/task-N-partial-2.patch`), finish the task inline in the controller with the full four live-evidence classes, and ledger `provenance=inline-after-2-deaths` alongside `Task <N>: Ruling: resilience: <failure cause, partial work preserved, inline completion>`. Always still obtain a task review (or whole-branch review if small) on the final diff.

## 3. Review the task

Per-task reviews are task-scoped gates. Never skip the task review, and never accept a report missing either verdict: spec compliance AND task quality are both required. Implementer self-review never replaces the task review; both are needed.

**Code-review dispatch provenance:** an implementer code-review dispatch that returns no report, returns an empty report, or exceeds its bounded wait is labeled in the implementation report as `review degraded: <axis> report lost (<reason>)`; an implementer self-review alone never satisfies the review gate. Before landing an implementer's work the controller verifies the report shows either both review axes returned clean or a `review degraded:` label; on the degraded path the controller re-runs the two-axis review natively per `.agents/skills/code-review/SKILL.md`'s degraded-run rule before the land step, and records `review_provenance: subagent` or `review_provenance: controller-self-review` in the task ledger so the wave summary shows which reviews were second-hand.

See references/review-task-detail.md for full review-package check details, no-commit tree snapshots, read-only snapshot behavior, global-constraints block guidance, and "Cannot verify from diff" handling.

## 4. The fix loop

See references/fix-loop-detail.md for full round mechanics, breaker adjudication detail, and re-review scoping.

## 5. Complete the task

See references/complete-task-detail.md for full structured-fields detail and wave integration check behavior.

## Final Review

See references/final-review-detail.md for full final-review package, read-only snapshot, live E2E, and fix-wave handling detail.

## Finish

Before you delete anything, collect every ledger line containing `Ruling:` — preflight rulings, parked findings, breaker adjudications, all of them — into your final message under "Rulings I made", in the order made, each with what it costs if wrong. The list is exhaustive: if the ledger holds a ruling, the list holds it.

When the final whole-branch review is clean and its fixes are landed on the branch, delete this plan's scratch workspace (`rm -rf <workspace>`) — the git history and the ledger are the record now. Sibling directories belong to other plans; leave them alone. Finish the branch with your team's normal review and merge workflow; never land to main before the controller's final review passes.

## References

- `references/process-flow.md`: When to Use decision diagram and The Process flow diagram.
- `references/dispatch-implementer-detail.md`: Full implementer dispatch mechanics, task-brief rules, and report-file contract.
- `references/handle-report.md`: Four implementer statuses and output-cap dispatch discipline.
- `references/review-task-detail.md`: Full review task mechanics.
- `references/fix-loop-detail.md`: Full fix loop mechanics.
- `references/complete-task-detail.md`: Full complete task mechanics.
- `references/final-review-detail.md`: Full final review mechanics.
- `references/example-workflow.md`: Complete worked example.
