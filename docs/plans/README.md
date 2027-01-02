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

| Plan | Status | Ledger | Summary |
| --- | --- | --- | --- |
| **0001** [`0001-stock-upstream-parity.md`](0001-stock-upstream-parity.md) | Completed | [`0001-stock-upstream-parity-ledger.md`](0001-stock-upstream-parity-ledger.md) | Stock upstream OpenCode 2.7.0+ full parity (spec in `docs/specs/`) |
