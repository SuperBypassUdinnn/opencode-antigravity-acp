# Agy-Only OpenCode Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the complete agy-only `opencode-antigravity-acp` major release defined by the approved design spec, with no native inference fallback.

**Architecture:** Keep the existing `src/plugin/acp/**` core and surround it with a setting registry and v2 config, isolated profiles and health persistence, profile-aware runtime routing, auxiliary session isolation, compaction alignment, doctor and dashboard RPC, and a rewritten TUI. Remove the native provider path and obsolete modules, then rename and verify the package.

**Tech Stack:** TypeScript strict ESM, Zod 4, Vitest 4, `@opencode/plugin` host contracts, ACP fake-agy integration tests, and live agy subprocess checks.

**Spec:** `docs/superpowers/specs/2026-12-20-agy-only-implementation-design.md`

**Status:** Approved for execution on 2026-12-20; execution mode selected is subagent-driven development.

## Global Constraints

- The final package and plugin id is `opencode-antigravity-acp`; provider id `antigravity-acp`, model ids, `antigravity.json`, `/antigravity`, and alias `/ag` stay unchanged.
- v2 schema keys are `config_version`, `profiles`, `default_profile`, `max_profiles`, `acp_aux_requests`, `acp_auto_compact_override`, `agy_path`, `acp_min_version`, `acp_sandbox`, `acp_idle_ms`, `acp_permission_fallback`, `acp_auto_approve`, `acp_mcp_scope`, `acp_gemini_dir`, `acp_mcp_include`, `acp_mcp_exclude`, `acp_max_concurrent_children`, `acp_thought_level`, `acp_tool_narration`, and `debug`.
- `profiles`, `default_profile`, and `max_profiles` are user-config only. `max_profiles` defaults to 5 and accepts only integers 1 through 10; `default` is always present, uses real `$HOME`, cannot be deleted, and is not counted.
- `acp_aux_requests` is `agy` or `skip`, default `agy`. `acp_auto_compact_override` defaults to `85%`; accepted percentages are integers 50 through 95, absolute tokens must be at least `128K` (`131072`), and the upper bound is the selected model's effective window.
- Quota commands run only on demand, cache for exactly 60 seconds, and never poll in the background. Login and all profile probes run with the selected profile's HOME and sanitized environment.
- `acp_tool_narration` is `summary` (default), `full`, or `off`; it applies only when the host display-only tool-part capability is absent.
- Never log tokens, account identifiers, credential backup contents, or raw login identity. Backups are mode `0600` in a `0700` directory.
- No silent fallback to another OpenCode provider, model, or profile. Bench notices clear only through explicit `retry after review`.
- Do not publish packages, deprecate the npm package, push branches, or open pull requests during implementation. Those are release operations after the approved plan completes.
- Follow repository TypeScript conventions: no semicolons added to files that omit them, double quotes, relative imports without extensions where the file uses that convention, no `as any`, and no `@ts-ignore`.

## Review Focus

- A project config contains `profiles`, `default_profile`, or `max_profiles`: those keys must be ignored with a doctor diagnostic while valid shared project overrides still apply. Pinned by Task 3.
- An invalid absolute compaction value exceeds a newly selected model window: the turn must use the safe `85%` fallback instead of sending an out-of-range threshold or exposing a soft executor error. Pinned by Task 10.
- A dormant session mapping points at a deleted profile, while a live turn on that profile exists: deletion must block for the live activity, and only after deletion clears dormant mappings must the session bind to the current `default_profile`. Pinned by Tasks 6 and 7.
- Auxiliary title, compaction, and generate calls run for the same OpenCode session: they must have distinct persisted ACP sessions, per-function serialization separate from the primary turn, no tool execution, and local failures only. Pinned by Task 11.
- Legacy account cleanup fails during checksum, flush, or unlink: the original file must remain when still present and the backup must never be deleted automatically. Pinned by Task 4.

## Preflight Gate (before Task 1)

Run spikes S1 through S7 from the spec and record exact evidence in `~/.local/state/opencode-report/agy-only-implementation/spike-gates.md`. These probes are throwaway and merge no production code.

- [ ] **S1:** Verify fresh `HOME` credential isolation, `agy login` and `agy login --no-browser` pipe behavior, and the credential/state environment variables that must be stripped. Produce the reviewed dotfile allowlist or an empty approved list.
- [ ] **S2:** Probe which agy settings keys were verified and set each registry entry's status, `since`, channel, and applies value.
- [ ] **S3:** Measure whether `AGY_CLI_AUTO_COMPACT_OVERRIDE` moves the real compaction point, the effective agy default threshold, and a safe margin. Keep percent bounds `50` through `95` and floor `128K` unless the owner approves a change.
- [ ] **S5:** Verify package-name and plugin-id rename behavior against a real OpenCode loader and record required aliases or migration notes.
- [ ] **S6:** Verify whether an OpenCode session with history can replay into a fresh agy session on another profile.
- [ ] **S7:** Verify a method that prevents agy tools from executing side effects in auxiliary sessions.
- [ ] **S4:** Record that host core-auth login integration is not a release gate; the dashboard subprocess login path is selected and any future core-auth integration needs a separate decision.
- [ ] If S1 cannot establish named-profile isolation, S5 blocks the rename, S6 fails replay, or S7 has no enforcement method, stop and request the owner decision required by the spec before continuing dependent tasks. If S3 shows no effect, continue with the Section 7.3 spec fallback.

---

### Task 1: Remove the native runtime path and keep an ACP-only entrypoint

**Files:**
- Rewrite: `src/v2.ts`, `index.ts`, `src/tui.ts`
- Delete: `src/antigravity/**`, `src/hooks/auto-update-checker/**`, `src/plugin.ts`, and every native module and native test under `src/plugin/**` except `src/plugin/acp/**`, `src/plugin/config/**`, and `src/plugin/logger.ts`
- Delete: native cases in `src/v2.test.ts` and `src/tui.test.ts`, then rewrite both
- Modify: `package.json` only if required for compilation during this task; keep the old name and version until Task 16

**Interfaces:**
- Consumes: existing `AntigravityV2Plugin`, `AcpTransport`, `AcpRuntime`, `createOpencodeSessionStore`, `createOpencodeToolPartGateway`, `detectToolPartAPI`, and config loader.
- Produces: `AntigravityV2Plugin` registering only provider `antigravity-acp`, ACP model hooks, ACP context hook, ACP SDK hook, tool-part capability detection, and disposal. `src/tui.ts` exports a valid `AntigravityTuiPlugin` with slash command `/antigravity` and alias `/ag` while later tasks replace its body.

- [ ] **Step 1: Rewrite the failing ACP-only tests.** Assert `AntigravityV2Plugin.setup` registers `antigravity-acp` registration, `model.request`, `context`, and ACP `sdk` hooks, and does not call `ctx.integration`, `ctx.tool.transform`, native `google` model transforms, or `ctx.aisdk.hook` for provider `google`. Assert TUI registration keeps `{ name: "antigravity", aliases: ["ag"] }`.
- [ ] **Step 2: Run** `npx vitest run src/v2.test.ts src/tui.test.ts`; expected FAIL because native setup and old TUI remain.
- [ ] **Step 3: Delete native modules and rewrite the three entry files.** Keep only ACP registration and lifecycle in `src/v2.ts`, export `AntigravityV2Plugin` from `index.ts` without the legacy server/OAuth exports, and make `src/tui.ts` a valid thin command shell that does not import removed modules. Preserve existing ACP lazy catalog and tool-part behavior.
- [ ] **Step 4: Run** `npm run typecheck`, `npx vitest run src/plugin/acp src/v2.test.ts src/tui.test.ts`, and `npm run build`; expected PASS.
- [ ] **Step 5: Commit** `refactor(plugin): remove native inference path and keep ACP entrypoint`.

### Task 2: Build the setting registry and v2 schema

**Files:**
- Create: `src/plugin/config/registry.ts`, `src/plugin/config/registry.test.ts`
- Rewrite: `src/plugin/config/schema.ts`, `src/plugin/config/schema.test.ts`, `script/build-schema.ts`
- Create: `script/build-settings-docs.ts`, generated `docs/SETTINGS.md`
- Regenerate: `assets/antigravity.schema.json`
- Modify: `src/plugin/config/index.ts`

**Interfaces:**
- Consumes: Zod 4 and the v2 key list in Global Constraints.
- Produces:
  - `type SettingKey = keyof AntigravityConfig`
  - `interface SettingDefinition { key: SettingKey; schema: z.ZodType; defaultValue: unknown; channel: "spawn-flag" | "spawn-env" | "managed-settings" | "acp-config" | "dashboard"; applies: "spawn" | "turn" | "dashboard"; status: "verified" | "candidate" | "excluded"; since?: string; scope: "user" | "both"; risk?: "normal" | "risky"; description: string; reason?: string }`
  - `export const SETTINGS: readonly SettingDefinition[]` whose `status` and `since` contain the S2-verified values; `acp_auto_approve` and `acp_permission_fallback` are `risk: "risky"` when set to their unsafe values via metadata describing the risk.
  - `export const AntigravityConfigSchema` and `export type AntigravityConfig = z.infer<typeof AntigravityConfigSchema>`.
  - `export const DEFAULT_CONFIG: AntigravityConfig` built from registry defaults. `debug` defaults false, `agy_path` `"agy"`, `acp_min_version` `"1.5.22"`, `acp_sandbox` false, `acp_idle_ms` 600000, `acp_permission_fallback` `"deny"`, `acp_auto_approve` false, `acp_mcp_scope` `"managed"`, `acp_gemini_dir` `""`, MCP arrays `[]`, `acp_max_concurrent_children` 4, `acp_thought_level` unset, `acp_tool_narration` `"summary"`, `acp_aux_requests` `"agy"`, `acp_auto_compact_override` `"85%"`, `profiles` `{}`, `default_profile` `"default"`, `max_profiles` 5, `config_version` 2.
  - `export function settingDefinition(key: string): SettingDefinition | undefined`.

