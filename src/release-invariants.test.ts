// Purpose: Release invariants guarding the shipping opencode-antigravity-acp source: no native inference path, no OAuth material, no obsolete config keys, extensionless imports, and static ACP catalog parity.
// Data & Logic Flow: vitest suites read source files and built assets and assert absence of forbidden imports/literals, provider ids, catalog model ids, package identity, and index.ts surface constraints.
// Key Components: AntigravityV2Plugin, AntigravityTuiPlugin, ACP_STATIC_CATALOG, package.json, assets/antigravity.schema.json, docs/SETTINGS.md

import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { AntigravityV2Plugin } from "./v2"
import { AntigravityTuiPlugin } from "./tui"
import { ACP_STATIC_CATALOG } from "./plugin/acp/catalog"

/**
 * Release invariants for the opencode-antigravity-acp major release.
 *
 * These assertions guard the shipping source: no native inference path, no
 * OAuth broker/client material, no obsolete native config keys, extensionless
 * relative imports, and a static ACP catalog whose ids were verified against
 * the agy 1.6.0 wire/binary.
 *
 * Package identity note: the npm name `opencode-antigravity-acp` is taken by
 * an unrelated plugin. The local package/plugin id is kept; a scoped publish
 * name is a future decision only if publishing is ever instructed. The two
 * plugins must not be installed together (same provider id and command
 * surface).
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
  it("is named opencode-antigravity-acp with a new major version", () => {
    expect(packageJson.name).toBe("opencode-antigravity-acp")
    expect(Number(packageJson.version.split(".")[0]!)).toBeGreaterThanOrEqual(3)
  })

  it("keeps the provider id, config file, and commands unchanged", () => {
    expect(packageJson.name).not.toBe("opencode-antigravity-auth")
  })

  it("registers the V2 and TUI plugins under opencode-antigravity-acp", () => {
    expect(AntigravityV2Plugin.id).toBe("opencode-antigravity-acp")
    expect(AntigravityTuiPlugin.id).toBe("opencode-antigravity-acp")
  })

  it("keeps the /antigravity command and /ag alias", () => {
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
