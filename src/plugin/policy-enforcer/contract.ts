// Purpose: Shared policy-enforcer contract: state schema/validation, optional external protected-root/claim rules, and the PreToolUse evaluator.
// Data & Logic Flow: PolicyEnforcerState is written per gemini root by the plugin; evaluatePreToolUse enforces Mode A invoke_subagent/run_command guards, then optional external protected-root main-tree guards and foreign live claim guards (fail-open when unmapped or missing external data).
// Key Components: POLICY_ENFORCER_PLUGIN_NAME, POLICY_ENFORCER_STATE_VERSION, PolicyEnforcerState, ExternalPolicyRules, ClaimRegistrySnapshot, arePolicyEnforcerState, areExternalPolicyRules, normalizeClaimRegistry, externalPolicySessionShort, FILE_WRITE_TOOL_NAMES, evaluatePreToolUse.

import { isAbsolute, join, relative, resolve } from "node:path"

export const POLICY_ENFORCER_PLUGIN_NAME = "policy-enforcer"
export const POLICY_ENFORCER_STATE_VERSION = 1
export const EXTERNAL_POLICY_RULES_FILENAME = "external-rules.json"
const DEFAULT_CLAIM_TTL_MS = 60 * 60 * 1000
const NATIVE_SUBAGENT_TOOL_NAME = "invoke_subagent"
const NATIVE_SUBAGENT_GUARD_CONFIG_KEY = "acp_native_subagent_guard"
const NATIVE_SUBAGENT_ALLOWLIST_CONFIG_KEY = "acp_native_subagent_allowlist"
const SUBAGENT_REMEDIATION_CALL =
  'call_mcp_tool(ServerName="opencode-tools", ToolName="subagent", Arguments={ agent, description, prompt, sessionID? })'
const NATIVE_RUN_COMMAND_TOOL_NAME = "run_command"
const NATIVE_SHELL_GUARD_CONFIG_KEY = "acp_native_shell_guard"
const NATIVE_SHELL_ALLOWLIST_CONFIG_KEY = "acp_native_shell_allowlist"
const NATIVE_SHELL_BRIDGE_CALL =
  'call_mcp_tool(ServerName="opencode-tools", ToolName="shell", Arguments={ command, description, workdir?, timeout? })'

export const FILE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "replace_file_content",
  "write_to_file",
])

export interface PolicyConversationState {
  readonly openCodeSessionID?: string
  readonly allowNativeInvokeSubagent?: boolean
  readonly allowNativeRunCommand?: boolean
}

export interface PolicyEnforcerState {
  readonly v: typeof POLICY_ENFORCER_STATE_VERSION
  readonly updatedAt: string
  readonly subagentBridged: boolean
  readonly guardEnabled: boolean
  readonly shellBridged?: boolean
  readonly shellGuardEnabled?: boolean
  readonly externalRulesPath?: string
  readonly conversations: Readonly<Record<string, PolicyConversationState>>
}

export interface ExternalPolicyRules {
  readonly protectedRoots?: readonly string[]
  readonly claimRegistryPath?: string
  readonly claimTtlMs?: number
  readonly sessionRoots?: Readonly<Record<string, string>>
}

interface ClaimEntry {
  readonly s: string
  readonly t: number
  readonly r?: string
}

export interface ClaimRegistrySnapshot {
  readonly version: 1
  readonly claims: Readonly<Record<string, readonly ClaimEntry[]>>
}

export type PolicyPreToolUseDecision =
  | { readonly decision: "deny"; readonly reason: string }
  | { readonly overwrite: Record<string, unknown> }

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string"
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean"
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
}

/**
 * Structural validation for the plugin-written state file. Any mismatch
 * fails open in the hook: the caller logs the corrupt state and returns {}.
 */
export function arePolicyEnforcerState(value: unknown): value is PolicyEnforcerState {
  if (!isPlainRecord(value)) return false
  if (value.v !== POLICY_ENFORCER_STATE_VERSION) return false
  if (typeof value.updatedAt !== "string") return false
  if (typeof value.subagentBridged !== "boolean") return false
  if (typeof value.guardEnabled !== "boolean") return false
  if (!isPlainRecord(value.conversations)) return false
  if (!isOptionalBoolean(value.shellBridged)) return false
  if (!isOptionalBoolean(value.shellGuardEnabled)) return false
  if (!isOptionalString(value.externalRulesPath)) return false
  for (const entry of Object.values(value.conversations)) {
    if (!isPlainRecord(entry)) return false
    if (!isOptionalString(entry.openCodeSessionID)) return false
    if (!isOptionalBoolean(entry.allowNativeInvokeSubagent)) return false
    if (!isOptionalBoolean(entry.allowNativeRunCommand)) return false
  }
  return true
}