- [ ] **Step 1: Write registry tests.** Assert exact key count and defaults above, profile id regex `^[a-z0-9][a-z0-9_-]{0,31}$`, rejection of `default` in `profiles`, `max_profiles` bounds `1` and `10`, compact override schema `50%` through `95%`, required user-only classification for the three profile keys, and that `docs/SETTINGS.md` and `assets/antigravity.schema.json` contain every registry key and no obsolete native key.
- [ ] **Step 2: Run** `npx vitest run src/plugin/config/registry.test.ts src/plugin/config/schema.test.ts`; expected FAIL.
- [ ] **Step 3: Implement the registry, schema, generators, and exports.** Allow optional root `$schema` metadata but exclude it from the registry. Cross-field checks for `default_profile` existence and `max_profiles` count run in the loader; the schema enforces field types and ranges. Keep `managedGeminiDir()` with its current path behavior.
- [ ] **Step 4: Run** `npm run build:schema`, generate `docs/SETTINGS.md`, then `npm run typecheck`, `npx vitest run src/plugin/config`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS. Update ACP callers for removed native config keys if type errors appear.
- [ ] **Step 5: Commit** `feat(config): replace native settings with v2 registry and schema`.

### Task 3: Implement provenance-aware v2 config loading

**Files:**
- Rewrite: `src/plugin/config/loader.ts`, create `src/plugin/config/loader.test.ts`
- Modify: `src/plugin/config/index.ts`, `src/v2.ts` and ACP callers that load config

**Interfaces:**
- Consumes: `SETTINGS`, `AntigravityConfigSchema`, `DEFAULT_CONFIG` from Task 2.
- Produces:
  - `interface ConfigDiagnostic { severity: "error" | "warning"; code: "invalid-json" | "invalid-value" | "legacy-key" | "unknown-key" | "user-only-ignored" | "invalid-profile-reference" | "profile-limit-exceeded"; key?: string; source: "user" | "project"; path: string; message: string }`
  - `interface ConfigSource { scope: "user" | "project"; path: string; exists: boolean; version?: number }`
  - `interface LoadedConfig { config: AntigravityConfig; usable: boolean; diagnostics: ConfigDiagnostic[]; provenance: Record<string, "default" | "user" | "project">; ignoredKeys: Array<{ key: string; source: "user" | "project"; path: string; reason: string }>; sources: { user: ConfigSource; project: ConfigSource } }`
  - `export function loadConfigState(directory: string, env?: NodeJS.ProcessEnv): LoadedConfig`
  - `export function loadConfig(directory: string): AntigravityConfig` returns `loadConfigState(directory).config`.
  - `export function getUserConfigPath(env?: NodeJS.ProcessEnv): string` and `export function getProjectConfigPath(directory: string): string`.

- [ ] **Step 1: Write loader tests with injected `env` and temporary directories (never mutate process HOME).** Cover user defaults and merge order, valid project shared override, user-only key in project ignored with `user-only-ignored` while another project key applies, rule-level fallback for one invalid key without dropping valid sibling keys, invalid JSON sets `usable: false` but returns defaults, unknown and legacy keys reported and ignored, missing `default_profile` or excess `profiles` diagnostics, and provenance per winning key.
- [ ] **Step 2: Run** `npx vitest run src/plugin/config/loader.test.ts`; expected FAIL.
- [ ] **Step 3: Implement per-key parsing and source tracking.** Parse each present key against its registry schema, merge valid values in defaults then user then project order, skip user-only keys from project, validate cross-field profile references after merge, and keep `usable` false for unreadable or syntactically invalid existing files. Do not write any file in the loader.
- [ ] **Step 4: Run** `npm run typecheck`, `npx vitest run src/plugin/config`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 5: Commit** `feat(config): load v2 config with provenance and fail-soft diagnostics`.

### Task 4: Add atomic config writes, backups, and legacy account cleanup

**Files:**
- Create: `src/plugin/paths.ts`, `src/plugin/paths.test.ts`
- Create: `src/plugin/config/writer.ts`, `src/plugin/config/writer.test.ts`
- Create: `src/plugin/migration/legacy-accounts.ts`, `src/plugin/migration/legacy-accounts.test.ts`
- Modify: `src/plugin/config/index.ts`

**Interfaces:**
- Consumes: `getUserConfigPath`, `AntigravityConfigSchema`, `SETTINGS`, and `DEFAULT_CONFIG` from Tasks 2 and 3.
- Produces:
  - `interface PluginPaths { configDir: string; stateDir: string; backupsDir: string; profilesDir: string; userConfigPath: string }`
  - `export function resolvePluginPaths(env?: NodeJS.ProcessEnv, home?: string): PluginPaths` resolving state at `$XDG_STATE_HOME/opencode-antigravity-acp` or `~/.local/state/opencode-antigravity-acp`.
  - `export interface BackupInfo { path: string; sha256: string; size: number }`
  - `export async function withPluginLock<T>(lockTarget: string, fn: () => Promise<T>): Promise<T>` using `proper-lockfile` on a state-adjacent lock target so config writes, profile creation, and profile/home deletion in different plugin instances are serialized.
  - `export async function backupPrivateFile(sourcePath: string, backupDir: string, label: string, now?: Date): Promise<BackupInfo>`
  - `export async function writeUserConfig(input: { directory: string; updates: Record<string, unknown>; reason: "settings-save" | "explicit-migration"; env?: NodeJS.ProcessEnv; now?: Date }): Promise<{ path: string; backup?: BackupInfo; removedKeys: string[]; preservedUnknownKeys: string[]; config: AntigravityConfig }>`
  - `export type LegacyAccountsResult = { status: "absent" } | { status: "purged"; backup: BackupInfo } | { status: "preserved"; reason: string; backup?: BackupInfo }`
  - `export async function cleanupLegacyAccounts(input: { configDir: string; paths: PluginPaths; now?: Date }): Promise<LegacyAccountsResult>`
  - `export const OBSOLETE_CONFIG_KEYS: ReadonlySet<string>` containing all removed native keys.

- [ ] **Step 1: Write failing tests in temporary directories.** Writer tests: normal v2 save writes mode `0600`, atomic rewrite, preserves unknown keys, drops known obsolete keys, and creates no backup; first rewrite of v1, legacy-key, or unknown-key content creates one `0600` backup inside a `0700` backup directory with matching hash before replacing the file; invalid JSON or failed final validation leaves the original untouched. Cleanup tests: absent file is a no-op; successful copy with matching size and SHA-256 unlinks the original; failures during write, verification, or unlink preserve the original where present; backup is never deleted. Also assert no account email or token appears in result/log output.
- [ ] **Step 2: Run** `npx vitest run src/plugin/paths.test.ts src/plugin/config/writer.test.ts src/plugin/migration/legacy-accounts.test.ts`; expected FAIL.
- [ ] **Step 3: Implement paths, backup, writer, and cleanup.** Use temporary files in the target directory plus atomic rename for config, explicit `0600`/`0700` modes, and `fsync` before rename or unlink as appropriate. Wrap `writeUserConfig` and `cleanupLegacyAccounts` mutations in `withPluginLock`; add a test that two concurrent writers serialize without losing unknown keys. Use `legacy-backups/` for both config and account backups. Cleanup only runs when explicitly called by startup after config validity; this task wires no startup call.
- [ ] **Step 4: Run** the three test files and `npm run typecheck`; expected PASS.
- [ ] **Step 5: Commit** `feat(migration): add atomic config writes and verified legacy cleanup`.

### Task 5: Implement profile HOME validation, ownership, and safe dotfiles

**Files:**
- Create: `src/plugin/profiles/home.ts`, `src/plugin/profiles/home.test.ts`
- Create: `src/plugin/profiles/dotfiles.ts`, `src/plugin/profiles/dotfiles.test.ts`

**Interfaces:**
- Consumes: `PluginPaths` from Task 4 and S1 allowlist findings from the preflight gate.
- Produces:
  - `interface DotfileLinkSpec { relativePath: string; reason: string }`
  - `export const SAFE_DOTFILE_ALLOWLIST: readonly DotfileLinkSpec[]` containing only entries approved by S1, or empty when S1 approved none.
  - `export const S1_BLOCKED_ENV_VARIABLES: readonly string[]` containing the credential/state redirect variables proven by S1, always including `HOME`.
  - `export interface PreparedProfileHome { home: string; ownership: "plugin" | "user"; created: boolean }`
  - `export async function prepareNamedProfileHome(input: { profileID: string; configuredHome?: string; paths: PluginPaths; realHome: string; existingProfiles: Readonly<Record<string, { home: string }>> }): Promise<{ ok: true; value: PreparedProfileHome } | { ok: false; code: "invalid-path" | "reserved-path" | "system-path" | "symlink-path" | "duplicate-path" | "nested-path"; message: string }>`
  - `export async function inspectProfileOwnership(home: string, profileID: string): Promise<"plugin" | "user" | "invalid">`
  - `export async function removeProfileHome(home: string, profileID: string): Promise<"removed" | "retained" | "not-owned">`
  - `export async function linkProfileDotfiles(input: { profileHome: string; realHome: string; allowlist?: readonly DotfileLinkSpec[] }): Promise<{ linked: string[]; skipped: Array<{ path: string; reason: string }> }>`
  - `export function buildProfileEnvironment(input: { baseEnv: NodeJS.ProcessEnv; profileHome: string; blockedVariables?: readonly string[] }): NodeJS.ProcessEnv`

