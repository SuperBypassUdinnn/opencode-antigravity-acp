# SDD ledger — plan: docs/plans/0001-stock-upstream-parity.md

Status: completed (all 12 tasks, 5 waves, live E2E, and Final Whole-Branch Spec + Standards reviews PASS).

## Pre-Flight Task-Suitability Table

| Task | Visual/Spatial? | Executor | Model Tier | Required Live Evidence |
| --- | --- | --- | --- | --- |
| Task 1 | no | subagent | team-default | docs-only (`doc_drift_check.py --check`) |
| Task 2 | no | subagent | team-default | `vitest` (`registry`, `live-config`, `setting-metadata`) + `build:schema` + `doc_drift_check.py --check` |
| Task 3 | no | subagent | team-default | `vitest` (`tool-display`, `dialect`, `synthesizer`) covering distinct `read`/`write`/`edit` & `summary`/`full` |
| Task 4 | no | subagent | team-default | `vitest` (`active-router`, `router`, `transport`, `runtime-manager`) |
| Task 5 | no | subagent | team-default | `vitest` (`prompt-converter`, `stream-adapter`) covering locked `toolName`, `edit` diffs, `todowrite` |
| Task 6 | no | subagent | team-default | `vitest` (`language-model`) covering `doStream`/`doGenerate`/`ReadableStream.cancel()` |
| Task 7 | no | subagent | team-default | `vitest` (`history-sanitizer`) covering `#57044` & foreign `providerExecuted` preservation |
| Task 8 | no | subagent | team-default | `vitest` (`round-trip-coordinator`, `round-trip-adapter`) covering micro-batch & F1-F3/F5 |
| Task 9 | no | subagent | team-default | `vitest` (`host-server`, `bridge-plan`, `v2.test.ts`) + `verify_pipeline.py --fast` |
| Task 10 | no | subagent | team-default | `vitest` (`settings-service`, `doctor`, `panels`, `tui.test.ts`) |
| Task 11 | no | subagent | team-default | docs-only (`doc_drift_check.py --check`) |
| Task 12 | no | subagent | team-default | `verify_pipeline.py --no-cache` + live smoke on stock `opencode v2.7.0` & fork `opencode v2.7.0-fork.6` |

## Pre-Flight Conflict Scan

### Cross-Task Shared File & Interface Pairs

| Pair | Shared File / Interface | Producer vs Consumer Check | Finding |
| --- | --- | --- | --- |
| Task 1 -> Tasks 2-11 | `GLOSSARY.md` | Task 1 defines canonical terms before any implementation task starts | Clean (Contract-First order satisfied) |
| Task 2 -> Tasks 4, 9, 10 | `LiveConfigRef`, `TIER1_HOT_RELOAD_KEYS`, `acp_tool_display` | Task 2 produces `LiveConfigRef` and `acp_tool_display`; Tasks 4/9/10 consume exact exported names | Clean |
| Task 3 -> Task 5 | `AcpToolCallObservation.kind`, `formatStructuredToolNarration`, `formatStructuredToolFailure` | Task 3 produces helpers in `tool-display.ts`; Task 5 consumes them in `stream-adapter.ts` | Clean |
| Task 4 -> Tasks 6, 9 | `ProfileRequestRouter.resolveTurnStack`, `AcpTransport.startStructuredTurn`, `setActiveTurnResolver` | Task 4 produces direct structured seam; Tasks 6/9 consume exact signatures | Clean |
| Task 5 -> Tasks 6, 7, 8 | `convertV3PromptToGemini`, `extractTrailingToolResults`, `AcpV3StreamAdapter`, `ACP_TOOL_PROVIDER_METADATA` | Task 5 produces exports; Tasks 6/7/8 consume exact signatures | Clean |
| Task 6 -> Tasks 8, 9 | `RoundTripModelHook`, `createAcpLanguageModelV3` | Task 6 defines `RoundTripModelHook` interface; Task 8 implements it via `RoundTripCoordinator`; Task 9 wires both | Clean |
| Task 8 -> Task 9 | `RoundTripCoordinator`, `RoundTripToolCatalog`, `createRoundTripSessionToolAdapter` | Task 8 produces `SessionToolAPI`-compatible adapter; Task 9 wires into `LocalToolBridgeServer` and `v2.ts` | Clean |
| Task 9 -> Task 10 | `src/v2.ts` (`SettingsService`, `collectDoctorReport`) | Task 9 wires core dual-path; Task 10 extends `SettingsService`/`DoctorReport` props passed from `v2.ts` | Clean (sequential Wave 3 -> Wave 4) |

### Per-Task Internal Consistency Check

| Task | Tests vs Code & Files Check | Finding |
| --- | --- | --- |
| Task 1 | `GLOSSARY.md` + `doc_drift_check.py --check` | Consistent |
| Task 2 | `registry.ts` + `build:schema` + `docs/SETTINGS.md` + `setting-metadata.ts` + `live-config.ts` | Consistent |
| Task 3 | `ports.ts` + `tool-display.ts` + `dialect.ts` + `synthesizer.ts` + colocated tests | Consistent |
| Task 4 | `active-router.ts` + `router.ts` + `transport.ts` + `runtime-manager.ts` + tests | Consistent |
| Task 5 | `prompt-converter.ts` + `stream-adapter.ts` + colocated tests | Consistent |
| Task 6 | `language-model.ts` + colocated test | Consistent |
| Task 7 | `history-sanitizer.ts` + colocated test | Consistent |
| Task 8 | `round-trip-coordinator.ts` + `round-trip-adapter.ts` + colocated tests | Consistent |
| Task 9 | `host-server.ts` + `bridge-plan.ts` + `v2.ts` + colocated tests | Consistent |
| Task 10 | `settings-service.ts` + `doctor.ts` + `panels.ts` + `v2.ts` + tests | Consistent |
| Task 11 | `docs/COMPATIBILITY.md`, `docs/ARCHITECTURE.md`, `README.md`, `CHANGELOG.md` + `doc_drift_check.py` | Consistent |
| Task 12 | Full `verify_pipeline.py --no-cache` + live stock `v2.7.0` & fork `v2.7.0-fork.6` smoke (using isolated temp copy outside repo `dist/`) | Consistent |

