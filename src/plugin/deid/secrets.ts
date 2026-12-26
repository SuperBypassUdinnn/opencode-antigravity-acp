// Vendored from the OpenCode deid plugin (~/.config/opencode/plugins/deid), trimmed to the read path; keep in sync when the upstream engine changes.
// Purpose: Credential-prefix detection: built-in secret patterns, custom prefix compilation, PEM body scanning, assignment-context detection, and non-overlapping span reporting; no vault writes.
// Data & Logic Flow: compileSecretPrefixes turns vault secret_prefixes into patterns; findSecretSpans scans text for all families, applies left/right boundary guards, de-duplicates overlaps (earlier start wins, longer on ties), and returns sorted SecretSpan[].
// Key Components: SecretSpan, CompiledSecretPrefix, findSecretSpans, compileSecretPrefixes

/**
 * Credential-prefix detector.
 *
 * Scans text for known secret prefixes (GitHub tokens, AWS key IDs, JWTs,
 * PEM private-key blocks, etc.) and for user-registered prefixes from the
 * vault's `secret_prefixes` list, and returns non-overlapping spans describing
 * each match. All fixtures are obviously fake placeholders; no real credential
 * material of any provider is embedded here.
 */

import { DeidVaultError, SECRET_PREFIX_RE } from "./vault";

export interface SecretSpan {
  index: number;
  length: number;
  value: string;
}