- [ ] **Step 1: Write failing home tests.** Reject `/`, the exact real HOME, ancestors of real HOME, system directories, symlinked final paths, duplicate paths, and nested profile paths. Create managed directories under `paths.profilesDir/<id>/home` with mode `0700` and `.opencode-antigravity-acp-owner.json` containing `{ version: 1, profileId }`. Accept a pre-existing custom absolute directory as `ownership: "user"` without writing a marker. `removeProfileHome` removes only a non-symlink plugin-marked directory with matching id, refuses a marker for another id, retains unowned directories, and does not delete symlink targets outside the directory.
- [ ] **Step 2: Write failing dotfile/environment tests.** Use an injected fixture allowlist to link only exact regular files/directories, skip missing sources, reject excluded credential paths, reject paths escaping via symlink, and create real intermediate directories. Assert `SAFE_DOTFILE_ALLOWLIST` contains none of the excluded paths in spec Section 6.2. Assert environment construction sets `HOME` to the profile, removes every blocked variable, retains unrelated host variables, and never falls back to real HOME.
- [ ] **Step 3: Run** `npx vitest run src/plugin/profiles/home.test.ts src/plugin/profiles/dotfiles.test.ts`; expected FAIL.
- [ ] **Step 4: Implement validation, ownership marker, safe linking, and environment construction.** Use `realpath` only for validation and never follow symlinks while removing. Do not copy file contents. If S1 approved no dotfiles, leave `SAFE_DOTFILE_ALLOWLIST` empty.
- [ ] **Step 5: Run** the two test files and `npm run typecheck`; expected PASS.
- [ ] **Step 6: Commit** `feat(profiles): validate isolated homes and link only safe dotfiles`.

### Task 6: Add persistent session bindings and profile CRUD service

**Files:**
- Create: `src/plugin/profiles/store.ts`, `src/plugin/profiles/store.test.ts`
- Create: `src/plugin/profiles/service.ts`, `src/plugin/profiles/service.test.ts`
- Modify: `src/plugin/profiles/home.ts` only if shared result types need exporting

**Interfaces:**
- Consumes: `OpencodeStorage` from `src/plugin/acp/host/opencode-session-store.ts`, Task 3 loader, Task 4 writer, and Task 5 home helpers.
- Produces:
  - `export interface SessionProfileStore { get(sessionID: string): Promise<string | undefined>; set(sessionID: string, profileID: string): Promise<void>; remove(sessionID: string): Promise<void>; bindings(): Promise<Record<string, string>>; removeProfileBindings(profileID: string): Promise<string[]> }`
  - `export function createSessionProfileStore(storage: OpencodeStorage): SessionProfileStore` storing one versioned map under `profile/session-bindings` with serialized writes.
  - `export interface ProfileInfo { id: string; home: string; builtin: boolean; ownership: "builtin" | "plugin" | "user"; currentDefault: boolean }`
  - `export interface ProfileServiceDeps { paths: PluginPaths; realHome: string; loadState: (directory: string) => LoadedConfig; writeUserConfig: (input: Parameters<typeof writeUserConfig>[0]) => Promise<Awaited<ReturnType<typeof writeUserConfig>>>; sessionBindings: SessionProfileStore; activity: { hasLiveRuntime(profileID: string): boolean; hasLiveTurn(profileID: string): boolean }; onDiagnostic?: (message: string) => void }`
  - `export class ProfileService { list(): Promise<ProfileInfo[]>; create(input: { id: string; home?: string }): Promise<ProfileInfo>; setDefault(profileID: string): Promise<void>; resolveForSession(sessionID: string): Promise<ProfileInfo>; bindSession(sessionID: string, profileID: string): Promise<{ previous?: string }>; deleteProfile(profileID: string, options: { deleteHome: boolean }): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }> }`

- [ ] **Step 1: Write failing store tests.** Verify binding persistence across store instances, missing/removed entries, serialized concurrent writes, removal of all bindings for one profile returning session ids, and malformed stored value fallback to an empty map.
- [ ] **Step 2: Write failing service tests with temporary config paths and in-memory storage.** Verify `list` includes builtin `default` plus named profiles with ownership. Verify create rejects reserved/invalid ids, cap counts named profiles only, creates managed home and writes `profiles.<id>.home` to user config only. Verify `setDefault` rejects missing ids. Verify `resolveForSession` binds current default for a new session and keeps an existing binding after the default changes. Verify `deleteProfile` rejects builtin `default`, rejects the current `default_profile`, rejects when `hasLiveRuntime` or `hasLiveTurn` is true, clears dormant bindings only after deletion, retains or removes HOME according to Task 5 ownership and `deleteHome`, and updates `default_profile` only through explicit prior `setDefault`.
- [ ] **Step 3: Run** `npx vitest run src/plugin/profiles/store.test.ts src/plugin/profiles/service.test.ts`; expected FAIL.
- [ ] **Step 4: Implement the store and service.** Wrap create/delete mutations with `withPluginLock`; call `writeUserConfig({ directory, updates, reason: "settings-save", env })`; keep config in memory only for the operation and re-read on each call. On a missing profile binding during `resolveForSession`, remove the stale binding, bind the current default, and call `onDiagnostic`.
- [ ] **Step 5: Run** the two test files and `npm run typecheck`; expected PASS.
- [ ] **Step 6: Commit** `feat(profiles): add persistent session bindings and profile lifecycle service`.

### Task 7: Route ACP requests per profile and gate profile switching with S6

**Files:**
- Modify: `src/plugin/acp/connection.ts`, `src/plugin/acp/connection.test.ts`, `src/plugin/acp/transport.ts`, `src/plugin/acp/transport.test.ts`
- Modify: `src/plugin/acp/host/opencode-session-store.ts`, `src/plugin/acp/host/opencode-session-store.test.ts` if present
- Create: `src/plugin/profiles/runtime-manager.ts`, `src/plugin/profiles/runtime-manager.test.ts`, `src/plugin/profiles/router.ts`, `src/plugin/profiles/router.test.ts`
- Modify: `src/v2.ts`, `src/v2.test.ts`

**Interfaces:**
- Consumes: Task 5 environment/home helpers, Task 6 `ProfileService`, `AcpTransport`, `AcpRuntime`, `createOpencodeSessionStore`, and S6 replay result.
- Produces:
  - `AcpTransportConfig.spawnEnv?: NodeJS.ProcessEnv`; `AcpConnectionOptions.env?: NodeJS.ProcessEnv` uses the supplied environment and adds `AGY_CLI_DISABLE_AUTO_UPDATE=true` without merging real HOME back in.
  - `createOpencodeSessionStore(storage, namespace?: string)` prefixes keys with `acp/session/<namespace>/`; default namespace is `"default"`.
  - `interface ProfileStack { transport: AcpTransport; runtime: AcpRuntime; dispose(): Promise<void> }`
  - `class ProfileRuntimeManager { getStack(profile: ProfileInfo): ProfileStack; hasLiveRuntime(profileID: string): boolean; hasLiveTurn(profileID: string): boolean; hasStoredSession(profileID: string, sessionID: string): Promise<boolean>; clearSession(sessionID: string): Promise<void>; clearProfile(profileID: string): Promise<void>; dispose(): Promise<void> }`
  - `class ProfileRequestRouter { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>; ensureDefaultConnection(): Promise<void>; resolveProfileForRequest(input: string | URL | Request, init?: RequestInit): Promise<ProfileInfo>; selectSessionProfile(sessionID: string, profileID: string): Promise<{ ok: true; previous?: string } | { ok: false; code: "replay-required" | "profile-not-found"; message: string }>; dispose(): Promise<void> }`

- [ ] **Step 1: Write failing transport/connection tests.** Assert `AcpConnection.spawn` uses injected `env` with `HOME=<profile>` and does not contain the real HOME or blocked variables; assert disable-auto-update is always set. Assert session store namespaces isolate identical session ids and preserve record round trips.
- [ ] **Step 2: Write failing manager/router tests with fake agy spawns.** Assert one lazy stack per profile, disposal clears children, global child registry limit still applies, and `ProfileRequestRouter.fetch` reads `x-opencode-session-id`, binds an unmapped session to current default, dispatches to that stack only, and leaves requests without a session header on builtin default without persisting. Assert selecting before any stored history succeeds and moves subsequent requests. Assert selecting after stored history succeeds when S6 is supported, clears old in-memory and persisted mappings for that session, and replays full contents on the new stack; when S6 is unsupported it returns `replay-required`, keeps the previous binding, and does not dispatch. Assert `hasStoredSession` does not spawn a child.
- [ ] **Step 3: Run** `npx vitest run src/plugin/acp/connection.test.ts src/plugin/acp/transport.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/profiles/router.test.ts`; expected FAIL.
- [ ] **Step 4: Implement environment injection, namespaced stores, runtime manager, and router.** Provide real `Activity` callbacks to `ProfileService` from the manager. Construct each stack with its profile-specific `spawnEnv` and `createOpencodeSessionStore(ctx.storage, profile.id)`, sharing host gateways and the global child registry. In `src/v2.ts`, replace direct `acpTransport.fetch` and global `acpTransport.getFlags()` model disabling with router dispatch; model availability depends on the presence probe only and per-profile benches are enforced at request time.
- [ ] **Step 5: Run** the listed tests, `npx vitest run src/v2.test.ts`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 6: Commit** `feat(profiles): route ACP requests through isolated profile runtimes`.

