import { defineConfig } from 'vitest/config';

// Mobile unit tests run in plain Node (no React Native runtime): the RN
// toolchain (Metro/Hermes) is not involved. Matches the repo vitest pattern
// (apps/client, core/* packages): environment node, src/**/*.test.ts.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});