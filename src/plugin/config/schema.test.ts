import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { AntigravityConfigSchema, DEFAULT_CONFIG, managedGeminiDir } from "./schema";

describe("removed Gemini CLI config options", () => {
  it("no longer exposes quota_fallback or cli_first", () => {
    expect(DEFAULT_CONFIG).not.toHaveProperty("quota_fallback");
    expect(DEFAULT_CONFIG).not.toHaveProperty("cli_first");
  });

  it("removes cli_first and quota_fallback from the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    expect(schema.properties?.cli_first).toBeUndefined();
    expect(schema.properties?.quota_fallback).toBeUndefined();
  });
});

describe("claude_prompt_auto_caching config", () => {
  it("includes claude_prompt_auto_caching default in DEFAULT_CONFIG", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("claude_prompt_auto_caching", false);
  });

  it("documents claude_prompt_auto_caching in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const claudePromptAutoCaching = schema.properties?.claude_prompt_auto_caching;
    expect(claudePromptAutoCaching).toBeDefined();
    expect(claudePromptAutoCaching).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(typeof claudePromptAutoCaching?.description).toBe("string");
    expect(claudePromptAutoCaching?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("free_account_first config", () => {
  it("defaults free_account_first to true so free accounts start their weekly window", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("free_account_first", true);
  });

  it("documents free_account_first in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const freeAccountFirst = schema.properties?.free_account_first;
    expect(freeAccountFirst).toBeDefined();
    expect(freeAccountFirst).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(typeof freeAccountFirst?.description).toBe("string");
    expect(freeAccountFirst?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("free_tier_first config", () => {
  it("defaults free_tier_first to false so free accounts are not drained first", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("free_tier_first", false);
  });

  it("documents free_tier_first in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const freeTierFirst = schema.properties?.free_tier_first;
    expect(freeTierFirst).toBeDefined();
    expect(freeTierFirst).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(typeof freeTierFirst?.description).toBe("string");
    expect(freeTierFirst?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("conservative traffic defaults", () => {
  it("defaults request_jitter_max_ms to 750", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("request_jitter_max_ms", 750);
  });

  it("defaults max_requests_per_account_per_hour to 30", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("max_requests_per_account_per_hour", 30);
  });

  it("defaults switch_on_first_rate_limit to false", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("switch_on_first_rate_limit", false);
  });

  it("defaults rotate_on_risk_signal to false", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("rotate_on_risk_signal", false);
  });

  it("defaults thinking_warmup to false", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("thinking_warmup", false);
  });
});

describe("traffic defaults documented in the JSON schema", () => {
  const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
    properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
  };

  it.each([
    ["request_jitter_max_ms", 750],
    ["max_requests_per_account_per_hour", 30],
    ["switch_on_first_rate_limit", false],
    ["rotate_on_risk_signal", false],
    ["thinking_warmup", false],
    ["compact_system_prompt", false],
    ["compact_system_prompt_chars", 8000],
    ["native_envelope", false],
  ] as [string, unknown][])("documents %s with the new default", (key, expected) => {
    const prop = schema.properties?.[key];
    expect(prop).toBeDefined();
    expect(prop?.default).toBe(expected);
    expect(typeof prop?.description).toBe("string");
    expect(prop?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("weekly_soft_quota_threshold_percent config", () => {
  it("defaults weekly_soft_quota_threshold_percent to 99 (1% remaining)", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("weekly_soft_quota_threshold_percent", 99);
  });

  it("documents weekly_soft_quota_threshold_percent in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const weeklySoft = schema.properties?.weekly_soft_quota_threshold_percent;
    expect(weeklySoft).toBeDefined();
    expect(weeklySoft).toMatchObject({
      type: "number",
      default: 99,
    });
    expect(typeof weeklySoft?.description).toBe("string");
    expect(weeklySoft?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("rotate_on_risk_signal config", () => {
  it("defaults rotate_on_risk_signal to false so TOS/verification 403s stop the turn", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("rotate_on_risk_signal", false);
  });

  it("documents rotate_on_risk_signal in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const rotateOnRisk = schema.properties?.rotate_on_risk_signal;
    expect(rotateOnRisk).toBeDefined();
    expect(rotateOnRisk).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(typeof rotateOnRisk?.description).toBe("string");
    expect(rotateOnRisk?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("compact_system_prompt config", () => {
  it("defaults compact_system_prompt to false (opt-in; changes what the model reads)", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("compact_system_prompt", false);
  });

  it("defaults compact_system_prompt_chars to 8000", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("compact_system_prompt_chars", 8000);
  });

  it("documents compact_system_prompt in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const compactSystemPrompt = schema.properties?.compact_system_prompt;
    expect(compactSystemPrompt).toBeDefined();
    expect(compactSystemPrompt).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(typeof compactSystemPrompt?.description).toBe("string");
    expect(compactSystemPrompt?.description?.length ?? 0).toBeGreaterThan(0);
  });

  it("documents compact_system_prompt_chars in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const compactSystemPromptChars = schema.properties?.compact_system_prompt_chars;
    expect(compactSystemPromptChars).toBeDefined();
    expect(compactSystemPromptChars).toMatchObject({
      type: "number",
      default: 8000,
    });
    expect(typeof compactSystemPromptChars?.description).toBe("string");
    expect(compactSystemPromptChars?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("native_envelope config", () => {
  it("defaults native_envelope to false (opt-in experimental envelope shaping)", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("native_envelope", false);
  });

  it("documents native_envelope in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const nativeEnvelope = schema.properties?.native_envelope;
    expect(nativeEnvelope).toBeDefined();
    expect(nativeEnvelope).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(typeof nativeEnvelope?.description).toBe("string");
    expect(nativeEnvelope?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("sanitize_payload_scope config", () => {
  it("defaults sanitize_payload_scope to all so tool descriptions and contents text are sanitized", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("sanitize_payload_scope", "all");
  });

  it("documents sanitize_payload_scope in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    const payloadScope = schema.properties?.sanitize_payload_scope;
    expect(payloadScope).toBeDefined();
    expect(payloadScope).toMatchObject({
      type: "string",
      default: "all",
    });
    expect(typeof payloadScope?.description).toBe("string");
    expect(payloadScope?.description?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("acp transport config", () => {
  it("defaults ACP transport keys", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.agy_path).toBe("agy")
    expect(parsed.acp_min_version).toBe("1.5.22")
    expect(parsed.acp_sandbox).toBe(false)
    expect(parsed.acp_idle_ms).toBe(600000)
    expect(parsed.acp_permission_fallback).toBe("deny")
    expect(parsed.acp_auto_approve).toBe(false)
  })

  it("includes acp_auto_approve default in DEFAULT_CONFIG", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("acp_auto_approve", false)
  })

  it("rejects a non-positive acp_idle_ms", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_idle_ms: 0 })).toThrow()
  })
});

describe("acp mcp config", () => {
  it("defaults acp_mcp_scope to managed so agy conversation state persists", () => {
    const parsed = AntigravityConfigSchema.parse({})
    expect(parsed.acp_mcp_scope).toBe("managed")
    expect(DEFAULT_CONFIG).toHaveProperty("acp_mcp_scope", "managed")
  })

  it("defaults acp_mcp_include and acp_mcp_exclude to empty arrays", () => {
    const parsed = AntigravityConfigSchema.parse({})
    expect(parsed.acp_mcp_include).toEqual([])
    expect(parsed.acp_mcp_exclude).toEqual([])
    expect(DEFAULT_CONFIG).toHaveProperty("acp_mcp_include", [])
    expect(DEFAULT_CONFIG).toHaveProperty("acp_mcp_exclude", [])
  })

  it("accepts the managed scope member", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_mcp_scope: "managed" })).not.toThrow()
    expect(AntigravityConfigSchema.parse({ acp_mcp_scope: "managed" }).acp_mcp_scope).toBe("managed")
  })

  it("rejects a scope outside the enum", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_mcp_scope: "legacy" })).toThrow()
  })
});

describe("acp_thought_level config", () => {
  it("leaves acp_thought_level unset so the variant tier or agy's default applies", () => {
    const parsed = AntigravityConfigSchema.parse({})
    expect(parsed.acp_thought_level).toBeUndefined()
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_thought_level")
  })

  it("accepts every thought level member", () => {
    for (const level of ["low", "medium", "high", "xhigh"]) {
      expect(AntigravityConfigSchema.parse({ acp_thought_level: level }).acp_thought_level).toBe(level)
    }
  })

  it("rejects a thought level outside the enum", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_thought_level: "maximum" })).toThrow()
  })
})

describe("acp_tool_narration config", () => {
  it("defaults acp_tool_narration to summary", () => {
    const parsed = AntigravityConfigSchema.parse({})
    expect(parsed.acp_tool_narration).toBe("summary")
    expect(DEFAULT_CONFIG).toHaveProperty("acp_tool_narration", "summary")
  })

  it("rejects an unknown acp_tool_narration value", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_narration: "verbose" })).toThrow()
  })
})

describe("JSON schema parity", () => {
  it("documents every configuration key in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, unknown>;
    };

    // The asset is generated from the zod schema by `npm run build:schema`, so
    // a key present in one and absent from the other means the published
    // `$schema` is stale and editors reject or do not complete that key.
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(
      Object.keys(AntigravityConfigSchema.shape).sort(),
    );
  });
});

describe("managedGeminiDir", () => {
  it("resolves XDG_DATA_HOME/opencode/antigravity-acp/gemini", () => {
    const expected = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "antigravity-acp", "gemini")
    expect(managedGeminiDir()).toBe(expected)
  })

  it("falls back to ~/.local/share/opencode/antigravity-acp/gemini", () => {
    const previous = process.env.XDG_DATA_HOME
    delete process.env.XDG_DATA_HOME
    try {
      const expected = join(homedir(), ".local", "share", "opencode", "antigravity-acp", "gemini")
      expect(managedGeminiDir()).toBe(expected)
    } finally {
      process.env.XDG_DATA_HOME = previous
    }
  })
});