### Task 7.5: Harden ACP core with adopted patterns

**Files:**
- Modify: `src/plugin/acp/runtime.ts`, `runtime.test.ts`, `src/plugin/acp/session-map.ts`, `session-map.test.ts`, `src/plugin/acp/permission-map.ts`, `permission-map.test.ts`, `src/plugin/acp/connection.ts`, `connection.test.ts`, `src/plugin/acp/synthesizer.ts`, `synthesizer.test.ts`, `src/plugin/acp/host/opencode-tool-part-gateway.ts` and its test, `src/plugin/acp/testing/fake-agy.ts`

**Interfaces:**
- Consumes: Task 7 profile routing and the adopted-pattern invariants in spec Section 7.1.1.
- Produces:
  - `AcpSessionMap` gains prefix-aware commit helpers so establishment paths (fork, replay, respawned load) commit only the delivered prefix; the current user message is committed only in post-prompt bookkeeping on success, and any prompt failure leaves the mapping unchanged or invalidated, never advanced.
  - `selectPermissionOption` returns only `allow_once`/`reject_once` matches; `allow_always`/`reject_always` are never selected; a decision with no single-use option resolves to cancellation.
  - While a permission request is pending for an agy session, a tool call update for that session whose normalized target (kind, name, locations, raw input, diffs) diverges from the pending request's target fails closed: the permission is answered `cancelled` and the tool part fails.
  - `AcpConnection.spawn` bounds initialize plus session creation with an abortable 60-second cap and treats a single ndjson message larger than 16 MB as a fatal protocol violation.

- [ ] **Step 1: Write failing tests** for commit-on-success (fork, replay, respawn, and failure paths, including "a failed replay turn's user message is re-sent next turn"), single-use replies, target-change rejection, and both connection caps.
- [ ] **Step 2: Run** `npx vitest run src/plugin/acp`; expected FAIL on the new cases.
- [ ] **Step 3: Implement** the four changes with no behavior change beyond the invariants.
- [ ] **Step 4: Run** `npx vitest run src/plugin/acp src/plugin/profiles src/v2.test.ts`, `npm run typecheck`, `npm run build`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 5: Commit** `fix(acp): commit sessions on success, single-use permissions, and connection caps`.

### Task 8: Persist profile benches and stop on TOS, verification, or license notices

**Files:**
- Create: `src/plugin/profiles/health.ts`, `src/plugin/profiles/health.test.ts`
- Modify: `src/plugin/acp/dialect.ts`, `src/plugin/acp/dialect.test.ts`, `src/plugin/acp/testing/fake-agy.ts`, `src/plugin/acp/runtime.ts`, `src/plugin/acp/runtime.test.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`, `src/plugin/profiles/router.ts`, their tests, and `src/v2.ts`

**Interfaces:**
- Consumes: `AcpNotice` classification, `OpencodeStorage`, `ProfileRuntimeManager`, and `ProfileService`.
- Produces:
  - Extend `AcpNotice["kind"]` with `"license_required"` and classify license rejection messages into it; leave `security_warning` non-benching.
  - `interface BenchRecord { kind: "tos_disabled" | "verification_required" | "license_required"; message: string; appealUrl?: string; recordedAt: string }`
  - `interface ProfileHealthStore { getBench(profileID: string): Promise<BenchRecord | undefined>; bench(profileID: string, record: Omit<BenchRecord, "recordedAt"> & { recordedAt?: string }): Promise<BenchRecord>; clearBench(profileID: string): Promise<void> }`
  - `export function createProfileHealthStore(storage: OpencodeStorage): ProfileHealthStore` using a versioned `profile/health` map with serialized updates.
  - `export interface ProfileHealthService { get(profileID: string): Promise<BenchRecord | undefined>; retryAfterReview(profileID: string): Promise<void> }` where retry clears the bench, disposes that profile runtime, and clears its stale session records so the next turn starts fresh.
  - `AcpRuntimeOptions.onNotice?: (notice: AcpNotice) => void` receives classified TOS, verification, license, auth, quota, and security notices after classification.

- [ ] **Step 1: Write failing fake-agy/runtime tests.** Add `license-notice` to fake-agy scenarios and tests for `classifyNoticeText`; assert TOS, verification, and license notices invoke `onNotice` and fail the turn. Assert auth/quota/security notices keep their existing non-benching behavior.
- [ ] **Step 2: Write failing health/router tests.** Assert benching persists across store instances, is checked before spawning or dispatching to a profile, throws an error containing the stored message and appeal URL, never calls another profile, and makes a second turn fail immediately even after runtime disposal. Assert `retryAfterReview` clears only after the explicit call, disposes only that profile stack, clears its stored sessions, and permits a new child after retry. Assert a notice on profile A leaves profile B usable.
- [ ] **Step 3: Run** `npx vitest run src/plugin/acp/dialect.test.ts src/plugin/acp/runtime.test.ts src/plugin/profiles/health.test.ts src/plugin/profiles/router.test.ts`; expected FAIL.
- [ ] **Step 4: Implement classification, callback, health persistence, and router guard.** Pass each profile's bench callback into its runtime stack. Store no full user prompt and no raw identity. Do not clear benches on restart, successful status, or clock passage.
- [ ] **Step 5: Run** the listed tests, `npx vitest run src/v2.test.ts`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 6: Commit** `feat(profiles): persist notice benches and clear only on retry`.

### Task 9: Add on-demand quota caching and profile-scoped agy auth commands

**Files:**
- Create: `src/plugin/profiles/command-runner.ts`, `src/plugin/profiles/command-runner.test.ts`
- Create: `src/plugin/profiles/quota.ts`, `src/plugin/profiles/quota.test.ts`
- Create: `src/plugin/profiles/auth.ts`, `src/plugin/profiles/auth.test.ts`
- Modify: `src/plugin/profiles/dotfiles.ts`, `dotfiles.test.ts` (credential-storage pin), `src/plugin/acp/connection.ts`, `connection.test.ts` (authenticate wiring lives in `AcpConnection.spawn`, shared by all connections including profile stacks)

**Interfaces:**
- Consumes: `buildProfileEnvironment` from Task 5, `agy_path`, and both profile homes.
- Produces:
  - `interface CommandRunInput { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }`
  - `interface CommandResult { code: number; stdout: string; stderr: string }`
  - `export function runCommand(input: CommandRunInput): Promise<CommandResult>` using spawn with stdin ignored and bounded output timeouts.
  - `interface QuotaBucket { label: string; window?: string; remainingPercent?: number; resetsAt?: string }`
  - `interface ParsedQuota { buckets: QuotaBucket[]; source: "structured" | "text" }`
  - `export function parseAgyUsageJson(stdout: string): { ok: true; value: ParsedQuota } | { ok: false; error: string }` parsing `command.data.groups[].buckets[]` first with `remaining_fraction`, `reset_time`, and `window`, then a defensive text fallback from top-level `response`.
  - `class QuotaService { constructor(deps: { getProfile(profileID: string): Promise<ProfileInfo>; run: typeof runCommand; agyPath: string; now?: () => number }); get(profileID: string, options?: { force?: boolean }): Promise<{ ok: true; profileID: string; quota: ParsedQuota; fetchedAt: number } | { ok: false; profileID: string; error: string; fetchedAt: number }>; invalidate(profileID?: string): void }`
  - `interface AgyAuthService { status(profileID: string): Promise<{ signedIn: boolean; message: string }>; login(profileID: string): Promise<{ ok: boolean; message: string; manualCommand?: string }> }`
  - `export function createAgyAuthService(deps: { getProfile(profileID: string): Promise<ProfileInfo>; run: typeof runCommand; agyPath: string; loginTimeoutMs?: number }): AgyAuthService`


**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- Pin `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` in the non-default-HOME profile environment only; gate the behavior on spike S8 (verified file-path token storage with a desktop keyring present). Default-HOME sessions are unchanged; update the research doc row when S8 passes.
- After `initialize`, profile connection establishment calls the official ACP `authenticate` with `methodId: "oauth-personal"` and treats benign already-authenticated errors as success; a signed-out profile surfaces the login path (Tasks 13/14) instead of a mid-turn auth failure.
- Upstream quota/permission/license errors trip the Task 8 bench/cooldown on first occurrence: fail fast, no retry loop, no automatic replay after restart. No new setting is introduced.
- Tests: env pin assertions per HOME class; authenticate success/already-authenticated/error paths; single-attempt breaker behavior.

