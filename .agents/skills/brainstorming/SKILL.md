---
name: brainstorming
description: "You MUST use this before any creative work in opencode-antigravity-provider: creating features, building components, adding functionality, or modifying behavior. Explores user intent, requirements, and design before implementation; architecture questions run through the grill-me interview; new multi-spec initiatives run the Product path gated on an approved PRD."
---

# Brainstorming Ideas Into Designs (opencode-antigravity-provider)

- **Target Stacks**: `ts`

Help turn ideas into fully formed designs and specs through natural collaborative dialogue.

Start by classifying how much process the request needs, then work through your path: understand the context, refine the idea, present a design, and get your human partner's approval.

## Establish Shared Understanding

The outcome of brainstorming is an understanding your human partner can recognize and correct, grounded in what they want to accomplish.

1. **Discover intent.** Use the request and available context to identify the intended outcome, who it is for, and what success looks like. When that information is missing, ask one focused question about purpose or intended use before proposing features or an approach. Knowing the app genre does not tell you why your partner wants it. Gathering missing requirements does not ask them to authorize the task again.
2. **Write back your understanding.** Summarize the intended outcome, relevant constraints, and success criteria in a short note your partner can assess. Separate what they said from assumptions. Invite correction and incorporate their answer before treating this as the design brief.
3. **Carry intent into the design.** Preserve the agreed understanding in the selected path's design artifact: the written spec for architectural work, or the in-chat design or probe for bounded work and spikes. Check proposed features and technical choices against that understanding.

When the request already supplies the purpose and constraints, reflect that understanding instead of asking the same questions again. Keep the note concise; its accuracy and the opportunity to correct it matter.

<HARD-GATE>
Before taking any implementation action, including invoking an implementation skill, writing product code, scaffolding, installing product dependencies, or creating an external project, complete the selected path's prerequisites:

- Spike: the human partner approves the question and probe.
- Bounded: the human partner approves the short in-chat design.
- Architectural: the human partner reviews and approves the written spec (spec approval), then reviews the written implementation plan (plan approval) and selects its execution method. Conversational design approval only permits writing the spec; spec approval only permits invoking writing-plans. Plan approval authorizes the pre-execution commit (Artifact Commit Gate below): the approved spec and plan are committed before the first implementation task runs.
- Product: the human partner reviews and approves the written PRD at `docs/product/PRD.md`, which is committed before the first feature spec is written. Feature specs then pass the Architectural gates (spec approval, then plan approval, before implementation).

A reply approves the stage actually presented. Approval of an idea or feature scope does not approve artifacts that do not exist yet. Resume at the earliest incomplete stage; do not turn one approval into permission to skip the rest of the selected path. Read-only project exploration is allowed while those prerequisites remain incomplete.
</HARD-GATE>

## Four Paths

Before your first question, classify the request and say the classification out loud, for example "this looks bounded, so I will present a short design here rather than write a spec", so your human partner can override it:

- **Spike**: a feasibility question ("can we...", "is it possible...", "quick and dirty is fine") whose output is an answer, not code you keep. Present the question and what you will try in 2-3 sentences, get a nod, then find out as cheaply as correctness allows. No design doc, no spec file. Report findings as a recommendation; anything you built stays labeled throwaway.
- **Bounded**: a well-scoped change to code that already exists in this repo: a new flag, a small endpoint, a one-file fix. Understanding the kind of app is not enough; bounded means the flow you are changing is already here to read. If there is no existing flow to change, the task is not bounded. Ask the clarifying questions that matter, present a short design IN CHAT (a few sentences to a few short paragraphs), and STOP. Implementation starts only after your human partner says yes to that design; a bounded task's approval is as hard a gate as an architectural one. No spec file, no implementation plan document.
- **Architectural**: new projects, new subsystems, changes that restructure how components fit together or alter interfaces others depend on. Follow the full process: the grill-me interview, approaches, sectioned design, written spec, then the writing-plans skill.
- **Product**: a new project or initiative expected to yield two or more specs, or an explicit request for a PRD. The gate is user approval of a living PRD before any feature spec is written. After PRD approval, each feature runs the Architectural path with the product questions already answered.

When in doubt between Spike, Bounded, and Architectural, take the heavier one. When in doubt between Architectural and Product, take Architectural: Product requires positive evidence (a new initiative with two or more expected specs, or an explicit PRD request). The ratchet is one-way: hidden complexity discovered mid-task upgrades the path, so stop, say so, and step up. If an Architectural task reveals that a second spec is needed, stop, write the PRD with your partner, obtain approval and commit it, then resume with feature specs; no feature spec is written before the PRD is approved. Nothing downgrades mid-task.

