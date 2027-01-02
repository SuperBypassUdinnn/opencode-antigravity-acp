import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Run after npm ci. Build, install, cache, logs, and synthetic runtime state all
// live outside the checkout; the installed consumer cannot resolve source files.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const temporary = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "antigravity-package-"))
const stage = join(temporary, "build")
const consumer = join(temporary, "consumer")
const cli = join(temporary, "cli")
const require = createRequire(import.meta.url)
const env = {
  ...process.env,
  TMPDIR: temporary,
  XDG_CONFIG_HOME: join(temporary, "config"),
  XDG_DATA_HOME: join(temporary, "data"),
  XDG_CACHE_HOME: join(temporary, "cache"),
  XDG_STATE_HOME: join(temporary, "state"),
  OPENCODE_CONFIG_DIR: join(temporary, "config", "opencode"),
  npm_config_cache: join(temporary, "npm-cache"),
  npm_config_update_notifier: "false",
}

function run(command, args, cwd = temporary, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...env, ...extraEnv },
    encoding: "utf8",
    timeout: 5 * 60_000,
    maxBuffer: 10 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal}):\n${result.error?.message ?? ""}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`)
  }
  return result.stdout
}

try {
  mkdirSync(stage)
  mkdirSync(consumer)
  mkdirSync(cli)
  for (const entry of ["src", "script", "index.ts", "index.js", "tui.js", "package.json", "tsconfig.json", "tsconfig.build.json", "README.md", "LICENSE"]) {
    cpSync(join(root, entry), join(stage, entry), { recursive: true })
  }
  symlinkSync(realpathSync(join(root, "node_modules")), join(stage, "node_modules"), "dir")
  console.log(run("npm", ["run", "build"], stage).trim())

  // npm >= 11 returns an object keyed by package name; npm 10 returns an array.
  const packOutput = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temporary], stage))
  const packed = Array.isArray(packOutput) ? packOutput[0] : Object.values(packOutput)[0]
  const files = new Set(packed.files.map((file) => file.path))
  for (const entry of ["index.js", "tui.js", "dist/src/tui.js", "dist/index.js", "dist/index.d.ts"]) {
    assert(files.has(entry), `npm archive is missing ${entry}`)
  }
  assert(![...files].some((file) => file.startsWith("node_modules/") || file.startsWith("src/")), "npm archive contains development files")
  console.log(`PASS npm archive: ${packed.filename} (${packed.entryCount} files)`)

  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "antigravity-package-consumer", private: true, type: "module" }))
  const nodeTypesVersion = require("@types/node/package.json").version
  // @ai-sdk/provider's declarations import JSONSchema7 from the untyped
  // "json-schema" package; the consumer check compiles with skipLibCheck
  // disabled, so the sandbox needs its type stubs.
  console.log(run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", join(temporary, packed.filename), `@types/node@${nodeTypesVersion}`, "@types/json-schema"], consumer).trim())
  const installed = join(consumer, "node_modules", packed.name)
  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"))
  assert(!manifest.peerDependencies?.typescript, "Published plugin must not require consumers to install TypeScript")
  assert(!existsSync(join(consumer, "node_modules", "typescript")), "Runtime consumer unexpectedly installed TypeScript")

  writeFileSync(join(consumer, "runtime.mjs"), `
import assert from "node:assert/strict"
import plugin, { AntigravityV2Plugin } from ${JSON.stringify(packed.name)}
import directoryPlugin from "./node_modules/${packed.name}/index.js"
import tui, { AntigravityTuiPlugin } from "${packed.name}/tui"
assert.equal(plugin.id, "opencode-antigravity-provider")
assert.equal(plugin, AntigravityV2Plugin)
assert.equal(typeof plugin.setup, "function")
assert.equal("server" in plugin, false)
assert.equal(tui.id, "opencode-antigravity-provider")
assert.equal(tui, AntigravityTuiPlugin)
assert.equal(typeof tui.setup, "function")
assert.equal(directoryPlugin, plugin)
console.log("PASS Node ESM import: ACP default/named plugin, TUI subpath, and root loader shim")
`)
  console.log(run(process.execPath, ["runtime.mjs"], consumer).trim())

  writeFileSync(join(consumer, "consumer.mts"), `
import plugin, { AntigravityV2Plugin } from ${JSON.stringify(packed.name)}
import tui, { AntigravityTuiPlugin } from "${packed.name}/tui"
import type { Plugin as OpenCodePlugin } from "@opencode/plugin"
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui"
type Assert<T extends true> = T
type IsAny<T> = 0 extends (1 & T) ? true : false
type PluginIdIsString = Assert<typeof plugin.id extends string ? true : false>
type SetupContextIsTyped = Assert<IsAny<Parameters<typeof plugin.setup>[0]> extends false ? true : false>
type SetupResultIsTyped = Assert<IsAny<Awaited<ReturnType<typeof plugin.setup>>> extends false ? true : false>
type TuiSetupContextIsTyped = Assert<IsAny<Parameters<typeof tui.setup>[0]> extends false ? true : false>
const pluginDefinition: OpenCodePlugin.Plugin = plugin
const namedPlugin: typeof AntigravityV2Plugin = AntigravityV2Plugin
const tuiDefinition: TuiPlugin.Definition = tui
const namedTui: typeof AntigravityTuiPlugin = AntigravityTuiPlugin
void pluginDefinition
void namedPlugin
void tuiDefinition
void namedTui
`)
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: ["node"],
    },
    files: ["consumer.mts"],
  }))
  // Release the compiler's memory before starting the CLI runtime cases.
  const declarationCheck = join(temporary, "check-declarations.cjs")
  const declarations = packed.files.filter((file) => file.path.endsWith(".d.ts")).map((file) => join(installed, file.path))
  writeFileSync(declarationCheck, `
