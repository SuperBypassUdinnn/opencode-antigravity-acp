// Purpose: Barrel entry for the config module; re-exports loadConfig/loadConfigState and ConfigDiagnostic/LoadedConfig types.
// Data & Logic Flow: loadConfigState reads user/project config JSON, parses keys against the registry, merges defaults->user->project, and returns config with provenance and diagnostics.
// Key Components: loadConfig, loadConfigState, ConfigDiagnostic, LoadedConfig

/**
 * Configuration module for opencode-antigravity-provider plugin.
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
