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
  plugins: [
    preact(),
    // Classic script tag for the IIFE bundle (TV-client-phase): Vite's HTML
    // transform always writes type="module" + crossorigin regardless of the
    // output format, but Chromium 53 does not execute module scripts
    // (ES modules are Chrome 61+). The emitted chunk IS IIFE
    // (build.rollupOptions.output.format), so the tag must be classic —
    // and it needs `defer`: a classic script in <head> executes immediately
    // during parsing, BEFORE <div id="root"> exists (module scripts are
    // deferred by default, which is why the ESM build worked). `defer`
    // restores the post-parse execution; supported since the oldest
    // Chromium. Generic replacement: any module script tag the build emits
    // (hash in src stays). Dev server is untouched — its tags reference
    // /main.tsx and /@vite/client, not a built chunk.
    {
      name: 'omp:classic-script-tag',
      transformIndexHtml(html: string): string {
        return html.replace(
          /<script type="module" crossorigin (src="\.\/assets\/index-[^"]+\.js")><\/script>/,
          '<script defer $1></script>',
        );
      },
    },
  ],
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
    // JS syntax transpilation only.
    target: 'chrome53',
    // TV-client-phase (classic IIFE bundle): Chromium 53 does not execute
    // <script type="module"> (ES modules are Chrome 61+), so the single
    // classic IIFE chunk is emitted instead of ESM. One classic script runs
    // on every platform (modern browsers execute classic scripts natively);
    // runtime API polyfills live in src/polyfills.ts (imported FIRST in the
    // entry — inside the single chunk execution order follows import order).
    // No legacy/system-js machinery at this bundle size. Rollup IIFE
    // constraints: inline dynamic imports (already the repo policy — no code
    // splitting) and no modulePreload (module-only feature). The hashed
    // chunk name stays for web cache-busting; the plugin below rewrites the
    // HTML tag for the classic (non-module) script.
    modulePreload: false,
    rollupOptions: {
      output: {
        format: 'iife',
        inlineDynamicImports: true,
      },
    },
  },
});