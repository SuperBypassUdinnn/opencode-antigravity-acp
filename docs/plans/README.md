# Implementation Plans

Catalog of numbered implementation plans (`NNNN-name.md`) and their execution
ledgers (`NNNN-name-ledger.md`). Approved design specifications live under
`../specs/`.

```mermaid
flowchart LR
    S["Design Spec (docs/specs/)"] --> P["Implementation Plan (docs/plans/NNNN-name.md)"]
    P --> L["Execution Ledger (docs/plans/NNNN-name-ledger.md)"]
    L --> V["scripts/check_ledger.py --all"]
```

| Plan | Spec | Status | Ledger |
| --- | --- | --- | --- |
| [0001-stock-upstream-parity.md](0001-stock-upstream-parity.md) | [2027-01-02-stock-upstream-parity-design.md](../specs/2027-01-02-stock-upstream-parity-design.md) | completed | [0001-stock-upstream-parity-ledger.md](0001-stock-upstream-parity-ledger.md) |
