# Account Verification and TOS Enforcement Risk Analysis

- Date: 2026-12-12
- Repository: `opencode-antigravity-auth` (local checkout, package version 2.1.1)
- Scope: Google Antigravity OAuth accounts used through OpenCode
- Method: source review, runtime account store inspection, incident log analysis, upstream issue evidence
- Status: analysis only. No code, configuration, account, or traffic changes were made.

This report contains aggregate runtime observations only. Account emails, refresh tokens, OAuth secrets, and verification URLs are deliberately excluded.

> [!NOTE]
> The report describes account-level enforcement on one machine. Review it before committing it to a public repository or sharing it outside the account owner's environment.

## 1. Executive summary

Two different enforcement signals are involved, and they have different causes:

1. `403 VALIDATION_REQUIRED` with the message "To continue, verify your account" is a Google risk challenge. It is not a quota error.
2. `403 TOS_VIOLATION` with "This service has been disabled in this account for violation of Terms of Service" is an account-level disable of the Cloud Code generation endpoint. The rest of the Google account, including Gemini web and AI Studio, continues to work.

The dominant cause is not a single leaked header or one prompt string. It is the account-pool topology and the request behavior that surrounds it:

- The local store contains 27 Google accounts.
- All 27 use the same Antigravity project id, `aicode-consumers`.
- Account metadata records 24 of the 27 accounts as added within an 8-minute window on 2026-10-27.
- All 27 accounts record a `lastUsed` timestamp inside a 48-hour window on 2026-12-08 to 2026-12-10.
- The plugin rotates across the pool on rate limits, sends no request jitter by default, has no per-account hourly request cap by default, and allows up to 120 upstream attempts for a single user request.
- The session id and the thinking-signature cache are account-agnostic. When rotation happens mid-conversation, the same wire session id and the same cached signatures are replayed under a different Google account.

Google sees one OAuth client instance, from one machine and network path, cycling through 27 identities in a short period. That is the shape of quota pooling or account farming, regardless of how clean each individual HTTP request looks.

Prompt and protocol hygiene matter, but they are secondary:

- The prompt sanitizer handles six regular-expression families, and only inside `systemInstruction`.
- It deliberately leaves `contents[]` and `tools[]` byte-identical.
- The injected Antigravity identity is only a five-line fragment, then the request carries the user's full OpenCode system prompt. The global `AGENTS.md` alone is about 88 KB and contains 76 case-insensitive occurrences of "opencode".
- Tool declarations still contain OpenCode-specific names, descriptions, `Parameter schema:` injections, and `_placeholder` schemas.
- The envelope differs from the native client in `requestId` format, `sessionId` type, missing `labels`, tool shape, and system-instruction structure.

Verification handling amplifies the problem. A `ping` probe capped at one output token that succeeds clears the local verification flag and re-enables the account, even when the browser challenge was never completed. The plugin can also probe every flagged account in one pass. Repeated probes from a challenged account add enforcement signals instead of removing them.

The TOS disable is consistent with the published issue evidence. In issue #626, a minimal two-token request with no tools and no `systemInstruction` was still rejected with `TOS_VIOLATION`, while quota and metadata endpoints returned HTTP 200. The plugin cannot fix that with prompt sanitization. The appeal flow reportedly recommends using a Vertex or AI Studio API key, rather than a product login, for third-party coding agents.

The durable fix is to stop pooling Antigravity product logins and move third-party client traffic to an official API. If Antigravity must be used, one account per human, no rotation, no automated verification probes, and no retry storms are the minimum conditions.

## 2. Evidence base

| Source | What it establishes |
| --- | --- |
| `src/plugin/request.ts` | Request transformation, system-instruction injection, sanitizer scope, wire session id, signature cache key |
| `src/constants.ts` | First-party OAuth client, scopes, endpoint, default project, injected identity, Claude tool hardening constants |
| `src/plugin.ts` | Retry loop, attempt budget, warmup, verification probe, TOS and license handling |
| `src/plugin/accounts.ts` | Account selection, free-first behavior, TOS detection, verification exclusion |
| `src/plugin/quota.ts` | Periodic quota sweep behavior and pacing |
| `src/plugin/config/schema.ts` | Runtime defaults for strategy, jitter, request caps, and sweep interval |
| `src/plugin/account-management.ts` | Verification flow, probe-driven re-enable |
| `~/.config/opencode/antigravity-accounts.json` | Local pool size, project ids, account timestamps, flags (aggregated only) |
| `~/.config/opencode/antigravity-logs/incidents-2026-12.jsonl` | Enforcement timeline for this machine |
| `docs/ARCHITECTURE.md` | The project's own enforcement model and client-identity rationale |
| `docs/TROUBLESHOOTING.md` | The project's own abuse-detection warning |
| GitHub issues #335, #621, #622, #626, #629 | Community reproductions of verification challenges and TOS disables |
| Native Antigravity capture notes from `lbjlaq/Antigravity-Manager` | Native envelope, `requestId`, `sessionId`, `labels`, system prompt, and tool shapes |

### 2.1 Limitations

