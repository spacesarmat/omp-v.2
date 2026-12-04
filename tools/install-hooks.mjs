#!/usr/bin/env node
/**
 * Включает git-хуки проекта (.githooks) и шаблон сообщения коммита.
 *
 * Использование: npm run hooks:install
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const template = resolve('.gitmessage');
const settings = [
  { key: 'core.hooksPath', value: '.githooks' },
  { key: 'commit.template', value: template },
];

for (const setting of settings) {
  const result = spawnSync('git', ['config', setting.key, setting.value], {
    stdio: 'inherit',
  });

  if (result.status !== 0) {
    console.error(`[hooks] не удалось настроить ${setting.key} (это git-репозиторий?)`);
    process.exit(result.status || 1);
  }
}

console.log('[hooks] core.hooksPath = .githooks');
console.log(`[hooks] commit.template = ${template}`);
console.log('[hooks] pre-commit: явные секреты; commit-msg: Conventional Commits');
console.log('[hooks] pre-push: npm run check');
console.log('[hooks] отключить: git config --unset core.hooksPath; git config --unset commit.template');
