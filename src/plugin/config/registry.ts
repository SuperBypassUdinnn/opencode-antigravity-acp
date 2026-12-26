// Purpose: Single source of truth for the v2 configuration Zod schema, per-key defaults, channel/risk/scope metadata, and DEFAULT_CONFIG, exported for schema, docs, and asset generation.
// Data & Logic Flow: AntigravityConfigSchema assembles per-key Zod schemas; SETTINGS defines each key's schema, default, channel, scope, risk, and description; DEFAULT_CONFIG is built from defaultValue entries and settingDefinition looks up keys by name.
// Key Components: AntigravityConfigSchema, AntigravityConfig, SettingKey, SETTINGS, DEFAULT_CONFIG, settingDefinition

/**
 * Setting registry for the v2 configuration schema.
 *
 * The registry is the single source for the Zod schema, defaults, risk
 * metadata, user-only flags, provenance descriptions, generated
 * assets/antigravity.schema.json, dashboard rows, and documentation tables
 * (spec Section 4.1). Every entry is verified against agy by S2 or a
 * subsequent probe, so status is "verified" everywhere; since is "1.5.22"
 * for acp_min_version and "1.6.0" for every other live-verified agy control.
 */

import { z } from "zod";

type SettingChannel =
  | "spawn-flag"
  | "spawn-env"
  | "managed-settings"
  | "acp-config"
  | "dashboard";

type SettingApplies = "spawn" | "turn" | "dashboard";

type SettingStatus = "verified" | "candidate" | "excluded";

type SettingScope = "user" | "both";

type SettingRisk = "normal" | "risky";

// ---------------------------------------------------------------------------
// Per-key Zod schemas (single source of the Zod types)
// ---------------------------------------------------------------------------

const profileIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, {
    message: "profile id must match ^[a-z0-9][a-z0-9_-]{0,31}$",
  })
  .refine((id) => id !== "default", {
    message: "default is a reserved profile id",
  });

const profilesSchema = z
  .record(profileIdSchema, z.object({ home: z.string() }))
  .refine((record) => !Object.keys(record).includes("default"), {
    message: "default is a reserved profile id",
  })
  .default({});

const configVersionSchema = z.literal(2).default(2);
const defaultProfileSchema = z.string().default("default");
const maxProfilesSchema = z.number().int().min(1).max(10).default(5);
const acpAuxRequestsSchema = z.enum(["agy", "skip"]).default("agy");

const autoCompactOverrideSchema = z.string().refine((value) => {
  const percent = /^([0-9]+)%$/.exec(value);
  if (percent) {
    const n = Number(percent[1]);
    return n >= 50 && n <= 95;
  }
  const tokens = /^([0-9]+)([KkMm])?$/.exec(value);
  if (tokens) {
    const multiplier = tokens[2] === undefined ? 1 : tokens[2].toLowerCase() === "k" ? 1024 : 1048576;
    return Number(tokens[1]) * multiplier >= 131072;
  }
  return false;
}, {
  message: "expected an integer percentage from 50% through 95% or at least 128K tokens",
}).default("85%");

const agyPathSchema = z.string().default("agy");
const acpMinVersionSchema = z.string().default("1.5.22");
const acpSandboxSchema = z.boolean().default(false);
const acpIdleMsSchema = z.number().int().min(1).default(600000);
const acpPermissionFallbackSchema = z.enum(["deny", "allow"]).default("deny");
const acpAutoApproveSchema = z.boolean().default(false);
const acpMcpScopeSchema = z.enum(["managed", "isolated", "inherit", "custom"]).default("managed");
const acpGeminiDirSchema = z.string().default("");
const acpMcpIncludeSchema = z.array(z.string()).default([]);
const acpMcpExcludeSchema = z.array(z.string()).default([]);
const acpMaxConcurrentChildrenSchema = z.number().int().min(1).default(4);
const acpThoughtLevelSchema = z.enum(["low", "medium", "high", "xhigh"]).optional();
const acpToolNarrationSchema = z.enum(["summary", "full", "off"]).default("summary");
const acpDeidIntegrationSchema = z.boolean().default(true);
const acpDeidModeSchema = z.enum(["partial", "strict"]).default("partial");
const debugSchema = z.boolean().default(false);

