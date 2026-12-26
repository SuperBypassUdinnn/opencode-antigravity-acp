// Purpose: Unit tests for the v2 setting registry covering key count/coverage, defaults, profiles/max_profiles validation, compaction/thought-level validation, classification metadata, and docs/schema parity.
// Data & Logic Flow: Vitest suites assert SETTINGS has exactly 20 unique verified keys, DEFAULT_CONFIG matches defaults, AntigravityConfigSchema validates/invalidates inputs per key, and docs/SETTINGS.md plus assets/antigravity.schema.json contain every registry key and no obsolete native key.
// Key Components: SETTINGS, DEFAULT_CONFIG, AntigravityConfigSchema, settingDefinition

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  AntigravityConfigSchema,
  DEFAULT_CONFIG,
  SETTINGS,
  settingDefinition,
} from "./registry";

const REGISTRY_KEYS = [
  "config_version",
  "profiles",
  "default_profile",
  "max_profiles",
  "acp_aux_requests",
  "acp_auto_compact_override",
  "agy_path",
  "acp_min_version",
  "acp_sandbox",
  "acp_idle_ms",
  "acp_permission_fallback",
  "acp_auto_approve",
  "acp_mcp_scope",
  "acp_gemini_dir",
  "acp_mcp_include",
  "acp_mcp_exclude",
  "acp_max_concurrent_children",
  "acp_thought_level",
  "acp_tool_narration",
  "acp_deid_integration",
  "acp_deid_mode",
  "debug",
] as const;

const OBSOLETE_NATIVE_KEYS = [
  "quota_fallback",
  "cli_first",
  "quiet_mode",
  "rotate_on_risk_signal",
  "sanitize_payload_scope",
  "compact_system_prompt",
  "compact_system_prompt_chars",
  "native_envelope",
  "toast_scope",
  "debug_tui",
  "log_dir",
  "keep_thinking",
  "thinking_warmup",
  "session_recovery",
  "auto_resume",
  "resume_text",
  "signature_cache",
  "empty_response_max_attempts",
  "empty_response_retry_delay_ms",
  "tool_id_recovery",
  "claude_tool_hardening",
  "claude_prompt_auto_caching",
  "proactive_token_refresh",
  "proactive_refresh_buffer_seconds",
  "proactive_refresh_check_interval_seconds",
  "max_rate_limit_wait_seconds",
  "account_selection_strategy",
  "pid_offset_enabled",
  "free_account_first",
  "free_tier_first",
  "switch_on_first_rate_limit",
  "scheduling_mode",
  "max_cache_first_wait_seconds",
  "failure_ttl_seconds",
  "default_retry_after_seconds",
  "max_backoff_seconds",
  "request_jitter_max_ms",
  "soft_quota_threshold_percent",
  "weekly_soft_quota_threshold_percent",
  "quota_refresh_interval_minutes",
  "quota_sweep_jitter_ms",
  "max_requests_per_account_per_hour",
  "soft_quota_cache_ttl_minutes",
  "health_score",
  "token_bucket",
  "auto_update",
];

const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
const docsPath = new URL("../../../docs/SETTINGS.md", import.meta.url);

describe("setting registry key count and coverage", () => {
  it("has exactly 22 verified v2 keys with unique names", () => {
    expect(SETTINGS).toHaveLength(22);
    expect(new Set(SETTINGS.map((def) => def.key)).size).toBe(22);
    for (const def of SETTINGS) {
      expect(def.status).toBe("verified");
    }
  });

  it("covers exactly the v2 key list", () => {
    const keys = [...SETTINGS.map((def) => def.key)].sort();
    expect(keys).toEqual([...REGISTRY_KEYS].sort());
  });

  it("exposes every registry key via settingDefinition and nothing else", () => {
    for (const key of REGISTRY_KEYS) {
      const def = settingDefinition(key);
      expect(def).toBeDefined();
      expect(def?.key).toBe(key);
    }
    expect(settingDefinition("quiet_mode")).toBeUndefined();
    expect(settingDefinition("cli_first")).toBeUndefined();
    expect(settingDefinition("nonexistent_key")).toBeUndefined();
  });
});

