#!/usr/bin/env node
// OMP v.2 - regression test: nginx parser allowlist (Greptile finding, PR #87;
// hardened per Greptile + CodeRabbit findings on PR #88; hardened per Greptile
// findings on PR #89 - Round 2: nginx location modifiers incl. `^~`, inline
// comments stripped before structural checks, unconditional `return` rejected;
// Round 3 (CodeRabbit, PR #89): backslash escapes honored inside quoted values,
// nested-block-aware allowlist body extraction, ANY `return` argument form
// rejected, quoted location arguments unquoted before prefix matching;
// Round 4 (Greptile + CodeRabbit, PR #89): closing-line directives retained in
// the block body, token-aware comment stripping (comment only at token start,
// quoted state carried across lines), quote-aware brace-depth counting, and
// quoted location arguments with spaces tokenized as one token; built-in
// mutation self-check re-runs the real checks on every proof M1-M13).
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
//   2. Strip comments with a token-aware scanner BEFORE any structural
//      matching: nginx starts a comment only at a token start (a `#` inside an
//      unquoted token, e.g. `add_header X a#b;`, is literal), keeps quoted
//      strings open across newlines (quote state is carried across lines, so a
//      `#` at the start of a line inside an open quote is literal), and
//      backslash escapes the next character inside quotes (CodeRabbit Round 3
//      + Round 4, PR #89). A commented-out `location ... { return 403; }` or a
//      `return 404; # proxy_pass ...` body must NOT satisfy the
//      catch-all/handler checks; Greptile + CodeRabbit PR #88, Greptile PR #89.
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
//      working proxies; CodeRabbit Round 3, PR #89: any `return` argument
//      form prevents forwarding): each allowlist block MUST contain its
//      parser's complete active `proxy_pass <upstream>;` directive (comments
//      stripped first) and NO `return` directive in ANY form (`return 403;`,
//      `return 403 "blocked";`, `return 301 http://...;`, even appended after
//      another directive on the same line) - any return prevents forwarding on
//      every request in the block. The block body retains directives written
//      before the location's own closing brace on the same line (Round 4, PR
//      #89: `return 403; }` must be seen), tracks brace depth quote-aware
//      (braces inside quoted values are argument text, not block delimiters),
//      and stops at the closing brace, discarding anything after it.
//   6. No-extra-location check (CodeRabbit, PR #88): under each parser prefix
//      there must be EXACTLY two location blocks - the allowlist regex and the
//      prefix catch-all. An injected `location = /v1/parsers/<name>/settings
//      { proxy_pass ... }` (exact match outranks regex + prefix) or
//      `location ^~ ... { proxy_pass ... }` (Greptile, PR #89: modifier
//      locations must be recognized, not parsed as paths) would proxy a
//      denied route while the regex table still passes; it MUST fail here.
//      Location arguments are tokenized so a quoted argument containing
//      spaces (`location = "/v1/parsers/<name>/settings x" {`) is captured as
//      ONE token, unquoted, and matched against the prefix (Round 4, PR #89).
//   7. Structural check: each parser prefix keeps its `return 403` catch-all
//      (evaluated on comment-free lines).
//   8. Mutation self-check (Round 4, PR #89): every proof M1-M13 below is a
//      localized mutation of the real template; the real check pipeline is
//      re-run on each mutation in isolation and MUST report at least one
//      failure. A proof that passes means the guard has a hole (regression).
//
// MUTATION PROOFS (each MUST fail the real checks; enforced by step 8):
//   M1: comment out a prefix catch-all (active block replaced by return 404);
//   M2: replace an allowlist `proxy_pass http://<parser>:9117;` with `return 403;`;
//   M3: add `location = /v1/parsers/<name>/settings { proxy_pass ...; }`;
//   M4: add `location ^~ /v1/parsers/<name>/settings { proxy_pass ...; }` (Greptile PR #89);
//   M5: allowlist body `return 404; # proxy_pass http://<parser>:9117;` (Greptile PR #89);
//   M6: allowlist body `add_header X "a\" # b"; return 404;` - escaped quote in a
//       quoted value (CodeRabbit Round 3, PR #89: old stripper truncated at the
//       escaped `\"` and hid the return);
//   M7: allowlist body multi-line `if (...) { ... }` block with `return 404;`
//       AFTER it (CodeRabbit Round 3, PR #89: old body extraction stopped at the
//       nested closing brace and hid the return);
//   M8: allowlist body `return 403 "blocked";` beside the proxy_pass (CodeRabbit
//       Round 3, PR #89: old regex only matched `return <digits>;`);
//   M9: quoted exact location `location = "/v1/parsers/<name>/settings" {
//       proxy_pass ...; }` (CodeRabbit Round 3, PR #89: old check kept the
//       opening quote and missed the prefix);
//   M10: allowlist keeps proxy_pass and ends with `return 403; }` on the
//       closing line (Greptile + CodeRabbit Round 4, PR #89: old body scan
//       dropped the whole closing line and never saw the return);
//   M11a: allowlist body `add_header X a#b; return 404;` - `#` mid-token is
//       literal in nginx (CodeRabbit Round 4, PR #89: old stripper cut the line
//       at the `#` and hid the return);
//   M11b: allowlist body `add_header X "a` + newline + `# b"; return 404;` -
//       quoted string stays open across lines (CodeRabbit Round 4, PR #89: old
//       code blanked the second line as a full-line comment and hid the return);
//   M12: allowlist body `add_header X-Probe "}";` followed by `return 404;` -
//       quoted brace is argument text, not a block delimiter (CodeRabbit Round
//       4, PR #89: old depth counter reached zero early and hid the return);
//   M13: quoted exact location with a space `location =
//       "/v1/parsers/<name>/settings x" { proxy_pass ...; }` (CodeRabbit Round
//       4, PR #89: old token regex stopped at the first whitespace and never
//       recorded the location).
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
// The template is CRLF on this checkout; normalize to LF in memory so the
// line splitting and the multi-line mutation anchors below are consistent
// (the template file itself is never modified).
conf = conf.replace(/\r\n/g, '\n');

