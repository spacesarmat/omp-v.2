#!/usr/bin/env node
/**
 * Сборка браузерных приложений (webOS / Tizen) без внешних зависимостей.
 *
 * Что делает:
 *   1. читает apps/<app>/app.config.json;
 *   2. собирает граф модулей от entry, поддерживая алиасы @omp/*;
 *   3. снимает типы через встроенный в Node stripTypeScriptTypes;
 *   4. склеивает модули в один IIFE-бандл (Tizen 4 и webOS 4 не умеют ESM);
 *   5. собирает styles.css из токенов, стилей UI-кита и стилей приложения;
 *   6. копирует index.html, appinfo.json / config.xml и иконки в dist/<outDir>.
 *
 * Ограничения (осознанные, см. docs/CONVENTIONS.md):
 *   - default-экспорты не поддерживаются;
 *   - имена верхнеуровневых объявлений должны быть уникальны по всему бандлу;
 *   - import-выражения должны быть однострочными.
 *
 * Запуск: node tools/build-web.mjs [webos|tizen|all]
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, statSync, copyFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(TOOLS_DIR, '..');
const DIST_DIR = join(ROOT, 'dist');
const APPS_DIR = join(ROOT, 'apps');

const ALIASES = {
  '@omp/core': 'packages/core/src/index.ts',
  '@omp/design': 'packages/design/src/index.ts',
  '@omp/platform-web': 'packages/platform-web/src/index.ts',
  '@omp/ui-web': 'packages/ui-web/src/index.ts',
};

const fail = (message) => {
  console.error('[build] ОШИБКА: ' + message);
  process.exit(1);
};

const rel = (path) => path.slice(ROOT.length + 1).split('\\').join('/');

/* ----------------------------- разрешение ----------------------------- */

function resolveFile(candidate) {
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  const variants = [candidate + '.ts', candidate + '.js', join(candidate, 'index.ts'), join(candidate, 'index.js')];
  for (const variant of variants) {
    if (existsSync(variant) && statSync(variant).isFile()) return variant;
  }
  return null;
}

