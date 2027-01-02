// Purpose: Re-exports the v3 config schema surface from registry.ts for existing imports and provides managedGeminiDir() for the managed agy Gemini root path.
// Data & Logic Flow: re-exports ACCOUNT_ID_REGEX, isValidAccountId, AntigravityConfigSchema, AntigravityConfig, DEFAULT_CONFIG, SETTINGS, settingDefinition, and SettingKey; managedGeminiDir resolves XDG_DATA_HOME/opencode/antigravity-provider/gemini with a ~/.local/share fallback.
// Key Components: managedGeminiDir, ACCOUNT_ID_REGEX, isValidAccountId, AntigravityConfigSchema, DEFAULT_CONFIG, SETTINGS, settingDefinition

/**
 * Configuration schema for opencode-antigravity-provider plugin (v3).
 *
 * The v3 Zod schema, the AntigravityConfig type, and DEFAULT_CONFIG are
 * assembled from the setting registry in ./registry.ts, which is the single
 * source for schema, defaults, and setting metadata (spec Section 4.1). This
 * module re-exports the registry surface so existing imports keep working,
 * and keeps managedGeminiDir() with its existing path behavior.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export {
  ACCOUNT_ID_REGEX,
  AntigravityConfigSchema,
  type AntigravityConfig,
  DEFAULT_CONFIG,
  isValidAccountId,
  SETTINGS,
  settingDefinition,
  type SettingKey,
} from "./registry";

/**
 * The persistent gemini root used when acp_mcp_scope is managed. It resolves
 * $XDG_DATA_HOME/opencode/antigravity-provider/gemini with
 * ~/.local/share/opencode/antigravity-provider/gemini as the fallback. The
 * directory is created by the transport on spawn and is never deleted on
 * dispose, so agy conversation state survives across sessions.
 */
export function managedGeminiDir(): string {
  const base = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
  return join(base, "opencode", "antigravity-provider", "gemini")
}