// --- Step 2 (helper): token-aware comment stripping ---------------------------
// Greptile + CodeRabbit (PR #88, Greptile PR #89, CodeRabbit Round 4 PR #89):
// commented-out directives must not satisfy structural checks, and no active
// directive may be hidden. nginx lexer rules honored here:
//   - a comment starts only at a token start: a `#` inside an unquoted token
//     (e.g. `add_header X a#b;`) is a literal character;
//   - quoted strings stay open across newlines, so quote state is carried
//     across lines (a `#` at the start of a line inside an open quote is
//     literal, not a full-line comment);
//   - inside quotes a backslash escapes the next character verbatim (an
//     escaped `\"` does NOT close the quoted value, Round 3).
// Full-line comments (`#` at token start on an otherwise empty line) are cut
// like any other comment; the scanner cuts them to end of line too.
function stripComments(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let quote = null; // carried across lines: null | "'" | '"'
  for (const line of lines) {
    let inToken = false; // inside an unquoted token on this line (LF ends tokens)
    let res = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quote) {
        res += ch;
        if (ch === '\\') {
          if (i + 1 < line.length) {
            res += line[i + 1];
            i += 1; // escaped char is verbatim, never a quote terminator
          }
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '#') {
        if (inToken) res += ch; // literal `#` mid-token
        else break; // comment start: cut to end of line
      } else if (ch === ' ' || ch === '\t') {
        res += ch;
        inToken = false;
      } else {
        res += ch;
        if (ch === ';' || ch === '{' || ch === '}') {
          inToken = false;
        } else {
          inToken = true;
          if (ch === "'" || ch === '"') quote = ch;
        }
      }
    }
    out.push(res);
  }
  return out;
}

