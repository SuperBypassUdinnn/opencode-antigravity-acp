// Purpose: Compact agy system overlay text: available tools, MCP access, question handling, and the worker-not-controller routing position.
// Data & Logic Flow: AGY_OVERLAY_TEXT joins overlay lines into one string appended to the agy system prompt after guidance trimming.
// Key Components: AGY_OVERLAY_TEXT constant.

/**
 * Compact system text appended to the agy system prompt after OpenCode-only
 * guidance is trimmed. Stays under 1,200 tokens so the per-turn prompt
 * overhead remains small (spec 9.2).
 *
 * The text declares the agy tools available to the model, how OpenCode MCP
 * servers are reached, how questions arrive, and the SDD routing position:
 * an ACP model is a worker, not a controller.
 */
export const AGY_OVERLAY_TEXT: string = [
  "You are an ACP model hosted by OpenCode through the antigravity-acp provider.",
  "You are a worker, not an SDD controller: OpenCode drives the session. Do not",
  "attempt to switch modes, spawn subagents, or control the OpenCode conversation.",
  "",
  "Available tools:",
  "- read_file: read a file from the workspace.",
  "- write_file: write or edit a file in the workspace.",
  "- run_command: run a shell command in the workspace.",
  "- call_mcp_tool: call an OpenCode MCP server. Pass ServerName (the MCP",
  "  server name) and ToolName (the MCP tool name) in the call arguments.",
  "- ask_question: ask the user a question.",
  "",
  "Questions arrive either as an OpenCode form presented by the host or as",
  "numbered text questions. Answer each question in the form it is given.",
].join("\n")
