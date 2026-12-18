/**
 * Configuration schema for opencode-antigravity-auth plugin.
 * 
 * Config file locations (in priority order, highest wins):
 * - Project: .opencode/antigravity.json
 * - User: ~/.config/opencode/antigravity.json (Linux/Mac)
 *         %APPDATA%\opencode\antigravity.json (Windows)
 * 
 * Environment variables always override config file values.
 */

import { z } from "zod";
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * Account selection strategy for distributing requests across accounts.
 * 
 * - `sticky`: Use same account until rate-limited. Preserves prompt cache.
 * - `round-robin`: Rotate to next account on every request. Maximum throughput.
 * - `hybrid` (default): Deterministic selection based on health score + token bucket + LRU freshness.
 */
const AccountSelectionStrategySchema = z.enum(['sticky', 'round-robin', 'hybrid']);
export type AccountSelectionStrategy = z.infer<typeof AccountSelectionStrategySchema>;

/**
 * Toast notification scope for controlling which sessions show toasts.
 * 
 * - `root_only` (default): Only show toasts for root sessions (no parentID).
 *   Subagents and background tasks won't show toast notifications.
 * - `all`: Show toasts for all sessions including subagents and background tasks.
 */
const ToastScopeSchema = z.enum(['root_only', 'all']);

/**
 * Scheduling mode for rate limit behavior.
 * 
 * - `cache_first`: Wait for same account to recover (preserves prompt cache). Default.
 * - `balance`: Switch account immediately on rate limit. Maximum availability.
 * - `performance_first`: Round-robin distribution for maximum throughput.
 */
const SchedulingModeSchema = z.enum(['cache_first', 'balance', 'performance_first']);

/**
 * Signature cache configuration for persisting thinking block signatures to disk.
 */
export const SignatureCacheConfigSchema = z.object({
  /** Enable disk caching of signatures (default: true) */
  enabled: z.boolean().default(true),
  
  /** In-memory TTL in seconds (default: 3600 = 1 hour) */
  memory_ttl_seconds: z.number().min(60).max(86400).default(3600),
  
  /** Disk TTL in seconds (default: 172800 = 48 hours) */
  disk_ttl_seconds: z.number().min(3600).max(604800).default(172800),
  
  /** Background write interval in seconds (default: 60) */
  write_interval_seconds: z.number().min(10).max(600).default(60),
});

/**
 * Main configuration schema for the Antigravity OAuth plugin.
 */
