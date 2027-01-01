// Purpose: Atomic dist staging build. Compiles into `<out>.staging.<pid>`,
// rewrites extensionless relative imports to explicit `.js` for published ESM,
// then atomically swaps the staging dir into `<out>`. The live `<out>` is
// never left half-built: on any failure the previous `<out>` is restored and
// the staging dir is purged.
import { execFileSync } from "node:child_process"
import { existsSync, renameSync, rmSync } from "node:fs"
import { resolve } from "node:path"

const DEFAULT_OUT = "dist"
const BUILD_TSCONFIG = "tsconfig.build.json"
const FIX_IMPORTS = "script/fix-esm-imports.mjs"

function parseOutDir(argv) {
  let out = DEFAULT_OUT
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--out") {
      const next = argv[i + 1]
      if (next === undefined) {
        throw new Error("build-atomic: --out requires a directory argument")
      }
      out = next
      i += 1
    } else if (token.startsWith("--out=")) {
      out = token.slice(6)
    } else {
      throw new Error(
        `build-atomic: unknown argument "${token}"; usage: node script/build-atomic.mjs [--out <dir>]`,
      )
    }
  }
  return resolve(out)
}

async function main() {
  const out = parseOutDir(process.argv)
  const stagingDir = `${out}.staging.${process.pid}`
  const oldDir = `${out}.old.${process.pid}`
  const cwd = resolve(".")

  const tscBin = resolve(cwd, "node_modules/.bin/tsc")
  if (!existsSync(tscBin)) {
    throw new Error("build-atomic: node_modules/.bin/tsc not found; run npm install first")
  }

  // Clean slate staging directory; never reuse a stale partial build.
  if (existsSync(stagingDir)) {
    rmSync(stagingDir, { recursive: true, force: true })
  }

  let swapped = false
  try {
    // 1. Compile into the sibling staging dir (the live <out> is untouched).
    execFileSync(tscBin, ["-p", BUILD_TSCONFIG, "--outDir", stagingDir], { cwd, stdio: "inherit" })
    // 2. Rewrite extensionless relative imports to explicit .js for published ESM.
    execFileSync("node", [resolve(cwd, FIX_IMPORTS), stagingDir], { cwd, stdio: "inherit" })

    // 3. Atomic swap: retire the previous <out>, stage the new one in, then
    // delete the retiree. <out> is never absent or half-built for observers.
    if (existsSync(out)) {
      renameSync(out, oldDir)
    }
    renameSync(stagingDir, out)
    swapped = true
    if (existsSync(oldDir)) {
      rmSync(oldDir, { recursive: true, force: true })
    }
  } catch (err) {
    // Never leave <out> half-built: if we moved it away but did not complete
    // the swap, restore it from the retiree; always purge the staging dir.
    if (existsSync(oldDir) && !existsSync(out)) {
      renameSync(oldDir, out)
    }
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true })
    }
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`build-atomic: build failed${swapped ? "; <out> already replaced" : ""}: ${message}`)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
