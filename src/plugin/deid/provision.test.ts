// Purpose: Pin deid hooks-bundle provisioning: plugin.json/hooks.json output, idempotence, shim-path and gemini-root resolution errors.
// Data & Logic Flow: vitest suites provision into OS temp dirs, assert exact hooks.json commands with single-quoted baked paths, 0700 dirs, byte-identical re-provisioning, and DeidActivationError diagnostics from resolveShimJsPath/resolveGeminiRoot.
// Key Components: provisionHooksBundle, resolveShimJsPath, resolveGeminiRoot, DeidActivationError

import { describe, expect, it, beforeEach, afterEach } from "vitest"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { managedGeminiDir } from "../config/schema"
import { DeidActivationError, deidAdapterPaths, provisionHooksBundle, resolveGeminiRoot, resolveShimJsPath, shimStatePath } from "./provision"

let originalXdgDataHome: string | undefined

beforeEach(() => {
  originalXdgDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = tempDir("xdg")
})

afterEach(() => {
  if (originalXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME
  } else {
    process.env.XDG_DATA_HOME = originalXdgDataHome
  }
})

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
      mediaExtensions: [],
      denyTools: [],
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

    const input = {
      geminiRoot,
      shimJsPath,
      vaultPath,
      dataDir,
      mediaExtensions: [],
      denyTools: [],
    }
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

  it("hooks json bakes the strict deny env into pre and post commands", () => {
    const root = tempDir("strict-env")
    try {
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
        mediaExtensions: ["PNG", "pdf", "png"],
        denyTools: ["Danger_Tool", "mcp_secret"],
      })
      const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")) as {
        "deid-adapter": {
          PreToolUse: Array<{ hooks: Array<{ command: string }> }>
          PostToolUse: Array<{ hooks: Array<{ command: string }> }>
        }
      }
      const envPrefix = `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' DEID_MEDIA_DENY='png,pdf' DEID_DENY_TOOLS='danger_tool,mcp_secret'`
      expect(hooks["deid-adapter"].PreToolUse[0]?.hooks[0]?.command).toBe(`${envPrefix} node '${shimJsPath}' pre`)
      expect(hooks["deid-adapter"].PostToolUse[0]?.hooks[0]?.command).toBe(`${envPrefix} node '${shimJsPath}' post`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("hooks json is unchanged when provisioned twice with the same inputs", () => {
    const root = tempDir("strict-idem")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")
      const input = {
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: ["png", "jpg"],
        denyTools: ["web_custom"],
      }
      const first = provisionHooksBundle(input)
      const hooksPath = join(first.pluginDir, "hooks.json")
      const bytes1 = readFileSync(hooksPath)
      const mtime1 = statSync(hooksPath).mtimeMs
      provisionHooksBundle(input)
      const bytes2 = readFileSync(hooksPath)
      const mtime2 = statSync(hooksPath).mtimeMs
      expect(bytes2.equals(bytes1)).toBe(true)
      expect(mtime2).toBe(mtime1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("changing the media list rewrites hooks json", () => {
    const root = tempDir("strict-rewrite")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")

      const first = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: ["png"],
        denyTools: ["custom_tool"],
      })
      const hooksPath = join(first.pluginDir, "hooks.json")
      const before = readFileSync(hooksPath, "utf8")
      expect(before).toContain("DEID_MEDIA_DENY='png'")

      provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: ["png", "webp"],
        denyTools: ["custom_tool"],
      })
      const after = readFileSync(hooksPath, "utf8")
      expect(after).not.toBe(before)
      expect(after).toContain("DEID_MEDIA_DENY='png,webp'")
      expect(after).toContain("DEID_DENY_TOOLS='custom_tool'")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("deidAdapterPaths and shimStatePath agree with the provisioned shim state path", () => {
    const paths = deidAdapterPaths("/gemini")
    expect(paths.dataDir).toBe("/gemini/antigravity-cli/plugin_data/deid-adapter")
    expect(paths.statePath).toBe(shimStatePath(paths.dataDir))
    expect(paths.statePath).toBe("/gemini/antigravity-cli/plugin_data/deid-adapter/shim-state.jsonl")
  })

  it("empty lists bake empty csv values in strict mode", () => {
    const root = tempDir("strict-empty")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")

      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        strict: true,
      })
      const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")) as {
        "deid-adapter": {
          PreToolUse: Array<{ hooks: Array<{ command: string }> }>
          PostToolUse: Array<{ hooks: Array<{ command: string }> }>
        }
      }
      const pre = hooks["deid-adapter"].PreToolUse[0]?.hooks[0]?.command ?? ""
      const post = hooks["deid-adapter"].PostToolUse[0]?.hooks[0]?.command ?? ""
      expect(pre).toContain("DEID_MEDIA_DENY=''")
      expect(pre).toContain("DEID_DENY_TOOLS=''")
      expect(post).toContain("DEID_MEDIA_DENY=''")
      expect(post).toContain("DEID_DENY_TOOLS=''")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("empty lists omit deny env in partial mode", () => {
    const root = tempDir("partial-empty")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")

      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        strict: false,
      })
      const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")) as {
        "deid-adapter": {
          PreToolUse: Array<{ hooks: Array<{ command: string }> }>
          PostToolUse: Array<{ hooks: Array<{ command: string }> }>
        }
      }
      const pre = hooks["deid-adapter"].PreToolUse[0]?.hooks[0]?.command ?? ""
      const post = hooks["deid-adapter"].PostToolUse[0]?.hooks[0]?.command ?? ""
      expect(pre).not.toContain("DEID_MEDIA_DENY")
      expect(pre).not.toContain("DEID_DENY_TOOLS")
      expect(post).not.toContain("DEID_MEDIA_DENY")
      expect(post).not.toContain("DEID_DENY_TOOLS")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects single quotes in deny csv values", () => {
    const root = tempDir("strict-quote")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")

      expect(() =>
        provisionHooksBundle({
          geminiRoot,
          shimJsPath,
          vaultPath,
          dataDir,
          mediaExtensions: ["png'bad"],
          denyTools: [],
        }),
      ).toThrow(DeidActivationError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("resolveShimJsPath", () => {
  it("resolveShimJsPath throws DeidActivationError when the shim file is absent", () => {
    const fakeRoot = tempDir("pkgroot")
    writeFileSync(join(fakeRoot, "package.json"), '{"name":"fake-pkg"}')
    const fromUrl = new URL("file://" + join(fakeRoot, "src", "plugin", "deid", "x.test.ts")).href
    expect(() => resolveShimJsPath(fromUrl)).toThrow(DeidActivationError)
    rmSync(fakeRoot, { recursive: true, force: true })
  })
})

describe("resolveGeminiRoot", () => {
  it("resolveGeminiRoot rejects isolated and inherit scopes with an explicit diagnostic", () => {
    for (const scope of ["isolated", "inherit"]) {
      expect(() =>
        resolveGeminiRoot({ explicitGeminiDir: "", mcpScope: scope }),
      ).toThrow(DeidActivationError)
    }
  })

  it("resolveGeminiRoot uses explicitGeminiDir for custom scopes and managedGeminiDir() for managed", () => {
    expect(
      resolveGeminiRoot({ explicitGeminiDir: "/custom/gemini", mcpScope: "isolated" }),
    ).toBe("/custom/gemini")
    expect(resolveGeminiRoot({ explicitGeminiDir: "", mcpScope: "managed" })).toBe(
      managedGeminiDir(),
    )
  })

  it("resolveGeminiRoot resolves <profileHome>/.gemini for non-builtin named profiles on inherit scope", () => {
    expect(
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "/state/profiles/work/home",
        isBuiltin: false,
      }),
    ).toBe(join("/state/profiles/work/home", ".gemini"))
    expect(
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "  /state/profiles/work/home  ",
        isBuiltin: false,
      }),
    ).toBe(join("/state/profiles/work/home", ".gemini"))
  })

  it("resolveGeminiRoot fails closed for builtin inherit, missing/empty/whitespace profileHome, and non-builtin isolated", () => {
    expect(() =>
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "/real/home",
        isBuiltin: true,
      }),
    ).toThrow(DeidActivationError)
    expect(() =>
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "/real/home",
      }),
    ).toThrow(DeidActivationError)
    expect(() =>
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "",
        isBuiltin: false,
      }),
    ).toThrow(DeidActivationError)
    expect(() =>
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        profileHome: "   ",
        isBuiltin: false,
      }),
    ).toThrow(DeidActivationError)
    expect(() =>
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "inherit",
        isBuiltin: false,
      }),
    ).toThrow(DeidActivationError)
    expect(() =>
      resolveGeminiRoot({
        explicitGeminiDir: "",
        mcpScope: "isolated",
        profileHome: "/state/profiles/work/home",
        isBuiltin: false,
      }),
    ).toThrow(DeidActivationError)
  })
})

