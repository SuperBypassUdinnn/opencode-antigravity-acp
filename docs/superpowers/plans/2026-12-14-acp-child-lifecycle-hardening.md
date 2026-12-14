# ACP Child Lifecycle Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the remaining OpenCode startup cost and teardown fragility of the `antigravity-acp` transport: stop the `agy acp` child from inheriting the user's MCP registry, hide ACP models when the CLI cannot serve them, terminate the child deterministically, and bound how many ACP children exist at once.

**Architecture:** Four layers. (1) Scope: the plugin decides which Gemini root the `agy acp` child sees - an isolated temporary directory (default), the user's own root, or a user-chosen directory - and the child is spawned with `--gemini-dir` accordingly; measured on this host, an isolated root yields zero MCP children while authentication keeps working. (2) Visibility: the plugin probes the `agy` binary once per process and hides the ACP models when it is missing or older than the minimum version. (3) Lifecycle: the child is spawned detached and its whole process group is signalled on teardown, telemetry is disabled, and the number of surviving descendants is verified on Linux. (4) Admission control: a process-global registry caps live ACP children and hands out slots FIFO.

**Tech Stack:** TypeScript 5 (strict, `noUncheckedIndexedAccess`), Node 20+, Vitest 3, zod v4 config schema, no new runtime dependencies.

**Spec:** `docs/analysis/2026-12-14-acp-startup-process-storm.md` (the measured analysis; a working-tree document authored by an earlier session) together with merged PRs #6 and #7, which already fixed model resolution, SSE framing, and the boot-time spawn.

## Grilled Decisions

These decisions were settled in a design interview and are binding for every task below.

| Area | Decision |
|------|----------|
| Scope default | `acp_mcp_scope` = `isolated`: the child gets `--gemini-dir <fresh temp dir>`, so it loads no MCP servers (measured: 8 MCP children without isolation, 0 with it, authentication intact) |
| Scope opt-in | `inherit` keeps the user's own Gemini root (MCP servers and personal customizations); `custom` points at a user-chosen directory |
| Scope keys | Two keys: `acp_mcp_scope` (`isolated` / `inherit` / `custom`) and `acp_gemini_dir` (path, used only with `custom`) |
| Scope config source | Configuration file only, matching the existing `acp_*` keys; no environment override |
| Scope validation | A missing `custom` directory is rejected with an explicit message naming the configured path; no silent fallback |
| Scope contract | Only "no MCP servers" is promised for `isolated`; nothing is promised about other files agy may read or write |
| Scope and customizations | `isolated` also drops personal customizations (`settings.json`, `skills.json`, agents); `custom` and `inherit` cover that need |
| Child directory | A fresh temporary directory per connection, removed when the child exits |
| Child cap | 4 live ACP children per OpenCode process, FIFO queue when saturated; never fail fast |
| Cap scope | Per process, not across OpenCode instances |
| Teardown | Kill the whole process group: `SIGTERM`, then `SIGKILL` after 2 s; Windows keeps the plain child kill |
| Teardown reporting | Close and dispose failures are reported through a diagnostic callback, never swallowed |
| Telemetry | The child is always spawned with `--disable-telemetry` |
| Process mode | No `--process-per-session`; one child serves every ACP session of its location |
| MCP verification | After the first `session/new`, count descendants of the child on Linux only; a non-zero count is a warning, not a failure |
| Missing CLI | When `agy` is absent, ACP models are hidden and the provider stays registered but empty |
| Outdated CLI | When `agy` is older than `acp_min_version`, ACP models are hidden and one upgrade hint is logged |
| Version probe | `agy --version` runs once per process; the cache key is the resolved binary path plus its modification time, so an install or upgrade invalidates it |
| Reload behavior | Presence is re-checked on every setup; models appear after the next reload once `agy` is installed |
| Flagged account | TOS-disabled or verification-required accounts keep the models registered but disabled; they are not hidden |
| Authentication fallback | No automatic fallback from `isolated` to `inherit`; the user chooses |
| Task order | The measurement task runs first so the baseline is captured before any code change |
| Delivery | One feature branch, one pull request per task |
| Release | Minor release 2.5.0 with a CHANGELOG entry |
| Diagnostics surface | No new command surface; status is visible through debug logs and the measurement script |
| Tooling | `scripts/verify_pipeline.py` runs the repository's own test script and bounds every check with a timeout |

