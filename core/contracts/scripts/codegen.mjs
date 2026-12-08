// Codegen for @omp/module-contracts.
// Generates from schemas/module-manifest.schema.json (single source of truth):
//   1. src/generated/module-manifest.ts        - TypeScript types (a .ts
//      source on purpose: tsc does NOT copy .d.ts files to dist, so types
//      shipped as .d.ts would be unresolvable for package consumers)
//   2. src/generated/module-manifest.schema.ts - the schema as a TS const
//      (tsc does not copy .json files to dist, so runtime code must not
//      import the JSON directly; this module keeps one source of truth).
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..');
const schemaPath = join(packageRoot, 'schemas', 'module-manifest.schema.json');
const outDir = join(packageRoot, 'src', 'generated');

const raw = await readFile(schemaPath, 'utf8');
const schema = JSON.parse(raw);

await mkdir(outDir, { recursive: true });

// Remove the legacy .d.ts artifact (types are now emitted as .ts source).
await unlink(join(outDir, 'module-manifest.d.ts')).catch((err) => {
  if (err.code !== 'ENOENT') throw err;
});

const banner =
  '/* Generated from schemas/module-manifest.schema.json - DO NOT EDIT. */\n';

const types = await compile(schema, 'ModuleManifest', {
  bannerComment: banner,
});
await writeFile(join(outDir, 'module-manifest.ts'), types, 'utf8');

const schemaModule =
  banner +
  `export const moduleManifestSchema = ${JSON.stringify(schema, null, 2)};\n`;
await writeFile(join(outDir, 'module-manifest.schema.ts'), schemaModule, 'utf8');

console.log('codegen: module-manifest types + schema module generated');
