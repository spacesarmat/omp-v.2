#!/usr/bin/env node
/**
 * Локальный запуск тестов без дочерних процессов.
 *
 * `node --test <dir>` поднимает отдельный процесс на каждый файл. В некоторых
 * средах (в т.ч. с ограничениями песочницы) spawn запрещён, поэтому тесты
 * импортируются в текущий процесс: node:test регистрирует их и выполняет.
 *
 * Использование: node tools/run-tests.mjs [dir ...]
 */
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/*
 * Test files are TypeScript: importing them needs Node >= 22.18.0 (built-in
 * type stripping) or the --experimental-strip-types flag on older runtimes.
 * Fail fast with an actionable message instead of a wall of import errors.
 */
const nodeVersion = process.versions.node.split('.').map(Number);
const hasStripTypes =
  nodeVersion[0] > 22 ||
  (nodeVersion[0] === 22 && nodeVersion[1] >= 18) ||
  process.execArgv.indexOf('--experimental-strip-types') >= 0;
if (!hasStripTypes) {
  console.error(
    '[test] Node ' +
      process.version +
      ' cannot import .ts test files: need Node >= 22.18.0, ' +
      'or run with: node --experimental-strip-types tools/run-tests.mjs',
  );
  process.exit(1);
}

const roots = process.argv.slice(2);
const targets = roots.length > 0 ? roots : ['packages'];
const problems = [];

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (error) {
    problems.push('cannot read directory: ' + dir + ' (' + error.message + ')');
    return out;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist' || entry === 'build') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (/\.test\.(ts|js|mts|mjs)$/.test(entry)) out.push(full);
  }
  return out;
}

const files = [];
for (const root of targets) {
  const abs = resolve(root);
  try {
    if (statSync(abs).isDirectory()) walk(abs, files);
    else files.push(abs);
  } catch (error) {
    problems.push('path not found: ' + root + ' (' + error.message + ')');
    console.error('[test] path not found: ' + root);
  }
}

if (files.length === 0) {
  console.error('[test] no *.test.ts files found in: ' + targets.join(', '));
  for (const problem of problems) console.error('[test] ' + problem);
  process.exit(1);
}

files.sort();
console.log('[test] ' + files.length + ' file(s)');
for (const file of files) {
  await import(pathToFileURL(file).href);
}
if (problems.length > 0) {
  for (const problem of problems) console.error('[test] ' + problem);
  process.exit(1);
}
