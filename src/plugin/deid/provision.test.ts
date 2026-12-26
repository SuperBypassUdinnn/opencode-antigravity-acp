// Purpose: Pin deid hooks-bundle provisioning: plugin.json/hooks.json output, idempotence, shim-path and gemini-root resolution errors.
// Data & Logic Flow: vitest suites provision into OS temp dirs, assert exact hooks.json commands with single-quoted baked paths, 0700 dirs, byte-identical re-provisioning, and DeidActivationError diagnostics from resolveShimJsPath/resolveGeminiRoot.
// Key Components: provisionHooksBundle, resolveShimJsPath, resolveGeminiRoot, DeidActivationError

import { describe, expect, it } from "vitest"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { DeidActivationError, provisionHooksBundle, resolveGeminiRoot, resolveShimJsPath } from "./provision"

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `opencode-deid-task6-${label}-`))
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

function writeStubShim(root: string): string {
  const shimJsPath = join(root, "stub-shim.js")
  writeFileSync(shimJsPath, "#!/usr/bin/env node\n", { mode: 0o700 })
  return shimJsPath
}

describe("provisionHooksBundle", () => {
  it("writes plugin.json and hooks.json with baked absolute paths into the gemini plugin dir (0700)", () => {
    const root = tempDir("bundle")
    const geminiRoot = join(root, "gemini")
    const dataDir = join(root, "data")
    const shimJsPath = writeStubShim(root)
    const vaultPath = join(root, "vault.json")
    writeFileSync(vaultPath, "{}")
    const statePath = join(dataDir, "shim-state.jsonl")

    const { pluginDir, heartbeatPath } = provisionHooksBundle({
      geminiRoot,
      shimJsPath,
      vaultPath,
      dataDir,
    })

    expect(pluginDir).toBe(join(geminiRoot, "config", "plugins", "deid-adapter"))
    expect(heartbeatPath).toBe(join(dataDir, "heartbeat.jsonl"))
    expect(modeOf(pluginDir)).toBe(0o700)
    expect(modeOf(dataDir)).toBe(0o700)
    expect(existsSync(join(pluginDir, "plugin.json"))).toBe(true)
    expect(JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"))).toEqual({
      name: "deid-adapter",
    })
    const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8"))
    expect(hooks).toEqual({
      "deid-adapter": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                timeout: 25,
                command: `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' pre`,
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                timeout: 25,
                command: `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' post`,
              },
            ],
          },
        ],
      },
    })
    rmSync(root, { recursive: true, force: true })
  })

  it("is idempotent: provisioning twice leaves identical files", () => {
    const root = tempDir("idem")
    const geminiRoot = join(root, "gemini")
    const dataDir = join(root, "data")
    const shimJsPath = writeStubShim(root)
    const vaultPath = join(root, "vault.json")
    writeFileSync(vaultPath, "{}")

    const input = { geminiRoot, shimJsPath, vaultPath, dataDir }
    const first = provisionHooksBundle(input)
    const pluginJson1 = readFileSync(join(first.pluginDir, "plugin.json"), "utf8")
    const hooksJson1 = readFileSync(join(first.pluginDir, "hooks.json"), "utf8")

    provisionHooksBundle(input)
    const pluginJson2 = readFileSync(join(first.pluginDir, "plugin.json"), "utf8")
    const hooksJson2 = readFileSync(join(first.pluginDir, "hooks.json"), "utf8")

    expect(pluginJson2).toBe(pluginJson1)
    expect(hooksJson2).toBe(hooksJson1)
    rmSync(root, { recursive: true, force: true })
  })
})

describe("resolveShimJsPath", () => {
  it("resolveShimJsPath throws DeidActivationError when dist/src/plugin/deid/shim.js is absent", () => {
    const fakeRoot = tempDir("pkgroot")
    writeFileSync(join(fakeRoot, "package.json"), '{"name":"fake-pkg"}')
    const fromUrl = new URL("file://" + join(fakeRoot, "src", "plugin", "deid", "x.test.ts")).href
    expect(() => resolveShimJsPath(fromUrl)).toThrow(DeidActivationError)
    rmSync(fakeRoot, { recursive: true, force: true })
  })
})

describe("resolveGeminiRoot", () => {
  it("resolveGeminiRoot rejects isolated and inherit scopes with an explicit diagnostic", () => {
    const profileHome = tempDir("home")
    for (const scope of ["isolated", "inherit"]) {
      expect(() =>
        resolveGeminiRoot({ profileHome, explicitGeminiDir: "", mcpScope: scope }),
      ).toThrow(DeidActivationError)
    }
    rmSync(profileHome, { recursive: true, force: true })
  })

  it("resolveGeminiRoot uses explicitGeminiDir for custom scopes and <profileHome>/.gemini for managed", () => {
    const profileHome = tempDir("home2")
    expect(
      resolveGeminiRoot({ profileHome, explicitGeminiDir: "/custom/gemini", mcpScope: "isolated" }),
    ).toBe("/custom/gemini")
    expect(resolveGeminiRoot({ profileHome, explicitGeminiDir: "", mcpScope: "managed" })).toBe(
      join(profileHome, ".gemini"),
    )
    rmSync(profileHome, { recursive: true, force: true })
  })
})