## Global Constraints

- Do not modify the wire path (`src/plugin.ts`, `src/plugin/request.ts`, `src/plugin/transform/**`): its request transformation must stay byte-identical.
- No new runtime dependencies. Use Node built-ins only (`node:child_process`, `node:fs`, `node:os`, `node:path`).
- Every new config key is declared in `src/plugin/config/schema.ts`, mirrored in the defaults block of the same file, in `README.md`, and in `docs/ARCHITECTURE.md`.
- Never read, write, or delete anything under the user's `~/.gemini` tree, and never copy files out of it. Isolation means pointing `agy` at a different directory.
- POSIX process-group semantics with a Windows fallback; `spawn` is never called with `shell: true`.
- Repository style: 2-space indent, double quotes, no semicolons, named exports, extensionless relative imports, `import type` for type-only imports.
- Tests first in every task; `npm test` and `npm run typecheck` must be green before each commit.
- Written artifacts, code comments, and commit messages are in English; commit messages are plain-text Conventional Commits.

## Review Focus

- `agy` missing or not executable: the transport must reject with the existing install message instead of hanging.
- `agy` exits mid-turn: pending requests must reject and the next turn must respawn instead of reusing a dead child.
- Windows host: teardown must still terminate the child even though no process group exists.
- A transport that dies without releasing its slot: the admission queue must not deadlock, and a later request must still obtain a slot.
- Isolation mode: authentication must keep working. If the isolated directory breaks authentication, the failure must be explicit, never a silent empty catalog.
- A user who relies on MCP servers inside ACP sessions must be able to restore them through configuration without a reinstall.

### Review focus coverage

| Review focus item | Where it is pinned |
|--------------------|--------------------|
| `agy` missing or not executable | Existing spawn-failure tests in `src/plugin/acp/connection.test.ts` and `src/plugin/acp/transport.test.ts`; no task may weaken them |
| `agy` exits mid-turn | The `crash-mid-turn` scenario in `src/plugin/acp/testing/fake-agy.ts` and its transport test; Task 4 must keep it green |
| Windows teardown without process groups | Task 4, Step 1 (`platform: "win32"` terminator test) |
| A slot that is never released must not deadlock the queue | Task 5, Step 1 (registry release and FIFO tests) plus the transport test that a disposed transport frees its slot |
| Isolation must not break authentication | Task 2, Step 8 (real `agy acp --gemini-dir` probe) and Step 9 (transport test asserting the isolated directory is passed and removed) |
| Restoring MCP servers through configuration | Task 2, Step 7 (`inherit` passes no `--gemini-dir`) and the README configuration row |

---

## File Map

| Path | Responsibility after this plan |
|------|--------------------------------|
| `src/plugin/acp/connection.ts` | Spawn arguments (`--gemini-dir`, `--disable-telemetry`), detached spawn, process-group termination helper |
| `src/plugin/acp/transport.ts` | Transport lifecycle: scope resolution, isolated directory ownership, child slot acquisition and release, teardown diagnostics, descendant verification |
| `src/plugin/acp/agent-presence.ts` | New: cached probe of the `agy` binary (presence and version) |
| `src/plugin/acp/child-monitor.ts` | New: Linux descendant counting for the child process |
| `src/plugin/acp/child-registry.ts` | New: process-global admission control for live ACP children |
| `src/plugin/config/schema.ts` | New config keys `acp_mcp_scope`, `acp_gemini_dir`, `acp_max_concurrent_children` |
| `src/v2.ts` | Passes the new config values into the transport, hides models when the CLI cannot serve them, wires diagnostics to the plugin logger |
| `scripts/measure-acp-processes.mjs` | New: host measurement of ACP child and descendant counts plus tree PSS |
| `scripts/verify_pipeline.py` | Uses the repository's declared test runner and bounds every check with a timeout |
| `README.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md`, `package.json` | Configuration table, process-footprint contract, release notes, version |

---

### Task 1: Measure the ACP process footprint and capture the baseline

**Files:**
- Create: `scripts/measure-acp-processes.mjs`
- Modify: `docs/ARCHITECTURE.md` (verification recipe)

