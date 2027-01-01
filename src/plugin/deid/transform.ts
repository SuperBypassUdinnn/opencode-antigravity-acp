// Vendored from the OpenCode deid plugin; read-path trim; keep in sync upstream.
// Purpose: DeidEngine read path: pseudonymize, restore, restoreShape, hasUnknownTokens, findValueSpans, plus buildEngine and the EphemeralShapeHook contract; no vault writes.
// Data & Logic Flow: buildEngine consumes byValue/byToken maps and returns a DeidEngine; pseudonymize masks vault values and secrets case-insensitively; restore prefers recorded variants unless canonical; hasUnknownTokens detects un-restorable shapes; findValueSpans returns non-overlapping sorted spans of vault value matches.
// Key Components: DeidEngine, EphemeralShapeHook, buildEngine

import { PLACEHOLDER_RE, placeholderFor } from "./vault"
import { findSecretSpans } from "./secrets"
import type { CompiledSecretPrefix } from "./secrets"
import { wellFormedShapeRegex } from "./shape-patterns"
import type { SecretShapeEntry } from "./secret-state"

export interface DeidEngine {
  pseudonymize(text: string): string;
  restore(text: string, canonical?: boolean): string;
  /**
   * Restore a single marker-wrapped shape (placeholder or token). With
   * canonical=true the vault's stored case wins over any recorded variant;
   * display-side restore uses this so identity strings keep their canonical
   * case. Defaults to false: execution-side restore prefers the recorded
   * variant so text matches what is actually on disk.
   */
  restoreShape(shape: string, canonical?: boolean): string;
  hasUnknownTokens(text: string): boolean;
  /**
   * Locate non-overlapping, sorted spans of every vault value occurrence in
   * `text`, matched case-insensitively against the lowercased `byValue` keys
   * with longest-value preference at equal start indexes.
   */
  findValueSpans(text: string): Array<{ index: number; length: number }>;
}

/**
 * Optional hook supplied to `buildEngine` so an ephemeral secret-shape store
 * can be seeded from previously persisted shapes and notified when a fresh
 * shape is allocated for a newly detected secret.
 */
