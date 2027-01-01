// Purpose: V1 allowlist matcher, named preset expansion, and non-overridable hard denylist for opencode-tools exposure.
// Data & Logic Flow: expandAllowlistTokens expands preset:* entries, trims, drops empties, and deduplicates deterministically; isHardDenylisted blocks core built-in and loop tools regardless of allowlist; isToolAllowlisted and filterExposedTools apply empty-list fail-closed semantics, denylist immunity, namespace:* wildcards, and exact id/unambiguous-name matching.
// Key Components: HARD_DENYLIST, ALLOWLIST_PRESETS, ExposeToolDescriptor, expandAllowlistTokens, isHardDenylisted, isToolAllowlisted, filterExposedTools

export const HARD_DENYLIST: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "patch",
  "grep",
  "glob",
  "question",
  "todowrite",
  "execute",
  "file_diff",
  "cancel",
])

const CODING_PRESET: readonly string[] = [
  "subagent",
  "shell",
  "worktree:*",
  "session-files:*",
  "skill",
  "mcp-profiles:*",
  "lsp",
  "effort_set",
  "automation:*",
]

const GUI_PRESET: readonly string[] = [
  "desktop:*",
  "screenshot:*",
  "operator:*",
]

export const ALLOWLIST_PRESETS: Readonly<Record<string, readonly string[]>> = {
  "preset:coding": CODING_PRESET,
  "preset:gui": GUI_PRESET,
  "preset:v1": [...new Set([...CODING_PRESET, ...GUI_PRESET])],
}

export interface ExposeToolDescriptor {
  readonly id: string
  readonly name: string
  readonly namespace?: string
}

const WILDCARD_SUFFIX = ":*"

export function expandAllowlistTokens(tokens: readonly string[]): string[] {
  const seen = new Set<string>()
  const expanded: string[] = []
  for (const raw of tokens) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    const preset = Object.hasOwn(ALLOWLIST_PRESETS, trimmed)
      ? ALLOWLIST_PRESETS[trimmed]
      : undefined
    const entries = preset ?? [trimmed]
    for (const entry of entries) {
      if (seen.has(entry)) continue
      seen.add(entry)
      expanded.push(entry)
    }
  }
  return expanded
}

export function isHardDenylisted(tool: Pick<ExposeToolDescriptor, "id" | "name">): boolean {
  return HARD_DENYLIST.has(tool.id) || HARD_DENYLIST.has(tool.name)
}

function matchesExpandedTokens(
  tool: ExposeToolDescriptor,
  expandedTokens: readonly string[],
  allowNameMatch: boolean,
): boolean {
  for (const token of expandedTokens) {
    if (token.endsWith(WILDCARD_SUFFIX)) {
      const namespace = token.slice(0, -WILDCARD_SUFFIX.length)
      if (namespace.length > 0 && tool.namespace === namespace) return true
      continue
    }
    if (tool.id === token) return true
    if (allowNameMatch && tool.name === token) return true
  }
  return false
}

export function isToolAllowlisted(
  tool: ExposeToolDescriptor,
  tokens: readonly string[],
): boolean {
  const expanded = expandAllowlistTokens(tokens)
  if (expanded.length === 0) return false
  if (isHardDenylisted(tool)) return false
  return matchesExpandedTokens(tool, expanded, true)
}

export function filterExposedTools<T extends ExposeToolDescriptor>(
  tools: readonly T[],
  tokens: readonly string[],
): T[] {
  const expanded = expandAllowlistTokens(tokens)
  if (expanded.length === 0) return []
  const nameCounts = new Map<string, number>()
  for (const tool of tools) {
    nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1)
  }
  return tools.filter((tool) => {
    if (isHardDenylisted(tool)) return false
    const nameIsUnambiguous = nameCounts.get(tool.name) === 1
    return matchesExpandedTokens(tool, expanded, nameIsUnambiguous)
  })
}
