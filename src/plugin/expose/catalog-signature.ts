// Purpose: Pure, deterministic bridge MCP catalog signature (Task 8).
// Data & Logic Flow: hashes selected server names, exposed tool ids, and the
// resources/templates/prompts surfaces into one sha256 hex digest. Input array
// order does not matter; every included field is part of the digest. No
// secrets, argument values, env, or headers are included. Pure: no UI, no I/O.
import { createHash } from "node:crypto"
import type { McpHostPrompt, McpHostResource, McpHostResourceTemplate } from "./mcp-host"

export interface BridgeCatalogSignatureInput {
  servers: readonly string[]
  toolIds: readonly string[]
  resources: readonly McpHostResource[]
  templates: readonly McpHostResourceTemplate[]
  prompts: readonly McpHostPrompt[]
}

const EMPTY = ""

function norm(value: unknown): string {
  return value === undefined || value === null ? EMPTY : String(value)
}

function sortKey(...parts: unknown[]): string {
  return parts.map(norm).join("\u0000")
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function promptArgumentsKey(argumentsList: readonly { name: string; description?: string; required?: boolean }[] | undefined): string {
  if (argumentsList === undefined) return EMPTY
  return argumentsList
    .map((arg) => sortKey(arg.name, arg.description, arg.required))
    .join("\u0001")
}

export function computeBridgeCatalogSignature(input: BridgeCatalogSignatureInput): string {
  const resources = [...input.resources].sort(
    (a, b) =>
      codeUnitCompare(
        sortKey(a.server, a.uri, a.name, a.description, a.mimeType),
        sortKey(b.server, b.uri, b.name, b.description, b.mimeType),
      ),
  )
  const templates = [...input.templates].sort(
    (a, b) =>
      codeUnitCompare(
        sortKey(a.server, a.uriTemplate, a.name, a.description, a.mimeType),
        sortKey(b.server, b.uriTemplate, b.name, b.description, b.mimeType),
      ),
  )
  const prompts = [...input.prompts].sort(
    (a, b) =>
      codeUnitCompare(
        sortKey(
          a.server,
          a.name,
          a.title,
          a.description,
          promptArgumentsKey(a.arguments),
        ),
        sortKey(b.server, b.name, b.title, b.description, promptArgumentsKey(b.arguments)),
      ),
  )

  const payload = {
    servers: [...input.servers].sort(),
    toolIds: [...input.toolIds].sort(),
    resources: resources.map((r) => ({
      server: r.server,
      uri: r.uri,
      name: r.name,
      ...(r.description !== undefined ? { description: r.description } : {}),
      ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
    })),
    templates: templates.map((t) => ({
      server: t.server,
      uriTemplate: t.uriTemplate,
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      ...(t.mimeType !== undefined ? { mimeType: t.mimeType } : {}),
    })),
    prompts: prompts.map((p) => ({
      server: p.server,
      name: p.name,
      ...(p.title !== undefined ? { title: p.title } : {}),
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.arguments !== undefined ? { arguments: p.arguments.map((arg) => ({ name: arg.name, ...(arg.description !== undefined ? { description: arg.description } : {}), ...(arg.required !== undefined ? { required: arg.required } : {}) })) } : {}),
    })),
  }
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex")
}
