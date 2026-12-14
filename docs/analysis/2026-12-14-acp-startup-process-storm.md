# ACP Startup Process Storm: 10 agy Sessions and 148 Processes per Boot

- Date: 2026-12-14
- Repository: `opencode-antigravity-auth` (local checkout, `main`, HEAD `2f76559`)
- Host: OpenCode v2.5.1, `opencode --continue` started at 2026-12-14T01:34:19Z
- Scope: the `antigravity-acp` transport, its process lifecycle, and the host location boot sequence that multiplies it
- Method: live process tree inspection, `/proc` accounting (RSS and PSS), log forensics, source review
- Status: analysis and handoff only. No source, configuration, or account changes were made.
- Handoff target: a separate implementation session

## 1. Executive summary

A single cold start of OpenCode spawns **10 `agy acp` child processes within 5 seconds**. Each one reads the Antigravity CLI MCP configuration and starts **up to 9 MCP servers of its own** (7 started in this run), so the boot adds **148 processes** and about **7 GB of real physical memory** (PSS) to an already loaded machine.

The storm is not a leak. It is a bounded burst: every child is reaped by the ACP idle timer at exactly `acp_idle_ms` (default 600000 ms, 10 minutes). Measured on this machine, the system went from 19.6 GB used at peak back to 10.5 GB used 10 min 36 s after the last spawn. The cost is therefore a 10-minute window of roughly 9 GB of RAM and a CPU spike from ten concurrent `go run ... gopls@latest` compilations.

Two properties of the plugin produce the multiplication:

1. `new AcpTransport(...)` is constructed once per plugin setup (`src/v2.ts:177`), and setup runs once per host location. The host boots 10 locations, so there are 10 transports.
2. The ACP catalog refresh at the end of setup is **unconditional** (`src/v2.ts:891-894`). It calls `ensureConnection()` and `newSession()` even when the account store is empty. On this machine the store holds 0 accounts, so all 10 spawns produce a session that can never be used.

Secondary amplification comes from the host: 10 locations mean 240 plugin instantiations per pass (24 plugins times 10 locations), two passes at boot for 480 loads, 46 MCP connections, and about 122k file-watcher subscriptions in the lifetime of the log, including watchers on `/`, `/etc`, `/home`, and `~` with no ignore list.

There is one more property that turns this into a sustained problem rather than a slow first start. The wave repeats on **every plugin-graph reload**. Within the measured run, reload passes at 01:47 and 01:54 each started a fresh wave of 10 spawns, a 7 to 13 minute cadence. Waves do not stack: the previous wave ends when the next pass runs, before its idle deadline. The result is steady churn rather than a growing footprint, with a full spawn storm and ten `gopls` compilations paid on every pass. See section 3.5.

## 2. Symptoms as reported

The user reported that starting OpenCode consumes high CPU and high RAM. Both were confirmed.

Each individual wave is bounded to about ten minutes, and the previous wave ends when a reload starts the next one, so memory returns to baseline between waves. The cost is repeated: every plugin-graph reload pays the full spawn storm again (section 3.5). The table below measures one wave.

| Observation | Value |
| --- | --- |
| `opencode serve` tree size at peak | 179 processes |
| Tree RSS at peak | 15 356 MB |
| Tree PSS at peak | 8 544 MB |
| ACP subtree | 148 processes, 6 984 MB PSS |
| System memory used at peak | 19 644 MB of 31 902 MB |
| System memory used after idle cleanup | 10 553 MB |
| Wall clock between first spawn and full cleanup | 10 min 41 s |

## 3. Evidence base

All evidence below is reproducible from the running host and the host log at `~/.local/share/opencode/log/opencode.log` (run id `af2b282f`). Paths are written relative to `~` for portability.

### 3.1 Process tree at peak

```
ps -eo pid,ppid,rss,cmd --no-headers
```

10 direct children of `opencode serve` matched `agy acp`, each 6 min old or younger, each with MCP grandchildren (columns: pid, ppid, RSS kB):

```
231566  231432  271172  /usr/lib/antigravity-cli/agy acp
  ├─ npm exec mcp-server-docker
  ├─ node /usr/bin/codegraph serve --mcp
  ├─ genoffice ... mcp
  ├─ docker run -i --rm ... ghcr.io/github/github-mcp-server
  ├─ go run golang.org/x/tools/gopls@latest mcp
  ├─ uvx --from git+https://github.com/joelio/stocky stocky-mcp
  └─ dart mcp-server
```

