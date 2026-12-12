import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityConfigSchema } from "../src/plugin/config/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outputPath = join(__dirname, "../assets/antigravity.schema.json");

// Use zod v4's built-in toJSONSchema method
const rawSchema = AntigravityConfigSchema.toJSONSchema({
  unrepresentable: "any",
  override: (_ctx) => undefined // Use default handling
}) as Record<string, unknown>;

// Remove the "required" array since all fields have defaults and are optional
// This preserves backwards compatibility with the draft-07 schema behavior
delete rawSchema.required;

const optionDescriptions: Record<string, string> = {
  quiet_mode:
    "Suppress most toast notifications (rate limit, account switching). Recovery toasts always shown.",
  rotate_on_risk_signal:
    "When true, restores the legacy behavior of rotating to other accounts after a Terms of Service or account-verification 403. Default false stops the turn immediately and surfaces the rejection to the caller.",
  sanitize_payload_scope:
    "Scope of competing-client fingerprint sanitization. 'system' sanitizes the system instruction only (the function-level default); 'all' also sanitizes tool descriptions and contents text, never tool names or thinking parts. Schema default is 'all'.",
  compact_system_prompt:
    "Rebuild the upstream system prompt as the preserved Antigravity identity plus a truncated instruction block, so a large manual is not re-sent on every request while the Antigravity identity stays intact. Opt-in because it changes what the model reads.",
  compact_system_prompt_chars:
    "Maximum characters of the truncated instruction block when compact_system_prompt is enabled, cut at the last newline with an explicit truncation marker (1000-100000, default 8000).",
  native_envelope:
    "Experimental: aligns requestId/sessionId/tool shape with the native Antigravity client (negative int64 sessionId, agent/<id>/<ts>/<trajectory>/<step> requestId, one functionDeclaration per tool object). Opt-in because it changes the wire envelope. Default false.",
  debug:
    "Enable debug logging to file.",
  log_dir:
    "Custom directory for debug logs.",
  keep_thinking:
    "Preserve thinking blocks for Claude models using signature caching. May cause signature errors.",
  thinking_warmup:
    "Send the separate Claude thinking warmup request; default false obtains the signature from the first real request instead of spending an extra request on a dummy warmup call.",
  session_recovery:
    "Enable automatic session recovery from tool_result_missing errors.",
  auto_resume:
    "Automatically send resume prompt after successful recovery.",
  resume_text:
    "Custom text to send when auto-resuming after recovery.",
  empty_response_max_attempts:
    "Maximum retry attempts when Antigravity returns an empty response (no candidates).",
  empty_response_retry_delay_ms:
    "Delay in milliseconds between empty response retries.",
  tool_id_recovery:
    "Enable tool ID orphan recovery. Matches mismatched tool responses by function name or creates placeholders.",
  claude_tool_hardening:
    "Enable tool hallucination prevention for Claude models. Injects parameter signatures and strict usage rules.",
  claude_prompt_auto_caching:
    "Enable Claude prompt auto-caching by adding top-level cache_control when absent.",
  proactive_token_refresh:
    "Enable proactive background token refresh before expiry, ensuring requests never block.",
  proactive_refresh_buffer_seconds:
    "Seconds before token expiry to trigger proactive refresh.",
  proactive_refresh_check_interval_seconds:
    "Interval between proactive refresh checks in seconds.",
  auto_update: "Enable automatic plugin updates.",
  quota_fallback:
    "Deprecated: accepted for backward compatibility but ignored at runtime. Gemini fallback between Antigravity and Gemini CLI is always enabled.",
  cli_first:
    "Prefer gemini-cli routing before Antigravity for Gemini models. When false (default), Antigravity is tried first and gemini-cli is fallback.",
  free_account_first:
    "Spend one request on a free account whose weekly quota window has not started yet, so its weekly countdown begins, then fall back to normal ranking. Each free account is warmed once per process.",
  free_tier_first:
    "For free-tier model requests (the hydrogen family), drain the pool's free accounts first on every rotation round; a pro account is only selected when no free account passes the standard availability filters (rate limits, soft quota, cooldown, license bench). Default false keeps free accounts out of the first-pick rotation so free weekly quota is conserved.",
  toast_scope:
    "Controls which sessions show toast notifications. 'root_only' (default) shows in root session only, 'all' shows in all sessions.",
  scheduling_mode:
    "Rate limit scheduling strategy. 'cache_first' (default) waits for cooldowns, 'balance' distributes across accounts, 'performance_first' picks fastest available.",
  max_cache_first_wait_seconds:
    "Maximum seconds to wait for a rate-limited account in cache_first mode before switching.",
  failure_ttl_seconds:
    "Time in seconds before a failed account is eligible for retry.",
  switch_on_first_rate_limit:
    "Switch to another account immediately on the first rate limit (after a 1s delay). When false (default), a first 429 retries the same account before rotating, which avoids burning the pool on transient capacity signals.",
  request_jitter_max_ms:
    "Maximum random jitter in milliseconds added to outgoing requests to avoid thundering herd. Default 750ms.",
  soft_quota_threshold_percent:
    "Percentage of quota usage that triggers soft quota warnings and preemptive account switching.",
  weekly_soft_quota_threshold_percent:
    "Percentage of weekly quota usage that triggers preemptive account switching on two-tier accounts (takes priority over 5-hour quota). Set to 100 to disable.",
  quota_refresh_interval_minutes:
    "Interval in minutes between quota usage checks. Set to 0 to disable periodic checks.",
  soft_quota_cache_ttl_minutes:
    "TTL for cached soft quota data. 'auto' (default) calculates from refresh interval, or set a fixed number of minutes.",
  max_requests_per_account_per_hour:
    "Soft per-account cap on successful requests per rolling hour; 0 disables the cap. Default 30.",
};

const signatureCacheDescriptions: Record<string, string> = {
  enabled: "Enable disk caching of thinking block signatures.",
  memory_ttl_seconds: "In-memory TTL in seconds.",
  disk_ttl_seconds: "Disk TTL in seconds.",
  write_interval_seconds: "Background write interval in seconds.",
};

function addDescriptions(schema: Record<string, unknown>): void {
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return;

  for (const [key, prop] of Object.entries(props)) {
    if (optionDescriptions[key]) {
      prop.description = optionDescriptions[key];
    }

    if (key === "signature_cache" && prop.properties) {
      const cacheProps = prop.properties as Record<string, Record<string, unknown>>;
      for (const [cacheKey, cacheProp] of Object.entries(cacheProps)) {
        if (signatureCacheDescriptions[cacheKey]) {
          cacheProp.description = signatureCacheDescriptions[cacheKey];
        }
      }
      prop.description = "Signature cache configuration for persisting thinking block signatures. Only used when keep_thinking is enabled.";
    }
  }
}

const definitions = rawSchema.definitions as Record<string, Record<string, unknown>> | undefined;
if (definitions?.AntigravityConfig) {
  addDescriptions(definitions.AntigravityConfig);
} else {
  addDescriptions(rawSchema);
}

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, JSON.stringify(rawSchema, null, 2) + "\n");

console.log(`Schema written to ${outputPath}`);
