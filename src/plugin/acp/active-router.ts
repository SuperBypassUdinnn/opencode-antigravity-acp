// Purpose: Per-location indirection between aisdk fetch closures and the
// currently registered profile router for that OpenCode location, so a plugin
// reload never strands an in-flight turn on a disposed manager and sibling
// locations never hijack each other's router, permission, or form closures.
// Data & Logic Flow: setup registers its router fetch under ctx.location.directory
// and receives a monotonic generation token; http.request closures call
// activeFetch(locationKey), which always delegates to the newest registered
// fetch for that location. A cleanup removes the location entry only when it
// still owns the newest generation, so an old cleanup running after a newer
// setup cannot drop the live router and closing a sibling location never
// disturbs another location. The store lives on globalThis because a plugin
// reload may re-evaluate the module graph (fresh require.cache), and a
// module-local store would strand closures bound to the previous module
// instance. Session continuity across a reload comes from the persisted
// session bindings and ACP session-map records, which the next manager
// replays; no state is carried beyond the shared fetch references.
// Key Components: setActiveRouter, clearActiveRouter, activeFetch,
// DISPOSED_MESSAGE

import type { AcpTransport } from "./transport"

export const DISPOSED_MESSAGE = "Antigravity plugin has been disposed"

export type AcpFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * Resolves the profile stack for a turn at a given location. Mirrors
 * `ProfileRequestRouter.resolveTurnStack` but is exposed through the
 * location-scoped active registry so aisdk fetch closures can start
 * structured turns without holding a direct router reference.
 */
export type TurnStackResolver = (
  sessionID: string | undefined,
  modelId: string,
) => Promise<{ stack: { transport: Pick<AcpTransport, "startStructuredTurn"> } }>

interface RouterEntry {
  fetch: AcpFetch
  generation: number
}

interface RouterStore {
  entries: Map<string, RouterEntry>
  nextGeneration: number
}

const DEFAULT_LOCATION_KEY = ""

declare global {
  // Shared through globalThis so every evaluation of this module (the host
  // deletes require.cache entries on plugin reload) sees one per-location map.
  // oxlint-disable-next-line no-var
  var __opencodeAntigravityAcpActiveRouters: RouterStore | undefined
}

function store(): RouterStore {
  globalThis.__opencodeAntigravityAcpActiveRouters ??= {
    entries: new Map<string, RouterEntry>(),
    nextGeneration: 0,
  }
  return globalThis.__opencodeAntigravityAcpActiveRouters
}

/**
 * Registers the fetch of the active plugin generation for a location and
 * returns the monotonic generation token its cleanup must present.
 */
export function setActiveRouter(fetch: AcpFetch, locationKey = DEFAULT_LOCATION_KEY): number {
  const s = store()
  s.nextGeneration += 1
  const generation = s.nextGeneration
  s.entries.set(locationKey, { fetch, generation })
  return generation
}

/**
 * Unregisters the fetch for a location when the calling generation is still
 * the newest one for that location. A stale cleanup is a no-op.
 */
export function clearActiveRouter(token: number, locationKey = DEFAULT_LOCATION_KEY): void {
  const s = store()
  const entry = s.entries.get(locationKey)
  if (entry === undefined || token !== entry.generation) return
  s.entries.delete(locationKey)
}

/**
 * The newest registered ACP fetch for a location. Throws the disposed
 * diagnostic when no generation is registered for that location (before setup
 * or after teardown), so the failure is honest instead of routing elsewhere.
 */
export function activeFetch(locationKey = DEFAULT_LOCATION_KEY): AcpFetch {
  const entry = store().entries.get(locationKey)
  if (entry === undefined) {
    throw new Error(DISPOSED_MESSAGE)
  }
  return entry.fetch
}

interface TurnResolverEntry {
  resolver: TurnStackResolver
  generation: number
}

interface TurnResolverStore {
  entries: Map<string, TurnResolverEntry>
  nextGeneration: number
}

declare global {
  // Shared through globalThis so every evaluation of this module (the host
  // deletes require.cache entries on plugin reload) sees one per-location map.
  // oxlint-disable-next-line no-var
  var __opencodeAntigravityAcpActiveTurnResolvers: TurnResolverStore | undefined
}

function turnStore(): TurnResolverStore {
  globalThis.__opencodeAntigravityAcpActiveTurnResolvers ??= {
    entries: new Map<string, TurnResolverEntry>(),
    nextGeneration: 0,
  }
  return globalThis.__opencodeAntigravityAcpActiveTurnResolvers
}

/**
 * Registers the turn resolver of the active plugin generation for a location
 * and returns the monotonic generation token its cleanup must present.
 */
export function setActiveTurnResolver(resolver: TurnStackResolver, locationKey = DEFAULT_LOCATION_KEY): number {
  const s = turnStore()
  s.nextGeneration += 1
  const generation = s.nextGeneration
  s.entries.set(locationKey, { resolver, generation })
  return generation
}

/**
 * Unregisters the turn resolver for a location when the calling generation is
 * still the newest one for that location. A stale cleanup is a no-op.
 */
export function clearActiveTurnResolver(token: number, locationKey = DEFAULT_LOCATION_KEY): void {
  const s = turnStore()
  const entry = s.entries.get(locationKey)
  if (entry === undefined || token !== entry.generation) return
  s.entries.delete(locationKey)
}

/**
 * The newest registered turn resolver for a location. Throws the disposed
 * diagnostic when no generation is registered for that location (before setup
 * or after teardown), so the failure is honest instead of routing elsewhere.
 */
export function activeTurnResolver(locationKey = DEFAULT_LOCATION_KEY): TurnStackResolver {
  const entry = turnStore().entries.get(locationKey)
  if (entry === undefined) {
    throw new Error(DISPOSED_MESSAGE)
  }
  return entry.resolver
}
