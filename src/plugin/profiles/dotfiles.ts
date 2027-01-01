// Purpose: Safe dotfile linking and profile child-environment construction with an empty S1-approved allowlist and credential-path exclusion.
// Data & Logic Flow: linkProfileDotfiles links allowlisted regular files/dirs without symlinks or copies; buildProfileEnvironment sets HOME to the profile home for auth/login commands; buildProfileRuntimeEnvironment keeps the real HOME and caches for ACP runtime children while still removing S1-blocked credential variables.
// Key Components: SAFE_DOTFILE_ALLOWLIST, S1_BLOCKED_ENV_VARIABLES, EXCLUDED_DOTFILE_PATHS, linkProfileDotfiles, buildProfileEnvironment, buildProfileRuntimeEnvironment, DotfileLinkSpec

/**
 * Safe dotfile linking and profile child environment construction.
 *
 * `SAFE_DOTFILE_ALLOWLIST` is empty: spike S1 approved no dotfiles, so no
 * dotfile is linked by default. `linkProfileDotfiles` links only exact regular
 * files or directories from an injected allowlist, never follows symlinks,
 * never copies file contents, and never creates links to ancestors.
 *
 * `buildProfileEnvironment` sets `HOME` to the profile home, removes every
 * S1-blocked credential/state variable, retains unrelated host variables, and
 * never falls back to the real HOME. Auth/login and quota commands use it so
 * agy reads and writes credentials under the profile home.
 *
 * `buildProfileRuntimeEnvironment` is used for ACP runtime children after the
 * P-20261230-02 spike verified `agy acp --gemini-dir` credential isolation on
 * agy 1.6.4: it keeps the real user HOME (and real cache paths) so shell tools
 * and `~` resolve normally, while named profiles still pin file-token storage
 * and point `--gemini-dir` at `<profile.home>/.gemini`.
 */

import { existsSync, lstatSync, linkSync, mkdirSync, realpathSync, statSync, symlinkSync } from "node:fs"
import type { Stats } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"

export interface DotfileLinkSpec {
  relativePath: string
  reason: string
}

// Spike S1 ruling: no dotfile is approved for automatic linking.
export const SAFE_DOTFILE_ALLOWLIST: readonly DotfileLinkSpec[] = []

// Credential/state environment variables proven by S1 to redirect agy
// credentials or state back to the real home. HOME is always included.
export const S1_BLOCKED_ENV_VARIABLES: readonly string[] = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "GEMINI_HOME",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "AGY_ADC_AUTH",
  "AGY_ACCOUNT",
  "AGY_CLI_TOKEN_SEEDED",
  "ANTIGRAVITY_PROJECT_ID",
]

// Credential-bearing paths from spec Section 6.2 that are never linked
// automatically, even if an injected allowlist names them.
const EXCLUDED_DOTFILE_PATHS = [
  ".ssh",
  ".config/antigravity",
  ".config/gcloud",
  ".aws",
  ".kube",
  ".docker/config.json",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".bash_history",
  ".zsh_history",
]

/**
 * Link allowlisted dotfiles from the real home into a profile home.
 *
 * Returns the profile-side target paths that were linked and the paths that
 * were skipped with a reason. Intermediate directories inside the profile are
 * real directories, never links to ancestors. File contents are never copied:
 * links share the source inode where the filesystem permits.
 */
export async function linkProfileDotfiles(input: {
  profileHome: string
  realHome: string
  allowlist?: readonly DotfileLinkSpec[]
}): Promise<{ linked: string[]; skipped: Array<{ path: string; reason: string }> }> {
  const allowlist = input.allowlist ?? SAFE_DOTFILE_ALLOWLIST
  const linked: string[] = []
  const skipped: Array<{ path: string; reason: string }> = []

  for (const spec of allowlist) {
    const target = join(input.profileHome, spec.relativePath)

    if (isExcludedDotfile(spec.relativePath)) {
      skipped.push({ path: target, reason: "excluded" })
      continue
    }

    const source = join(input.realHome, spec.relativePath)
    let sourceStat: Stats | undefined
    try {
      sourceStat = lstatSync(source)
    } catch {
      sourceStat = undefined
    }
    if (sourceStat === undefined) {
      skipped.push({ path: target, reason: "missing" })
      continue
    }
    if (sourceStat.isSymbolicLink()) {
      skipped.push({ path: target, reason: "symlink" })
      continue
    }
    if (!sourceStat.isFile() && !sourceStat.isDirectory()) {
      skipped.push({ path: target, reason: "not-regular" })
      continue
    }

    // realpath is used for validation only: a resolved source that escapes the
    // real home is never linked.
    let resolvedSource: string
    try {
      resolvedSource = realpathSync(source)
    } catch {
      resolvedSource = source
    }
    if (resolvedSource !== input.realHome && !resolvedSource.startsWith(input.realHome + "/")) {
      skipped.push({ path: target, reason: "escapes-home" })
      continue
    }

    if (existsSync(target)) {
      skipped.push({ path: target, reason: "exists" })
      continue
    }

    mkdirSync(dirname(target), { recursive: true })
    try {
      linkSync(source, target)
    } catch {
      // Fall back to a symlink when hard links are unavailable (e.g. across
      // mount points, or for directories which cannot be hard-linked).
      symlinkSync(source, target)
    }
    linked.push(target)
  }

  return { linked, skipped }
}

