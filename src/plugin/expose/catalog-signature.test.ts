// Purpose: Unit tests for computeBridgeCatalogSignature (Task 8).
// Data & Logic Flow: determinism, array-order independence, surface-change
// sensitivity, and undefined-field normalization across servers/tools/
// resources/templates/prompts. Pure: no host, no I/O.
import { describe, expect, it } from "vitest"
import { computeBridgeCatalogSignature, type BridgeCatalogSignatureInput } from "./catalog-signature"
import type { McpHostPrompt, McpHostResource, McpHostResourceTemplate } from "./mcp-host"

function resource(overrides: Partial<McpHostResource> = {}): McpHostResource {
  return { server: "srv", uri: "uri://x", name: "res", ...overrides }
}

function template(overrides: Partial<McpHostResourceTemplate> = {}): McpHostResourceTemplate {
  return { server: "srv", uriTemplate: "uri://{x}", name: "tpl", ...overrides }
}

function prompt(overrides: Partial<McpHostPrompt> = {}): McpHostPrompt {
  return { server: "srv", name: "pr", ...overrides }
}

function baseInput(): BridgeCatalogSignatureInput {
  return {
    servers: ["beta", "alpha"],
    toolIds: ["tool-b", "tool-a"],
    resources: [resource()],
    templates: [template()],
    prompts: [prompt()],
  }
}

describe("computeBridgeCatalogSignature", () => {
  it("is deterministic", () => {
    const input = baseInput()
    expect(computeBridgeCatalogSignature(input)).toBe(computeBridgeCatalogSignature(input))
  })

  it("is independent of input array order", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    const b = computeBridgeCatalogSignature({
      ...baseInput(),
      servers: [...baseInput().servers].reverse(),
      toolIds: [...baseInput().toolIds].reverse(),
      resources: [...baseInput().resources].reverse(),
      templates: [...baseInput().templates].reverse(),
      prompts: [...baseInput().prompts].reverse(),
    })
    expect(b).toBe(a)
  })

  it("changes when a selected server is added or removed", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    expect(computeBridgeCatalogSignature({ ...baseInput(), servers: [...baseInput().servers, "gamma"] })).not.toBe(a)
    expect(computeBridgeCatalogSignature({ ...baseInput(), servers: ["alpha"] })).not.toBe(a)
  })

  it("changes when an exposed tool id is added or removed", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    expect(computeBridgeCatalogSignature({ ...baseInput(), toolIds: [...baseInput().toolIds, "tool-c"] })).not.toBe(a)
    expect(computeBridgeCatalogSignature({ ...baseInput(), toolIds: ["tool-a"] })).not.toBe(a)
  })

  it("changes when a resource field changes", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        resources: [resource({ uri: "uri://y" })],
      }),
    ).not.toBe(a)
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        resources: [resource({ description: "changed" })],
      }),
    ).not.toBe(a)
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        resources: [resource({ mimeType: "text/plain" })],
      }),
    ).not.toBe(a)
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        resources: [resource({ server: "other" })],
      }),
    ).not.toBe(a)
  })

  it("changes when a template field changes", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        templates: [template({ uriTemplate: "uri://{y}" })],
      }),
    ).not.toBe(a)
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        templates: [template({ description: "changed" })],
      }),
    ).not.toBe(a)
  })

  it("changes when a prompt argument metadata changes", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        prompts: [prompt({ arguments: [{ name: "x", description: "d", required: true }] })],
      }),
    ).not.toBe(a)
    expect(
      computeBridgeCatalogSignature({
        ...baseInput(),
        prompts: [prompt({ title: "changed" })],
      }),
    ).not.toBe(a)
  })

  it("normalizes undefined fields consistently", () => {
    const a = computeBridgeCatalogSignature(baseInput())
    const b = computeBridgeCatalogSignature({
      ...baseInput(),
      resources: [resource({ description: undefined, mimeType: undefined })],
      templates: [template({ description: undefined })],
      prompts: [prompt({ title: undefined, description: undefined, arguments: undefined })],
    })
    expect(b).toBe(a)
  })

  it("changes when argument metadata changes but is deterministic for identical metadata", () => {
    const a = computeBridgeCatalogSignature({
      ...baseInput(),
      prompts: [prompt({ arguments: [{ name: "x", required: true }] })],
    })
    const b = computeBridgeCatalogSignature({
      ...baseInput(),
      prompts: [prompt({ arguments: [{ name: "x", required: true, description: "d" }] })],
    })
    expect(b).not.toBe(a)
    const c = computeBridgeCatalogSignature({
      ...baseInput(),
      prompts: [prompt({ arguments: [{ name: "x", required: true, description: "d" }] })],
    })
    expect(c).toBe(b)
  })
})