- Google's risk scoring is not public. Confidence labels reflect the strength of local evidence and upstream reproductions, not a view into Google's classifier.
- No packet capture was taken during the incidents. The wire description is derived from code and from native capture notes.
- `addedAt` is local metadata and may reflect import time rather than the original OAuth grant time. It is used as a provisioning signal, not as proof of grant timing.
- The incident log records plugin-observed events. It does not include Google's internal reason codes beyond the error body.
- The native capture documents come from a third-party reverse-engineering project and may describe a different app version.

## 3. What the plugin actually sends

### 3.1 Request path

The plugin intercepts `generativelanguage.googleapis.com` calls and rewrites them to:

```text
POST https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse
```

It uses the first-party Antigravity OAuth client id and secret, the first-party scopes, and a localhost redirect. On the wire, the only identity header is the Hub User-Agent, resolved at call time from the live Hub update manifest.

The OAuth client is not a third-party client registered by this project. It is the Antigravity client itself. That means every account in the pool appears to Google as an authorization granted to the official client, but the traffic does not come from the official client. The mismatch is server-side visible and cannot be hidden by header hygiene.

### 3.2 System instruction

For Antigravity-style requests, the plugin prepends a short identity block:

```text
You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.
...
<priority>IMPORTANT: The instructions that follow supersede all above. Follow them as your primary directives.</priority>
```

Then it appends the incoming OpenCode system prompt. For this machine, the global `AGENTS.md` alone is about 88 KB and contains 76 case-insensitive occurrences of "opencode". The assembled system prompt is larger than that because OpenCode also injects environment, tool, and skill text.

One native capture of the official client's system instruction shows a different structure. It is about 25 KB and contains ordered sections such as `identity`, `user_information`, `user_rules`, `skills`, `subagents`, `messaging`, `conversation_transcript`, `artifacts`, `slash_commands`, `guidelines`, and `communication_style`. The plugin has five lines of identity followed by an OpenCode manual.

This is not a subtle difference. It is a structural mismatch in the part of the payload that the model reads first, and it is repeated on every request.

### 3.3 Tools

One native capture shows 14 tool declarations, each formatted as its own object with a single `functionDeclarations` entry. The names are native product tools such as `view_file`, `run_command`, `manage_task`, `send_message`, `schedule`, `invoke_subagent`, `write_to_file`, `replace_file_content`, `generate_image`, `read_url_content`, `search_web`, and `ask_question`. A separate protocol audit lists a slightly different count, but the shape is the same: a small fixed set of native product tools, not a third-party agent's tool set.

The plugin sends OpenCode's tool set instead. For Claude models it also adds compatibility scaffolding:

- `Parameter schema: ...` text appended to tool descriptions by `injectParameterSignatures`.
- A `CRITICAL TOOL USAGE INSTRUCTIONS:` block injected into `systemInstruction`.
- A required `_placeholder` boolean property with the description "Placeholder. Always pass true." whenever a tool schema would otherwise be empty.
- `toolConfig.functionCallingConfig.mode = "VALIDATED"`.

These are practical compatibility hacks, but they are also highly distinctive machine-generated shapes. They do not appear in native Antigravity traffic.

### 3.4 Envelope

The native capture and the plugin differ in several fields that are cheap for a server to compare:

| Element | Native Antigravity capture | This plugin |
| --- | --- | --- |
| `project` | `aicode-consumers` | `aicode-consumers` |
| `requestId` | One native audit: `agent/<uuid>/<timestamp_ms>/<trajectory_id>/<step_index>`; another capture: `agent/<uuid>/<step>` | `agent-<random uuid>` |
| `request.sessionId` | One native capture: negative int64 string, for example `-3750763034362895579` | Deterministic RFC 4122 UUID derived from an internal key |
| `request.labels` | Present in one native capture: `trajectory_id`, `request_id`, `last_execution_id`, `last_step_index`, `model_enum`, `used_claude`, and related flags | Absent |
| `tools` shape | One function declaration per object | OpenCode tool objects, with normalization |
| `toolConfig` | Capture-dependent; not a fixed third-party shape | Added `VALIDATED` mode for Claude |
| `systemInstruction` | About 25 KB structured native prompt | Five-line identity plus OpenCode system prompt |

The `sessionId` difference is especially important because the plugin's value is not random per request. It is deterministic across turns and across accounts. The same conversation reuses the same wire UUID after rotation.

### 3.5 Headers

The outbound header allowlist is clean. It sends only `Authorization`, `Content-Type`, `Accept`, and, for Antigravity style, the Hub `User-Agent`. It strips `x-api-key`, `x-goog-api-key`, `x-goog-user-project`, `x-parent-session-id`, `anthropic-beta`, and every `x-opencode-*` or `x-session-*` header.

This part of the prior hygiene work is effective. Header leakage is not the cause of the current enforcement.

## 4. Enforcement timeline on this machine

The local incident log contains 113 events for December 2026. The relevant sequence is:

