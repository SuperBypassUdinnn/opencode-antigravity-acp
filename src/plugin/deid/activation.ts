// Purpose: Deid activation gate: integration flag plus vault detection, then
// provision the hooks bundle and build the host engine fail-closed.
// Data & Logic Flow: createDeidActivation returns null when integration is off
// or detectVault finds no vault; throws DeidActivationError when mode is
// "strict" (phase-2 diagnostic, before any provisioning) or when shim
// resolution / gemini root resolution / provisioning fail; on success it has
// provisioned the bundle and built the host engine with
// shimStateFiles: [<geminiRoot>/antigravity-cli/plugin_data/deid-adapter/state.jsonl].
// Key Components: createDeidActivation, DeidActivation

import { join } from "node:path"

import { createHostEngine, detectVault, type DeidHostEngine, DeidActivationError } from "./engine-host"
import { resolveGeminiRoot, provisionHooksBundle, resolveShimJsPath } from "./provision"
import { transformOutboundContents, transformOutboundSystemPrompt } from "./outbound"
import { transformInboundUpdate } from "./inbound"
import type { DeidCapabilities } from "./contract"
import type { AcpUpdate } from "../acp/types"
import type { GeminiContent } from "../acp/session-map"

export interface DeidActivation {
  transformOutbound(systemPrompt: string | undefined, contents: GeminiContent[]): {
    systemPrompt: string | undefined
    contents: GeminiContent[]
  }
  transformInbound(update: AcpUpdate): AcpUpdate
  capabilities(): DeidCapabilities
}

export function createDeidActivation(opts: {
  integrationEnabled: boolean
  mode: "partial" | "strict"
  profileHome: string
  explicitGeminiDir: string
  mcpScope: string
  hostStateFile: string
  shimJsPath?: string
}): DeidActivation | null {
  if (!opts.integrationEnabled) {
    return null
  }
  if (opts.mode === "strict") {
    throw new DeidActivationError(
      "deid activation failed: acp_deid_mode=strict requires phase-2 delivery; keep acp_deid_mode=partial or disable acp_deid_integration",
    )
  }
  const vaultPath = detectVault()
  if (vaultPath === null) {
    return null
  }
  // Fail-closed: any provisioning failure throws before the stack is usable and
  // leaves no partial bundle state that later reads as active.
  const shimJsPath = opts.shimJsPath ?? resolveShimJsPath(import.meta.url)
  const geminiRoot = resolveGeminiRoot({
    explicitGeminiDir: opts.explicitGeminiDir,
    mcpScope: opts.mcpScope,
  })
  const dataDir = join(geminiRoot, "antigravity-cli", "plugin_data", "deid-adapter")
  provisionHooksBundle({ geminiRoot, shimJsPath, vaultPath, dataDir })
  const shimStateFiles = [join(dataDir, "state.jsonl")]
  const host: DeidHostEngine = createHostEngine({
    vaultPath,
    hostStateFile: opts.hostStateFile,
    shimStateFiles,
  })

  function transformOutbound(
    systemPrompt: string | undefined,
    contents: GeminiContent[],
  ): { systemPrompt: string | undefined; contents: GeminiContent[] } {
    host.mergeShimStates()
    const engine = host.engine()
    const maskedSystem =
      systemPrompt === undefined ? undefined : transformOutboundSystemPrompt(engine, systemPrompt)
    const maskedContents = transformOutboundContents(engine, contents)
    return { systemPrompt: maskedSystem, contents: maskedContents }
  }

  function transformInbound(update: AcpUpdate): AcpUpdate {
    return transformInboundUpdate(host.engine(), update)
  }

  function capabilities(): DeidCapabilities {
    return { outboundMask: true, inboundDisplay: true, toolArgRestore: true, toolResultMask: true }
  }

  return { transformOutbound, transformInbound, capabilities }
}
