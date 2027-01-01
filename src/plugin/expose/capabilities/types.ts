// Purpose: typed contract for capability adapters and the shared typed error surface.
// Data & Logic Flow: CapabilityAdapter is the registry seam; CapabilityError carries operation + phase only, never daemon payloads.
// Key Components: CapabilityAdapter, CapabilityError
//
// Full detail: CapabilityAdapter describes one read-only capability (id, tool
// name, description, JSON-schema input, execute) as the registry seam for
// future capabilities; CapabilityError carries operation + phase only and
// never embeds daemon payloads in its message.

export interface CapabilityAdapter {
  id: string
  toolName: string
  description: string
  inputSchema: Record<string, unknown>
  execute(input: Record<string, unknown>): Promise<{ text: string }>
}

export class CapabilityError extends Error {
  readonly operation: string
  readonly phase: string
  constructor(operation: string, phase: string) {
    super(`${operation} failed in phase ${phase}`)
    this.name = "CapabilityError"
    this.operation = operation
    this.phase = phase
  }
}

export const CAPABILITIES: Readonly<Record<string, () => CapabilityAdapter>> = {}
