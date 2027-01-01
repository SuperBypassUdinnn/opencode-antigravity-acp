// Purpose: Provision the agy hooks-adapter plugin bundle under a persistent gemini root, and resolve the shim path and gemini root for activation.
// Data & Logic Flow: resolveShimJsPath walks import.meta.url ancestors to the nearest package.json and asserts dist/src/plugin/deid/shim.js exists; resolveGeminiRoot selects explicitGeminiDir or <profileHome>/.gemini for the managed scope and rejects isolated/inherit; deidAdapterPaths and shimStatePath compute the shared bundle/data/heartbeat/state paths; provisionHooksBundle creates config/plugins/deid-adapter/ and dataDir at mode 0700, writes plugin.json and hooks.json with platform-aware quoted baked paths (timeout 25), and returns the plugin dir and heartbeat path.
// Key Components: resolveShimJsPath, resolveGeminiRoot, deidAdapterPaths, shimStatePath, provisionHooksBundle, DeidActivationError

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { managedGeminiDir } from "../config/schema"
import { DeidActivationError } from "./engine-host"
import { normalizeStringList } from "./strict-settings"
export { DeidActivationError }

const PLUGIN_DIR_NAME = "deid-adapter"
const SHIM_REL = join("dist", "src", "plugin", "deid", "shim.js")

export function resolveShimJsPath(fromUrl: string): string {
  let dir = dirname(fileURLToPath(fromUrl))
  let pkgRoot: string | null = null
  for (;;) {
    if (existsSync(join(dir, "package.json"))) {
      pkgRoot = dir
      break
    }
    const parent = dirname(dir)
    if (parent === dir) {
      break
    }
    dir = parent
  }
  if (pkgRoot === null) {
    throw new DeidActivationError(
      `deid activation failed: no package.json found walking up from ${dirname(fileURLToPath(fromUrl))}; run npm run build`,
    )
  }
  const shimJsPath = join(pkgRoot, SHIM_REL)
  if (!existsSync(shimJsPath)) {
    throw new DeidActivationError(
      `deid activation failed: shim not found at ${shimJsPath}; run npm run build`,
    )
  }
  return shimJsPath
}

export function resolveGeminiRoot(opts: {
  explicitGeminiDir: string
  mcpScope: string
  profileHome?: string
  isBuiltin?: boolean
}): string {
  if (opts.explicitGeminiDir !== "") {
    return opts.explicitGeminiDir
  }
  if (opts.mcpScope === "managed") {
    return managedGeminiDir()
  }
  const trimmedProfileHome =
    typeof opts.profileHome === "string" ? opts.profileHome.trim() : ""
  if (opts.mcpScope === "inherit" && opts.isBuiltin === false && trimmedProfileHome.length > 0) {
    return join(trimmedProfileHome, ".gemini")
  }
  throw new DeidActivationError(
    `deid activation failed: mcp scope "${opts.mcpScope}" cannot guarantee a persistent gemini root in phase 1; use acp_mcp_scope "managed" or set acp_gemini_dir`,
  )
}

export function shimStatePath(dataDir: string): string {
  return join(dataDir, "shim-state.jsonl")
}

/**
 * The deid-adapter sub-paths under a persistent gemini root, computed in one
 * place so the doctor's read-only probes and activation mirror provisioning's
 * layout exactly (plugin bundle at <root>/config/plugins/deid-adapter, shim
 * state and heartbeat under <root>/antigravity-cli/plugin_data/deid-adapter/).
 * No writes.
 */
export function deidAdapterPaths(geminiRoot: string): {
  pluginDir: string
  dataDir: string
  heartbeatPath: string
  statePath: string
} {
  const dataDir = join(geminiRoot, "antigravity-cli", "plugin_data", PLUGIN_DIR_NAME)
  return {
    pluginDir: join(geminiRoot, "config", "plugins", PLUGIN_DIR_NAME),
    dataDir,
    heartbeatPath: join(dataDir, "heartbeat.jsonl"),
    statePath: shimStatePath(dataDir),
  }
}

const PLUGIN_JSON = JSON.stringify({ name: PLUGIN_DIR_NAME }, null, 2) + "\n"

function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    // cmd.exe argument quoting: double-quote the argument, doubling embedded
    // backslashes before a quote and guarding trailing backslashes so they
    // cannot escape the closing quote.
    const escaped = value
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, '$1$1')
    return `"${escaped}"`
  }
  // POSIX: single-quote escaping, 100% backwards-compatible on Linux & macOS.
  return `'${value.replace(/'/g, "'\\''")}'`
}