describe("setting defaults", () => {
  it("defaults match the v2 contract", () => {
    expect(DEFAULT_CONFIG.debug).toBe(false);
    expect(DEFAULT_CONFIG.agy_path).toBe("agy");
    expect(DEFAULT_CONFIG.acp_min_version).toBe("1.5.22");
    expect(DEFAULT_CONFIG.acp_sandbox).toBe(false);
    expect(DEFAULT_CONFIG.acp_idle_ms).toBe(600000);
    expect(DEFAULT_CONFIG.acp_permission_fallback).toBe("deny");
    expect(DEFAULT_CONFIG.acp_auto_approve).toBe(false);
    expect(DEFAULT_CONFIG.acp_mcp_scope).toBe("managed");
    expect(DEFAULT_CONFIG.acp_gemini_dir).toBe("");
    expect(DEFAULT_CONFIG.acp_mcp_include).toEqual([]);
    expect(DEFAULT_CONFIG.acp_mcp_exclude).toEqual([]);
    expect(DEFAULT_CONFIG.acp_max_concurrent_children).toBe(4);
    expect(DEFAULT_CONFIG.acp_tool_narration).toBe("summary");
    expect(DEFAULT_CONFIG.acp_deid_integration).toBe(true);
    expect(DEFAULT_CONFIG.acp_deid_mode).toBe("partial");
    expect(DEFAULT_CONFIG.acp_aux_requests).toBe("agy");
    expect(DEFAULT_CONFIG.acp_auto_compact_override).toBe("85%");
    expect(DEFAULT_CONFIG.profiles).toEqual({});
    expect(DEFAULT_CONFIG.default_profile).toBe("default");
    expect(DEFAULT_CONFIG.max_profiles).toBe(5);
    expect(DEFAULT_CONFIG.config_version).toBe(2);
    // acp_thought_level is unset, not present
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_thought_level");
  });

  it("schema round-trips the registry defaults", () => {
    expect(AntigravityConfigSchema.parse({})).toEqual(DEFAULT_CONFIG);
  });

  it("builds DEFAULT_CONFIG from registry defaultValue", () => {
    for (const def of SETTINGS) {
      if (def.defaultValue === undefined) continue;
      expect(DEFAULT_CONFIG[def.key as keyof typeof DEFAULT_CONFIG]).toBe(
        def.defaultValue,
      );
    }
  });
});

describe("profiles validation", () => {
  it("rejects the reserved default profile id in profiles", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { default: { home: "/x" } } }),
    ).toThrow();
  });

  it("accepts valid profile ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      profiles: { "my-profile": { home: "/x" }, a: { home: "/y" } },
    });
    expect(parsed.profiles).toEqual({
      "my-profile": { home: "/x" },
      a: { home: "/y" },
    });
  });

  it("rejects profile ids outside the id regex", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "Bad Id": { home: "/x" } } }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "PROFILE": { home: "/x" } } }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "has.dot": { home: "/x" } } }),
    ).toThrow();
    const tooLong = "a".repeat(33);
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { [tooLong]: { home: "/x" } } }),
    ).toThrow();
  });

  it("accepts profile ids at the regex bounds", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { a: { home: "/x" } } }),
    ).not.toThrow();
    const maxLen = "a".repeat(32);
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { [maxLen]: { home: "/x" } } }),
    ).not.toThrow();
  });
});

describe("max_profiles bounds", () => {
  it("accepts max_profiles 1 and 10", () => {
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 1 })).not.toThrow();
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 10 })).not.toThrow();
  });
  it("rejects max_profiles 0 and 11", () => {
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 0 })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 11 })).toThrow();
  });
});

