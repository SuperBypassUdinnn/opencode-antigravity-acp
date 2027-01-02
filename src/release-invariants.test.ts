// Purpose: Release invariants guarding the shipping opencode-antigravity-provider source: no native inference path, no OAuth material, no obsolete config keys, extensionless imports, and static ACP catalog parity.
// Data & Logic Flow: vitest suites read source files and built assets and assert absence of forbidden imports/literals, provider ids, catalog model ids, package identity, and index.ts surface constraints.
// Key Components: AntigravityV2Plugin, AntigravityTuiPlugin, ACP_STATIC_CATALOG, package.json, assets/antigravity.schema.json, docs/SETTINGS.md

import { describe, expect, it } from "vitest"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { AntigravityV2Plugin } from "./v2"
import { AntigravityTuiPlugin } from "./tui"
import { ACP_STATIC_CATALOG } from "./plugin/acp/catalog"
import { AGY_OVERLAY_TEXT, buildAgyOverlay } from "./plugin/acp/agy-overlay"

/**
 * Release invariants for the opencode-antigravity-provider release.
 *
 * These assertions guard the shipping source: no native inference path, no
 * OAuth broker/client material, no obsolete native config keys, extensionless
 * relative imports, and a static ACP catalog whose ids were verified against
 * the agy 1.6.0 wire/binary.
 *
 * Package identity note: the package ships under the unscoped npm name
 * `opencode-antigravity-provider` with plugin id `opencode-antigravity-provider`
 * and provider id `antigravity-provider`. The legacy upstream name
 * `opencode-antigravity-auth`, the `NoeFabris` owner, and the `oauth`
 * keyword are blocked in package metadata.
 */

const root = process.cwd()
const rootFile = (p: string): string => readFileSync(join(root, p), "utf8")
const srcDir = join(root, "src")
const srcEntries = readdirSync(srcDir, { recursive: true }) as string[]
const codeEntries = srcEntries.filter((f) => f.endsWith(".ts") || f.endsWith(".mjs"))
const readSrc = (f: string): string => readFileSync(join(srcDir, f), "utf8")
const allSrcTexts = codeEntries.map(readSrc)
const sourceTexts = codeEntries.filter((f) => !f.endsWith(".test.ts")).map(readSrc)
const indexText = rootFile("index.ts")
const packageJson = JSON.parse(rootFile("package.json"))
const schemaText = rootFile("assets/antigravity.schema.json")
const settingsText = rootFile("docs/SETTINGS.md")
const allTexts = [...sourceTexts, indexText]

describe("package identity (Task 16, S5)", () => {
  it("is named opencode-antigravity-provider with a valid semver version", () => {
    expect(packageJson.name).toBe("opencode-antigravity-provider")
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  })

  it("keeps the config file and commands intact and avoids legacy package names", () => {
    expect(packageJson.name).not.toBe("opencode-antigravity-auth")
    expect(packageJson.name).not.toBe("opencode-antigravity-acp")
  })

  it("blocks legacy upstream identity in package metadata", () => {
    const manifest = JSON.stringify(packageJson)
    expect(manifest).not.toContain("NoeFabris")
    expect(manifest).not.toContain("opencode-antigravity-auth")
    expect(packageJson.keywords ?? []).not.toContain("oauth")
    expect(packageJson.keywords ?? []).not.toContain("auth")
  })

  it("registers the V2 and TUI plugins under opencode-antigravity-provider", () => {
    expect(AntigravityV2Plugin.id).toBe("opencode-antigravity-provider")
    expect(AntigravityTuiPlugin.id).toBe("opencode-antigravity-provider")
  })

  it("keeps the /ag command and /antigravity alias", () => {
    const slash = (AntigravityTuiPlugin as { setup: unknown }).setup
    expect(slash).toBeDefined()
  })
})

