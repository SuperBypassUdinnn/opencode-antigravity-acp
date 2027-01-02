// Purpose: Profile and account HOME validation, staging home lifecycle, duplicate token swap, ownership markers, and home removal for opencode-antigravity-provider.
// Data & Logic Flow: createStagingAccountHome/promoteStagingAccountHome manage .staging-<uuid> login dirs; swapStagingTokensIntoHome atomically renames regular antigravity-oauth-token* files without copying; removeStagingAccountHome/pruneStaleStagingHomes clean staging dirs without following symlinks.
// Key Components: prepareNamedProfileHome, inspectProfileOwnership, removeProfileHome, createStagingAccountHome, promoteStagingAccountHome, swapStagingTokensIntoHome, removeStagingAccountHome, pruneStaleStagingHomes, STAGING_PREFIX

/**
 * Profile HOME validation, ownership markers, and home removal for the
 * opencode-antigravity-provider plugin.
 *
 * Named profiles run with an isolated $HOME. The plugin only owns a home
 * directory it created itself, evidenced by `.opencode-antigravity-provider-owner.json`
 * containing `{ version: 1, profileId }` (legacy) or
 * `{ version: 2, storageId, profileId }` (current). New plugin-owned managed
 * homes are allocated under a stable UUID storage directory
 * `<paths.profilesDir>/<storageId>/home` decoupled from the mutable profile id.
 * Pre-existing custom directories are accepted as user-owned and are never
 * marked or removed by the plugin.
 *
 * `realpath` is used only for validation. Symlinks are never followed while
 * removing a home, and no file contents are ever copied.
 */

import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import { join } from "node:path"

import type { PluginPaths } from "../paths"

export const BUILTIN_STORAGE_ID = "builtin"
export const MANAGED_MIGRATION_MARKER = ".migrated-from-managed"
export const STAGING_PREFIX = ".staging-"
const TOKEN_FILE_PREFIX = "antigravity-oauth-token"
const DEFAULT_STAGING_MAX_AGE_MS = 3_600_000
const STAGING_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const OWNER_MARKER_FILENAME = ".opencode-antigravity-provider-owner.json"
const OWNER_MARKER_VERSION_V1 = 1
const OWNER_MARKER_VERSION_V2 = 2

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
  storageId?: string
  profileId: string
}

/**
 * Return the plugin-managed home directory for the built-in profile.
 */
export function builtinProfileHome(paths: PluginPaths): string {
  return join(paths.profilesDir, BUILTIN_STORAGE_ID, "home")
}

/**
 * Ensure the built-in profile home directory exists (mode 0700) with a v2
 * plugin owner marker (mode 0600) when no marker is present. Existing markers
 * are left untouched so renames and repeat calls remain idempotent.
 */
export function ensureBuiltinProfileHome(input: {
  paths: PluginPaths
  profileID: string
}): PreparedProfileHome {
  const storageDir = join(input.paths.profilesDir, BUILTIN_STORAGE_ID)
  const home = builtinProfileHome(input.paths)
  let created = false
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    created = true
  }
  chmodSync(storageDir, 0o700)
  chmodSync(home, 0o700)
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  if (!existsSync(markerPath)) {
    writeMarker(home, BUILTIN_STORAGE_ID, input.profileID)
  }
  return { home, ownership: "plugin", created }
}

export type ManagedMigrationResult =
  | { status: "migrated"; from: string; to: string }
  | { status: "already-present" }
  | { status: "no-legacy-root" }
  | { status: "fallback-legacy"; from: string; errorCode?: string; message: string }

export function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code
  }
  return undefined
}

/**
 * Move the legacy managed gemini root once into `<builtinHome>/.gemini`.
 * Never copies credentials and never deletes data it did not move. Any rename
 * failure (such as EXDEV, EACCES, or EPERM) leaves the legacy root untouched
 * and returns `"fallback-legacy"` so the caller can stay in legacy mode.
 */
