// Purpose: Unit tests for the v3 setting registry covering key count/coverage, defaults, accounts/UUIDv4 validation, compaction/thought-level validation, classification metadata, and docs/schema parity.
// Data & Logic Flow: Vitest suites assert SETTINGS has exactly 37 unique verified keys, DEFAULT_CONFIG matches defaults, AntigravityConfigSchema validates/invalidates inputs per key, ACCOUNT_ID_REGEX/isValidAccountId accept UUIDv4 and legacy slugs while rejecting invalid ids, and docs/SETTINGS.md plus assets/antigravity.schema.json contain every registry key and no obsolete key.
// Key Components: SETTINGS, DEFAULT_CONFIG, AntigravityConfigSchema, settingDefinition, ACCOUNT_ID_REGEX, isValidAccountId

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  ACCOUNT_ID_REGEX,
  AntigravityConfigSchema,
  DEFAULT_CONFIG,
  isValidAccountId,
  SETTINGS,
  settingDefinition,
} from "./registry";
import { DEFAULT_STRICT_MEDIA_EXTENSIONS } from "../deid/strict-settings";

const REGISTRY_KEYS = [
  "config_version",
  "accounts",
  "default_account",
  "acp_aux_requests",
  "acp_compaction_strategy",
  "agy_path",
  "acp_min_version",
  "acp_sandbox",
  "acp_idle_ms",
  "acp_permission_fallback",
  "acp_auto_approve",
  "acp_mcp_scope",
  "acp_mcp_transport",
  "acp_gemini_dir",
  "acp_home_mirror",
  "acp_mcp_include",
  "acp_mcp_exclude",
  "acp_max_concurrent_children",
  "acp_thought_level",
  "acp_tool_narration",
  "acp_tool_display",
  "acp_deid_integration",
  "acp_deid_mode",
  "acp_deid_strict_media_extensions",
  "acp_deid_strict_deny_tools",
  "acp_tool_expose",
  "acp_tool_expose_allowlist",
  "acp_native_subagent_guard",
  "acp_native_subagent_allowlist",
  "acp_native_shell_guard",
  "acp_native_shell_allowlist",
  "acp_subagent_shadow_sessions",
  "acp_revert_checkpoints",
  "acp_revert_max_forks_per_process",
  "acp_revert_prune_on_recycle",
  "acp_footer_show_email",
  "acp_footer_show_quota",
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
  "acp_auto_compact_override",
  "max_profiles",
  "builtin_profile_name",
  "acp_footer_show_profile",
];

const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
const docsPath = new URL("../../../docs/SETTINGS.md", import.meta.url);