- [ ] **Step 1: Write failing runner tests.** Assert stdin is ignored, timeout kills the child, nonzero exit returns code plus sanitized streams, and no secret is logged by the runner.
- [ ] **Step 2: Write failing quota tests with injected `run` and `now`.** Assert structured buckets parse percentages, windows, and reset stamps; structured data beats text; malformed/missing structured data falls back to text; malformed both returns an error. Assert first `get` runs `agy usage --json` once, second call within 59,999 ms uses cache, call at 60,000 ms refetches, `force` refetches, `invalidate` clears only the named or all entries, and no timer or polling function is created.
- [ ] **Step 3: Write failing auth tests.** Assert `status` runs `agy login --status` with profile HOME and returns only signed-in state plus generic message, never the raw identity output. Assert `login` runs `agy login` with profile HOME, timeout, and no stdin pipe requirement; success rechecks status; failure or timeout returns the exact manual `HOME=<quoted path> agy login --no-browser` command with a recheck message. Assert no token or raw stream is persisted.
- [ ] **Step 4: Run** the three test files; expected FAIL.
- [ ] **Step 5: Implement the runner, parser, cache, and service.** Use constant `QUOTA_CACHE_TTL_MS = 60_000`; no `setInterval`, background task, or history. Format reset values through existing local-time helpers at display time; store source timestamps or ISO strings, not pre-rendered locale text.
- [ ] **Step 6: Run** the three test files and `npm run typecheck`; expected PASS.
- [ ] **Step 7: Commit** `feat(profiles): add cached quota usage and profile auth commands`.

### Task 10: Validate compaction overrides, align windows, and reject soft failures

**Files:**
- Create: `src/plugin/compaction/override.ts`, `src/plugin/compaction/override.test.ts`
- Create: `src/plugin/compaction/alignment.ts`, `src/plugin/compaction/alignment.test.ts`
- Create: `src/plugin/compaction/soft-errors.ts`, `src/plugin/compaction/soft-errors.test.ts`
- Create: `src/plugin/acp/model-windows.ts`, `src/plugin/acp/model-windows.test.ts`
- Modify: `src/plugin/acp/model-limits.ts`, `model-limits.test.ts`, `src/plugin/profiles/runtime-manager.ts`, `router.ts`, `src/plugin/acp/runtime.ts`, `transport.ts`, `testing/fake-agy.ts`, `src/v2.ts` and their tests

**Interfaces:**
- Consumes: `acp_auto_compact_override` from Task 2, profile stack creation from Task 7, notice processing from Task 8, and S3 measurements.

**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- `usage_update` carries context occupancy (`used`, `size`), not token counters: record occupancy against the model window for alignment, attribute an update to a turn only after its `session/prompt` was written and the turn produced output, and persist verified windows under per-model storage keys. The advertised catalog window is never sourced from `usage_update` (S3).
- Bound replay/fresh-establishment prompts to a 32,000-byte budget with newest-message preservation and UTF-8-safe trimming, reserving a 16,000-character carve-out for compaction checkpoints.
- Interrupted turns preserve the usage collected so far in the final frame.
- Tests: setup-vs-turn attribution, budget trimming (newest kept, checkpoint preserved), interrupt usage preservation.

- Produces:
  - `type ParsedOverride = { kind: "percent"; percent: number } | { kind: "tokens"; tokens: number }`
  - `export function parseCompactionOverride(input: string): { ok: true; value: ParsedOverride } | { ok: false; code: "syntax" | "percent-range" | "token-floor"; message: string }` accepting integer `50%`..`95%` and positive integer token text with optional case-insensitive `K`/`M` suffix, floor `131072`.
  - `export function validateCompactionOverride(input: string, modelWindow: number): { ok: true; value: ParsedOverride; envValue: string } | { ok: false; reason: "invalid" | "above-window"; message: string }`.
  - S3-derived constants in `alignment.ts`: `AGY_DEFAULT_COMPACTION_TOKENS`, `AGY_DEFAULT_COMPACTION_MARGIN_TOKENS`, `OPENCODE_COMPACTION_RATIO`, and `OVERRIDE_CHANGES_THRESHOLD`.
  - `export function deriveCompactionPlan(input: { modelWindow: number; overrideText: string; overrideValid?: boolean; agyDefaultTokens?: number }): { envValue?: string; advertisedWindow: number; triggerTokens: number; diagnostic?: string }` guaranteeing `triggerTokens <= advertisedWindow <= modelWindow`; effective override target is the configured token or percentage of `modelWindow`; ineffective override returns no env and triggers no later than the measured agy threshold minus margin.
  - `export function detectSoftFailure(text: string): { kind: "max_message_tokens"; message: string } | undefined` backed by a versioned pattern registry including `maxMessageTokens must be positive, got 0`.
  - `ProfileRuntimeManager.getStackForModel(profile: ProfileInfo, modelId: string): Promise<ProfileStack>` chooses the model's compaction plan; if the active stack's env differs, it disposes that stack and clears its stored session records before creating a new stack with the new env.
  - `src/plugin/acp/model-windows.ts` owns ACP base context windows without native account definitions; `acpModelLimits(modelId, compactionPlan)` advertises `plan.advertisedWindow`.

- [ ] **Step 1: Write failing parser/alignment tests.** Reject missing `%` for percentages, percentages below 50 or above 95, tokens below 128K, decimals, unknown suffixes, and absolute values above the model window. Assert invalid config falls back to derived default `85%`, and an absolute override above a newly selected model window falls back to `85%` for that model. Assert no override sends env when S3 says ineffective, and alignment tests pin the exact S3 measured constants and invariants.
- [ ] **Step 2: Write failing soft-error tests.** Assert the known `maxMessageTokens must be positive, got 0` text and registry variants map to `max_message_tokens`; ordinary model text containing "maxMessageTokens" outside the pattern does not. Add a fake-agy `soft-compaction-error` scenario; assert the turn rejects as an agy/plugin error and no synthesized model text chunk carries the error string.
- [ ] **Step 3: Write failing runtime-manager tests.** With two models whose effective env values differ, assert the first model spawns with env `AGY_CLI_AUTO_COMPACT_OVERRIDE=<value>`, switching model disposes and recreates only that profile's stack with the new env, stale session records are cleared so full transcript replay occurs, and no turn runs with an out-of-window absolute threshold. Assert default model registration uses aligned `limit.context` rather than the raw window when needed.
- [ ] **Step 4: Run** `npx vitest run src/plugin/compaction src/plugin/acp/model-windows.test.ts src/plugin/acp/model-limits.test.ts src/plugin/acp/runtime.test.ts src/plugin/profiles/runtime-manager.test.ts`; expected FAIL.
- [ ] **Step 5: Implement parsers, constants from S3, plan derivation, ACP-owned model windows, env injection, stack replacement, and soft-failure interception.** Apply the compaction env only through the profile stack spawn environment, never process-wide. In `v2.ts` model registration use `deriveCompactionPlan` for each base model limit. Remove the native-definition dependency from `model-limits.ts`.
- [ ] **Step 6: Run** the listed tests, `npx vitest run src/v2.test.ts`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 7: Commit** `feat(compaction): validate overrides and align ACP context windows`.

### Task 11: Isolate auxiliary sessions per function and enforce tool-free auxiliary turns

**Files:**
- Modify: `src/plugin/acp/ports.ts`, `src/plugin/acp/host/opencode-session-store.ts`, `src/plugin/acp/runtime.ts`, `src/plugin/acp/transport.ts`, `src/plugin/acp/testing/fake-agy.ts`, and their tests
- Create: `src/plugin/acp/aux-guard.ts`, `src/plugin/acp/aux-guard.test.ts`
- Modify: `src/v2.ts`, `src/v2.test.ts`, `src/plugin/profiles/router.ts`, `src/plugin/profiles/runtime-manager.ts`

**Interfaces:**
- Consumes: S7 verified tool-free mechanism, Task 7 profile routing, Task 8 notice handling, and `acp_aux_requests` from Task 2.
- Produces:
  - Change `AcpSessionRecord` to include `keyID: string`; change `SessionStore` to `load(keyID: string)`, `save(record: AcpSessionRecord)`, `remove(keyID: string)`. `createOpencodeSessionStore(storage, namespace)` stores under `acp/session/<namespace>/<keyID>`.
  - `AcpRuntime.startTurn` uses `sessionKeyId(input.key)` for persistence, restore, commit, and its serialization queue for both primary and auxiliary keys.
  - `AcpRuntime.forgetSession(openCodeSessionID: string, scope?: "all" | AcpRequestKind): void` removes selected main/aux mappings and their applied-config tracking; default `"all"` removes primary plus all three aux keys and calls `forms.cancelAll` once.
  - `AcpTransportConfig.auxRequests: "agy" | "skip"`; for `skip`, auxiliary request kinds throw a local error before `startTurn` and spawn nothing. Primary requests are unaffected.
  - `export interface AuxiliaryToolGuard { prepare(input: { conn: AcpConnection; sessionId: string; profile: ProfileInfo }): Promise<void> }`
  - `export function createAuxiliaryToolGuard(options: { onDiagnostic: ... }): AuxiliaryToolGuard` using the exact S7-verified enforcement mechanism; if S7 found no mechanism, Task 11 is blocked before editing and the owner decision from Preflight applies.
  - `AcpRuntimeOptions.auxiliaryTools?: AuxiliaryToolGuard`; invoked after auxiliary session establishment and before `conn.prompt` for non-primary keys only.

