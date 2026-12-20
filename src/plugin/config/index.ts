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
  loadConfig,
  loadConfigState,
} from "./loader";

export type {
  ConfigDiagnostic,
  LoadedConfig,
} from "./loader";
