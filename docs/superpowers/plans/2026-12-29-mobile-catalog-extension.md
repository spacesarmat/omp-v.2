# Mobile catalog extension implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Functional extension of the mobile catalog: person card, embedded trailer, similar row, local favorites on «Моё», AuthModal retry for handoff `auth_failed`.

**Architecture:** Mobile-only additions over existing seams: `mapChip`/`client.get` for TMDB mapping (core untouched), WatchSheet geometry reused for TrailerSheet, AuthModal + `saveCredentialsAndRetry` rendered inside CatalogDetailScreen (retry-in-place), favorites = AsyncStorage records with a subscribe seam for the «Моё» tab, single detail-overlay chip stack owned by CatalogScreen.

**Tech Stack:** React Native 0.89 (Hermes, new architecture), TypeScript, vitest; new dep `react-native-webview@17.2.0`.

**Spec:** `docs/superpowers/specs/2026-12-29-mobile-catalog-extension-design.md`

## Global Constraints

- UTF-8 + existing line endings per file; LF kept; tokens-only (`ui/tokens.ts`), sanctioned rgba exceptions documented in code.
- Fixed RU strings only (screen convention); ADR-023 hygiene: upstream messages never shown.
- Contracts untouched: `parsersSearch.ts`, `detailWatch.ts` (except additive exports), `torrentHandoff.ts`, `apps/client` core.
- Tests: vitest green mandatory (unit on pure logic); tsc/eslint green; device smoke S21 for UI.
- No git commit/push without owner permission (senior commits per wave).
- One subagent at a time; senior verifies diffs + tests before commit.

## Review Focus

1. Favorites render with no TMDB key / offline — «Моё» must paint from local records only (test in T1: records survive without network; T5 test: render path uses records, not fetch).
2. Detail without videos — «Трейлер» button hidden, no crash (T3/T4 test: mapDetailInfo trailerKey null when no YouTube Trailer).
3. auth_failed with WRONG credentials — error inside AuthModal, zero dispatches; correct credentials — exactly ONE retry handoff (T4 test: retry invocation count).
4. Person with null profile_path / empty movie_credits — placeholders, no crash (T2 test).
5. Back/stack: sheet closes first, then pop one detail level, then person, then catalog (T5 test: pop order helper).

---

### Task 1: Favorites store (local records + subscribe)

**Files:**
- Create: `apps/mobile/src/services/favorites.ts`
- Test: `apps/mobile/src/services/favorites.test.ts`

**Interfaces:**
- Produces: `FavoriteRecord { key; kind: MediaKind; id: number; title: string; poster: string | null; year: string; rating: string }`; `initFavorites(storage: StorageLike)`; `getFavorites(): FavoriteRecord[]`; `toggleFavorite(record: FavoriteRecord): void` (add if key absent, remove if present); `subscribeFavorites(cb: () => void): () => void`; `STORAGE_KEY = 'omp.favorites.v1'`.

- [ ] Step 1: failing test — toggle add then remove round-trip; dedupe by key; subscribe listener fired on toggle; getFavorites initial [] before init; JSON round-trip via fake StorageLike.
- [ ] Step 2: run → FAIL (module missing).
- [ ] Step 3: implement module: in-memory cache seeded by initFavorites (async load, idempotent), toggle writes JSON to storage, notifies listeners; errors swallowed with tag-only console.warn (ADR-023).
- [ ] Step 4: run → PASS.
- [ ] Step 5: commit `feat(mobile): favorites store`.

### Task 2: TMDB mapping extensions (trailerKey, similar, person detail)

**Files:**
- Modify: `apps/mobile/src/data/tmdb-details.ts` (MediaDetail + fetch append_to_response `credits,videos,similar` + mappers)
- Create: `apps/mobile/src/data/tmdb-person.ts`
- Test: `apps/mobile/src/data/tmdb-details.test.ts` (extend), `apps/mobile/src/data/tmdb-person.test.ts`

**Interfaces:**
- Produces: `MediaDetail.trailerKey: string | null`, `MediaDetail.similar: Chip[]`; `pickTrailerKey(videos: unknown): string | null` (first `site==='YouTube' && type==='Trailer'`, else first YouTube of any type, else null); `mapSimilarChips(raw: unknown, excludeId: number): Chip[]` (cap 10, dedupe by key, via `mapChip` kind from `media_type ?? kind`); `fetchPersonDetail(client, id): Promise<PersonDetail>`; `PersonDetail { name; photo: string | null; biography: string; knownFor: Chip[] }` (cap 10 via mapChip).
- Consumes: `mapChip`, `TMDB_IMAGE_BASE`, `TmdbClient` (client core untouched).

- [ ] Step 1: failing tests — pickTrailerKey priority (YouTube Trailer > any YouTube > null on empty/garbage); mapSimilarChips excludes current id, caps at 10, maps title/poster/kind; mapDetailInfo exposes trailerKey+similar; fetchPersonDetail maps biography/profile_path null-safe and knownFor chips from movie_credits.
- [ ] Step 2: run → FAIL.
- [ ] Step 3: implement mappers + fetches (field guards pattern of tmdb-details).
- [ ] Step 4: run → PASS.
- [ ] Step 5: commit `feat(mobile): trailer/similar/person mapping`.