function resolveSpecifier(fromFile, specifier) {
  if (specifier.charAt(0) === '.') {
    const resolved = resolveFile(resolve(dirname(fromFile), specifier));
    if (!resolved) fail('не найден модуль "' + specifier + '" из ' + rel(fromFile));
    return resolved;
  }

  const aliasKey = Object.keys(ALIASES).find(
    (key) => specifier === key || specifier.startsWith(key + '/'),
  );
  if (aliasKey) {
    const rest = specifier.slice(aliasKey.length).replace(/^\//, '');
    const base = join(ROOT, ALIASES[aliasKey]);
    if (!rest) return base;
    const resolved = resolveFile(join(dirname(base), rest));
    if (!resolved) fail('не найден модуль "' + specifier + '" (алиас) из ' + rel(fromFile));
    return resolved;
  }

  fail('неизвестный модуль "' + specifier + '" из ' + rel(fromFile));
}

/* ------------------------------ разбор -------------------------------- */

function specifierOf(statement) {
  const match = /(?:from\s+|^import\s+)['"]([^'"]+)['"]/.exec(statement);
  return match ? match[1] : null;
}

/*
 * Target-engine compatibility pass for the bundled JavaScript.
 *
 * stripTypeScriptTypes only removes type annotations; it does NOT transpile
 * syntax that TV firmware (Chromium 53/56 on webOS, older engines on Tizen)
 * rejects, while the host Node happily accepts it, so vm.Script cannot catch
 * it either. Rewrites applied here:
 *   - `catch {` -> `catch (__ompCatch) {` (binding-less catch is ES2019);
 *   - trailing commas in arrays/objects/parameter lists are removed.
 * String, template and regex literals are left untouched: a '/' opens a
 * regex only when its closing '/' sits on the same line, which keeps division
 * expressions and regex literals intact for this codebase.
 */
function compatifySource(js) {
  let out = '';
  let i = 0;
  const n = js.length;
  while (i < n) {
    const ch = js[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && js[i + 1] === '/') {
      let end = js.indexOf('\n', i);
      if (end < 0) end = n;
      out += js.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && js[i + 1] === '*') {
      let end = js.indexOf('*/', i + 2);
      end = end < 0 ? n : end + 2;
      out += js.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (js[j] === '\\') j += 2;
        else if (js[j] === ch) {
          j += 1;
          break;
        } else j += 1;
      }
      out += js.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (js[j] === '\\') j += 2;
        else if (js[j] === '`') {
          j += 1;
          break;
        } else if (js[j] === '$' && js[j + 1] === '{') {
          let depth = 1;
          j += 2;
          while (j < n && depth > 0) {
            if (js[j] === '{') depth += 1;
            else if (js[j] === '}') depth -= 1;
            j += 1;
          }
        } else j += 1;
      }
      out += js.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/') {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n) {
        const c = js[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          j += 1;
          ok = true;
          break;
        } else if (c === '\n') break;
        j += 1;
      }
      if (ok) {
        while (j < n && /[a-z]/i.test(js[j])) j += 1;
        out += js.slice(i, j);
        i = j;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(js[j])) j += 1;
      const word = js.slice(i, j);
      if (word === 'catch') {
        // Binding-less catch (ES2019) -> explicit binding. Done here, inside
        // the literal-aware scan, so string contents are never rewritten.
        let k = j;
        while (k < n && /\s/.test(js[k])) k += 1;
        if (js[k] === '{') {
          out += 'catch (__ompCatch) ';
          i = k; // consume the whitespace; the space is already included
          continue;
        }
      }
      out += word;
      i = j;
      continue;
    }
    if (ch === ',') {
      // Drop a trailing comma before a closing bracket (ES2017+ syntax).
      // This branch only runs outside literals (the scan above skips string,
      // template and regex contents), so commas inside them are never judged.
      let j = i + 1;
      while (j < n && /[\s,;]/.test(js[j])) j += 1;
      const next = js[j];
      if (next === ')' || next === ']' || next === '}') {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return out;
}

const BOOT_LOGO_ID = 'boot-logo';

/*
 * Build the boot-logo <svg> markup from the canonical brand source so that
 * every change to packages/design/brand/logo-mark.svg is reflected in the
 * boot logo shown by index.html (finding [40]). Tokenization must stay in
 * sync with tools/gen-brand.mjs: drop style="display: block;", map the brand
 * and text colors to CSS variables with the same fallbacks. Returns null when
 * the canonical SVG is missing so callers can skip injection gracefully.
 */
function bootLogoSvgMarkup() {
  const canonical = join(ROOT, 'packages/design/brand/logo-mark.svg');
  if (!existsSync(canonical)) return null;
  let svg = readFileSync(canonical, 'utf8');
  svg = svg.replace(/\s*style="display:\s*block;?"/g, '');
  svg = svg.replace(/#F5B700/gi, 'var(--omp-color-brand, #4f8cff)');
  svg = svg.replace(/#E8EAF0/gi, 'var(--omp-color-text, #f4f6fb)');
  const openTag = /^<svg\b[^>]*>/.exec(svg);
  const closeTag = /<\/svg>\s*$/.exec(svg);
  if (!openTag || !closeTag) return null;
  const body = svg.slice(openTag[0].length, closeTag.index);
  return (
    '<svg id="' +
    BOOT_LOGO_ID +
    '" width="72" height="72" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">' +
    body +
    '</svg>'
  );
}

// The bundle is one shared scope, so a renamed export ("export { a as b }")
// must materialize the new binding, exactly like renamed imports do (see the
// import branch in transformModule). Aliases are appended after the module
// body: for re-exports the source module is emitted before this one, and for
// local exports every declaration in the body is initialized by then, so the
// alias never observes a TDZ binding.
function renamedExportAliases(listText, file) {
  const aliases = [];
  for (const part of listText.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const renamed = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(entry);
    if (!renamed) continue;
    if (renamed[1] === 'default') {
      fail('default re-export is not supported by the builder: ' + rel(file));
    }
    aliases.push('const ' + renamed[2] + ' = ' + renamed[1] + ';');
  }
  return aliases;
}

function transformModule(file) {
  const raw = readFileSync(file, 'utf8');
  let js;
  try {
    js = stripTypeScriptTypes(raw, { mode: 'strip' });
  } catch (error) {
    fail('не удалось снять типы с ' + rel(file) + ': ' + error.message);
  }

  js = compatifySource(js);

  const lines = js.split(/\r?\n/);
  const deps = [];
  const code = [];
  const declarations = [];
  const exportAliases = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.indexOf('import ') === 0) {
      if (!/;\s*$/.test(trimmed) || trimmed.indexOf('from') < 0) {
        fail(
          'многострочный или нестандартный import в ' +
            rel(file) +
            ': "' +
            trimmed.slice(0, 80) +
            '". Держите import однострочным.',
        );
      }
      const specifier = specifierOf(trimmed);
      if (!specifier) fail('не разобрать import в ' + rel(file) + ': ' + trimmed);
      deps.push(specifier);
      // Named imports may rename bindings ("import { a as b }"); the bundle
      // is one shared scope, so re-export each local name explicitly.
      const named = /^import\s*\{([^}]*)\}/.exec(trimmed);
      if (named) {
        for (const part of named[1].split(',')) {
          const entry = part.trim();
          if (!entry) continue;
          const renamed = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(entry);
          if (renamed) code.push('const ' + renamed[2] + ' = ' + renamed[1] + ';');
        }
      }
      continue;
    }

    if (trimmed.indexOf('export ') === 0) {
      if (/^export\s+default/.test(trimmed)) {
        fail('default-экспорт не поддерживается сборщиком: ' + rel(file));
      }
      if (/^export\s+type\b/.test(trimmed)) {
        const specifier = /from\s+['"]/.test(trimmed) ? specifierOf(trimmed) : null;
        if (specifier) deps.push(specifier);
        continue;
      }
      const reexport = /^export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/.exec(trimmed);
      if (reexport && reexport[1]) {
        deps.push(reexport[1]);
        // "export { a as b } from '...'": keep the renamed binding alive in
        // the shared scope. export * needs no alias, and plain names are
        // already bound by the source module's own code.
        const list = /^export\s+\{([^}]*)\}\s+from/.exec(trimmed);
        if (list) {
          const aliases = renamedExportAliases(list[1], file);
          for (const alias of aliases) exportAliases.push(alias);
        }
        continue;
      }
      if (/^export\s+\{/.test(trimmed)) {
        // Local "export { a as b }": same aliasing rule as the import branch.
        const list = /^export\s+\{([^}]*)\}/.exec(trimmed);
        if (list) {
          const aliases = renamedExportAliases(list[1], file);
          for (const alias of aliases) exportAliases.push(alias);
        }
        continue;
      }
      code.push(line.replace(/^(\s*)export\s+/, '$1'));
      const declaration = /^(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/.exec(
        line.replace(/^(\s*)export\s+/, '$1'),
      );
      if (declaration && declaration[1]) declarations.push(declaration[1]);
      continue;
    }

    const declaration = /^(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (declaration && declaration[1]) declarations.push(declaration[1]);
    code.push(line);
  }

  return { file, deps, code: code.concat(exportAliases).join('\n'), declarations };
}

/* ------------------------------- граф --------------------------------- */

function buildGraph(roots) {
  const modules = new Map();
  const order = [];
  const state = new Map();
  const owners = new Map();

  const visit = (file, stack) => {
    const status = state.get(file);
    if (status === 'done') return;
    if (status === 'visiting') {
      fail('циклический импорт: ' + stack.concat(rel(file)).join(' -> '));
    }
    state.set(file, 'visiting');

    const module = transformModule(file);
    modules.set(file, module);

    for (const specifier of module.deps) {
      const dependency = resolveSpecifier(file, specifier);
      visit(dependency, stack.concat(rel(file)));
    }

    state.set(file, 'done');
    order.push(module);
  };

  for (const root of roots) visit(root, []);

  for (const module of order) {
    for (const name of module.declarations) {
      const previous = owners.get(name);
      if (previous && previous !== module.file) {
        fail(
          'дублирующееся имя "' +
            name +
            '" в ' +
            rel(module.file) +
            ' и ' +
            rel(previous) +
            '. Верхнеуровневые имена должны быть уникальны.',
        );
      }
      owners.set(name, module.file);
    }
  }

  return order;
}

/* ------------------------------- сборка -------------------------------- */

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function enabledExtensions() {
  const registryPath = join(ROOT, 'extensions', 'registry.json');
  if (!existsSync(registryPath)) return [];
  const registry = readJson(registryPath);
  const ids = Array.isArray(registry.enabled) ? registry.enabled : [];
  const files = [];
  for (const id of ids) {
    const entry = join(ROOT, 'extensions', id, 'index.ts');
    if (!existsSync(entry)) {
      console.warn('[build] расширение "' + id + '" включено, но ' + rel(entry) + ' не найден');
      continue;
    }
    files.push(entry);
  }
  return files;
}

function copyRecursive(source, target) {
  if (!existsSync(source)) return;
  const stat = statSync(source);
  if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source)) copyRecursive(join(source, entry), join(target, entry));
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function buildApp(appId) {
  const appDir = join(APPS_DIR, appId);
  const configPath = join(appDir, 'app.config.json');
  if (!existsSync(configPath)) fail('нет ' + rel(configPath));

  const config = readJson(configPath);
  const entry = resolveFile(join(appDir, config.entry || 'src/main.ts'));
  if (!entry) fail('нет entry-файла для ' + appId);

  const tokensCss = join(ROOT, 'packages/design/build/web/tokens.css');
  if (!existsSync(tokensCss)) fail('нет сгенерированных токенов. Запустите: npm run tokens');

  const extensions = enabledExtensions();
  const order = buildGraph(extensions.concat(entry));

  const parts = [];
  parts.push('(function () {');
  parts.push("'use strict';");
  parts.push('/* OMP bundle: ' + appId + ' | ' + order.length + ' modules */');
  for (const module of order) {
    parts.push('');
    parts.push('/* ==== ' + rel(module.file) + ' ==== */');
    parts.push(module.code);
  }
  parts.push('})();');
  parts.push('');

  const bundle = parts.join('\n');
  try {
    new vm.Script(bundle, { filename: config.outDir + '/bundle.js' });
  } catch (error) {
    fail('бандл ' + appId + ' не компилируется: ' + error.message);
  }

  const outDir = join(DIST_DIR, config.outDir || appId);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  writeFileSync(join(outDir, 'bundle.js'), bundle, 'utf8');

  const cssParts = [];
  for (const stylePath of config.styles || []) {
    const absolute = resolve(appDir, stylePath);
    if (!existsSync(absolute)) fail('нет файла стилей ' + rel(absolute) + ' (app: ' + appId + ')');
    cssParts.push('/* ==== ' + rel(absolute) + ' ==== */');
    cssParts.push(readFileSync(absolute, 'utf8'));
  }
  writeFileSync(join(outDir, 'styles.css'), cssParts.join('\n'), 'utf8');

  copyRecursive(join(appDir, config.html || 'index.html'), join(outDir, 'index.html'));
  const htmlPath = join(outDir, 'index.html');
  if (existsSync(htmlPath)) {
    const bootLogo = bootLogoSvgMarkup();
    if (bootLogo) {
      const html = readFileSync(htmlPath, 'utf8');
      const pattern = new RegExp(
        '<svg\\s+id="' + BOOT_LOGO_ID + '"[\\s\\S]*?<\\/svg>',
      );
      if (pattern.test(html)) {
        writeFileSync(htmlPath, html.replace(pattern, bootLogo), 'utf8');
      } else {
        console.warn('[build] ' + appId + ': boot-logo svg not found in ' + (config.html || 'index.html'));
      }
    }
  }
  for (const item of config.copy || []) {
    const source = join(appDir, item);
    if (!existsSync(source)) {
      console.warn('[build] ' + appId + ': нет файла для копирования ' + item + ' (пропущено)');
      continue;
    }
    copyRecursive(source, join(outDir, item));
  }
  if (existsSync(join(appDir, 'assets'))) copyRecursive(join(appDir, 'assets'), join(outDir, 'assets'));

  writeFileSync(
    join(outDir, 'build-info.json'),
    JSON.stringify(
      {
        app: appId,
        modules: order.map((module) => rel(module.file)),
        extensions: extensions.map((file) => rel(dirname(file))),
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  console.log('[build] ' + appId + ' -> ' + rel(outDir) + ' (' + order.length + ' модулей, ' + Math.round(bundle.length / 1024) + ' КБ)');
  return outDir;
}

/* --------------------------------- CLI --------------------------------- */

let targets = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
if (targets.length === 0 || targets.indexOf('all') >= 0) {
  targets = readdirSync(APPS_DIR).filter((name) => existsSync(join(APPS_DIR, name, 'app.config.json')));
}
if (targets.length === 0) fail('не найдено ни одного приложения в apps/');

const built = [];
for (const target of targets) built.push(buildApp(target));
console.log('[build] готово: ' + built.length + ' приложение(й)');
