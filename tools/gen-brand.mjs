#!/usr/bin/env node
/**
 * ОMP логotype (logo-mark.svg) — single source of truth.
 * Заplaу: node tools/gen-brand.mjs [path/to/logo-mark.svg]
 * The canonical copy lives in packages/design/brand/logo-mark.svg; everything else is generated from it.
 *
 * Дистрибuted copies are sanitized for old browsers (Chromium 53 on webOS):
 * the source `style="display: block;"` attribute would override our splash CSS,
 * so it is removed; fill/stroke colors are replaced by CSS variables so the
 * mark follows design tokens (--omp-color-brand / --omp-color-text).
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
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

const raw = readFileSync(source, 'utf8');
if (!raw.includes('<svg')) { console.error('[brand] not an SVG: ' + source); process.exit(1); }

// Canonical copy: verbatim source.
const canonical = join(ROOT, 'packages/design/brand/logo-mark.svg');
mkdirSync(join(ROOT, 'packages/design/brand'), { recursive: true });
copyFileSync(source, canonical);

// Generated copies: tokenized + sanitized.
let svg = raw;
svg = svg.replace(/\s*style="display:\s*block;?"/g, '');
svg = svg.replace(/#F5B700/gi, 'var(--omp-color-brand, #4f8cff)');
svg = svg.replace(/#E8EAF0/gi, 'var(--omp-color-text, #f4f6fb)');

const targets = [
  'apps/webos/assets/logo-mark.svg',
  'apps/tizen/assets/logo-mark.svg',
];

for (const rel of targets) {
  const target = join(ROOT, rel);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, svg, 'utf8');
  console.log('[brand] ' + rel);
}
console.log('[brand] done from ' + source);
