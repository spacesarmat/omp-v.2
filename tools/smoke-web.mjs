#!/usr/bin/env node
/**
 * Дымовой тест web-бандлов без браузера.
 *
 * Запускает собранный bundle.js в минимальном DOM-окружении и проверяет, что
 * приложение стартует, рендерит экран и карточки. Это не замена проверке на
 * телевизоре, но ловит ошибки сборки и связывания модулей до неё.
 *
 * Запуск: node tools/smoke-web.mjs
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------ мини-DOM ------------------------------ */

class ClassList {
  constructor(node) {
    this.node = node;
  }
  list() {
    return this.node.className ? this.node.className.split(/\s+/).filter(Boolean) : [];
  }
  set(list) {
    this.node.className = list.join(' ');
  }
  add(...names) {
    const list = this.list();
    for (const name of names) if (!list.includes(name)) list.push(name);
    this.set(list);
  }
  remove(...names) {
    this.set(this.list().filter((name) => !names.includes(name)));
  }
  contains(name) {
    return this.list().includes(name);
  }
  toggle(name, force) {
    const on = force === undefined ? !this.contains(name) : Boolean(force);
    if (on) this.add(name);
    else this.remove(name);
  }
}

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.parentNode = null;
  }
}

class Element {
  constructor(documentRef, tag) {
    this.ownerDocument = documentRef;
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.classList = new ClassList(this);
    this.textValue = '';
    this.style = {
      setProperty(name, value) {
        this[name] = value;
      },
      removeProperty(name) {
        delete this[name];
      },
    };
    this.rect = { left: 0, top: 0, right: 0, bottom: 0, width: 120, height: 80 };
  }

  get firstChild() {
    return this.children.length > 0 ? this.children[0] : null;
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  // Node.contains (DOM Level 2 Core): true for self and any descendant.
  // The toast component uses it to re-attach a node that renderInto cleared,
  // so the stub has to answer it like a browser does.
  contains(node) {
    if (node === this) return true;
    for (const child of this.children) {
      if (child.contains(node)) return true;
    }
    return false;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'id') this.ownerDocument.registerId(String(value), this);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners[type];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }

  dispatch(type, event) {
    const list = this.listeners[type];
    if (!list) return;
    for (const handler of list.slice()) handler(event);
  }

  click() {
    this.dispatch('click', { type: 'click' });
  }

  focus() {
    this.ownerDocument.activeElement = this;
    this.dispatch('focus', { type: 'focus' });
  }

  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }

  get textContent() {
    if (this.children.length === 0) return this.textValue;
    return this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this.children.length = 0;
    this.textValue = value === null || value === undefined ? '' : String(value);
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  scrollIntoView() {
    /* в заглушке прокрутки нет */
  }

  querySelectorAll(selector) {
    const result = [];
    const attributeMatch = /^\[([a-z-]+)\]$/.exec(selector);
    const classMatch = /^\.([a-z-]+)$/.exec(selector);

    const visit = (node) => {
      if (node.nodeType !== 1) return;
      if (attributeMatch && node.hasAttribute(attributeMatch[1])) result.push(node);
      else if (classMatch && node.classList.contains(classMatch[1])) result.push(node);
      else if (!attributeMatch && !classMatch && node.tagName === selector.toUpperCase()) result.push(node);
      for (const child of node.children) visit(child);
    };

    visit(this);
    return result;
  }

  querySelector(selector) {
    const found = this.querySelectorAll(selector);
    return found.length > 0 ? found[0] : null;
  }
}

class Document {
  constructor() {
    this.ids = new Map();
    this.listeners = {};
    this.visibilityState = 'visible';
    this.documentElement = new Element(this, 'html');
    this.body = new Element(this, 'body');
    this.activeElement = null;
  }

  registerId(id, element) {
    this.ids.set(id, element);
  }

  createElement(tag) {
    return new Element(this, tag);
  }

  createTextNode(text) {
    return new TextNode(text);
  }

  getElementById(id) {
    return this.ids.has(id) ? this.ids.get(id) : null;
  }

  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners[type];
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }
}

function createEnvironment(userAgent) {
  const document = new Document();
  const app = document.createElement('div');
  app.setAttribute('id', 'app');
  document.body.appendChild(app);

  const storage = new Map();
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear(),
    key: (index) => Array.from(storage.keys())[index] || null,
    get length() {
      return storage.size;
    },
  };

  const window = {
    document,
    navigator: { userAgent },
    localStorage,
    history: { length: 1, back() {} },
    listeners: {},
    addEventListener(type, handler) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(handler);
    },
    removeEventListener(type, handler) {
      const list = this.listeners[type];
      if (!list) return;
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    },
    close() {},
  };

  return { window, document, mount: app };
}

/* -------------------------------- запуск ------------------------------- */

const UAS = {
  webos:
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/53.0.2785.34 Safari/537.36 WebAppManager',
  tizen:
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    '76.0.3809.146/6.0 TV Safari/537.36',
};

const failures = [];

for (const appId of ['webos', 'tizen']) {
  const bundlePath = join(ROOT, 'dist', appId, 'bundle.js');
  if (!existsSync(bundlePath)) {
    failures.push(appId + ': нет ' + bundlePath + ' (сначала npm run build:web)');
    continue;
  }

  const { window, document, mount } = createEnvironment(UAS[appId]);
  const sandbox = {
    window,
    document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    history: window.history,
    setTimeout,
    clearTimeout,
    console,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);

  try {
    vm.runInContext(readFileSync(bundlePath, 'utf8'), context, { filename: appId + '/bundle.js' });
  } catch (error) {
    failures.push(appId + ': ошибка выполнения bundle: ' + error.message);
    continue;
  }

  await new Promise((done) => setTimeout(done, 60));

  // The toast node is detached by the first renderInto and re-attached only by
  // show(), so trigger a real show path before asserting: one Back press. The
  // window stub has no dispatch (only Element does), so call the keydown
  // listeners directly; keyCode 8 maps to 'back' and the first press shows the
  // exit hint on both platforms. This keeps the check independent of the
  // optional example-hello extension, which used to be the only thing calling
  // show() at startup.
  for (const handler of (window.listeners['keydown'] || []).slice()) {
    handler({ keyCode: 8, repeat: false, preventDefault() {} });
  }

  const cards = mount.querySelectorAll('.omp-card');
  const rows = mount.querySelectorAll('.omp-row');
  const toasts = mount.querySelectorAll('.omp-toast');
  if (toasts.length !== 1) {
    failures.push(appId + ': toast hint not attached after render (expected 1, got ' + toasts.length + ')');
  }
  const bodyClasses = document.body.classList.list().join(' ');
  const text = mount.textContent;

  if (cards.length === 0) failures.push(appId + ': не отрисовано ни одной карточки');
  if (rows.length === 0) failures.push(appId + ': не отрисовано ни одного ряда');
  if (bodyClasses.indexOf('omp-tv') < 0) failures.push(appId + ': на body нет класса omp-tv');
  if (text.indexOf('Не удалось запустить') >= 0) failures.push(appId + ': приложение сообщило об ошибке старта');

  console.log(
    '[smoke] ' + appId + ': карточек ' + cards.length + ', рядов ' + rows.length + ', body="' + bodyClasses + '"',
  );
}

if (failures.length > 0) {
  console.error('');
  for (const failure of failures) console.error('[smoke] FAIL ' + failure);
  process.exit(1);
}

console.log('[smoke] OK');