/** Structural validation for the optional external policy rules file. */
export function areExternalPolicyRules(value: unknown): value is ExternalPolicyRules {
  if (!isPlainRecord(value)) return false
  if (!isOptionalStringArray(value.protectedRoots)) return false
  if (!isOptionalString(value.claimRegistryPath)) return false
  if (value.claimTtlMs !== undefined && (typeof value.claimTtlMs !== "number" || !Number.isFinite(value.claimTtlMs) || value.claimTtlMs <= 0)) {
    return false
  }
  if (value.sessionRoots !== undefined) {
    if (!isPlainRecord(value.sessionRoots)) return false
    for (const entry of Object.values(value.sessionRoots)) {
      if (typeof entry !== "string") return false
    }
  }
  return true
}

/** Normalize a read-only claim registry snapshot; invalid entries are skipped. */
export function normalizeClaimRegistry(value: unknown): ClaimRegistrySnapshot | undefined {
  if (!isPlainRecord(value) || !isPlainRecord(value.claims)) return undefined
  const claims: Record<string, ClaimEntry[]> = {}
  for (const [path, list] of Object.entries(value.claims)) {
    if (!Array.isArray(list)) continue
    const kept: ClaimEntry[] = []
    for (const entry of list) {
      if (!isPlainRecord(entry)) continue
      if (typeof entry.s !== "string" || entry.s.length === 0 || typeof entry.t !== "number" || !Number.isFinite(entry.t)) {
        continue
      }
      const root = typeof entry.r === "string" && entry.r.length > 0 ? entry.r : undefined
      kept.push(root === undefined ? { s: entry.s, t: entry.t } : { s: entry.s, t: entry.t, r: root })
    }
    if (kept.length > 0) claims[path] = kept
  }
  return { version: 1, claims }
}

function stableHash(input: string): number {
  let h = 0
  for (let i = 0; i < input.length; i += 1) {
    h = (h * 31 + input.charCodeAt(i)) | 0
  }
  return h
}

/** Deterministic 8-char worktree directory name matching worktree-session conventions. */
export function externalPolicySessionShort(sessionID: string): string {
  const stripped = sessionID.startsWith("ses_") ? sessionID.slice(4) : sessionID
  const alnum = stripped.replace(/[^a-zA-Z0-9]/g, "")
  return (alnum.length >= 4 ? alnum.slice(0, 8) : `s${Math.abs(stableHash(sessionID)) % 100000000}`).toLowerCase()
}

function expandHome(rawPath: string, homeDir: string | undefined): string {
  if (homeDir === undefined || homeDir.length === 0) return rawPath
  if (rawPath === "~") return homeDir
  if (rawPath.startsWith("~/")) return join(homeDir, rawPath.slice(2))
  if (rawPath === "$HOME") return homeDir
  if (rawPath.startsWith("$HOME/")) return join(homeDir, rawPath.slice(6))
  return rawPath
}

