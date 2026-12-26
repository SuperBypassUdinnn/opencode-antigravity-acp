// Purpose: Profile HOME validation, ownership markers, and home removal for opencode-antigravity-acp named profiles.
// Data & Logic Flow: prepareNamedProfileHome creates plugin-owned managed homes or accepts user-owned custom homes; validateCustomHome rejects reserved/system/symlink/duplicate/nested paths; removeProfileHome deletes only plugin-owned marked homes.
// Key Components: prepareNamedProfileHome, validateCustomHome, inspectProfileOwnership, removeProfileHome, ensureAuxHome, PreparedProfileHomeResult, OWNER_MARKER_FILENAME

/**
 * Profile HOME validation, ownership markers, and home removal for the
 * opencode-antigravity-acp plugin.
 *
 * Named profiles run with an isolated $HOME. The plugin only owns a home
 * directory it created itself, evidenced by `.opencode-antigravity-acp-owner.json`
 * containing `{ version: 1, profileId }`. Pre-existing custom directories are
 * accepted as user-owned and are never marked or removed by the plugin.
 *
 * `realpath` is used only for validation. Symlinks are never followed while
 * removing a home, and no file contents are ever copied.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import { join } from "node:path"

import type { PluginPaths } from "../paths"

const OWNER_MARKER_FILENAME = ".opencode-antigravity-acp-owner.json"
const OWNER_MARKER_VERSION = 1

// Directories reserved by the operating system; never usable as a profile home.
const SYSTEM_DIRS = ["/usr", "/etc", "/var", "/bin", "/boot", "/proc", "/sys", "/dev"]

export interface PreparedProfileHome {
  home: string
  ownership: "plugin" | "user"
  created: boolean
}

type PrepareHomeErrorCode =
  | "invalid-path"
  | "reserved-path"
  | "system-path"
  | "symlink-path"
  | "duplicate-path"
  | "nested-path"

interface PrepareProfileHomeOk {
  ok: true
  value: PreparedProfileHome
}

interface PrepareProfileHomeError {
  ok: false
  code: PrepareHomeErrorCode
  message: string
}

export type PrepareProfileHomeResult = PrepareProfileHomeOk | PrepareProfileHomeError

interface ValidationResult {
  ok: true
  canonical: string
}

interface ValidationError {
  ok: false
  code: PrepareHomeErrorCode
  message: string
}

type ValidationOutcome = ValidationResult | ValidationError

interface OwnerMarker {
  version: number
  profileId: string
}

/**
 * Validate and prepare a named profile home.
 *
 * Without `configuredHome` a managed home is created under
 * `paths.profilesDir/<profileID>/home` and marked as plugin-owned. With a
 * custom absolute path the directory is accepted as user-owned when it already
 * exists, or created without a marker when it does not.
 */
export async function prepareNamedProfileHome(input: {
  profileID: string
  configuredHome?: string
  paths: PluginPaths
  realHome: string
  existingProfiles: Readonly<Record<string, { home: string }>>
}): Promise<PrepareProfileHomeResult> {
  const { profileID, configuredHome, paths, realHome, existingProfiles } = input

  if (configuredHome === undefined || configuredHome === "") {
    const home = join(paths.profilesDir, profileID, "home")
    let created = false
    if (!existsSync(home)) {
      mkdirSync(home, { recursive: true, mode: 0o700 })
      writeMarker(home, profileID)
      created = true
    } else if (!markerMatches(home, profileID)) {
      // A pre-existing managed-path directory without our marker stays user-owned.
      return { ok: true, value: { home, ownership: "user", created: false } }
    }
    return { ok: true, value: { home, ownership: "plugin", created } }
  }

  const validation = validateCustomHome(configuredHome, realHome, existingProfiles)
  if (!validation.ok) {
    return validation
  }

  const home = validation.canonical
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    return { ok: true, value: { home, ownership: "user", created: true } }
  }
  return { ok: true, value: { home, ownership: "user", created: false } }
}

/**
 * Validate a custom absolute profile home without creating anything.
 */
