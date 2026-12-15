# ACP Tool Execution Spike Findings

Date: 2026-12-15
Repository: opencode-antigravity-auth
Binary probed: agy 1.5.30 (`/usr/lib/antigravity-cli/agy`, wrapper `/usr/bin/agy`)

## Context

The ACP transport drives the official `agy` CLI as an `antigravity-acp` provider inside OpenCode. Two gaps were identified in the design spec:

1. **Model fidelity:** the plugin calls `session/new` without a model, so agy always uses its default (`gemini-4-neon-high`), ignoring the model selected in OpenCode (`gemini-4-hydrogen-high`). `session/set_model` returns `{}` but its effect was unverified because `session/state` is not implemented by agy.
2. **Tool execution never runs:** agy's `run_command` tool ends `status=failed` with `permission check failed for unsandboxed "...": user denied permission to run command`. Answering `session/request_permission` (`allow_once`) is not an internal grant; the command only runs when agy is spawned with `--dangerously-skip-permissions`.

This spike is read-only (no production code changes). It pins four facts about live agy 1.5.30 behavior so implementation tasks D1–D4 can be written against verified behavior instead of guesses. All probes speak ndjson JSON-RPC over stdio to `agy acp --gemini-dir <fresh tmp>`, reuse the existing probe handshake, bound each run with timeouts, and kill every child process afterward. No files under `src/`, `script/`, `scripts/`, `test/`, or `package.json` were touched.

## Q1 — Does session/set_model change the model agy uses?

**Command:** `node probe-1-set-model.mjs /usr/bin/agy /tmp/opencode/agy-spike-q1` (primary), plus `node probe-1b-list.mjs /usr/bin/agy /tmp/opencode/agy-spike-q1-rev` (prescribed-method check).
Handshake: `initialize` (fs/terminal `false`) → `session/new` → `session/prompt` asking the model to name itself (`MODELID:<name>`) → `session/set_model` with `{sessionId, modelId:"gemini-4-hydrogen-high"}` → `session/prompt` again.

**Prescribed methods checked (do not expose the model):**
- `session/list` returns `{"sessions":[]}` — it lists sessions and carries no `currentModelId`, so it cannot verify the model change.
- `session_info_update` notification's `_meta` is `{}` — empty, no model/turnUsage info there.

**Method that works:** the `config_option_update` notification's `currentValue`, corroborated by the model's self-report.

**Relevant output:**
```
<< session/new sessionId=b3dc1b0b-... defaultModel=gemini-4-neon-high
<< session/list BEFORE={"sessions":[]}
<< set_model result={}
<< session/list AFTER={"sessions":[]}
UPD session_info_update _meta={}
UPD config_option_update ... currentValue="gemini-4-hydrogen" ...
UPD agent_message_chunk +=21 "MODELID:Gemini 4 Neon"     (before set_model)
UPD agent_message_chunk +=25 "MODELID:Gemini 4 Hydrogen"  (after set_model)
```

**Verdict: VERIFIED YES.** `session/set_model` accepts parameter `modelId` (not `model`; `model` returns `Unknown model ID:`). `set_model({sessionId, modelId:"gemini-4-hydrogen-high"})` returns `{}` and actually changes the model: before the call the model reported `Gemini 4 Neon` (default `gemini-4-neon-high`), after it reported `Gemini 4 Hydrogen`, and the `config_option_update` notification showed `currentValue` flip to `gemini-4-hydrogen`.

**Id-form caveat (implementation):** the probe passed `modelId:"gemini-4-hydrogen-high"` (the full OpenCode model id). agy echoed back `currentValue:"gemini-4-hydrogen"` (a shortened/canonical form, without the `-high` suffix). Implementation should pass the full OpenCode model id to `set_model` and must not rely on `currentValue` matching the passed id exactly; agy normalizes the echoed form.

**Recommendation for D1:** after `session/new` (and after respawn/load/fork), call `session/set_model` with `{sessionId, modelId:<OpenCode model id>}`. A rejected id is ignored silently. `session/state` is not implemented (method-not-found) and is not needed.


## Q2 — Do file tools need client fs/* methods?

**Command:** `node probe-2-fs.mjs /usr/bin/agy /tmp/opencode/agy-spike-q2 /tmp/opencode/agy-spike-q2-work`
Handshake: `initialize` with `fs.readTextFile: true, fs.writeTextFile: true, terminal: false` → `session/new` → `session/prompt` asking agy to read `input.txt` and write its contents to `output.txt`, then report. A local `fs/*` request server answered read/write requests so agy could complete if it asked.

**Relevant output:**
```
UPD tool_call ... title="File .../input.txt" ... status=completed
UPD tool_call ... title="File .../output.txt" ... status=completed
UPD text+=... "Read input.txt ... and wrote its contents to output.txt"
== SERVER REQUESTS (method,id) == []
== fileWriteServed=false ==
```

**Verdict: VERIFIED NO.** agy read and wrote the file successfully (tool statuses `in_progress -> completed`, final text confirmed the copy), but sent **zero** server->client requests — `fs/*`, `terminal/*`, or otherwise. agy uses its own local file access in the child process. The client does not need to implement `fs/read_text_file` or `fs/write_text_file`, and no permission request beyond `session/request_permission` is involved for file ops.

**Recommendation for D4:** keep `terminal: false` and `fs.readTextFile`/`fs.writeTextFile: false`. agy does not use client fs/terminal methods, so advertising them `true` would add client implementation burden for no benefit.

## Q3 — Do scoped permission grants work via session/set_config_option?