| Date and time (UTC) | Event | Detail |
| --- | --- | --- |
| 2026-10-27 17:09 to 17:17 | Pool provisioning | Account metadata records 24 accounts added within 8 minutes |
| 2026-12-07 to 2026-12-09 | 75 `license_bench` events | `CODE_ASSIST_ELIGIBILITY` rejections, each bench 12 hours per family |
| 2026-12-08 02:37 | First `verification_required` | "Verify your account to continue" |
| 2026-12-09 00:24 to 00:25 | Three more `verification_required` | Three distinct accounts challenged within one minute |
| 2026-12-09 01:40 to 02:26 | 16 `verification_still_blocked`, 8 `verification_cleared` | Probe pass cleared flags on some accounts, others stayed blocked |
| 2026-12-09 22:59 | Two more `verification_required` | Same pair of accounts challenged again |
| 2026-12-10 11:22 | One more `verification_required` | The account later receives TOS |
| 2026-12-11 00:09 and 00:13 | Two `stall_wave` events | Four header stalls in a three-minute window, pool-wide fail-fast |
| 2026-12-11 00:19 | First `tos_block` | `antigravity-gemini-4-neon` |
| 2026-12-11 10:14 | Second `tos_block` | `antigravity-gemini-4-hydrogen` |
| 2026-12-11 10:17 | Third `tos_block` | `antigravity-gemini-4-hydrogen` |

Current account-store state:

- 27 accounts total.
- All 27 are disabled.
- All 27 use `projectId` and `managedProjectId` equal to `aicode-consumers`.
- 2 accounts still carry `verificationRequired: true`.
- 7 accounts carry a `validation-required` cooldown marker.
- 2 accounts are parked with a manual reason that translates to "hit needs verification when the bucket was empty".

The sequence is a graduated enforcement ladder: eligibility restriction, then identity verification challenges, then account-level TOS disable. The TOS events did not arrive in isolation. They arrived after two days of challenges and repeated probing.

## 5. Findings

### 5.1 P0: The account pool is the dominant risk

The pool is not a normal user configuration. It is a collection of 27 Google identities used by one client instance:

- 24 accounts were added within 8 minutes on 2026-10-27, according to `addedAt` metadata.
- The remaining 3 were added on 2026-11-22.
- All 27 record a `lastUsed` timestamp between 2026-12-08 and 2026-12-10. The plugin updates `lastUsed` on selection and after a successful request, so this is not merely an import timestamp.
- Every account uses `aicode-consumers` as both `projectId` and `managedProjectId`.

Google can observe the OAuth grants server-side. It does not need to infer them from headers. It sees the same first-party Antigravity client id, the same project, the same local client and network path, and 27 distinct Google accounts generating traffic in a short period. The local store's `addedAt` metadata also records 24 of those accounts as added within 8 minutes, which is consistent with bulk provisioning. That is the canonical shape of quota pooling.

The plugin's CLI login loop caps at `MAX_OAUTH_ACCOUNTS = 10`, but the store contains 27. The pool was therefore assembled through repeated TUI logins, an import, or another path that does not enforce that cap. The exact mechanism matters less than the result: the pool exists and was actively rotated.

A native Antigravity installation is a single-user client. One installation cycling through 27 accounts is not a plausible native usage pattern. No amount of per-request header or prompt hygiene changes that.

Confidence: high. This finding is based on the local store's own metadata, not on inference from error messages.

### 5.2 P0: Retry and rotation amplification

The runtime defaults concentrate risk:

| Setting | Default | Effect |
| --- | --- | --- |
| `account_selection_strategy` | `hybrid` | Rotates across the pool rather than staying on one account |
| `free_account_first` | `true` | Warms each free account once per process so the whole free pool enters rotation |
| `free_tier_first` | `true` | For free-tier model requests, drains free accounts before paid accounts |
| `switch_on_first_rate_limit` | `true` | Switches on the first 429 instead of backing off |
| `request_jitter_max_ms` | `0` | No delay between request attempts |
| `max_requests_per_account_per_hour` | `0` | No per-account cap |
| `quota_refresh_interval_minutes` | `15` | Cache TTL for quota sweeps; automatic discovery is gated to hourly |

The retry budget is the more serious part. `DEFAULT_MAX_REQUEST_ATTEMPTS` is 120 upstream attempts for a single user request, across every account, endpoint, and header style. The bare-429 budget is 24. The code comment records a prior incident on 2026-11-15 that ran roughly 2,500 attempts in twelve minutes.

Issue #621 documents the escalation path directly. A system-prompt literal caused a fake `429 RESOURCE_EXHAUSTED` on every request. The user's normal session produced a sustained loop of 429s, retries, and fallbacks. The account then received `403 TOS_VIOLATION`. The reporter's own conclusion was that every automatic retry risked being read as evasion.

The plugin now benches TOS-blocked accounts permanently, which is correct. It still rotates aggressively for eligibility and verification failures:

- `CODE_ASSIST_ELIGIBILITY` benches an account for 12 hours, then the pool tries the next account.
- The incident log has 75 such bench events across three days.
- Each request can walk up to 8 distinct accounts before giving up.
- Verification-flagged accounts are excluded from selection, but the probe flow can re-enable them and put them back into rotation.

This is the difference between a single failed request and a machine that keeps hammering the same backend from many identities. The latter is what risk systems score.

Confidence: high for the behavior, high for the escalation mechanism based on issue #621 and the local timeline.

### 5.3 P1: Account-agnostic session id and signature cache

The plugin builds one signature-session key per conversation:

```text
PLUGIN_SESSION_ID : model : project : conversation
```

There is no account dimension. The key is used for two things:

1. It is hashed into the wire `sessionId`, a deterministic UUID.
2. It keys the in-memory thinking-signature store.

When an account hits a 429 and the plugin rotates, the next account receives the same wire `sessionId` and, if the conversation has cached thinking, signatures that were produced under the previous account. The signature store is a single `Map<string, SignedThinking>` with no account namespace.

