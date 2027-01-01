// Purpose: Provision the agy subagent-reporter hooks bundle under a persistent gemini root (option 3b), and resolve its events journal path.
// Data & Logic Flow: subagentReporterPaths computes the bundle/data paths under the gemini root; resolveReporterJsPath walks import.meta.url ancestors to the nearest package.json and asserts dist/src/plugin/acp/host/agy-subagent-reporter.js exists; provisionSubagentReporter creates config/plugins/subagent-reporter/ and the plugin data dir at mode 0700 and writes plugin.json and hooks.json with single-quoted baked paths (timeout 25), idempotent byte-identical writes.
// Key Components: subagentReporterPaths, resolveReporterJsPath, provisionSubagentReporter

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { managedGeminiDir } from "../../config/schema"

const PLUGIN_DIR_NAME = "subagent-reporter"
const REPORTER_REL = join("dist", "src", "plugin", "acp", "host", "agy-subagent-reporter.js")

/**
 * Resolves the gemini root the reporter bundle lives under, mirroring the deid
 * activation semantics without failing: an explicit acp_gemini_dir wins, the
 * managed scope uses the managed gemini dir, and any other scope resolves to
 * undefined so the bridge degrades to ACP-only signals.
 */
export function resolveSubagentGeminiRoot(opts: {
  explicitGeminiDir: string
  mcpScope: string
  profileHome?: string
  isBuiltin?: boolean
}): string | undefined {
  if (opts.explicitGeminiDir !== "") return opts.explicitGeminiDir
  if (opts.mcpScope === "managed") return managedGeminiDir()
  const trimmedProfileHome =
    typeof opts.profileHome === "string" ? opts.profileHome.trim() : ""
  if (opts.mcpScope === "inherit" && opts.isBuiltin === false && trimmedProfileHome.length > 0) {
    return join(trimmedProfileHome, ".gemini")
  }
  return undefined
}

/** Bundle and journal paths under one gemini root; no writes. */
export function subagentReporterPaths(geminiRoot: string): {
  pluginDir: string
  dataDir: string
  eventsPath: string
} {
  const dataDir = join(geminiRoot, "antigravity-cli", "plugin_data", PLUGIN_DIR_NAME)
  return {
    pluginDir: join(geminiRoot, "config", "plugins", PLUGIN_DIR_NAME),
    dataDir,
    eventsPath: join(dataDir, "events.jsonl"),
  }
}

/** Locates the compiled reporter entry the same way the deid shim resolves its shim. */
export function resolveReporterJsPath(fromUrl: string): string | undefined {
  let dir = dirname(fileURLToPath(fromUrl))
  for (;;) {
    const candidate = join(dir, REPORTER_REL)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function hooksJson(eventsPath: string, reporterJsPath: string): string {
  const envPrefix = `AGY_SUBAGENT_EVENTS='${eventsPath}'`
  const pre = `${envPrefix} node '${reporterJsPath}' pre`
  const post = `${envPrefix} node '${reporterJsPath}' post`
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

const PLUGIN_JSON = JSON.stringify({ name: PLUGIN_DIR_NAME }, null, 2) + "\n"

/**
 * Provisions the reporter bundle under the gemini root. Idempotent: files are
 * rewritten only when their content differs. Fails closed with an Error when
 * the reporter entry is missing (run npm run build).
 */
export function provisionSubagentReporter(input: {
  geminiRoot: string
  reporterJsPath?: string
  /** Overrides the module URL the default reporter resolution walks up from (tests). */
  fromUrl?: string
}): { pluginDir: string; eventsPath: string } {
  const reporterJsPath = input.reporterJsPath ?? resolveReporterJsPath(input.fromUrl ?? import.meta.url)
  if (reporterJsPath === undefined) {
    throw new Error("subagent reporter provisioning failed: reporter entry missing; run npm run build")
  }
  const paths = subagentReporterPaths(input.geminiRoot)
  const nextHooksJson = hooksJson(paths.eventsPath, reporterJsPath)

  mkdirSync(paths.pluginDir, { recursive: true, mode: 0o700 })
  chmodSync(paths.pluginDir, 0o700)
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 })
  chmodSync(paths.dataDir, 0o700)

  const pluginJsonPath = join(paths.pluginDir, "plugin.json")
  const hooksJsonPath = join(paths.pluginDir, "hooks.json")
  if (!existsSync(pluginJsonPath) || readFileSync(pluginJsonPath, "utf8") !== PLUGIN_JSON) {
    writeFileSync(pluginJsonPath, PLUGIN_JSON, { encoding: "utf8", mode: 0o600 })
  }
  if (!existsSync(hooksJsonPath) || readFileSync(hooksJsonPath, "utf8") !== nextHooksJson) {
    writeFileSync(hooksJsonPath, nextHooksJson, { encoding: "utf8", mode: 0o600 })
  }
  return { pluginDir: paths.pluginDir, eventsPath: paths.eventsPath }
}
