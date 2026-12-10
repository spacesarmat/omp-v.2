#!/usr/bin/env node
// OMP v.2 - minimal architecture checks (Phase 0 CI).
// No external dependencies. Run from repository root:
//   node tools/ci/architecture-checks.mjs
//
// Checks:
//   1. JSON validity (omp.project.json, examples/*.json and any other .json).
//   2. UTF-8 validity without BOM for all .md and .json files.
//   3. Top-level directories match the declared target schema
//      (docs/knowledge/02-Architecture/Architecture Overview.md).
//   4. ADR integrity: every ADR-NNN listed as approved in the Decision Log
//      has a corresponding file in docs/knowledge/11-ADR/.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target',
  '.gradle', '.cache', 'coverage', '.vite', '.turbo',
]);

const ALLOWED_TOP_DIRS = new Set([
  'apps', 'backend', 'contracts', 'core', 'docs', 'examples',
  'infrastructure', 'modules', 'platform', 'plugins', 'tests', 'tools',
  // test-app: device test harness for the catalog mockup (PR #18);
  // not part of the product runtime, excluded from product structure.
  'test-app',
]);

let failures = 0;

const fail = (msg) => {
  failures += 1;
  console.error(`FAIL: ${msg}`);
};

const ok = (msg) => {
  console.log(`OK: ${msg}`);
};

const rel = (file) => file.slice(ROOT.length + 1).replace(/\\/g, '/');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const allFiles = walk(ROOT);

// --- Check 1: JSON validity -----------------------------------------------
const jsonFiles = allFiles.filter((f) => f.endsWith('.json'));
let jsonChecked = 0;
for (const file of jsonFiles) {
  try {
    JSON.parse(readFileSync(file, 'utf8'));
    jsonChecked += 1;
  } catch (err) {
    fail(`invalid JSON: ${rel(file)} (${err.message})`);
  }
}
ok(`JSON validity: ${jsonChecked}/${jsonFiles.length} file(s) parsed`);

// --- Check 2: UTF-8 without BOM -------------------------------------------
const decoder = new TextDecoder('utf-8', { fatal: true });
let textChecked = 0;
for (const file of allFiles) {
  if (!/\.(md|json)$/i.test(file)) continue;
  const bytes = readFileSync(file);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    fail(`BOM detected: ${rel(file)}`);
    continue;
  }
  try {
    decoder.decode(bytes);
    textChecked += 1;
  } catch {
    fail(`invalid UTF-8: ${rel(file)}`);
  }
}
ok(`UTF-8 without BOM: ${textChecked} .md/.json file(s) checked`);

// --- Check 3: top-level structure -----------------------------------------
let structureOk = true;
for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  if (entry.name.startsWith('.')) continue;
  // Build artifacts and dependency dirs are not structural choices.
  if (SKIP_DIRS.has(entry.name)) continue;
  if (!ALLOWED_TOP_DIRS.has(entry.name)) {
    fail(`unexpected top-level directory: ${entry.name}/`);
    structureOk = false;
  }
}
if (structureOk) ok('top-level structure matches declared schema');

// --- Check 4: ADR integrity ------------------------------------------------
const adrDir = join(ROOT, 'docs', 'knowledge', '11-ADR');
const logPath = join(adrDir, 'Decision Log.md');
if (!existsSync(logPath)) {
  fail('Decision Log.md not found in docs/knowledge/11-ADR/');
} else {
  const lines = readFileSync(logPath, 'utf8').split(/\r?\n/);
  const approved = [];
  let inApproved = false;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      inApproved = line.includes('Утверждено');
      continue;
    }
    if (inApproved) {
      const match = line.match(/^\s*-\s*ADR-(\d{3})/);
      if (match) approved.push(match[1]);
    }
  }
  const adrFileIds = new Set(
    readdirSync(adrDir)
      .filter((f) => /^ADR-\d{3}/.test(f))
      .map((f) => f.match(/^ADR-(\d{3})/)[1]),
  );
  let adrOk = true;
  for (const id of approved) {
    if (!adrFileIds.has(id)) {
      fail(`Decision Log lists ADR-${id} as approved but no file exists in 11-ADR/`);
      adrOk = false;
    }
  }
  if (adrOk) ok(`ADR integrity: all ${approved.length} approved ADR(s) have files`);
}

// --- Summary ---------------------------------------------------------------
if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll architecture checks passed');
