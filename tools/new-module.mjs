#!/usr/bin/env node
/**
 * Генератор нового модуля.
 *
 * Использование:
 *   node tools/new-module.mjs webos catalog
 *   node tools/new-module.mjs tizen player
 *   node tools/new-module.mjs android-phone profile
 *   node tools/new-module.mjs android-tv settings
 *   node tools/new-module.mjs ios favorites
 *
 * Создаёт файлы по принятой в проекте раскладке и печатает, что осталось
 * сделать руками (одна строка регистрации в точке входа приложения).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const platform = process.argv[2];
const rawName = process.argv[3];

if (!platform || !rawName) {
  console.error('Использование: node tools/new-module.mjs <webos|tizen|android-phone|android-tv|ios> <name>');
  process.exit(1);
}

const name = rawName
  .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
  .replace(/[\s_]+/g, '-')
  .toLowerCase();

if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) {
  console.error('Имя модуля должно быть kebab-case: "player", "my-feature"');
  process.exit(1);
}

const camel = name.replace(/-([a-z0-9])/g, (_match, char) => char.toUpperCase());
const pascal = camel.charAt(0).toUpperCase() + camel.slice(1);

const write = (relative, content) => {
  const target = join(ROOT, relative);
  if (existsSync(target)) {
    console.error('Файл уже существует: ' + relative);
    process.exit(1);
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  console.log('+ ' + relative);
};

if (platform === 'webos' || platform === 'tizen') {
  write(
    'apps/' + platform + '/src/modules/' + name + '-module.ts',
    `import type { AppModule } from '@omp/core';
import { createCard, createFocusManager, createRow, createScreen, renderInto } from '@omp/ui-web';
import type { Toast } from '@omp/ui-web';
import type { WebPlatform } from '@omp/platform-web';
import { PLATFORM_SERVICE, TOAST_SERVICE } from '../services.ts';

export interface ${pascal}ModuleDeps {
  mount: HTMLElement;
}

/**
 * Модуль "${name}".
 *
 * Шаблон: свой экран, свои данные в src/data/${name}.ts, связь с остальными
 * модулями — только через сервисы и события.
 */
export function create${pascal}Module(deps: ${pascal}ModuleDeps): AppModule {
  const cleanups: (() => void)[] = [];

  return {
    manifest: {
      id: '${name}',
      name: '${pascal}',
      version: '0.1.0',
      platforms: ['webos', 'tizen'],
    },

    start(ctx) {
      const platform = ctx.services.require<WebPlatform>(PLATFORM_SERVICE);
      const toast = ctx.services.get<Toast>(TOAST_SERVICE);

      const screen = createScreen({ title: '${pascal}' });
      const row = createRow({
        title: 'Заглушка',
        items: [
          createCard({
            title: 'Первый элемент',
            subtitle: 'Замените на реальные данные',
            onSelect: (title) => {
              if (toast) toast.show('Выбрано: ' + title);
              ctx.events.emit('nav:changed', { screen: title });
            },
          }),
        ],
      });

      renderInto(deps.mount, [screen.root]);
      renderInto(screen.content, [row]);

      if (ctx.capabilities.focusNavigation) {
        // Own the focus manager for this screen: initial focus, arrow-key
        // navigation, and every subscription goes through cleanups so stop()
        // releases them. Mirrors home-module.ts; the same template serves
        // both webos and tizen. One mount has one focus owner: this module
        // replaces the home module and the two are mutually exclusive -
        // ModuleContext carries no registry handle, so a running module
        // cannot stop another one.
        const manager = createFocusManager({
          root: screen.root,
          onChange: (element) => {
            const label = element.getAttribute('aria-label');
            if (label) ctx.events.emit('nav:changed', { screen: label });
          },
        });
        cleanups.push(() => manager.dispose());
        cleanups.push(platform.keys.on('left', () => manager.move('left')));
        cleanups.push(platform.keys.on('right', () => manager.move('right')));
        cleanups.push(platform.keys.on('up', () => manager.move('up')));
        cleanups.push(platform.keys.on('down', () => manager.move('down')));
        cleanups.push(platform.keys.on('back', () => ctx.log.debug('back in ${name}')));
        manager.focusFirst();
      }
    },

    stop() {
      while (cleanups.length > 0) {
        const cleanup = cleanups.pop();
        if (cleanup) cleanup();
      }
    },
  };
}
`,
  );

  console.log('');
  console.log('Осталось: зарегистрировать модуль в apps/' + platform + '/src/main.ts:');
  console.log('  The new module REPLACES the home module - register it instead of');
  console.log('  createHomeModule, not next to it: both render into the same mount');
  console.log('  and subscribe to the arrow keys, ModuleContext gives a module no');
  console.log('  handle to stop another one, and one mount must have one focus owner.');
  console.log('    - remove the createHomeModule import and its registration');
  console.log("    - add: app.modules.register(create" + pascal + "Module({ mount }));");
} else if (platform === 'android-phone' || platform === 'android-tv') {
  const isTv = platform === 'android-tv';
  const pkg = isTv ? 'com.omp.tv' : 'com.omp.phone';
  const base = 'apps/' + platform + '/app/src/main/java/' + pkg.split('.').join('/') + '/feature/' + name;
  const platformEnum = isTv ? 'Platform.TV' : 'Platform.PHONE';

  write(
    base + '/' + pascal + 'Feature.kt',
    `package ${pkg}.feature.${name.replace(/-/g, '')}