// One module-level RegExp per family, all with the g flag. The left boundary
// guard is applied at match time so a prefix cannot match inside a longer
// identifier.
const SECRET_PATTERNS: RegExp[] = [
  // GitHub token: classic (ghp_), OAuth (gho_), user (ghu_), app (ghs_),
  // and refresh (ghr_).
  /gh[pousr]_[A-Za-z0-9_]{36,}/g,
  // GitHub fine-grained personal access token.
  /github_pat_[A-Za-z0-9_]{22,}/g,
  // Anthropic API key.
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  // OpenAI project-scoped key.
  /sk-proj-[A-Za-z0-9_-]{20,}/g,
  // Generic OpenAI-style key.
  /sk-[A-Za-z0-9_-]{20,}/g,
  // AWS access key ID: the four-character prefix families AWS issues, then
  // sixteen uppercase alphanumerics.
  /(?:AKIA|ASIA|A3T[A-Z0-9]|AGPA|AIDA|AROA|ANPA|ANVA)[A-Z0-9]{16}/g,
  // Slack bot, user, app, refresh, and legacy token.
  /xox[abprs]-[A-Za-z0-9_-]{10,}/g,
  // Google API key.
  /AIza[A-Za-z0-9_-]{35,}/g,
  // GitLab personal access token.
  /glpat-[A-Za-z0-9_-]{20,}/g,
  // npm token.
  /npm_[A-Za-z0-9]{36,}/g,
  // PyPI token.
  /pypi-[A-Za-z0-9_-]{20,}/g,
  // Stripe secret or restricted live key.
  /(?:sk|rk)_live_[A-Za-z0-9]{20,}/g,
  // JWT: three base64url segments of 10+ characters each, the first
  // segment (the JOSE header) eyJ-prefixed, i.e. the base64url of `{`.
  /eyJ[A-Za-z0-9_-]{7,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // Bearer header: match keyword + whitespace, report only the token (20+ chars).
  /Bearer\s+[A-Za-z0-9._-]{20,}/g,
];

/**
 * A compiled custom credential prefix: the literal prefix plus the tail
 * pattern, and the prefix length used to apply the digit requirement to the
 * tail only.
 */
export interface CompiledSecretPrefix {
  pattern: RegExp;
  prefixLength: number;
}

// Tail after a custom prefix: at least 16 characters from the credential
// charset. The prefix itself is user-supplied literal text, so escapeLiteral
// keeps its characters from becoming regex syntax.
const SECRET_TAIL = "[A-Za-z0-9_-]{16,}";
const DIGIT = /[0-9]/;

function escapeLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile the vault's `secret_prefixes` into detection patterns. Each pattern
 * matches the literal prefix followed by a tail of at least 16 characters from
 * [A-Za-z0-9_-]; the caller requires a digit in that tail. Throws
 * DeidVaultError naming the offending entry when a prefix is not valid, so the
 * plugin enters failing-hook mode instead of silently masking nothing.
 * An absent list yields [].
 */
export function compileSecretPrefixes(
  sources: string[] | undefined,
): CompiledSecretPrefix[] {
  const compiled: CompiledSecretPrefix[] = [];
  for (const source of sources ?? []) {
    if (typeof source !== "string" || !SECRET_PREFIX_RE.test(source)) {
      throw new DeidVaultError(
        `invalid secret prefix ${JSON.stringify(source)}: expected 1-32 chars from [A-Za-z0-9_.:/+@-]`,
      );
    }
    compiled.push({
      pattern: new RegExp(escapeLiteral(source) + SECRET_TAIL, "g"),
      prefixLength: source.length,
    });
  }
  return compiled;
}

function hasLeftBoundary(text: string, start: number): boolean {
  // Mirrors the `(?<![A-Za-z0-9_])` left boundary guard: the character
  // immediately before the match must not be an identifier character.
  return start === 0 || !/[A-Za-z0-9_]/.test(text[start - 1]!);
}

function hasRightBoundary(text: string, end: number): boolean {
  // Mirrors the `(?![A-Za-z0-9_])` right boundary guard: the character
  // immediately after the match must not be an identifier character.
  return end === text.length || !/[A-Za-z0-9_]/.test(text[end]!);
}

function overlaps(a: SecretSpan, b: SecretSpan): boolean {
  return a.index < b.index + b.length && b.index < a.index + a.length;
}

/**
 * Report a regex match as a span. For Bearer headers only the token after the
 * keyword is reported (index and value describe the token, not the header).
 */
function regexMatchSpan(
  match: RegExpExecArray,
  text: string,
): SecretSpan | null {
  let value = match[0];
  let index = match.index;
  const bearer = /^Bearer\s+([A-Za-z0-9._-]+)$/.exec(value);
  if (bearer) {
    index = match.index + match[0].length - bearer[1]!.length;
    value = bearer[1]!;
  }
  return { index, length: value.length, value };
}

// PEM private-key block scan.
//
// Header: -----BEGIN <type> PRIVATE KEY-----
// Footer: -----END <type> PRIVATE KEY-----
// Body lines between them: 20+ base64 characters, allowing a trailing = or ==.
const PEM_HEADER = /^-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----$/;
const PEM_FOOTER = /^-----END (?:[A-Z]+ )?PRIVATE KEY-----$/;
const PEM_BODY = /^[A-Za-z0-9+\/]{20,}={0,2}$/;

function pemSpans(text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  const lines = text.split("\n");
  let inBlock = false;
  let blockStart = 0; // character index of the current line's start

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineStart = blockStart;
    blockStart += line.length + 1; // +1 for the "\n" separator

    if (!inBlock) {
      if (PEM_HEADER.test(line)) {
        inBlock = true;
      }
      continue;
    }

    if (PEM_FOOTER.test(line)) {
      inBlock = false;
      continue;
    }

    if (PEM_BODY.test(line)) {
      spans.push({ index: lineStart, length: line.length, value: line });
    }
  }

  return spans;
}