function isExcludedDotfile(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/")
  for (const excluded of EXCLUDED_DOTFILE_PATHS) {
    if (normalized === excluded || normalized.startsWith(excluded + "/")) {
      return true
    }
  }
  return false
}

function nonEmptyEnvValue(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

/**
 * Build the child environment for ACP runtime processes. The real user HOME
 * is retained so shell commands and child CLIs resolve `~`, `$HOME`, and shared
 * caches normally. S1-blocked credential/state variables are still removed,
 * REAL_HOME always names the real user home, and cache variables fall back to
 * the real cache locations unless explicitly overridden in the host env. Named
 * profiles keep `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`; their isolation comes
 * from `--gemini-dir <profile.home>/.gemini`.
 */
export function buildProfileRuntimeEnvironment(input: {
  baseEnv: NodeJS.ProcessEnv
  realHome?: string
  blockedVariables?: readonly string[]
  isDefaultHome?: boolean
}): NodeJS.ProcessEnv {
  const baseEnv = input.baseEnv
  const explicitXdgCacheHome = nonEmptyEnvValue(baseEnv.XDG_CACHE_HOME)
  const explicitUvCacheDir = nonEmptyEnvValue(baseEnv.UV_CACHE_DIR)
  const explicitNpmCache = nonEmptyEnvValue(baseEnv.NPM_CONFIG_CACHE)
  const realHome =
    nonEmptyEnvValue(input.realHome) ??
    nonEmptyEnvValue(baseEnv.HOME) ??
    homedir()
  const blocked = input.blockedVariables ?? S1_BLOCKED_ENV_VARIABLES
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const variable of blocked) {
    delete env[variable]
  }
  env.HOME = realHome
  env.REAL_HOME = realHome
  const xdgCacheHome = explicitXdgCacheHome ?? join(realHome, ".cache")
  env.XDG_CACHE_HOME = xdgCacheHome
  env.UV_CACHE_DIR = explicitUvCacheDir ?? join(xdgCacheHome, "uv")
  env.NPM_CONFIG_CACHE = explicitNpmCache ?? join(realHome, ".npm")
  if (input.isDefaultHome !== true) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true"
  }
  return env
}

/**
 * Build the child environment for auth/login/quota profile commands. `HOME` is
 * set to the profile home, every blocked variable is removed, unrelated host
 * variables are retained, and the real HOME is never used as a fallback.
 * `REAL_HOME` is exported for callers that need the real user home path.
 *
 * When `isDefaultHome` is false (a named profile whose HOME differs from the
 * real user home), `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` is pinned so agy
 * cannot resolve tokens through an OS credential manager that ignores HOME
 * (spike S8: verified file-path token storage under a fresh profile HOME).
 * Default-HOME sessions are byte-identical to before -- no pin is applied.
 */
export function buildProfileEnvironment(input: {
  baseEnv: NodeJS.ProcessEnv
  profileHome: string
  realHome?: string
  blockedVariables?: readonly string[]
  isDefaultHome?: boolean
}): NodeJS.ProcessEnv {
  const realHome =
    nonEmptyEnvValue(input.realHome) ??
    nonEmptyEnvValue(input.baseEnv.HOME) ??
    homedir()
  const blocked = input.blockedVariables ?? S1_BLOCKED_ENV_VARIABLES
  const env: NodeJS.ProcessEnv = { ...input.baseEnv }
  for (const variable of blocked) {
    delete env[variable]
  }
  env.HOME = input.profileHome
  env.REAL_HOME = realHome
  if (input.isDefaultHome !== true) {
    // Force file-based token storage under the profile HOME so named profiles
    // do not leak credentials to an OS keyring that ignores HOME (S8 shipped).
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true"
  }
  return env
}
