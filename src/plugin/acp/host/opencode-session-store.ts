import type { AcpSessionRecord, SessionStore } from "../ports"

/**
 * Storage key prefix for persisted ACP session records, scoped by namespace so
 * each profile stores its records under `acp/session/<namespace>/`.
 */
const ACP_SESSION_STORAGE_PREFIX = "acp/session/"

export interface OpencodeStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export function createOpencodeSessionStore(storage: OpencodeStorage, namespace: string = "default"): SessionStore {
  const prefix = `${ACP_SESSION_STORAGE_PREFIX}${namespace}/`
  return {
    async load(openCodeSessionID) {
      const raw = await storage.get(`${prefix}${openCodeSessionID}`)
      if (!raw || typeof raw !== "object") return undefined
      const record = raw as Partial<AcpSessionRecord>
      if (record.v !== 1) return undefined
      if (typeof record.agySessionID !== "string") return undefined
      return {
        v: 1,
        openCodeSessionID: record.openCodeSessionID ?? openCodeSessionID,
        agySessionID: record.agySessionID,
        modelID: record.modelID ?? "",
        fingerprints: Array.isArray(record.fingerprints) ? record.fingerprints : [],
        mcpServers: Array.isArray(record.mcpServers) ? record.mcpServers : [],
        mcpSignature: record.mcpSignature ?? "",
        updatedAt: record.updatedAt ?? new Date(0).toISOString(),
      }
    },
    async save(record) {
      await storage.set(`${prefix}${record.openCodeSessionID}`, record)
    },
    async remove(openCodeSessionID) {
      await storage.remove(`${prefix}${openCodeSessionID}`)
    },
  }
}