describe("setting registry key count and coverage", () => {
  it("has exactly 38 verified v3 keys with unique names", () => {
    expect(SETTINGS).toHaveLength(38);
    expect(new Set(SETTINGS.map((def) => def.key)).size).toBe(38);
    for (const def of SETTINGS) {
      expect(def.status).toBe("verified");
    }
  });

  it("covers exactly the v3 key list", () => {
    const keys = [...SETTINGS.map((def) => def.key)].sort();
    expect(keys).toEqual([...REGISTRY_KEYS].sort());
  });

  it("exposes every registry key via settingDefinition and excludes retired keys", () => {
    for (const key of REGISTRY_KEYS) {
      const def = settingDefinition(key);
      expect(def).toBeDefined();
      expect(def?.key).toBe(key);
    }
    expect(settingDefinition("quiet_mode")).toBeUndefined();
    expect(settingDefinition("cli_first")).toBeUndefined();
    expect(settingDefinition("max_profiles")).toBeUndefined();
    expect(settingDefinition("builtin_profile_name")).toBeUndefined();
    expect(settingDefinition("acp_footer_show_profile")).toBeUndefined();
    expect(settingDefinition("profiles")).toBeUndefined();
    expect(settingDefinition("default_profile")).toBeUndefined();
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
    expect(DEFAULT_CONFIG.acp_mcp_transport).toBe("auto");
    expect(DEFAULT_CONFIG.acp_gemini_dir).toBe("");
    expect(DEFAULT_CONFIG.acp_home_mirror).toEqual(["config/skills.json", "config/mcp_config.json"]);
    expect(DEFAULT_CONFIG.acp_mcp_include).toEqual([]);
    expect(DEFAULT_CONFIG.acp_mcp_exclude).toEqual([]);
    expect(DEFAULT_CONFIG.acp_max_concurrent_children).toBe(4);
    expect(DEFAULT_CONFIG.acp_tool_narration).toBe("summary");
    expect(DEFAULT_CONFIG.acp_tool_display).toBe("auto");
    expect(DEFAULT_CONFIG.acp_deid_integration).toBe(true);
    expect(DEFAULT_CONFIG.acp_deid_mode).toBe("partial");
    expect(DEFAULT_CONFIG.acp_deid_strict_media_extensions).toEqual(
      DEFAULT_STRICT_MEDIA_EXTENSIONS,
    );
    expect(DEFAULT_CONFIG.acp_deid_strict_media_extensions).not.toBe(
      DEFAULT_STRICT_MEDIA_EXTENSIONS,
    );
    expect(DEFAULT_CONFIG.acp_deid_strict_deny_tools).toEqual([]);
    expect(DEFAULT_CONFIG.acp_tool_expose).toBe(false);
    expect(DEFAULT_CONFIG.acp_tool_expose_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_native_subagent_guard).toBe(true);
    expect(DEFAULT_CONFIG.acp_native_subagent_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_native_shell_guard).toBe(true);
    expect(DEFAULT_CONFIG.acp_native_shell_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_aux_requests).toBe("agy");
    expect(DEFAULT_CONFIG.acp_compaction_strategy).toBe("in-place");
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_auto_compact_override");
    expect(DEFAULT_CONFIG).not.toHaveProperty("max_profiles");
    expect(DEFAULT_CONFIG).not.toHaveProperty("builtin_profile_name");
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_footer_show_profile");
    expect(DEFAULT_CONFIG.accounts).toEqual({});
    expect(DEFAULT_CONFIG.default_account).toBe("");
    expect(DEFAULT_CONFIG.config_version).toBe(3);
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

describe("accounts and ACCOUNT_ID_REGEX validation", () => {
  const sampleUuid = "550e8400-e29b-41d4-a716-446655440000"

  it("exports ACCOUNT_ID_REGEX and isValidAccountId accepting legacy slugs and lowercase UUIDv4", () => {
    expect(ACCOUNT_ID_REGEX).toBeInstanceOf(RegExp)
    for (const valid of ["system", "free-tier", "pro-fadlonudin86", "free_tier2", "a", "a".repeat(32), sampleUuid]) {
      expect(ACCOUNT_ID_REGEX.test(valid)).toBe(true)
      expect(isValidAccountId(valid)).toBe(true)
    }
  })

  it("rejects reserved default, emails, uppercase UUIDs, paths, and empty strings", () => {
    for (const invalid of [
      "default",
      "a@b.com",
      sampleUuid.toUpperCase(),
      "550e8400-e29b-31d4-a716-446655440000",
      "550e8400-e29b-41d4-c716-446655440000",
      "../escape",
      "/tmp/home",
      "",
      "Bad Id",
      "PROFILE",
      "has.dot",
      "a".repeat(33),
    ]) {
      expect(isValidAccountId(invalid)).toBe(false)
      expect(() =>
        AntigravityConfigSchema.parse({ accounts: { [invalid]: { home: "/x" } } }),
      ).toThrow()
    }
  })

  it("accepts valid legacy slugs and UUIDv4 account entries", () => {
    const parsed = AntigravityConfigSchema.parse({
      accounts: {
        system: { home: "/s" },
        "my-account": { home: "/x" },
        [sampleUuid]: { home: "/u" },
      },
      default_account: sampleUuid,
    })
    expect(parsed.accounts).toEqual({
      system: { home: "/s" },
      "my-account": { home: "/x" },
      [sampleUuid]: { home: "/u" },
    })
    expect(parsed.default_account).toBe(sampleUuid)
  })
})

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

describe("acp_compaction_strategy", () => {
  it("defaults to in-place", () => {
    expect(AntigravityConfigSchema.parse({}).acp_compaction_strategy).toBe("in-place");
    expect(DEFAULT_CONFIG.acp_compaction_strategy).toBe("in-place");
  });
  it.each(["in-place", "aux"])("accepts %s", (value) => {
    expect(
      AntigravityConfigSchema.parse({ acp_compaction_strategy: value }).acp_compaction_strategy,
    ).toBe(value);
  });
  it("rejects values outside in-place|aux", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_compaction_strategy: "warm" })).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_compaction_strategy: 1 as unknown as string }),
    ).toThrow();
  });
});

