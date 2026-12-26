// Vendored from the OpenCode deid plugin; read-path trim; keep in sync upstream.
// Purpose: Read-only vault core: vault validation, loadVault, buildMaps, vaultPath, placeholder allocation; no vault writes.
// Data & Logic Flow: loadVault reads and validates $DEID_VAULT_PATH; buildMaps derives byValue/byToken lookup maps; placeholderFor allocates collision-free shapes; compileSecretIgnores compiles user ignore regexes.
// Key Components: Vault, VaultValue, DeidVaultError, loadVault, buildMaps, vaultPath, placeholderFor, PLACEHOLDER_RE, compileSecretIgnores

import * as os from "node:os"
import { join } from "node:path"
import * as crypto from "node:crypto"
import { readFileSync } from "node:fs"

interface VaultValue {
  type: ValueType;
  value: string;
  token?: string;
  placeholder?: string;
}

export const PLACEHOLDER_RE = /^\u00a7[0-9a-f]+\u00a7$/;

type BuiltinValueType =
  | "name"
  | "student_id"
  | "email"
  | "phone"
  | "address"
  | "id"
  | "handle"
  | "org"
  | "user"
  | "host";

export type ValueType = BuiltinValueType | (string & {});

const CUSTOM_TYPE_RE = /^[a-z][a-z0-9_]*$/;

export const SECRET_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/+@-]{0,31}$/;

export type HexRand = (chars: number) => string;

function codePointLength(value: string): number {
  return [...value].length;
}

export function placeholderFor(
  value: string,
  taken: Set<string>,
  rand?: HexRand,
): string | null {
  const length = codePointLength(value);
  if (length < 3) return null;
  const hexLength = length - 2;
  const random = rand ?? ((chars: number) => {
    const bytes = crypto.randomBytes(chars);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += (bytes[i]! % 16).toString(16);
    }
    return hex;
  });

  for (let attempt = 0; attempt < 64; attempt += 1) {
    const hex = random(hexLength);
    const candidate = "\u00a7" + hex + "\u00a7";
    if (!taken.has(candidate)) return candidate;
  }
  return null;
}

export interface Vault {
  version: 1;
  values: VaultValue[];
  extra_patterns?: string[];
  custom_types?: string[];
  secret_ignores?: string[];
  secret_prefixes?: string[];
}

export class DeidVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeidVaultError";
  }
}

const TYPE_LABELS: Record<BuiltinValueType, string> = {
  name: "NAME",
  student_id: "STUDENT_ID",
  email: "EMAIL",
  phone: "PHONE",
  address: "ADDRESS",
  id: "ID",
  handle: "HANDLE",
  org: "ORG",
  user: "USER",
  host: "HOST",
};

/**
 * Vault path: $DEID_VAULT_PATH when set, otherwise
 * ~/.local/state/opencode-deid/vault.json. Resolved lazily at call time so
 * the runtime's os.homedir() cache is never captured at module load.
 */
export function vaultPath(): string {
  if (process.env.DEID_VAULT_PATH) return process.env.DEID_VAULT_PATH;
  return join(os.homedir(), ".local", "state", "opencode-deid", "vault.json");
}

const KNOWN_VALUE_TYPES: ReadonlySet<string> = new Set(
  Object.keys(TYPE_LABELS),
);

/**
 * The set of value types a vault accepts: builtins plus its custom_types.
 * Returns null when the vault's custom_types field itself is invalid.
 */
function allowedTypes(vault: Vault): ReadonlySet<string> | null {
  const allowed = new Set<string>(KNOWN_VALUE_TYPES);
  const custom = vault.custom_types;
  if (custom === undefined) return allowed;
  if (!Array.isArray(custom)) return null;
  const seen = new Set<string>();
  for (const name of custom) {
    if (typeof name !== "string" || !CUSTOM_TYPE_RE.test(name)) return null;
    if (KNOWN_VALUE_TYPES.has(name)) return null;
    if (seen.has(name)) return null;
    seen.add(name);
    allowed.add(name);
  }
  return allowed;
}

function isVaultValue(value: unknown, allowed: ReadonlySet<string>): value is VaultValue {
  const v = value as VaultValue;
  if (
    typeof v !== "object" ||
    v === null ||
    typeof v.type !== "string" ||
    typeof v.value !== "string" ||
    !allowed.has(v.type)
  ) {
    return false;
  }
  if (v.placeholder !== undefined && typeof v.placeholder !== "string") {
    return false;
  }
  if (v.placeholder !== undefined && !PLACEHOLDER_RE.test(v.placeholder)) {
    return false;
  }
  return true;
}

function isVault(parsed: unknown): parsed is Vault {
  if (typeof parsed !== "object" || parsed === null) return false;
  const v = parsed as Vault;
  if (v.version !== 1 || !Array.isArray(v.values)) return false;
  if (v.secret_ignores !== undefined) {
    if (!Array.isArray(v.secret_ignores)) return false;
    if (!v.secret_ignores.every((source) => typeof source === "string")) {
      return false;
    }
  }
  if (v.secret_prefixes !== undefined) {
    if (!Array.isArray(v.secret_prefixes)) return false;
    if (!v.secret_prefixes.every((prefix) => typeof prefix === "string")) {
      return false;
    }
  }
  const allowed = allowedTypes(v);
  if (allowed === null) return false;
  return v.values.every((value) => isVaultValue(value, allowed));
}

export function loadVaultFrom(path: string): Vault | null {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new DeidVaultError(
      `unable to read vault at ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new DeidVaultError(`vault at ${path} is not valid JSON`);
  }

  if (!isVault(parsed)) {
    throw new DeidVaultError(
      `vault at ${path} has invalid shape: expected { version: 1, values: VaultValue[] }`,
    );
  }
  return parsed;
}

async function loadVault(): Promise<Vault | null> {
  return loadVaultFrom(vaultPath());
}

/**
 * Compile each secret_ignores source into a RegExp, with no flags so matching
 * is case-sensitive and test() is stateless. Throws DeidVaultError naming the
 * offending source when a pattern does not compile. An absent list yields [].
 */
export function compileSecretIgnores(sources: string[] | undefined): RegExp[] {
  const compiled: RegExp[] = [];
  for (const source of sources ?? []) {
    try {
      compiled.push(new RegExp(source));
    } catch (err) {
      throw new DeidVaultError(
        `invalid secret_ignores pattern ${JSON.stringify(source)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return compiled;
}

export function buildMaps(vault: Vault): {
  byValue: Map<string, { type: ValueType; token: string; model: string; value: string }>;
  byToken: Map<string, { type: ValueType; value: string }>;
} {
  const byValue = new Map<
    string,
    { type: ValueType; token: string; model: string; value: string }
  >();
  const byToken = new Map<string, { type: ValueType; value: string }>();

  for (const value of vault.values) {
    if (!value.token) continue;
    const model = value.placeholder ?? value.token;
    // Value keys are lowercased for every type: matching is case-insensitive,
    // and the stored value provides the canonical case for restore output.
    const key = value.value.toLowerCase();
    byValue.set(key, {
      type: value.type,
      token: value.token,
      model,
      value: value.value,
    });
    byToken.set(value.token, { type: value.type, value: value.value });
    if (value.placeholder && value.placeholder !== value.token) {
      byToken.set(value.placeholder, { type: value.type, value: value.value });
    }
  }

  return { byValue, byToken };
}