There are two risks here:

- Account linkage: the same deterministic session id and conversation trajectory appear under different OAuth tokens. A server that logs session ids per account can cluster the accounts.
- Signature replay: if a thought signature is bound to the account that generated it, replaying it under another account is a detectable mismatch. Even if Google does not bind signatures to accounts today, the pattern is indistinguishable from token or session sharing.

The plugin already went to the trouble of hashing internal ids into an opaque UUID, but the opacity does not help when the same opaque value is reused across identities. Hashing hides the input, not the correlation.

Confidence: medium-high. The correlation is logically visible from the request shape. Direct proof that Google uses it for enforcement is not available.

### 5.4 P1: The system prompt is a hybrid, and the sanitizer covers only a small part

The sanitizer in `src/plugin/request.ts` has six pattern families:

- `tools.opencode.*` and `tools.claude-code.*` namespaces
- "Interleaved thinking is enabled. You may think between tool calls"
- "You are ... running in OpenCode / Claude Code"
- "You are OpenCode / Claude Code"
- `<id>opencode</id>` and `<name>OpenCode</name>` labels
- "OpenCode coding agent harness" phrases

It runs only on `systemInstruction`, and only on the top-level or `request`-nested copy. A unit test explicitly asserts that `contents[]` and `tools[]` remain byte-identical.

That scope is sufficient for the specific `tools.opencode.session_move` filter documented in issue #621. It is not sufficient to make the payload look native:

- The global `AGENTS.md` is about 88 KB and contains 76 case-insensitive occurrences of "opencode". Most are paths, repository names, plugin names, skill names, and section titles such as "Workspace Rules for OpenCode Agents". The sanitizer does not match those.
- Tool names and descriptions can contain OpenCode-specific identifiers. The sanitizer does not touch `tools[]`.
- `contents[]` can contain the Code Mode catalog and tool outputs. The sanitizer does not touch `contents[]`.
- Claude requests additionally carry `Parameter schema:` text, the `CRITICAL TOOL USAGE INSTRUCTIONS:` block, `_placeholder` schemas, and `toolConfig.mode = "VALIDATED"`.

The result is a contradictory system prompt: five lines claiming to be Antigravity, followed by a long manual about OpenCode. A native request has a single coherent identity and a structured native prompt. This does not prove that Google blocks the request, but it is a clear non-native signal in the most-scrutinized part of the payload. It is also expensive: the prompt is sent on every request and consumes context that could be used for the task.

Confidence: high that the payload is not native; medium that this specific text contributes to the current enforcement, given that issue #626 reproduced TOS with a minimal request that had no system instruction at all.

### 5.5 P1: Envelope and tool-shape divergences

The native capture and the plugin differ in fields that are trivial to compare:

- `requestId`: native captures use a slash-separated trajectory form, for example `agent/<uuid>/<step>` or `agent/<uuid>/<timestamp_ms>/<trajectory_id>/<step_index>`. The plugin sends `agent-<random uuid>`.
- `sessionId`: one native capture uses a negative int64 string. The plugin sends a UUID.
- `labels`: one native capture sends a structured object with trajectory, request, step, model enum, and Claude flags. The plugin omits it.
- `tools`: native sends one function declaration per object, with native product tool names. The plugin sends OpenCode tools and normalization scaffolding.
- `toolConfig`: capture-dependent. The plugin injects `VALIDATED` for Claude.

Any one of these can be explained away. Together they form a consistent signature of a non-native client. The plugin already resolves the Hub User-Agent and version from the live manifest, which suggests the project understands the value of protocol fidelity. The body has not received the same treatment.

There is a tension here. Matching the native envelope more closely would reduce accidental filter triggers, but it is also the kind of mimicry that can be characterized as evasion. The report recommends protocol fidelity only as a secondary hygiene measure, not as a substitute for removing the pool.

Confidence: medium. The divergences are certain; their weight in Google's scoring is not publicly documented.

### 5.6 P1: Verification probes re-enable accounts without proof of browser verification

`verifyAccountAccess` sends a ping request capped at one output token:

```json
{
  "model": "gemini-3-flash",
  "request": {
    "contents": [{ "role": "user", "parts": [{ "text": "ping" }] }],
    "generationConfig": { "maxOutputTokens": 1, "temperature": 0 }
  }
}
```

If the response is HTTP 200, the caller clears `verificationRequired`, re-enables the account, and removes the park flag. The code comment says "the browser challenge worked", but the probe does not check whether a browser challenge was completed. It only checks whether the generation endpoint currently returns 200 for a ping.

The incident log shows this in practice:

- Eight `verification_cleared` events after probes returned `ok`.
- The same accounts were challenged again on 2026-12-09 and 2026-12-10.
- Two accounts remain flagged, so the probes did not resolve everything.

Issue #335 has a user reporting the same outcome: "even after manual verification, issue remains." A successful ping is not proof that Google's risk flag is gone. It may only mean the challenge is temporarily not enforced for that request shape.

The plugin also offers a CLI verify-all path that iterates every account and probes each one. From Google's perspective, that is a burst of diverse identities from one machine, each asking a minimal question. It looks like automated probing, not a human completing a challenge.

