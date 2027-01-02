// Purpose: Human-readable labels, short list summaries, detailed explanations, option descriptions, and recommendations for every registry setting key shown in the /antigravity TUI.
// Data & Logic Flow: SETTING_METADATA maps every SettingKey to display copy; panels.ts reads formatSettingLabel, formatSettingListDescription, and getSettingMetadata to render readable Settings rows and self-explanatory choice/prompt dialogs while keeping raw keys visible for config file mapping.
// Key Components: SettingOptionMetadata, SettingDisplayMetadata, SETTING_METADATA, getSettingMetadata, formatSettingLabel, formatSettingListDescription

import type { SettingKey } from "../plugin/config/registry"
import type { SettingView } from "../plugin/settings-service"

export interface SettingDisplayMetadata {
  readonly label: string
  readonly summary: string
  readonly detail: string
  readonly recommendation?: string
  readonly recommendedValue?: string
  readonly options?: Readonly<Record<string, string>>
}

const SETTING_METADATA: Readonly<Record<SettingKey, SettingDisplayMetadata>> = {
  config_version: {
    label: "Config Version",
    summary: "Schema version of the user configuration file.",
    detail: "Internal format version (v3). Managed automatically by explicit migration or save.",
  },
  accounts: {
    label: "Accounts Map",
    summary: "Configured Antigravity account entries.",
    detail: "Maps account identifiers to isolated home directories. Manage accounts from the Accounts menu.",
  },
  default_account: {
    label: "Default Account",
    summary: "Account used for new or unmapped sessions.",
    detail: "Managed from the Accounts menu via Set default.",
  },
  acp_aux_requests: {
    label: "Auxiliary Requests",
    summary: "Route background title, compaction, and generate tasks.",
    detail: "Controls how non-chat OpenCode helper requests (session titles, compaction, and generation) are executed.",
    recommendation: "Use \"agy\" so titles and compaction work normally; switch to \"skip\" only to reduce quota/process usage.",
    recommendedValue: "agy",
    options: {
      agy: "Run helper requests in isolated agy ACP sessions.",
      skip: "Fail helper requests locally without spawning agy.",
    },
  },
  acp_compaction_strategy: {
    label: "Compaction Strategy",
    summary: "Choose warm in-place or isolated session compaction.",
    detail: "Decides where eligible conversation compaction runs. Ignored when Auxiliary Requests is set to \"skip\".",
    recommendation: "Keep \"in-place\" for faster compaction that reuses the warm session with tool-free safety guards.",
    recommendedValue: "in-place",
    options: {
      "in-place": "Reuse the loaded primary session with tool-free gating and automatic aux fallback.",
      aux: "Always run compaction in a separate isolated auxiliary agy session.",
    },
  },
  agy_path: {
    label: "Agy Binary Path",
    summary: "Command name or absolute path to the agy executable.",
    detail: "Executable invoked for all ACP, auth, and quota subprocesses. Use \"agy\" when it is on PATH, or an absolute path to pin a specific binary.",
    recommendation: "Keep \"agy\" unless you maintain multiple installed agy versions.",
  },
  acp_min_version: {
    label: "Minimum Agy Version",
    summary: "Lowest agy version accepted during startup checks.",
    detail: "Models are hidden when the installed agy reports a version older than this floor. Lowering it may expose unsupported flags or RPC bugs.",
    recommendation: "Keep the default unless testing a custom or pre-release agy build.",
  },
  acp_sandbox: {
    label: "Sandbox Mode",
    summary: "Run agy tools inside a restricted sandbox environment.",
    detail: "Passes --sandbox to agy so tool calls execute with terminal and filesystem restrictions enabled.",
    recommendation: "Enable when running untrusted prompts or repositories where stricter command isolation is preferred.",
    recommendedValue: "false",
    options: {
      true: "Pass --sandbox to agy and enforce terminal restrictions.",
      false: "Run agy tools without the extra --sandbox flag (default).",
    },
  },
  acp_idle_ms: {
    label: "Idle Timeout (ms)",
    summary: "Time before an idle ACP session process is closed.",
    detail: "Positive integer in milliseconds. Shorter values free memory sooner; longer values avoid cold restarts between pauses.",
    recommendation: "Keep 600000 (10 minutes) for a balance between responsiveness and RAM usage.",
  },
  acp_permission_fallback: {
    label: "Permission Fallback",
    summary: "Decision when a permission prompt intent is unclear.",
    detail: "Applies when the ACP transport cannot determine whether the user approved or rejected a tool call.",
    recommendation: "Always keep \"deny\" for safety; \"allow\" grants implicit tool execution without consent.",
    recommendedValue: "deny",
    options: {
      deny: "Block tool calls when intent cannot be determined (safe default).",
      allow: "Allow tool calls without confirmation (risky).",
    },
  },
  acp_auto_approve: {
    label: "Auto-Approve Tools",
    summary: "Skip permission prompts for all agy tool calls.",
    detail: "Spawns agy with --dangerously-skip-permissions so read, write, and shell commands execute automatically without asking.",
    recommendation: "Keep \"false\" except inside disposable or strictly isolated environments with trusted models.",
    recommendedValue: "false",
    options: {
      true: "Approve every tool call automatically without asking (risky).",
      false: "Require normal permission gating on every turn (safe default).",
    },
  },
  acp_mcp_scope: {
    label: "Gemini Root Scope",
    summary: "Select which .gemini settings directory agy uses.",
    detail: "Controls where agy reads its root configuration and state. Applies on the next agy spawn.",
    recommendation: "Keep \"managed\" for clean plugin-isolated accounts; use \"custom\" only when specifying Gemini Directory.",
    recommendedValue: "managed",
    options: {
      managed: "Use persistent plugin-managed per-account directories (recommended).",
      isolated: "Use a temporary directory per connection.",
      inherit: "Use the user's real ~/.gemini directory directly.",
      custom: "Use the explicit path configured in Gemini Directory.",
    },
  },
  acp_mcp_transport: {
    label: "MCP Transport",
    summary: "Route MCP servers through the bridge or native agy.",
    detail: "Controls how OpenCode MCP tools, resources, and prompts reach agy. \"auto\" resolves to bridge on OpenCode hosts that expose the session tool API, or to native on stock upstream OpenCode. Bridge mode avoids spawning duplicate MCP processes per account.",
    recommendation: "Keep \"auto\" so the transport matches the host; override to \"native\" only on stock upstream OpenCode where the session tool API is unavailable.",
    recommendedValue: "auto",
    options: {
      auto: "Resolve to bridge on hosts with the session tool API (OpenCode fork), or to native on upstream OpenCode.",
      bridge: "Route MCP through opencode-tools (single owner, ignores config/mcp_config.json mirror). Requires OpenCode fork.",
      native: "Mirror OpenCode MCP servers and config/mcp_config.json directly into agy (legacy escape hatch).",
    },
  },
  acp_gemini_dir: {
    label: "Gemini Directory",
    summary: "Custom .gemini path used with custom root scope.",
    detail: "Absolute path passed to agy acp --gemini-dir when Gemini Root Scope is set to \"custom\". Leave empty for managed defaults.",
    recommendation: "Leave empty unless you intentionally manage a custom Gemini root directory.",
  },
  acp_home_mirror: {
    label: "Home Mirror Paths",
    summary: "Relative .gemini files symlinked into derived accounts.",
    detail: "Files symlinked from your real ~/.gemini directory into each account root. In bridge mode, config/mcp_config.json is ignored automatically. Empty list disables mirroring.",
    recommendation: "Keep [\"config/skills.json\", \"config/mcp_config.json\"] (or just [\"config/skills.json\"] in bridge mode).",
  },
  acp_mcp_include: {
    label: "MCP Include List",
    summary: "Restrict exposed OpenCode MCP servers to listed names.",
    detail: "Optional allowlist of OpenCode MCP server names exposed to agy. An empty list includes all enabled servers.",
    recommendation: "Leave empty to expose all enabled servers, or list only the servers you need in agy.",
  },
  acp_mcp_exclude: {
    label: "MCP Exclude List",
    summary: "Hide listed OpenCode MCP servers from agy.",
    detail: "Denylist of OpenCode MCP server names excluded from agy sessions. Exclude entries always override MCP Include List.",
    recommendation: "Use this to suppress heavy or unneeded MCP servers without disabling them in OpenCode.",
  },
  acp_max_concurrent_children: {
    label: "Max Concurrent Agy Processes",
    summary: "Global cap on parallel agy acp child processes.",
    detail: "Positive integer shared across all workspaces. Requests beyond the cap wait in FIFO order instead of failing.",
    recommendation: "Keep 4 on typical laptops; lower to 2 on tight RAM or raise cautiously on high-memory machines.",
  },
  acp_thought_level: {
    label: "Default Thought Level",
    summary: "Fallback reasoning effort when no model variant is set.",
    detail: "Applied when a request carries no explicit variant tier. Leave unset to keep agy's own model default.",
    recommendation: "Leave \"(unset)\" so each model uses its default tier unless you want a global override.",
    recommendedValue: "__unset__",
    options: {
      __unset__: "Do not override; leave agy's default reasoning level.",
      low: "Fastest responses with lighter reasoning effort.",
      medium: "Balanced speed and reasoning depth.",
      high: "Deeper reasoning at higher latency and token cost.",
      xhigh: "Maximum reasoning effort where supported by the model.",
    },
  },
  acp_tool_narration: {
    label: "Tool Narration",
    summary: "Fallback text narration when native tool cards are absent.",
    detail: "Controls how agy tool activity is written into the transcript on hosts without native tool-part support.",
    recommendation: "Keep \"summary\" for readable one-line updates without flooding the transcript.",
    recommendedValue: "summary",
    options: {
      summary: "Emit one concise line per tool call.",
      full: "Emit a narration line for every status transition.",
      off: "Suppress tool narration text.",
    },
  },
  acp_tool_display: {
    label: "Tool Display Mode",
    summary: "Choose native tool cards or text narration for agy tool calls.",
    detail: "Controls how agy tool activity is presented: \"auto\" uses native tool parts on hosts that support them (ctx.session.toolPart on OpenCode fork hosts, LanguageModelV3 on stock upstream OpenCode 2.7.0+); \"native\" explicitly requests native tool parts with narration as the only fallback; \"narration\" forces text narration via acp_tool_narration, bypassing native tool parts entirely on stock upstream OpenCode when the round-trip bridge is inactive.",
    recommendation: "Keep \"auto\" so the plugin matches the host; use \"narration\" only as an escape hatch when native tool parts are unavailable or unwanted.",
    recommendedValue: "auto",
    options: {
      auto: "Native tool parts when the host supports them (fork: ctx.session.toolPart; upstream OpenCode: LanguageModelV3).",
      native: "Explicitly request native tool parts; narration is the only fallback.",
      narration: "Force text narration via Tool Narration; bypass native tool parts entirely.",
    },
  },
  acp_deid_integration: {
    label: "Deid Integration",
    summary: "Auto-enable de-identification when a vault is detected.",
    detail: "Activates plugin integration with a local deid vault when present. Set to false to bypass deid handling completely.",
    recommendation: "Keep \"true\"; it stays inactive automatically when no deid vault is configured.",
    recommendedValue: "true",
    options: {
      true: "Auto-activate deid integration when a vault is detected.",
      false: "Skip deid integration entirely even if a vault exists.",
    },
  },
  acp_deid_mode: {
    label: "Deid Mode",
    summary: "Choose best-effort partial or fail-closed strict deid.",
    detail: "Controls how strictly deid rules are enforced inside agy when Deid Integration is active.",
    recommendation: "Keep \"partial\" for normal workflows; choose \"strict\" for sensitive repositories requiring fail-closed guards.",
    recommendedValue: "partial",
    options: {
      partial: "Best-effort de-identification with minimal friction.",
      strict: "Fail-closed activation with static deny rules and inbound scanning.",
    },
  },
  acp_deid_strict_media_extensions: {
    label: "Deid Strict Media Extensions",
    summary: "File extensions blocked inside agy during strict deid.",
    detail: "Case-insensitive extension list whose path-argument tool calls are denied in strict mode. Empty list disables media blocking.",
    recommendation: "Keep the built-in default list unless your workflow needs extra blocked extensions.",
  },
  acp_deid_strict_deny_tools: {
    label: "Deid Strict Deny Tools",
    summary: "Extra tool names always blocked in strict deid mode.",
    detail: "Added on top of built-in exfiltration rules when Deid Mode is \"strict\". Built-in deny rules cannot be removed.",
    recommendation: "Leave empty unless you need to deny specific extra built-in or MCP tools.",
  },
  acp_tool_expose: {
    label: "Tool Exposure",
    summary: "Expose allowlisted OpenCode tools to agy over the bridge.",
    detail: "Controls whether built-in/local OpenCode tools listed in Tool Exposure Allowlist are bridged to agy. OpenCode MCP servers are unaffected when MCP Transport is \"bridge\".",
    recommendation: "Keep \"false\" unless agy needs specific OpenCode-owned tools (such as subagent or shell).",
    recommendedValue: "false",
    options: {
      true: "Bridge allowlisted OpenCode tools to agy (generic tools require OpenCode fork).",
      false: "Do not bridge OpenCode built-in/local tools into agy.",
    },
  },
  acp_tool_expose_allowlist: {
    label: "Tool Exposure Allowlist",
    summary: "Tool names, wildcards, or presets bridged into agy.",
    detail: "Supports exact names, <namespace>:* wildcards, and presets (preset:coding, preset:gui, preset:v1). Core loop/edit tools remain blocked by a built-in denylist.",
    recommendation: "Use minimal presets or explicit tool names instead of broad wildcards.",
  },
  acp_native_subagent_guard: {
    label: "Native Subagent Guard",
    summary: "Block agy native invoke_subagent when subagent is bridged.",
    detail: "Prevents duplicate subagent execution by denying agy's native invoke_subagent and guiding agy to the bridged OpenCode subagent tool.",
    recommendation: "Keep \"true\" while bridging OpenCode subagent tools.",
    recommendedValue: "true",
    options: {
      true: "Deny agy native invoke_subagent while subagent bridging is active.",
      false: "Allow agy to call its native invoke_subagent directly.",
    },
  },
  acp_native_subagent_allowlist: {
    label: "Native Subagent Allowlist",
    summary: "Session IDs exempt from the native subagent guard.",
    detail: "Lists OpenCode session IDs allowed to invoke agy native invoke_subagent even when Native Subagent Guard is enabled.",
    recommendation: "Leave empty unless a specific debugging session requires native subagents.",
  },
  acp_native_shell_guard: {
    label: "Native Shell Guard",
    summary: "Block agy native run_command when shell is bridged.",
    detail: "Routes shell execution through the bridged OpenCode shell tool while shell bridging is active.",
    recommendation: "Keep \"true\" while bridging the OpenCode shell tool.",
    recommendedValue: "true",
    options: {
      true: "Deny agy native run_command while shell bridging is active.",
      false: "Allow agy to run native run_command directly.",
    },
  },
  acp_native_shell_allowlist: {
    label: "Native Shell Allowlist",
    summary: "Session IDs exempt from the native shell guard.",
    detail: "Lists OpenCode session IDs permitted to use agy native run_command despite Native Shell Guard.",
    recommendation: "Leave empty unless a specific session must bypass the bridged shell tool.",
  },
  acp_subagent_shadow_sessions: {
    label: "Subagent Shadow Sessions",
    summary: "Mirror agy native subagents as read-only child sessions.",
    detail: "Creates read-only child sessions in OpenCode so native invoke_subagent progress and final reports remain visible in the UI.",
    recommendation: "Keep \"true\" for better visibility of subagent runs.",
    recommendedValue: "true",
    options: {
      true: "Mirror native invoke_subagent runs into read-only OpenCode child sessions.",
      false: "Disable shadow child sessions and subagent reporter hooks.",
    },
  },
  acp_revert_checkpoints: {
    label: "Revert Checkpoints",
    summary: "Frozen fork checkpoints kept per session for fast revert.",
    detail: "Integer 0-20. Higher values allow reverting further back without replaying the whole conversation, using more agy forks.",
    recommendation: "Keep 5 for fast recent reverts; set 0 to disable proactive session/fork checkpoints.",
  },
  acp_revert_max_forks_per_process: {
    label: "Max Forks Per Process",
    summary: "Recycle idle agy child after this many session forks.",
    detail: "Integer 5-100. Bounds SQLite file descriptor and memory growth across repeated revert checkpoints.",
    recommendation: "Keep 24 unless you hit high memory usage from long multi-revert sessions.",
  },
  acp_revert_prune_on_recycle: {
    label: "Prune Checkpoints on Recycle",
    summary: "Delete expired checkpoint DB files after recycling agy.",
    detail: "Opt-in cleanup of stale conversation .db/-wal/-shm files when an idle primary agy child closes or recycles.",
    recommendation: "Keep \"false\" to stay strictly inside ACP RPC boundaries unless disk space is constrained.",
    recommendedValue: "false",
    options: {
      true: "Remove expired checkpoint database files after idle recycle.",
      false: "Never unlink agy conversation database files (safe default).",
    },
  },
  acp_footer_show_email: {
    label: "Footer Account Email",
    summary: "Display active account identity in the footer badge.",
    detail: "Shows the active email (or local part on narrow terminals) in the OpenCode footer. Applies immediately without restarting agy.",
    recommendation: "Keep \"true\" when juggling multiple accounts.",
    recommendedValue: "true",
    options: {
      true: "Show the active account email in the footer.",
      false: "Hide the account email segment from the footer.",
    },
  },
  acp_footer_show_quota: {
    label: "Footer Quota Badge",
    summary: "Display remaining 5h and 1w quota in the footer badge.",
    detail: "Shows active-model-group quota percentages in the footer on terminals at least 72 columns wide. Applies live.",
    recommendation: "Keep \"true\" to monitor remaining quota at a glance.",
    recommendedValue: "true",
    options: {
      true: "Show 5h and 1w quota percentages in the footer.",
      false: "Hide the quota segment from the footer.",
    },
  },
  debug: {
    label: "Debug Logging",
    summary: "Write verbose plugin debug logs to local state.",
    detail: "Enables extra debug log entries under the plugin state directory. Secrets and tokens are never logged.",
    recommendation: "Keep \"false\" normally; enable temporarily when diagnosing issues.",
    recommendedValue: "false",
    options: {
      true: "Write verbose debug logs to plugin-owned state.",
      false: "Log warnings and errors only (default).",
    },
  },
}