describe("acp_auto_compact_override validation", () => {
  it.each(["50%", "85%", "95%"])("accepts %s", (value) => {
    expect(() => AntigravityConfigSchema.parse({ acp_auto_compact_override: value })).not.toThrow();
  });
  it.each(["49%", "96%", "85.5%", "abc", "%", "85"])("rejects %s", (value) => {
    expect(() => AntigravityConfigSchema.parse({ acp_auto_compact_override: value })).toThrow();
  });
  it.each(["128K", "128k", "1M", "1m"])("accepts absolute token value %s", (value) => {
    expect(() => AntigravityConfigSchema.parse({ acp_auto_compact_override: value })).not.toThrow();
  });
  it.each(["100K", "127K", "0", "abcK", "85%X"])("rejects absolute token value %s", (value) => {
    expect(() => AntigravityConfigSchema.parse({ acp_auto_compact_override: value })).toThrow();
  });
});

describe("acp_thought_level", () => {
  it("is unset by default", () => {
    expect(AntigravityConfigSchema.parse({}).acp_thought_level).toBeUndefined();
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_thought_level");
  });
  it.each(["low", "medium", "high", "xhigh"])("accepts %s", (value) => {
    expect(AntigravityConfigSchema.parse({ acp_thought_level: value }).acp_thought_level).toBe(value);
  });
  it("rejects thought levels outside the enum", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_thought_level: "maximum" })).toThrow();
  });
});

describe("acp_deid settings", () => {
  it("defaults acp_deid_integration to true and acp_deid_mode to partial", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_deid_integration).toBe(true);
    expect(parsed.acp_deid_mode).toBe("partial");
  });
  it("rejects acp_deid_mode values outside partial|strict", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_deid_mode: "relaxed" })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_deid_mode: 1 as unknown as string })).toThrow();
  });
  it("accepts explicit acp_deid_integration=false and acp_deid_mode=strict", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_deid_integration: false,
      acp_deid_mode: "strict",
    });
    expect(parsed.acp_deid_integration).toBe(false);
    expect(parsed.acp_deid_mode).toBe("strict");
  });
});

describe("classification metadata", () => {
  it("classifies profiles, default_profile, max_profiles as user-only", () => {
    for (const key of ["profiles", "default_profile", "max_profiles"]) {
      expect(settingDefinition(key)?.scope).toBe("user");
    }
  });
  it("marks risky values with concrete risk metadata", () => {
    const autoApprove = settingDefinition("acp_auto_approve");
    expect(autoApprove?.risk).toBe("risky");
    expect(typeof autoApprove?.reason).toBe("string");
    expect(autoApprove?.reason?.length ?? 0).toBeGreaterThan(0);
    const permissionFallback = settingDefinition("acp_permission_fallback");
    expect(permissionFallback?.risk).toBe("risky");
    expect(typeof permissionFallback?.reason).toBe("string");
    expect(permissionFallback?.reason?.length ?? 0).toBeGreaterThan(0);
  });
  it("assigns a since value to every key", () => {
    for (const def of SETTINGS) {
      expect(typeof def.since).toBe("string");
      expect(def.since?.length ?? 0).toBeGreaterThan(0);
    }
    expect(settingDefinition("acp_min_version")?.since).toBe("1.5.22");
  });
});

describe("generated settings docs and schema", () => {
  it("docs/SETTINGS.md contains every registry key and no obsolete native key", () => {
    const content = readFileSync(docsPath, "utf8");
    for (const key of REGISTRY_KEYS) {
      expect(content).toContain(`\`${key}\``);
    }
    for (const key of OBSOLETE_NATIVE_KEYS) {
      expect(content).not.toContain(key);
    }
  });

  it("assets/antigravity.schema.json contains every registry key and no obsolete native key", () => {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, unknown>;
    };
    const keys = Object.keys(schema.properties ?? {});
    for (const key of REGISTRY_KEYS) {
      expect(keys).toContain(key);
    }
    for (const key of OBSOLETE_NATIVE_KEYS) {
      expect(keys).not.toContain(key);
    }
  });
});