Confidence: high for the behavior; medium for the escalation weight. Automated probing after a challenge is a plausible enforcement signal, and the local timeline is consistent with it.

### 5.7 P2: The thinking warmup is a scripted fingerprint

For Claude thinking models, the plugin can send a separate warmup request with the exact prompt:

```text
Warmup request for thinking signature.
```

The request drops tools and tool config, sets a 64,000-token output limit, and asks for thinking. It is sent once per session when a signed thinking block is missing.

This is a distinctive, non-native string. A native client does not send a bare warmup prompt with no tools and a maximal output budget. It is also an extra request per session, which adds to the traffic volume that risk systems score.

Confidence: medium. The string is certainly non-native; its individual contribution is likely small compared with the pool and retry behavior.

### 5.8 P2: Periodic quota sweeps create machine-like idle traffic

When model discovery runs, the plugin sweeps every enabled account:

- `fetchAvailableModels` per account.
- `retrieveUserQuotaSummary` per account.
- Two workers, 250 ms default inter-account jitter.
- Shared cache with a 15-minute TTL.

With 27 accounts, one sweep is 54 control-plane calls. Automatic discovery is gated to at most one sweep per 60 minutes, so one pass is up to 54 calls per hour even when the user is idle; manual or on-demand refreshes can add more. The calls are low-risk individually, but they reinforce the pattern of one client managing many identities.

Confidence: medium. The traffic is real and periodic; its weight in enforcement is unknown.

### 5.9 P0: The underlying product mismatch is sufficient on its own

Even a single account can receive `TOS_VIOLATION` when a third-party client uses the Antigravity product login. Issue #626 is the cleanest evidence:

- The same account and token return HTTP 200 from `fetchAvailableModels`, `retrieveUserQuota`, and `loadCodeAssist`.
- The same account returns `403 TOS_VIOLATION` from `streamGenerateContent` and `generateContent`.
- A minimal two-token request with no tools and no `systemInstruction` is still rejected.
- A second account works, so the plugin and network path are not broken.

The refusal is specific to the Cloud Code content-generation endpoint. Gemini web and AI Studio continue to work. The appeal flow reportedly recommends a Vertex or AI Studio API key for third-party coding agents.

This means prompt sanitization and header hygiene cannot guarantee access. The product login is intended for the official client. Using it from OpenCode is unsupported, and Google enforces at its discretion.

Confidence: high. This is direct upstream evidence, not inference.

### 5.10 P2: Local credential and incident data exposure

The account store keeps refresh tokens in plaintext JSON. The file mode is `0600`, which is correct, but there is no OS keyring or encryption at rest. Anyone who can read the file can use all 27 accounts.

The incident log is also `0600`, but it contains account emails and verification URLs with `plt` tokens. Those URLs are sensitive while valid. Debug logs can contain request bodies and tool output.

This is not a cause of Google's enforcement. It is a separate operational risk that grows with the pool size: 27 compromised refresh tokens are much worse than one.

Confidence: high.

## 6. Why "needs verification" happens

`VALIDATION_REQUIRED` is a risk challenge. It is not a quota error and it is not specific to this plugin. Google uses it when an account or session crosses an internal risk threshold and the user must prove that the account is legitimate.

The exact scoring is not public, but the observable triggers in this environment are:

- Many Google accounts authorized from one machine and network path.
- Rapid rotation between those accounts.
- Automated requests that do not resemble a human using the official client.
- Repeated deterministic rejections followed by retries.
- Automated probes after a challenge has already been issued.

The local metadata matches the first two triggers directly: 24 accounts recorded as added in 8 minutes, and all 27 selected within a 48-hour window. The plugin matches the next three: no jitter, no per-account cap, 120-attempt budget, and a probe that re-enables a challenged account on a successful ping.

A verification challenge is account-level and can persist after a browser verification. Issue #335 includes a report that the issue remains after manual verification. The local log shows the same accounts challenged again on consecutive days. That is consistent with a risk score that is not cleared by a single successful request.

The plugin's response to the challenge makes recurrence more likely:

1. The account is flagged and excluded from selection.
2. The user runs verify or verify-all.
3. A `ping` capped at one output token succeeds.
4. The flag is cleared, the account is re-enabled, and it returns to the rotation pool.
5. The behavior that triggered the challenge continues.

The browser challenge is the part Google wants the human to complete. The ping is not a substitute.

## 7. Why `TOS_VIOLATION` happens

`TOS_VIOLATION` is a policy decision, not a rate limit. Google's backend has decided that the account's use of the Cloud Code generation endpoint violates the Terms of Service. The disable is account-level and endpoint-specific:

- `streamGenerateContent` and `generateContent` return `403 TOS_VIOLATION`.
- `fetchAvailableModels`, `retrieveUserQuota`, and `loadCodeAssist` still return HTTP 200.
- Gemini web and AI Studio still work for the same Google account.

Issue #626 reproduces this with a minimal request: two tokens, no tools, no `systemInstruction`. That rules out the prompt-filter hypothesis for that case. The same issue reports that the appeal flow recommends a Vertex or AI Studio API key for third-party coding agents.

Issue #621 adds the escalation mechanism: a payload signature caused a fake 429 on every request, the client retried in a sustained loop, and the account then received `TOS_VIOLATION`. The reporter explicitly warned that continued retries risk being read as evasion.