## Architecture Interview (grill-me)

On the Architectural path, invoke `.agents/skills/grill-me` for the architecture interview instead of a one-at-a-time chat; follow `.agents/skills/grill-me/SKILL.md` for the full method. The bounded path keeps its one-question-at-a-time conversation; the spike path keeps its single probe question.

On the Product path, the interview's design tree is the product frontier: problem, target users, outcomes and success metrics, scope and non-goals, constraints, and priorities. Once the PRD is approved, feature brainstorming interviews cover the technical frontier only; product questions are already answered by the PRD.

The interview treats the design as a **design tree**: every decision branches into the decisions that depend on it.

- **Work in rounds.** The frontier is every decision whose prerequisites are settled. Ask the whole frontier in ONE structured question round (one entry per decision), not as a numbered Q1/Q2 list in chat. Keep chat text to 1-2 sentences of context.
- **Shape each entry.** Short header, the full decision as the question, 2-4 concrete options, your recommendation first with a "(Recommended)" suffix. Never add your own "Other" option; the question mechanism supplies a custom answer.
- **Split large rounds.** More than five entries means sequential question calls in the same round. If a call is interrupted, re-send the same entries verbatim and say in chat that the aborted round carries no answers.
- **Recompute after each round.** Settled answers push the frontier outward; a question that depends on one still-open decision belongs to a later round.
- **Facts are your job.** When a question needs a fact from the repo, tools, or environment, find it yourself (dispatch a sub-agent when available, otherwise inspect directly) instead of asking. Only the questions downstream of that fact wait; ask the rest of the frontier now.
- **Cover the architecture frontier.** Where relevant, the tree visits: component boundaries and responsibilities, interfaces and contracts other code depends on, data ownership and flow, state and lifecycle, error handling and failure modes, integration and deployment surface, testing strategy, migration and backward compatibility, and explicit non-goals. When the decision builds an artifact a human will invoke, the frontier also covers its physical home, audience (user or agent), tier (`full` or `help`), PATH exposure, and completions.
- **Respect the visual companion.** If your harness offers a visual companion and the user accepts it, a visual decision can be shown in the browser or a preview, but the round itself is still asked as a structured question.
- **Stop when the frontier is empty**, with nothing silently assumed, then present the approaches. The user still confirms shared understanding; the interview does not replace the design-approval gate.

## Anti-Pattern: "Too Simple To Need Approval"

Every path ends with your human partner approving the required design before implementation. A bounded change may need only two sentences in chat. A new todo-list project is architectural and requires the written spec and planning handoffs. A multi-spec initiative is Product and requires the approved PRD before feature specs. Scale the artifact to the selected path; complete that path's reviews before implementation.

Common red flags: presenting a design and starting implementation in the same breath; treating a conversational "sounds good" as spec approval; writing a plan before the written spec is approved; running implementation tasks while the approved spec or plan is uncommitted; skipping the PRD gate because the first feature spec seems small.

## Checklist

Classify first, announce the path, then create a task for each item on your path and complete them in order.

**Spike:**
1. **Explore project context**: enough to frame the probe.
2. **Present question and probe plan**: 2-3 sentences.
3. **Get approval**: a nod is enough.
4. **Investigate**: as cheaply as correctness allows.
5. **Report findings**: a recommendation; label anything built as throwaway.

**Bounded:**
1. **Explore project context**: check files, docs, recent commits.
2. **Ask clarifying questions**: one at a time, the ones that matter.
3. **Present short design in chat**: approach, files touched, testing.
4. **Get approval**: STOP and wait for an explicit yes; presenting the design and starting in the same breath is skipping the gate.
5. **Implement**: proceed with the normal development workflow (TDD applies); no plan document.