// ---------------------------------------------------------------------------
// Schema, type, and key type
// ---------------------------------------------------------------------------

export const AntigravityConfigSchema = z.object({
  config_version: configVersionSchema,
  profiles: profilesSchema,
  default_profile: defaultProfileSchema,
  max_profiles: maxProfilesSchema,
  acp_aux_requests: acpAuxRequestsSchema,
  acp_auto_compact_override: autoCompactOverrideSchema,
  agy_path: agyPathSchema,
  acp_min_version: acpMinVersionSchema,
  acp_sandbox: acpSandboxSchema,
  acp_idle_ms: acpIdleMsSchema,
  acp_permission_fallback: acpPermissionFallbackSchema,
  acp_auto_approve: acpAutoApproveSchema,
  acp_mcp_scope: acpMcpScopeSchema,
  acp_gemini_dir: acpGeminiDirSchema,
  acp_mcp_include: acpMcpIncludeSchema,
  acp_mcp_exclude: acpMcpExcludeSchema,
  acp_max_concurrent_children: acpMaxConcurrentChildrenSchema,
  acp_thought_level: acpThoughtLevelSchema,
  acp_tool_narration: acpToolNarrationSchema,
  acp_deid_integration: acpDeidIntegrationSchema,
  acp_deid_mode: acpDeidModeSchema,
  debug: debugSchema,
});

export type AntigravityConfig = z.infer<typeof AntigravityConfigSchema>;

export type SettingKey = keyof AntigravityConfig;

// ---------------------------------------------------------------------------
// Registry entries
// ---------------------------------------------------------------------------

interface SettingDefinition {
  key: SettingKey;
  schema: z.ZodType;
  defaultValue: unknown;
  channel: SettingChannel;
  applies: SettingApplies;
  status: SettingStatus;
  since?: string;
  scope: SettingScope;
  risk?: SettingRisk;
  description: string;
  reason?: string;
}

