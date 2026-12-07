#!/usr/bin/env node
/**
 * Статический сервер для локальной отладки собранного приложения.
 * Запуск: node tools/serve.mjs dist/webos 8080
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, extname, normalize } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

const dirArg = process.argv[2];
const portArg = process.argv[3];
if (!dirArg) {
  console.error('Использование: node tools/serve.mjs <dir> [port]');
  process.exit(1);
}

const root = resolve(dirArg);
const port = portArg ? Number(portArg) : 8080;

if (!existsSync(root) || !statSync(root).isDirectory()) {
  console.error('[serve] нет каталога: ' + root);
  process.exit(1);
}

const server = createServer((request, response) => {
  const url = request.url ? request.url.split('?')[0] : '/';
  let decoded;
  try {
    decoded = decodeURIComponent(url);
  } catch (error) {
    // Malformed percent-encoding in the request path: answer 400 instead of
    // letting URIError escape the handler and take the dev server down.
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('400: bad request uri');
    return;
  }
  const relative = normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  let file = join(root, relative === '/' ? 'index.html' : relative);

  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) file = join(root, 'index.html'); // SPA-fallback
  if (!existsSync(file)) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('404: ' + url);
    return;
  }

  const body = readFileSync(file);
  response.writeHead(200, {
    'content-type': MIME[extname(file)] || 'application/octet-stream',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  response.end(body);
});

server.listen(port, '127.0.0.1', () => {
  console.log('[serve] ' + root);
  console.log('[serve] http://127.0.0.1:' + port + '/');
  console.log('[serve] Ctrl+C — остановить');
});