- [ ] **Step 1: Write failing persistence/queue/transport tests.** Assert primary, title, compaction, and generate requests on one OpenCode session create four distinct agy session ids and four persisted records; same aux function reuses its own id; two concurrent calls for the same function serialize while title and generate can overlap; models and variants sent on each aux session come from that request; deleting a session removes all four records; `forgetSession(id, "title")` keeps primary/compaction/generate. Assert `auxRequests: "skip"` rejects each aux kind with a local message and zero spawns, while a primary request still runs.
- [ ] **Step 2: Write failing guard tests.** With fake agy, assert `prepare` runs only for aux keys after session establishment and before prompt; a failing prepare rejects only that aux turn and primary continues. Assert a test double guard records the target agy session id and profile id.
- [ ] **Step 3: Run** `npx vitest run src/plugin/acp/runtime.test.ts src/plugin/acp/transport.test.ts src/plugin/acp/aux-guard.test.ts src/plugin/profiles/router.test.ts`; expected FAIL.
- [ ] **Step 4: Implement keyed persistence/queues and local skip failures.** Update `ProfileRuntimeManager.clearSession` and `clearProfile` to use scoped removal. Existing tests that assumed aux requests share the primary queue or persist under only the OpenCode session id must be updated to the new contract, never removed without replacement.
- [ ] **Step 5: Implement the S7 guard and pass it into runtime stacks.** Do not use text instructions alone as enforcement. Pass profile and session data only to the guard; do not log prompt contents.
- [ ] **Step 6: Run** the listed tests, `npx vitest run src/v2.test.ts`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 7: Commit** `feat(acp): isolate auxiliary sessions and block tool execution`.

### Task 12: Build Doctor diagnostics and wire startup cleanup

**Files:**
- Create: `src/plugin/doctor.ts`, `src/plugin/doctor.test.ts`
- Create: `src/plugin/startup.ts`, `src/plugin/startup.test.ts`
- Modify: `src/v2.ts`, `src/v2.test.ts`, `src/plugin/config/index.ts`

**Interfaces:**
- Consumes: `loadConfigState` (Task 3), `cleanupLegacyAccounts` and `PluginPaths` (Task 4), `SessionProfileStore` and `ProfileService` (Task 6), `ProfileHealthStore` (Task 8), `parseCompactionOverride` (Task 10), and `detectToolPartAPI` (existing ACP host gateway).

**Remote (owner-approved 2026-12-20, spec 7.4):**
- Doctor reports the server-host agy state explicitly (resolved path, version, login status, profiles) and labels it as the server host's state, so a remote client can distinguish "agy missing on the server" from client-side issues.

- Produces:
  - `interface DoctorIncident { scope: "profile" | "config" | "runtime"; message: string; appealUrl?: string }`
  - `interface DoctorReport { agy: { path: string; version?: string; reachable: boolean; error?: string }; acp: { available: boolean; capabilities: string[]; error?: string }; activeProfile?: { id: string; home: string; ownership: "builtin" | "plugin" | "user" }; benches: Array<{ profileID: string; record: BenchRecord }>; config: { usable: boolean; diagnostics: ConfigDiagnostic[]; ignoredKeys: LoadedConfig["ignoredKeys"]; provenance: LoadedConfig["provenance"] }; migrationBackups: string[]; legacyArtifacts: string[]; legacyAccountsStatus?: LegacyAccountsResult; compaction: { configured: string; effective?: ParsedOverride; bounds: { percentMin: 50; percentMax: 95; tokenFloor: 131072 }; diagnostic?: string }; toolParts: { mode: "native" | "narration"; narration: "summary" | "full" | "off" }; staleSessionMappings: Array<{ sessionID: string; profileID: string }>; renameWarnings: string[]; incidents: DoctorIncident[] }`
  - `export function collectDoctorReport(input: { directory: string; paths: PluginPaths; realHome: string; sessionBindings: SessionProfileStore; healthStore: ProfileHealthStore; host: unknown; probeAgy: () => Promise<{ path: string; version?: string; reachable: boolean; acpAvailable: boolean; capabilities: string[]; error?: string }>; legacyAccountsStatus?: LegacyAccountsResult; now?: Date }): Promise<DoctorReport>` reads current config through `loadConfigState(directory)`, calls `probeAgy` once, derives tool-part mode from `detectToolPartAPI(host)`, scans `legacy-backups/` and the legacy artifact names in Section 5.2, and reports stale session mappings. No secret or raw identity output; incidents contain only validation reasons, paths, and URLs.
  - `export async function runStartup(input: { directory: string; env?: NodeJS.ProcessEnv; paths: PluginPaths; probe: () => Promise<{ agyVersion?: string; acpOk: boolean }>; onDiagnostic: (report: DoctorReport) => void }): Promise<{ loaded: LoadedConfig; legacyAccounts: LegacyAccountsResult }>` loads config, skips `cleanupLegacyAccounts` when `!loaded.usable`, otherwise runs cleanup and records its result, and starts the capability probe without awaiting it so startup never fails or blocks on agy; probe errors are caught and reported.
  - `export function listLegacyArtifacts(configDir: string): string[]` returning existing paths among `antigravity-accounts.json.bak`, `antigravity-signature-cache.json`, `antigravity-version-cache.json`, `antigravity-logs/`, and `antigravity-accounts.json` only when cleanup left it in place.

- [ ] **Step 1: Write failing doctor tests in temporary directories with injected probe and capability inputs.** Assert the report covers every Section 5.3 item: config diagnostics/ignored keys/provenance, invalid compaction value diagnostic, stale session mapping referencing a missing profile, benched profile incident with appeal URL, legacy backup paths, existing legacy artifacts, tool-part native vs narration mode, and that no fixture secret/token/email string appears anywhere in `JSON.stringify(report)`. Assert project legacy keys appear only as diagnostics and Doctor never writes files.
- [ ] **Step 2: Write failing startup tests.** Assert invalid JSON in the user config skips legacy account cleanup and returns `usable: false`; valid config calls cleanup once; cleanup failure is reported without throwing; the capability probe starts but a never-resolving probe does not delay `runStartup`; a rejecting probe is caught and passed to diagnostics.
- [ ] **Step 3: Run** `npx vitest run src/plugin/doctor.test.ts src/plugin/startup.test.ts`; expected FAIL.
- [ ] **Step 4: Implement Doctor collection and startup wiring.** Wire `runStartup` into `src/v2.ts` setup with `paths` from `resolvePluginPaths`, expose the doctor report to the dashboard service through a shared getter, and keep `/antigravity` usable when agy is missing or invalid. Do not repair stale mappings or legacy files during Doctor collection.
- [ ] **Step 5: Run** the two test files, `npx vitest run src/v2.test.ts`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 6: Commit** `feat(doctor): report plugin diagnostics and wire startup cleanup`.

### Task 13: Add settings service and dashboard RPC

**Files:**
- Create: `src/plugin/settings-service.ts`, `src/plugin/settings-service.test.ts`
- Create: `src/plugin/dashboard-rpc.ts`, `src/plugin/dashboard-rpc.test.ts`
- Modify: `src/v2.ts`, `src/v2.test.ts`

**Interfaces:**
- Consumes: `SETTINGS`, `DEFAULT_CONFIG`, `settingDefinition` (Task 2), `loadConfigState` (Task 3), `writeUserConfig` (Task 4), `ProfileService` (Task 6), `ProfileRequestRouter` (Task 7), `ProfileHealthStore` (Task 8), `QuotaService` and `AgyAuthService` (Task 9), `validateCompactionOverride` (Task 10), `collectDoctorReport` (Task 12), and host `ctx.rpc.register`.

**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- `profileLogin` runs the interactive flow: `agy login --no-browser` under the profile environment with bounded output capture, sign-in URL extraction, pasted-code completion, and `agy login --status` verification before the profile is committed; an uncommitted profile directory is removed on failure or cancel. The exact manual command remains the degraded fallback.

- Produces:
  - `interface SettingView { key: SettingKey; effective: unknown; defaultValue: unknown; provenance: "default" | "user" | "project"; sourcePath?: string; validation: "valid" | "invalid-fallback"; validationMessage?: string; channel: SettingDefinition["channel"]; applies: SettingDefinition["applies"]; editable: boolean; risk: "normal" | "risky"; restartPending: boolean; description: string; reason?: string; projectOverride?: { value: unknown; path: string } }`
  - `interface MigrationSummary { path: string; backup?: BackupInfo; removedKeys: string[]; preservedUnknownKeys: string[] }`
  - `class SettingsService { constructor(deps: { directory: string; env?: NodeJS.ProcessEnv; markRestartPending?: (keys: SettingKey[]) => void }); list(): Promise<{ settings: SettingView[]; diagnostics: ConfigDiagnostic[]; ignoredKeys: LoadedConfig["ignoredKeys"] }>; save(input: { updates: Record<string, unknown>; confirmRisky: boolean }): Promise<{ ok: true; value: MigrationSummary; config: AntigravityConfig } | { ok: false; code: "validation" | "confirmation-required" | "not-editable"; message: string; keys?: string[] }>; migrate(): Promise<{ ok: true; value: MigrationSummary } | { ok: false; code: "invalid-json"; message: string }> }`
  - `save` validates keys against registry and the compaction parser, rejects unknown/excluded keys and non-editable entries, requires `confirmRisky: true` when any update sets `acp_auto_approve=true` or `acp_permission_fallback="allow"` (returns `confirmation-required` naming those keys), writes user config only through `writeUserConfig`, preserves unknown keys, drops obsolete keys, and calls `markRestartPending` for changed keys whose `applies` is `"spawn"`. `migrate` performs the same rewrite with no setting change (`reason: "explicit-migration"`), refuses when the user config is invalid JSON, and never writes the project file.
  - `export const AntigravityDashboardRpc = Rpc.define({ id: "antigravity.dashboard", methods: { status: ..., profiles: ..., profileCreate: ..., profileSelect: ..., profileSetDefault: ..., profileDelete: ..., profileRetryAfterReview: ..., profileLogin: ..., profileLoginStatus: ..., quotaGet: ..., settingsList: ..., settingsSave: ..., migrate: ..., doctor: ... } })` with Zod-validated inputs/outputs for each method; outputs never include tokens, raw login identity, or backup contents.
  - `export function registerDashboardRpc(ctx: { rpc: { register(definition: typeof AntigravityDashboardRpc, handlers: RpcHandlers<typeof AntigravityDashboardRpc>): Promise<void> } }, services: { profiles: ProfileService; router: ProfileRequestRouter; health: ProfileHealthService; quota: QuotaService; auth: AgyAuthService; settings: SettingsService; doctor: () => Promise<DoctorReport> }): Promise<void>`.

