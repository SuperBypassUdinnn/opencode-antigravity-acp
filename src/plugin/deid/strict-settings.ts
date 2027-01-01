// Purpose: Pure strict-mode deid settings resolution: default media extension list, built-in exfil tool names, source resolution, strict posture summary, and list normalization.
// Data & Logic Flow: exports immutable default lists and pure helpers with no I/O; consumed by the config registry, shim policy layer, hooks provisioning, activation, doctor, startup, and v2.
// Key Components: DEFAULT_STRICT_MEDIA_EXTENSIONS, BUILTIN_EXFIL_TOOL_NAMES, StrictMediaSource, StrictPosture, resolveStrictMediaList, buildStrictPosture, normalizeStringList

export const DEFAULT_STRICT_MEDIA_EXTENSIONS: readonly string[] = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "heic",
  "so",
  "dylib",
  "dll",
  "exe",
  "bin",
  "wasm",
  "pdf",
  "zip",
  "7z",
  "gz",
  "tar",
]

// Built-in exfil tool names: OpenCode-style aliases plus agy 1.6.x native
// network/search tool names (verified against the agy 1.6.x binary strings and
// the native tool capture in docs/analysis: search_web, read_url_content).
export const BUILTIN_EXFIL_TOOL_NAMES: readonly string[] = [
  "web_search",
  "web_fetch",
  "browser_open",
  "search_web",
  "read_url_content",
  "read_url",
  "open_url",
]

export type StrictMediaSource = "default" | "setting" | "off"

export interface StrictPosture {
  denyRulesArmed: boolean
  mediaListSource: StrictMediaSource
  mediaExtensionCount: number
  inboundScan: "active" | "off"
}

export function resolveStrictMediaList(
  configured: readonly string[],
): { list: readonly string[]; source: StrictMediaSource } {
  if (configured.length === 0) {
    return { list: [], source: "off" }
  }
  const matchesDefault =
    configured.length === DEFAULT_STRICT_MEDIA_EXTENSIONS.length &&
    configured.every((item, index) => item === DEFAULT_STRICT_MEDIA_EXTENSIONS[index])
  if (matchesDefault) {
    return { list: DEFAULT_STRICT_MEDIA_EXTENSIONS, source: "default" }
  }
  return { list: configured, source: "setting" }
}

export function buildStrictPosture(configured: readonly string[], armed: boolean): StrictPosture {
  const resolved = resolveStrictMediaList(configured)
  return {
    denyRulesArmed: armed,
    mediaListSource: resolved.source,
    mediaExtensionCount: resolved.list.length,
    inboundScan: armed ? "active" : "off",
  }
}

export function normalizeStringList(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const normalized = raw.trim().toLowerCase().replace(/^\.+/, "")
    if (normalized.length === 0 || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}
