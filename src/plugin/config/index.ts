/**
 * Configuration module for opencode-antigravity-auth plugin.
 * 
 * @example
 * ```typescript
 * import { loadConfig, type AntigravityConfig } from "./config";
 * 
 * const config = loadConfig(directory);
 * if (config.debug) {
 *   // Enable debug logging to file
 * }
 * ```
 */

export {
  AntigravityConfigSchema,
  DEFAULT_CONFIG,
  type AntigravityConfig,
  SETTINGS,
  settingDefinition,
  type SettingDefinition,
  type SettingKey,
} from "./schema";

export {
  loadConfig,
  loadConfigState,
  getUserConfigPath,
  getProjectConfigPath,
  getDefaultLogsDir,
  configExists,
} from "./loader";

export { OBSOLETE_CONFIG_KEYS } from "./writer";

export type {
  ConfigDiagnostic,
  ConfigSource,
  LoadedConfig,
} from "./loader";