Ten identical subtrees of 14 to 15 processes each, launched between 08:34:23 and 08:34:28 local time.

### 3.2 Spawn source

`~/.gemini/config/mcp_config.json` is the Antigravity CLI MCP registry. `agy acp` starts every server it can resolve from it. The file declares 9 servers; 7 started in this run. The two that did not appear, `redis` and `siagakita-postgres`, are the ones that require `${REDIS_URL}` and `${SIAGAKITA_DATABASE_URL}`.

Critically, `session/new` is not the source. The plugin sends `mcpServers: []` in both `newSession` and `loadSession` (`src/plugin/acp/connection.ts`), so the plugin is not requesting these servers. `agy` loads them from its own configuration.

### 3.3 Host boot sequence

```
grep 'event.type=' ~/.local/share/opencode/log/opencode.log | sort | uniq -c
```

At boot the host emits, within five seconds:

| Event | Count | Meaning |
| --- | --- | --- |
| `config.updated` | 10 | one per booted location |
| `provider.updated` | 10 | one per location |
| `model.updated` | 10 | one per location |
| `command.updated` | 10 | one per location |
| `agent.updated` | 10 | one per location |

The ten locations are `~`, `~/.clone/Github/AdaptifCiptaMikrosistem`, `~/.clone/Github/AdaptifCiptaMikrosistem/<sub>`, `~/Kuliah/Semester-5/Teori/BigData`, `~/.clone/Github/.../media-mcp`, `~/.clone/Github/.../vkBasalt_overlay`, `~/.clone/Github/.../WaveFix`, `~/.clone/Github/.../media-studio`, `~/.clone/Github/.../shanwan-config-tool`, and this repository itself.

Counts for run `af2b282f`:

- `msg="loading plugin"` entries: 480, which is 24 plugins times 20 passes (10 locations times 2 roles).
- `loading plugin` entries for the antigravity plugin specifically: 20.
- `mcp connected` entries: 46, of which `memory`, `fetcher`, `context7`, and `codegraph` account for 20 each.
- `agy acp` processes that survived the boot: 10, one per location.

### 3.4 Idle reaping

The idle timer is armed from `this.config.idleMs` (`src/plugin/acp/transport.ts:531`), whose value comes from `acp_idle_ms` with a default of `600000` (`src/plugin/config/schema.ts:212` and `:660`). `~/.config/opencode/antigravity.json` does not override it.

Probe at 08:45:04, after the last spawn had aged past ten minutes:

```
$ ps -eo cmd --no-headers | grep -c 'agy acp'
0
$ free -m | head -2
               total        used        free      shared  buff/cache   available
Mem:           31902       10553        9765        3278       15316       21348
```

This confirms bounded burst behaviour rather than an unbounded leak, and it confirms that the idle timer, not disposal, is what terminates the children. See open question Q1.

### 3.5 The storm recurs on every plugin-graph reload

The wave is not limited to cold start. Within run `af2b282f` the host ran three plugin-graph passes: the cold start at 01:34, a reload at 01:47, and another reload at 01:54. Each pass loads 480 plugin entries over the 10 booted locations.

| Pass | Plugin loads | `provider.updated` in that minute | Wave |
| --- | --- | --- | --- |
| 01:34 (cold start) | 480 | 10 | 10 `agy acp`, reaped at 08:45 |
| 01:47 (reload) | 480 | 111 | 10 `agy acp` |
| 01:54 (reload) | 480 | 112 | 10 `agy acp` |

Each pass costs a fresh wave: 10 `agy acp` spawns, about 70 MCP process launches, and 10 `gopls` compilations. Reloads arrived at roughly a 7 to 13 minute cadence.

Critically, the waves do **not** accumulate. A snapshot at 08:55:42 showed exactly 10 `agy acp` processes, all between 1 min 03 s and 1 min 06 s old. None of the 08:47 wave survived, even though that wave had not reached its 10-minute idle deadline at 08:57:24. The previous wave therefore ends when the next pass runs, not at its idle deadline. That is behavioural evidence that disposal on reload does happen; see Q1.

The net effect is steady churn rather than a growing footprint. Memory returns to baseline between waves, but the machine pays a full spawn storm, including ten `gopls` compilations, every time a plugin-graph pass occurs. Over a long session with reloads every few minutes, that is sustained CPU load and repeated multi-gigabyte memory spikes.

The reload trigger is not yet identified. The `provider.updated` count of about 112 per reload, against 10 per location at cold start, points at a feedback loop between provider registration and reload rather than one reload per event. See Q5.

