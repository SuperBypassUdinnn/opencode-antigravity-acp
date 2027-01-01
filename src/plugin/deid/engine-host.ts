// Purpose: Host-side deid engine lifecycle: vault detection, host engine creation, shim state merge.
// Data & Logic Flow: detectVault returns the vault path when it exists; createHostEngine merges shim state files first-entry-wins and lazily builds a DeidEngine that appends new shapes to hostStateFile; engine() throws DeidTurnError when the vault is unreadable or maps cannot build; mergeShimStates re-reads shim files without throwing on missing files.
// Key Components: detectVault, createHostEngine, DeidHostEngine, DeidTurnError, DeidActivationError

import { existsSync } from "node:fs"
import { buildEngine, type DeidEngine } from "./transform"
import { buildMaps, compileSecretIgnores, type Vault, vaultPath, loadVaultFrom } from "./vault"
import { compileSecretPrefixes, type CompiledSecretPrefix } from "./secrets"
import { appendSecretShape, loadSecretShapes, type SecretShapeEntry } from "./secret-state"

export function detectVault(override?: string): string | null {
  const path = override ?? vaultPath()
  return existsSync(path) ? path : null
}

export class DeidTurnError extends Error {
  readonly vaultPath: string
  readonly phase: string
  constructor(vaultPath: string, phase: string, cause?: unknown) {
    super(`deid turn error at ${phase}: ${vaultPath}`)
    this.name = "DeidTurnError"
    this.vaultPath = vaultPath
    this.phase = phase
    if (cause instanceof Error) {
      this.cause = cause
    }
  }
}

export class DeidActivationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DeidActivationError"
  }
}

export interface DeidHostEngine {
  engine(): DeidEngine
  vaultPath: string
  customPrefixes(): CompiledSecretPrefix[]
  mergeShimStates(): void
}

export function createHostEngine(opts: {
  vaultPath: string
  hostStateFile: string
  shimStateFiles: string[]
}): DeidHostEngine {
  const { vaultPath: vaultFile, hostStateFile, shimStateFiles } = opts
  const shimEntries: SecretShapeEntry[] = []
  let live: DeidEngine | null = null
  let compiledPrefixes: CompiledSecretPrefix[] = []

  for (const file of shimStateFiles) {
    try {
      const { entries } = loadSecretShapes(file)
      for (const entry of entries) {
        if (!shimEntries.some((existing) => existing.shape === entry.shape)) {
          shimEntries.push(entry)
        }
      }
    } catch {
      // Missing or unreadable shim file: no throw.
    }
  }

  function build(): DeidEngine {
    let vault: Vault
    try {
      const loaded = loadVaultFrom(vaultFile)
      if (loaded === null) {
        throw new Error(`unable to read vault at ${vaultFile}: ENOENT`)
      }
      vault = loaded
    } catch (err) {
      throw new DeidTurnError(vaultFile, "load", err)
    }
    let maps: ReturnType<typeof buildMaps>
    try {
      maps = buildMaps(vault)
    } catch (err) {
      throw new DeidTurnError(vaultFile, "build-maps", err)
    }
    let secretIgnores: RegExp[]
    try {
      secretIgnores = compileSecretIgnores(vault.secret_ignores)
    } catch (err) {
      throw new DeidTurnError(vaultFile, "secret-ignores", err)
    }
    let secretPrefixes: ReturnType<typeof compileSecretPrefixes>
    try {
      secretPrefixes = compileSecretPrefixes(vault.secret_prefixes)
    } catch (err) {
      throw new DeidTurnError(vaultFile, "secret-prefixes", err)
    }
    compiledPrefixes = secretPrefixes
    return buildEngine(maps, vault.extra_patterns ?? [], secretIgnores, secretPrefixes, {
      initial: shimEntries,
      onNewShape: (entry) => {
        try {
          appendSecretShape(hostStateFile, entry)
        } catch {
          // Persistence failure must not break masking.
        }
      },
    })
  }

  function engine(): DeidEngine {
    if (live === null) {
      live = build()
    }
    return live
  }

  function mergeShimStates(): void {
    for (const file of shimStateFiles) {
      try {
        const { entries } = loadSecretShapes(file)
        for (const entry of entries) {
          if (!shimEntries.some((existing) => existing.shape === entry.shape)) {
            shimEntries.push(entry)
          }
        }
      } catch {
        // Missing file: no throw.
      }
    }
    live = null
  }

  function customPrefixes(): CompiledSecretPrefix[] {
    engine()
    return compiledPrefixes
  }

  return {
    engine,
    vaultPath: vaultFile,
    customPrefixes,
    mergeShimStates,
  }
}
