# Mobile Catalog TMDB Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Таб «Каталог» в `apps/mobile` показывает реальные данные TMDB (сетка постеров), ключ владелец вводит на устройстве.

**Architecture:** Reuse tmdb-ядра `apps/client/src/tmdb/{client,catalog}.ts` через относительный импорт (Metro уже watched корень репо). Тонкий адаптер-слой `apps/mobile/src/data/*`: fetch-транспорт, AsyncStorage-адаптер кэша, резолв ключа с заделом `EMBEDDED_KEY`. UI — `CatalogScreen.tsx` (состояния: no-key form / loading skeleton / grid / empty / error+retry), подключается из `HomeScreen` по табу.

**Tech Stack:** React Native 0.89, `@react-native-async-storage/async-storage` 3.2.1 (новая зависимость, peers `react:*`/`react-native:*` — совместимы), TypeScript, Penpot tokens (`tokens.ts`).

**Spec:** `docs/superpowers/specs/2026-12-25-mobile-catalog-tmdb-design.md`

## Global Constraints

- Только токены из `apps/mobile/src/ui/tokens.ts`; без ad-hoc цветов/радиусов.
- Ключ не логируется, в репозиторий не коммитится; хранение `omp.tmdb.key.v1`.
- `apps/client/src/tmdb/*` НЕ менять (только читать/импортировать); его тесты должны остаться зелёными.
- Нет commit/push без явного разрешения владельца — шаги commit в этом плане пропускаются.
- Portrait-only, edge-to-edge (уже сделано), verification-устройство S21 (`R5CR102C5AA`), package `com.omp.mobile`.
- В `apps/mobile` нет test runner — верификация: `pnpm typecheck` (в apps/mobile) + скриншоты S21 + тесты apps/client (регресс).

## Review Focus

