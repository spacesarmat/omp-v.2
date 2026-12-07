#!/usr/bin/env node
/**
 * Подключение стороннего репозитория в vendor/.
 *
 * Использование:
 *   node tools/add-vendor.mjs <name> <git-url> --mode submodule
 *   node tools/add-vendor.mjs <name> <git-url> --mode subtree
 *   node tools/add-vendor.mjs <name> <local-path> --mode link
 *
 * Режимы:
 *   submodule — ссылка на коммит внешнего репозитория (рекомендуется);
 *   subtree   — код копируется в историю нашего репозитория;
 *   link      — локальная ссылка/джойнкция на каталог (для разработки без сети).
 *
 * Манифест подключений: vendor/vendor.json. Сам код vendor/ в git не попадает
 * (см. .gitignore), в истории остаются только ссылки.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_DIR = join(ROOT, 'vendor');
const MANIFEST = join(VENDOR_DIR, 'vendor.json');

const args = process.argv.slice(2);
const positional = args.filter((arg) => !arg.startsWith('--'));
const modeIndex = args.indexOf('--mode');
const mode = modeIndex >= 0 ? args[modeIndex + 1] : 'submodule';
const branchIndex = args.indexOf('--branch');
const branch = branchIndex >= 0 ? args[branchIndex + 1] : 'HEAD';

const [rawName, source] = positional;

if (!rawName || !source) {
  console.error('Использование: node tools/add-vendor.mjs <name> <url|path> [--mode submodule|subtree|link]');
  process.exit(1);
}

const name = rawName.toLowerCase();
if (!/^[a-z][a-z0-9-]*$/.test(name)) {
  console.error('Имя должно быть kebab-case: "player-sdk", "epg-lib"');
  process.exit(1);
}

const target = join(VENDOR_DIR, name);
if (existsSync(target)) {
  console.error('vendor/' + name + ' уже существует. Удалите его или выберите другое имя.');
  process.exit(1);
}

const git = (gitArgs, options = {}) => {
  const result = spawnSync('git', gitArgs, { cwd: ROOT, stdio: 'inherit', ...options });
  if (result.status !== 0) {
    console.error('[vendor] git ' + gitArgs.join(' ') + ' завершился с ошибкой');
    process.exit(result.status || 1);
  }
};

mkdirSync(VENDOR_DIR, { recursive: true });

if (mode === 'submodule') {
  git(['submodule', 'add', '--force', source, join('vendor', name)]);
} else if (mode === 'subtree') {
  git(['subtree', 'add', '--prefix', join('vendor', name), source, branch, '--squash']);
} else if (mode === 'link') {
  const sourcePath = resolve(source);
  if (!existsSync(sourcePath)) {
    console.error('[vendor] нет локального пути: ' + sourcePath);
    process.exit(1);
  }
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(sourcePath, target, type);
  console.log('[vendor] ссылка создана: vendor/' + name + ' -> ' + sourcePath);
} else {
  console.error('Неизвестный режим: ' + mode);
  process.exit(1);
}

/* Манифест: что и откуда подключено. Коммитится в git. */
let manifest = { vendors: [] };
if (existsSync(MANIFEST)) {
  try {
    manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  } catch {
    console.warn('[vendor] vendor.json повреждён, создаю заново');
  }
}
if (!Array.isArray(manifest.vendors)) manifest.vendors = [];

manifest.vendors = manifest.vendors.filter((entry) => entry.name !== name);
manifest.vendors.push({
  name,
  source,
  mode,
  addedAt: new Date().toISOString(),
});

writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('[vendor] записан vendor/vendor.json');
console.log('');
console.log('Дальше:');
console.log('  1. Импортируйте модуль вручную (ESM) или через extensions/<id>/index.ts;');
console.log('  2. Для JS-пакета добавьте его в pnpm-workspace.yaml, если нужен pnpm;');
console.log('  3. Проверьте лицензию стороннего кода перед публикацией приложения.');