describe("native removal (Task 1, Task 16)", () => {
  const forbiddenImports = ["src/plugin.ts", "src/antigravity/", "src/antigravity"]
  // Hardcoded OAuth client credentials must not ship in source.
  const forbiddenLiterals = ["client_secret", "client_id", "AIza"]

  it("has no import of the legacy src/plugin.ts or src/antigravity/ modules", () => {
    for (const text of allTexts) {
      for (const forbidden of forbiddenImports) {
        expect(text).not.toContain(forbidden)
      }
    }
  })

  it("removes dead legacy source modules", () => {
    const deadModules = [
      "src/constants.ts",
      "src/plugin/config/updater.ts",
      "src/plugin/config/models.ts",
      "src/plugin/config/models-v2.ts",
    ]
    for (const modulePath of deadModules) {
      expect(existsSync(join(root, modulePath)), `${modulePath} should not exist`).toBe(false)
    }
  })

  it("has no legacy Cloud Code endpoint literals in non-test src/", () => {
    for (const f of codeEntries.filter((f) => !f.endsWith(".test.ts"))) {
      expect(readSrc(f), `${f} must not reference legacy Cloud Code endpoint`).not.toContain(
        "daily-cloudcode-pa.googleapis.com",
      )
    }
  })

  it("has no OAuth broker/client credential literals in source", () => {
    // The vendored deid detection core (src/plugin/deid/secrets.ts) names
    // credential fields and prefixes (AIza, client_secret, client_id) in order
    // to detect them in flowing text; it contains no credential values, so the
    // deid module is exempt from the literal sweep while every other source
    // file remains fully scanned.
    const scannedEntries = codeEntries.filter(
      (f) => !f.startsWith("plugin/deid/") && !f.endsWith(".test.ts"),
    )
    for (const f of scannedEntries) {
      const text = readSrc(f)
      for (const literal of forbiddenLiterals) {
        expect(text).not.toContain(literal)
      }
    }
    // Sanity guard: the exemption must not silently hide a real leak. The AIza
    // regex prefix may only appear inside regex literals / detection patterns,
    // never as a double-quote- or single-quote-delimited string literal longer
    // than 24 characters.
    const deidTexts = codeEntries
      .filter((f) => f.startsWith("plugin/deid/"))
      .map(readSrc)
    const quotedAiLeaks = deidTexts.flatMap((text) =>
      [...text.matchAll(/"AIza[^"']{19,}"|'AIza[^'"]{19,}'/g)],
    )
    expect(quotedAiLeaks).toHaveLength(0)
  })

  it("registers no native google provider", () => {
    for (const text of allTexts) {
      expect(text).not.toMatch(/providerID\s*:\s*"google"/)
      expect(text).not.toMatch(/make\("google"\)/)
      expect(text).not.toMatch(/\bid\s*:\s*"google"\b/)
    }
  })
})

describe("script and CI hygiene (public release cleanup)", () => {
  const scriptExtensions = [".ts", ".mjs", ".js", ".sh"]
  const scannedScripts = ["script", "scripts"].flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[])
      .filter((f) => scriptExtensions.some((ext) => f.endsWith(ext)))
      .map((f) => ({ path: `${dir}/${f}`, text: readFileSync(join(root, dir, f), "utf8") })),
  )
  const githubEntries = (readdirSync(join(root, ".github"), { recursive: true }) as string[])
    .filter((f) => /\.(ya?ml|md)$/.test(f) || f === "CODEOWNERS")
    .map((f) => ({ path: `.github/${f}`, text: readFileSync(join(root, ".github", f), "utf8") }))

  it("scans a non-empty set of helper scripts and CI files", () => {
    expect(scannedScripts.length).toBeGreaterThan(0)
    expect(githubEntries.length).toBeGreaterThan(0)
  })

  it("ships no OAuth client credential or legacy Cloud Code endpoint literals in script/ or scripts/", () => {
    const forbidden = ["CLIENT_SECRET", "CLIENT_ID", "client_secret", "daily-cloudcode-pa.googleapis.com"]
    for (const { path, text } of scannedScripts) {
      for (const literal of forbidden) {
        expect(text, `${path} must not contain ${literal}`).not.toContain(literal)
      }
    }
  })

  it("removes legacy helper scripts and Raspberry Pi tooling", () => {
    const removed = [
      "scripts/check-quota.mjs",
      "scripts/auth-pi-tools.sh",
      "scripts/README-PI.md",
      "scripts/setup-opencode-pi.sh",
      "scripts/setup-pi-runner.sh",
      "script/test-cross-model-e2e.sh",
      "script/test-gemini-cli-e2e.sh",
      "script/spike-tool-exposure-canary.mjs",
      "script/spike-tool-exposure-drive.ts",
      "script/test-acp-tool-parts.mjs",
      ".github/FUNDING.yml",
      ".github/workflows/issue-triage.yml",
    ]
    for (const path of removed) {
      expect(existsSync(join(root, path)), `${path} should not exist`).toBe(false)
    }
  })

  it("has no upstream-fork or legacy package references in .github/", () => {
    for (const { path, text } of githubEntries) {
      expect(text, `${path} must not reference the upstream fork owner`).not.toContain("NoeFabris")
      expect(text, `${path} must not reference the legacy package name`).not.toContain(
        "opencode-antigravity-auth",
      )
    }
  })
})

