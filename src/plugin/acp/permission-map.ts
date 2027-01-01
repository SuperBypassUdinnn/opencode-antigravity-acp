// Purpose: Map agy permission requests to OpenCode targets and select single-use allow/deny options for decisions.
// Data & Logic Flow: mapPermissionRequest matches name then kind; selectPermissionOption maps allow/deny/cancel to allow_once/reject_once/undefined.
// Key Components: AcpPermissionTarget interface, mapPermissionRequest, selectPermissionOption.

import type { AcpPermissionDecision, AcpPermissionRequest } from "./ports"
import type { AcpPermissionOption } from "./types"

/**
 * Maps an agy `session/request_permission` tool request to an OpenCode
 * permission target (action and resource) plus optional metadata. Tool name is
 * matched first, tool kind second, per the mapping table in the design spec
 * section 11.2. Unknown tools degrade to the generic `acp` action with the tool
 * name as the resource and the title and args carried in metadata.
 */
export interface AcpPermissionTarget {
  action: string
  resource: string
  metadata?: Record<string, unknown>
}

export function mapPermissionRequest(request: AcpPermissionRequest): AcpPermissionTarget {
  const { toolName, toolKind, args, toolTitle } = request
  const name = typeof toolName === "string" ? toolName : ""
  const kind = typeof toolKind === "string" ? toolKind : ""

  const argString = (keys: string[]): string | undefined => {
    if (!args || typeof args !== "object") return undefined
    for (const key of keys) {
      const value = (args as Record<string, unknown>)[key]
      if (typeof value === "string") return value
    }
    return undefined
  }

  // Read: tool name first, then tool kind.
  if (
    name === "read_file" ||
    name === "list_dir" ||
    name === "grep" ||
    name === "view" ||
    kind === "read" ||
    kind === "search"
  ) {
    return {
      action: "read",
      resource: argString(["Path", "path"]) ?? name,
    }
  }

  // Edit: tool name first, then tool kind.
  if (name === "write_file" || name === "edit" || name === "edit_file" || kind === "edit") {
    return {
      action: "edit",
      resource: argString(["Path", "path"]) ?? name,
    }
  }

  // Shell / command execution: tool name first, then tool kind. OpenCode V2
  // evaluates command execution under the canonical `shell` action (agents
  // like `explore` deny `*` and allow `shell` explicitly).
  if (name === "run_command" || kind === "execute") {
    return {
      action: "shell",
      resource: argString(["CommandLine", "commandLine"]) ?? name,
    }
  }

  // MCP: server/tool resource.
  if (name === "call_mcp_tool") {
    const server = argString(["ServerName"]) ?? ""
    const tool = argString(["ToolName"]) ?? ""
    return { action: "mcp", resource: `${server}/${tool}` }
  }

  // Web search: distinct OpenCode V2 action from webfetch.
  if (
    name === "websearch" ||
    name === "search_web" ||
    name === "web_search" ||
    kind === "websearch"
  ) {
    return {
      action: "websearch",
      resource: argString(["query", "Query", "Path", "path"]) ?? name,
    }
  }

  // Web fetch.
  if (name === "webfetch" || kind === "webfetch") {
    return { action: "webfetch", resource: argString(["Path", "path", "url"]) ?? name }
  }

  // Unknown tool: generic acp action, tool name as resource, title and args in
  // metadata. Never fall through to an allow decision for an unmapped tool.
  return {
    action: "acp",
    resource: name || "unknown",
    ...(toolTitle !== undefined || args !== undefined
      ? { metadata: { title: toolTitle, args } }
      : {}),
  }
}

/**
 * Selects the option an agy answer maps to for a permission decision. Only
 * single-use options are selectable: `allow` maps to `allow_once` and `deny`
 * maps to `reject_once`. `allow_always`/`reject_always` are never selected;
 * host-persistent policy stays in OpenCode's permission rules. `cancel` and any
 * decision with no matching single-use option yields `undefined` so the
 * runtime answers cancelled.
 */
export function selectPermissionOption(
  options: AcpPermissionOption[],
  decision: AcpPermissionDecision,
): AcpPermissionOption | undefined {
  const byKind = (kind: string): AcpPermissionOption | undefined =>
    options.find((option) => option.kind === kind)

  if (decision === "cancel") return undefined
  if (decision === "allow") return byKind("allow_once")
  if (decision === "deny") return byKind("reject_once")
  return undefined
}