export const AntigravityConfigSchema = z.object({
  /** JSON Schema reference for IDE support */
  $schema: z.string().optional(),
  
  // =========================================================================
  // General Settings
  // =========================================================================
  
  /** 
   * Suppress most toast notifications (rate limit, account switching, etc.)
   * Recovery toasts are always shown regardless of this setting.
   * Env override: OPENCODE_ANTIGRAVITY_QUIET=1
   * @default false
   */
  quiet_mode: z.boolean().default(false),

  /**
   * When a Google 403 carries a Terms of Service disable or an account
   * verification requirement, rotation to the next account is what turned
   * rejections into repeated enforcement signals against real accounts
   * (2026-12-07 incident). When false (default) the turn stops immediately:
   * the rejection reaches the SDK caller and no further account is attempted.
   * When true, the legacy behavior is restored and the loop rotates to another
   * account on these signals.
   * Env override: none (config file only)
   * @default false
   */
  rotate_on_risk_signal: z.boolean().default(false),

  /**
   * Scope of competing-client fingerprint sanitization in request bodies.
   * 
   * - `system`: Sanitize `systemInstruction` text only — the legacy behavior,
   *   narrow and safe. This is the function-level default when a caller does
   *   not pass a scope.
   * - `all`: Also sanitize `tools[].functionDeclarations[].description` and
   *   `contents[].parts[].text`. Competing-client fingerprints can hide in tool
   *   descriptions and user text just as they can in the system instruction.
   *   Tool `name`s are never touched, and thinking parts (`thought: true`) are
   *   never mutated.
   * 
   * The config default is `all` so every intercepted request scrubs prose
   * everywhere the known filter can read it. Callers that opt out keep the
   * function-level default of `system`.
   * Env override: none (config file only)
   * @default "all"
   */
  sanitize_payload_scope: z.enum(["system", "all"]).default("all"),

  /**
   * Rebuild the upstream system prompt as the preserved Antigravity identity
   * plus a truncated instruction block, so a large upstream manual (e.g.
   * ~88 KB) is not re-sent on every request while the Antigravity identity
   * stays intact.
   * Opt-in because it changes what the model reads.
   * Env override: none (config file only)
   * @default false
   */
  compact_system_prompt: z.boolean().default(false),

  /**
   * Maximum characters of the truncated instruction block when
   * compact_system_prompt is enabled, cut at the last newline with an
   * explicit truncation marker.
   * Env override: none (config file only)
   * @default 8000
   */
  compact_system_prompt_chars: z.number().min(1000).max(100000).default(8000),

  /**
   * Align requestId/sessionId/tool shape with the native Antigravity client:
   * negative int64 sessionId, agent/<id>/<ts>/<trajectory>/<step> requestId,
   * and one functionDeclaration per tool object.
   * Experimental: opt-in because it changes the wire envelope.
   * Env override: none (config file only)
   * @default false
   */
  native_envelope: z.boolean().default(false),
  
  /**
   * Control which sessions show toast notifications.
   * 
   * - `root_only` (default): Only root sessions show toasts.
   *   Subagents and background tasks will be silent (less spam).
   * - `all`: All sessions show toasts including subagents and background tasks.
   * 
   * Debug logging captures all toasts regardless of this setting.
   * Env override: OPENCODE_ANTIGRAVITY_TOAST_SCOPE=all
   * @default "root_only"
   */
  toast_scope: ToastScopeSchema.default('root_only'),
  
  /**
   * Enable debug logging to file.
   * Env override: OPENCODE_ANTIGRAVITY_DEBUG=1
   * @default false
   */
  debug: z.boolean().default(false),

  /**
   * Show debug logs in the TUI log panel.
   * Works independently from `debug` file logging.
   * Env override: OPENCODE_ANTIGRAVITY_DEBUG_TUI=1
   * @default false
   */
  debug_tui: z.boolean().default(false),
  
  /**
   * Custom directory for debug logs.
   * Env override: OPENCODE_ANTIGRAVITY_LOG_DIR=/path/to/logs
   * @default OS-specific config dir + "/antigravity-logs"
   */
  log_dir: z.string().optional(),

  // =========================================================================
  // ACP Transport
  // =========================================================================

  /**
   * Path segment under the Antigravity hub where the ACP transport is
   * mounted. Later tasks read this via the same config object the wire keys
   * use.
   * Env override: none (config file only)
   * @default "agy"
   */
  agy_path: z.string().default("agy"),

  /**
   * Minimum Antigravity protocol version the ACP transport client is
   * allowed to speak.
   * Env override: none (config file only)
   * @default "1.5.22"
   */
  acp_min_version: z.string().default("1.5.22"),

  /**
   * Run the ACP transport in sandbox mode (no real model calls).
   * Env override: none (config file only)
   * @default false
   */
  acp_sandbox: z.boolean().default(false),

  /**
   * Idle timeout in milliseconds before the ACP transport session is closed.
   * Must be a positive integer.
   * Env override: none (config file only)
   * @default 600000
   */
  acp_idle_ms: z.number().int().min(1).default(600000),

  /**
   * Default permission decision when the ACP transport cannot determine the
   * user's intent: "deny" blocks, "allow" proceeds.
   * Env override: none (config file only)
   * @default "deny"
   */
  acp_permission_fallback: z.enum(["deny", "allow"]).default("deny"),

  /**
   * Opt-in tool execution for the ACP transport. When true, `agy acp` is
   * spawned with `--dangerously-skip-permissions`, so agy's tools (run_command,
   * fs, terminal) execute without asking the user for permission.
   *
   * RISK: with `acp_auto_approve: true`, agy may run arbitrary commands in the
   * workspace — it can read and write files and execute processes without
   * asking. Only enable this when you trust the model and the workspace is
   * disposable or isolated. Default false keeps `acp_permission_fallback`
   * (default `deny`) as the only permission answer, so ACP models stay
   * chat-only and no tool is ever granted implicitly.
   * Env override: none (config file only)
   * @default false
   */
  acp_auto_approve: z.boolean().default(false),

  /**
   * Scope of the agy child's Gemini root (MCP registry location).
   *
   * - `managed` (default): a persistent shared directory at
   *   `managedGeminiDir()` (`$XDG_DATA_HOME/opencode/antigravity-acp/gemini`,
   *   falling back to `~/.local/share/opencode/antigravity-acp/gemini`).
   *   The directory is created on spawn and is never deleted on dispose, so
   *   agy conversation state and the mirrored MCP registry survive across
   *   sessions. The child loads the MCP servers mirrored through the catalog.
   * - `isolated`: a fresh temporary directory per connection, passed as
   *   `agy acp --gemini-dir <dir>`. The child loads no MCP servers.
   *   Credentials live in `$HOME/.config/antigravity`, which `--gemini-dir`
   *   does not relocate, so authentication still works. `isolated` also drops
   *   personal customizations (`settings.json`, `skills.json`, agents); only
   *   "no MCP servers" is promised.
   * - `inherit`: no `--gemini-dir`; agy uses the user's own root, as today.
   * - `custom`: a user-configured directory, used as-is. The directory must
   *   exist; a missing directory is rejected with an error naming the path.
   * Env override: none (config file only)
   * @default "managed"
   */
  acp_mcp_scope: z.enum(["managed", "isolated", "inherit", "custom"]).default("managed"),

  /**
   * Gemini root used when `acp_mcp_scope` is `custom`. The directory must
   * exist; it is passed to `agy acp --gemini-dir <dir>` unchanged. Empty
   * unless the scope is `custom`.
   * Env override: none (config file only)
   * @default ""
   */
  acp_gemini_dir: z.string().default(""),

  /**
   * MCP server names to include when mirroring OpenCode MCP servers into agy
   * sessions. An empty list means every enabled server is mirrored.
   * Env override: none (config file only)
   * @default []
   */
  acp_mcp_include: z.array(z.string()).default([]),

  /**
   * MCP server names to exclude when mirroring OpenCode MCP servers into agy
   * sessions. Exclude always wins over include.
   * Env override: none (config file only)
   * @default []
   */
  acp_mcp_exclude: z.array(z.string()).default([]),

  /**
   * Maximum number of concurrent `agy acp` child processes across all host
   * locations in this OpenCode process. Requests beyond the cap wait FIFO;
   * they are never failed fast. Must be >= 1.
   * Env override: none (config file only)
   * @default 4
   */
  acp_max_concurrent_children: z.number().int().min(1).default(4),

  /**
   * The reasoning effort (`thought_level`) applied to an agy ACP session when
   * the request carries no variant thinking tier: `low`, `medium`, `high`
   * (agy's own default), or `xhigh`. The selected variant's tier wins when
   * the request body carries one; when neither is set, nothing is sent and
   * agy's own default applies. The option is applied after `session/new`,
   * `session/load`, and `session/fork`, right after `session/set_model` so
   * the model selection cannot override it. A rejection of the option never
   * fails the turn: agy's default effort applies instead.
   * Env override: none (config file only)
   */
  acp_thought_level: z.enum(["low", "medium", "high", "xhigh"]).optional(),

  /**
   * How the ACP transport narrates tool calls into the OpenCode transcript:
   * `summary` emits one `[tool]` line per tool call (default), `full` restores
   * the previous per-status-change narration, and `off` disables narration.
   * Env override: none (config file only)
   * @default "summary"
   */
  acp_tool_narration: z.enum(["summary", "full", "off"]).default("summary"),

  // =========================================================================
  // Thinking Blocks
  // =========================================================================
  
  /**
   * Preserve thinking blocks for Claude models using signature caching.
   * 
   * When false (default): Thinking blocks are stripped for reliability.
   * When true: Full context preserved, but may encounter signature errors.
   * 
   * Env override: OPENCODE_ANTIGRAVITY_KEEP_THINKING=1
   * @default false
   */
  keep_thinking: z.boolean().default(false),

  /**
   * Send the separate Claude thinking warmup request; default false obtains
   * the signature from the first real request instead of spending an extra
   * request on a dummy warmup call.
   *
   * @default false
   */
  thinking_warmup: z.boolean().default(false),
  
  // =========================================================================
  // Session Recovery
  // =========================================================================
  
  /**
   * Enable automatic session recovery from tool_result_missing errors.
   * When enabled, shows a toast notification when recoverable errors occur.
   * 
   * @default true
   */
  session_recovery: z.boolean().default(true),
  
  /**
   * Automatically send a "continue" prompt after successful recovery.
   * Only applies when session_recovery is enabled.
   * 
   * When false: Only shows toast notification, user must manually continue.
   * When true: Automatically sends "continue" to resume the session.
   * 
   * @default false
   */
  auto_resume: z.boolean().default(false),
  
  /**
   * Custom text to send when auto-resuming after recovery.
   * Only used when auto_resume is enabled.
   * 
   * @default "continue"
   */
  resume_text: z.string().default("continue"),
  
  // =========================================================================
  // Signature Caching
  // =========================================================================
  
  /**
   * Signature cache configuration for persisting thinking block signatures.
   * Only used when keep_thinking is enabled.
   */
  signature_cache: SignatureCacheConfigSchema.optional(),
  
  // =========================================================================
  // Empty Response Retry (ported from LLM-API-Key-Proxy)
  // =========================================================================
  
  /**
   * Maximum retry attempts when Antigravity returns an empty response.
   * Empty responses occur when no candidates/choices are returned.
   * 
   * @default 4
   */
  empty_response_max_attempts: z.number().min(1).max(10).default(4),
  
  /**
   * Delay in milliseconds between empty response retries.
   * 
   * @default 2000
   */
  empty_response_retry_delay_ms: z.number().min(500).max(10000).default(2000),
  
  // =========================================================================
  // Tool ID Recovery (ported from LLM-API-Key-Proxy)
  // =========================================================================
  
  /**
   * Enable tool ID orphan recovery.
   * When tool responses have mismatched IDs (due to context compaction),
   * attempt to match them by function name or create placeholders.
   * 
   * @default true
   */
  tool_id_recovery: z.boolean().default(true),
  
  // =========================================================================
  // Tool Hallucination Prevention (ported from LLM-API-Key-Proxy)
  // =========================================================================
  
  /**
   * Enable tool hallucination prevention for Claude models.
   * When enabled, injects:
   * - Parameter signatures into tool descriptions
   * - System instruction with strict tool usage rules
   * 
   * This helps prevent Claude from using parameter names from its training
   * data instead of the actual schema.
   * 
   * @default true
   */
  claude_tool_hardening: z.boolean().default(true),

  /**
   * Enable Claude prompt auto-caching by adding top-level cache_control when absent.
   *
   * @default false
   */
  claude_prompt_auto_caching: z.boolean().default(false),
  
  // =========================================================================
  // Proactive Token Refresh (ported from LLM-API-Key-Proxy)
  // =========================================================================
  
  /**
   * Enable proactive background token refresh.
   * When enabled, tokens are refreshed in the background before they expire,
   * ensuring requests never block on token refresh.
   * 
   * @default true
   */
  proactive_token_refresh: z.boolean().default(true),
  
  /**
   * Seconds before token expiry to trigger proactive refresh.
   * Default is 30 minutes (1800 seconds).
   * 
   * @default 1800
   */
  proactive_refresh_buffer_seconds: z.number().min(60).max(7200).default(1800),
  
  /**
   * Interval between proactive refresh checks in seconds.
   * Default is 5 minutes (300 seconds).
   * 
   * @default 300
   */
  proactive_refresh_check_interval_seconds: z.number().min(30).max(1800).default(300),
  
  // =========================================================================
  // Rate Limiting
  // =========================================================================
  
  /**
   * Maximum time in seconds to wait when all accounts are rate-limited.
   * If the minimum wait time across all accounts exceeds this threshold,
   * the plugin fails fast with an error instead of hanging.
   * 
   * Set to 0 to disable (wait indefinitely).
   * 
   * @default 300 (5 minutes)
   */
  max_rate_limit_wait_seconds: z.number().min(0).max(3600).default(300),

  // The legacy Gemini CLI quota pool (cloudcode-pa endpoint) was removed
  // permanently. The former `quota_fallback` and `cli_first` options no longer
  // exist: an exhausted Antigravity pool always surfaces a quota-exhausted
  // error with its reset time.

  /**
   * Strategy for selecting accounts when making requests.
   * Env override: OPENCODE_ANTIGRAVITY_ACCOUNT_SELECTION_STRATEGY
   * @default "hybrid"
   */
  account_selection_strategy: AccountSelectionStrategySchema.default('hybrid'),
  
  /**
   * Enable PID-based account offset for multi-session distribution.
   * 
   * When enabled, different sessions (PIDs) will prefer different starting
   * accounts, which helps distribute load when running multiple parallel agents.
   * 
   * When disabled (default), accounts start from the same index, which preserves
   * Anthropic's prompt cache across restarts (recommended for single-session use).
   * 
   * Env override: OPENCODE_ANTIGRAVITY_PID_OFFSET_ENABLED=1
   * @default false
   */
  pid_offset_enabled: z.boolean().default(false),

  /**
   * Spend one request on a free account whose weekly quota window has not
   * started yet, before falling back to the normal ranking.
   *
   * Google starts a free account's weekly window on first use, so a pool that
   * always prefers Pro accounts never starts the countdown on its free
   * accounts and their weekly capacity is never scheduled to renew. Each free
   * account is warmed once per process, and an account whose weekly reset
   * stamp is already running is left to normal selection.
   *
   * @default true
   */
  free_account_first: z.boolean().default(true),

  /**
   * Prefer free accounts for free-tier model requests (the hydrogen family):
   * on every rotation round the pool's free accounts are drained first, and a
   * pro account is only selected when no free account passes the standard
   * availability filters (rate limits, soft quota, cooldown, license bench).
   *
   * When false (default): free accounts are not drained first, which
   * conserves free-account weekly quota and avoids burning free accounts on
   * low-value free-tier requests.
   *
   * @default false
   */
  free_tier_first: z.boolean().default(false),
   
   /**
      * Switch to another account immediately on first rate limit (after 1s delay).
      * When disabled, retries same account first, then switches on second rate limit.
      * 
      * When false (default): a first 429 retries the same account after a short
      * delay instead of rotating, which avoids burning through the account pool
      * on transient capacity signals. Rotation happens on a second rate limit.
      *
      * @default false
      */
    switch_on_first_rate_limit: z.boolean().default(false),
    
    /**
     * Scheduling mode for rate limit behavior.
     * 
     * - `cache_first`: Wait for same account to recover (preserves prompt cache). Default.
     * - `balance`: Switch account immediately on rate limit. Maximum availability.
     * - `performance_first`: Round-robin distribution for maximum throughput.
     * 
     * Env override: OPENCODE_ANTIGRAVITY_SCHEDULING_MODE
     * @default "cache_first"
     */
    scheduling_mode: SchedulingModeSchema.default('cache_first'),
    
    /**
     * Maximum seconds to wait for same account in cache_first mode.
     * If the account's rate limit reset time exceeds this, switch accounts.
     * 
     * @default 60
     */
    max_cache_first_wait_seconds: z.number().min(5).max(300).default(60),
    
    /**
     * TTL in seconds for failure count expiration.
     * After this period of no failures, consecutiveFailures resets to 0.
     * This prevents old failures from permanently penalizing an account.
     * 
     * @default 3600 (1 hour)
     */
    failure_ttl_seconds: z.number().min(60).max(7200).default(3600),
   
   /**
    * Default retry delay in seconds when API doesn't return a retry-after header.
    * Lower values allow faster retries but may trigger more 429 errors.
    * 
    * @default 60
    */
   default_retry_after_seconds: z.number().min(1).max(300).default(60),
   
   /**
    * Maximum backoff delay in seconds for exponential retry.
    * This caps how long the exponential backoff can grow.
    * 
    * @default 60
    */
   max_backoff_seconds: z.number().min(5).max(300).default(60),
   
   /**
    * Maximum random delay in milliseconds before each API request.
    * Adds timing jitter to break predictable request cadence patterns.
    * Set to 0 to disable request jitter.
    * 
    * @default 750
    */
   request_jitter_max_ms: z.number().min(0).max(5000).default(750),
   
   /**
    * Soft quota threshold percentage (1-100).
    * When an account's quota usage reaches this percentage, skip it during
    * account selection (same as if it were rate-limited).
    * 
    * Example: 90 means skip account when 90% of quota is used (10% remaining).
    * Set to 100 to disable soft quota protection.
    * 
    * @default 90
    */
   soft_quota_threshold_percent: z.number().min(1).max(100).default(90),

  /**
   * Weekly soft quota threshold percentage (1-100).
   * For accounts with two-tier quotas (5-hour and 1-week), skip an account
   * when its weekly quota usage reaches this percentage, even when its
   * 5-hour quota still has headroom. Weekly limit takes priority over 5-hour.
   *
   * Example: 99 means skip account when 99% of weekly quota is used (1% remaining).
   * Set to 100 to disable weekly soft quota protection.
   *
   * @default 99
   */
  weekly_soft_quota_threshold_percent: z.number().min(1).max(100).default(99),
   
   /**
    * How often to refresh quota data in the background (in minutes).
    * Quota is refreshed opportunistically after successful API requests.
    * Set to 0 to disable automatic refresh (manual only via Check quotas).
    * 
    * @default 15
    */
   quota_refresh_interval_minutes: z.number().min(0).max(60).default(15),

   /**
    * Pause between per-account fetches inside one quota sweep (in ms).
    * Paces the burst so 26 accounts are not queried back-to-back from one
    * IP; 0 disables the pause.
    *
    * @default 250
    */
   quota_sweep_jitter_ms: z.number().min(0).max(10_000).default(250),

   /**
    * Soft per-account cap on successful requests per rolling hour. When the
    * strategy's pick reached the cap, the least-recently-used eligible
    * account under the cap is preferred; falls back to the capped account
    * when no under-cap account exists. 0 disables the cap.
    *
    * @default 30
    */
   max_requests_per_account_per_hour: z.number().min(0).max(10_000).default(30),

   /**
    * How long quota cache is considered fresh for threshold checks (in minutes).
    * After this time, cache is stale and account is allowed (fail-open).
    * 
    * "auto" = derive from refresh interval: max(2 * refresh_interval, 10)
    * 
    * @default "auto"
    */
   soft_quota_cache_ttl_minutes: z.union([
     z.literal("auto"),
     z.number().min(1).max(120)
   ]).default("auto"),
   
   // =========================================================================
   // Health Score (used by hybrid strategy)
   // =========================================================================
   
   health_score: z.object({
     initial: z.number().min(0).max(100).default(70),
     success_reward: z.number().min(0).max(10).default(1),
     rate_limit_penalty: z.number().min(-50).max(0).default(-10),
     failure_penalty: z.number().min(-100).max(0).default(-20),
     recovery_rate_per_hour: z.number().min(0).max(20).default(2),
     min_usable: z.number().min(0).max(100).default(50),
     max_score: z.number().min(50).max(100).default(100),
   }).optional(),
   
   // =========================================================================
   // Token Bucket (for hybrid strategy)
   // =========================================================================
   
   token_bucket: z.object({
     max_tokens: z.number().min(1).max(1000).default(50),
     regeneration_rate_per_minute: z.number().min(0.1).max(60).default(6),
     initial_tokens: z.number().min(1).max(1000).default(50),
   }).optional(),
   
   // =========================================================================
   // Auto-Update
  // =========================================================================
  
  /**
   * Enable automatic plugin updates.
   * @default true
   */
  auto_update: z.boolean().default(true),

});