export const SETTINGS: readonly SettingDefinition[] = [
  {
    key: "config_version",
    schema: configVersionSchema,
    defaultValue: 2,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Config file format version. Literal 2; absence marks legacy input, not an error by itself. Written by explicit save or migration only; not editable as a dashboard setting.",
  },
  {
    key: "profiles",
    schema: profilesSchema,
    defaultValue: {},
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Named profile map of profile id to { home: string }. Profile ids match ^[a-z0-9][a-z0-9_-]{0,31}$; default is reserved. User-config only.",
  },
  {
    key: "default_profile",
    schema: defaultProfileSchema,
    defaultValue: "default",
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Profile id used for new or unmapped sessions. Must be default or an existing named profile id. User-config only.",
  },
  {
    key: "max_profiles",
    schema: maxProfilesSchema,
    defaultValue: 5,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Upper bound on named profiles. Integer from 1 to 10; counts named profiles only, excluding the built-in default. User-config only.",
  },
  {
    key: "acp_aux_requests",
    schema: acpAuxRequestsSchema,
    defaultValue: "agy",
    channel: "acp-config",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "How auxiliary OpenCode requests (title, compaction, generate) are handled: agy routes them through isolated agy ACP sessions; skip fails them locally without spawning agy.",
  },
  {
    key: "acp_auto_compact_override",
    schema: autoCompactOverrideSchema,
    defaultValue: "85%",
    channel: "spawn-env",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Compaction threshold sent to agy as AGY_CLI_AUTO_COMPACT_OVERRIDE. Integer percentage 50% through 95%, or absolute integer tokens (optional K or M suffix) of at least 128K (131072). Out-of-window values fall back to 85% at model selection.",
  },
  {
    key: "agy_path",
    schema: agyPathSchema,
    defaultValue: "agy",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Executable name or path of the agy binary used for all agy subprocesses.",
  },
  {
    key: "acp_min_version",
    schema: acpMinVersionSchema,
    defaultValue: "1.5.22",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.5.22",
    scope: "both",
    description: "Minimum agy protocol version accepted by the presence probe; models are hidden when agy reports an older version.",
  },
  {
    key: "acp_sandbox",
    schema: acpSandboxSchema,
    defaultValue: false,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Pass --sandbox to agy: run tools in a sandbox with terminal restrictions enabled.",
  },
  {
    key: "acp_idle_ms",
    schema: acpIdleMsSchema,
    defaultValue: 600000,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Idle timeout in milliseconds before the ACP transport session is closed. Positive integer.",
  },
  {
    key: "acp_permission_fallback",
    schema: acpPermissionFallbackSchema,
    defaultValue: "deny",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    risk: "risky",
    reason: "Setting allow proceeds with tool execution when user intent cannot be determined, granting tools implicitly without consent.",
    description: "Default permission decision when the ACP transport cannot determine the user's intent: deny blocks, allow proceeds. Risky when allow.",
  },
  {
    key: "acp_auto_approve",
    schema: acpAutoApproveSchema,
    defaultValue: false,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    risk: "risky",
    reason: "Setting true lets agy run arbitrary workspace commands (read, write, execute) without asking the user; enable only for trusted models in disposable or isolated workspaces.",
    description: "Opt-in tool execution for the ACP transport: agy is spawned with --dangerously-skip-permissions. Risky when true.",
  },
  {
    key: "acp_mcp_scope",
    schema: acpMcpScopeSchema,
    defaultValue: "managed",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Scope of the agy child's Gemini root: managed (persistent shared directory), isolated (temporary per connection), inherit (the user's own root), or custom (acp_gemini_dir).",
  },
  {
    key: "acp_gemini_dir",
    schema: acpGeminiDirSchema,
    defaultValue: "",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Gemini/agy settings directory used when acp_mcp_scope is custom, passed to agy acp --gemini-dir unchanged. Never credential isolation.",
  },
  {
    key: "acp_mcp_include",
    schema: acpMcpIncludeSchema,
    defaultValue: [],
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "MCP server names included when mirroring OpenCode MCP servers into agy sessions. An empty list includes every enabled server.",
  },
  {
    key: "acp_mcp_exclude",
    schema: acpMcpExcludeSchema,
    defaultValue: [],
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "MCP server names excluded from the mirrored catalog. Exclude always wins over include.",
  },
  {
    key: "acp_max_concurrent_children",
    schema: acpMaxConcurrentChildrenSchema,
    defaultValue: 4,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Maximum concurrent agy acp child processes across all host locations. Requests beyond the cap wait FIFO; they are never failed fast.",
  },
  {
    key: "acp_thought_level",
    schema: acpThoughtLevelSchema,
    defaultValue: undefined,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Reasoning effort applied to an agy ACP session when the request carries no variant tier: low, medium, high, or xhigh. Unset leaves agy's default.",
  },
  {
    key: "acp_tool_narration",
    schema: acpToolNarrationSchema,
    defaultValue: "summary",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "How agy tool calls are narrated into the transcript: summary (one line per call), full (per status change), or off. Fallback while native tool parts are unavailable.",
  },
  {
    key: "acp_deid_integration",
    schema: acpDeidIntegrationSchema,
    defaultValue: true,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Deid integration: auto-activates when a deid vault is detected. Task 7 activation wiring reads this key; set false to skip deid activation entirely.",
  },
  {
    key: "acp_deid_mode",
    schema: acpDeidModeSchema,
    defaultValue: "partial",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Deid delivery mode: partial (best-effort, default) or strict. strict requires the phase-2 delivery and currently fails activation with an explicit diagnostic; the hooks adapter requires a persistent gemini root (managed default via acp_mcp_scope managed, or custom acp_gemini_dir).",
  },
  {
    key: "debug",
    schema: debugSchema,
    defaultValue: false,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Enable debug logging to plugin-owned state. No secrets are logged.",
  },
] as const;

// ---------------------------------------------------------------------------
// Derived defaults and lookup
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: AntigravityConfig = Object.fromEntries(
  SETTINGS.flatMap((def) =>
    def.defaultValue === undefined ? [] : [[def.key, def.defaultValue]],
  ),
) as unknown as AntigravityConfig;

export function settingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS.find((def) => def.key === (key as SettingKey));
}
