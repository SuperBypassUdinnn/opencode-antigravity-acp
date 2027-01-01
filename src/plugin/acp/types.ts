// Purpose: Core ACP types shared across the transport: content blocks, model info, session info, usage tokens, turn results.
// Data & Logic Flow: Types imported by connection, session-map, runtime, transport, ports, and others form the shared ACP vocabulary.
// Key Components: AcpContentBlock, AcpModelInfo, AcpSessionInfo, AcpUsageTokens, AcpTurnResult, AcpPermissionOption, AcpServerRequest.

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }

export interface AcpModelInfo {
  modelId: string
  name: string
}

export interface AcpSessionInfo {
  sessionId: string
  models: {
    availableModels: AcpModelInfo[]
    currentModelId: string
  }
}

export interface AcpUsageTokens {
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  totalTokens: number
}

export interface AcpTurnResult {
  stopReason: string
  usage?: AcpUsageTokens
}

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind?: string
}

export interface AcpServerRequest {
  id: number | string
  method: string
  params: unknown
}

export type AcpUpdate = {
  sessionId: string
  update: Record<string, unknown>
}

export interface AcpInitializeInfo {
  protocolVersion: number
  agentInfo?: {
    name?: string
    version?: string
  }
  agentCapabilities: Record<string, unknown>
  authMethods: Array<{
    id: string
    name: string
    description?: string
  }>
}
