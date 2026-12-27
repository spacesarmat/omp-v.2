#!/usr/bin/env node
// OMP v.2 - regression test: nginx parser allowlist (Greptile finding, PR #87).
//
// WHAT IT GUARDS: infrastructure/docker/nginx/templates/omp.conf.template
// exposes Ulov and Jackett ONLY through an explicit allowlist of regex
// `location ~` paths; everything else under /v1/parsers/<name>/ falls through
// to the prefix catch-all `return 403`. Removing an allowed path from an
// allowlist regex (e.g. the optional `(/torznab/api)?` group or the Ulov JSON
// results route `api/v2.0/indexers/<t>/results`) MUST fail this test.
//
// HOW IT WORKS (no external dependencies, plain `node`, exit codes):
//   1. Read the template and substitute ${JACKETT_API_KEY} with a dummy value
//      (the official nginx image entrypoint runs envsubst over the template at
//      container start; ${...} braced env vars are the only substituted form -
//      nginx runtime vars like $host/$1 have no braces and stay untouched).
//   2. Extract the two `location ~ ^/v1/parsers/<name>/(...)$ {` regex sources
//      verbatim and use them as JS RegExp objects. The patterns only use
//      literals, \. escapes, [^/]+, groups, ?, alternation and anchors - a
//      subset where nginx PCRE and JS regex semantics agree. nginx `~` is
//      case-sensitive, matching JS RegExp without the `i` flag; location regex
//      matches the request PATH only (no query string), which is how the table
//      below is expressed.
//   3. Data-driven table: every listed route must be allowed (regex matches ->
//      proxied) or denied (regex does NOT match -> 403 catch-all).
//   4. Structural check: each parser prefix keeps its `return 403` catch-all.
//
// Run from anywhere: node tests/architecture/nginx-parser-allowlist.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE = join(
  ROOT,
  'infrastructure',
  'docker',
  'nginx',
  'templates',
  'omp.conf.template',
);

let failures = 0;
const fail = (msg) => {
  failures += 1;
  console.error(`FAIL: ${msg}`);
};
const ok = (msg) => console.log(`OK: ${msg}`);

// --- Step 1: read template + envsubst dummy substitution ---------------------
let conf;
try {
  conf = readFileSync(TEMPLATE, 'utf8');
} catch (err) {
  console.error(`FAIL: cannot read ${TEMPLATE}: ${err.message}`);
  process.exit(1);
}
// envsubst substitutes ${JACKETT_API_KEY} - the only braced env var in the
// template. A dummy keeps the test independent of the real key value.
conf = conf.replace(/\$\{JACKETT_API_KEY\}/g, 'TEST_API_KEY');

// --- Step 2: extract the parser allowlist regexes -----------------------------
function extractAllowlist(parser) {
  const sources = [];
  for (const line of conf.split(/\r?\n/)) {
    const m = line.match(/^\s*location ~ (\S+) \{\s*$/);
    if (m && m[1].startsWith(`^/v1/parsers/${parser}/`)) sources.push(m[1]);
  }
  if (sources.length !== 1) {
    fail(
      `expected exactly 1 regex allowlist location for parser "${parser}", found ${sources.length}`,
    );
    return null;
  }
  const src = sources[0];
  if (!src.endsWith('$')) {
    fail(`parser "${parser}" allowlist regex is not end-anchored: ${src}`);
    return null;
  }
  try {
    return new RegExp(src);
  } catch (err) {
    fail(`parser "${parser}" allowlist regex is not a valid regex: ${err.message}`);
    return null;
  }
}

const regexes = {
  ulov: extractAllowlist('ulov'),
  jackett: extractAllowlist('jackett'),
};

// --- Step 3: data-driven route table ------------------------------------------
// route = path AFTER the /v1/parsers/<parser>/ prefix (no query string).
// expected: 'allow' = regex matches (proxied), 'deny' = regex does NOT match
// (falls through to the prefix catch-all 403).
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

let allowedCount = 0;
let deniedCount = 0;
let tableRan = 0;
for (const [parser, route, expected, note] of CASES) {
  const re = regexes[parser];
  if (!re) continue; // extraction already failed; nothing to assert
  tableRan += 1;
  const uri = `/v1/parsers/${parser}/${route}`;
  const matched = re.test(uri);
  const pass = expected === 'allow' ? matched : !matched;
  if (pass) {
    if (expected === 'allow') allowedCount += 1;
    else deniedCount += 1;
  } else {
    fail(
      `${parser} ${uri}: expected ${expected.toUpperCase()} but the allowlist regex ${matched ? 'matched' : 'did not match'} (${note})`,
    );
  }
}
if (tableRan === CASES.length) {
  ok(`route table: ${allowedCount} allowed + ${deniedCount} denied route(s) behave as specified`);
}

// --- Step 4: prefix catch-all must return 403 ----------------------------------
for (const parser of ['ulov', 'jackett']) {
  const catchAll = new RegExp(`location /v1/parsers/${parser}/ \\{\\s*return 403;`);
  if (catchAll.test(conf)) {
    ok(`parser "${parser}": non-allowlisted paths fall through to the 403 catch-all`);
  } else {
    fail(`parser "${parser}": no "location /v1/parsers/${parser}/ { return 403; }" catch-all found`);
  }
}

// --- Summary --------------------------------------------------------------------
if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nnginx parser allowlist regression checks passed');