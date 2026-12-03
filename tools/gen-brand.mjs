#!/usr/bin/env node
/**
 * ОMP логотypa (logo-mark.svg) — single source of truth.
 * Заplaу: node tools/gen-brand.mjs [path/to/logo-mark.svg]
 * The canonical copy lives in packages/design/brand/logo-mark.svg; everything else is generated from it.
 */
import { copyFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const CANDIDATES = [process.argv[2], join(ROOT, 'packages/design/brand/logo-mark.svg')];

let source = null;
for (const c of CANDIDATES) {
  if (c && existsSync(resolve(c))) { source = resolve(c); break; }
}
if (!source) {
  console.error('[brand] логotype not found. Pass a path: node tools/gen-brand.mjs <path/to/logo-mark.svg>');
  process.exit(1);
}

const svg = readFileSync(source, 'utf8');
if (!svg.includes('<svg')) { console.error('[brand] not an SVG: ' + source); process.exit(1); }

const canonical = join(ROOT, 'packages/design/brand/logo-mark.svg');
mkdirSync(join(ROOT, 'packages/design/brand'), { recursive: true });
copyFileSync(source, canonical);

// Generated copies. The android-phone res/svg copy is intentionally NOT created:
// Compose cannot render SVG without a new dependency (docs/CONVENTIONS.md), so the
// mobile splash draws the mark from tokens instead. PNG launcher icons stay as-is
// until an icon pass provides raster exports.
const targets = [
  'apps/webos/assets/logo-mark.svg',
  'apps/tizen/assets/logo-mark.svg',
];

for (const rel of targets) {
  const target = join(ROOT, rel);
  mkdirSync(join(target, '..'), { recursive: true });
  copyFileSync(canonical, target);
  console.log('[brand] ' + rel);
}
console.log('[brand] done from ' + source);
