// Codegen for @omp/event-contracts.
// Generates from schemas/event-envelope.schema.json (single source of truth):
//   1. src/generated/event-envelope.d.ts      - TypeScript types
//   2. src/generated/event-envelope.schema.ts - the schema as a TS const
//      (tsc does not copy .json files to dist, so runtime code must not
//      import the JSON directly; this module keeps one source of truth).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..');
const schemaPath = join(packageRoot, 'schemas', 'event-envelope.schema.json');
const outDir = join(packageRoot, 'src', 'generated');

const raw = await readFile(schemaPath, 'utf8');
const schema = JSON.parse(raw);

await mkdir(outDir, { recursive: true });

const banner =
  '/* Generated from schemas/event-envelope.schema.json - DO NOT EDIT. */\n';

const types = await compile(schema, 'EventEnvelope', {
  bannerComment: banner,
});
await writeFile(join(outDir, 'event-envelope.d.ts'), types, 'utf8');

const schemaModule =
  banner +
  `export const eventEnvelopeSchema = ${JSON.stringify(schema, null, 2)};\n`;
await writeFile(join(outDir, 'event-envelope.schema.ts'), schemaModule, 'utf8');

console.log('codegen: event-envelope types + schema module generated');
