// Purpose: Persistent account-to-email-hash store versioned under account/email-hashes in the OpenCode session store for offline duplicate detection without storing plaintext emails.
// Data & Logic Flow: hashAccountEmail normalizes and SHA-256 hashes email addresses; createAccountEmailHashStore serializes read-modify-write cycles, falls back to empty on malformed payloads, and rejects plaintext email inputs.
// Key Components: EMAIL_HASHES_KEY, EMAIL_HASHES_VERSION, hashAccountEmail, AccountEmailHashStore, createAccountEmailHashStore

/**
 * Persistent accountID -> SHA-256 email hash store.
 *
 * One versioned map is stored under the `account/email-hashes` key of the
 * OpenCode session store. Writes are serialized per store instance so
 * concurrent read-modify-write cycles cannot clobber each other. A malformed
 * stored value falls back to an empty map. Plaintext email addresses are never
 * stored or accepted by `set`.
 */

import { createHash } from "node:crypto"

import type { OpencodeStorage } from "../acp/host/opencode-session-store"

export const EMAIL_HASHES_KEY = "account/email-hashes"
export const EMAIL_HASHES_VERSION = 1

interface EmailHashesPayload {
  v: number
  hashes: Record<string, string>
}

export interface AccountEmailHashStore {
  get(accountID: string): Promise<string | undefined>
  set(accountID: string, hash: string): Promise<void>
  findAccountByHash(hash: string): Promise<string | undefined>
  remove(accountID: string): Promise<void>
  all(): Promise<Record<string, string>>
}

export function hashAccountEmail(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex")
}

function parseHashes(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object") {
    return {}
  }
  const record = raw as { v?: unknown; hashes?: unknown }
  if (record.v !== EMAIL_HASHES_VERSION) {
    return {}
  }
  const hashes = record.hashes
  if (hashes === null || typeof hashes !== "object" || Array.isArray(hashes)) {
    return {}
  }
  const result: Record<string, string> = {}
  for (const [accountID, hash] of Object.entries(hashes as Record<string, unknown>)) {
    if (typeof hash === "string" && hash.length > 0 && !hash.includes("@")) {
      result[accountID] = hash
    }
  }
  return result
}

export function createAccountEmailHashStore(storage: OpencodeStorage): AccountEmailHashStore {
  let writeChain: Promise<unknown> = Promise.resolve()

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn)
    writeChain = next.catch(() => undefined)
    return next
  }

  async function readHashes(): Promise<Record<string, string>> {
    const raw = await storage.get(EMAIL_HASHES_KEY)
    return parseHashes(raw)
  }

  async function writeHashes(hashes: Record<string, string>): Promise<void> {
    const payload: EmailHashesPayload = { v: EMAIL_HASHES_VERSION, hashes }
    await storage.set(EMAIL_HASHES_KEY, payload)
  }

  return {
    async get(accountID: string): Promise<string | undefined> {
      const hashes = await readHashes()
      return hashes[accountID]
    },

    async set(accountID: string, hash: string): Promise<void> {
      if (hash.includes("@")) {
        throw new Error("Refusing to persist plaintext email in account/email-hashes")
      }
      await serialize(async () => {
        const hashes = await readHashes()
        hashes[accountID] = hash
        await writeHashes(hashes)
      })
    },

    async findAccountByHash(hash: string): Promise<string | undefined> {
      const hashes = await readHashes()
      for (const [accountID, storedHash] of Object.entries(hashes)) {
        if (storedHash === hash) {
          return accountID
        }
      }
      return undefined
    },

    async remove(accountID: string): Promise<void> {
      await serialize(async () => {
        const hashes = await readHashes()
        if (hashes[accountID] === undefined) {
          return
        }
        delete hashes[accountID]
        await writeHashes(hashes)
      })
    },

    async all(): Promise<Record<string, string>> {
      const hashes = await readHashes()
      return { ...hashes }
    },
  }
}
