// Purpose: Vitest configuration for the opencode-antigravity-provider test suite with node environment and globals enabled.
// Data & Logic Flow: vitest.config.ts exports defineConfig pointing test include at src/**/*.test.ts and excluding node_modules and dist.
// Key Components: defineConfig, export default

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
  },
});