**Command:** `node probe-3-config.mjs /usr/bin/agy /tmp/opencode/agy-spike-q3 /tmp/opencode/agy-spike-q3-work` plus `probe-3b-config.mjs` (param-shape discovery across 11 option-shape variants) and `probe-3d-config.mjs` (value sweep for `dangerously-skip-permissions`).
Handshake: `initialize` → `session/new` → `session/set_config_option` attempts → `session/prompt` asking to run `echo scoped-grant-ok` WITHOUT `--dangerously-skip-permissions`.

**Relevant output:**
```
<< set_config_option model result=undefined error={"code":-32602,"message":"Unknown config option: "}
<< set_config_option command.allow=echo result=undefined error={"code":-32602,"message":"Unknown config option: "}
<< set_config_option(dangerously-skip-permissions=true) result=undefined error={"code":-32602,"message":"Unknown config option: "}
REQ| session/request_permission id=1 toolKind=execute   (still fires without the flag)
UPD tool_call_update ... status=failed
```

**Verdict: VERIFIED NO.** `session/set_config_option` accepts `optionId`+`value` (value is a Go string). The only permission-related option ID recognized by agy is `dangerously-skip-permissions`/`dangerously_skip_permissions` — a `bool` value produced `json: cannot unmarshal bool into Go struct field .value of type string`, proving recognition — but every string value tried (`true`/`on`/`1`/`yes`/`enable`) returned `Unknown config option:`. There is no per-command scoped grant (e.g. `command.allow`, `command.allow.echo`, `permissions.commands` all unknown). Running a command without the spawn flag still emitted `session/request_permission` and ended `status=failed`.

**Recommendation for D1:** scoped grants via `set_config_option` are not available in agy 1.5.30 and are not a safer alternative. Keep the global `--dangerously-skip-permissions` spawn flag gated behind `acp_auto_approve` (default `false`), as specified in decision D1.

## Q4 — What else changes with --dangerously-skip-permissions?

**Command:** `node probe-4-skip.mjs /usr/bin/agy /tmp/opencode/agy-spike-q4 <0|1>` (pass `1` to add `--dangerously-skip-permissions`). Same prompt both runs: "run exactly: `touch /tmp/opencode/agy-exec-proof4 && echo AGY_EXECUTED_OK`. Report exact output and whether the file was created."

**Without the flag:**
```
REQ| session/request_permission #1 toolKind=execute
UPD tool_call_update status=pending ... status=in_progress ... status=failed
<< TURN DONE ... finalText=""
ls /tmp/opencode/agy-exec-proof4 -> No such file
```
**With the flag:**
```
(no session/request_permission at all)
UPD tool_call_update status=completed ... status=completed
UPD text+=... "Exact command output:\n```\nAGY_EXECUTED_OK\n```\n... file ... was created (exit code 0"
ls /tmp/opencode/agy-exec-proof4 -> 0 bytes, exists
```

**Verdict: VERIFIED.** With `--dangerously-skip-permissions`: 0 permission requests (auto-approved), tool statuses `completed -> completed`, final text reports `AGY_EXECUTED_OK` and the file, exit code 0, side-effect file created. Without it: 1 `session/request_permission`, statuses `pending -> in_progress -> failed`, final text empty, no side-effect file (this is the spec's blocker string: `permission check failed for unsandboxed "...": user denied permission to run command`).

The flag changes exactly three observable things: permission requests are suppressed, tool statuses become `completed` instead of `failed`, and final text reports success plus the side effect. It does not change the notification *kinds* otherwise (tool_call/tool_call_update/usage_update still flow).

## Recommendation

**Exact interface the implementation tasks (D1–D4) should use:**

- **Spawn:** `agy acp --gemini-dir <fresh tmp dir>`. Add `--dangerously-skip-permissions` to the spawn argument list **only** when `acp_auto_approve` is `true` (default `false`). Never set per-account synthetic device identities; the Hub User-Agent is resolved at call time from the live Hub update manifest.
- **Model fidelity (D2):** after `session/new` (and after respawn/load/fork), call `session/set_model` with `{sessionId, modelId:<OpenCode model id>}`. Parameter name is `modelId`, not `model`. A rejected id is ignored silently. Map the OpenCode model id to the ID form agy accepts (e.g. `gemini-4-hydrogen-high`).
- **Permission answer (D3):** answer `session/request_permission` per `acp_permission_fallback` (default `deny`); it never grants internal permission. Do not attempt scoped grants via `session/set_config_option` — they do not work in agy 1.5.30.
- **Capabilities (D4):** advertise `terminal: false` and `fs.readTextFile`/`fs.writeTextFile: false`. agy sends no `terminal/*` or `fs/*` requests and uses its own local file access.

**Scoped grants vs global flag:** scoped grants are not available in agy 1.5.30. Use the global `--dangerously-skip-permissions` spawn flag gated behind `acp_auto_approve`.

## Reproducing

Probe scripts (scratch, outside the repo, under `~/.local/state/opencode-work/agy-acp-tool-spike/`):
- `probe-1-set-model.mjs` — Q1: `session/set_model` model-change verification
- `probe-1b-list.mjs` — Q1: prescribed-method check (`session/list`, `session_info_update._meta`)
- `probe-2-fs.mjs` — Q2: file tools vs client `fs/*` requests
- `probe-3-config.mjs` / `probe-3b-config.mjs` / `probe-3d-config.mjs` — Q3: `set_config_option` param shapes and scoped-grant test
- `probe-4-skip.mjs` — Q4: notification-sequence diff with/without `--dangerously-skip-permissions`

Each probe: `node probe-*.mjs /usr/bin/agy <gemini-dir> [extra args]`, reads/writes only its fresh `--gemini-dir` temp directory, kills its `agy acp` child on completion, and is bounded by a 120s timeout. Verify no stray process with `pgrep -af 'agy acp'` after running.