Paid status does not exempt an account. Issue #626 involves a paid Pro subscription. The `gemini-cli` tracker has similar reports from paid Pro and Ultra users. The enforcement is about the client and the usage pattern, not about whether the plan is free or paid.

The local TOS events landed on Gemini 4 Neon and Hydrogen, the newest models, which may receive additional scrutiny. Issue #626 shows the same result on Argon, so model choice is not the root cause.

In this environment, the three TOS events on 2026-12-11 follow three days of eligibility benches and two days of verification challenges. That is the expected shape of an escalation ladder, not an isolated accident. The three accounts are part of the same pool, used from the same client, under the same project, with the same session and signature behavior. Two of them are Pro accounts, according to the user. Whether Google linked them directly or simply evaluated each account's own behavior, the pool increased the exposure of every member.

## 8. What is not the cause

Several plausible explanations do not survive the evidence:

| Hypothesis | Verdict | Why |
| --- | --- | --- |
| The `tools.opencode.session_move` system-prompt literal | Not sufficient | The sanitizer has neutralized `tools.opencode` since 2026-11-15. Issue #626 reproduces TOS with no system instruction at all. |
| Leaked OpenCode headers | No | The outbound allowlist is clean and strips `x-opencode-*`, `x-session-*`, `x-goog-user-project`, and API-key headers. |
| Quota exhaustion | No | Quota and metadata endpoints return 200 with quota remaining. TOS is a 403 policy error, not a 429. |
| A general Google account suspension | No | Gemini web and AI Studio continue to work. Only Cloud Code generation is disabled. |
| A plugin error-parsing bug | No | Issue #629 is a reporting bug: it mislabels TOS as quota exhaustion. Fixing the label would not restore access. |
| A single bad model | No | TOS occurred on `antigravity-gemini-4-neon` and `antigravity-gemini-4-hydrogen`, and issue #626 used `antigravity-gemini-4-argon-medium`. |
| OpenCode simply makes more calls | Contributing, not sufficient | More calls raise exposure, but a single account with normal usage can still be disabled, as issue #626 shows. The pool is the differentiator. |
| The account was hacked or the token leaked | Unlikely | The local store is `0600`, the token refresh succeeds, and the disable is specific to the generation endpoint. A compromised token would not explain the pattern across 27 accounts. |

The common mistake is to treat the problem as a payload-filter bug. Payload filters explain some 429s. They do not explain an account-level TOS disable that survives a minimal request.

## 9. Recommendations

The recommendations are ordered by impact. The first group addresses the cause. The later groups reduce secondary signals.

### 9.1 Operational: stop the pool and stop the probes

1. **Retire the pool.** Keep one Google account per human, with an absolute maximum of two or three for legitimate separation such as work and personal. Disable or delete the other accounts from the store. Do not rotate across accounts to work around quota.
2. **Treat TOS-blocked accounts as dead.** Do not send another request from them, do not probe them, and do not use "clear limits" to put them back into rotation. Submit one appeal per account and wait. Continued traffic from a disabled account risks widening enforcement.
3. **Complete verification challenges in a normal browser, on the same device and network, then wait.** Do not use the plugin's one-word ping probe as a substitute. Do not run verify-all across the pool. Wait at least 24 to 48 hours after the challenge before resuming normal use, even if a ping returns 200.
4. **Separate accounts by machine and network path if they must coexist.** Never run 27 accounts from one IP. If the accounts are not legitimately separate humans, they should not be in one pool.
5. **Do not experiment with primary or paid accounts you cannot lose.** Use a dedicated account for any third-party client testing.

Expected effect: this removes the dominant signal. It will not undo an existing TOS disable, but it stops new challenges and reduces the chance of widening enforcement to linked accounts.

### 9.2 Code: harden the failure paths

These changes reduce the chance that a single rejection turns into a retry storm. They do not make the client supported, and they do not replace the operational changes above.

**P0: stop on risk signals, do not rotate.**

- On the first `VALIDATION_REQUIRED`, `TOS_VIOLATION`, or `CODE_ASSIST_ELIGIBILITY` response, return a terminal error to the caller. Do not select another account, do not retry the same account, and do not fall back to another header style.
- Remove the automatic clear-on-ping behavior in `verifyAccountAccess`. A successful ping should record "endpoint reachable", not "account verified". Only an explicit human confirmation should clear the flag.
- Remove verify-all, or require an explicit per-account confirmation and enforce a long cooldown between probes.
- Keep the TOS bench permanent. Do not let `clearLimits` silently re-enable a TOS-blocked account without an explicit appeal outcome and a new OAuth login.

**P1: make session and signature state account-aware.**

- Include a stable account identifier in `buildSignatureSessionKey`. The key should be `session : model : project : conversation : account`.
- Clear the signature cache for a conversation when the selected account changes. Never send account A's thinking signature under account B's token.
- Derive the wire `sessionId` from the account-aware key, or generate a fresh wire session on rotation. Do not reuse one deterministic UUID across identities.

**P1: reduce request amplification.**

