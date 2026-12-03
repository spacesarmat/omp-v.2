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

const roots = process.argv.slice(2);
const targets = roots.length > 0 ? roots : ['packages'];

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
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
  } catch {
    console.error('[test] path not found: ' + root);
  }
}

if (files.length === 0) {
  console.error('[test] no *.test.ts files found in: ' + targets.join(', '));
  process.exit(1);
}

files.sort();
console.log('[test] ' + files.length + ' file(s)');
for (const file of files) {
  await import(pathToFileURL(file).href);
}
