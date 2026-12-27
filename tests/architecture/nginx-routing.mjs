#!/usr/bin/env node
// OMP v.2 - regression test: REAL nginx routing for the public parser/billing
// routes. Replaces the text-parser test tests/architecture/nginx-parser-allowlist.mjs
// (owner decision after the Round 5 review comments on PR #89: a hand-written
// nginx lexer is inherently a re-implementation of the nginx parser; this test
// asks real nginx to route real requests instead).
//
// WHAT IT GUARDS (same policy as the removed parser test):
//   infrastructure/docker/nginx/templates/omp.conf.template exposes Ulov,
//   Jackett and omp-billing ONLY through the explicit allowlist; everything
//   else under /v1/parsers/<name>/ (and /v1/billing/admin*) returns 403.
//   Removing an allowed path from an allowlist regex, injecting an overriding
//   location, breaking a proxy_pass, or weakening the catch-all MUST make the
//   HTTP route table below fail - proven by the 4 real-config mutation runs.
//
// HOW IT WORKS (docker only; no compose stack, one image pull):
//   1. Three stub upstreams run as tiny nginx:1.28-alpine containers on an
//      ephemeral bridge network with network aliases ulov / jackett /
//      omp-billing (the exact hostnames the template proxies to). Each stub
//      answers 200 with a marker + the received uri/args, so the test can
//      verify WHICH upstream was reached, that prefix rewrites stripped the
//      /v1/parsers/<name>/ prefix, and that the injected apikey query arrived.
//   2. The proxy container is the OFFICIAL nginx image with the production
//      mounts (infrastructure/docker/nginx/nginx.conf -> /etc/nginx/nginx.conf,
//      templates dir -> /etc/nginx/templates) and JACKETT_API_KEY=dummy-test-key,
//      default CMD - so the image entrypoint renders the templates with
//      envsubst exactly like the compose nginx service does (verified against
//      nginxinc/docker-nginx entrypoint source: entrypoint.d scripts run
//      whenever CMD is nginx, envsubst substitutes ${JACKETT_API_KEY} only;
//      runtime vars like $host/$1 carry no braces and stay untouched).
//      The rendered default.conf (comment-only template) keeps omp.conf the
//      sole server on :80 - the shadowing fix from the post-deploy report is
//      covered by every request below.
//   3. The FULL 31-route table (12 allow + 19 deny) from the removed parser
//      test is driven through the published 127.0.0.1-only port with fetch:
//      allowed -> 200 + stub marker (+ expected post-rewrite uri; Jackett
//      routes also get the apikey-injection check), denied -> 403. Plus 3
//      billing cases and leak sanity (the dummy key must never appear in any
//      non-Jackett-allow response, and denied responses must not leak stub
//      markers).
//   4. Mutation runs: 4 localized edits of the REAL template rendered into a
//      temp templates dir (baseline uses the repo dir): N1 drops the optional
//      `(/torznab/api)?` group from the Ulov allowlist regex; N2 injects an
//      exact-match `location = /v1/parsers/ulov/settings` proxy; N3 replaces
//      the Ulov allowlist proxy_pass with `return 403;`; N4 changes the Ulov
//      catch-all from 403 to 404. Each mutation gets a FRESH proxy container
//      (stubs are reused) and the table MUST fail; a mutation that passes
//      means the guard has a hole and fails this test.
//
// Runtime: ~1-2 min locally (image pull cached after the first run), one
// `docker pull nginx:1.28-alpine` on a cold CI runner. No compose, no app
// services. Cleanup removes every container and the network in `finally`.
//
// Run from anywhere: node tests/architecture/nginx-routing.mjs
// Requirements: docker CLI + daemon, Node >= 18 (fetch).

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NGINX_DIR = join(ROOT, 'infrastructure', 'docker', 'nginx');
const TEMPLATES_DIR = join(NGINX_DIR, 'templates');
const MAIN_CONF = join(NGINX_DIR, 'nginx.conf');
// Same tag as the compose nginx service (infrastructure/docker/docker-compose.yml)
// - the test exercises the image version production actually runs.
const IMAGE = 'nginx:1.28-alpine';
const API_KEY = 'dummy-test-key';