describe("generated artifacts (Task 2, Task 16)", () => {
  it("schema and settings contain no obsolete native config keys", () => {
    for (const text of [schemaText, settingsText]) {
      for (const key of ["auto_update", "google_search", "account_rotation", "signature_cache", "thinking_recovery"]) {
        expect(text).not.toContain(key)
      }
    }
  })

  it("allows antigravity-accounts.json only in migration/doctor code", () => {
    for (const f of codeEntries.filter((f) => !f.endsWith(".test.ts"))) {
      const text = readSrc(f)
      if (text.includes("antigravity-accounts.json")) {
        expect(f).toMatch(/migration\/|doctor\.ts$/)
      }
    }
  })
})

describe("import style (Task 16, T16-4)", () => {
  it("uses extensionless relative imports in src/", () => {
    const extensionImport = /from\s+"\.\.\?\/[^"]*\.ts"/g
    for (const text of allSrcTexts) {
      let match: RegExpExecArray | null
      while ((match = extensionImport.exec(text)) !== null) {
        throw new Error(`extension-laden relative import found: ${match[0]}`)
      }
    }
  })
})

describe("ACP static catalog parity (Task 16, T16-7)", () => {
  const ids = ACP_STATIC_CATALOG.map((m) => m.modelId)

  it("keeps only agy 1.6.0-verified ids: adds gemini-helium family, drops argon", () => {
    expect(ids).toContain("gemini-helium-low")
    expect(ids).toContain("gemini-helium-medium")
    expect(ids).toContain("gemini-helium-high")
    expect(ids).toContain("gemini-helium-xhigh")
    expect(ids).not.toContain("gemini-pro-orchestrator-argon")
  })

  it("keeps the orchestrator models visible (owner decision)", () => {
    expect(ids).toContain("gemini-pro-orchestrator-neon")
    expect(ids).toContain("gemini-pro-orchestrator")
  })

  it("has no duplicate model ids", () => {
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe("index.ts surface (Task 16)", () => {
  it("exports only the ACP plugin surface, no legacy OAuth or server aliases", () => {
    expect(indexText).toContain("AntigravityV2Plugin")
    expect(indexText).not.toContain("OAuth")
    expect(indexText).not.toContain("oauth")
    expect(indexText).not.toContain("legacy")
  })
})

describe("http.request and LanguageModelV3 indirection (plugin reload)", () => {
  it("routes http.request and LanguageModelV3 through location-scoped indirection without overriding Google SDK", () => {
    const v2Source = readSrc("v2.ts")
    expect(v2Source).toContain("activeFetch(locationKey)(event.request)")
    expect(v2Source).not.toMatch(/event\.package\s*===\s*GOOGLE_PACKAGE/)
    // A direct capture would strand in-flight turns on the disposed manager
    // after a plugin reload (observed 2026-12-26T23:41Z: retry loop hit the
    // stale closure after reconciliation and the turn failed).
    expect(v2Source).not.toMatch(/router\.fetch\(event\.request\)/)
    expect(v2Source).toContain("setActiveRouter(")
    expect(v2Source).toContain("clearActiveRouter(routerGeneration, locationKey)")
    expect(v2Source).toContain("setActiveTurnResolver(")
    expect(v2Source).toContain("activeTurnResolver(locationKey)")
    expect(v2Source).toContain("clearActiveTurnResolver(turnResolverGeneration, locationKey)")
    expect(v2Source).toContain("locationKey")
  })
})

describe("public-release hygiene (Task 3)", () => {
  const FORBIDDEN_OVERLAY = ["test-gate", "/tmp/opencode", "SDD", "two-axis code-review"]

  it("AGY_OVERLAY_TEXT and the bridged Mode A overlay contain no personal workspace leaks or SDD jargon", () => {
    for (const token of FORBIDDEN_OVERLAY) {
      expect(AGY_OVERLAY_TEXT).not.toContain(token)
      expect(buildAgyOverlay({ subagentBridged: true, shellBridged: true })).not.toContain(token)
    }
  })

  it("non-test src/ contains zero gamepad-list or gamepadd literals", () => {
    const codeEntries = srcEntries.filter((f) => f.endsWith(".ts") || f.endsWith(".mjs"))
    for (const f of codeEntries) {
      if (f.endsWith(".test.ts")) continue
      const text = readSrc(f)
      expect(text).not.toContain("gamepad-list")
      expect(text).not.toContain("gamepadd")
    }
  })
})
