# ACP Child Lifecycle Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the remaining OpenCode startup cost and teardown fragility of the `antigravity-acp` transport: stop the `agy acp` child from inheriting the user's MCP registry, terminate its whole process group deterministically, and bound how many ACP children can exist at once across host locations.

**Architecture:** Three independent layers. (1) Spawn arguments: the plugin passes `agy acp --gemini-dir <isolated dir>`, so the child loads no MCP servers (measured on this host: 0 MCP children with an isolated dir, 7 with the user's registry, roughly 700 MB PSS per spawn). (2) Teardown: the child is spawned detached on POSIX and its whole process group is signalled, so MCP grandchildren cannot outlive the transport; Windows keeps the plain child kill. (3) Admission control: a process-global registry caps live ACP children across locations and hands out slots FIFO.

**Tech Stack:** TypeScript 5 (strict, `noUncheckedIndexedAccess`), Node 20+, Vitest 3, zod v4 config schema, no new runtime dependencies.

**Spec:** `docs/analysis/2026-12-14-acp-startup-process-storm.md` (the measured analysis; a working-tree document authored by an earlier session) together with merged PRs #6 and #7, which already fixed model resolution, SSE framing, and the boot-time spawn.

## Global Constraints

- Do not modify the wire path (`src/plugin.ts`, `src/plugin/request.ts`, `src/plugin/transform/**`): its request transformation must stay byte-identical.
- No new runtime dependencies. Use Node built-ins only (`node:child_process`, `node:fs`, `node:os`, `node:path`).
- Every new config key is declared in `src/plugin/config/schema.ts`, mirrored in the defaults block of the same file, in `README.md`, and in `docs/ARCHITECTURE.md`.
- Never read, write, or delete anything under the user's `~/.gemini` tree. Isolation means pointing `agy` at a different directory, not editing the user's configuration.
- POSIX process-group semantics with a Windows fallback; `spawn` is never called with `shell: true`.
- Repository style: 2-space indent, double quotes, no semicolons, named exports, extensionless relative imports, `import type` for type-only imports.
- Tests first in every task; `npm test` and `npm run typecheck` must be green before each commit.
- Written artifacts, code comments, and commit messages are in English; commit messages are plain-text Conventional Commits.

## Review Focus

- `agy` missing or not executable: the transport must reject with the existing install message instead of hanging.
- `agy` exits mid-turn: pending requests must reject and the next turn must respawn instead of reusing a dead child.
- Windows host: teardown must still terminate the child even though no process group exists.
- A transport that dies without releasing its slot: the admission queue must not deadlock, and a later request must still obtain a slot.
- Isolation mode: authentication must keep working. If the isolated gemini directory breaks authentication, the failure must be explicit, never a silent empty catalog.

### Review focus coverage

| Review focus item | Where it is pinned |
|--------------------|--------------------|
| `agy` missing or not executable | Already covered by the existing spawn-failure tests in `src/plugin/acp/connection.test.ts` and `src/plugin/acp/transport.test.ts`; no new test required, and Task 1 must not weaken them |
| `agy` exits mid-turn | Already covered by the `crash-mid-turn` scenario in `src/plugin/acp/testing/fake-agy.ts` and its transport test; Task 2 must keep that scenario green |
| Windows teardown without process groups | Task 2, Step 1 (`platform: "win32"` terminator test) |
| A slot that is never released must not deadlock the queue | Task 3, Step 1 (registry release and FIFO tests) plus the transport test that a disposed transport frees its slot |
| Isolation must not break authentication | Task 1, Step 9 (direct `agy acp --gemini-dir` probe) and Step 10 (transport test asserting the isolated directory is passed and removed) |

---

## File Map

| Path | Responsibility after this plan |
|------|--------------------------------|
| `src/plugin/acp/connection.ts` | Spawn arguments (including `--gemini-dir`), detached spawn, process-group termination helper |
| `src/plugin/acp/transport.ts` | Transport lifecycle: isolated gemini directory, child slot acquisition and release, teardown diagnostics |
| `src/plugin/acp/child-registry.ts` | New: process-global admission control for live ACP children |
| `src/plugin/config/schema.ts` | New config keys `acp_mcp_scope` and `acp_max_concurrent_children` |
| `src/v2.ts` | Passes the new config values into the transport and wires teardown diagnostics to the plugin logger |
| `scripts/measure-acp-processes.mjs` | New: host measurement of ACP child and MCP grandchild counts plus tree PSS |
| `scripts/verify_pipeline.py` | Uses the repository's declared test runner and bounds every check with a timeout |
| `README.md`, `docs/ARCHITECTURE.md` | Configuration table, process-footprint contract, verification recipe |

---

### Task 1: Isolate the agy child from the user's MCP registry

**Files:**
- Modify: `src/plugin/acp/connection.ts` (spawn arguments, `AcpConnectionOptions`)
- Modify: `src/plugin/acp/transport.ts` (`AcpTransportConfig`, spawn path, cleanup)
- Modify: `src/plugin/config/schema.ts` (new key and default)
- Modify: `src/v2.ts` (pass the config value, read it in `loadConfig`)
- Modify: `README.md`, `docs/ARCHITECTURE.md`
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig` as it exists today (`agyPath`, `minVersion`, `sandbox`, `idleMs`, `permissionFallback`).
- Produces:
  - `AcpTransportConfig.mcpScope: "isolated" | "inherit"` (required field).
  - `AcpConnectionOptions.geminiDir?: string` (optional; set means "pass `--gemini-dir <value>`").
  - Config key `acp_mcp_scope: "isolated" | "inherit"`, default `"isolated"`, read through `loadConfig` like the other ACP keys.

- [ ] **Step 1: Write the failing test for the spawn arguments**

In `src/plugin/acp/connection.test.ts`, extend the fake spawn process to record `opts.args`, then assert:
- `AcpConnection.spawn({ ..., geminiDir: "/tmp/agy-isolated" })` records args containing `"--gemini-dir"` followed by `"/tmp/agy-isolated"`.
- `AcpConnection.spawn({ ... })` without `geminiDir` records no `"--gemini-dir"` entry.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: FAIL on the `--gemini-dir` assertion (option not yet forwarded).

- [ ] **Step 3: Forward the isolated gemini directory**

In `src/plugin/acp/connection.ts`:
- Add `geminiDir?: string` to `AcpConnectionOptions`.
- In `AcpConnection.spawn`, build args as `["acp", ...(opts.sandbox ? ["--sandbox"] : []), ...(opts.geminiDir ? ["--gemini-dir", opts.geminiDir] : [])]`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing transport test for scope selection**

In `src/plugin/acp/transport.test.ts`, assert:
- A transport built with `mcpScope: "isolated"` passes a `--gemini-dir` argument whose value is an existing directory (the fake spawn process records it).
- A transport built with `mcpScope: "inherit"` passes no `--gemini-dir` argument.
- After `transport.dispose()`, the isolated directory recorded by the fake spawn process no longer exists.

- [ ] **Step 6: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: FAIL because `mcpScope` does not exist yet.

- [ ] **Step 7: Implement the isolated directory lifecycle**

In `src/plugin/acp/transport.ts`:
- Add `mcpScope: "isolated" | "inherit"` to `AcpTransportConfig`.
- In `spawnConnection`, when `config.mcpScope === "isolated"`, create the directory with `mkdtempSync(join(tmpdir(), "agy-acp-gemini-"))` and pass it as `geminiDir`.
- Delete that directory when the child exits: call `rmSync(dir, { recursive: true, force: true })` in the connection exit path and in `close()`, both wrapped in `try/catch` that ignores `ENOENT`.

- [ ] **Step 8: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: PASS.

- [ ] **Step 9: Add the configuration key and wire it**

- In `src/plugin/config/schema.ts`, add `acp_mcp_scope: z.enum(["isolated", "inherit"]).default("isolated")` next to the other `acp_*` keys and add `"isolated"` to the defaults block.
- In `src/v2.ts`, pass `mcpScope: acpConfig.acp_mcp_scope` into the `AcpTransport` config.
- In `README.md`, add a row to the configuration table: key `acp_mcp_scope`, type `"isolated" | "inherit"`, default `"isolated"`, purpose "Scopes the agy child to an isolated gemini directory so it loads no MCP servers; set to `inherit` to let agy read the user's MCP registry."
- In `docs/ARCHITECTURE.md`, state the same contract in the ACP transport section, including the measured effect (0 MCP children instead of 7) and the fact that `inherit` is the opt-in escape hatch for users who want agy's MCP tools inside ACP sessions.

- [ ] **Step 10: Probe the real binary with the isolated directory**

Run the probe used during planning (an ACP stdio client that calls `initialize` and `session/new` against `agy acp --gemini-dir <fresh dir>`):
Expected: `initialize` returns the agent capabilities, `session/new` returns the model catalog, and the child has zero MCP-like descendants. Record the outcome in the pull request; if authentication or the catalog fails with the isolated directory, stop here and switch the default to `"inherit"` before continuing.

- [ ] **Step 11: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 12: Commit**

```bash
git add src/plugin/acp/connection.ts src/plugin/acp/transport.ts src/plugin/config/schema.ts src/v2.ts src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts README.md docs/ARCHITECTURE.md
git commit -m "feat(acp): scope the agy child to an isolated gemini directory"
```

### Task 2: Terminate the whole process group and report teardown failures

**Files:**
- Modify: `src/plugin/acp/connection.ts` (detached spawn, termination helper)
- Modify: `src/plugin/acp/transport.ts` (idle and dispose paths, diagnostics)
- Modify: `src/v2.ts` (wire diagnostics to the plugin logger)
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig` from Task 1 (unchanged by this task).
- Produces:
  - `export function createProcessTerminator(child: { pid?: number; kill(signal?: NodeJS.Signals): boolean; exited(): Promise<void> }, platform?: NodeJS.Platform): () => void` in `src/plugin/acp/connection.ts`. The returned function sends `SIGTERM` to the group on POSIX (`process.kill(-pid, "SIGTERM")`), escalates to `SIGKILL` after 2000 ms if the child has not exited, and calls `child.kill()` on Windows.
  - `AcpTransport` constructor option `onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void`.

- [ ] **Step 1: Write the failing test for the termination helper**

In `src/plugin/acp/connection.test.ts`, test `createProcessTerminator` with a fake child:
- On `platform: "linux"`, invoking the terminator calls the injected group-kill path with `SIGTERM`; after the grace period with the child still alive, `SIGKILL` follows.
- On `platform: "win32"`, invoking the terminator calls `child.kill()` and never touches the group path.

The helper must accept an injectable group-kill function so the test does not signal real process groups: signature `createProcessTerminator(child, platform?, groupKill?)` where `groupKill` defaults to `(pid, signal) => process.kill(-pid, signal)`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: FAIL because `createProcessTerminator` is not exported yet.

- [ ] **Step 3: Implement the termination helper and detached spawn**

In `src/plugin/acp/connection.ts`:
- Implement `createProcessTerminator` as specified: POSIX path signals the group, schedules `SIGKILL` after 2000 ms when `exited()` has not resolved, and clears the timer when the child exits; the Windows path calls `child.kill()` only.
- In `defaultSpawnProcess`, spawn with `detached: process.platform !== "win32"` and implement the `AcpProcess.kill()` member with `createProcessTerminator(child)`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing test for teardown diagnostics**

In `src/plugin/acp/transport.test.ts`, inject a fake spawn process whose `exited()` rejects, then assert:
- `transport.dispose()` resolves and the injected `onDiagnostic` callback received a `warn` entry mentioning the close failure.

- [ ] **Step 6: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: FAIL because `onDiagnostic` is not called today.

- [ ] **Step 7: Report teardown failures**

In `src/plugin/acp/transport.ts`:
- Accept `onDiagnostic` in the constructor options and store it.
- In `onIdle()` and `dispose()`, await the connection close and call `onDiagnostic("warn", "ACP child close failed", { error: String(error) })` when it rejects; call `onDiagnostic("debug", ...)` for the normal path so the close remains observable without log noise.

- [ ] **Step 8: Wire diagnostics in `src/v2.ts`**

Pass `onDiagnostic: (level, message, fields) => level === "warn" ? log.warn(message, fields) : log.debug(message, fields)` into the `AcpTransport` construction.

- [ ] **Step 9: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 10: Commit**

```bash
git add src/plugin/acp/connection.ts src/plugin/acp/transport.ts src/v2.ts src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts
git commit -m "fix(acp): terminate the agy process group and report teardown failures"
```

### Task 3: Cap concurrent ACP children across host locations

**Files:**
- Create: `src/plugin/acp/child-registry.ts`
- Create: `src/plugin/acp/child-registry.test.ts`
- Modify: `src/plugin/acp/transport.ts` (slot acquisition and release)
- Modify: `src/plugin/config/schema.ts` (new key and default)
- Modify: `src/v2.ts` (pass the limit, configure the registry)
- Modify: `README.md`, `docs/ARCHITECTURE.md`
- Test: `src/plugin/acp/child-registry.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig` from Task 1.
- Produces:
  - `export class ChildRegistry` in `src/plugin/acp/child-registry.ts` with:
    - `constructor(limit: number)`
    - `async acquire(): Promise<{ release(): void }>` (FIFO; resolves immediately when a slot is free, otherwise queues in arrival order)
    - `get active(): number` and `get waiting(): number`
  - `export const childRegistry: ChildRegistry` (module-global instance, `limit` settable through `setLimit(limit: number)`).
  - Config key `acp_max_concurrent_children: number`, integer `>= 1`, default `2`.

- [ ] **Step 1: Write the failing registry test**

In the new `src/plugin/acp/child-registry.test.ts`:
- With `limit = 1`, the first `acquire()` resolves immediately, the second stays pending, and `waiting` is 1; after the first slot is released, the second resolves.
- With `limit = 2`, two slots resolve immediately and the third waits.
- Slots are granted in arrival order: with `limit = 1` and three queued waiters, releasing twice resolves waiters in the order they arrived.
- `release()` is idempotent: calling it twice frees exactly one slot.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/child-registry.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the registry**

Implement `ChildRegistry` in `src/plugin/acp/child-registry.ts` as a FIFO queue of pending resolvers plus an `active` counter; `release()` decrements the counter exactly once per granted slot and then grants the next waiter. Export the module-global `childRegistry` with `setLimit(limit: number)` that clamps to at least 1 and only applies when no slot is currently held.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/child-registry.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing transport test for admission control**

In `src/plugin/acp/transport.test.ts`, inject a `ChildRegistry` instance into the transport and assert:
- While the registry is saturated by another holder, `transport.ensureConnection()` does not resolve.
- After the other holder releases, `ensureConnection()` resolves and the transport holds one slot.
- `transport.dispose()` releases the slot it holds.

The transport constructor gains an optional `registry?: ChildRegistry` parameter defaulting to the module-global `childRegistry`.

- [ ] **Step 6: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: FAIL because the transport does not use the registry yet.

- [ ] **Step 7: Acquire and release the child slot**

In `src/plugin/acp/transport.ts`:
- In `spawnConnection`, acquire a slot before spawning and release it on every exit path: spawn failure, unexpected child exit, idle close, and `dispose()`. Release exactly once per acquisition by tracking the slot on the connection record.

- [ ] **Step 8: Add the configuration key and wire it**

- In `src/plugin/config/schema.ts`, add `acp_max_concurrent_children: z.number().int().min(1).default(2)` and the matching default entry.
- In `src/v2.ts`, call `childRegistry.setLimit(acpConfig.acp_max_concurrent_children)` during setup and pass the value into the transport config.
- In `README.md` and `docs/ARCHITECTURE.md`, document the key, the default, and that the cap is process-global across host locations.

- [ ] **Step 9: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 10: Commit**

```bash
git add src/plugin/acp/child-registry.ts src/plugin/acp/child-registry.test.ts src/plugin/acp/transport.ts src/plugin/config/schema.ts src/v2.ts src/plugin/acp/transport.test.ts README.md docs/ARCHITECTURE.md
git commit -m "feat(acp): cap concurrent agy children across host locations"
```

### Task 4: Measure the ACP process footprint and verify the end state

**Files:**
- Create: `scripts/measure-acp-processes.mjs`
- Modify: `docs/ARCHITECTURE.md` (verification recipe)

**Interfaces:**
- Consumes: nothing from earlier tasks; the script observes the host.
- Produces: `node scripts/measure-acp-processes.mjs [--json]` prints the number of `agy acp` processes, the number of MCP-like descendants (`gopls`, `github-mcp-server`, `mcp-server-docker`, `genoffice`, `stocky`, `dart`), and the PSS of the `opencode serve` process tree. `--json` emits the same values as a JSON object so the result can be diffed between runs.

- [ ] **Step 1: Write the script**

Implement `scripts/measure-acp-processes.mjs` with Node built-ins only: read `/proc/<pid>/smaps_rollup` for PSS, walk the process tree through `/proc/*/stat`, and classify processes by their command line. Exit code 0 always (it is a measurement, not a gate).

- [ ] **Step 2: Verify the script against the current host**

Run: `node scripts/measure-acp-processes.mjs`
Expected: it prints the counts and the tree PSS. With no ACP request in flight the `agy acp` count must be 0 after PR #7 landed.

- [ ] **Step 3: Verify the isolated spawn end to end**

Run an ACP request against the fake ACP server used by the verification harness (or `agy acp --gemini-dir <isolated>` directly) and, while it runs, run `node scripts/measure-acp-processes.mjs`.
Expected: exactly 1 `agy acp` process, 0 MCP-like descendants.

- [ ] **Step 4: Document the recipe**

Add a "Process footprint" bullet to the ACP transport section of `docs/ARCHITECTURE.md` with the measurement command, the expected counts at rest and during a request, and the note that `acp_mcp_scope: "inherit"` restores the user's MCP registry at the cost of the startup footprint.

- [ ] **Step 5: Commit**

```bash
git add scripts/measure-acp-processes.mjs docs/ARCHITECTURE.md
git commit -m "chore(acp): add an ACP process footprint measurement tool"
```

### Task 5: Make the verification pipeline use the repository's test runner

**Files:**
- Modify: `scripts/verify_pipeline.py`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `verify_pipeline.py` runs each package's declared `test` script through `npm` (the runner the repository configures), and every check is bounded by a timeout.

- [ ] **Step 1: Reproduce the hang**

Run: `bun test` in the repository root with a 120 s bound.
Expected: the command does not terminate (observed: 99% CPU for over 45 minutes), because `bun test` runs Bun's own test runner instead of the configured `vitest run` script.

- [ ] **Step 2: Fix the runner selection**

In `scripts/verify_pipeline.py`:
- Replace `runner = "bun" if shutil.which("bun") else "npm"` with npm-first selection: use `npm` when it is on `PATH`, and fall back to `bun` only when `npm` is missing.
- Keep the invocation as the package's `test` script (`npm test`), so `vitest run` and its configuration are used.

- [ ] **Step 3: Bound every check with a timeout**

Add a `timeout: int | None = None` parameter to `run_check` and pass it to `subprocess.run`. Use 900 s for the test step, 300 s for type check and knip, and 120 s for the documentation drift gate. On timeout, report the check as failed with the elapsed limit instead of hanging the pipeline.

- [ ] **Step 4: Verify the pipeline**

Run: `python3 scripts/verify_pipeline.py --fast`
Expected: the pipeline completes, selects npm, and exits 0.

Run: `python3 scripts/verify_pipeline.py`
Expected: the pipeline completes (tests, type check, knip, documentation drift, E2E checks) and exits 0. Record the elapsed time; it must be well under the 900 s test timeout.

- [ ] **Step 5: Commit**

```bash
git add scripts/verify_pipeline.py
git commit -m "ci(verify): run the repository test script through npm with bounded timeouts"
```

---

## Out of Scope

- **Sharing one transport across host locations (full option C).** Each transport owns a cwd, and ACP sessions are created per location; a shared transport would bind every session to one working directory. The admission cap in Task 3 bounds the damage without changing session semantics.
- **Changing the `acp_idle_ms` default (option D).** The default stays at 600000 ms; after PR #7 the spawn only happens on demand. Users can still shorten it through configuration.
- **Trimming the user's `~/.gemini/config/mcp_config.json` (option F, user-side).** Task 1 supersedes it: the plugin no longer reads that registry by default. The user's own file stays untouched.
- **Host-side costs outside this repository**: the file-watcher storm on `/`, `/etc`, `/home`, and `~`, the plugin-graph reload cadence, and the per-location MCP gateway connections. These belong to OpenCode itself and are recorded in the analysis document.
- **The `~/.gemini` tree, `~/.antigravity`, and any account state**: never read or written by the plugin.

## Open Decisions

1. **`acp_mcp_scope` default.** The plan defaults to `"isolated"` because it removes the measured startup cost and keeps `agy` credentials working (verified: an isolated gemini directory still authenticates and returns the model catalog). Users who want their MCP servers inside ACP sessions set `"inherit"`. Confirm the default before Task 1 Step 9.
2. **Child cap value.** The plan defaults to 2 concurrent ACP children. One would be strictest; a higher value trades memory for parallel responsiveness across locations.
3. **Live turn verification.** The machine's `agy` account currently answers `PERMISSION_DENIED` (403, disabled for ToS), so a real ACP turn cannot be executed here. Tasks 1 and 2 therefore verify against the fake ACP server and a direct `agy acp --gemini-dir` probe; the live turn stays `NOT PERFORMED` with that blocker until the account is restored.

## Execution Notes

- Commit this plan before implementing it (the repository's superpowers gate requires an approved plan to be committed before the first implementation task).
- Use `subagent-driven-development` for the execution: five tasks with distinct files, each with its own test cycle and review gate. Tasks 1, 2, and 3 touch `src/plugin/acp/transport.ts`, so execute them sequentially rather than in parallel.
- After Tasks 1 to 3 land, restart OpenCode in a fresh session and run `node scripts/measure-acp-processes.mjs` to confirm the end state: 0 ACP children at rest, at most 1 child with no MCP descendants during a request.