// --- Steps 2-7: the real check pipeline (also re-run per mutation proof) -----
// Returns { fails: string[], oks: string[] }. Pure function of the conf text
// so the mutation self-check (step 8) can run it on mutated copies.
function runChecks(text) {
  const fails = [];
  const oks = [];
  const fail = (msg) => fails.push(msg);
  const ok = (msg) => oks.push(msg);

  // envsubst substitutes ${JACKETT_API_KEY} - the only braced env var in the
  // template. A dummy keeps the test independent of the real key value.
  const conf = text.replace(/\$\{JACKETT_API_KEY\}/g, 'TEST_API_KEY');

  const codeLines = stripComments(conf);
  const code = codeLines.join('\n');

  // --- Step 3: extract the parser allowlist regexes ---------------------------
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
    // Block body: lines after the location line up to (excluding) the location's
    // OWN closing brace - used by the handler check (step 5). Brace depth is
    // tracked quote-aware (CodeRabbit Round 4, PR #89: a brace inside a quoted
    // value is argument text, not a block delimiter), so a nested block's
    // closing brace does not truncate the body (Round 3) and a quoted `}` does
    // not end the body early. Directives written before the location's own
    // closing brace on the same line are RETAINED (Round 4, PR #89: e.g.
    // `return 403; }` must be seen); text after that brace is discarded and
    // extraction stops. The scan operates on comment-free lines (step 2).
    let depth = 1; // the location's own `{` was on the header line
    let quote = null;
    const body = [];
    for (let i = idx + 1; i < codeLines.length; i += 1) {
      const line = codeLines[i];
      let retain = '';
      let closed = false;
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j];
        if (quote) {
          retain += ch;
          if (ch === '\\') {
            if (j + 1 < line.length) {
              retain += line[j + 1];
              j += 1;
            }
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          retain += ch;
        } else if (ch === '{') {
          depth += 1;
          retain += ch;
        } else if (ch === '}') {
          depth -= 1;
          if (depth <= 0) {
            closed = true; // stop here; discard everything after this brace
            break;
          }
          retain += ch;
        } else {
          retain += ch;
        }
      }
      if (retain) body.push(retain);
      if (closed) break;
    }
    return { re, src, idx, body: body.join('\n') };
  }

  const allowlists = {};
  for (const parser of Object.keys(PARSERS)) {
    allowlists[parser] = extractAllowlist(parser);
  }

  // --- Step 4: data-driven route table ----------------------------------------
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
  // COMPLETE active `proxy_pass <upstream>;` directive and NO `return` directive
  // in ANY argument form (CodeRabbit Round 3, PR #89): `return <code>;`,
  // `return <code> "<text>";` and `return <code> <URL>;` all terminate request
  // processing before forwarding - nginx executes them unconditionally. Any
  // occurrence of the word `return` on an active line counts (including one
  // appended after another directive on the same line), so the check can only
  // over-detect (fail loudly on odd configs), never false-pass. Greptile PR #89:
  // `return 404; # proxy_pass ...` must not pass; inline comments are already
  // stripped in step 2, so commented text cannot satisfy the proxy check.
  for (const [parser, upstream] of Object.entries(PARSERS)) {
    const entry = allowlists[parser];
    if (!entry) continue; // extraction already failed; reported in step 3
    const proxyRe = new RegExp(`^\\s*proxy_pass\\s+${upstream.replace(/\./g, '\\.')}\\s*;`, 'm');
    const hasProxy = proxyRe.test(entry.body);
    const hasReturn = /\breturn\b/.test(entry.body);
    if (hasProxy && !hasReturn) {
      ok(`parser "${parser}": allowlist block proxies to ${upstream} (no unconditional return)`);
    } else {
      fail(
        `parser "${parser}": allowlist block must contain an active "proxy_pass ${upstream};" directive ` +
          `and no "return" directive in any form ` +
          `(proxy_pass found: ${hasProxy}, return found: ${hasReturn})`,
      );
    }
  }

  // --- Step 6: no extra location blocks under the parser prefixes ---------------
  // An injected `location = /v1/parsers/<name>/settings { proxy_pass ... }`
  // (exact match outranks regex + prefix locations) or `location ^~ ...`
  // (Greptile, PR #89: prefix modifier, also outranks regex locations) would
  // proxy a denied route while the regex table still passes. Under each parser
  // prefix there must be EXACTLY two location blocks: the allowlist regex and
  // the prefix catch-all. All nginx location modifiers (=, ^~, ~, ~*, and the
  // non-standard !~ variants) are recognized so none can hide as a "path".
  // The argument is tokenized so a quoted argument - including one containing
  // spaces, `location = "/v1/parsers/<name>/settings x" {` - is captured as ONE
  // token (CodeRabbit Round 4, PR #89), then unquoted before prefix matching.
  const LOCATION_RE = /^\s*location\s+(?:(=|\^~|~\*?|!~\*?)\s+)?("[^"]*"|'[^']*'|\S+)/;
  // nginx strips surrounding single/double quotes from a location argument;
  // backslash escapes inside the quotes are honored verbatim (Round 3).
  const unquoteLocationArg = (tok) => {
    if (tok[0] !== '"' && tok[0] !== "'") return tok;
    const q = tok[0];
    let out = '';
    for (let i = 1; i < tok.length; i += 1) {
      const ch = tok[i];
      if (ch === '\\' && i + 1 < tok.length) {
        out += tok[i + 1];
        i += 1;
      } else if (ch === q) {
        break; // closing quote: rest of the token is not part of the value
      } else {
        out += ch;
      }
    }
    return out;
  };
  for (const parser of Object.keys(PARSERS)) {
    const entry = allowlists[parser];
    if (!entry) continue; // extraction already failed; reported in step 3
    const prefix = `/v1/parsers/${parser}/`;
    const locations = [];
    codeLines.forEach((line, idx) => {
      const m = line.match(LOCATION_RE);
      if (!m) return;
      // anchored regexes start with ^; strip it so prefix matching is uniform
      const arg = unquoteLocationArg(m[2]);
      const path = arg.replace(/^\^/, '');
      if (path.startsWith(prefix)) {
        locations.push({ idx, modifier: m[1] ?? '', path: arg });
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

  return { fails, oks };
}

// --- Run the real checks on the real template ----------------------------------
const main = runChecks(conf);
main.fails.forEach(fail);
main.oks.forEach(ok);

// --- Step 8: mutation self-check (Round 4, PR #89) ------------------------------
// Every proof below is a localized mutation of the real template. The real
// check pipeline is re-run on each mutated copy in isolation; a proof is
// accepted ONLY if it produces at least one failure. A proof that passes means
// the guard has a hole - this is a regression and MUST fail the test.
const ULOV_PROXY = '        proxy_pass http://ulov:9117;\n    }';
const mutate = {
  // M1: catch-all returns 404 instead of 403 (commented-out semantics)
  M1: (t) =>
    t.replace(
      'location /v1/parsers/ulov/ {\n        return 403;\n    }',
      'location /v1/parsers/ulov/ {\n        return 404;\n    }',
    ),
  // M2: allowlist proxy replaced by a return
  M2: (t) => t.replace('        proxy_pass http://ulov:9117;', '        return 403;'),
  // M3: injected exact-match location under the prefix
  M3: (t) =>
    t.replace(
      ULOV_PROXY,
      ULOV_PROXY +
        '\n    location = /v1/parsers/ulov/settings {\n        proxy_pass http://ulov:9000;\n    }',
    ),
  // M4: injected modifier location under the prefix
  M4: (t) =>
    t.replace(
      ULOV_PROXY,
      ULOV_PROXY + '\n    location ^~ /v1/parsers/ulov/settings { proxy_pass http://ulov:9000; }',
    ),
  // M5: return hiding a commented proxy_pass
  M5: (t) =>
    t.replace(
      '        proxy_pass http://ulov:9117;',
      '        return 404; # proxy_pass http://ulov:9117;',
    ),
  // M6: escaped quote inside a quoted value hides a return
  M6: (t) =>
    t.replace(
      '        proxy_pass http://ulov:9117;',
      '        add_header X "a\\" # b"; return 404;',
    ),
  // M7: multi-line if block with a return after it
  M7: (t) =>
    t.replace(
      '        proxy_pass http://ulov:9117;',
      '        if ($request_uri ~ /x) {\n            return 404;\n        }\n        return 405;',
    ),
  // M8: return with a quoted argument beside the proxy_pass
  M8: (t) =>
    t.replace(
      '        proxy_pass http://ulov:9117;',
      '        proxy_pass http://ulov:9117; return 403 "blocked";',
    ),
  // M9: quoted exact location (no space) under the prefix
  M9: (t) =>
    t.replace(
      ULOV_PROXY,
      ULOV_PROXY + '\n    location = "/v1/parsers/ulov/settings" { proxy_pass http://ulov:9000; }',
    ),
  // M10: directive on the closing line (Round 4: old body scan dropped it)
  M10: (t) =>
    t.replace(ULOV_PROXY, '        proxy_pass http://ulov:9117;\n        return 403; }'),
  // M11a: `#` mid-token is literal in nginx (Round 4: old stripper cut the line)
  M11a: (t) =>
    t.replace(
      '        proxy_pass http://ulov:9117;',
      '        proxy_pass http://ulov:9117; add_header X a#b; return 404;',
    ),
  // M11b: quoted string open across lines hides a return (Round 4: old code
  // blanked the continuation line as a full-line comment)
  M11b: (t) =>
    t.replace(
      '        proxy_pass http://ulov:9117;',
      '        proxy_pass http://ulov:9117; add_header X "a\n        # b"; return 404;',
    ),
  // M12: quoted brace is argument text, not a block delimiter (Round 4: old
  // depth counter reached zero early and hid the return)
  M12: (t) =>
    t.replace(
      ULOV_PROXY,
      '        proxy_pass http://ulov:9117;\n        add_header X-Probe "}";\n        return 404;\n    }',
    ),
  // M13: quoted exact location WITH a space (Round 4: old token regex stopped
  // at the first whitespace and never recorded the location)
  M13: (t) =>
    t.replace(
      ULOV_PROXY,
      ULOV_PROXY + '\n    location = "/v1/parsers/ulov/settings x" { proxy_pass http://ulov:9000; }',
    ),
};

for (const [name, apply] of Object.entries(mutate)) {
  const mutated = apply(conf);
  if (mutated === conf) {
    fail(`mutation proof ${name}: anchor not found in template - proof is stale`);
    continue;
  }
  const res = runChecks(mutated);
  if (res.fails.length > 0) {
    ok(`mutation proof ${name}: correctly rejected (${res.fails.length} failure(s))`);
  } else {
    fail(`mutation proof ${name}: the mutated template PASSED the checks - guard hole`);
  }
}

// --- Summary --------------------------------------------------------------------
if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nnginx parser allowlist regression checks passed');