export type AntigravityConfig = z.infer<typeof AntigravityConfigSchema>;
export type SignatureCacheConfig = z.infer<typeof SignatureCacheConfigSchema>;

/**
 * The persistent gemini root used when `acp_mcp_scope` is `managed`. It
 * resolves `$XDG_DATA_HOME/opencode/antigravity-acp/gemini` with
 * `~/.local/share/opencode/antigravity-acp/gemini` as the fallback. The
 * directory is created by the transport on spawn and is never deleted on
 * dispose, so agy conversation state survives across sessions.
 */
export function managedGeminiDir(): string {
  const base = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
  return join(base, "opencode", "antigravity-acp", "gemini")
}

/**
 * Default configuration values.
 */
export const DEFAULT_CONFIG: AntigravityConfig = {
  quiet_mode: false,
  rotate_on_risk_signal: false,
  sanitize_payload_scope: "all",
  compact_system_prompt: false,
  compact_system_prompt_chars: 8000,
  native_envelope: false,
  toast_scope: 'root_only',
  debug: false,
  debug_tui: false,
  keep_thinking: false,
  thinking_warmup: false,
  session_recovery: true,
  auto_resume: true,
  resume_text: "continue",
  empty_response_max_attempts: 4,
  empty_response_retry_delay_ms: 2000,
  tool_id_recovery: true,
  claude_tool_hardening: true,
  claude_prompt_auto_caching: false,
  proactive_token_refresh: true,
  proactive_refresh_buffer_seconds: 1800,
  proactive_refresh_check_interval_seconds: 300,
  max_rate_limit_wait_seconds: 300,
  account_selection_strategy: 'hybrid',
  pid_offset_enabled: false,
  free_account_first: true,
  free_tier_first: false,
  switch_on_first_rate_limit: false,
  scheduling_mode: 'cache_first',
  max_cache_first_wait_seconds: 60,
  failure_ttl_seconds: 3600,
  default_retry_after_seconds: 60,
  max_backoff_seconds: 60,
  request_jitter_max_ms: 750,
  soft_quota_threshold_percent: 90,
  weekly_soft_quota_threshold_percent: 99,
  quota_refresh_interval_minutes: 15,
  quota_sweep_jitter_ms: 250,
  max_requests_per_account_per_hour: 30,
  soft_quota_cache_ttl_minutes: "auto",
  auto_update: true,
  agy_path: "agy",
  acp_min_version: "1.5.22",
  acp_sandbox: false,
  acp_idle_ms: 600000,
  acp_permission_fallback: "deny",
  acp_auto_approve: false,
  acp_mcp_scope: "managed",
  acp_gemini_dir: "",
  acp_mcp_include: [],
  acp_mcp_exclude: [],
  acp_max_concurrent_children: 4,
  acp_tool_narration: "summary",
  signature_cache: {
    enabled: true,
    memory_ttl_seconds: 3600,
    disk_ttl_seconds: 172800,
    write_interval_seconds: 60,
  },
  health_score: {
    initial: 70,
    success_reward: 1,
    rate_limit_penalty: -10,
    failure_penalty: -20,
    recovery_rate_per_hour: 2,
    min_usable: 50,
    max_score: 100,
  },
  token_bucket: {
    max_tokens: 50,
    regeneration_rate_per_minute: 6,
    initial_tokens: 50,
  },
};