import ${pkg}.core.FeatureHost
import ${pkg}.core.FeatureModule
import ${pkg}.core.Platform
import ${pkg}.data.CatalogRepository

/**
 * Фича-модуль "${name}".
 *
 * Каждый модуль — отдельный пакет feature/${name}/: экран, состояние и данные
 * лежат рядом и не размазаны по проекту.
 */
class ${pascal}Feature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "${name}"

    override val platforms: Set<Platform> = setOf(${platformEnum})

    override fun register(host: FeatureHost) {
${
  isTv
    ? `        host.route("${name}") {
            ${pascal}Screen()
        }`
    : `        host.route("${name}") { navigator ->
            ${pascal}Screen(navigator = navigator)
        }`
}
    }
}
`,
  );

  write(
    base + '/' + pascal + 'Screen.kt',
    `package ${pkg}.feature.${name.replace(/-/g, '')}

${
  isTv
    ? `import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text`
    : `import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import ${pkg}.core.Navigator`
}

/** Экран модуля "${name}". Заготовка: замените содержимое своим UI. */
@Composable
fun ${pascal}Screen(
${isTv ? '' : '    navigator: Navigator,\n'}    modifier: Modifier = Modifier,
) {
    Box(modifier = modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(text = "${pascal}", style = MaterialTheme.typography.headlineLarge)
    }
}
`,
  );

  console.log('');
  console.log('Осталось: зарегистрировать модуль в MainActivity.kt:');
  console.log('  ' + pascal + 'Feature(container.catalog),');
} else if (platform === 'ios') {
  const base = 'apps/ios/OMP/Feature/' + pascal;

  write(
    base + '/' + pascal + 'Feature.swift',
    `import Foundation

/**
 * Модуль "${name}".
 *
 * Каждый модуль — отдельная папка Feature/<Name>/: экран, данные и логика
 * лежат рядом. Регистрация — одна строка в AppContainer.
 */
struct ${pascal}Feature: FeatureModule {
    let id = "${name}"
    let platforms: Set<AppPlatform> = [.phone, .tablet]

    func register(host: FeatureHost) {
        host.route("${name}") { navigator in
            ${pascal}View(navigator: navigator)
        }
    }
}
`,
  );

  write(
    base + '/' + pascal + 'View.swift',
    `import SwiftUI

/// Экран модуля "${name}". Заготовка: замените содержимое своим UI.
struct ${pascal}View: View {
    let navigator: Navigator

    var body: some View {
        ZStack {
            OmpTheme.background.ignoresSafeArea()

            Text("${pascal}")
                .font(.system(size: OmpTokens.OmpFont.sizeXl, weight: .bold))
                .foregroundColor(OmpTheme.text)
        }
    }
}
`,
  );

  console.log('');
  console.log('Осталось: зарегистрировать модуль в apps/ios/OMP/Core/AppContainer.swift:');
  console.log('  host.start(modules: [HomeFeature(catalog: catalog), ' + pascal + 'Feature()], platform: platform)');
} else {
  console.error('Неизвестная платформа: ' + platform);
  process.exit(1);
}