**Interfaces:**
- Consumes: nothing from earlier tasks; the script observes the host.
- Produces: `node scripts/measure-acp-processes.mjs [--json]` prints the number of `agy acp` processes, the number of descendants of those processes, and the PSS of the `opencode serve` process tree. `--json` emits the same values as a JSON object so two runs can be diffed.

- [ ] **Step 1: Write the script**

Implement `scripts/measure-acp-processes.mjs` with Node built-ins only: read `/proc/<pid>/smaps_rollup` for PSS, walk the process tree through `/proc/*/stat`, and classify processes by their command line. Exit code 0 always (it is a measurement, not a gate).

- [ ] **Step 2: Verify the script against the current host**

Run: `node scripts/measure-acp-processes.mjs`
Expected: it prints the counts and the tree PSS. Record the numbers in the pull request as the "before" baseline. The recorded analysis gives the reference values: about 10 `agy acp` children with about 8 MCP descendants each, roughly 9 GB PSS, on a ten-location boot.

- [ ] **Step 3: Commit**

```bash
git add scripts/measure-acp-processes.mjs
git commit -m "chore(acp): add an ACP process footprint measurement tool"
```

### Task 2: Give the agy child an explicit Gemini scope

**Files:**
- Modify: `src/plugin/acp/connection.ts` (spawn arguments, `AcpConnectionOptions`)
- Modify: `src/plugin/acp/transport.ts` (`AcpTransportConfig`, scope resolution, temporary directory ownership)
- Modify: `src/plugin/config/schema.ts` (new keys and defaults)
- Modify: `src/v2.ts` (pass the scope values)
- Modify: `README.md`, `docs/ARCHITECTURE.md`
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig` as it exists today (`agyPath`, `minVersion`, `sandbox`, `idleMs`, `permissionFallback`).
- Produces:
  - `AcpTransportConfig.mcpScope: "isolated" | "inherit" | "custom"` (required field).
  - `AcpTransportConfig.geminiDir: string` (empty string unless the scope is `custom`).
  - `AcpConnectionOptions.geminiDir?: string` (when set, the child is spawned with `--gemini-dir <value>`).
  - Config keys `acp_mcp_scope: "isolated" | "inherit" | "custom"` (default `"isolated"`) and `acp_gemini_dir: string` (default `""`).

- [ ] **Step 1: Write the failing test for the spawn arguments**

In `src/plugin/acp/connection.test.ts`, extend the fake spawn process to record `opts.args`, then assert:
- `AcpConnection.spawn({ ..., geminiDir: "/tmp/agy-isolated" })` records `"--gemini-dir"` followed by `"/tmp/agy-isolated"`.
- `AcpConnection.spawn({ ... })` without `geminiDir` records no `"--gemini-dir"` entry.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: FAIL on the `--gemini-dir` assertion (the option is not forwarded yet).

- [ ] **Step 3: Forward the Gemini directory**

In `src/plugin/acp/connection.ts`:
- Add `geminiDir?: string` to `AcpConnectionOptions`.
- In `AcpConnection.spawn`, build args as `["acp", ...(opts.sandbox ? ["--sandbox"] : []), ...(opts.geminiDir ? ["--gemini-dir", opts.geminiDir] : [])]`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing transport tests for scope selection**

In `src/plugin/acp/transport.test.ts`, assert:
- Scope `isolated`: the transport passes a `--gemini-dir` argument whose value is an existing directory (the fake spawn process records it).
- Scope `inherit`: the transport passes no `--gemini-dir` argument.
- Scope `custom` with an existing directory: the transport passes that exact path.
- Scope `custom` with a missing directory: `ensureConnection()` rejects with a message naming the configured path.
- After `transport.dispose()`, the isolated directory recorded by the fake spawn process no longer exists.

- [ ] **Step 6: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: FAIL because `mcpScope` does not exist yet.

- [ ] **Step 7: Implement scope resolution**

In `src/plugin/acp/transport.ts`:
- Add `mcpScope: "isolated" | "inherit" | "custom"` and `geminiDir: string` to `AcpTransportConfig`.
- In `spawnConnection`, resolve the effective directory:
  - `inherit`: no `--gemini-dir` argument.
  - `custom`: validate that `config.geminiDir` exists and is a directory; when it does not, throw an error naming the configured path; when it does, pass it unchanged.
  - `isolated`: create the directory with `mkdtempSync(join(tmpdir(), "agy-acp-gemini-"))` and pass it.
- Delete the isolated directory when the child exits: call `rmSync(dir, { recursive: true, force: true })` in the connection exit path and in `close()`, both wrapped in `try/catch` that ignores a missing directory.

- [ ] **Step 8: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: PASS.

- [ ] **Step 9: Probe the real binary with the isolated directory**

Run the probe recorded in `~/.local/state/opencode-report/agy-storage-layout/AGY-MCP-STARTUP-MATRIX.md` (an ACP stdio client that calls `initialize` and `session/new` against `agy acp --gemini-dir <fresh dir>` and counts descendants).
Expected: `initialize` returns the agent capabilities, `session/new` returns the model catalog, and the child has zero descendants. If the isolated directory breaks authentication or the catalog, stop here and switch the default scope to `inherit` before continuing.

- [ ] **Step 10: Add the configuration keys and wire them**

- In `src/plugin/config/schema.ts`, add `acp_mcp_scope: z.enum(["isolated", "inherit", "custom"]).default("isolated")` and `acp_gemini_dir: z.string().default("")`, and add both defaults to the defaults block.
- In `src/v2.ts`, pass `mcpScope: acpConfig.acp_mcp_scope` and `geminiDir: acpConfig.acp_gemini_dir` into the `AcpTransport` config.
- In `README.md`, add two rows to the configuration table: `acp_mcp_scope` (type `"isolated" | "inherit" | "custom"`, default `"isolated"`, purpose "Scopes the agy child to an isolated Gemini root so it loads no MCP servers; `inherit` restores the user's own root, `custom` points at a directory of the user's choice") and `acp_gemini_dir` (type string, default `""`, purpose "Gemini root used when `acp_mcp_scope` is `custom`; the directory must exist").
- In `docs/ARCHITECTURE.md`, document the three scopes, the measured effect (8 MCP children without isolation, 0 with it), the fact that `isolated` also drops personal customizations, and that only "no MCP servers" is promised.

- [ ] **Step 11: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 12: Commit**

```bash
git add src/plugin/acp/connection.ts src/plugin/acp/transport.ts src/plugin/config/schema.ts src/v2.ts src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts README.md docs/ARCHITECTURE.md
git commit -m "feat(acp): give the agy child an explicit Gemini scope"
```

### Task 3: Hide ACP models when the agy CLI cannot serve them

**Files:**
- Create: `src/plugin/acp/agent-presence.ts`
- Create: `src/plugin/acp/agent-presence.test.ts`
- Modify: `src/v2.ts` (presence gate around the ACP model registration)
- Modify: `README.md`, `docs/ARCHITECTURE.md`
- Test: `src/plugin/acp/agent-presence.test.ts`, `src/v2.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig.minVersion` and `agyPath` from Task 2's configuration keys.
- Produces:
  - `export interface AgentPresence { available: boolean; version: string; minimum: string; reason?: "not-found" | "outdated" | "unreadable" }` in `src/plugin/acp/agent-presence.ts`.
  - `export async function probeAgentPresence(opts: { command: string; minVersion: string; spawnVersion?: (command: string) => Promise<string> }): Promise<AgentPresence>`; the result is cached per process under a key built from the resolved binary path and its modification time, so an install or an upgrade invalidates the cache.
  - `export function resetAgentPresenceCache(): void` for tests.

- [ ] **Step 1: Write the failing tests for the presence probe**

In the new `src/plugin/acp/agent-presence.test.ts`:
- A command that does not resolve on `PATH` yields `{ available: false, reason: "not-found" }` without spawning anything.
- A command that reports version `1.5.30` against minimum `1.5.22` yields `{ available: true, version: "1.5.30" }`.
- A command that reports version `1.5.10` against minimum `1.5.22` yields `{ available: false, reason: "outdated" }`.
- A second call with the same inputs does not spawn the version probe again; a call after the binary's modification time changed does spawn it again.

Use the injected `spawnVersion` function for the version cases so no real process is started.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/agent-presence.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the presence probe**

Implement `src/plugin/acp/agent-presence.ts`:
- Resolve the command against `PATH` (an absolute path is used as-is) and return `reason: "not-found"` when nothing resolves.
- Otherwise run the version probe once and parse the first semantic version from its output; compare it with the minimum using the existing `versionGte` helper from `src/plugin/acp/connection.ts` (export it if it is private).
- Cache the result under the resolved binary path plus its modification time; on an unreadable version output return `reason: "unreadable"` with `available: false`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/agent-presence.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing plugin test for model visibility**

In `src/v2.test.ts`, with the presence probe mocked to report an unavailable CLI, assert that the ACP provider is registered but exposes no models; with an available CLI, assert the static catalog models are registered.

- [ ] **Step 6: Run the test to verify it fails**

Run: `npx vitest run src/v2.test.ts`
Expected: FAIL because the models are registered regardless of the CLI state.

- [ ] **Step 7: Gate the ACP model registration**

In `src/v2.ts`:
- Await `probeAgentPresence` during setup and keep the result for the lifetime of the registration.
- When the CLI is unavailable, register the `antigravity-acp` provider without models and log one line naming the reason (`not-found` names the missing command, `outdated` names the minimum version and the observed version).
- When the CLI is available, register the static catalog exactly as today.

- [ ] **Step 8: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 9: Commit**

```bash
git add src/plugin/acp/agent-presence.ts src/plugin/acp/agent-presence.test.ts src/v2.ts src/v2.test.ts README.md docs/ARCHITECTURE.md
git commit -m "feat(acp): hide ACP models when the agy CLI cannot serve them"
```

### Task 4: Terminate the child process group, disable telemetry, and verify descendants

**Files:**
- Modify: `src/plugin/acp/connection.ts` (detached spawn, termination helper, telemetry flag)
- Modify: `src/plugin/acp/transport.ts` (idle and dispose paths, diagnostics, descendant verification)
- Create: `src/plugin/acp/child-monitor.ts`
- Create: `src/plugin/acp/child-monitor.test.ts`
- Modify: `src/v2.ts` (wire diagnostics to the plugin logger)
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.test.ts`, `src/plugin/acp/child-monitor.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig` from Task 2.
- Produces:
  - `export function createProcessTerminator(child: { pid?: number; kill(signal?: NodeJS.Signals): boolean; exited(): Promise<void> }, platform?: NodeJS.Platform, groupKill?: (pid: number, signal: NodeJS.Signals) => void): () => void` in `src/plugin/acp/connection.ts`. The returned function sends `SIGTERM` to the group on POSIX, escalates to `SIGKILL` after 2000 ms if the child has not exited, and calls `child.kill()` on Windows.
  - `AcpConnectionOptions.disableTelemetry: boolean` (required field): when true, the child is spawned with `--disable-telemetry`.
  - `AcpTransportConfig.disableTelemetry: boolean` (required field), passed through to the connection.
  - `AcpTransport` constructor option `onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void`.
  - `export function countDescendants(rootPid: number): number` in `src/plugin/acp/child-monitor.ts`: counts the processes whose parent chain leads to `rootPid` by reading `/proc`; returns 0 on any non-Linux platform.

