// Purpose: `SessionToolAPI` implementation for the stock upstream round-trip host-tool bridge.
// Data & Logic Flow: `RoundTripToolCatalog` snapshots live `SessionToolDefinition`s from context `event.tools` and `doStream` `options.tools` (splitting MCP namespaces only on `"__"`); `createRoundTripSessionToolAdapter` wires `definitions()` to the catalog and `execute()` to `RoundTripCoordinator.suspendCall`.
// Key Components: RoundTripToolCatalog, createRoundTripSessionToolAdapter.

import { randomUUID } from "node:crypto"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import type { RoundTripCoordinator } from "./round-trip-coordinator"
import type { SessionToolAPI, SessionToolDefinition } from "../../expose/host-server"
import { isRecord } from "../../expose/guards"

export class RoundTripToolCatalog {
  private readonly sessions = new Map<string, SessionToolDefinition[]>()
  private globalSnapshot: SessionToolDefinition[] = []

  recordContextTools(sessionID: string, tools: Record<string, { description: string; input: unknown }>): void {
    const definitions: SessionToolDefinition[] = []
    for (const [id, tool] of Object.entries(tools)) {
      definitions.push({
        id,
        ...splitToolId(id),
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isRecord(tool.input) ? tool.input : {},
      })
    }
    this.sessions.set(sessionID, definitions)
    this.globalSnapshot = [...definitions]
  }

  recordModelTools(sessionID: string, tools: LanguageModelV3CallOptions["tools"]): void {
    const functionTools = (tools ?? []).filter(
      (tool): tool is { type: "function"; name: string; description?: string; inputSchema: unknown } =>
        tool.type === "function",
    )
    const definitions = functionTools.map((tool) => ({
      id: tool.name,
      ...splitToolId(tool.name),
      description: typeof tool.description === "string" ? tool.description : "",
      inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : {},
    }))
    const byId = new Map<string, SessionToolDefinition>()
    for (const def of this.sessions.get(sessionID) ?? []) {
      byId.set(def.id, def)
    }
    for (const def of definitions) {
      byId.set(def.id, def)
    }
    const merged = [...byId.values()]
    this.sessions.set(sessionID, merged)
    this.globalSnapshot = [...merged]
  }

  definitions(sessionID?: string): SessionToolDefinition[] {
    if (sessionID !== undefined) {
      const session = this.sessions.get(sessionID)
      if (session !== undefined) return [...session]
    }
    return [...this.globalSnapshot]
  }

  clearSession(sessionID: string): void {
    this.sessions.delete(sessionID)
  }
}

export function createRoundTripSessionToolAdapter(opts: {
  catalog: RoundTripToolCatalog
  coordinator: RoundTripCoordinator
}): SessionToolAPI {
  return {
    definitions: async () => opts.catalog.definitions(),
    execute: async (input) =>
      opts.coordinator.suspendCall(input.sessionID, {
        callID: input.callID ?? randomUUID(),
        tool: input.tool,
        input: input.input,
      }),
  }
}

function splitToolId(id: string): { namespace?: string; name: string } {
  const doubleUnderscore = id.indexOf("__")
  if (doubleUnderscore > 0) {
    const first = id.slice(0, doubleUnderscore)
    const rest = id.slice(doubleUnderscore + 2)
    if (first === "mcp") {
      const second = rest.indexOf("__")
      if (second > 0 && second + 2 < rest.length) {
        return { namespace: rest.slice(0, second), name: rest.slice(second + 2) }
      }
    }
    if (rest.length > 0) {
      return { namespace: first, name: rest }
    }
  }
  return { name: id }
}
