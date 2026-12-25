// Ensure the gitignored tmdb-key.local.ts exists (CodeRabbit PR #79: a fresh
// checkout cannot resolve the `./tmdb-key.local` import in tmdb-key.ts).
// Copies the tracked example (EMBEDDED_KEY = undefined, storage stays the
// source) into place; an existing local file is NEVER overwritten (it may
// carry the owner's test-build key). Mirrors the CI step in .github/workflows/
// ci.yml ("Prepare gitignored tmdb key placeholder"), which stays as-is.
import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'src', 'data', 'tmdb-key.local.example.ts');
const dest = join(here, '..', 'src', 'data', 'tmdb-key.local.ts');

if (!existsSync(dest)) {
  copyFileSync(src, dest);
  console.log('[tmdb-key] created tmdb-key.local.ts from example (EMBEDDED_KEY = undefined)');
} else {
  console.log('[tmdb-key] tmdb-key.local.ts already present; left untouched');
}