- [ ] **Step 1: Write the failing test for the termination helper**

In `src/plugin/acp/connection.test.ts`, test `createProcessTerminator` with a fake child:
- On `platform: "linux"`, invoking the terminator calls the injected group-kill function with `SIGTERM`; after the grace period with the child still alive, `SIGKILL` follows.
- On `platform: "win32"`, invoking the terminator calls `child.kill()` and never touches the group path.

The helper accepts an injectable group-kill function so the test never signals a real process group.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: FAIL because `createProcessTerminator` is not exported yet.

- [ ] **Step 3: Implement the termination helper, detached spawn, and telemetry flag**

In `src/plugin/acp/connection.ts`:
- Implement `createProcessTerminator` as specified: the POSIX path signals the group, schedules `SIGKILL` after 2000 ms when `exited()` has not resolved, and clears the timer when the child exits; the Windows path calls `child.kill()` only.
- Add `disableTelemetry: boolean` to `AcpConnectionOptions` and append `"--disable-telemetry"` to the args when it is true.
- In `defaultSpawnProcess`, spawn with `detached: process.platform !== "win32"` and implement the `AcpProcess.kill()` member with `createProcessTerminator(child)`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/connection.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing test for the descendant counter**

In the new `src/plugin/acp/child-monitor.test.ts`:
- `countDescendants` returns 0 for a process id that does not exist.
- On Linux, a process that has one child is counted as one descendant; a grandchild is counted as well.
- The function never throws on a malformed `/proc` entry.

