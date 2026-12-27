#!/usr/bin/env node
// OMP v.2 - regression test: nginx parser allowlist (Greptile finding, PR #87;
// hardened per Greptile + CodeRabbit findings on PR #88; hardened per Greptile
// findings on PR #89 - Round 2: nginx location modifiers incl. `^~`, inline
// comments stripped before structural checks, unconditional `return` rejected).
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
//   2. Strip comments before any structural matching: full-line comments
//      (`^\s*#`) and inline `#...` comments (to end of line, honoring quotes -
//      a commented-out `location ... { return 403; }` or a
//      `return 404; # proxy_pass ...` body must NOT satisfy the
//      catch-all/handler checks; Greptile + CodeRabbit PR #88, Greptile PR #89).
//   3. Extract the two `location ~ ^/v1/parsers/<name>/(...)$ {` regex sources
//      verbatim and use them as JS RegExp objects. The patterns only use
//      literals, \. escapes, [^/]+, groups, ?, alternation and anchors - a
//      subset where nginx PCRE and JS regex semantics agree. nginx `~` is
//      case-sensitive, matching JS RegExp without the `i` flag; location regex
//      matches the request PATH only (no query string), which is how the table
//      below is expressed.
//   4. Data-driven table: every listed route must be allowed (regex matches ->
//      proxied) or denied (regex does NOT match -> 403 catch-all).
//   5. Handler check (CodeRabbit, PR #88: regex membership alone does not
//      establish routing; Greptile, PR #89: comments must not count as
//      working proxies): each allowlist block MUST contain its parser's
//      complete active `proxy_pass <upstream>;` directive (inline comments
//      stripped first) and NO unconditional `return <code>;` directive -
//      any return prevents forwarding on every request in the block.
//   6. No-extra-location check (CodeRabbit, PR #88): under each parser prefix
//      there must be EXACTLY two location blocks - the allowlist regex and the
//      prefix catch-all. An injected `location = /v1/parsers/<name>/settings
//      { proxy_pass ... }` (exact match outranks regex + prefix) or
//      `location ^~ ... { proxy_pass ... }` (Greptile, PR #89: modifier
//      locations must be recognized, not parsed as paths) would proxy a
//      denied route while the regex table still passes; it MUST fail here.
//   7. Structural check: each parser prefix keeps its `return 403` catch-all
//      (evaluated on comment-free lines).
//
// MUTATION PROOFS (each MUST fail this test; verified 2026-12-27):
//   M1: comment out a prefix catch-all (active block replaced by return 404);
//   M2: replace an allowlist `proxy_pass http://<parser>:9117;` with `return 403;`;
//   M3: add `location = /v1/parsers/<name>/settings { proxy_pass ...; }`;
//   M4: add `location ^~ /v1/parsers/<name>/settings { proxy_pass ...; }` (Greptile PR #89);
//   M5: allowlist body `return 404; # proxy_pass http://<parser>:9117;` (Greptile PR #89).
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
const PARSERS = {
  ulov: 'http://ulov:9117',
  jackett: 'http://jackett:9117',
};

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