// --- docker helpers -----------------------------------------------------------
async function docker(...args) {
  const { stdout } = await execFileAsync('docker', args, {
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

async function dockerOk(...args) {
  try {
    await docker(...args);
    return true;
  } catch {
    return false;
  }
}

// --- stub upstream config ------------------------------------------------------
// One tiny server block per stub: marker + echoed uri/args so the table can
// assert upstream identity, prefix-stripped rewrite results and query args.
const stubConf = (port, marker) => `server {
    listen ${port};
    default_type text/plain;
    location / {
        return 200 "${marker} uri=$uri args=$args";
    }
}
`;

const STUBS = [
  { name: 'ulov', port: 9117, marker: 'STUB-ULOV' },
  { name: 'jackett', port: 9117, marker: 'STUB-JACKETT' },
  { name: 'omp-billing', port: 8091, marker: 'STUB-BILLING' },
];

// --- route table (verbatim from the removed nginx-parser-allowlist.mjs) --------
// [parser, route AFTER the /v1/parsers/<parser>/ prefix, expected, note]
const CASES = [
  // parser, route, expected, note
  ['ulov', 'health', 'allow', 'anonymous health endpoint'],
  ['ulov', 'api/v1.0/torrents', 'allow', 'JSON search (design 5.1)'],
  ['ulov', 'torznab/api', 'allow', 'Torznab API (Radarr/Sonarr/Prowlarr)'],
  ['ulov', 'api/v2.0/indexers/sonarr/results', 'allow', 'per-tracker JSON search'],
  ['ulov', 'api/v2.0/indexers/sonarr/results/torznab/api', 'allow', 'per-tracker Torznab (optional group)'],
  ['ulov', 'api/v2.0/indexers/tracker.example-2/results', 'allow', 'tracker id with dot/dash ([^/]+)'],
  ['ulov', 'admin/config', 'deny', 'admin surface'],
  ['ulov', 'settings', 'deny', 'Ulov settings'],
  ['ulov', 'cron/x', 'deny', 'cron jobs'],
  ['ulov', 'jsondb/x', 'deny', 'jsondb files'],
  ['ulov', 'dev/x', 'deny', 'dev endpoints'],
  ['ulov', 'UI/x', 'deny', 'UI surface'],
  ['ulov', 'UI/Login', 'deny', 'UI login'],
  ['ulov', 'torznab', 'deny', 'bare torznab is not torznab/api'],
  ['ulov', 'all', 'deny', 'not a Ulov route'],
  ['ulov', 'api/v2.0/indexers/sonarr', 'deny', 'incomplete results route'],
  ['ulov', 'api/v1.0/torrents/extra', 'deny', 'prefix of an allowed route is not enough'],

  ['jackett', 'health', 'allow', 'anonymous health endpoint'],
  ['jackett', 'all', 'allow', 'legacy search endpoint'],
  ['jackett', 'torznab', 'allow', 'legacy Torznab search endpoint'],
  ['jackett', 'api/v2.0/indexers/1/results', 'allow', 'v2.0 search API'],
  ['jackett', 'api/v2.0/indexers/1/results/torznab/api', 'allow', 'per-indexer Torznab (optional group)'],
  ['jackett', 'api/v2.0/indexers/my-indexer/results', 'allow', 'indexer id with dash'],
  ['jackett', 'admin/config', 'deny', 'server config'],
  ['jackett', 'settings', 'deny', 'server settings'],
  ['jackett', 'cron/x', 'deny', 'cron jobs'],
  ['jackett', 'jsondb/x', 'deny', 'jsondb files'],
  ['jackett', 'UI/x', 'deny', 'Jackett UI'],
  ['jackett', 'UI/Login', 'deny', 'Jackett UI login'],
  ['jackett', 'api/v1.0/torrents', 'deny', 'not a Jackett route'],
  ['jackett', 'api/v2.0/indexers/1', 'deny', 'incomplete results route'],
];

// Billing routes are part of the same rendered conf (the parser test never
// covered them because it only parsed the two parser allowlists): prefix
// preserved to omp-billing, admin surface denied.
const BILLING_CASES = [
  ['/v1/billing/anything', 'allow', 'billing prefix preserved (proxy_pass has no URI)'],
  ['/v1/billing/admin', 'deny', 'billing admin exact match'],
  ['/v1/billing/admin/keys', 'deny', 'billing admin prefix'],
];

// Mutation proofs: each is a localized edit of the REAL template; the HTTP
// table re-run on a fresh proxy container MUST fail. Anchors are verified to
// occur exactly once (a stale anchor fails the test loudly).
const MUTATIONS = {
  // N1: drop the optional per-tracker Torznab group from the Ulov allowlist
  // regex -> allowed route .../results/torznab/api falls to the 403 catch-all.
  N1: {
    anchor: 'results(/torznab/api)?|health)$ {',
    replacement: 'results|health)$ {',
  },
  // N2: injected exact-match location outranks the regex + prefix catch-all ->
  // denied route /v1/parsers/ulov/settings gets proxied instead of 403.
  N2: {
    anchor: '    location /v1/parsers/ulov/ {\n        return 403;\n    }',
    replacement:
      '    location = /v1/parsers/ulov/settings {\n        proxy_pass http://ulov:9117;\n    }\n' +
      '    location /v1/parsers/ulov/ {\n        return 403;\n    }',
  },
  // N3: allowlist proxy replaced by an unconditional return -> every allowed
  // Ulov route answers 403 instead of reaching the stub.
  N3: {
    anchor: '        proxy_pass http://ulov:9117;',
    replacement: '        return 403;',
  },
  // N4: catch-all weakened 403 -> 404 -> denied Ulov routes answer 404.
  N4: {
    anchor: '    location /v1/parsers/ulov/ {\n        return 403;\n    }',
    replacement:
      '    location /v1/parsers/ulov/ {\n        return 404;\n    }',
  },
};

// --- table runner ---------------------------------------------------------------
// Drives every case through the published proxy port. Returns failure strings
// (empty = pass). `opts.withQuery` exercises the Jackett query-append path.
async function runTable(baseUrl) {
  const fails = [];
  const get = async (path) => {
    const res = await fetch(`${baseUrl}${path}`);
    return { status: res.status, body: await res.text() };
  };

  for (const [parser, route, expected, note] of CASES) {
    const uri = `/v1/parsers/${parser}/${route}`;
    let res;
    try {
      res = await get(uri);
    } catch (err) {
      fails.push(`${parser} ${uri}: request failed: ${err.message}`);
      continue;
    }
    const marker = parser === 'ulov' ? 'STUB-ULOV' : 'STUB-JACKETT';
    if (expected === 'allow') {
      if (res.status !== 200) {
        fails.push(`${parser} ${uri}: expected 200 (allowed route) got ${res.status} (${note})`);
        continue;
      }
      if (!res.body.includes(marker)) {
        fails.push(`${parser} ${uri}: expected ${marker} stub response, got: ${res.body.slice(0, 120)}`);
        continue;
      }
      // prefix rewrite: the stub must see the path WITHOUT the parser prefix
      const expectedUri = `uri=/${route}`;
      if (!res.body.includes(expectedUri)) {
        fails.push(`${parser} ${uri}: expected rewrite to "${expectedUri}", body: ${res.body.slice(0, 120)}`);
        continue;
      }
      // apikey injection on every allowed Jackett route
      if (parser === 'jackett') {
        const expectedArgs = `args=apikey=${API_KEY}`;
        if (!res.body.includes(expectedArgs)) {
          fails.push(`${parser} ${uri}: expected injected "${expectedArgs}", body: ${res.body.slice(0, 120)}`);
        }
      }
      // leak sanity: the dummy key must not leak outside Jackett responses
      if (parser !== 'jackett' && res.body.includes(API_KEY)) {
        fails.push(`${parser} ${uri}: API key leaked into a non-Jackett response`);
      }
    } else {
      if (res.status !== 403) {
        fails.push(`${parser} ${uri}: expected 403 (denied route) got ${res.status} (${note})`);
      }
      if (res.body.includes(marker) || res.body.includes(API_KEY)) {
        fails.push(`${parser} ${uri}: denied response leaked upstream marker or API key`);
      }
    }
  }

  for (const [uri, expected, note] of BILLING_CASES) {
    let res;
    try {
      res = await get(uri);
    } catch (err) {
      fails.push(`billing ${uri}: request failed: ${err.message}`);
      continue;
    }
    if (expected === 'allow') {
      if (res.status !== 200 || !res.body.includes('STUB-BILLING')) {
        fails.push(`billing ${uri}: expected 200 + STUB-BILLING, got ${res.status}: ${res.body.slice(0, 120)}`);
      } else if (!res.body.includes(`uri=${uri}`)) {
        fails.push(`billing ${uri}: expected prefix preserved (uri=${uri}), body: ${res.body.slice(0, 120)}`);
      }
    } else if (res.status !== 403) {
      fails.push(`billing ${uri}: expected 403 got ${res.status} (${note})`);
    }
  }

  // Jackett query-append: rewrite attaches ?apikey=..., nginx appends the
  // original query string once after it.
  {
    const res = await get('/v1/parsers/jackett/all?query=ubuntu');
    if (res.status !== 200 || !res.body.includes(`apikey=${API_KEY}`) || !res.body.includes('query=ubuntu')) {
      fails.push(
        `jackett query append: expected apikey + query=ubuntu in stub args, got ${res.status}: ${res.body.slice(0, 160)}`,
      );
    }
  }

  return fails;
}

// --- infrastructure ---------------------------------------------------------------
async function ensureImage() {
  try {
    await docker('image', 'inspect', IMAGE);
  } catch {
    console.log(`pulling ${IMAGE} ...`);
    await docker('pull', IMAGE);
  }
}

async function startStub(net, stub, tmpDir) {
  const name = `omprtc-${RUN_ID}-${stub.name}`;
  const confPath = join(tmpDir, `stub-${stub.name}.conf`);
  writeFileSync(confPath, stubConf(stub.port, stub.marker), 'utf8');
  await docker(
    'run', '-d',
    '--name', name,
    '--network', net,
    '--network-alias', stub.name,
    '-v', `${confPath}:/etc/nginx/conf.d/default.conf:ro`,
    IMAGE,
  );
  return name;
}

async function startProxy(net, templatesDir, suffix = '') {
  const name = `omprtc-${RUN_ID}-proxy${suffix}`;
  await docker(
    'run', '-d',
    '--name', name,
    '--network', net,
    '-p', '127.0.0.1::80',
    '-e', `JACKETT_API_KEY=${API_KEY}`,
    '-v', `${MAIN_CONF}:/etc/nginx/nginx.conf:ro`,
    '-v', `${templatesDir}:/etc/nginx/templates:ro`,
    IMAGE,
  );
  return name;
}

async function waitForProxy(proxyName) {
  // The published port is docker-assigned; read it from `docker port`.
  let portOut = '';
  for (let i = 0; i < 20; i += 1) {
    portOut = await dockerOk('port', proxyName, '80')
      ? await docker('port', proxyName, '80')
      : '';
    if (portOut) break;
    await sleep(250);
  }
  const m = portOut.match(/127\.0\.0\.1:(\d+)/);
  if (!m) throw new Error(`cannot determine published port for ${proxyName}: ${portOut}`);
  const baseUrl = `http://127.0.0.1:${m[1]}`;
  // Readiness: any HTTP response means nginx is serving (404 for / is fine).
  // nginx resolves static proxy_pass hostnames at config load and exits on
  // failure - give a too-early start one restart, then report the logs.
  let notRunningStreak = 0;
  let restarted = false;
  for (let i = 0; i < 60; i += 1) {
    const running = (await dockerOk('inspect', '-f', '{{.State.Running}}', proxyName))
      ? (await docker('inspect', '-f', '{{.State.Running}}', proxyName)) === 'true'
      : false;
    if (!running) {
      notRunningStreak += 1;
      if (notRunningStreak >= 4 && !restarted) {
        restarted = true;
        await docker('restart', proxyName);
      } else if (notRunningStreak >= 20) {
        const logs = await dockerOk('logs', proxyName)
          ? await docker('logs', proxyName)
          : '';
        throw new Error(`proxy container ${proxyName} not running; logs:\n${logs}`);
      }
    } else {
      notRunningStreak = 0;
    }
    try {
      await fetch(baseUrl + '/', { signal: AbortSignal.timeout(2000) });
      return baseUrl;
    } catch {
      await sleep(500);
    }
  }
  throw new Error(`proxy ${proxyName} did not become ready within 30s`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- mutation temp templates -----------------------------------------------------
function makeMutatedTemplates(mut) {
  const dir = mkdtempSync(join(tmpdir(), 'omprtc-mut-'));
  cpSync(TEMPLATES_DIR, dir, { recursive: true });
  const templatePath = join(dir, 'omp.conf.template');
  // checkout is CRLF; normalize in memory so anchors are stable (file itself
  // is never modified; envsubst/nginx do not care about line endings)
  const conf = readFileSync(templatePath, 'utf8').replace(/\r\n/g, '\n');
  const count = conf.split(mut.anchor).length - 1;
  if (count !== 1) {
    throw new Error(`mutation anchor found ${count} times (expected exactly 1) - stale anchor: ${JSON.stringify(mut.anchor.slice(0, 60))}`);
  }
  writeFileSync(templatePath, conf.replace(mut.anchor, mut.replacement), 'utf8');
  return dir;
}

// --- main -------------------------------------------------------------------------
const RUN_ID = randomUUID().slice(0, 8);
const containers = [];
const tmpDirs = [];
let net = null;
let exitCode = 0;

try {
  await ensureImage();
  net = `omprtc-${RUN_ID}-net`;
  await docker('network', 'create', net);
  const tmpDir = mkdtempSync(join(tmpdir(), 'omprtc-'));
  tmpDirs.push(tmpDir);

  for (const stub of STUBS) {
    containers.push(await startStub(net, stub, tmpDir));
  }
  // DNS aliases must resolve before the proxy starts (nginx resolves static
  // proxy_pass hostnames at config load and exits on failure).
  for (const stub of STUBS) {
    const out = await dockerOk('run', '--rm', '--network', net, IMAGE, 'getent', 'hosts', stub.name)
      ? await docker('run', '--rm', '--network', net, IMAGE, 'getent', 'hosts', stub.name)
      : '';
    if (!out) throw new Error(`DNS alias ${stub.name} did not resolve on network ${net}`);
  }

  // --- baseline: real repo templates, real entrypoint rendering -----------------
  let proxy = await startProxy(net, TEMPLATES_DIR);
  containers.push(proxy);
  const baseUrl = await waitForProxy(proxy);
  console.log(`proxy up at ${baseUrl} (image ${IMAGE}, key ${API_KEY})`);
  const baselineFails = await runTable(baseUrl);
  if (baselineFails.length === 0) {
    console.log(`OK: baseline routing table passed (${CASES.length} parser routes + ${BILLING_CASES.length} billing routes + jackett query-append)`);
  } else {
    exitCode = 1;
    for (const f of baselineFails) console.error(`FAIL: ${f}`);
    console.error(`baseline routing table FAILED (${baselineFails.length} failure(s))`);
  }

  // --- mutation runs: fresh proxy per mutated templates dir, table MUST fail ---
  for (const [name, mut] of Object.entries(MUTATIONS)) {
    let mutDir = null;
    let mutProxy = null;
    try {
      mutDir = makeMutatedTemplates(mut);
      tmpDirs.push(mutDir);
      mutProxy = await startProxy(net, mutDir, `-${name.toLowerCase()}`);
      containers.push(mutProxy);
      const mutBase = await waitForProxy(mutProxy);
      const fails = await runTable(mutBase);
      if (fails.length > 0) {
        console.log(`OK: mutation ${name}: table correctly failed (${fails.length} failure(s), first: ${fails[0]})`);
      } else {
        exitCode = 1;
        console.error(`FAIL: mutation ${name}: mutated config PASSED the routing table - guard hole`);
      }
    } catch (err) {
      exitCode = 1;
      console.error(`FAIL: mutation ${name}: infrastructure error: ${err.message}`);
    } finally {
      if (mutProxy) {
        await dockerOk('rm', '-f', mutProxy);
        containers.splice(containers.indexOf(mutProxy), 1);
      }
    }
  }
} catch (err) {
  exitCode = 1;
  console.error(`FAIL: ${err.message}`);
} finally {
  for (const c of containers) await dockerOk('rm', '-f', c);
  if (net) await dockerOk('network', 'rm', net);
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
}

if (exitCode === 0) {
  console.log('\nnginx routing regression checks passed (real docker routing + 4 mutation proofs)');
} else {
  console.error('\nnginx routing regression checks FAILED');
  process.exit(1);
}