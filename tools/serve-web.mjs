#!/usr/bin/env node
/**
 * Dev preview server for built web apps (webOS / Tizen) — used for local
 * browser preview of the OMP start screen. Serves dist/<app> with no-cache
 * headers so edited bundle.js/styles.css reload without a restart.
 *
 * Usage: node tools/serve-web.mjs [webos|tizen] [port]
 */
import { createServer } from 'node:http';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join, resolve, normalize, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const app = process.argv[2] || 'webos';
const port = Number(process.argv[3] || 4100);
const dir = join(ROOT, 'dist', app);

if (!existsSync(join(dir, 'index.html'))) {
  console.error(`[serve] dist/${app}/index.html missing — run: node tools/build-web.mjs ${app}`);
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const server = createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(req.url.split('?')[0]);
  } catch (error) {
    // Malformed percent-encoding in the request path: answer 400 instead of
    // letting URIError escape the handler and take the dev server down.
    res.writeHead(400); res.end('bad request uri'); return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  const file = normalize(join(dir, urlPath));
  if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const ext = file.slice(file.lastIndexOf('.'));
  res.writeHead(200, {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(file));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[serve] ${app} -> http://127.0.0.1:${port}/`);
});