describe("provisionHooksBundle shell quoting (platform-aware)", () => {
  function preCommand(pluginDir: string): string {
    const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")) as {
      "deid-adapter": { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    return hooks["deid-adapter"].PreToolUse[0]!.hooks[0]!.command
  }

  it("linux emits single-quoted env and node command", () => {
    const root = tempDir("quote-linux")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")
      const statePath = join(dataDir, "shim-state.jsonl")
      const heartbeatPath = join(dataDir, "heartbeat.jsonl")
      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        platform: "linux",
      })
      const command = preCommand(pluginDir)
      expect(command).toBe(
        `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' pre`,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("darwin emits single-quoted env and node command", () => {
    const root = tempDir("quote-darwin")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "vault.json")
      writeFileSync(vaultPath, "{}")
      const statePath = join(dataDir, "shim-state.jsonl")
      const heartbeatPath = join(dataDir, "heartbeat.jsonl")
      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        platform: "darwin",
      })
      const command = preCommand(pluginDir)
      expect(command).toBe(
        `DEID_VAULT_PATH='${vaultPath}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' pre`,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("POSIX escapes single quotes and spaces in env values", () => {
    const root = tempDir("quote-posix-tricky")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = writeStubShim(root)
      const vaultPath = join(root, "quote'root dir.vault.json")
      writeFileSync(vaultPath, "{}")
      const statePath = join(dataDir, "shim-state.jsonl")
      const heartbeatPath = join(dataDir, "heartbeat.jsonl")
      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        platform: "linux",
      })
      const command = preCommand(pluginDir)
      expect(command).toBe(
        `DEID_VAULT_PATH='${vaultPath.replace(/'/g, "'\\''")}' DEID_SHIM_STATE='${statePath}' DEID_SHIM_HEARTBEAT='${heartbeatPath}' node '${shimJsPath}' pre`,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("win32 emits cmd.exe set env && node command with no POSIX single quotes", () => {
    const root = tempDir("quote-win32")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = `C:\\Program Files\\Policy Enforcer\\shim.js`
      const vaultPath = `C:\\Program Files\\Policy Enforcer\\vault.json`
      const statePath = join(dataDir, "shim-state.jsonl")
      const heartbeatPath = join(dataDir, "heartbeat.jsonl")
      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        platform: "win32",
      })
      const command = preCommand(pluginDir)
      expect(command).toBe(
        `set "DEID_VAULT_PATH=C:\\Program Files\\Policy Enforcer\\vault.json" && set "DEID_SHIM_STATE=${statePath}" && set "DEID_SHIM_HEARTBEAT=${heartbeatPath}" && node "C:\\Program Files\\Policy Enforcer\\shim.js" pre`,
      )
      expect(command).not.toContain("'")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("win32 escapes embedded quotes in the shim argument and trailing backslashes in env values", () => {
    const root = tempDir("quote-win32-tricky")
    try {
      const geminiRoot = join(root, "gemini")
      const dataDir = join(root, "data")
      const shimJsPath = `C:\\Program Files\\Policy Enforcer\\shim"im.js`
      const vaultPath = `C:\\Program Files\\Policy Enforcer\\vault\\`
      const statePath = join(dataDir, "shim-state.jsonl")
      const heartbeatPath = join(dataDir, "heartbeat.jsonl")
      const { pluginDir } = provisionHooksBundle({
        geminiRoot,
        shimJsPath,
        vaultPath,
        dataDir,
        mediaExtensions: [],
        denyTools: [],
        platform: "win32",
      })
      const command = preCommand(pluginDir)
      expect(command).toBe(
        `set "DEID_VAULT_PATH=C:\\Program Files\\Policy Enforcer\\vault\\\\" && set "DEID_SHIM_STATE=${statePath}" && set "DEID_SHIM_HEARTBEAT=${heartbeatPath}" && node "C:\\Program Files\\Policy Enforcer\\shim\\"im.js" pre`,
      )
      expect(command).not.toContain("'")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
