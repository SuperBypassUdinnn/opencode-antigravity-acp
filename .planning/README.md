# opencode-antigravity-auth Phase 1 (MVP) & Performance Roadmap

## 1. Executive Summary
This directory contains operational technical plans for **Phase 1 (MVP)** of opencode-antigravity-auth.
All plans are contract-first, test-driven, and trace directly to open GitHub backlog issues.

---

## 2. Plan Catalog & Execution Sequence

```mermaid
graph TD
    P1["01: Core Architecture & Scaffolding (#1)"] --> P2["02: Data Models & Persistence (#2)"]
    P2 --> P3["03: Core API Services & Contracts (#3)"]
    P3 --> P4["04: Client UI / Integration (#4)"]
    P4 --> P5["05: End-to-End Verification & v1.0.0 (#5)"]
```

| Plan | Document | Target Issues | Parent | Primary Stack | Status | Core Objective |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **01** | [`01-architecture-mvp.md`](./01-architecture-mvp.md) | #1 | - | Core | Draft | Foundation architecture, scaffolding, and verification gates. |
| **02** | [`02-agy-acp-integration.md`](./02-agy-acp-integration.md) | - | - | TypeScript plugin, agy CLI over ACP | In Progress | Persistent, OpenCode-hosted agy ACP backend: sessions, permissions, MCP, thinking, questions, and prompt adaptation. |
| **03** | [`03-acp-streaming-limits.md`](./03-acp-streaming-limits.md) | #635 | 02 | TypeScript plugin, agy CLI over ACP | In Progress | Progressive ACP responses, correct model limits for compaction, and configurable reasoning effort. |
| **04** | [`04-acp-tool-narration.md`](./04-acp-tool-narration.md) | #30 | 02 | TypeScript plugin, agy CLI over ACP | Done | One short narration line per ACP tool call, with a configurable level of detail. |
| **05** | [`05-acp-variant-mode-mapping.md`](./05-acp-variant-mode-mapping.md) | - | 02 | TypeScript plugin, agy CLI over ACP | Done | One model per ACP family with native variants, the selected variant driving agy's thinking level per turn, and the plan agent mapped to agy's plan mode. |

---

## 3. Definition of Done (DoD) for MVP & Release

Before declaring a phase complete and deploying to production:
1. **Contract Consistency**:
   - All REST API endpoints follow the unified envelope: `{ "code": 200, "message": "...", "data": ... }`.
   - Standardized machine-readable error codes for client-side branching (e.g. `ERR_NOT_FOUND`, `ERR_UNAUTHORIZED`).
2. **Automated Quality Verification**:
   - Pipeline passes completely: `python3 scripts/verify_pipeline.py`.
   - Zero linter warnings or errors.
   - Backlog parity verified: `python3 scripts/sync_backlog_status.py --check`.
3. **Resilience & Security**:
   - Secrets and environment keys isolated from version control.
   - Database migrations verified idempotent and reversible.

---

## 4. Planning Lifecycle & Archiving Governance

### Hybrid Planning Hierarchy
- **Epic & Architectural Roadmaps (`.planning/`)**: High-level technical specifications and cross-cutting plans (`NN-name.md`).
- **Feature Execution Logs (`docs/backlog/features/`)**: Task-level logs (`F-XXX-name.md`) tied to specific issues, linking to parent plans in `.planning/`.

### Plan Lifecycle Statuses
1. `Draft`: Architectural exploration or planning alignment in progress.
2. `Backlog`: Approved plan awaiting implementation priority.
3. `In Progress`: Active development under feature branches.
4. `Merged`: All child issues and pull requests merged into `main`/`dev`. Retained in root `.planning/` until release.
5. `Archived`: Moved to `.planning/archive/<version>/` upon milestone release.