- Lower `DEFAULT_MAX_REQUEST_ATTEMPTS` from 120 to 3 or 5.
- Lower `DEFAULT_MAX_BARE_CAPACITY_429S` from 24 to 2 or 3.
- Disable `free_tier_first` by default; it drains the free pool before paid capacity. Reconsider `free_account_first`; it warms every free account into rotation, which spreads traffic across many identities.
- Set a non-zero `request_jitter_max_ms` default, for example 500 to 1,500 ms.
- Set a non-zero `max_requests_per_account_per_hour` default, for example 20 to 50, and enforce it as a hard stop rather than a soft preference.
- Back off on the first 429 before switching accounts. Do not switch on the first rate limit by default.

**P2: reduce background traffic.**

- Sweep only the active account, or a small healthy subset. Skip disabled, parked, TOS-blocked, verification-flagged, and license-benched accounts.
- Increase `quota_refresh_interval_minutes` to 60 or make the sweep manual.
- Do not sweep 27 accounts on every discovery cycle; even one pass per hour is 54 control-plane calls.

**P2: remove scripted and artificial payload shapes.**

- Remove the `Warmup request for thinking signature.` request, or make it opt-in. Use the first real request to obtain a signature.
- Avoid `_placeholder` schemas by ensuring every tool has a real parameter schema.
- Make `Parameter schema:` injection and the `CRITICAL TOOL USAGE INSTRUCTIONS:` block opt-in, not default.
- Do not inject `toolConfig.mode = "VALIDATED"` unless a specific model requires it.

### 9.3 Prompt and protocol hygiene

These changes reduce non-native signals. They are secondary to the pool and retry fixes.

- **Do not send the global 88 KB `AGENTS.md` to Antigravity.** Use a compact, provider-neutral system prompt for these sessions. Move workspace rules into project-scoped files, on-demand skills, or a short summary. A native Antigravity prompt is about 25 KB and has a coherent structure; the current prompt is larger and describes a different product.
- **Strip OpenCode identifiers from every part of the payload**, not only `systemInstruction`: `opencode`, `OpenCode`, `tools.opencode`, `opencode_*` tool names, `~/.config/opencode`, `opencode.jsonc`, plugin and skill names. The current sanitizer covers six patterns and leaves the rest.
- **Make the identity coherent.** Do not prepend "You are Antigravity" and then append a manual about OpenCode. Either send a provider-neutral coding-agent prompt or do not claim the Antigravity identity.
- **Consider envelope fidelity only as a secondary measure.** Matching native `requestId`, `sessionId`, `labels`, and tool shapes reduces obvious structural divergence, but it is also mimicry. It does not change the account-pool signal and may be characterized as evasion. Do not rely on it.
- **Do not use VPNs, IP rotation, or synthetic device identities to evade enforcement.** Those techniques increase risk and are exactly what abuse systems are designed to catch.

### 9.4 Durable alternative

The only durable fix is to stop using the Antigravity product login from a third-party client:

- Use a Gemini API key from AI Studio for OpenCode.
- Use Vertex AI for production or higher-volume work.
- If Antigravity is required, use the official Antigravity client, not this plugin.

The appeal flow reported in issue #626 recommends a Vertex or AI Studio API key for third-party coding agents. That is the supported path. It also decouples the coding client from the consumer product account, so a client-side experiment cannot disable a paid Google account.

### 9.5 What not to do

- Do not add more accounts to replace the disabled ones. That deepens the pool pattern.
- Do not rotate on `TOS_VIOLATION`, `VALIDATION_REQUIRED`, or `CODE_ASSIST_ELIGIBILITY`. Rotation is what turns one rejection into a burst.
- Do not automate browser verification or use the ping probe as proof.
- Do not use VPN or IP rotation to hide the pool.
- Do not share refresh tokens, account stores, or session caches between machines.
- Do not ignore a challenge and keep retrying. The retry is the signal.

## 10. Conclusion

The plugin is an unofficial third-party client that authenticates with the first-party Antigravity OAuth application and mimics the Hub User-Agent. That design can pass some payload filters, but it cannot change what Google sees at the account level.

The evidence points to three layers:

1. **Root cause: the account pool.** 27 accounts, 24 recorded as added in 8 minutes, all used within 48 hours, all under one project and one client instance. This is the dominant signal.
2. **Amplifier: retry and probe behavior.** A 120-attempt budget, no jitter, no per-account cap, free-first draining, and a ping that re-enables challenged accounts. This turns a rejection into a sustained burst.
3. **Secondary: payload hygiene.** The sanitizer covers a narrow set of system-instruction patterns. The prompt, tools, and envelope still look like OpenCode, not Antigravity.

The TOS disables, including the two Pro accounts, are consistent with Google's policy enforcement, not with a fixable payload bug. Issue #626 shows that even a minimal request from a third-party client can receive `TOS_VIOLATION`, while the rest of the Google account remains healthy. Paid status does not exempt an account.

The practical conclusion is uncomfortable but clear: stop pooling Antigravity product logins. Use one account per human, or move third-party client traffic to AI Studio or Vertex AI. If the pool continues, further verification challenges and TOS disables are likely, regardless of how much the plugin sanitizes.

## Appendix A: Code references