function validateCustomHome(
  configuredHome: string,
  realHome: string,
  existingProfiles: Readonly<Record<string, { home: string }>>,
): ValidationOutcome {
  if (!configuredHome.startsWith("/")) {
    return { ok: false, code: "invalid-path", message: `profile home must be absolute: ${configuredHome}` }
  }

  if (configuredHome === "/") {
    return { ok: false, code: "reserved-path", message: `the filesystem root is reserved: ${configuredHome}` }
  }

  const canonical = canonicalizeAbsolute(configuredHome)

  for (const systemDir of SYSTEM_DIRS) {
    if (canonical === systemDir || canonical.startsWith(systemDir + "/")) {
      return { ok: false, code: "system-path", message: `${canonical} is a system directory` }
    }
  }

  if (canonical === realHome || realHome.startsWith(canonical + "/")) {
    return { ok: false, code: "reserved-path", message: `${canonical} is the real HOME or one of its ancestors` }
  }

  if (existsSync(configuredHome) && lstatSync(configuredHome).isSymbolicLink()) {
    return { ok: false, code: "symlink-path", message: `profile home must not be a symlink: ${configuredHome}` }
  }

  for (const existing of Object.values(existingProfiles)) {
    const other = existing.home
    if (other === canonical || other === configuredHome) {
      return { ok: false, code: "duplicate-path", message: `${canonical} is already used by another profile` }
    }
    if (canonical.startsWith(other + "/") || other.startsWith(canonical + "/")) {
      return { ok: false, code: "nested-path", message: `${canonical} is nested with another profile home` }
    }
  }

  return { ok: true, canonical }
}

/**
 * Canonicalize an absolute path through its nearest existing prefix only.
 * Existing components are resolved with `realpath` (validation only); missing
 * components are appended literally and never followed.
 */
function canonicalizeAbsolute(candidate: string): string {
  const parts = candidate.split("/")
  let resolved = "/"
  let i = 1
  for (; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined) {
      break
    }
    const next = join(resolved, part)
    let existing = false
    try {
      existing = existsSync(next)
    } catch {
      existing = false
    }
    if (!existing) {
      break
    }
    try {
      resolved = realpathSync(next)
    } catch {
      resolved = next
    }
  }
  for (; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined) {
      break
    }
    resolved = join(resolved, part)
  }
  return resolved
}

function markerMatches(home: string, profileID: string): boolean {
  const marker = readOwnerMarker(home)
  return marker !== undefined && marker.version === OWNER_MARKER_VERSION && marker.profileId === profileID
}

function writeMarker(home: string, profileID: string): void {
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  writeFileSync(markerPath, JSON.stringify({ version: OWNER_MARKER_VERSION, profileId: profileID }), "utf8")
  chmodSync(markerPath, 0o600)
}

function readOwnerMarker(home: string): OwnerMarker | undefined {
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  if (!existsSync(markerPath)) {
    return undefined
  }
  let raw: string
  try {
    raw = readFileSync(markerPath, "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object") {
    return undefined
  }
  const record = parsed as { version?: unknown; profileId?: unknown }
  if (typeof record.version !== "number" || typeof record.profileId !== "string") {
    return undefined
  }
  return { version: record.version, profileId: record.profileId }
}

/**
 * Inspect the ownership of a profile home without following symlinks.
 */
export async function inspectProfileOwnership(home: string, profileID: string): Promise<"plugin" | "user" | "invalid"> {
  let stat: Stats
  try {
    stat = lstatSync(home)
  } catch {
    return "invalid"
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return "invalid"
  }
  return markerMatches(home, profileID) ? "plugin" : "user"
}

/**
 * Remove a profile home only when the plugin owns it through a matching marker.
 * Symlinked paths are never followed and nothing outside the directory is
 * deleted.
 */
export async function removeProfileHome(home: string, profileID: string): Promise<"removed" | "retained" | "not-owned"> {
  let stat: Stats
  try {
    stat = lstatSync(home)
  } catch {
    return "retained"
  }
  if (stat.isSymbolicLink()) {
    return "not-owned"
  }
  if (!stat.isDirectory()) {
    return "retained"
  }

  const marker = readOwnerMarker(home)
  if (marker === undefined) {
    return "retained"
  }
  if (marker.version !== OWNER_MARKER_VERSION || marker.profileId !== profileID) {
    return "not-owned"
  }

  rmSync(home, { recursive: true, force: true })
  return "removed"
}

/**
 * Create only the leaf `aux-home` directory under an existing profile home,
 * with mode `0700`, without touching the parent profile home.
 */
export async function ensureAuxHome(profileHome: string): Promise<string> {
  const auxHome = join(profileHome, "aux-home")
  if (!existsSync(auxHome)) {
    mkdirSync(auxHome, { mode: 0o700 })
  }
  return auxHome
}
