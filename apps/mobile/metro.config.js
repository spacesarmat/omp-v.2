const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const path = require('path');

/**
 * Metro configuration for the pnpm monorepo.
 *
 * Workspace packages (contracts/*, core/*) live outside this project root,
 * so Metro must watch the repository root and resolve modules from both the
 * repo-root node_modules and this package's own node_modules (pnpm layout).
 * See docs/superpowers/plans/2026-12-11-mobile-rn-phase2.md (Task 1, Step 3).
 *
 * @type {import('@react-native/metro-config').MetroConfig}
 */
const defaultConfig = getDefaultConfig(__dirname);

const config = {
  resolver: {
    nodeModulesPaths: [
      path.resolve(__dirname, '..', '..', 'node_modules'),
      path.resolve(__dirname, 'node_modules'),
    ],
  },
  watchFolders: [path.resolve(__dirname, '..', '..')],
};

module.exports = mergeConfig(defaultConfig, config);