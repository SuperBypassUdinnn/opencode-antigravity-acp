// Purpose: Package entrypoint that re-exports AntigravityV2Plugin as the ACP-only antigravity-provider provider.
// Data & Logic Flow: index.ts imports AntigravityV2Plugin from ./src/v2 and re-exports it as both named and default export.
// Key Components: AntigravityV2Plugin

import { AntigravityV2Plugin } from "./src/v2"

export { AntigravityV2Plugin };

/** One package entrypoint for OpenCode V2. ACP-only provider: antigravity-provider. */
export default AntigravityV2Plugin;