- [ ] **Step 1: Write failing settings-service tests.** Verify `list` exposes all editable keys with default/user/project provenance and shows project overrides read-only; a project file containing `profiles` reports `user-only-ignored`; saving a normal v2 key writes user config only and creates no backup; saving `acp_auto_approve: true` or `acp_permission_fallback: "allow"` without confirmation fails with `confirmation-required` and writes nothing; confirmed risky save succeeds; saving an ACP key while credentials and profiles remain in config preserves profiles and unknown keys; invalid compaction text fails validation; obsolete native keys are removed from user config while unknown keys are preserved; `migrate` on legacy user config creates one backup and reports removed keys; `migrate` on invalid JSON fails without writing; `markRestartPending` receives only changed spawn-time keys.
- [ ] **Step 2: Write failing RPC tests with a fake host `rpc.register` and fake services.** Assert every method routes to its service with parsed input, `profileSelect` returns `{ ok: false, code: "replay-required" }` from the router unchanged, `settingsSave` passes confirmation through, `quotaGet` passes `force`, `doctor` returns the report, and error-shaped outputs preserve messages without secret fields.
- [ ] **Step 3: Run** `npx vitest run src/plugin/settings-service.test.ts src/plugin/dashboard-rpc.test.ts`; expected FAIL.
- [ ] **Step 4: Implement the service and RPC.** Register the RPC in `src/v2.ts` setup and unregister/no-op safely on disposal. Keep `settings-service` stateless except the provided restart-pending callback: re-read config on every call so another process's save is observed. Compaction upper-bound validation against a selected model stays in runtime/doctor, not in `save`.
- [ ] **Step 5: Run** the two test files, `npx vitest run src/v2.test.ts`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 6: Commit** `feat(dashboard): add settings service and dashboard RPC`.

### Task 14: Rewrite the `/antigravity` TUI dashboard

**Files:**
- Create: `src/tui/panels.ts`, `src/tui/panels.test.ts`
- Rewrite: `src/tui.ts`, `src/tui.test.ts`

**Interfaces:**
- Consumes: `AntigravityDashboardRpc` (Task 13) through `ctx.client.rpc`, host `ui.dialog`/`ui.toast`/`keymap.layer`, and the TUI plugin contract.

**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- The login panel drives the Task 13 interactive flow: show the extracted URL, accept the pasted code, recheck status without printing raw identity, and keep the manual command as fallback.

- Produces:
  - `export type DashboardArea = "status" | "profiles" | "quota" | "settings" | "doctor" | "migrate"`
  - `export const DASHBOARD_AREAS: ReadonlyArray<{ id: DashboardArea; label: string; description: string }>`
  - `export function formatQuotaCacheState(fetchedAt: number, now: number): { fresh: boolean; ageSeconds: number; label: string }` using the 60-second contract.
  - `export function formatSettingProvenance(view: SettingView): string` naming `default`, user path, or project path, and displaying validation/restart status without secret values.
  - `export function buildManualLoginInstructions(profileID: string, home: string): string` returning the quoted `HOME=<profile home> agy login --no-browser` command plus the recheck hint.
  - `AntigravityTuiPlugin = { id: "opencode-antigravity-acp", setup(ctx) }` registering `{ name: "antigravity", aliases: ["ag"] }`; panel actions call only dashboard RPC methods and never import native account modules.
  - Exported action functions for testability: `showDashboard`, `showStatus`, `showProfiles`, `showQuota`, `showSettings`, `showDoctor`, `showMigrate` over a narrow injected context `{ rpc; ui; location; currentSessionID?; now? }`.

- [ ] **Step 1: Write failing panel helper tests.** Assert six areas and exact labels/order, quota cache fresh at age 0 and 59 seconds and stale at 60 seconds, provenance formatting shows project path read-only and default/user origins, and manual login instructions quote paths with spaces.
- [ ] **Step 2: Write failing TUI flow tests with fake RPC and dialog responses.** Assert `/antigravity` with alias `/ag` opens the six-area menu; dashboard opens and Doctor/Settings/Migrate remain reachable when `doctor` reports agy missing/invalid; Status shows session profile, global default, runtime, login, and bench state; Profiles create/list/select/set-default/login/retry/delete send the matching RPC inputs, `replay-required` refusal is displayed and leaves selection unchanged, delete blocks on live runtime/turn responses, and owned-home deletion asks a second confirmation before calling `profileDelete({ deleteHome: true })`; risky settings save shows the concrete security consequence and writes only after confirmation, cancel writes nothing, and restart-pending is displayed; quota opens with `force: false`, refresh uses `force: true`, and an advisory switch requires confirmation and never calls selection automatically; Doctor renders diagnostics with copy-only commands and links to Settings/Migrate; Migrate requires confirmation and reports backup path, removed keys, and preserved unknown keys; login shows progress, handles failure with the manual command, and recheck calls status without printing raw identity.
- [ ] **Step 3: Run** `npx vitest run src/tui/panels.test.ts src/tui.test.ts`; expected FAIL.
- [ ] **Step 4: Implement the panels and rewrite `src/tui.ts`.** Use existing host dialogs and toasts only; render no JSX/web UI. Do not store credentials or tokens client-side. TUI plugin id is `opencode-antigravity-acp`; keep command name `antigravity` with alias `ag`.
- [ ] **Step 5: Run** the two test files, `npm run typecheck`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS.
- [ ] **Step 6: Commit** `feat(tui): replace account menu with profile dashboard`.

### Task 15: Lock tool display compatibility and add the agy-only E2E harness

**Files:**
- Create: `src/plugin/acp/tool-display.ts`, `src/plugin/acp/tool-display.test.ts`
- Create: `docs/COMPATIBILITY.md`
- Modify: `src/plugin/acp/host/opencode-tool-part-gateway.ts`, its tests, `src/plugin/acp/synthesizer.ts`, `src/plugin/acp/synthesizer.test.ts`, `src/v2.ts`, `src/v2.test.ts`
- Modify: `script/test-acp-integration.mjs`
- Create: `script/test-agy-only-e2e.ts`
- Modify: `package.json` script entry only (keep package name and dependencies until Task 16)

**Interfaces:**
- Consumes: `detectToolPartAPI`, `createOpencodeToolPartGateway`, `AcpSynthesizer.onToolObservation`, `acp_tool_narration`, profile services, `AuxiliaryToolGuard`, and compaction plan derivation.

**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- `tool-display.ts` includes a pure mapping table from agy tool names and kinds to native display names and input fields; it affects display only and never forwards OpenCode tool definitions.

**Remote (owner-approved 2026-12-20, spec 7.4):**
- `docs/COMPATIBILITY.md` gains a remote/server deployment row: what runs on the server host (provider registration, ACP children, profiles, dashboard RPC) versus the client (TUI panel), the agy-on-server-host requirement, and the S9 evidence or supported-but-unverified status.
- The E2E harness gains a remote-serve acceptance check: `opencode serve` headless plus a second client via `--server` asserting model visibility and dashboard RPC reachability; report `NOT PERFORMED` with the blocker when the environment cannot run two processes.


- Produces:
  - `export type ToolDisplayMode = { kind: "native"; gateway: AcpToolPartGateway } | { kind: "narration"; narration: "summary" | "full" | "off" }`
  - `export function selectToolDisplay(input: { capability: ToolPartCapability | undefined; gateway: AcpToolPartGateway; narration: "summary" | "full" | "off" }): ToolDisplayMode` returning native mode with narration forced off when the capability exists, otherwise narration mode; callers guard against `__proto__`/non-function capability shapes inside the existing detector.
  - `export async function runAcceptanceCheck(id: string, input: { workspace: string; env: NodeJS.ProcessEnv; agyPath: string }): Promise<{ status: "PASS" | "FAIL" | "NOT PERFORMED"; detail: string }>` in `script/test-agy-only-e2e.ts` covering acceptance criteria 1 through 13 with isolated temporary config/state/profile directories and reporting a concrete blocker for any unavailable live check. Never copy real credentials.

