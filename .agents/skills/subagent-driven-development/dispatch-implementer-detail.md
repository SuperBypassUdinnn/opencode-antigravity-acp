# references/dispatch-implementer-detail.md

What it is: Full "Dispatch the implementer" mechanics: BASE recording, no-self-landing, task-brief pre-flight, report-file naming, and dispatch prompt composition.
When to read it: When composing an implementer dispatch or a fresh fix-round dispatch.
SKILL.md section: "1. Dispatch the implementer"

Record BASE (`git rev-parse HEAD`) before dispatching — the review package and fix-round diffs need it.

**No self-landing:** the implementer commits on the task branch only. It never runs `git merge`, `git rebase` onto main, or any command that changes what main points at; the controller lands after the whole-branch review. The dispatch carries this as "You Never Land to Main"; include the same line in fresh fix-round implementer dispatches (fix-loop rounds 4-5), which do not reuse the first dispatch.

**Task brief:** before dispatching an implementer, extract the task's full text from the plan's flat `### Task N:` heading into a uniquely named brief file under `<workspace>`, for example `<workspace>/task-N-brief.md`. Verify the brief file exists and is non-empty before dispatching; a missing brief is a CONTROLLER error, not an implementer problem. Compose the dispatch so the brief stays the single source of requirements. Your dispatch should contain: (1) one line on where this task fits in the project; (2) the brief path, introduced as "read this first — it is your requirements, with the exact values to use verbatim"; (3) interfaces and decisions from earlier tasks that the brief cannot know; (4) your resolution of any ambiguity you noticed in the brief; (5) the report-file path and report contract. Exact values (numbers, magic strings, signatures, test cases) appear only in the brief. Never make a subagent read the whole plan file.

**Report file:** name the implementer's report file after the brief using an absolute path inside the execution repo's scratch workspace (`<workspace>/task-N-brief.md` -> `<workspace>/task-N-report.md`) and put that exact absolute path in the dispatch prompt so it is never resolved relative to `~`. The implementer writes the YAML frontmatter (`status`, `runtime_verified: yes|no`, `runtime_reason`) plus the four live-evidence classes there and returns only status, commits, a one-line test summary, concerns, and the report path. Setting `runtime_verified: no` requires a concrete `runtime_reason` and flags the task for a mandatory controller live check before completion.

**Pre-commit claim check:** if your harness provides a file-claim or lock registry, the implementer runs its status check before each commit and treats a foreign live claim on a staged file as BLOCKED for the controller to coordinate, never as something to force through. Plain `git status` is not a substitute for the claim check because it cannot see another session's claim.

A dispatch prompt describes one task, not the session's history. Do not paste accumulated prior-task summaries ("state after Tasks 1-3") into later dispatches — a fresh subagent needs its task, the interfaces it touches, and the global constraints. Nothing else.

**Prompt essentials:** the implementer reads the brief first; asks questions before starting when the brief, approach, dependencies, or acceptance criteria are unclear; implements exactly what the task specifies; runs suites bounded via `scripts/verify_pipeline.py`; follows TDD when the task requires it; commits on the branch; self-reviews its own diff; and reports back. The dispatch carries the no-subagents contract: the implementer never dispatches subagents — not helpers, and never a reviewer. Review arrives from the controller, after the report. The dispatch also carries response discipline for output-capped models: keep the final reply short because the report file carries detail, stage long file writes with a continuation marker, and split report writes into sections instead of one giant write.

If an earlier task parked a finding in the area this task touches, carry a pointer to that ledger entry in the dispatch.

Record the implementer's agent identity from the dispatch result — fix-loop rounds 1-3 resume this agent.

Never dispatch multiple implementation subagents in parallel (conflicts).