export const ADVANCED_SETTING_KEYS: ReadonlySet<SettingKey> = new Set([
  "acp_min_version",
  "acp_tool_narration",
  "acp_mcp_scope",
  "acp_gemini_dir",
  "acp_native_subagent_allowlist",
  "acp_native_shell_allowlist",
  "acp_revert_max_forks_per_process",
  "acp_deid_integration",
  "acp_deid_mode",
  "acp_deid_strict_media_extensions",
  "acp_deid_strict_deny_tools",
])

const JSON_ONLY_DASHBOARD_LABELS: Partial<Record<SettingKey, string>> = {
  config_version: "JSON only (managed by Doctor / Migrate)",
  accounts: "JSON only (managed via Accounts)",
  default_account: "JSON only (managed via Accounts)",
}

export function getSettingMetadata(key: SettingKey): SettingDisplayMetadata {
  return SETTING_METADATA[key]
}

export function formatSettingLabel(key: SettingKey): string {
  return SETTING_METADATA[key].label
}

/** Returns the display name shown inside the TUI Settings dashboard, or a clear
 * note for JSON-only lifecycle keys managed outside Settings. */
export function formatDashboardSettingName(key: SettingKey): string {
  const jsonOnly = JSON_ONLY_DASHBOARD_LABELS[key]
  if (jsonOnly !== undefined) return jsonOnly
  const label = SETTING_METADATA[key].label
  return ADVANCED_SETTING_KEYS.has(key) ? `Advanced > ${label}` : label
}

export function formatSettingListDescription(view: SettingView): string {
  const meta = SETTING_METADATA[view.key]
  const tags: string[] = []
  if (view.locked === true) {
    tags.push("locked")
  } else if (view.provenance === "project") {
    tags.push("project - read-only")
  } else if (view.provenance === "user") {
    tags.push("user")
  } else {
    tags.push("default")
  }
  if (view.risk === "risky") tags.push("risky")
  if (view.restartPending) tags.push("restart pending")
  return `${meta.summary} [${tags.join(", ")}]`
}