- [ ] **Step 1: Write failing tool-display tests.** Assert capability present returns native mode and forces text narration off even when config says `full`; capability absent returns narration mode for `summary`, `full`, and `off`; malformed capability objects are ignored; gateway reflection success suppresses narration and reflection refusal falls back to narration; synthesized tool observations never enter model text in native mode and tool events include only tool name/status/redacted metadata.
- [ ] **Step 2: Write failing `v2.ts` integration tests.** Assert setup selects native tool display when the host capability is present, narration when absent, model catalog loading stays lazy, and no native provider/auth/tool hooks are registered.
- [ ] **Step 3: Extend the live ACP integration harness and add the acceptance runner.** `script/test-acp-integration.mjs` adds numbered checks for per-profile HOME isolation, separate auxiliary session persistence with no tool execution, compaction env/limit alignment, and tool display mode reporting. `script/test-agy-only-e2e.ts` exercises the real entrypoint path with fake-agy fallback where a live agy check cannot run, prints `PASS`/`FAIL`/`NOT PERFORMED: <blocker>` per criterion, and exits nonzero only on `FAIL`.
- [ ] **Step 4: Write `docs/COMPATIBILITY.md`.** Include the provider-neutral/provider-bound/runtime-provider matrix for this plugin, which host hooks cover semantic prompt/context on ACP and which do not cover agy-executed tools, automatic native tool-part preference with narration fallback, the OpenCode version(s) measured during implementation (record actual binaries/versions tested, not guesses), upstream `anomalyco/opencode#73708` OPEN status with no release dependency, and known limits (no native provider fallback; old native sessions fail as missing provider and point to `antigravity-acp`).
- [ ] **Step 5: Run** `npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/synthesizer.test.ts src/plugin/acp/host src/v2.test.ts`, `npm run typecheck`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS. Run `npx tsx script/test-agy-only-e2e.ts` and record every PASS/FAIL/NOT PERFORMED result.
- [ ] **Step 6: Commit** `test(compat): lock tool display fallback and add agy-only acceptance checks`.

### Task 16: Rename the package and remove dead native artifacts and dependencies

**Files:**
- Modify: `package.json`, `knip.json`, `src/v2.ts`, `src/tui.ts`, `src/v2.test.ts`, `src/tui.test.ts`, `index.ts`, and any package manifest/config still using the old package id
- Delete: obsolete native build scripts and npm scripts such as `test:e2e:models` / `test:e2e:regression` and their `script/test-models.ts` / `script/test-regression.ts` files when no ACP path uses them; any remaining native-only test or docs artifact not already removed in Task 1
- Create: `src/release-invariants.test.ts`
- Modify: `package-lock.json` via `npm install` after dependency edits

**Interfaces:**
- Consumes: S5 rename findings from the preflight gate and all removed native modules from Task 1.

**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- Package identity note: the npm name `opencode-antigravity-acp` is taken by an unrelated plugin. Keep the local package/plugin id; decide a scoped publish name (for example `@<owner>/opencode-antigravity-acp`) only if publishing is ever instructed. The two plugins must not be installed together (same provider id and command surface).
- Parity checks in `release-invariants.test.ts`: a saved selection naming a collapsed exact id still resolves, and duplicate tool terminal updates collapse.
- Static fallback catalog cleanup (owner decision 2026-12-20): `ACP_STATIC_CATALOG` keeps only ids verified against the agy 1.6.0 wire/binary (adds the `gemini-helium-*` family, drops the unverified `gemini-pro-orchestrator-argon`); `release-invariants.test.ts` asserts the parity. The Orchestrator models stay visible by default: discovery parity with agy's ACP catalog is the design principle, and hiding requires a future explicit opt-in setting.

- Produces:
  - `package.json` `name` is `"opencode-antigravity-acp"` with a new major version and no publish performed in this task; `bin`/`exports`/OpenCode plugin metadata point only at the ACP V2/TUI entrypoints. Remove `src/plugin.ts`/legacy server references from `knip.json` entries.
  - V2 and TUI plugin ids are `"opencode-antigravity-acp"`; provider id stays `"antigravity-acp"`, config file stays `"antigravity.json"`, commands stay `/antigravity` and `/ag`.
  - `export const REMOVED_DEPENDENCY_NAMES` check documented in the test: remove native-only dependencies such as `@ai-sdk/google` and `@openauthjs/openauth` once `grep`/typecheck confirm no source import remains; retain any dependency still imported by config/profile/lock code (`proper-lockfile`, `xdg-basedir`, Zod, plugin host packages).
  - `src/release-invariants.test.ts` scans `src/`, `index.ts`, `package.json`, `assets/antigravity.schema.json`, and `docs/SETTINGS.md` and asserts no import of `src/plugin.ts`, `src/antigravity/`, OAuth broker/client credential literals, native provider `"google"` registration, `google_search`, account rotation/refresh modules, or obsolete native config keys, while allowing the legacy filenames `antigravity-accounts.json` only in migration/doctor code.

- [ ] **Step 1: Write the failing release-invariant test and update entrypoint identity tests.** Assert package name/version major, V2 and TUI ids, command aliases, absence of forbidden imports/literals/generated keys, and that `index.ts` exports only the ACP plugin surface without legacy OAuth/server exports or aliases.
- [ ] **Step 2: Run** `npx vitest run src/release-invariants.test.ts src/v2.test.ts src/tui.test.ts`; expected FAIL.
- [ ] **Step 3: Rename package and identifiers, delete obsolete scripts/tests/dependencies, regenerate lockfile.** Do not publish, do not deprecate the old npm package, and do not add a remote or push. Apply S5 migration notes (command/alias already preserved) and record any loader warning text for Doctor's `renameWarnings`.
- [ ] **Step 4: Run** `npm install`, `npm run build`, `npx vitest run src/release-invariants.test.ts src/v2.test.ts src/tui.test.ts`, `npm run typecheck`, and `python3 scripts/verify_pipeline.py --fast`; expected PASS. Confirm knip reports no unused files/exports/dependencies introduced by removal.
- [ ] **Step 5: Commit** `chore(release): rename package to opencode-antigravity-acp`.

### Task 17: Update documentation, regenerate artifacts, and run full acceptance

**Files:**
- Create: `docs/MIGRATION.md`
- Rewrite or update: `README.md`, `docs/ARCHITECTURE.md`, `CHANGELOG.md`, `docs/ANTIGRAVITY_API_SPEC.md` (replace native API spec with ACP-only reference or remove obsolete native sections)
- Regenerate: `docs/SETTINGS.md`, `assets/antigravity.schema.json`
- Modify: `AGENTS.md` only if module structure/commands changed (record the new plugin id, removed native modules, and updated scripts)

**Interfaces:**
- Consumes: every implemented contract, S1-S8 results, generated registry metadata, and Task 16 package identity.

**Adopts (owner-approved 2026-12-20, spec 7.1.1):**
- Acceptance adds regression coverage for the spec 7.1.1 invariants (commit-on-success mapping, single-use permission replies, occupancy attribution, bounded handoff) and documents the adopted patterns plus the S8 result; docs state the npm-name caveat.

**Remote (owner-approved 2026-12-20, spec 7.4):**
- README and MIGRATION document remote deployment: install agy on the server host, headless login through the dashboard, the per-user credential rule (no pooling across users), and the S9-verified topology.


- Produces: user-facing docs that state install under the new package name, migration from the old package, credential ownership by agy and `$HOME` scoping, profile creation/home rules, dotfile linking caveat (writes through links reach the real user file), config v2 provenance/user-only keys/backup behavior, privacy notice (no tokens/identifiers logged), legacy account cleanup and untouched OpenCode auth records, dashboard/quota/login/bench workflow, compaction override bounds and S3 effective fallback, tool display compatibility matrix link (`docs/COMPATIBILITY.md`), known upstream `#73708` status, and rollback via the old npm package. `docs/MIGRATION.md` lists manual logout commands when stale native credentials are detected and notes that old native-provider sessions fail as a missing provider and point to `antigravity-acp`.

- [ ] **Step 1: Update docs and regenerate schema/settings docs.** Run `npm run build:schema` and `npx tsx script/build-settings-docs.ts` after any registry metadata change; verify generated files contain every registry key and no obsolete key.
- [ ] **Step 2: Run the full local verification suite and save bounded logs under durable task roots.** Execute `npm run typecheck`, `npm run build`, `python3 scripts/verify_pipeline.py`, `npx vitest run`, and `npm run test:e2e:agy-only` / `npx tsx script/test-agy-only-e2e.ts` plus `node script/test-acp-integration.mjs` when the environment has `agy` and OpenCode. Report any unexecuted live criterion as `NOT PERFORMED` with the exact blocker; never mark it PASS.
- [ ] **Step 3: Verify release cleanliness.** Confirm `git status` contains only intended files, no credentials or backup artifacts are committed, no generated schema/docs drift remains, and the full acceptance list in spec Section 12 has PASS or justified `NOT PERFORMED` evidence.
- [ ] **Step 4: Request the final whole-branch `code-review` on both Standards and Spec axes and resolve blocking findings.** Re-run affected tests after fixes.
- [ ] **Step 5: Commit** `docs(release): document agy-only plugin and verify acceptance`. Do not push, publish to npm, or deprecate the old package; those remain explicit post-plan release operations requiring separate user instruction.
