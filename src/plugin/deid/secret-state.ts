// Vendored from the OpenCode deid plugin (~/.config/opencode/plugins/deid), trimmed to the read path; keep in sync when the upstream engine changes.
// Purpose: Append-only secret shape store (JSONL): appendSecretShape, loadSecretShapes with dedup and expiry pruning, secretStatePath; no vault writes.
// Data & Logic Flow: secretStatePath resolves secret-shapes.jsonl next to the vault file; appendSecretShape appends a JSONL line with mode 0600; loadSecretShapes parses, dedups by shape (first wins), prunes entries older than maxAgeDays, and rewrites the file when pruned.
// Key Components: SecretShapeEntry, SECRET_STATE_FILENAME, SECRET_STATE_MAX_AGE_DAYS, appendSecretShape, loadSecretShapes, secretStatePath

import { dirname, join } from "node:path";
import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";

export interface SecretShapeEntry {
  shape: string;
  value: string;
  created: string;
}

export const SECRET_STATE_FILENAME = "secret-shapes.jsonl";
export const SECRET_STATE_MAX_AGE_DAYS = 30;

export function secretStatePath(vaultFile: string): string {
  return join(dirname(vaultFile), SECRET_STATE_FILENAME);
}

export function appendSecretShape(file: string, entry: SecretShapeEntry): void {
  const line = JSON.stringify(entry) + "\n";
  const fd = openSync(file, "a", 0o600);
  try {
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
}

function isValidEntry(candidate: unknown): candidate is SecretShapeEntry {
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  const e = candidate as Record<string, unknown>;
  return (
    typeof e.shape === "string" &&
    e.shape.length > 0 &&
    typeof e.value === "string" &&
    e.value.length > 0 &&
    typeof e.created === "string" &&
    e.created.length > 0 &&
    !isNaN(new Date(e.created).getTime())
  );
}

export function loadSecretShapes(
  file: string,
  opts?: { now?: Date; maxAgeDays?: number },
): { entries: SecretShapeEntry[]; pruned: boolean } {
  const now = opts?.now ?? new Date();
  const maxAgeMs = (opts?.maxAgeDays ?? SECRET_STATE_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000;

  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { entries: [], pruned: false };
  }

  const seen = new Set<string>();
  const valid: SecretShapeEntry[] = [];
  for (const line of raw.split("\n")) {
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isValidEntry(parsed)) {
      continue;
    }
    if (seen.has(parsed.shape)) {
      continue;
    }
    seen.add(parsed.shape);
    valid.push(parsed);
  }

  const surviving: SecretShapeEntry[] = [];
  let dropped = 0;
  for (const entry of valid) {
    const ageMs = now.getTime() - new Date(entry.created).getTime();
    if (ageMs > maxAgeMs) {
      dropped += 1;
      continue;
    }
    surviving.push(entry);
  }

  if (dropped > 0) {
    const tmp = file + ".tmp";
    const fd = openSync(tmp, "w", 0o600);
    try {
      for (const entry of surviving) {
        writeSync(fd, JSON.stringify(entry) + "\n");
      }
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  }

  return { entries: surviving, pruned: dropped > 0 };
}