- [ ] **Step 6: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/child-monitor.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 7: Implement the descendant counter**

Implement `src/plugin/acp/child-monitor.ts`: return 0 immediately when `process.platform !== "linux"`; otherwise read `/proc/<pid>/stat` for every numeric directory, build the parent map, and count the processes whose ancestor chain reaches the root pid.

- [ ] **Step 8: Run the test to verify it passes**

Run: `npx vitest run src/plugin/acp/child-monitor.test.ts`
Expected: PASS.

- [ ] **Step 9: Write the failing transport tests for diagnostics and descendant verification**

In `src/plugin/acp/transport.test.ts`:
- A transport whose fake child cannot be closed reports a `warn` diagnostic through the injected `onDiagnostic` callback.
- After the first successful `session/new`, the transport counts the descendants of the child process and, when the count is above zero, reports a `warn` diagnostic that names the count.

- [ ] **Step 10: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/transport.test.ts`
Expected: FAIL because `onDiagnostic` is never called and the descendant count is not taken.

- [ ] **Step 11: Implement diagnostics, descendant verification, and telemetry wiring**

In `src/plugin/acp/transport.ts`:
- Accept `onDiagnostic` in the constructor options and store it.
- In `onIdle()` and `dispose()`, await the connection close and call `onDiagnostic("warn", "ACP child close failed", { error: String(error) })` when it rejects; report the normal close at debug level.
- After the first successful `session/new` of a connection, call `countDescendants` with the child pid and, when the result is above zero, call `onDiagnostic("warn", "agy started child processes while the isolated scope is active", { descendants: count })`. The check runs once per connection.

In `src/v2.ts`:
- Pass `disableTelemetry: true` to the transport configuration.
- Pass `onDiagnostic: (level, message, fields) => level === "warn" ? log.warn(message, fields) : log.debug(message, fields)` into the `AcpTransport` construction.

- [ ] **Step 12: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 13: Commit**

```bash
git add src/plugin/acp/connection.ts src/plugin/acp/transport.ts src/plugin/acp/child-monitor.ts src/plugin/acp/child-monitor.test.ts src/v2.ts src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts
git commit -m "fix(acp): terminate the agy process group and report teardown failures"
```

### Task 5: Cap concurrent ACP children across host locations

**Files:**
- Create: `src/plugin/acp/child-registry.ts`
- Create: `src/plugin/acp/child-registry.test.ts`
- Modify: `src/plugin/acp/transport.ts` (slot acquisition and release)
- Modify: `src/plugin/config/schema.ts` (new key and default)
- Modify: `src/v2.ts` (pass the limit, configure the registry)
- Modify: `README.md`, `docs/ARCHITECTURE.md`
- Test: `src/plugin/acp/child-registry.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `AcpTransportConfig` from Task 2.
- Produces:
  - `export class ChildRegistry` in `src/plugin/acp/child-registry.ts` with `constructor(limit: number)`, `async acquire(): Promise<{ release(): void }>` (FIFO), `get active(): number`, `get waiting(): number`, and `setLimit(limit: number)`.
  - `export const childRegistry: ChildRegistry` (module-global instance, default limit 4).
  - `AcpTransportConfig.maxConcurrentChildren: number` (required field), passed to the registry when the transport acquires a slot.
  - Config key `acp_max_concurrent_children: number`, integer `>= 1`, default `4`.