export interface EphemeralShapeHook {
  /**
   * Shapes to pre-seed into the engine's taken set. Each entry whose shape is
   * not already taken is registered before any masking runs, so allocation of
   * new shapes never collides with it. First entry wins for a given shape;
   * conflicting or duplicate shapes are skipped.
   */
  initial?: SecretShapeEntry[];
  /**
   * Fired exactly once, the first time a shape is allocated for a secret
   * value. Not fired on cache hits, and not fired for pre-seeded entries.
   */
  onNewShape?: (entry: SecretShapeEntry) => void;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boundaryGuarded(value: string): string {
  return `(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`;
}

// Values that look credential-shaped but are never secrets, per engine policy.
const NON_SECRET_LITERALS = new Set([
  "true", "false", "null", "none", "undefined", "localhost", "example",
  "changeme", "placeholder", "redacted",
]);

function isSingleRepeatedChar(value: string): boolean {
  if (value.length === 0) return false;
  const first = value[0];
  for (let i = 1; i < value.length; i += 1) {
    if (value[i] !== first) return false;
  }
  return true;
}

/**
 * Identity value types whose canonical spelling is part of filesystem paths.
 * Case variants are never recorded for them: restore must always return the
 * vault's stored (on-disk) casing so restored paths resolve (P-20261207-02).
 */
const VARIANT_EXEMPT_TYPES = new Set<string>(["user", "host"]);

export function buildEngine(
  maps: ReturnType<typeof import("./vault").buildMaps>,
  extraPatterns: string[],
  secretIgnores: RegExp[] = [],
  secretPrefixes: CompiledSecretPrefix[] = [],
  ephemeral?: EphemeralShapeHook,
): DeidEngine {
  const { byValue, byToken } = maps;

  // Ephemeral per-engine state: detected credentials are replaced with
  // stable placeholder shapes that live only in this process and are never
  // persisted to the vault.
  const secretsByShape = new Map<string, string>(); // shape -> value
  const shapeBySecret = new Map<string, string>();  // value -> shape
  const taken = new Set<string>(byToken.keys());

  // Seed ephemeral state from previously persisted shapes. Each entry whose
  // shape is not already taken is registered before any masking runs, so
  // allocation of new shapes never collides with it. Conflicting or duplicate
  // shapes are skipped (first entry wins at process level).
  for (const entry of ephemeral?.initial ?? []) {
    if (taken.has(entry.shape)) continue;
    secretsByShape.set(entry.shape, entry.value);
    shapeBySecret.set(entry.value, entry.shape);
    taken.add(entry.shape);
  }

  // Case variants observed at mask time, keyed by the model-facing shape that
  // replaced the matched text. Matching is case-insensitive, so an occurrence
  // whose case differs from the stored value still gets masked. Execution-side
  // restore (execute.before, shell) prefers the recorded variant so commands
  // reproduce the case that is actually present on disk (folder names, logins,
  // and paths are case-sensitive on this filesystem). Display-side restore
  // (http.response) passes canonical=true to skip variants and always show the
  // vault's stored case, so identity strings such as repo names in URLs render
  // consistently instead of inheriting derived lowercase forms (package names,
  // slugs) seen earlier in the session. Last occurrence wins: the most recent
  // text in the conversation is the one the model is most likely referencing.
  const variants = new Map<string, string>();

  // All value keys are matched case-insensitively (byValue keys are already
  // lowercased); the stored value provides the canonical case for restore.
  const valueKeys = [...byValue.keys()];
  // Longest values first so alternation prefers the longest match at each position.
  valueKeys.sort((a, b) => b.length - a.length);

  // Extra patterns stay case-sensitive: they are user-provided regex sources
  // matched exactly as written.
  const caseSensitiveRegex =
    extraPatterns.length > 0 ? new RegExp(extraPatterns.join("|"), "g") : null;

  const ciSources = valueKeys.map(boundaryGuarded);
  const caseInsensitiveRegex =
    ciSources.length > 0 ? new RegExp(ciSources.join("|"), "gi") : null;

  // Same alternation as tokenShape, but a separate instance so hasUnknownTokens
  // keeps its own lastIndex. Unguarded: a shape adjacent to word characters
  // (for example id_<shape>.pem) still resolves.
  const restoreRegex = wellFormedShapeRegex();

  // Matches both the legacy token shape (<<LABEL_N>>) and the placeholder shape
  // (marker-wrapped lowercase hex, \u00a7<hex>\u00a7). A match absent from byToken means a
  // value the engine cannot restore, so restore fails closed.
  const tokenShape = wellFormedShapeRegex();

  function recordVariant(
    entry: { type: string; model: string; value: string },
    matched: string,
  ): void {
    // Identity types whose values live inside filesystem paths (usernames,
    // hostnames) never record case variants: a mixed-case occurrence in any
    // flowing text would permanently redirect execution-side restore to a
    // path that does not exist on the case-sensitive filesystem
    // (P-20261207-02). The canonical vault value is the on-disk spelling.
    if (VARIANT_EXEMPT_TYPES.has(entry.type)) return;
    if (matched !== entry.value) variants.set(entry.model, matched);
  }

  function pseudonymize(text: string): string {
    let result = text;
    if (caseSensitiveRegex) {
      result = result.replace(caseSensitiveRegex, (match) => {
        const entry = byValue.get(match.toLowerCase());
        if (!entry) return match;
        recordVariant(entry, match);
        return entry.model;
      });
    }
    if (caseInsensitiveRegex) {
      result = result.replace(caseInsensitiveRegex, (match) => {
        const entry = byValue.get(match.toLowerCase());
        if (!entry) return match;
        recordVariant(entry, match);
        return entry.model;
      });
    }
    return maskSecrets(result);
  }

  // Returns a stable placeholder shape for a secret value, allocating a new
  // one on first use and registering it in both maps and the taken set so it
  // can never collide with a vault token or another ephemeral shape.
  function secretShape(value: string): string {
    const existing = shapeBySecret.get(value);
    if (existing !== undefined) return existing;
    let shape = placeholderFor(value, taken);
    if (shape === null) {
      // Fallback for a value at or above 3 code points that placeholderFor
      // could not place: the smallest unused <<SECRET_n>> shape.
      let n = 0;
      let candidate: string;
      do {
        candidate = `<<SECRET_${n}>>`;
        n += 1;
      } while (taken.has(candidate));
      shape = candidate;
    }
    shapeBySecret.set(value, shape);
    secretsByShape.set(shape, value);
    taken.add(shape);
    ephemeral?.onNewShape?.({
      shape,
      value,
      created: new Date().toISOString(),
    });
    return shape;
  }

  // Applies the engine policy filter to detected spans and replaces each
  // accepted secret with its shape, right-to-left so earlier offsets stay
  // valid. Returns the input unchanged when no span survives the filter.
  function maskSecrets(text: string): string {
    const spans = findSecretSpans(text, secretPrefixes);
    if (spans.length === 0) return text;
    let result = text;
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const span = spans[i]!;
      const { index, length, value } = span;
      // Policy filter, in order: placeholder/token shape, non-secret literal,
      // then a single repeated character.
      if (PLACEHOLDER_RE.test(value)) continue;
      tokenShape.lastIndex = 0;
      if (tokenShape.test(value)) continue;
      if (NON_SECRET_LITERALS.has(value)) continue;
      if (isSingleRepeatedChar(value)) continue;
      if (secretIgnores.some((pattern) => pattern.test(span.value))) continue;
      const shape = secretShape(value);
      result = result.slice(0, index) + shape + result.slice(index + length);
    }
    return result;
  }

  function restoreShape(shape: string, canonical = false): string {
    if (!canonical) {
      const variant = variants.get(shape);
      if (variant !== undefined) return variant;
      const entry = byToken.get(shape);
      if (entry) return entry.value;
      const secret = secretsByShape.get(shape);
      if (secret !== undefined) return secret;
      return shape;
    }
    const entry = byToken.get(shape);
    return entry ? entry.value : shape;
  }

  function restore(text: string, canonical = false): string {
    // Wrapped, not passed as the replacer directly: String.replace calls the
    // replacer with (match, offset, string), and an offset would be coerced
    // into a truthy canonical flag.
    return text.replace(restoreRegex, (match) => restoreShape(match, canonical));
  }

  function hasUnknownTokens(text: string): boolean {
    // Reset lastIndex so repeated calls always scan from position 0. The g-flag
    // regex is reused across calls, and an early return leaves lastIndex
    // advanced, which would otherwise cause false negatives on later calls.
    tokenShape.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenShape.exec(text)) !== null) {
      if (!byToken.has(match[0]) && !secretsByShape.has(match[0])) return true;
    }
    return false;
  }

  function findValueSpans(text: string): Array<{ index: number; length: number }> {
    if (!caseInsensitiveRegex || text.length === 0) return [];
    const spans: Array<{ index: number; length: number }> = [];
    caseInsensitiveRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = caseInsensitiveRegex.exec(text)) !== null) {
      const length = match[0].length;
      if (length === 0) {
        caseInsensitiveRegex.lastIndex += 1;
        continue;
      }
      spans.push({ index: match.index, length });
    }
    return spans;
  }

  return { pseudonymize, restore, restoreShape, hasUnknownTokens, findValueSpans };
}