Ruling: Keep repo `dist/` untouched during active session per owner build gate and run Task 12 live E2E against an isolated temp build copy; cost if wrong: minor extra temp build step in Task 12, zero risk of destabilizing active OpenCode session.

## Recorded Tasks & Waves

| Wave | Scope | Status |
| --- | --- | --- |
| Wave 0 | Task 1 (`GLOSSARY.md` contract update) | done |
| Wave 1 | Tasks 2-4 (`acp_tool_display`, `LiveConfigRef`, action-aware narration, direct turn seam) | done |
| Wave 2 | Tasks 5-7 (`prompt-converter`, `stream-adapter`, `AcpLanguageModelV3`, `#57044` sanitizer) | done |
| Wave 3 | Tasks 8-9 (`RoundTripCoordinator`, `RoundTripSessionToolAdapter`, `host-server`, `bridge-plan`, `v2.ts`) | done |
| Wave 4 | Tasks 10-12 (`SettingsService`, `Doctor`, TUI notice, docs, full + live E2E) | done |

- Task 1: runtime_verified=yes | verdict=PASS | controller_check=git_diff_and_doc_drift_PASS | evidence=GLOSSARY.md,ae95879 | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Wave 0: wave-check PASS | cmd="python3 scripts/doc_drift_check.py --check" | evidence=GLOSSARY.md,ae95879
- Task 2: runtime_verified=yes | verdict=PASS | controller_check=vitest_61_and_doc_drift_PASS | evidence=src/plugin/config/live-config.ts,1ae2524 | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 3: runtime_verified=yes | verdict=PASS | controller_check=vitest_204_PASS | evidence=src/plugin/acp/tool-display.ts,6d92cac | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 4: runtime_verified=yes | verdict=PASS | controller_check=vitest_213_PASS | evidence=src/plugin/acp/transport.ts,a37c368 | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Wave 1: wave-check PASS | cmd="npx vitest run src/plugin/config/ src/plugin/acp/ src/plugin/profiles/router.test.ts src/plugin/profiles/runtime-manager.test.ts && python3 scripts/verify_pipeline.py --fast --no-cache" | evidence=1ae2524,6d92cac,a37c368
- Task 5: runtime_verified=yes | verdict=PASS | controller_check=vitest_45_and_lockfile_sync_PASS | evidence=src/plugin/acp/aisdk/stream-adapter.ts,1447c5e,af21b44 | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 6: runtime_verified=yes | verdict=PASS | controller_check=vitest_64_PASS | evidence=src/plugin/acp/aisdk/language-model.ts,d4d4dbc | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 7: runtime_verified=yes | verdict=PASS | controller_check=vitest_90_PASS | evidence=src/plugin/acp/aisdk/history-sanitizer.ts,d2c7905 | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Wave 2: wave-check PASS | cmd="npx vitest run src/plugin/acp/aisdk/ && python3 scripts/verify_pipeline.py --fast --no-cache" | evidence=1447c5e,af21b44,d4d4dbc,d2c7905
- Task 8: runtime_verified=yes | verdict=PASS | controller_check=vitest_115_and_ns_fix_PASS | evidence=src/plugin/acp/aisdk/round-trip-coordinator.ts,f0d20de,a942564 | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 9: runtime_verified=yes | verdict=PASS | controller_check=vitest_339_and_invariants_PASS | evidence=src/v2.ts,0c9e8c9,2800dcc | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Wave 3: wave-check PASS | cmd="npx vitest run src/plugin/acp/aisdk/ src/plugin/expose/ src/v2.test.ts && python3 scripts/verify_pipeline.py --fast --no-cache" | evidence=f0d20de,a942564,0c9e8c9,2800dcc
- Task 10: runtime_verified=yes | verdict=PASS | controller_check=vitest_289_PASS | evidence=src/plugin/settings-service.ts,src/plugin/doctor.ts,1018c5d | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 11: runtime_verified=yes | verdict=PASS | controller_check=doc_drift_PASS | evidence=docs/COMPATIBILITY.md,docs/ARCHITECTURE.md,README.md,CHANGELOG.md,5781cec | review_provenance=subagent | model=nemotron-3.5-super-vl-120b-a12b#high
- Task 12: runtime_verified=yes | verdict=PASS | controller_check=verify_pipeline_and_stock_2.7.0_plus_fork_2.7.0-fork.6_plus_agy_1.6.7_E2E_PASS | evidence=script/test-opencode-package.mjs,1e41ac2,108a37f | review_provenance=controller-self-review | model=gemini-4-neon
- Wave 4: wave-check PASS | cmd="python3 scripts/verify_pipeline.py --no-cache && node script/verify-package.mjs && OPENCODE_BIN=opencode node script/verify-package.mjs && npx tsx script/test-acp-engine.ts permission session-reuse usage-cache" | evidence=1018c5d,5781cec,1e41ac2,108a37f
