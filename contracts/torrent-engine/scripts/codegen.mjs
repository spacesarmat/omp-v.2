// Codegen for @omp/torrent-engine-contracts.
// Generates from schemas/torrent-engine.schema.json (single source of truth):
//   1. src/generated/torrent-engine.ts         - TypeScript types (a .ts
//      source on purpose: tsc does NOT copy .d.ts files to dist, so types
//      shipped as .d.ts would be unresolvable for package consumers)
//   2. src/generated/torrent-engine.schema.ts  - the schema as a TS const
//      (tsc does not copy .json files to dist, so runtime code must not
//      import the JSON directly; this module keeps one source of truth).
// The root schema is a model registry: its properties reference every model
// in $defs, which makes json-schema-to-typescript emit each model interface
// (verified against json-schema-to-typescript 15.0.4 on 2026-12-11: per-def
// `$ref` roots and unreferenced $defs are NOT emitted by this version).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..');
const schemaPath = join(packageRoot, 'schemas', 'torrent-engine.schema.json');
const outDir = join(packageRoot, 'src', 'generated');

const raw = await readFile(schemaPath, 'utf8');
const schema = JSON.parse(raw);

await mkdir(outDir, { recursive: true });

const banner =
  '/* Generated from schemas/torrent-engine.schema.json - DO NOT EDIT. */\n';

const types = await compile(schema, 'TorrentEngineModels', {
  bannerComment: banner,
});
await writeFile(join(outDir, 'torrent-engine.ts'), types, 'utf8');

const schemaModule =
  banner +
  `export const torrentEngineSchema = ${JSON.stringify(schema, null, 2)};\n`;
await writeFile(join(outDir, 'torrent-engine.schema.ts'), schemaModule, 'utf8');

console.log('codegen: torrent-engine types + schema module generated');