## 4. Mechanism

The causal chain, in order:

1. `opencode --continue` boots 10 known project locations from the project store (141 project rows, 2 805 sessions, 178 287 messages in a 2.2 GB SQLite database).
2. Each location instantiates the full plugin graph. The antigravity plugin runs its `Plugin.define` body once per instantiation and constructs a fresh transport at `src/v2.ts:177`:
   ```ts
   const acpTransport = new AcpTransport({ config: {...}, cwd: ctx.location.directory })
   ```
3. At the end of setup, an unguarded background task forces a spawn to refresh the ACP model catalog (`src/v2.ts:891-894`):
   ```ts
   void (async () => {
     try {
       const conn = await acpTransport.ensureConnection()
       const info = await conn.newSession(ctx.location.directory)
       await ctx.storage.set(ACP_MODEL_CATALOG_KEY, ...)
     } catch {
       // Static catalog is the fallback when agy is unavailable.
     }
   })()
   ```
   The empty `catch` is why the storm is invisible in the log: a failed or pointless catalog refresh produces no warning.
4. `ensureConnection()` is memoized per transport (`src/plugin/acp/transport.ts:145` and `:155`), so each transport spawns exactly one `agy acp`.
5. `agy acp` starts the MCP servers it can resolve from `~/.gemini/config/mcp_config.json` (7 of 9 here). Two of them are expensive to start: `go run golang.org/x/tools/gopls@latest` compiles `gopls` from source, and `docker run ghcr.io/github/github-mcp-server` starts a container.
6. The ten spawns happen in parallel, so ten Go compilations and ten container starts overlap. That is the CPU spike.
7. Nothing closes the connections. The idle timer fires at 600 s and calls `onIdle()` (`src/plugin/acp/transport.ts:542`), which calls `connection.close()`. `close()` sets `closed = true` and calls `this.process.kill()` (`src/plugin/acp/connection.ts:185-187`), which is a plain `SIGTERM` to the direct child only.
8. `agy acp` handles `SIGTERM` (it is in `SigCgt`), and the MCP grandchildren share the host process group because `spawn` is called without `detached: true`. Killing the child alone therefore relies on `agy` propagating the signal to its own children. The measured cleanup shows that it does, eventually, but only through the idle path.

## 5. Findings

### 5.1 P0: The catalog refresh spawns ACP unconditionally

`src/v2.ts:891-894` runs on every setup and calls `ensureConnection()` without checking whether any account exists or whether the ACP provider is even enabled. The surrounding setup already computes `hasSavedAccounts` and correctly gates the *model discovery* path on it (`src/v2.ts:870`), so the guard pattern exists one line group above; the catalog refresh simply does not use it.

On this machine the account store `~/.config/opencode/antigravity-accounts.json` contains 0 accounts. Every ACP model is therefore unreachable, and every spawn is pure waste.

### 5.2 P0: One transport per host location, with no shared cap

`new AcpTransport(...)` at `src/v2.ts:177` is inside the plugin body, so the transport is per location. Nothing shares a single `agy` child across locations and nothing caps the number of concurrent transports. N booted locations therefore produce N `agy` processes, each with its own MCP server set.

This is the dominant multiplier on a workstation that has many known project directories. The 10 observed locations are not unusual for this host; the project store holds 141 projects.

### 5.3 P1: The default idle window is too long for a boot-time spawn

`acp_idle_ms` defaults to `600000` (`src/plugin/config/schema.ts:212`, `:660`). A spawn that exists only to refresh a catalog is then held for ten minutes.

The idle value is not the main lever once reload churn is understood (section 3.5). Waves end at the next pass, not at the idle deadline, so lowering `acp_idle_ms` only shortens the tail after the final reload of a session. It remains useful as an operator mitigation, but the spawn itself has to go.

### 5.4 P1: Teardown targets the direct child only

`close()` calls `this.process.kill()` (`src/plugin/acp/connection.ts:185-187`) and the default spawner calls `child.kill()` (`src/plugin/acp/connection.ts:406`). Both are plain `SIGTERM` to the direct child. The process is spawned without `detached: true`, so the child shares the host process group and cannot be signalled as a group with `kill(-pgid)`.

The grandchildren (`go run`, `docker run`, `npm exec`, `uvx`) survive a killed parent unless the parent propagates the signal. That makes cleanup dependent on `agy` internals instead of on the plugin.