export function migrateLegacyManagedRoot(input: {
  builtinHome: string
  legacyRoot: string
  rename?: typeof renameSync
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): ManagedMigrationResult {
  const targetGeminiDir = join(input.builtinHome, ".gemini")
  if (existsSync(targetGeminiDir)) {
    return { status: "already-present" }
  }
  if (!existsSync(input.legacyRoot)) {
    return { status: "no-legacy-root" }
  }

  const rename = input.rename ?? renameSync
  try {
    mkdirSync(input.builtinHome, { recursive: true, mode: 0o700 })
    rename(input.legacyRoot, targetGeminiDir)
  } catch (err) {
    const errorCode = errnoCode(err)
    const message = err instanceof Error ? err.message : String(err)
    input.onDiagnostic?.("warn", "Failed to migrate legacy managed gemini root; staying in legacy mode", {
      from: input.legacyRoot,
      to: targetGeminiDir,
      ...(errorCode !== undefined ? { errorCode } : {}),
      error: message,
    })
    return {
      status: "fallback-legacy",
      from: input.legacyRoot,
      ...(errorCode !== undefined ? { errorCode } : {}),
      message,
    }
  }

  try {
    const markerPath = join(targetGeminiDir, MANAGED_MIGRATION_MARKER)
    writeFileSync(
      markerPath,
      JSON.stringify({ from: input.legacyRoot, migratedAt: new Date().toISOString() }),
      "utf8",
    )
    chmodSync(markerPath, 0o600)
  } catch (err) {
    input.onDiagnostic?.("warn", "Legacy managed gemini root migrated, but writing migration marker failed", {
      to: targetGeminiDir,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  input.onDiagnostic?.("debug", "Migrated legacy managed gemini root to built-in profile home", {
    from: input.legacyRoot,
    to: targetGeminiDir,
  })
  return { status: "migrated", from: input.legacyRoot, to: targetGeminiDir }
}

/**
 * Validate and prepare a named profile home.
 *
 * Without `configuredHome` a managed home is created under
 * `paths.profilesDir/<storageId>/home` where `storageId` is a stable UUID
 * decoupled from the mutable `profileID`, and marked as plugin-owned with a
 * version 2 owner marker. With a custom absolute path the directory is
 * accepted as user-owned when it already exists, or created without a marker
 * when it does not.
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
    const storageId = randomUUID()
    const storageDir = join(paths.profilesDir, storageId)
    const home = join(storageDir, "home")
    let created = false
    if (!existsSync(home)) {
      mkdirSync(home, { recursive: true, mode: 0o700 })
      chmodSync(storageDir, 0o700)
      chmodSync(home, 0o700)
      writeMarker(home, storageId, profileID)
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

function isPluginMarkerVersion(version: unknown): boolean {
  return version === OWNER_MARKER_VERSION_V1 || version === OWNER_MARKER_VERSION_V2
}

function markerMatches(home: string, profileID: string): boolean {
  const marker = readOwnerMarker(home)
  return (
    marker !== undefined &&
    isPluginMarkerVersion(marker.version) &&
    marker.profileId === profileID
  )
}

function writeMarker(home: string, storageId: string, profileID: string): void {
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  writeFileSync(
    markerPath,
    JSON.stringify({ version: OWNER_MARKER_VERSION_V2, storageId, profileId: profileID }),
    "utf8",
  )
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
  const record = parsed as { version?: unknown; storageId?: unknown; profileId?: unknown }
  if (typeof record.version !== "number" || typeof record.profileId !== "string") {
    return undefined
  }
  if (record.version === OWNER_MARKER_VERSION_V2) {
    if (typeof record.storageId !== "string" || record.storageId.length === 0) {
      return undefined
    }
    return { version: record.version, storageId: record.storageId, profileId: record.profileId }
  }
  const marker: OwnerMarker = { version: record.version, profileId: record.profileId }
  if (typeof record.storageId === "string") {
    marker.storageId = record.storageId
  }
  return marker
}

/**
 * Atomically update the profile id recorded in a plugin owner marker, for both
 * legacy v1 (`{ version: 1, profileId }`) and v2 (`{ version: 2, storageId,
 * profileId }`) markers. The physical directory path is left untouched so
 * renaming a profile never moves its home on disk.
 *
 * Throws with a structured error code (`ERR_OWNER_MARKER_MISSING`,
 * `ERR_OWNER_MARKER_VERSION`, `ERR_OWNER_MARKER_MISMATCH`) when the home has no
 * valid plugin marker, carries an unknown marker version, or the marker's
 * profile id does not match `oldProfileID`, so user-owned directories are never
 * corrupted.
 */
export function updateOwnerMarkerProfileId(
  home: string,
  oldProfileID: string,
  newProfileID: string,
): void {
  const marker = readOwnerMarker(home)
  if (marker === undefined) {
    throw new Error(
      `ERR_OWNER_MARKER_MISSING: no plugin owner marker at ${home}; refusing to update profile id`,
    )
  }
  if (!isPluginMarkerVersion(marker.version)) {
    throw new Error(
      `ERR_OWNER_MARKER_VERSION: unknown owner marker version ${marker.version} at ${home}`,
    )
  }
  if (marker.profileId !== oldProfileID) {
    throw new Error(
      `ERR_OWNER_MARKER_MISMATCH: owner marker at ${home} is for profile "${marker.profileId}", not "${oldProfileID}"`,
    )
  }

  const next: { version: number; storageId?: string; profileId: string } = {
    version: marker.version,
    profileId: newProfileID,
  }
  if (marker.version === OWNER_MARKER_VERSION_V2 && typeof marker.storageId === "string") {
    next.storageId = marker.storageId
  }

  const markerPath = join(home, OWNER_MARKER_FILENAME)
  const tmpPath = join(home, `.${OWNER_MARKER_FILENAME}.tmp-${randomUUID()}`)
  writeFileSync(tmpPath, JSON.stringify(next), "utf8")
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, markerPath)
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
  if (!isPluginMarkerVersion(marker.version) || marker.profileId !== profileID) {
    return "not-owned"
  }

  rmSync(home, { recursive: true, force: true })
  return "removed"
}

export interface StagingAccountHome {
  stagingID: string
  stagingDir: string
  home: string
}

/**
 * Allocate an isolated staging login home under
 * `<profilesDir>/.staging-<uuid>/home` with mode 0700 on created directories.
 */
export function createStagingAccountHome(paths: PluginPaths): StagingAccountHome {
  const stagingID = randomUUID()
  const stagingDir = join(paths.profilesDir, `${STAGING_PREFIX}${stagingID}`)
  const home = join(stagingDir, "home")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  chmodSync(paths.profilesDir, 0o700)
  chmodSync(stagingDir, 0o700)
  chmodSync(home, 0o700)
  return { stagingID, stagingDir, home }
}

const NO_TOKEN_RESULT: SwapStagingTokensResult = {
  ok: false,
  code: "no-token",
  message: "No OAuth token files found in staging account home. Use Re-auth on the existing account instead.",
}

/**
 * Atomically promote `<profilesDir>/.staging-<stagingID>` to
 * `<profilesDir>/<stagingID>` and write a v2 owner marker (mode 0600) inside
 * the promoted home. Symlinked staging directories are rejected.
 */
export function promoteStagingAccountHome(input: {
  paths: PluginPaths
  stagingID: string
}): { accountID: string; home: string } {
  if (!STAGING_ID_REGEX.test(input.stagingID)) {
    throw new Error(`invalid staging account id: "${input.stagingID}"`)
  }
  const stagingDir = join(input.paths.profilesDir, `${STAGING_PREFIX}${input.stagingID}`)
  let stat: Stats
  try {
    stat = lstatSync(stagingDir)
  } catch (err) {
    throw new Error(
      `staging directory missing for "${input.stagingID}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`staging directory must not be a symlink and must be a directory: ${stagingDir}`)
  }

  const stagingHome = join(stagingDir, "home")
  let homeStat: Stats
  try {
    homeStat = lstatSync(stagingHome)
  } catch (err) {
    throw new Error(
      `staging home missing for "${input.stagingID}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new Error(`staging home must not be a symlink and must be a directory: ${stagingHome}`)
  }

  const targetDir = join(input.paths.profilesDir, input.stagingID)
  renameSync(stagingDir, targetDir)
  const home = join(targetDir, "home")
  chmodSync(targetDir, 0o700)
  chmodSync(home, 0o700)
  writeMarker(home, input.stagingID, input.stagingID)
  return { accountID: input.stagingID, home }
}

export type SwapStagingTokensResult =
  | { ok: true; moved: string[] }
  | { ok: false; code: "no-token" | "rename-failed"; message: string }

function assertNotSymlinkDir(dir: string): "ok" | "missing" | "invalid" {
  let stat: Stats
  try {
    stat = lstatSync(dir)
  } catch {
    return "missing"
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return "invalid"
  }
  return "ok"
}

/**
 * Move every regular non-symlink file matching `antigravity-oauth-token*` from
 * `<stagingHome>/.gemini/antigravity-cli/` into
 * `<targetHome>/.gemini/antigravity-cli/` using `rename` (never copying).
 */
export function swapStagingTokensIntoHome(input: {
  stagingHome: string
  targetHome: string
  rename?: typeof renameSync
}): SwapStagingTokensResult {
  const stagingGeminiDir = join(input.stagingHome, ".gemini")
  const stagingCliDir = join(stagingGeminiDir, "antigravity-cli")
  if (assertNotSymlinkDir(stagingGeminiDir) !== "ok" || assertNotSymlinkDir(stagingCliDir) !== "ok") {
    return NO_TOKEN_RESULT
  }

  let entries: string[]
  try {
    entries = readdirSync(stagingCliDir)
  } catch {
    return NO_TOKEN_RESULT
  }

  const candidates: string[] = []
  for (const name of entries) {
    if (!name.startsWith(TOKEN_FILE_PREFIX)) {
      continue
    }
    const candidatePath = join(stagingCliDir, name)
    let stat: Stats
    try {
      stat = lstatSync(candidatePath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue
    }
    candidates.push(name)
  }

  if (candidates.length === 0) {
    return NO_TOKEN_RESULT
  }

  const targetGeminiDir = join(input.targetHome, ".gemini")
  const targetCliDir = join(targetGeminiDir, "antigravity-cli")
  const geminiStatus = assertNotSymlinkDir(targetGeminiDir)
  const cliStatus = assertNotSymlinkDir(targetCliDir)
  if (geminiStatus === "invalid" || cliStatus === "invalid") {
    return {
      ok: false,
      code: "rename-failed",
      message: "Target account credential directory is not a regular directory. Use Re-auth on the existing account instead.",
    }
  }

  if (cliStatus === "missing") {
    mkdirSync(targetCliDir, { recursive: true, mode: 0o700 })
    if (geminiStatus === "missing") {
      chmodSync(targetGeminiDir, 0o700)
    }
    chmodSync(targetCliDir, 0o700)
  }

  const rename = input.rename ?? renameSync
  const moved: string[] = []
  for (const name of candidates) {
    const src = join(stagingCliDir, name)
    const dst = join(targetCliDir, name)
    try {
      rename(src, dst)
      moved.push(name)
    } catch (err) {
      const code = errnoCode(err)
      const detail = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        code: "rename-failed",
        message: `Failed to move OAuth token into existing account home (${code ?? "unknown"}: ${detail}). Use Re-auth on the existing account instead.`,
      }
    }
  }

  return { ok: true, moved }
}

/**
 * Remove a staging account directory without following symlinks. Missing paths
 * and symlinked paths are ignored safely.
 */
export function removeStagingAccountHome(stagingDir: string): void {
  let stat: Stats
  try {
    stat = lstatSync(stagingDir)
  } catch {
    return
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return
  }
  rmSync(stagingDir, { recursive: true, force: true })
}

/**
 * Prune stale `<profilesDir>/.staging-*` directories older than `maxAgeMs`
 * (default 1 hour) that are not in `activeIDs`, never following symlinks.
 */
export function pruneStaleStagingHomes(
  paths: PluginPaths,
  options?: { activeIDs?: ReadonlySet<string>; maxAgeMs?: number; nowMs?: number },
): number {
  if (assertNotSymlinkDir(paths.profilesDir) !== "ok") {
    return 0
  }
  let entries: string[]
  try {
    entries = readdirSync(paths.profilesDir)
  } catch {
    return 0
  }

  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_STAGING_MAX_AGE_MS
  const nowMs = options?.nowMs ?? Date.now()
  const activeIDs = options?.activeIDs
  let pruned = 0

  for (const entry of entries) {
    if (!entry.startsWith(STAGING_PREFIX)) {
      continue
    }
    const stagingID = entry.slice(STAGING_PREFIX.length)
    if (activeIDs?.has(stagingID)) {
      continue
    }
    const fullPath = join(paths.profilesDir, entry)
    let stat: Stats
    try {
      stat = lstatSync(fullPath)
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      continue
    }
    if (nowMs - stat.mtimeMs < maxAgeMs) {
      continue
    }
    try {
      rmSync(fullPath, { recursive: true, force: true })
      pruned += 1
    } catch {
      continue
    }
  }

  return pruned
}