describe("acp_tool_display", () => {
  it("defaults to auto", () => {
    expect(AntigravityConfigSchema.parse({}).acp_tool_display).toBe("auto");
    expect(DEFAULT_CONFIG.acp_tool_display).toBe("auto");
  });
  it.each(["auto", "native", "narration"])("accepts %s", (value) => {
    expect(AntigravityConfigSchema.parse({ acp_tool_display: value }).acp_tool_display).toBe(value);
  });
  it("rejects values outside auto|native|narration", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_display: "off" as unknown as string })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_tool_display: 1 as unknown as string })).toThrow();
  });
  it("exposes turn-scoped acp-config metadata for both scopes", () => {
    expect(settingDefinition("acp_tool_display")).toMatchObject({
      key: "acp_tool_display",
      defaultValue: "auto",
      channel: "acp-config",
      applies: "turn",
      status: "verified",
      since: "1.6.7",
      scope: "both",
    });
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
  it("defaults acp_deid_strict_media_extensions to DEFAULT_STRICT_MEDIA_EXTENSIONS copy and acp_deid_strict_deny_tools to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_deid_strict_media_extensions).toEqual(
      DEFAULT_STRICT_MEDIA_EXTENSIONS,
    );
    expect(parsed.acp_deid_strict_deny_tools).toEqual([]);
  });
  it("rejects non-array values for strict deid lists", () => {
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_media_extensions: "png" as unknown as string[],
      }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_media_extensions: [1] as unknown as string[],
      }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_deny_tools: "web_fetch" as unknown as string[],
      }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_deny_tools: [1] as unknown as string[],
      }),
    ).toThrow();
  });
  it("accepts explicit empty arrays for strict deid lists", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_deid_strict_media_extensions: [],
      acp_deid_strict_deny_tools: [],
    });
    expect(parsed.acp_deid_strict_media_extensions).toEqual([]);
    expect(parsed.acp_deid_strict_deny_tools).toEqual([]);
  });
});

describe("acp_tool_expose settings", () => {
  it("defaults acp_tool_expose to false and acp_tool_expose_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_tool_expose).toBe(false);
    expect(parsed.acp_tool_expose_allowlist).toEqual([]);
  });
  it("rejects acp_tool_expose non-boolean values", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose: "yes" as unknown as boolean })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose: 1 as unknown as boolean })).toThrow();
  });
  it("rejects acp_tool_expose_allowlist non-string-list values", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose_allowlist: "read" as unknown as string[] })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose_allowlist: [1] as unknown as string[] })).toThrow();
  });
  it("accepts explicit acp_tool_expose=true and a non-empty allowlist", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["read", "write"],
    });
    expect(parsed.acp_tool_expose).toBe(true);
    expect(parsed.acp_tool_expose_allowlist).toEqual(["read", "write"]);
  });
});

describe("acp_native_subagent_guard settings", () => {
  it("defaults acp_native_subagent_guard to true and acp_native_subagent_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_native_subagent_guard).toBe(true);
    expect(parsed.acp_native_subagent_allowlist).toEqual([]);
  });
  it("rejects non-boolean guard and non-string-list allowlist values", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_subagent_guard: "yes" as unknown as boolean }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_subagent_allowlist: "ses_1" as unknown as string[] }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_subagent_allowlist: [1] as unknown as string[] }),
    ).toThrow();
  });
  it("accepts explicit guard false and allowlisted session ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_native_subagent_guard: false,
      acp_native_subagent_allowlist: ["ses_1", "ses_2"],
    });
    expect(parsed.acp_native_subagent_guard).toBe(false);
    expect(parsed.acp_native_subagent_allowlist).toEqual(["ses_1", "ses_2"]);
  });
});