### 5.5 P2: The failure path is silent

The catalog refresh swallows every error with an empty `catch`. A spawn that fails, times out, or runs without accounts produces no log line, so the cost is invisible until someone inspects `ps`. The idle path likewise uses `void this.connection.close()` (`src/plugin/acp/transport.ts`), so a close that never resolves is also silent.

### 5.6 P2: `agy` inherits a heavy MCP registry for ACP work

`~/.gemini/config/mcp_config.json` is intended for interactive `agy` sessions, but `agy acp` loads it too. Two entries dominate startup cost: `go run golang.org/x/tools/gopls@latest`, which compiles on every start, and `docker run ghcr.io/github/github-mcp-server`. This is user configuration, not plugin code, but it is why each spawn costs about 700 MB of PSS in total, of which only about 260 MB is the `agy` process itself.

### 5.7 P2: `UnsupportedPackageError` on ACP models

The host log records three occurrences of:

```
SessionRunnerModel.UnsupportedPackageError: Unsupported package for antigravity-acp/gemini-4-hydrogen-high
```

The host refuses to resolve an ACP model whose package is empty. An uncommitted working-tree change already addresses this; see section 8.

## 6. Open questions

- **Q1.** Does the host invoke the `cleanup` returned by plugin setup on config reload? `cleanup` awaits `acpTransport.dispose()` (`src/v2.ts:573`). Behavioural evidence says yes: the 08:47 wave had a 10-minute idle deadline of 08:57:24, yet at 08:55:42 only the 08:54 wave existed. The previous wave therefore ended at the 01:54 pass, not by idle. A deterministic probe (reload at t+2 min, confirm the previous wave's PIDs exit) would confirm it and should be added to the test suite.
- **Q2.** Why 20 plugin loads but only 10 spawns? The likely explanation is that only the server-role pass starts the transport, but this was not verified.
- **Q3.** Does `agy acp` exit on `SIGTERM` promptly, and does it forward the signal to its MCP children? A controlled probe on an isolated child is needed before relying on a process-group kill.
- **Q4.** Which host component decides to boot 10 locations on `--continue`, and is that set configurable? This is host-side and out of scope for this repository, but it sets the multiplier.
- **Q5.** What triggers the plugin-graph reloads at 01:47 and 01:54, and why do about 111 `provider.updated` events accompany each reload while cold start emits only 10? A feedback loop between provider registration and reload is the leading hypothesis. Candidate: the ACP provider `transform` registration at `src/v2.ts:739` combined with an unconditional reload path. Resolving this is a prerequisite for reducing churn (section 3.5).

## 7. Fix options

Ranked by expected impact and risk.

| Option | Change | Effect | Risk |
| --- | --- | --- | --- |
| A | Guard the catalog refresh on usable accounts and on the ACP provider being enabled | Removes all boot spawns on machines with no accounts | Low; behavior is already gated elsewhere |
| B | Make the transport lazy: no spawn during setup, spawn on first ACP prompt | Removes all boot spawns everywhere | Medium; catalog must fall back cleanly to the static list |
| C | Share one transport across locations, or cap concurrent transports | Bounds spawns to a constant | Medium; needs ownership and lifetime design |
| D | Document and set `acp_idle_ms` in the 30000 to 60000 range | Shrinks the memory window tenfold | Low, but configuration-only |
| E | Spawn detached and kill the process group; log teardown failures | Removes orphan dependence on `agy` internals | Medium; needs a POSIX-only path plus a Windows fallback |
| F | Trim `~/.gemini/config/mcp_config.json` for ACP use | Cuts per-spawn cost from about 700 MB to about 270 MB | User configuration, outside the plugin |

Recommended combination: **A + B** as the code fix, **D** as a deployment mitigation, **E** as a hardening follow-up, **F** as a user-side change. A alone fixes this machine entirely because the account store is empty. B is the durable fix because it removes the boot-time spawn for all users, not only for the empty-store case.

## 8. Existing working-tree changes

The working tree on `main` is not clean. Treat everything below as owned by another session or by the user, and do not revert it.

| File | Change | Relevance |
| --- | --- | --- |
| `src/v2.ts` | ACP provider info and every ACP model now carry `package: GOOGLE_PACKAGE`, with a comment explaining that the transport replaces the loaded SDK in the `aisdk` hook | Fixes finding 5.7 |
| `src/v2.test.ts` | Asserts each ACP model package matches `^aisdk:.*@ai-sdk/google` | Covers finding 5.7 |
| `src/plugin/acp/transport.ts` | Response framing reads `frame.candidates` instead of `frame.response.candidates` | Unrelated to the lifecycle; touches the same file as option E |
| `src/plugin/acp/synthesizer.ts` and `synthesizer.test.ts` | Response synthesis refactor | Unrelated |

A separate session was actively editing `transport.ts` and `synthesizer.ts` while this analysis was written (mtimes around 08:53 local). The lifecycle fix in option E will touch `transport.ts` regions (`ensureConnection`, `onIdle`, `dispose`) that are far from that session's edit, but coordinate before committing, and do not assume the file is stable.

## 9. Acceptance criteria

The fix is complete when all of the following hold on a cold start:

1. With 0 accounts in the store, `pgrep -c -f 'antigravity-cli/agy acp'` returns 0 across the boot and at least two subsequent plugin-graph reloads.
2. With N booted locations and at least one account, at most 1 idle `agy acp` process exists, and no MCP grandchildren are started until an ACP model is actually prompted.
3. A plugin-graph reload does not increase the `agy acp` count. Verify by touching a file in a booted location, waiting for the reload, and re-running the count.
4. `grep -c UnsupportedPackageError ~/.local/share/opencode/log/opencode.log` does not increase across a boot.
5. Peak PSS of the `opencode serve` tree stays below 2 000 MB at boot, down from 8 544 MB.
6. `npm test` passes, including new coverage for the no-account path and for teardown.

## 10. Verification recipe

```bash
# 1. Record the pre-state: RSS and process count of the serve tree.
python3 - <<'PY'
import collections, subprocess
rows=[l.split(None,4) for l in subprocess.run(
    ["ps","-eo","pid,ppid,rss,cmd","--no-headers"],capture_output=True,text=True).stdout.splitlines() if l.strip()]
info={int(p):(int(pp),int(r),c) for p,pp,r,c in rows}
kids=collections.defaultdict(list)
for p,(pp,_,_) in info.items(): kids[pp].append(p)
serve=max((p for p in info if "opencode serve --service" in info[p][2]), default=None)
def tree(r):
    out=[];st=[r]
    while st:
        x=st.pop();out.append(x);st.extend(kids.get(x,[]))
    return out
if serve:
    d=tree(serve)
    print("procs",len(d),"rssMB",sum(info[p][1] for p in d)//1024)
PY

# 2. Restart OpenCode, then within 60 seconds:
pgrep -c -f 'antigravity-cli/agy acp' || echo 0
pgrep -fc 'gopls@latest|genoffice.cjs mcp|mcp-server-docker' || echo 0

# 3. Force a plugin-graph reload by touching a file in a booted location,
#    then confirm the count did not grow.
pgrep -c -f 'antigravity-cli/agy acp' || echo 0

# 4. Check the log for the failure signatures.
grep -c 'UnsupportedPackageError' ~/.local/share/opencode/log/opencode.log

# 5. Run the plugin test suite and type-check.
npm run typecheck && npm test
```

## 11. Out of scope for this repository

The analysis also surfaced host-side and user-side issues that belong to other owners. Recording them here so they are not lost:

- **Host file watchers.** The host installs `type=entries` watchers with no ignore list on `/`, `/etc`, `/home`, and `~`, and re-installs about 564 skill-file watchers on every config reload. The log holds 122 131 `watcher subscribe` events across 58 540 distinct paths.
- **Host config reload chain.** The boot pass emits ten `config.updated`, ten `provider.updated`, ten `model.updated`, ten `command.updated`, and ten `agent.updated` events within five seconds, one of each per booted location. A later reload pass at 01:47 emitted 111 `provider.updated` events in one minute.
- **MCP gateway readiness.** Boot races the gateway and produces 224 `ECONNREFUSED` plus repeated `ECONNRESET` on the remote servers.
- **MCP servers that ignore `enabled=false`.** `filmcraft-cli mcp --demo` and `effectcraft-cli mcp --demo` were running despite both being disabled in configuration.
- **Persistent codegraph servers.** Ten `node /usr/bin/codegraph serve --mcp` processes remain after cleanup, one per booted location, about 500 MB total.
- **Policies schema.** `~/.config/opencode/opencode.jsonc` line 36 declares `{"action": "permission", "resource": "shell:sudo *", "effect": "deny"}`. The host rejects it (`path=$.experimental.policies.0 kind=invalid`, 1 153 warnings), so the sudo deny rule is not active.