- Невалидный ключ → `checkKey()` false → «Ключ не принят», форма остаётся, краша нет. (Task 2, step 4)
- Сеть offline/обрыв → reject `tmdb:network` → состояние error + «Повторить». (Task 1 transport, Task 2)
- Ключ с пробелами по краям → trim до проверки/сохранения. (Task 1)
- Ключ > 1024 символов (cap из `apps/client/src/settings/settings.ts` TMDB_KEY_MAX_LEN) → не сохраняется. (Task 1)
- Битый персистентный кэш → клиент уже санитизирует (PR #18); адаптер кэша не должен кидать при парсе. (Task 1)
- Пустой результат rails → состояние «пусто» (ключ есть, данных нет), не бесконечный скелет. (Task 2)

---

### Task 1: Data layer (async-storage, ключ, транспорт, адаптер кэша, клиент)

**Files:**
- Modify: `apps/mobile/package.json` (добавить dependency)
- Create: `apps/mobile/src/client-interop.d.ts`
- Create: `apps/mobile/src/data/tmdb-key.ts`
- Create: `apps/mobile/src/data/tmdb-cache-storage.ts`
- Create: `apps/mobile/src/data/tmdb-transport.ts`
- Create: `apps/mobile/src/data/tmdb-client.ts`

**Interfaces:**
- Consumes: `createTmdbClient`, `TmdbTransport`, `TmdbClient`, `TmdbClientOptions`, `TMDB_CACHE_KEY` из `apps/client/src/tmdb/client.ts`; `StorageLike` из `apps/client/src/settings/settings.ts`.
- Produces (использует Task 2):
  - `tmdb-key.ts`: `EMBEDDED_KEY: string | undefined` (= `undefined`); `resolveTmdbKey(): Promise<string | undefined>`; `saveTmdbKey(key: string): Promise<boolean>`
  - `tmdb-cache-storage.ts`: `loadTmdbCacheStorage(): Promise<StorageLike | null>`
  - `tmdb-transport.ts`: `createFetchTransport(): TmdbTransport`
  - `tmdb-client.ts`: `createMobileTmdbClient(apiKey: string): Promise<TmdbClient>`

- [ ] **Step 1: Добавить зависимость**

`pnpm --filter @omp/mobile add @react-native-async-storage/async-storage@^3.2.1` (в root). Проверить: `pnpm view` подтвердил 3.2.1, peers `react:*`/`react-native:*`.

- [ ] **Step 2: `apps/mobile/src/client-interop.d.ts`**

Объявление для `localStorage`, который читает `browserStorage()` внутри `client.ts` (в mobile его нет; без объявления tsc даёт TS2304 на `return localStorage`):

```ts
// apps/client tmdb client reads localStorage defensively (browserStorage());
// RN has no localStorage. Minimal structural declaration so the shared
// client type-checks under apps/mobile tsconfig (types: []); the runtime
// typeof guard in client.ts returns null and cache degrades to memory-only
// unless an explicit StorageLike is injected.
declare const localStorage:
  | { getItem(key: string): string | null; setItem(key: string, value: string): void }
  | undefined;
```

- [ ] **Step 3: `tmdb-key.ts`**

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';

export const TMDB_KEY_STORAGE_KEY = 'omp.tmdb.key.v1';
const TMDB_KEY_MAX_LEN = 1024; // mirror apps/client settings.ts cap
// Future: inject via build config (env/codegen) without touching catalog code.
export const EMBEDDED_KEY: string | undefined = undefined;

export async function resolveTmdbKey(): Promise<string | undefined> {
  if (EMBEDDED_KEY !== undefined && EMBEDDED_KEY.trim() !== '') return EMBEDDED_KEY.trim();
  const stored = (await AsyncStorage.getItem(TMDB_KEY_STORAGE_KEY))?.trim() ?? '';
  return stored === '' ? undefined : stored;
}

export async function saveTmdbKey(key: string): Promise<boolean> {
  const trimmed = key.trim();
  if (trimmed === '') { await AsyncStorage.removeItem(TMDB_KEY_STORAGE_KEY); return false; }
  if (trimmed.length > TMDB_KEY_MAX_LEN) return false;
  await AsyncStorage.setItem(TMDB_KEY_STORAGE_KEY, trimmed);
  return true;
}
```

- [ ] **Step 4: `tmdb-cache-storage.ts`**

Синхронный `StorageLike`-адаптер поверх AsyncStorage (клиентский кэш синхронен): one-shot preload `omp.tmdb.cache.v1` в Map; `setItem` — сериализовать весь Map и fire-and-forget write (catch). Парс-ошибки → пустой Map (не throw). При ошибке чтения → `null` (memory-only).

```ts
export async function loadTmdbCacheStorage(): Promise<StorageLike | null> {
  // try read TMDB_CACHE_KEY from AsyncStorage; JSON.parse -> Record; on any
  // error return null. Build map; return { getItem, setItem } where setItem
  // writes JSON.stringify(allEntries) back (void, catch swallowed).
}
```

- [ ] **Step 5: `tmdb-transport.ts`**

`createFetchTransport(): TmdbTransport` — `fetch(url)` → `{ status, body: await res.text() }`; сетевое исключение → `reject(new Error('tmdb:network'))` (совпадает с XHR-транспортом клиента).

- [ ] **Step 6: `tmdb-client.ts`**

```ts
export async function createMobileTmdbClient(apiKey: string): Promise<TmdbClient> {
  const storage = await loadTmdbCacheStorage();
  return createTmdbClient({
    getApiKey: () => apiKey,
    language: () => 'ru',
    storage,
    transport: createFetchTransport(),
  });
}
```

Импорты: `../../../client/src/tmdb/client` (относительно `src/data/`).

- [ ] **Step 7: Верификация**

`pnpm typecheck` (workdir `apps/mobile`) → exit 0.

---

### Task 2: CatalogScreen (состояния + сетка + empty-form)

**Files:**
- Create: `apps/mobile/src/ui/CatalogScreen.tsx`

**Interfaces:**
- Consumes: `resolveTmdbKey`, `saveTmdbKey` (Task 1); `createMobileTmdbClient` (Task 1); `fetchRailChips`, `Chip` из `apps/client/src/tmdb/catalog.ts`; `OmpButton`, `OmpInput` из `./components.tsx`; `colors/fontSize/fontWeight/radius` из `./tokens.ts`.
- Produces: `CatalogScreen()` — component без props (использует Task 3).

- [ ] **Step 1: Состояния и данные**

Внутренний state-машина: `boot` (резолв ключа) → `noKey` (форма) | `loading` (скелет-сетка) → `ready` (chips) | `empty` | `error` (+«Повторить»).
Загрузка данных: `createMobileTmdbClient(key)` → `fetchRailChips(client, 'all', 'trending', 'ru')` (rail «trending» из ALL_RAIL_IDS; `/trending/all/week`).
Сохранение ключа из формы: `saveTmdbKey(value)` → false (пусто/>1024) → показать ошибку формы; true → `createMobileTmdbClient` → `checkKey()`: true → `loading`→grid; false → текст «Ключ не принят» под формой, форма остаётся.

- [ ] **Step 2: Empty-состояние (по решению владельца, БЕЗ скелет-сетки)**

Вертикальный стек (paddingHorizontal 16, gap 12): заголовок «Нет ключа TMDB» (fontSize.xl, bold, text); подсказка «Бесплатный ключ: themoviedb.org → Settings → API» (fontSize.base, muted); `OmpButton` label «Зарегистрироваться и получить ключ» (padHorizontal 8) → `Linking.openURL('https://www.themoviedb.org/settings/api')`; `OmpInput` placeholder «API key» + `OmpButton` «Сохранить»; атрибуция «This product uses the TMDB API but is not endorsed or certified by TMDB.» (fontSize.xs, muted).

- [ ] **Step 3: Grid + skeleton + error/empty**

`FlatList numColumns={3}`, item width `(Dimensions.get('window').width - 32 - 16) / 3`, gap 8; постер `Image uri={chip.poster}` (2:3: height = width*1.5, backgroundColor surface, borderRadius radius.md); под постером: `chip.title` numberOfLines 1 (fontSize.md semibold text, mt 6), мета `${chip.year} • ${chip.rating}` (fontSize.sm muted; скрывать «•» если rating пуст). Skeleton: те же геометрии, surface-фон. Error: текст + `OmpButton` «Повторить» (повтор загрузки). Empty (chips=[]): «Пока нет данных».

- [ ] **Step 4: Верификация**

`pnpm typecheck` → exit 0. Ручная логика «невалидный ключ» проверится на устройстве в Task 3/4.

---

### Task 3: Wiring в HomeScreen + device-верификация состояний

**Files:**
- Modify: `apps/mobile/src/ui/HomeScreen.tsx`

**Interfaces:**
- Consumes: `CatalogScreen` (Task 2).

- [ ] **Step 1: Состояние вкладок**

`const [activeTab, setActiveTab] = useState(ACTIVE_TAB)`; каждый bottomItem → `Pressable onPress={() => setActiveTab(label)}`; активная стилизация по `activeTab === label` (иконка Logo size 21 / accent-лейбл); при `activeTab === 'Каталог'` тело = `<CatalogScreen />` (вместо tabs+demo-scroll), header и bottom bar остаются; остальные табы — текущий демо-контент.

- [ ] **Step 2: Build + install**

`pnpm typecheck`; `gradlew.bat assembleRelease --no-daemon` (workdir apps/mobile/android) → BUILD SUCCESSFUL; `adb -s R5CR102C5AA install -r ...app-release.apk`.

- [ ] **Step 3: Device screenshots**

Запустить, тап «Каталог» (2-я вкладка bottom bar; координаты: x ≈ 405px, y ≈ 3060px при 1440×3200/density 600; при промахе — `uiautomator dump` для bounds). Скриншот 1: empty-form. Скриншот 2 (опционально, нужен реальный ключ от владельца): ввести ключ → «Сохранить» → скелет → сетка. Скриншот 3: заведомо неверный ключ → «Ключ не принят».

---

### Task 4: Регресс apps/client + финальная проверка

**Files:** нет изменений (только проверки).

- [ ] **Step 1:** `pnpm test` в `apps/client` — tmdb-тесты зелёные (ядро не менялось).
- [ ] **Step 2:** Полный `pnpm typecheck` mobile + build, повторный install на S21, скриншоты из Task 3 step 3 финальные.
- [ ] **Step 3:** Отчёт владельцу: результат, файлы, проверки, follow-ups (promote в `core/tmdb`, встроенный ключ, детали/фильтры, persistent-image-cache).