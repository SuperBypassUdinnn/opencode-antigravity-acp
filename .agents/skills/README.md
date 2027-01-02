# Agent Skills Catalog — opencode-antigravity-provider

This directory contains project-local **agent skills** for opencode-antigravity-provider. Each skill provides instructions and workflows for AI agents.

## Directory Structure

```text
.agents/skills/
├── README.md                      <- Catalog and execution guide
├── brainstorming/
│   └── SKILL.md                   <- Design spec authoring pipeline (docs/specs/)
├── grill-me/
│   └── SKILL.md                   <- Structured decision and architecture interview
├── writing-plans/
│   └── SKILL.md                   <- Numbered plan authoring pipeline (docs/plans/)
├── subagent-driven-development/
│   └── SKILL.md                   <- Task-by-task execution with ledger validation
├── feature-dev-workflow/
│   └── SKILL.md                   <- Contract-first feature development pipeline
└── code-review/
    └── SKILL.md                   <- Two-axis pre-commit code review gate (Standards + Spec)
```

## Agent Execution Steps
1. Read this `README.md` to identify the skill matching your current task.
2. Read `<skill>/SKILL.md` to understand the step-by-step workflow.
3. Follow the pipeline order: author the spec with `brainstorming`, write the plan with `writing-plans`, execute it with `subagent-driven-development`, and run `code-review` before committing implementation or technical contract changes.

## Skill Catalog

| Skill | Trigger Keywords | Directory | Description |
| :--- | :--- | :--- | :--- |
| **brainstorming** | `brainstorm`, `design`, `spec`, `architecture`, `PRD`, `new feature` | [`brainstorming/`](brainstorming/SKILL.md) | Authoring pipeline for design specs and PRDs under `docs/specs/` and `docs/product/` |
| **grill-me** | `grill-me`, `grill`, `stress-test`, `crucial decision` | [`grill-me/`](grill-me/SKILL.md) | Interview workflow for stress-testing assumptions, edge cases, and trade-offs |
| **writing-plans** | `plan`, `writing-plans`, `implementation plan`, `break into tasks` | [`writing-plans/`](writing-plans/SKILL.md) | Plan authoring pipeline targeting `docs/plans/NNNN-name.md` with flat Task headings |
| **subagent-driven-development** | `subagent-driven-development`, `execute plan`, `SDD`, `dispatch task` | [`subagent-driven-development/`](subagent-driven-development/SKILL.md) | Task-by-task plan execution with per-plan ledger and two-axis review gates |
| **feature-dev-workflow** | `feature`, `new feature`, `endpoint`, `migration`, `screen`, `API` | [`feature-dev-workflow/`](feature-dev-workflow/SKILL.md) | Contract-first feature development pipeline from backlog to PR |
| **code-review** | `review`, `code-review`, `review since`, `pre-commit review`, `PR review` | [`code-review/`](code-review/SKILL.md) | Two-axis pre-commit review (Standards + Spec) against repo standards and specs |