function isWithinDir(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function normalizeProtectedRoot(root: string, homeDir: string | undefined): string | undefined {
  const trimmed = root.trim()
  if (trimmed.length === 0) return undefined
  const expanded = expandHome(trimmed, homeDir)
  if (!isAbsolute(expanded)) return undefined
  return resolve(expanded)
}

function resolveTargetPath(rawPath: string, homeDir: string | undefined, cwd: string | undefined): string | undefined {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return undefined
  const expanded = expandHome(trimmed, homeDir)
  if (isAbsolute(expanded)) return resolve(expanded)
  if (cwd !== undefined && cwd.length > 0) return resolve(cwd, expanded)
  return undefined
}

function extractToolTargetPath(toolInput: unknown): string | undefined {
  if (!isPlainRecord(toolInput)) return undefined
  for (const key of ["Path", "path", "TargetFile", "filePath", "file_path"]) {
    const value = toolInput[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

function extractCommandLine(toolInput: unknown): string | undefined {
  if (!isPlainRecord(toolInput)) return undefined
  for (const key of ["CommandLine", "command"]) {
    const value = toolInput[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

const SHELL_WRITE_INDICATORS: readonly RegExp[] = [
  />>/,
  /(?<![&=<>-])>(?![=><>])/,
  /\btee\b/,
  /\bsed\s+-i\b/,
  /<<-?/,
  /\b(?:cp|mv|rm|ln|touch|mkdir|truncate|install)\b/,
  /\bopen\s*\([^)]*['"][wax+]/,
  /\bwrite(?:File|FileSync|_text|_bytes)\b/,
]

function hasShellWriteIndicator(command: string): boolean {
  const cleaned = command.replace(/\b[12]?>\s*\/dev\/null\b/g, "")
  return SHELL_WRITE_INDICATORS.some((re) => re.test(cleaned))
}

function rootForms(root: string, homeDir: string | undefined): string[] {
  const forms = new Set<string>([root])
  if (homeDir !== undefined && homeDir.length > 0) {
    const cleanHome = homeDir.replace(/\/+$/, "")
    if (root.startsWith(`${cleanHome}/`)) {
      const rel = root.slice(cleanHome.length + 1)
      forms.add(`~/${rel}`)
      forms.add(`$HOME/${rel}`)
    }
  }
  return [...forms]
}

function consumeShellPath(command: string, start: number): string {
  let end = start
  while (end < command.length && /[A-Za-z0-9._\-/~$]/.test(command[end] ?? "")) end += 1
  return command.slice(start, end)
}

function protectedRootForShellWrite(
  command: string,
  protectedRoots: readonly string[],
  homeDir: string | undefined,
): { root: string; path: string } | undefined {
  for (const root of protectedRoots) {
    const worktreesDir = join(root, ".worktrees")
    for (const form of rootForms(root, homeDir)) {
      let index = command.indexOf(form)
      while (index !== -1) {
        const after = index + form.length
        const nextChar = command[after]
        if (after < command.length && nextChar === "/") {
          const raw = form + consumeShellPath(command, after)
          const resolved = resolveTargetPath(raw, homeDir, undefined)
          if (resolved !== undefined && isWithinDir(resolved, root) && !isWithinDir(resolved, worktreesDir)) {
            return { root, path: resolved }
          }
        } else if (after === command.length || /[\s"'`;|&)]/.test(nextChar ?? "")) {
          return { root, path: root }
        }
        index = command.indexOf(form, index + 1)
      }
    }
  }
  return undefined
}

function denyProtectedRootWrite(
  root: string,
  targetPath: string,
  openCodeSessionID: string,
  sessionRoots: Readonly<Record<string, string>> | undefined,
  kind: "file" | "shell",
): PolicyPreToolUseDecision {
  const effectiveRootSession = sessionRoots?.[openCodeSessionID] ?? openCodeSessionID
  const worktreeDir = join(root, ".worktrees", externalPolicySessionShort(effectiveRootSession))
  const rel = relative(root, targetPath)
  const suggested = rel.length > 0 && !rel.startsWith("..") ? join(worktreeDir, rel) : worktreeDir
  const action = kind === "shell" ? "shell write" : "edit"
  const reason = [
    `Protected repository main-tree ${action} blocked: ${targetPath} is inside ${root} outside .worktrees/.`,
    `Use the per-session worktree path (${suggested}) or OpenCode's edit/write tool so the worktree is created and tracked automatically.`,
  ].join(" ")
  return { decision: "deny", reason }
}

function denyForeignClaim(
  targetPath: string,
  owners: readonly string[],
): PolicyPreToolUseDecision {
  const ownerList = [...new Set(owners)].join(", ")
  return {
    decision: "deny",
    reason: `File ${targetPath} holds a live session-files claim owned by another session (${ownerList}). Wait for that session to release it or ask the user before editing.`,
  }
}

function denyNativeSubagent(
  conversationId: string | undefined,
  override: PolicyConversationState | undefined,
): PolicyPreToolUseDecision {
  const target =
    override?.openCodeSessionID !== undefined
      ? `OpenCode session ${override.openCodeSessionID}`
      : conversationId !== undefined
        ? `conversation ${conversationId}`
        : "this conversation"
  const reason = [
    `Native ${NATIVE_SUBAGENT_TOOL_NAME} is disabled while OpenCode's subagent tool is bridged in Mode A.`,
    `Use ${SUBAGENT_REMEDIATION_CALL} instead.`,
    `To permit native ${NATIVE_SUBAGENT_TOOL_NAME} for ${target}, add its OpenCode session id to ${NATIVE_SUBAGENT_ALLOWLIST_CONFIG_KEY} (guard toggle: ${NATIVE_SUBAGENT_GUARD_CONFIG_KEY}).`,
  ].join(" ")
  return { decision: "deny", reason }
}

function denyNativeRunCommand(
  conversationId: string | undefined,
  override: PolicyConversationState | undefined,
): PolicyPreToolUseDecision {
  const target =
    override?.openCodeSessionID !== undefined
      ? `OpenCode session ${override.openCodeSessionID}`
      : conversationId !== undefined
        ? `conversation ${conversationId}`
        : "this conversation"
  const reason = [
    `Native ${NATIVE_RUN_COMMAND_TOOL_NAME} is disabled while OpenCode's shell tool is bridged in Mode A.`,
    `Use ${NATIVE_SHELL_BRIDGE_CALL} instead so commands appear in OpenCode's Shell tab and can be interrupted individually.`,
    `To permit native ${NATIVE_RUN_COMMAND_TOOL_NAME} for ${target}, add its OpenCode session id to ${NATIVE_SHELL_ALLOWLIST_CONFIG_KEY} (guard toggle: ${NATIVE_SHELL_GUARD_CONFIG_KEY}).`,
  ].join(" ")
  return { decision: "deny", reason }
}

/**
 * Evaluate the shared policy-enforcer rules against one PreToolUse call.
 * Rules run in deterministic order:
 * 1. Mode A native invoke_subagent guard (active only when guardEnabled and
 *    subagentBridged are both true; explicit per-conversation allow wins).
 * 2. Mode A native run_command guard (active only when shellGuardEnabled and
 *    shellBridged are both true; explicit per-conversation allow wins).
 * 3. External protected-root main-tree guard (blocks file writes/edits and
 *    shell writes targeting a protected root outside .worktrees/, independent
 *    of Mode A shell guard; fails open when conversationId is unmapped).
 * 4. External foreign live claim guard (blocks file writes/edits to paths
 *    claimed by another live session family, including .worktrees/<other>).
 */
export function evaluatePreToolUse(input: {
  readonly state: PolicyEnforcerState
  readonly toolName: string | undefined
  readonly conversationId: string | undefined
  readonly toolInput?: unknown
  readonly homeDir?: string
  readonly cwd?: string
  readonly externalRules?: ExternalPolicyRules
  readonly claimRegistry?: ClaimRegistrySnapshot
  readonly nowMs?: number
}): PolicyPreToolUseDecision | undefined {
  const { state, toolName, conversationId, toolInput, homeDir, cwd, externalRules, claimRegistry } = input
  const override =
    conversationId !== undefined ? state.conversations[conversationId] : undefined
  if (toolName === NATIVE_SUBAGENT_TOOL_NAME) {
    if (state.guardEnabled && state.subagentBridged && override?.allowNativeInvokeSubagent !== true) {
      return denyNativeSubagent(conversationId, override)
    }
    return undefined
  }
  if (toolName === NATIVE_RUN_COMMAND_TOOL_NAME) {
    if (state.shellGuardEnabled === true && state.shellBridged === true && override?.allowNativeRunCommand !== true) {
      return denyNativeRunCommand(conversationId, override)
    }
    const openCodeSessionID = override?.openCodeSessionID
    if (openCodeSessionID !== undefined && externalRules?.protectedRoots !== undefined) {
      const roots = externalRules.protectedRoots
        .map((root) => normalizeProtectedRoot(root, homeDir))
        .filter((root): root is string => root !== undefined)
      const command = extractCommandLine(toolInput)
      if (roots.length > 0 && command !== undefined && hasShellWriteIndicator(command)) {
        const hit = protectedRootForShellWrite(command, roots, homeDir)
        if (hit !== undefined) {
          return denyProtectedRootWrite(hit.root, hit.path, openCodeSessionID, externalRules.sessionRoots, "shell")
        }
      }
    }
    return undefined
  }
  if (toolName !== undefined && FILE_WRITE_TOOL_NAMES.has(toolName)) {
    const openCodeSessionID = override?.openCodeSessionID
    if (openCodeSessionID === undefined) return undefined
    const rawTarget = extractToolTargetPath(toolInput)
    if (rawTarget === undefined) return undefined
    const targetPath = resolveTargetPath(rawTarget, homeDir, cwd)
    if (targetPath === undefined) return undefined

    if (externalRules?.protectedRoots !== undefined) {
      const roots = externalRules.protectedRoots
        .map((root) => normalizeProtectedRoot(root, homeDir))
        .filter((root): root is string => root !== undefined)
      for (const root of roots) {
        if (isWithinDir(targetPath, root) && !isWithinDir(targetPath, join(root, ".worktrees"))) {
          return denyProtectedRootWrite(root, targetPath, openCodeSessionID, externalRules.sessionRoots, "file")
        }
      }
    }

    if (claimRegistry !== undefined) {
      const entries = claimRegistry.claims[targetPath]
      if (entries !== undefined && entries.length > 0) {
        const nowMs = input.nowMs ?? Date.now()
        const ttlMs = externalRules?.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS
        const myRoot = externalRules?.sessionRoots?.[openCodeSessionID] ?? openCodeSessionID
        const foreignOwners = entries
          .filter((entry) => nowMs - entry.t <= ttlMs)
          .filter((entry) => {
            if (entry.s === openCodeSessionID) return false
            const entryRoot = entry.r ?? externalRules?.sessionRoots?.[entry.s] ?? entry.s
            return entryRoot !== myRoot
          })
          .map((entry) => entry.s)
        if (foreignOwners.length > 0) {
          return denyForeignClaim(targetPath, foreignOwners)
        }
      }
    }
  }
  return undefined
}