// Assignment-context credential detection.
//
// Matches `key=value`, `key: value`, and `key => value`, optionally prefixed by
// `export ` or `set `, with optional single/double quotes around the key and/or
// the value. Capture group 1 is the value only. The pattern carries the `d`
// (hasIndices) flag so the value's exact offset comes from match.indices[1]
// rather than indexOf on the matched text. The value ends at a delimiter
// (whitespace, comma, semicolon, closing quote, closing paren, angle bracket,
// or end of text) expressed as a lookahead so the delimiter is neither
// consumed nor part of the span. The paren/angle exclusions keep type
// annotations like `token: Promise<void>` from capturing `string):` as an
// 8-character credential-shaped value (P-20261209-06).
// The value charset excludes the backslash: in JSON-encoded text a backslash
// is escape syntax, and swallowing the `\` of an escaped quote corrupts the
// surrounding JSON (observed as provider-side "expected `,` or `}`" errors).
const ASSIGNMENT_KEYS = [
  "api", "apikey", "api_key", "app_key", "secret", "secret_key",
  "private_key", "signing_key", "access_key", "access_token",
  "refresh_token", "session_token", "auth_token", "auth_key",
  "token", "password", "passwd", "pwd", "credential",
  "client_secret", "client_id",
];
// Digest-key names (hash, sha, sha1, sha256, sha512, checksum, digest,
// etag, md5, commit, revision) are deliberately absent: they are never
// credential keys. A 64-character hex digest under `sha256 =` would
// otherwise match the value pattern and look like a key.
const ASSIGNMENT = new RegExp(
  `(?:export\\s+|set\\s+)?["']?(?:${ASSIGNMENT_KEYS.join("|")})["']?\\s*(?:=>|[:=])\\s*["']?([^\\s"',;>\\\\()<>]{8,512})(?=[\\s,;"'\\\\]|$)`,
  "gid",
);

function assignmentSpans(text: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  ASSIGNMENT.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASSIGNMENT.exec(text)) !== null) {
    if (!hasLeftBoundary(text, match.index)) continue;
    const indices = match.indices?.[1];
    if (!indices) continue;
    const [start, end] = indices;
    const value = text.slice(start, end);
    // Reject values that are references, paths, or interpolations.
    if (
      value.startsWith("$") ||
      value.startsWith("%") ||
      value.startsWith("/") ||
      value.startsWith("~") ||
      /^\$\{.*\}$/.test(value)
    ) {
      continue;
    }
    // The value must contain at least one letter and at least one digit or
    // symbol (anything that is not a letter).
    if (!/[A-Za-z]/.test(value) || !/[^A-Za-z]/.test(value)) continue;
    // Length bounds are enforced by the pattern ({8,512}); reassert for
    // clarity and safety.
    if (value.length < 8 || value.length > 512) continue;
    const span = { index: start, length: end - start, value };
    if (!hasRightBoundary(text, span.index + span.length)) continue;
    spans.push(span);
  }
  return spans;
}

/**
 * Find all non-overlapping secret spans in `text`, sorted by `index`.
 *
 * Every built-in pattern runs over the text; matches are collected (left
 * boundary guard applied), then custom-prefix matches, PEM body lines and
 * assignment-context values are added. A custom-prefix match must carry at
 * least one digit in its tail: `_` and `-` cannot distinguish a credential
 * from ordinary prose, and a digit is what real keys carry. The combined list
 * is sorted by start index and de-duplicated by dropping overlaps: earlier
 * start wins; on an equal start the longer span wins.
 */
export function findSecretSpans(
  text: string,
  customPrefixes: CompiledSecretPrefix[] = [],
): SecretSpan[] {
  const spans: SecretSpan[] = [];

  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (!hasLeftBoundary(text, match.index)) continue;
      const span = regexMatchSpan(match, text);
      if (!span || !hasRightBoundary(text, span.index + span.length)) continue;
      spans.push(span);
    }
  }

  for (const { pattern, prefixLength } of customPrefixes) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (!hasLeftBoundary(text, match.index)) continue;
      const value = match[0];
      if (!DIGIT.test(value.slice(prefixLength))) continue;
      spans.push({ index: match.index, length: value.length, value });
    }
  }

  for (const span of pemSpans(text)) {
    spans.push(span);
  }

  for (const span of assignmentSpans(text)) {
    spans.push(span);
  }

  spans.sort((a, b) => a.index - b.index);

  const result: SecretSpan[] = [];
  for (const span of spans) {
    const last = result[result.length - 1];
    if (!last || !overlaps(last, span)) {
      result.push(span);
    } else if (span.index === last.index && span.length > last.length) {
      // Equal start: keep the longer span.
      result[result.length - 1] = span;
    }
    // Otherwise last started earlier (spans are sorted by index), so keep
    // last and drop the later-starting overlapping span.
  }

  return result;
}