function formatDenyCsv(values: readonly string[], label: string): string {
  const csv = normalizeStringList(values).join(",")
  if (csv.includes("'")) {
    throw new DeidActivationError(
      `deid activation failed: ${label} must not contain single quotes`,
    )
  }
  return csv
}

function envVar(key: string, value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    // cmd.exe does not accept POSIX inline VAR="val" node ... . Use
    // set "KEY=value" so spaces are protected by the outer quotes; escape
    // embedded quotes and guard trailing backslashes before the closing quote.
    const escaped = value.replace(/"/g, '\\"').replace(/(\\+)$/, '$1$1')
    return `set "${key}=${escaped}"`
  }
  return `${key}=${shellQuote(value, platform)}`
}

function hooksJson(input: {
  vaultPath: string
  statePath: string
  heartbeatPath: string
  shimJsPath: string
  mediaExtensions: readonly string[]
  denyTools: readonly string[]
  strict: boolean
  platform: NodeJS.Platform
}): string {
  const { vaultPath, statePath, heartbeatPath, shimJsPath, mediaExtensions, denyTools, strict, platform } = input
  const mediaDenyCsv = formatDenyCsv(mediaExtensions, "mediaExtensions")
  const denyToolsCsv = formatDenyCsv(denyTools, "denyTools")
  const envVars: [string, string][] = [
    ["DEID_VAULT_PATH", vaultPath],
    ["DEID_SHIM_STATE", statePath],
    ["DEID_SHIM_HEARTBEAT", heartbeatPath],
  ]
  // Partial mode leaves the deny policy env unset so the shim layer stays off.
  // Strict mode always sets both keys (even empty) so the built-in exfil deny
  // stays armed when media deny is disabled.
  if (strict || mediaDenyCsv.length > 0 || denyToolsCsv.length > 0) {
    envVars.push(["DEID_MEDIA_DENY", mediaDenyCsv], ["DEID_DENY_TOOLS", denyToolsCsv])
  }
  const assign = envVars.map(([key, value]) => envVar(key, value, platform))
  const envPrefix = platform === "win32" ? assign.join(" && ") : assign.join(" ")
  const shimArg = shellQuote(shimJsPath, platform)
  const pre = platform === "win32" ? `${envPrefix} && node ${shimArg} pre` : `${envPrefix} node ${shimArg} pre`
  const post = platform === "win32" ? `${envPrefix} && node ${shimArg} post` : `${envPrefix} node ${shimArg} post`
  return JSON.stringify(
    {
      [PLUGIN_DIR_NAME]: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: pre, timeout: 25 }] }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: post, timeout: 25 }] }],
      },
    },
    null,
    2,
  ) + "\n"
}

export function provisionHooksBundle(input: {
  geminiRoot: string
  shimJsPath: string
  vaultPath: string
  dataDir: string
  mediaExtensions: readonly string[]
  denyTools: readonly string[]
  strict?: boolean
  /** Shell quoting platform for the baked hook command (defaults to process.platform). */
  platform?: NodeJS.Platform
}): { pluginDir: string; heartbeatPath: string } {
  const { geminiRoot, shimJsPath, vaultPath, dataDir, mediaExtensions, denyTools, strict, platform } = input
  const pluginDir = join(geminiRoot, "config", "plugins", PLUGIN_DIR_NAME)
  const statePath = shimStatePath(dataDir)
  const heartbeatPath = join(dataDir, "heartbeat.jsonl")

  const nextPluginJson = PLUGIN_JSON
  const nextHooksJson = hooksJson({
    vaultPath,
    statePath,
    heartbeatPath,
    shimJsPath,
    mediaExtensions,
    denyTools,
    strict: strict === true,
    platform: platform ?? process.platform,
  })

  mkdirSync(pluginDir, { recursive: true, mode: 0o700 })
  chmodSync(pluginDir, 0o700)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  chmodSync(dataDir, 0o700)

  const pluginJsonPath = join(pluginDir, "plugin.json")
  const hooksJsonPath = join(pluginDir, "hooks.json")

  if (!existsSync(pluginJsonPath) || readFileSync(pluginJsonPath, "utf8") !== nextPluginJson) {
    writeFileSync(pluginJsonPath, nextPluginJson, { encoding: "utf8", mode: 0o600 })
  }
  if (!existsSync(hooksJsonPath) || readFileSync(hooksJsonPath, "utf8") !== nextHooksJson) {
    writeFileSync(hooksJsonPath, nextHooksJson, { encoding: "utf8", mode: 0o600 })
  }

  return { pluginDir, heartbeatPath }
}
