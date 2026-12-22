import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// Single source of the build version (splash TZ section 3): __OMP_APP_VERSION__
// is defined at build time from apps/client/package.json "version"; components
// must not hardcode version literals.
const pkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'),
) as { version: string };

export default defineConfig({
  plugins: [preact()],
  // Relative base: assets must load from WebView / file:// contexts (mobile
  // WebView, Tauri, TV web-app), not only from a server root.
  base: './',
  define: {
    __OMP_APP_VERSION__: JSON.stringify(pkg.version),
  },
  // Dev: same-origin /v1 -> local omp-server (spec §3). Production builds
  // are served behind the same host or via the runtime backend-URL config.
  server: {
    proxy: {
      '/v1': { target: 'http://localhost:8080', changeOrigin: false },
    },
  },
  build: {
    // Chromium 53 (LG webOS 4.0) is the shared baseline for all shipped code
    // (splash TZ section 2.2; plan TV-compatibility block). The target governs
    // JS syntax transpilation only: ESM output stays, and classic-script
    // (IIFE/legacy) bundling for TV engines is TV-client-phase work
    // (plan decision 17). No code splitting: a single-entry static graph
    // produces one chunk; TV devices have limited resources (plan
    // TV-constraints block), so any future dynamic import must stay
    // single-chunk (build.rollupOptions.output.inlineDynamicImports).
    target: 'chrome53',
  },
});