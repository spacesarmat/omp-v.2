/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Chromium 53 API guard (webOS 4.0 is the TV baseline — hard requirement).
// esbuild `target: 'chrome53'` transpiles SYNTAX only; runtime APIs added
// after Chromium 53 stay missing and crash on device (Promise.finally in
// engine.ts was exactly this bug — Greptile PR #73). This guard scans all
// shipped TypeScript for known post-53 API tokens. APIs already covered by
// src/polyfills.ts (Object.entries/values, padStart/padEnd, queueMicrotask
// — Preact 11 schedules every re-render through it; the real TV died on the
// first setState, live finding 2026-12-24 — and globalThis) are NOT listed:
// they are safe anywhere in shipped code.
// Scan set: the TypeScript trees that ship to the device (client + the
// workspace modules the client imports), production files only
// (*.test.ts / *.testutil.ts / *.d.ts run on modern Node and never ship).
const TOKENS: Array<{ name: string; re: RegExp; bad: string; good: string }> = [
  {
    name: 'Promise.finally (Chrome 63+)',
    re: /\.finally\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'p.finally(() => {}); p.finally<unknown>(() => {});',
    good: 'p.then(onOk, onErr);',
  },
  {
    name: 'Promise.allSettled (Chrome 76+)',
    re: /allSettled\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'Promise.allSettled(tasks); Promise.allSettled<Result>(tasks);',
    good: 'Promise.all(tasks);',
  },
  {
    name: 'Promise.any (Chrome 85+)',
    re: /Promise\.any\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'Promise.any(tasks); Promise.any<T>(tasks);',
    good: 'Promise.race(tasks);',
  },
  {
    name: 'Array.flat/flatMap (Chrome 69+)',
    re: /\.flat(?:Map)?\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'rows.flat(); items.flatMap(f); items.flatMap<F>(f);',
    good: 'items.reduce((a, x) => a.concat(f(x)), []);',
  },
  {
    name: 'String.replaceAll (Chrome 85+)',
    re: /\.replaceAll\s*(?:<[^(]*?>)?\s*\(/,
    bad: 's.replaceAll("a", "b"); s.replaceAll<R>("a", "b");',
    good: 's.replace(/a/g, "b");',
  },
  {
    name: 'String.trimStart (Chrome 66+)',
    re: /\.trimStart\s*\(/,
    bad: 's.trimStart(); s.trimStart ();',
    good: 's.replace(/^\\s+/, "");',
  },
  {
    name: 'String.trimEnd (Chrome 66+)',
    re: /\.trimEnd\s*\(/,
    bad: 's.trimEnd(); s.trimEnd ();',
    good: 's.replace(/\\s+$/, "");',
  },
  {
    name: 'Object.fromEntries (Chrome 73+)',
    re: /Object\.fromEntries\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'Object.fromEntries(pairs); Object.fromEntries<Map<string, number>>(pairs);',
    good: 'pairs.reduce((a, [k, v]) => { a[k] = v; return a; }, {});',
  },
  {
    name: 'structuredClone (Chrome 98+)',
    re: /structuredClone\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'structuredClone(obj); structuredClone<T>(obj);',
    good: 'JSON.parse(JSON.stringify(obj));',
  },
  {
    // Live TV finding (ADR-033 slice task 5): the module's source-id default
    // used it; store.ts now has a C53-safe fallbackSourceId.
    name: 'crypto.randomUUID (Chrome 92+)',
    re: /randomUUID\s*\(/,
    bad: 'crypto.randomUUID(); globalThis.crypto.randomUUID();',
    good: 'Math.random().toString(36);',
  },
  {
    name: 'Array.prototype.at (Chrome 92+)',
    re: /\.at\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'list.at(-1); list.at<T>(-1);',
    good: 'list[list.length - 1];',
  },
  {
    name: 'Array.findLast/findLastIndex (Chrome 97+)',
    re: /\.findLast(?:Index)?\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'list.findLast(f); list.findLastIndex(f); list.findLast<T>(f);',
    good: 'list.filter(f).pop();',
  },
  {
    name: 'Object.hasOwn (Chrome 93+)',
    re: /Object\.hasOwn\s*(?:<[^(]*?>)?\s*\(/,
    bad: 'Object.hasOwn(obj, "k"); Object.hasOwn<Obj>(obj, "k");',
    good: 'Object.prototype.hasOwnProperty.call(obj, "k");',
  },
  {
    name: 'AbortController (Chrome 66+)',
    re: /\bAbortController\b/,
    bad: 'new AbortController();',
    good: 'XMLHttpRequest abort();',
  },
  {
    name: 'BroadcastChannel (Chrome 54+)',
    re: /\bBroadcastChannel\b/,
    bad: 'new BroadcastChannel("omp");',
    good: 'storage events;',
  },
  {
    name: 'navigator.locks / Web Locks (Chrome 69+)',
    re: /navigator\.locks/,
    bad: 'navigator.locks.request("n", cb);',
    good: 'manual coordination;',
  },
  {
    name: 'ResizeObserver (Chrome 64+)',
    re: /\bResizeObserver\b/,
    bad: 'new ResizeObserver(cb);',
    good: 'window resize event;',
  },
  // queueMicrotask (Chrome 71+) intentionally NOT listed: src/polyfills.ts
  // installs it (Preact 11 schedules every re-render through it; the real
  // webOS 4.0 TV died on the first setState — live finding 2026-12-24).
  // Same rule as Object.entries/padStart above.
];

export function findChromium53ApiViolations(text: string): string[] {
  const found: string[] = [];
  for (const t of TOKENS) {
    if (t.re.test(text)) {
      found.push(t.name);
    }
  }
  return found;
}

function productionFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      productionFiles(p, acc);
    } else if (
      (p.endsWith('.ts') || p.endsWith('.tsx')) &&
      !p.endsWith('.test.ts') &&
      !p.endsWith('.test.tsx') &&
      !p.endsWith('.testutil.ts') &&
      !p.endsWith('.d.ts')
    ) {
      acc.push(p);
    }
  }
  return acc;
}

describe('chromium53 api guard', () => {
  it('token list is complete: every token matches its fixture (non-vacuous)', () => {
    for (const t of TOKENS) {
      expect(findChromium53ApiViolations(t.bad), t.name).toContain(t.name);
      expect(findChromium53ApiViolations(t.good), t.name).toEqual([]);
    }
  });

  it('call patterns survive type arguments and whitespace before the paren', () => {
    // Greptile PR #74: valid TS calls like Promise.allSettled<Result>(tasks)
    // or items.flatMap<F>(f) (and whitespace before "(") must NOT bypass
    // the guard. Nested generic arguments are out of scope (one level is
    // the realistic shape; this is defense-in-depth, not a parser).
    const bypassers: Array<[string, string]> = [
      ['p.finally<unknown>(() => {});', 'Promise.finally (Chrome 63+)'],
      ['Promise.allSettled<Result>(tasks);', 'Promise.allSettled (Chrome 76+)'],
      ['Promise.any<T>(tasks);', 'Promise.any (Chrome 85+)'],
      ['items.flatMap<F>(f);', 'Array.flat/flatMap (Chrome 69+)'],
      ['s.replaceAll<R>("a", "b");', 'String.replaceAll (Chrome 85+)'],
      ['s.trimStart ();', 'String.trimStart (Chrome 66+)'],
      ['s.trimEnd ();', 'String.trimEnd (Chrome 66+)'],
      ['Object.fromEntries<Map<string, number>>(pairs);', 'Object.fromEntries (Chrome 73+)'],
      ['structuredClone<T>(obj);', 'structuredClone (Chrome 98+)'],
      ['list.at<T>(-1);', 'Array.prototype.at (Chrome 92+)'],
      ['list.findLast<T>(f);', 'Array.findLast/findLastIndex (Chrome 97+)'],
      ['Object.hasOwn<Obj>(obj, "k");', 'Object.hasOwn (Chrome 93+)'],
    ];
    for (const [code, name] of bypassers) {
      expect(findChromium53ApiViolations(code), code).toContain(name);
    }
  });

  it('scans all shipped production files and finds zero violations', () => {
    // cwd is apps/client (vitest project root); the repo root is two up.
    const root = join(process.cwd(), '..', '..');
    const trees = [
      join(root, 'apps', 'client', 'src'),
      join(root, 'modules', 'userdata', 'src'),
      join(root, 'modules', 'userdata-transport', 'src'),
      // @omp/torrserver ships to the device through the client dependency
      // (ADR-033 slice, task 2): its runtime APIs must honor the C53
      // baseline too (structuredClone/AbortController live findings).
      join(root, 'modules', 'torrserver', 'src'),
    ];
    const files = trees.map((t) => productionFiles(t)).flat();
    // Sanity: the scan set is non-trivial (client alone has 20+ files).
    expect(files.length).toBeGreaterThan(30);
    for (const f of files) {
      const violations = findChromium53ApiViolations(readFileSync(f, 'utf8'));
      expect(violations, `${f}: ${violations.join(', ')}`).toEqual([]);
    }
  });
});