### Task 3: TrailerSheet (embedded player)

**Files:**
- Create: `apps/mobile/src/ui/TrailerSheet.tsx`
- Modify: `apps/mobile/package.json` (add `react-native-webview: ^17.2.0`, pnpm install)

**Interfaces:**
- Produces: `TrailerSheet({ youtubeKey: string; onClose: () => void; onOpenExternal: () => void })`.

- [ ] Step 1: install dep; verify autolink + android build compiles later in T7 smoke.
- [ ] Step 2: implement: overlay scrim absolute-fill Pressable (a11y label «Закрыть») + panelZone box-none bottom-260 pattern copied from WatchSheet; panel: header «Трейлер» + ×, WebView `source={{ uri: 'https://www.youtube.com/embed/' + key + '?autoplay=1' }}` aspect 16:9, `originWhitelist={['https://www.youtube.com']}`, `javaScriptEnabled`, no cookies/storage; below: OmpButton «Открыть в YouTube» → onOpenExternal.
- [ ] Step 3: tsc + eslint green; vitest unchanged (RN geometry not unit-testable — state in ledger).
- [ ] Step 4: commit `feat(mobile): embedded trailer sheet (react-native-webview)`.

### Task 4: CatalogDetailScreen — trailer, similar, heart, auth retry

**Files:**
- Modify: `apps/mobile/src/ui/CatalogDetailScreen.tsx`
- Create: `apps/mobile/src/services/handoffRetry.ts` + `handoffRetry.test.ts` (retry orchestration as a pure helper — UI flow itself not unit-testable in node env).

**Interfaces:**
- Consumes: T2 `trailerKey`/`similar`, T1 favorites, T3 TrailerSheet, `AuthModal`, `saveCredentialsAndRetry`.
- Produces: prop `onOpenChip(chip: Chip): void` (parent pushes stack); heart toggle writes FavoriteRecord built from `detail` + current chip.

- [ ] Step 1: failing test for `handoffRetry.ts`: `shouldRetryAfterAuth(outcome, credentialsSaved): boolean` true only when outcome.status==='auth_failed' && credentialsSaved; single-use guard helper.
- [ ] Step 2: run → FAIL.
- [ ] Step 3: implement helper; wire in CatalogDetailScreen: header heart (accent-fill when in favorites, `accessibilityRole`+label), «Трейлер» OmpButton shown when `trailerKey !== null` opening TrailerSheet, similar FlatList row (tiles → onOpenChip), AuthModal state `{sourceId, magnet}` opened on auth_failed outcome; onSubmit → ensureStorage/ensureSecrets → saveCredentialsAndRetry → connected ? close + re-run addMagnetToSource once (new controller, same cancellation pattern) : false (modal shows error).
- [ ] Step 4: run → PASS; tsc/eslint green.
- [ ] Step 5: commit `feat(mobile): detail trailer/similar/favorites/auth-retry`.

### Task 5: PersonDetailScreen + people tap + stack + «Моё» favorites

**Files:**
- Create: `apps/mobile/src/ui/PersonDetailScreen.tsx`
- Modify: `apps/mobile/src/ui/CatalogScreen.tsx` (person tile onPress → person overlay; detail stack `detailChips: Chip[]` + `person: PersonCard | null`; onClose pops one level; back order: sheet > stack top > person)
- Modify: `apps/mobile/src/ui/HomeScreen.tsx` («Моё» tab → favorites cards from `getFavorites()` + `subscribeFavorites`; display-only cards, no dead taps; empty state «Пока пусто»)
- Test: `apps/mobile/src/ui/catalog-stack.test.ts` pure helper `nextBackStack(stack, person, action)` pinning pop order.

- [ ] Step 1: failing test for pop-order helper (pop detail stack first; person last; no-op when empty) AND stack dedup (pushing the chip already on top is a no-op).
- [ ] Step 2: run → FAIL.
- [ ] Step 3: implement PersonDetailScreen (photo fallback block, name, biography, «Известно по» tiles → onOpenChip) + CatalogScreen wiring + HomeScreen «Моё».
- [ ] Step 4: run → PASS; tsc/eslint green.
- [ ] Step 5: commit `feat(mobile): person card, detail stack, favorites tab`.

### Task 6: Docs + device smoke

**Files:**
- Modify: `docs/knowledge/12-Development/Code Map.md` (new modules), Wiki Clients.md at PR time.
- Device: S21 smoke — person card, trailer embed playback, similar tap, favorites add/remove + «Моё», auth_failed modal path (needs TorrServer source with wrong creds → verify modal + retry), Back order.

- [ ] Step 1: Code Map update; commit `docs(mobile): catalog extension modules`.
- [ ] Step 2: device smoke; record results in ledger `.superpowers/sdd/2026-12-29-catalog-extension/progress.md`.