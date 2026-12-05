#!/usr/bin/env node
/**
 * Включает git-хуки проекта (.githooks).
 *
 * Использование: npm run hooks:install
 */
import { spawnSync } from 'node:child_process';

const result = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], {
  stdio: 'inherit',
});

if (result.status !== 0) {
  console.error('[hooks] не удалось настроить core.hooksPath (это git-репозиторий?)');
  process.exit(result.status || 1);
}

console.log('[hooks] core.hooksPath = .githooks');
console.log('[hooks] перед push будет выполняться npm run check');
console.log('[hooks] отключить: git config --unset core.hooksPath');