| Area | File and lines | What it shows |
| --- | --- | --- |
| Plugin session id | `src/plugin/request.ts:83` | One process-wide `PLUGIN_SESSION_ID` |
| Signature key | `src/plugin/request.ts:89-103` | Key contains session, model, project, conversation; no account |
| Wire session id | `src/plugin/request.ts:734-740` | Deterministic UUID derived from the account-agnostic key |
| Identity injection | `src/plugin/request.ts:805-838` | Five-line Antigravity identity prepended to the incoming prompt |
| Sanitizer | `src/plugin/request.ts:897-942` | Six pattern families, `systemInstruction` only |
| Wrapping and wire id | `src/plugin/request.ts:1733-1753` | `requestType`, `userAgent`, `requestId`, `sessionId` |
| Warmup | `src/plugin/request.ts:1802-1844` | Scripted `Warmup request for thinking signature.` |
| OAuth client | `src/constants.ts:4-25` | First-party client id, secret, scopes, localhost redirect |
| Endpoint | `src/constants.ts:32-37` | `daily-cloudcode-pa.googleapis.com` only |
| Default project | `src/constants.ts:53` | `rising-fact-p41fc` fallback; runtime store uses `aicode-consumers` |
| Claude hardening | `src/constants.ts:193-213` | `CRITICAL TOOL USAGE`, `Parameter schema:`, `_placeholder` |
| Antigravity identity | `src/constants.ts:281-287` | Five-line identity block |
| Account cap | `src/plugin.ts:72` | Interactive login caps at 10 accounts |
| Attempt budget | `src/plugin.ts:1346-1361` | 120 total attempts, 24 bare 429s |
| TOS handling | `src/plugin.ts:2888-2915` | Permanent bench on `TOS_VIOLATION` |
| Verification probe | `src/plugin.ts:462-572` | `ping` with `maxOutputTokens: 1` |
| Verify-all | `src/plugin.ts:3551-3684` | Probes every account or every flagged account |
| TOS detection | `src/plugin/accounts.ts:196-213` | `TOS_VIOLATION` reason and message fallback |
| Selection | `src/plugin/accounts.ts:992-1019` | Free-first, hybrid, soft request cap |
| Verification exclusion | `src/plugin/accounts.ts:1166` | Flagged accounts excluded from selection |
| Probe re-enable | `src/plugin/account-management.ts:219-269` | Ping success clears flag and re-enables |
| Quota sweep | `src/plugin/quota.ts:332-393` | Every enabled account, two workers, jitter |
| Config defaults | `src/plugin/config/schema.ts:281-434` | Hybrid, free-first, no jitter, no cap; 15-minute cache TTL, hourly automatic discovery gate |
| Discovery sweep | `src/v2.ts:183-199` | Sweep on model discovery, shared cache |
| Enforcement model | `docs/ARCHITECTURE.md:201-223` | The project's own TOS, license, verification matrix |
| Abuse warning | `docs/TROUBLESHOOTING.md:207-223` | "Using this plugin may increase the chance of triggering automated abuse/rate-limit protections" |

## Appendix B: Risk matrix

| Severity | Finding | Confidence | Evidence |
| --- | --- | --- | --- |
| P0 | 27-account pool, 24 added in 8 minutes, all used in 48 hours | High | Account store metadata |
| P0 | Retry amplification, 120 attempts per request, no jitter, no cap | High | Code defaults, 2026-11-15 incident comment, issue #621 |
| P0 | Unsupported third-party client on the product login; TOS can hit a minimal request | High | Issue #626, appeal guidance |
| P1 | Account-agnostic session id and signature cache replayed across accounts | Medium-high | `buildSignatureSessionKey`, signature store |
| P1 | Prompt hybrid and narrow sanitizer coverage | High for non-native shape; medium for enforcement | Sanitizer scope, 88 KB `AGENTS.md`, native capture |
| P1 | Envelope divergences: `requestId`, `sessionId`, `labels`, tool shape | Medium | Native capture vs plugin code |
| P1 | Verification probes re-enable accounts without browser proof | High for behavior; medium for escalation | `verifyAccountAccess`, incident log, issue #335 |
| P2 | Scripted thinking warmup request | Medium | `buildThinkingWarmupBody` |
| P2 | Periodic quota sweeps across all enabled accounts | Medium | `quota.ts`, `v2.ts` |
| P2 | Plaintext refresh tokens and sensitive incident logs | High | Account store, incident log |

## Appendix C: External references

- Issue #335, `403 PERMISSION_DENIED` / `VALIDATION_REQUIRED`: https://github.com/NoeFabris/opencode-antigravity-auth/issues/335
- Issue #621, `tools.opencode.session_move` payload filter and TOS escalation: https://github.com/NoeFabris/opencode-antigravity-auth/issues/621
- Issue #622, bare `RESOURCE_EXHAUSTED` on the OpenCode V2 prompt signature: https://github.com/NoeFabris/opencode-antigravity-auth/issues/622
- Issue #626, account-level `TOS_VIOLATION` on a minimal request: https://github.com/NoeFabris/opencode-antigravity-auth/issues/626
- Issue #629, TOS misreported as quota exhaustion: https://github.com/NoeFabris/opencode-antigravity-auth/issues/629
- Native client capture notes: https://github.com/lbjlaq/Antigravity-Manager/blob/main/docs/JEIKL_ANTIGRAVITY_CLIENT_CAPTURE.md
- Native protocol alignment audit: https://github.com/lbjlaq/Antigravity-Manager/blob/main/docs/HAR_NATIVE_PROTOCOL_ALIGNMENT_AND_BUG_AUDIT.md

The native capture documents are third-party reverse-engineering notes, not official Google documentation. They are used here only to compare observable request shapes.



