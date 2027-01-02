# references/process-flow.md

What it is: Decision diagrams for choosing subagent-driven-development versus inline execution and for the end-to-end per-task process.
When to read it: When you need the full visual decision flow for choosing execution mode, or the process diagram.
SKILL.md section: "When to Use" and "The Process"

```dot
digraph when_to_use {
    "Have approved implementation plan?" [shape=diamond];
    "Tasks mostly independent?" [shape=diamond];
    "Partner chose inline, or no subagent tool?" [shape=diamond];
    "Small change, very few tasks, or beyond-model reasoning?" [shape=diamond];
    "subagent-driven-development" [shape=box];
    "Inline degraded path" [shape=box];
    "Manual execution or brainstorm first" [shape=box];

    "Have approved implementation plan?" -> "Tasks mostly independent?" [label="yes"];
    "Have approved implementation plan?" -> "Manual execution or brainstorm first" [label="no"];
    "Tasks mostly independent?" -> "Partner chose inline, or no subagent tool?" [label="yes"];
    "Tasks mostly independent?" -> "Manual execution or brainstorm first" [label="no - tightly coupled"];
    "Partner chose inline, or no subagent tool?" -> "Inline degraded path" [label="yes"];
    "Partner chose inline, or no subagent tool?" -> "Small change, very few tasks, or beyond-model reasoning?" [label="no"];
    "Small change, very few tasks, or beyond-model reasoning?" -> "Inline degraded path" [label="yes"];
    "Small change, very few tasks, or beyond-model reasoning?" -> "subagent-driven-development" [label="no"];
}
```

```dot
digraph process {
    rankdir=TB;

    subgraph cluster_per_task {
        label="Per Task";
        "Dispatch implementer subagent with brief + report path" [shape=box];
        "Implementer asks questions?" [shape=diamond];
        "Answer questions, provide context" [shape=box];
        "Implementer implements, tests, commits, self-reviews" [shape=box];
        "Build review package, dispatch task reviewer" [shape=box];
        "Spec and quality approved?" [shape=diamond];
        "Finding conflicts with plan text?" [shape=diamond];
        "Rule on the conflict, ledger the ruling" [shape=box];
        "Fix round R of 5: R<=3 resume implementer; R>=4 fresh implementer, escalated model" [shape=box];
        "Dispatch scoped re-review" [shape=box];
        "All findings addressed?" [shape=diamond];
        "R = 5?" [shape=diamond];
        "Adjudicate each open finding" [shape=box];
        "Any load-bearing finding?" [shape=diamond];
        "Rule and continue; stop only if every path forward is a guess" [shape=box];
        "Park findings in ledger with rulings" [shape=box];
        "Append completion to ledger, mark todo complete" [shape=box];
    }

    "Setup: isolation, ledger recovery, read plan, pre-flight scan + suitability table" [shape=box];
    "More tasks remain?" [shape=diamond];
    "Dispatch final whole-branch reviewer (code-review skill, both axes)" [shape=box];
    "Final findings? ONE fix dispatch, one scoped re-review, adjudicate residuals" [shape=box];
    "Final review clean: collect rulings, delete plan scratch workspace" [shape=box];
    "Finish branch through the team workflow" [shape=box style=filled fillcolor=lightgreen];

    "Setup: isolation, ledger recovery, read plan, pre-flight scan + suitability table" -> "Dispatch implementer subagent with brief + report path";
    "Dispatch implementer subagent with brief + report path" -> "Implementer asks questions?";
    "Implementer asks questions?" -> "Answer questions, provide context" [label="yes"];
    "Answer questions, provide context" -> "Implementer implements, tests, commits, self-reviews";
    "Implementer asks questions?" -> "Implementer implements, tests, commits, self-reviews" [label="no"];
    "Implementer implements, tests, commits, self-reviews" -> "Build review package, dispatch task reviewer";
    "Build review package, dispatch task reviewer" -> "Spec and quality approved?";
    "Spec and quality approved?" -> "Append completion to ledger, mark todo complete" [label="yes"];
    "Spec and quality approved?" -> "Finding conflicts with plan text?" [label="no"];
    "Finding conflicts with plan text?" -> "Rule on the conflict, ledger the ruling" [label="yes"];
    "Rule on the conflict, ledger the ruling" -> "Fix round R of 5: R<=3 resume implementer; R>=4 fresh implementer, escalated model";
    "Finding conflicts with plan text?" -> "Fix round R of 5: R<=3 resume implementer; R>=4 fresh implementer, escalated model" [label="no"];
    "Fix round R of 5: R<=3 resume implementer; R>=4 fresh implementer, escalated model" -> "Dispatch scoped re-review";
    "Dispatch scoped re-review" -> "All findings addressed?";
    "All findings addressed?" -> "Append completion to ledger, mark todo complete" [label="yes"];
    "All findings addressed?" -> "R = 5?" [label="no"];
    "R = 5?" -> "Fix round R of 5: R<=3 resume implementer; R>=4 fresh implementer, escalated model" [label="no - next round"];
    "R = 5?" -> "Adjudicate each open finding" [label="yes - breaker trips"];
    "Adjudicate each open finding" -> "Any load-bearing finding?";
    "Any load-bearing finding?" -> "Rule and continue; stop only if every path forward is a guess" [label="yes"];
    "Any load-bearing finding?" -> "Park findings in ledger with rulings" [label="no"];
    "Park findings in ledger with rulings" -> "Append completion to ledger, mark todo complete";
    "Append completion to ledger, mark todo complete" -> "More tasks remain?";
    "More tasks remain?" -> "Dispatch implementer subagent with brief + report path" [label="yes"];
    "More tasks remain?" -> "Dispatch final whole-branch reviewer (code-review skill, both axes)" [label="no"];
    "Dispatch final whole-branch reviewer (code-review skill, both axes)" -> "Final findings? ONE fix dispatch, one scoped re-review, adjudicate residuals";
    "Final findings? ONE fix dispatch, one scoped re-review, adjudicate residuals" -> "Final review clean: collect rulings, delete plan scratch workspace";
    "Final review clean: collect rulings, delete plan scratch workspace" -> "Finish branch through the team workflow";
}
```