**Architectural:**
1. **Explore project context**: check files, docs, recent commits.
2. **Offer the visual companion just-in-time**: NOT upfront. The first time a question would genuinely be clearer shown than described, offer it then in its own message. If no visual question ever arises, never offer it.
3. **Run the grill-me interview**: invoke `.agents/skills/grill-me` (follow `.agents/skills/grill-me/SKILL.md`), map the design tree, then ask each frontier round through a structured question round (see Architecture Interview above); cover purpose, constraints, success criteria, and every architectural decision.
4. **Propose 2-3 approaches**: with trade-offs and your recommendation.
5. **Present design**: in sections scaled to their complexity, get user approval after each section.
6. **Write design doc**: save to `docs/specs/YYYY-MM-DD-<topic>-design.md` and commit it.
7. **Enumerate contract impact (mandatory before the spec is marked ready)**: enumerate the spec's impact on `docs/api/openapi.yaml`, `docs/DATABASE_SCHEMA.md`, and `GLOSSARY.md`, stating "no change" explicitly for each contract that is unaffected; the plan must sequence contract updates before dependent implementation tasks. **Contract-First**: A spec must enumerate its impact on `docs/api/openapi.yaml`, `docs/DATABASE_SCHEMA.md`, and `GLOSSARY.md`, and the plan must sequence contract updates before dependent implementation tasks; never write business logic before updating these contracts.
8. **Spec self-review**: quick inline check for placeholders, contradictions, ambiguity, scope, and a complete contract-impact enumeration.
9. **User reviews written spec**: ask the user to review the spec file and wait for spec approval before writing any plan.
10. **Transition to implementation**: invoke `.agents/skills/writing-plans/SKILL.md` to create the implementation plan at `docs/plans/NNNN-name.md` (zero-padded number, any width, ADR-style; one ledger file per plan at `docs/plans/NNNN-name-ledger.md`); once the user gives plan approval, apply the Artifact Commit Gate (commit spec and plan) before the first task starts, then hand execution to `.agents/skills/subagent-driven-development/SKILL.md`.

**Product:**
1. **Explore project context**: files, docs, recent commits, and any existing PRD at `docs/product/PRD.md`.
2. **Run the product grill-me interview**: invoke `.agents/skills/grill-me`; cover problem, target users, outcomes and success metrics, scope and non-goals, constraints, and priorities.
3. **Draft the PRD**: save to `docs/product/PRD.md`; set `Status: draft for review`; write sections for problem, target users, outcomes and success metrics, scope and non-goals, constraints, priorities, and numbered requirements `R1`, `R2`, ...; requirements stay numbered and retired IDs are never reused.
4. **PRD self-review**: placeholders, contradictions, ambiguity, untestable metrics, ID uniqueness, retired IDs not reused.
5. **User reviews the PRD**: wait for explicit approval.
6. **Commit the PRD**: set `Status: approved`; the approval is the commit instruction. The project tracker is the status table in `docs/plans/README.md`; keep it current as feature plans derive from the PRD.
7. **Brainstorm each feature through the Architectural path**: product questions skipped; the spec header carries `PRD: <path>` and `Covers: R#` (the covered requirement IDs).
8. **Spec approval, plan, and execution**: existing gates unchanged.

## Process Flow

Classify the request and announce the path. For the Architectural path, spec approval precedes plan authoring, and plan approval precedes the first execution task. The Product path inserts PRD approval before the first feature spec is written. A reply approves only the stage actually presented.

## After the Design (Architectural path)

- **Spec location**: `docs/specs/YYYY-MM-DD-<topic>-design.md`. Commit the spec when it is written.
- **Self-review**: check the written spec for placeholders, contradictions, ambiguity, scope, and complete contract-impact enumeration for `docs/api/openapi.yaml`, `docs/DATABASE_SCHEMA.md`, and `GLOSSARY.md`.
- **User review gate**: the user reviews the written spec and gives spec approval. Spec approval only permits invoking writing-plans.
- **Implementation handoff**: invoke `.agents/skills/writing-plans/SKILL.md` to produce the plan at `docs/plans/NNNN-name.md` and its ledger at `docs/plans/NNNN-name-ledger.md`. On plan approval, apply the Artifact Commit Gate and execute through `.agents/skills/subagent-driven-development/SKILL.md`.

## Artifact Commit Gate (Architectural and Product Paths)

Before the first implementation task of the plan starts, both authoring artifacts must be committed to git:

- The spec is committed when it is written (see After the Design).
- On the Product path, the PRD is committed when the human partner approves it, before the first feature spec is written. The PRD approval is the commit instruction. PRD revisions are committed separately after approval, with a changelog row naming the affected specs.
- As soon as the human partner approves the plan and picks the execution method, commit the plan together with any spec revisions the review produced. Set the plan's status to `approved` in the status table in `docs/plans/README.md`, the project tracker, in the same commit.

The user's approval to execute IS the commit instruction: no separate confirmation is needed. Keep the commit scoped to the spec, plan, and tracker files; never sweep unrelated working-tree changes into it. Use a concise plain-text Conventional Commit such as `docs(specs): add <topic> spec and implementation plan`. If the artifacts live outside any git repository, say so and continue without committing. Executing tasks while the approved spec or plan sits uncommitted violates the gate; if the plan is materially revised after execution has started, commit the revision before resuming.
