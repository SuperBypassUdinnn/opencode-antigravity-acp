// Purpose: Defines Antigravity Hub endpoint, version, changelist, platform, and User-Agent constants plus Claude tool-hardening system instructions.
// Data & Logic Flow: module-level constants feed getter functions that build Hub request headers at call time, keeping the daily host and no legacy Gemini CLI fallback.
// Key Components: ANTIGRAVITY_ENDPOINT, ANTIGRAVITY_MINIMUM_VERSION, ANTIGRAVITY_VERSION_FALLBACK, ANTIGRAVITY_HUB_CHANGELISTS, getEndpointFallbacks, getAntigravityUserAgent, getAntigravityHeaders, getRandomizedHeaders, HeaderSet, HeaderStyle

/**
 * Constants for Antigravity Hub request headers, versioning, and user-agent.
 */


/**
 * Antigravity Cloud Code host. Consumer Antigravity Hub clients send generate,
 * stream, loadCodeAssist, onboardUser, and fetchAvailableModels requests to the
 * non-sandbox daily host only; mixing hosts can grant incompatible entitlements.
 */
const ANTIGRAVITY_ENDPOINT_DAILY = "https://daily-cloudcode-pa.googleapis.com";

/**
 * Primary endpoint for Antigravity-style requests.
 */
export const ANTIGRAVITY_ENDPOINT = ANTIGRAVITY_ENDPOINT_DAILY;

const ANTIGRAVITY_REQUEST_ENDPOINTS = [ANTIGRAVITY_ENDPOINT] as const;

/**
 * Endpoints to try, in order, for a header style. Antigravity never falls back
 * across hosts. The legacy Gemini CLI production host has been removed; the
 * daily host is the only endpoint this plugin talks to.
 */
export function getEndpointFallbacks(_style: HeaderStyle): readonly string[] {
  return ANTIGRAVITY_REQUEST_ENDPOINTS;
}


/**
 * Cloud Code only serves newer models to Antigravity Hub clients at or above this version.
 */
export const ANTIGRAVITY_MINIMUM_VERSION = "2.23.0";

/**
 * Hub release reported when the update manifest is unreachable. Keep it at or above
 * ANTIGRAVITY_MINIMUM_VERSION and update it together with ANTIGRAVITY_HUB_CHANGELISTS.
 */
export const ANTIGRAVITY_VERSION_FALLBACK = "2.36.0";

/**
 * Build changelists of specific Hub releases. Releases without a known CL omit the
 * cl= field instead of claiming another build's CL.
 */
export const ANTIGRAVITY_HUB_CHANGELISTS: Readonly<Record<string, string>> = {
  "2.23.0": "998057262",
  "2.23.1": "998881661",
  "2.24.0": "1000335682",
  "2.32.1": "6001966350991360",
  "2.33.0": "4731201358004224",
  "2.36.0": "5596661662220288",
};

/**
 * Platform claimed in the Hub User-Agent. The Hub updater publishes exactly one
 * build channel (latest-arm64-mac.yml on the auto-updater host; the linux, mac,
 * and generic channels return 404 as of 2026-12-07), so darwin/arm64 is the
 * only claim that mirrors a build the version/changelist tracking can see.
 * Keep it in sync with the manifest channel in plugin/version.ts.
 */
const ANTIGRAVITY_HUB_PLATFORM = "os_type=darwin; arch=arm64";
/** Suffix the Hub appends to its User-Agent on onboardUser control-plane calls. */
const ANTIGRAVITY_NODE_API_CLIENT = "google-api-nodejs-client/10.3.0";

let antigravityVersion = ANTIGRAVITY_VERSION_FALLBACK;
let versionLocked = false;
/**
 * Build changelist read live from the Hub manifest. A real Hub client always
 * sends its CL, so a resolved manifest CL takes precedence over the static map
 * and an unknown release no longer produces a UA without cl=.
 */
let antigravityChangelist: string | undefined;

function getAntigravityVersion(): string { return antigravityVersion; }



/**
 * Antigravity Hub User-Agent, e.g.
 * `antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)`.
 * Resolved at call time so requests always carry the current runtime version.
 */
export function getAntigravityUserAgent(version: string = getAntigravityVersion()): string {
  const changelist = antigravityChangelist ?? ANTIGRAVITY_HUB_CHANGELISTS[version];
  const clPart = changelist ? `; cl=${changelist}` : "";
  return `antigravity/hub/${version} (aidev_client; ${ANTIGRAVITY_HUB_PLATFORM}${clPart})`;
}

/**
 * Long Hub User-Agent used by onboardUser control-plane requests.
 */
export function getAntigravityOnboardUserAgent(version: string = getAntigravityVersion()): string {
  return `${getAntigravityUserAgent(version)} ${ANTIGRAVITY_NODE_API_CLIENT}`;
}

/**
 * Headers for Antigravity content, project, and quota requests. The Hub sends only
 * its User-Agent: no X-Goog-Api-Client and no Client-Metadata.
 */
export function getAntigravityHeaders(): HeaderSet {
  return {
    "User-Agent": getAntigravityUserAgent(),
  };
}


export type HeaderSet = {
  "User-Agent": string;
  "X-Goog-Api-Client"?: string;
  "Client-Metadata"?: string;
};

/**
 * Header set for a request style. Antigravity no longer randomizes platform or
 * API client values: the Hub User-Agent is tied to the manifest release and CL.
 */
export function getRandomizedHeaders(style: HeaderStyle, model?: string): HeaderSet {
  return getAntigravityHeaders();
}

/**
 * Request styles. The legacy "gemini-cli" style (production cloudcode-pa host,
 * Gemini CLI headers, and its quota pool) has been permanently removed.
 */
export type HeaderStyle = "antigravity";



// ============================================================================
// TOOL HALLUCINATION PREVENTION (Ported from LLM-API-Key-Proxy)
// ============================================================================

/**
 * System instruction for Claude tool usage hardening.
 * Prevents hallucinated parameters by explicitly stating the rules.
 * 
 * This is injected when tools are present to reduce cases where Claude
 * uses parameter names from its training data instead of the actual schema.
 */
export const CLAUDE_TOOL_SYSTEM_INSTRUCTION = `CRITICAL TOOL USAGE INSTRUCTIONS:
Follow the exact tool schema definitions provided in this request:
You MUST follow these rules strictly:

1. DO NOT use your internal training data to guess tool parameters
2. ONLY use the exact parameter structure defined in the tool schema
3. Parameter names in schemas are EXACT - do not substitute with similar names from your training
4. Array parameters have specific item types - check the schema's 'items' field for the exact structure
5. When you see "Parameter schema:" in a tool description, treat those parameter types as authoritative
6. Tool use in agentic workflows is REQUIRED - you must call tools with the exact parameters specified

If you are unsure about a tool's parameters, YOU MUST read the schema definition carefully.`;

/**
 * Template for parameter signature injection into tool descriptions.
 * {params} will be replaced with the actual parameter list.
 */
export const CLAUDE_DESCRIPTION_PROMPT = "\n\nParameter schema: {params}.";





// ============================================================================
// ANTIGRAVITY SYSTEM INSTRUCTION (Ported from CLIProxyAPI v6.6.89)
// ============================================================================

/**
 * System instruction for Antigravity requests.
 * This is injected into requests to match CLIProxyAPI v6.6.89 behavior.
 * The instruction provides identity and guidelines for the Antigravity agent.
 */
// ============================================================================
// GOOGLE SEARCH TOOL CONSTANTS
// ============================================================================