// --- Step 2: strip comments ----------------------------------------------------
// Greptile + CodeRabbit (PR #88, Greptile PR #89): commented-out directives
// must not satisfy structural checks. Full-line comments become empty lines
// (positions preserved; `\s*` gaps between directives still match across
// lines). Inline `#...` comments are cut to end of line, honoring single/
// double quotes so a `#` inside a quoted string stays literal (this template
// has no quoted `#` on relevant lines, so quote tracking is a conservative
// guard only, not load-bearing here).
function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}
const codeLines = conf
  .split(/\r?\n/)
  .map((line) => (/^\s*#/.test(line) ? '' : stripInlineComment(line)));
const code = codeLines.join('\n');

// --- Step 3: extract the parser allowlist regexes -----------------------------
function extractAllowlist(parser) {
  const sources = [];
  codeLines.forEach((line, idx) => {
    const m = line.match(/^\s*location ~ (\S+) \{\s*$/);
    if (m && m[1].startsWith(`^/v1/parsers/${parser}/`)) sources.push({ src: m[1], idx });
  });
  if (sources.length !== 1) {
    fail(
      `expected exactly 1 regex allowlist location for parser "${parser}", found ${sources.length}`,
    );
    return null;
  }
  const { src, idx } = sources[0];
  if (!src.endsWith('$')) {
    fail(`parser "${parser}" allowlist regex is not end-anchored: ${src}`);
    return null;
  }
  let re;
  try {
    re = new RegExp(src);
  } catch (err) {
    fail(`parser "${parser}" allowlist regex is not a valid regex: ${err.message}`);
    return null;
  }
  // Block body: lines after the location line up to (excluding) the first
  // line that is just a closing brace - used by the handler check (step 5).
  const body = [];
  for (let i = idx + 1; i < codeLines.length; i += 1) {
    if (codeLines[i].trim() === '}') break;
    body.push(codeLines[i]);
  }
  return { re, src, idx, body: body.join('\n') };
}

const allowlists = {};
for (const parser of Object.keys(PARSERS)) {
  allowlists[parser] = extractAllowlist(parser);
}

// --- Step 4: data-driven route table ------------------------------------------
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
  const entry = allowlists[parser];
  if (!entry) continue; // extraction already failed; nothing to assert
  tableRan += 1;
  const uri = `/v1/parsers/${parser}/${route}`;
  const matched = entry.re.test(uri);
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

// --- Step 5: allowlist blocks must actually proxy (CodeRabbit PR #88, Greptile PR #89) ---
// Regex membership alone does not establish routing: the block could deny or
// bypass. Each allowlist block (comment-free lines) must contain its parser's
// COMPLETE active `proxy_pass <upstream>;` directive and NO unconditional
// `return <code>;` directive - any return in a location block is executed
// unconditionally and prevents forwarding (Greptile PR #89: `return 404;
// # proxy_pass ...` must not pass; inline comments are already stripped in
// step 2, so commented text cannot satisfy the proxy check).
for (const [parser, upstream] of Object.entries(PARSERS)) {
  const entry = allowlists[parser];
  if (!entry) continue; // extraction already failed; reported in step 3
  const proxyRe = new RegExp(`^\\s*proxy_pass\\s+${upstream.replace(/\./g, '\\.')}\\s*;`, 'm');
  const hasProxy = proxyRe.test(entry.body);
  const hasReturn = /\breturn\s+\d+\s*;/.test(entry.body);
  if (hasProxy && !hasReturn) {
    ok(`parser "${parser}": allowlist block proxies to ${upstream} (no unconditional return)`);
  } else {
    fail(
      `parser "${parser}": allowlist block must contain an active "proxy_pass ${upstream};" directive ` +
        `and no unconditional "return <code>;" directive ` +
        `(proxy_pass found: ${hasProxy}, return found: ${hasReturn})`,
    );
  }
}

// --- Step 6: no extra location blocks under the parser prefixes ---------------
// An injected `location = /v1/parsers/<name>/settings { proxy_pass ... }`
// (exact match outranks regex + prefix locations) or `location ^~ ...`
// (Greptile PR #89: prefix modifier, also outranks regex locations) would
// proxy a denied route while the regex table still passes. Under each parser
// prefix there must be EXACTLY two location blocks: the allowlist regex and
// the prefix catch-all. All nginx location modifiers (=, ^~, ~, ~*, and the
// non-standard !~ variants) are recognized so none can hide as a "path".
const LOCATION_LINE = /^\s*location\s+(?:(=|\^~|~\*?|!~\*?)\s+)?(\S+)/;
for (const parser of Object.keys(PARSERS)) {
  const entry = allowlists[parser];
  if (!entry) continue; // extraction already failed; reported in step 3
  const prefix = `/v1/parsers/${parser}/`;
  const locations = [];
  codeLines.forEach((line, idx) => {
    const m = line.match(LOCATION_LINE);
    if (!m) return;
    // anchored regexes start with ^; strip it so prefix matching is uniform
    const path = m[2].replace(/^\^/, '');
    if (path.startsWith(prefix)) {
      locations.push({ idx, modifier: m[1] ?? '', path: m[2] });
    }
  });
  const catchAlls = locations.filter(
    (loc) => loc.modifier === '' && loc.path === prefix,
  );
  const extra = locations.filter(
    (loc) => loc.idx !== entry.idx && !(loc.modifier === '' && loc.path === prefix),
  );
  if (extra.length === 0 && catchAlls.length === 1) {
    ok(
      `parser "${parser}": exactly allowlist + catch-all under ${prefix} (no overriding locations)`,
    );
  } else {
    if (extra.length > 0) {
      fail(
        `parser "${parser}": unexpected extra location block(s) under ${prefix}: ` +
          extra
            .map((loc) => `line ${loc.idx + 1}: location ${loc.modifier} ${loc.path}`.trim())
            .join('; '),
      );
    }
    if (catchAlls.length !== 1) {
      fail(
        `parser "${parser}": expected exactly 1 prefix catch-all "location ${prefix} {", found ${catchAlls.length}`,
      );
    }
  }
}

// --- Step 7: prefix catch-all must return 403 (comment-free lines) ------------
for (const parser of Object.keys(PARSERS)) {
  const catchAll = new RegExp(`location /v1/parsers/${parser}/ \\{\\s*return 403;`);
  if (catchAll.test(code)) {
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