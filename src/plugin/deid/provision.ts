// Purpose: Provision the agy hooks-adapter plugin bundle under a persistent gemini root, and resolve the shim path and gemini root for activation.
// Data & Logic Flow: resolveShimJsPath walks import.meta.url ancestors to the nearest package.json and asserts dist/src/plugin/deid/shim.js exists; resolveGeminiRoot selects explicitGeminiDir or <profileHome>/.gemini for the managed scope and rejects isolated/inherit; provisionHooksBundle creates config/plugins/deid-adapter/ and dataDir at mode 0700, writes plugin.json and hooks.json with single-quoted baked paths (timeout 25), and returns the plugin dir and heartbeat path.
// Key Components: resolveShimJsPath, resolveGeminiRoot, provisionHooksBundle, DeidActivationError

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { managedGeminiDir } from "../config/schema"
import { DeidActivationError } from "./engine-host"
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
}): string {
  if (opts.explicitGeminiDir !== "") {
    return opts.explicitGeminiDir
  }
  if (opts.mcpScope === "managed") {
    return managedGeminiDir()
  }
  throw new DeidActivationError(
    `deid activation failed: mcp scope "${opts.mcpScope}" cannot guarantee a persistent gemini root in phase 1; use acp_mcp_scope "managed" or set acp_gemini_dir`,
  )
}

/**
 * The deid-adapter sub-paths under a persistent gemini root, computed in one
 * place so the doctor's read-only probes mirror activation's layout exactly
 * (plugin bundle at <root>/config/plugins/deid-adapter, heartbeat at
 * <root>/antigravity-cli/plugin_data/deid-adapter/heartbeat.jsonl). No writes.
 */
export function deidAdapterPaths(geminiRoot: string): {
  pluginDir: string
  dataDir: string
  heartbeatPath: string
} {
  const dataDir = join(geminiRoot, "antigravity-cli", "plugin_data", PLUGIN_DIR_NAME)
  return {
    pluginDir: join(geminiRoot, "config", "plugins", PLUGIN_DIR_NAME),
    dataDir,
    heartbeatPath: join(dataDir, "heartbeat.jsonl"),
  }
}

const PLUGIN_JSON = JSON.stringify({ name: PLUGIN_DIR_NAME }, null, 2) + "\n"

function hooksJson(input: {
  vaultPath: string
  statePath: string
  heartbeatPath: string
  shimJsPath: string
}): string {
  const { vaultPath, statePath, heartbeatPath, shimJsPath } = input
  const pre = `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' pre`
  const post = `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' post`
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
}): { pluginDir: string; heartbeatPath: string } {
  const { geminiRoot, shimJsPath, vaultPath, dataDir } = input
  const pluginDir = join(geminiRoot, "config", "plugins", PLUGIN_DIR_NAME)
  const statePath = join(dataDir, "shim-state.jsonl")
  const heartbeatPath = join(dataDir, "heartbeat.jsonl")

  mkdirSync(pluginDir, { recursive: true, mode: 0o700 })
  chmodSync(pluginDir, 0o700)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  chmodSync(dataDir, 0o700)

  const pluginJsonPath = join(pluginDir, "plugin.json")
  const hooksJsonPath = join(pluginDir, "hooks.json")
  const nextPluginJson = PLUGIN_JSON
  const nextHooksJson = hooksJson({ vaultPath, statePath, heartbeatPath, shimJsPath })

  if (!existsSync(pluginJsonPath) || readFileSync(pluginJsonPath, "utf8") !== nextPluginJson) {
    writeFileSync(pluginJsonPath, nextPluginJson, { encoding: "utf8", mode: 0o600 })
  }
  if (!existsSync(hooksJsonPath) || readFileSync(hooksJsonPath, "utf8") !== nextHooksJson) {
    writeFileSync(hooksJsonPath, nextHooksJson, { encoding: "utf8", mode: 0o600 })
  }

  return { pluginDir, heartbeatPath }
}