- [ ] **Step 1: Write the failing registry test**

In the new `src/plugin/acp/child-registry.test.ts`:
- With `limit = 1`, the first `acquire()` resolves immediately, the second stays pending, and `waiting` is 1; after the first slot is released, the second resolves.
- With `limit = 4`, four slots resolve immediately and the fifth waits.
- Slots are granted in arrival order: with `limit = 1` and three queued waiters, releasing twice resolves waiters in arrival order.
- `release()` is idempotent: calling it twice frees exactly one slot.
- `setLimit` lowers the limit for future acquisitions and never revokes an active slot.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run src/plugin/acp/child-registry.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the registry**

Implement `ChildRegistry` in `src/plugin/acp/child-registry.ts` as a FIFO queue of pending resolvers plus an `active` counter; `release()` decrements the counter exactly once per granted slot and then grants the next waiter. Export the module-global `childRegistry` with a default limit of 4.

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

- In `src/plugin/config/schema.ts`, add `acp_max_concurrent_children: z.number().int().min(1).default(4)` and the matching default entry.
- In `src/v2.ts`, call `childRegistry.setLimit(acpConfig.acp_max_concurrent_children)` during setup and pass the value into the transport config.
- In `README.md` and `docs/ARCHITECTURE.md`, document the key, the default, and that the cap is process-global across host locations with a FIFO queue.

