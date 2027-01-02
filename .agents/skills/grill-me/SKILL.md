<!-- Adapted from mattpocock/skills (grill-me / grilling), installed via npx skills add; forked for project-local use. -->
---
name: grill-me
description: "Grill the user relentlessly about a plan, decision, or idea, standalone or invoked from the brainstorming skill. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrase."
---

# Grill Me

Interview the user relentlessly until you reach a shared understanding. Map this as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the questions you can ask _now_ without guessing at answers you haven't heard yet.

Ask each round through the host's structured question mechanism, never as plain chat text. Do not output a numbered Q1/Q2 list in chat and wait for a typed reply. Keep chat text to at most 1-2 sentences of context, then ask the whole frontier as one structured round (one entry per frontier decision). For each entry use a short header, the full decision as the question, 2-4 selectable options plus the mechanism's custom answer (do not add your own Other option), and mark your recommended option first with a "(Recommended)" suffix. If the host has no structured question mechanism, ask the same entries as one compact set of labeled questions and accept answers in any order. If the frontier exceeds the round entry limit, split it into sequential question calls in the same round. Word each question so "yes" accepts your recommended answer. Then wait for the answers before the next round.

## Round resilience

- Treat a round of more than five entries as a signal to split it into sequential question calls, so a lost call costs one call rather than the whole round.
- If a question call comes back interrupted or aborted, re-send the same entries verbatim and in the same call order (as one call when the round fits one), and say in chat that the aborted round carries no answers. Do not invent a new round, and do not act as if you already know any answer from the aborted one.
- Never treat an aborted round as answered, and never narrow a round because of an abort.

Each round the user answers reshapes the tree: settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

Finding _facts_ is your job, never the user's. When a frontier question needs a fact from the environment (filesystem, tools, etc.), dispatch a sub-agent with a fresh context window to find it when the harness supports sub-agents, otherwise inspect directly; don't ask the user for anything you could look up yourself. Don't block on it: a running exploration is an unsettled prerequisite, so only the questions downstream of it wait for the sub-agent to report; ask the rest of the frontier now. The _decisions_ are the user's: put each to them and wait.

When a round decides to build an artifact a human will invoke (a CLI script or command), the frontier must explicitly include its physical home, audience (user/agent), tier (`full`/`help`), PATH exposure, and completions. Never claim the frontier is empty while placement is unsettled.

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Do not act on it until the user confirms you have reached a shared understanding.

## How This Skill Is Invoked

- **Standalone:** invoke this skill for any crucial project decision (architectural redesigns, major schema changes, critical state machines, breaking API contracts, or significant ambiguity with trade-offs) before implementation starts.
- **From brainstorming:** `.agents/skills/brainstorming/SKILL.md` invokes this skill for the Architectural and Product path interviews. The interview method is identical; the brainstorming skill defines the design frontier the interview covers.