describe("acp_native_shell_guard settings", () => {
  it("defaults acp_native_shell_guard to true and acp_native_shell_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_native_shell_guard).toBe(true);
    expect(parsed.acp_native_shell_allowlist).toEqual([]);
    expect(settingDefinition("acp_native_shell_guard")).toMatchObject({
      defaultValue: true,
      scope: "both",
      channel: "acp-config",
      applies: "turn",
    });
    expect(settingDefinition("acp_native_shell_allowlist")).toMatchObject({
      defaultValue: [],
      scope: "both",
      channel: "acp-config",
      applies: "turn",
    });
  });
  it("rejects non-boolean guard, non-string-list allowlist, and empty session ids", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_guard: "yes" as unknown as boolean }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_allowlist: "ses_1" as unknown as string[] }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_allowlist: [1] as unknown as string[] }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_allowlist: [""] }),
    ).toThrow();
  });
  it("accepts explicit guard false and allowlisted session ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_native_shell_guard: false,
      acp_native_shell_allowlist: ["ses_1", "ses_2"],
    });
    expect(parsed.acp_native_shell_guard).toBe(false);
    expect(parsed.acp_native_shell_allowlist).toEqual(["ses_1", "ses_2"]);
  });
});

describe("footer display settings", () => {
  const footerKeys = [
    "acp_footer_show_email",
    "acp_footer_show_quota",
  ] as const;

  it("defaults all footer visibility toggles to true with live dashboard metadata", () => {
    const parsed = AntigravityConfigSchema.parse({});
    for (const key of footerKeys) {
      expect(parsed[key]).toBe(true);
      expect(settingDefinition(key)).toMatchObject({
        defaultValue: true,
        scope: "both",
        channel: "dashboard",
        applies: "dashboard",
        status: "verified",
        since: "1.6.4",
      });
    }
  });

  it("rejects non-boolean values and accepts explicit false individually", () => {
    for (const key of footerKeys) {
      expect(() =>
        AntigravityConfigSchema.parse({ [key]: "yes" as unknown as boolean }),
      ).toThrow();
      const parsed = AntigravityConfigSchema.parse({ [key]: false });
      expect(parsed[key]).toBe(false);
      for (const other of footerKeys) {
        if (other !== key) expect(parsed[other]).toBe(true);
      }
    }
  });
});

describe("acp_mcp_transport", () => {
  it("defaults to auto and exposes spawn-time metadata", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_mcp_transport).toBe("auto");
    expect(DEFAULT_CONFIG.acp_mcp_transport).toBe("auto");
    expect(settingDefinition("acp_mcp_transport")).toMatchObject({
      defaultValue: "auto",
      channel: "acp-config",
      applies: "spawn",
      status: "verified",
      since: "1.6.5",
      scope: "both",
    });
    expect(settingDefinition("acp_mcp_transport")?.risk).toBeUndefined();
  });

  it("accepts auto, native and bridge and rejects other values", () => {
    for (const transport of ["auto", "native", "bridge"]) {
      expect(AntigravityConfigSchema.parse({ acp_mcp_transport: transport }).acp_mcp_transport).toBe(transport);
    }
    expect(() => AntigravityConfigSchema.parse({ acp_mcp_transport: "other" })).toThrow();
  });
});

describe("classification metadata", () => {
  it("classifies accounts and default_account as user-only dashboard keys", () => {
    for (const key of ["accounts", "default_account"]) {
      expect(settingDefinition(key)?.scope).toBe("user");
      expect(settingDefinition(key)?.channel).toBe("dashboard");
      expect(settingDefinition(key)?.applies).toBe("dashboard");
    }
  });
  it("classifies acp_home_mirror as a user-only spawn-flag key", () => {
    expect(settingDefinition("acp_home_mirror")).toMatchObject({
      scope: "user",
      channel: "spawn-flag",
      applies: "spawn",
      defaultValue: ["config/skills.json", "config/mcp_config.json"],
    });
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