- [ ] **Step 9: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 10: Commit**

```bash
git add src/plugin/acp/child-registry.ts src/plugin/acp/child-registry.test.ts src/plugin/acp/transport.ts src/plugin/config/schema.ts src/v2.ts src/plugin/acp/transport.test.ts README.md docs/ARCHITECTURE.md
git commit -m "feat(acp): cap concurrent agy children across host locations"
```

### Task 6: Make the verification pipeline use the repository's test runner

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

### Task 7: Release the change as version 2.5.0

**Files:**
- Modify: `package.json` (version), `package-lock.json` (version fields)
- Modify: `CHANGELOG.md`
- Modify: `README.md`, `docs/ARCHITECTURE.md` (final process-footprint contract)

**Interfaces:**
- Consumes: the configuration surface of Tasks 2, 3, and 5.
- Produces: version `2.5.0` in `package.json` and `package-lock.json`, plus a CHANGELOG entry.

- [ ] **Step 1: Write the changelog entry**

Add a `2.5.0` entry at the top of `CHANGELOG.md` that states:
- The ACP transport no longer lets the `agy` child inherit the user's MCP registry; the default scope is `isolated` and it is restored with `acp_mcp_scope: "inherit"`.
- The `isolated` scope also drops personal Antigravity customizations; use `acp_mcp_scope: "custom"` with `acp_gemini_dir` for a curated root.
- ACP models are hidden when the `agy` CLI is missing or older than `acp_min_version`.
- The child is torn down as a process group, telemetry is disabled, and at most 4 ACP children run per OpenCode process.

- [ ] **Step 2: Bump the version**

Set `"version": "2.5.0"` in `package.json` and update both version fields in `package-lock.json`.

- [ ] **Step 3: Document the final contract**

In `docs/ARCHITECTURE.md`, finish the "Process footprint" bullet with the acceptance criteria: zero ACP children at rest, at most one child with no descendants during a request, and a process-tree PSS below 2 GB.

- [ ] **Step 4: Verify the full suite and type check**

Run: `npm test && npm run typecheck`
Expected: all tests pass, type check exits 0.

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json CHANGELOG.md README.md docs/ARCHITECTURE.md
git commit -m "release: 2.5.0"
```

---

## Out of Scope

- **Sharing one transport across host locations (full option C).** Each transport owns a cwd, and ACP sessions are created per location; a shared transport would bind every session to one working directory. The admission cap bounds the cost without changing session semantics.
- **Changing the `acp_idle_ms` default (option D).** The default stays at 600000 ms; after PR #7 the spawn only happens on demand. Users can still shorten it through configuration.
- **Trimming the user's `~/.gemini/config/mcp_config.json` (option F, user-side).** Task 2 supersedes it: the plugin no longer reads that registry by default. The user's own file stays untouched.
- **Host-side costs outside this repository**: the file-watcher storm on `/`, `/etc`, `/home`, and `~`, the plugin-graph reload cadence, and the per-location MCP gateway connections. These belong to OpenCode itself and are recorded in the analysis document.
- **The `~/.gemini` tree, `~/.antigravity`, and any account state**: never read or written by the plugin.

## Execution Notes

- Commit this plan revision before implementing it; the repository's superpowers gate requires an approved plan to be committed before the first implementation task.
- Use `subagent-driven-development` for the execution: seven tasks, each with its own test cycle and review gate. Tasks 2, 4, and 5 touch `src/plugin/acp/transport.ts`, so execute them sequentially rather than in parallel; Tasks 1, 3, and 6 touch disjoint files and may run in parallel.
- One feature branch, one pull request per task, in task order.
- After Task 2 lands, restart OpenCode in a fresh session and run `node scripts/measure-acp-processes.mjs` to confirm the end state: zero MCP descendants while an ACP child is running, and no more than one child per request.



