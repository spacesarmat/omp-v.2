#!/usr/bin/env node
/** Удаляет артефакты сборки: dist/ и packages/design/build/. */
import { rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targets = [join(ROOT, 'dist'), join(ROOT, 'packages', 'design', 'build')];

for (const target of targets) {
  rmSync(target, { recursive: true, force: true });
  console.log('[clean] удалено: ' + target.slice(ROOT.length + 1));
}