const ts = require(${JSON.stringify(require.resolve("typescript"))})
const { join } = require("node:path")
const consumer = ${JSON.stringify(consumer)}
const declarations = ${JSON.stringify(declarations)}
const config = ts.readConfigFile(join(consumer, "tsconfig.json"), ts.sys.readFile)
if (config.error) throw new Error("Consumer tsconfig must be readable")
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, consumer)
const program = ts.createProgram([...parsed.fileNames, ...declarations], parsed.options)
const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
// Only these known upstream issues are exempt: extensionless imports in the
// legacy SDK entrypoint, V2's AI provider missing json-schema declarations, and
// optional TUI peer packages absent from a runtime-only consumer install.
const optionalTuiPeers = ["@opencode/theme/tui", "@opentui/core", "@opentui/solid", "solid-js", "solid-js/store"]
const tuiContext = join(consumer, "node_modules", "@opencode", "plugin", "dist", "tui")
const knownUpstreamIssue = (diagnostic) => {
  const file = diagnostic.file?.fileName
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\\n")
  return (diagnostic.code === 2835 && file === join(consumer, "node_modules", "@opencode-ai", "plugin", "dist", "index.d.ts"))
    || (diagnostic.code === 7016 && file === join(consumer, "node_modules", "@opencode", "plugin", "node_modules", "@ai-sdk", "provider", "dist", "index.d.ts")
      && message.includes("module 'json-schema'"))
    || (diagnostic.code === 2307 && file !== undefined && file.startsWith(tuiContext)
      && optionalTuiPeers.some((moduleName) => message.includes("Cannot find module '" + moduleName + "'")))
}
const failures = diagnostics.filter((diagnostic) => !knownUpstreamIssue(diagnostic))
if (failures.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(failures, {
  getCanonicalFileName: (file) => file,
  getCurrentDirectory: () => consumer,
  getNewLine: () => "\\n",
}))
console.log("PASS NodeNext package declarations and consumer: " + declarations.length + " declarations; typed ACP plugin and TUI (" + diagnostics.length + " known upstream diagnostics excluded)")
`)
  console.log(run(process.execPath, [declarationCheck], consumer).trim())

  let binary = process.env.OPENCODE_BIN
  let requested = ""
  if (!binary) {
    // Resolve the newest published CLI so CI verifies the packaged plugin
    // against the current OpenCode release, not a frozen version. Set
    // OPENCODE_CLI_VERSION to pin one (semver) for reproducible runs.
    requested = process.env.OPENCODE_CLI_VERSION?.trim() || run("npm", ["view", "@opencode/cli", "version"], cli).trim()
    assert.match(requested, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/, `Resolved OpenCode CLI version is not semver: ${requested}`)
    console.log(`OpenCode CLI runtime: ${requested}`)
    writeFileSync(join(cli, "package.json"), JSON.stringify({ name: "antigravity-cli-runtime", private: true }))
    console.log(run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", `@opencode/cli@${requested}`], cli).trim())
    // The package postinstall creates this executable even when npm did not
    // create a .bin link before the executable existed.
    const cliPackage = join(cli, "node_modules", "@opencode", "cli")
    const cliManifest = JSON.parse(readFileSync(join(cliPackage, "package.json"), "utf8"))
    assert.equal(cliManifest.version, requested)
    run(process.execPath, [join(cliPackage, "postinstall.mjs")], cli)
    const entry = typeof cliManifest.bin === "string" ? cliManifest.bin : cliManifest.bin?.opencode
    assert(entry, "@opencode/cli is missing its opencode executable")
    binary = resolve(cliPackage, entry)
  } else {
    binary = resolve(binary)
  }
  const versionLine = run(binary, ["--version"]).trim()
  if (requested) {
    const expected = requested.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    assert.match(versionLine, new RegExp(`^(?:opencode\\s+)?v?${expected}$`), `Packaging coverage requires the actual OpenCode ${requested} runtime`)
  } else {
    assert.match(versionLine, /^(?:opencode\s+)?v?\d+\.\d+\.\d+/, "OPENCODE_BIN must resolve to a real opencode executable")
  }
  console.log(run(process.execPath, [join(root, "script", "test-opencode-package.mjs"), installed], consumer, {
    OPENCODE_BIN: binary,
  }).trim())
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  if (process.env.KEEP_OPENCODE_PACKAGE_FIXTURE) console.log(`Packaging evidence: ${temporary}`)
  else rmSync(temporary, { recursive: true, force: true })
}
