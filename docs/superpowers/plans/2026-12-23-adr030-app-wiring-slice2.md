# ADR-030 App-Wiring (срез 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Первый работающий SyncEngine на клиенте: per-account IndexedDB (`UserDataStore`) + `SyncEngine` поверх существующего транспорта, registration-gate, жизненный цикл login/logout с drain и ADR-016 §6 (очистка device-копии / backup-экспорт при остатке), каноничный UUIDv7 device-id — и предусловие: BigInt-free `@omp/userdata` (вариант A, выбран владельцем).

**Architecture:** Композиционный корень `apps/client/src/services/userDataSync.ts` связывает `UserDataStore` + `SyncEngine` (модуль `@omp/userdata`) с ТЕМ ЖЕ transport-объектом из `backend.ts` (Repository-First, ноль дублирования). App-оркестрация — единственная точка в `App.tsx` (initial-mount → `start('app-start')` после регистрации; fresh login → `start('account-login')`). Logout: `sync.handleLogout()` ДО `services.logout()` (push требует живого токена): stop → awaitIdle → финальный `syncOnce('manual')` → `countOutbox()` → 0: close+`deleteUserDataDatabase` (БД удаляется ЦЕЛИКОМ, включая device-local сторы) / >0: БД остаётся, UI предупреждает и предлагает экспорт (desktop — `<a download>`+blob; tv/mobile — read-only overlay, >200 КБ — сводка). 409 `device_account_conflict` surfaced в Settings, sync откладывается до перепривязки (follow-up).

**Tech Stack:** Preact 11 + Vite 8 (target chrome53, rolldown 1.4.0), TypeScript 5.9 strict (`noUncheckedIndexedAccess`), vitest 4; workspace `@omp/userdata` (fake-indexeddb ^6 в devDeps модуля) и `@omp/userdata-transport` через `workspace:*` и их `dist`. НОВЫХ зависимостей нет (owner rule: `fake-indexeddb` НЕ добавляем в client).

**Spec:** `docs/superpowers/specs/2026-12-22-adr030-app-wiring-slice2-design.md` — дизайн v2, **одобрен владельцем 2026-12-23** (все три open questions закрыты: tv/mobile — read-only overlay; logout-clear удаляет БД ЦЕЛИКОМ incl. device-local stores; финальный push best-effort без total time bound). Этот план — authority для execution; при расхождении с дизайном — остановиться и доложить владельцу.

**Branch:** `feat/app-wiring-slice2` от `main` (PR не создавать без явного разрешения владельца; срез 1 уже в `main` через PR #68). Нумерация задач начинается с Task 2: Task 1 (подготовка ветки) выполняется по этому полю шапки — `git checkout -b feat/app-wiring-slice2` от свежего `main` — и отдельного task-раздела не имеет.

## Global Constraints

- Chromium 53 baseline для app-кода (`apps/client`): Promise `.then`-цепочки, без `async`/`await`, без `?.`/`??`, без object spread. Модульный код (`modules/userdata`) может использовать современный синтаксис (таргет ES2022), но ОБЯЗАН быть BigInt-free в production-коде (bundle под `chrome53` в Vite не поддерживает bigint literals).
- `@omp/userdata` production-код: НИКАКОГО `BigInt`, bigint-литералов (`123n`), `BigInt64Array`/`BigUint64Array` — включая комментарии и строки (guard-тест Task 4 сканит весь production-набор; тесты `*.test.ts`/`*.testutil.ts` исключены из build и из guard-скана).
- i18n: каждый новый ключ — в обоих каталогах (ru+en) одним изменением; parity-тест `apps/client/src/i18n/i18n.test.ts` («keeps ru and en key sets in parity») должен проходить.
- Коммиты: conventional style, English, explicit-path `git add` (никогда не stage'ить `.qwen/`, `.planning/`, `graphify-out/` или другие phantom-файлы). Без push/merge без явного разрешения владельца.
- Text-file safety (repo rule): перед правкой существующего файла — точный путь, кодировка (UTF-8, без BOM), окончания строк; после правки — byte-diff/проверка, что изменилось только согласованное. Новые файлы: UTF-8 без BOM, LF.
- Не менять утверждённые решения без ADR; не добавлять зависимости; не выдумывать результаты тестов.
- TDD: каждый task — red → green → commit (кроме чисто документационного Task 14; подготовка ветки — в шапке «Branch»).
- Верификация WP: `pnpm --filter @omp/userdata test` + `typecheck` после WP1/WP3; полный `pnpm -r test` + `pnpm -r typecheck` + `pnpm --filter @omp/client build` + dist-scan (Task 15) в конце.

## File Structure

Создаются:
- `modules/userdata/src/decimal.ts` — limb-based epoch-сравнение без BigInt (production).
- `modules/userdata/src/decimal.test.ts` — property-based тесты против BigInt-эталона.
- `modules/userdata/src/database.test.ts` — тесты `deleteUserDataDatabase` (сейчас файла нет).
- `modules/userdata/src/sync/bigint-guard.test.ts` — guard-тест BigInt-free production-кода.
- `apps/client/src/services/userDataSync.ts` — композиционный корень sync (app-wiring).
- `apps/client/src/services/userDataSync.test.ts` — логические тесты сервиса.
- `apps/client/src/services/backupDelivery.ts` + `backupDelivery.test.ts` — чистый helper экспорта (формат/сводка/порог; Task 13).

Модифицируются:
- `modules/userdata/src/uuid.ts` — 74-bit counter: BigInt → два лимба (53+21 бит; behavior-preserving).
- `modules/userdata/src/store.ts` — epoch-compare через `decimal.ts`; `countOutbox()`; опции `{ randomId?, uuidProvider? }` УЖЕ существующие (store.ts:506-525) — не добавлять; `exportAll()` уже есть — не трогать.
- `modules/userdata/src/sync/pull.ts` — `decimalEpoch`/`isNewerWipeEpoch`/`isStaleRowEpoch` через `decimal.ts`; комментарии без слова «BigInt».
- `modules/userdata/src/sync/engine.ts` — метод `awaitIdle()`.
- `modules/userdata/src/database.ts` — функция `deleteUserDataDatabase(name?)` (mirror open-паттерна).
- `apps/client/src/session/deviceId.ts` — генерация через `createUuid7({ randomSource })` из `@omp/userdata` с app-инъекцией bare `crypto` (Repository-First; НЕ `defaultUuid7()` — читает `globalThis`, отсутствующий в Chromium 53; Task 9); валидатор принимает v4 И v7.
- `apps/client/src/session/deviceId.test.ts` — обновить под v7-дефолт + v4-backward-compat.
- `apps/client/src/App.tsx` — wiring: initial-mount start, fresh-login start, проп `sync` в Shell.
- `apps/client/src/components/Shell.tsx` — проп `sync` (+ `platform` в SettingsScreen) — прокидка.
- `apps/client/src/components/SettingsScreen.tsx` — статус sync, 409-конфликт, logout-flow с предупреждением и экспортом.
- `apps/client/src/i18n/catalog.ts` — 7 новых ключей ru+en (паритет проверяет `i18n.test.ts`).
- `apps/client/src/styles/styles.css` — минимальные стили для backup-overlay, unpushed-блока и доопределение существующих `omp-settings__row/__text/__button`.
- `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` — статус среза 2 (CRLF-файл! править точечно).
- `docs/knowledge/11-ADR/ADR-016 Device User Data Store.md` — nota про реализацию §6 в срезе 2 (LF).
- `docs/knowledge/04-Modules/Module Catalog.md` — статусы User Data / User Data Transport (CRLF-файл!).
- `docs/knowledge/04-Modules/User Data.md` — НОВАЯ страница модуля по шаблону Module.
- `apps/client/README.md` — раздел про sync-wiring; «Вне этого среза» — убрать выполненный пункт.

## Conventions

- Код-стиль модуля: 2-space indent, `interface` перед реализацией, JSDoc-комментарии на экспорт-сущностях, `readonly` где возможно.
- Тесты модуля: vitest, fake-indexeddb через `setupIndexedDb()` из `*.testutil.ts` (см. `store.test.ts`); app-тесты: vitest без DOM-зависимостей (логика сервиса тестируется на чистых функциях/фейках).
- Commit messages: `feat(userdata): ...`, `fix(client): ...`, `docs: ...`, `test(userdata): ...`.

---

## WP1 — BigInt-free `@omp/userdata` (предусловие, вариант A)

Порядок внутри WP1: Task 2 (`decimal.ts` + `uuid.ts`) → Task 3 (store/pull epoch через `decimal.ts`) → Task 4 (guard-тест BigInt-free) → Task 5 (итоговая верификация WP1). Верификация WP1: `pnpm --filter @omp/userdata test` (все 283+ теста зелёные) + `pnpm --filter @omp/userdata typecheck`.

### Task 2: `decimal.ts` + переписанный `uuid.ts` (TDD)

**Files:**
- Create: `modules/userdata/src/decimal.ts`
- Create: `modules/userdata/src/decimal.test.ts`
- Modify: `modules/userdata/src/uuid.ts` (полная перезапись counter-арифметики)
- Test: `modules/userdata/src/decimal.test.ts`, `modules/userdata/src/uuid.test.ts` (существующие, не меняются — они safety net)

**Interfaces:**
- Produces: `export function compareDecimalStrings(a: string, b: string): number` — `-1|0|1`, decimal-строки без знака (контракт: обе строки — непустые последовательности цифр; невалидный ввод → `NaN`-подобный контракт НЕ вводится: вызывающий код валидирует). Используется в store.ts (epoch compare) и pull.ts (wipe/stale epoch).
- Produces: `export function uuidV7Components(...)` — НЕ создавать; uuid.ts инкапсулирует лимбы приватно.
- Consumes: `modules/userdata/src/uuid.ts` `createUuid7`/`defaultUuid7` — публичный контракт НЕ меняется (опции `CreateUuid7Options`: `randomSource` — required, `now?` — optional; `defaultUuid7()` — lazy memoized default, fail-closed без CSPRNG). Тесты `uuid.test.ts` остаются зелёными без правок — они эталон байтовой структуры.

**Ключевые факты (проверены пофайлово, не перепроверять):**
- Текущий `uuid.ts` (прочитать целиком перед правкой): `rand` — `Uint8Array(10)`, big-endian; `readCounter` читает все 10 байт и маскирует 74 битами (`v & COUNTER_MASK`) — старшие 6 бит байта `rand[0]` отбрасываются. Counter 74 бита: `randA = counter >> 62n` (старшие 12 бит = биты 73..62 → bytes[6..7]), `randB = counter & ((1n<<62n)-1n)` (биты 61..0 → bytes[8..15]).
- Переполнение counter (текущее поведение, СОХРАНИТЬ): `counter + 1 >= COUNTER_MAX` → `ms = currentMs + 1` + reseed из CSPRNG (НЕ throw). Fresh millisecond → reseed из CSPRNG. Иначе → инкремент.
- Новая схема лимбов (эквивалентная раскладка тех же 74 бит; верифицирована в дизайне v2): `low` = биты 0..52 (53 бита, 0..2^53-1), `high` = биты 53..73 (21 бит, 0..0x1fffff).
  - Seeding из `rand` (10 байт): `low = rand[9] + rand[8]*2**8 + rand[7]*2**16 + rand[6]*2**24 + rand[5]*2**32 + rand[4]*2**40 + (rand[3]&0x1f)*2**48` (JS `<<`/`>>>` усечаются до 32 бит / wrap по mod 32 — offset ≥32 ТОЛЬКО умножением; формула `high` ниже не меняется — все её сдвиги <32); `high = (rand[3]>>>5) | ((rand[2]&0xff)<<3) | ((rand[1]&0xff)<<11) | ((rand[0]&0x03)<<19)`.
  - Инкремент без BigInt — ПЕРЕД инкрементом (как в uuid.ts:96-102): если `counterLow === 2^53-1` → `counterHigh += 1; counterLow = 0` (проверка ПЕРЕД: инкремент-затем-проверка пропускает максимальное low-состояние); overflow ⇔ `high === 0x1fffff && low === 2^53-1` → ms+1 + reseed.
  - Overflow-условие ⇔ `high === 0x1fffff && low === 0x1fffffffffffff`.
  - Обратная раскладка counter → bytes: `bytes[6] = 0x70 | ((high >>> 17) & 0x0f)`; `bytes[7] = (high >>> 9) & 0xff`; `bytes[8] = 0x80 | ((high >>> 3) & 0x3f)`; `bytes[9] = ((high & 0x07) << 5) | Math.floor(low / 2**48)`; `bytes[10..15]` = младшие 48 бит `low` (шесть байт, offset 40/32/24/16/8/0): для k=40/32 использовать `Math.floor(low / 2**k) & 0xff` (деление на степень двойки точно для low < 2^53; операторы `>>>` с операндом ≥32 НЕЛЬЗЯ — берут modulo 32), для k=24/16/8/0 — обычные `>>>`.
- Design v2 commit-after-randomSource семантика (Greptile P1, PR #55) ОБЯЗАТЕЛЬНА: вычислить `ms`/counter в локалях; `randomSource` вызывается ДО коммита; при throw — состояние (`lastMs`/limbs) не меняется, ошибка пробрасывается.
- `noUncheckedIndexedAccess: true` — все `rand[i]` требуют `!` или проверки.
- `ms`-часть (bytes[0..5], 48 бит) и `toUuidHex` — не трогать.

- [ ] **Step 1: Написать `decimal.test.ts` (RED)**

Property-тесты против BigInt-эталона (BigInt разрешён в тестах):
```ts
// decimal.test.ts — скелет
import { describe, expect, it } from 'vitest';
import { compareDecimalStrings } from './decimal.js';

function refCompare(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

describe('compareDecimalStrings', () => {
  it('matches BigInt reference on random decimal strings', () => {
    for (let i = 0; i < 2000; i++) {
      const a = randomDecimal(1 + Math.floor(Math.random() * 25));
      const b = randomDecimal(1 + Math.floor(Math.random() * 25));
      expect(compareDecimalStrings(a, b)).toBe(refCompare(a, b));
    }
  });
  it('handles equal strings, leading zeros, length differences', () => {
    expect(compareDecimalStrings('0', '0')).toBe(0);
    expect(compareDecimalStrings('007', '7')).toBe(0);
    expect(compareDecimalStrings('99', '100')).toBe(-1);
    expect(compareDecimalStrings('100', '99')).toBe(1);
  });
  it('handles very long epochs (year 9999+ ms scale)', () => {
    expect(compareDecimalStrings('253402300799999', '253402300800000')).toBe(-1);
    expect(compareDecimalStrings('99999999999999999999999', '100000000000000000000000')).toBe(-1);
  });
});
```
`randomDecimal(len)` — генератор цифр без ведущего нуля (кроме len===1 → '0'..'9').

Run: `pnpm --filter @omp/userdata exec vitest run src/decimal.test.ts` → FAIL (модуль не существует).

- [ ] **Step 2: Реализовать `decimal.ts` (GREEN)**

Алгоритм (без BigInt, без аллокаций на каждый вызов кроме минимальных):
1. Normalize: удалить ведущие нули (строка из целых цифр; пустая после normalize → обе '0'? НЕТ: контракт — непустой ввод; ведущие нули допускаются, `'007'` === `'7'`).
2. Если длины разные — сравнить длины (после normalize).
3. Иначе посимвольное сравнение.
4. Возврат -1/0/1.

```ts
/**
 * Compare two decimal epoch strings using string operations only — no
 * big-integer types (Chromium 53 / chrome53 bundle constraint, ADR-030
 * slice 2; the module guard test forbids them in production code). Epochs
 * are non-negative integer decimal strings (ms timestamps); leading zeros
 * allowed. Returns -1 | 0 | 1. Invalid input (empty, non-digit) throws a
 * plain Error — callers pass values that were validated upstream.
 */
export function compareDecimalStrings(a: string, b: string): number {
  const ta = trimLeadingZeros(a);
  const tb = trimLeadingZeros(b);
  if (ta.length !== tb.length) return ta.length < tb.length ? -1 : 1;
  if (ta === tb) return 0;
  return ta < tb ? -1 : 1; // same length ⇒ lexicographic == numeric
}

function trimLeadingZeros(s: string): string {
  if (!/^\d+$/.test(s)) throw new Error(`compareDecimalStrings: invalid decimal string`);
  let i = 0;
  while (i < s.length - 1 && s[i] === '0') i += 1;
  return s.slice(i);
}
```
(Строковое сравнение равной длины лексикографически == числовому — корректно для цифр.)

Run: `pnpm --filter @omp/userdata exec vitest run src/decimal.test.ts` → PASS.

- [ ] **Step 3: Переписать `uuid.ts` counter-арифметику на лимбы (RED→GREEN через существующие тесты)**

Полная перезапись internal-арифметики counter в `createUuid7` (публичный контракт НЕ меняется):
- Состояние генератора: `let counterHigh = 0; let counterLow = 0;` (0..0x1fffff и 0..2^53-1) вместо bigint-counter; `lastMs` — как сейчас.
- Ветвление (SEMANTICS БЕЗ ИЗМЕНЕНИЙ — см. файл-заголовок uuid.ts и текущий код :62-76):
  - `currentMs !== lastMs` (fresh millisecond) → `randomSource(rand)` + seed из байт (формулы limbs из «Ключевых фактов»);
  - иначе если overflow (перед инкрементом `counterHigh === 0x1fffff && counterLow === 0x1fffffffffffff`) → `ms = currentMs + 1`, `randomSource(rand)` + reseed;
  - иначе → инкремент лимбов: ПЕРЕД инкрементом проверить `counterLow === 2^53-1` → `counterHigh += 1; counterLow = 0` (uuid.ts:96-102), иначе `counterLow += 1`.
- Seed (замена `readCounter`): из 10 байт `rand` вычислить `low`/`high` формулами из «Ключевых фактов» (старшие 6 бит `rand[0]` отбрасываются — эквивалент маски 74 битами).
- Раскладка counter → bytes[6..15]: формулы из «Ключевых фактов».
- Commit-after-randomSource (Greptile P1, PR #55): вычислить `ms`, `nextHigh`, `nextLow` в локалях; `randomSource` вызывается до коммита; при throw состояние не мутируется.
- НЕ трогать: `ms`-часть bytes[0..5], `toUuidHex`, `resolveCsprngSource`, `defaultUuid7`, опции `CreateUuid7Options`.

Run: `pnpm --filter @omp/userdata exec vitest run src/uuid.test.ts` → PASS (все существующие тесты, БЕЗ правок файла теста).

- [ ] **Step 4: Verify WP1 partial**

Run: `pnpm --filter @omp/userdata test` → все тесты модуля зелёные (283 baseline + decimal.test.ts).
Run: `pnpm --filter @omp/userdata typecheck` → чисто.

- [ ] **Step 5: Commit**

```bash
git add modules/userdata/src/decimal.ts modules/userdata/src/decimal.test.ts modules/userdata/src/uuid.ts
git commit -m "feat(userdata): BigInt-free decimal epoch compare and limb-based uuid7 counter"
```

### Task 3: epoch-compare в `store.ts` + `pull.ts` через `decimal.ts` (TDD)

**Files:**
- Modify: `modules/userdata/src/store.ts` (строки ~1067-1068: `BigInt(rowEpoch) >= BigInt(epoch)`)
- Modify: `modules/userdata/src/sync/pull.ts` (`decimalEpoch` :209-211, `isNewerWipeEpoch` :213-223, `isStaleRowEpoch` :233-243; комментарии :203, :231 — убрать слово «BigInt»)
- Test: `modules/userdata/src/store.test.ts`, `modules/userdata/src/sync/pull.test.ts` (существующие — safety net; при необходимости добавить 1-2 кейса на длинные epoch)

**Interfaces:**
- Consumes: `compareDecimalStrings` из `./decimal.js` (store.ts) и `../decimal.js` (pull.ts).
- Produces: поведение-эквивалент: store epoch compare (row epoch >= incoming epoch → skip), pull wipe/stale epoch логика. Публичные контракты НЕ меняются.

**Ключевые факты:**
- store.ts:1067-1068: `if (BigInt(rowEpoch) >= BigInt(epoch))` → `if (compareDecimalStrings(rowEpoch, epoch) >= 0)`.
- pull.ts `decimalEpoch`: сейчас, видимо, валидирует/нормализует decimal-строку epoch (прочитать точно перед правкой); `isNewerWipeEpoch`/`isStaleRowEpoch` сравнивают epoch — перевести на `compareDecimalStrings`.
- Комментарии pull.ts :203 и :231 упоминают «BigInt» — ПЕРЕПИСАТЬ (например, «epoch strings compared without BigInt» → «epoch strings compared as decimals»); guard-тест Task 4 их поймает, но лучше сразу.

- [ ] **Step 1: Прочитать текущие реализации (store.ts :1050-1090, pull.ts :195-245)** — зафиксировать точный код перед правкой (repo rule: diagnose before fix).

- [ ] **Step 2: RED — добавить/найти тест на epoch semantics**

В `store.test.ts` проверить, есть ли тест «older epoch does not overwrite» (есть, из slice-1); добавить один кейс с epoch длиннее 15 цифр (например, `'1234567890123456'` vs `'1234567890123457'`) если такового нет. В `pull.test.ts` — аналогично для wipe/stale если покрытие полное, новый тест не нужен (record в отчёте).

Run: новый тест FAIL до правки? — НЕТ: текущий BigInt-код уже проходит (BigInt справляется). RED здесь технически недостижим (behavior-preserving refactor) — это осознанное исключение из TDD для refactoring tasks: safety net = существующие 283 теста. Фиксируем в отчёте.

- [ ] **Step 3: GREEN — заменить BigInt-сравнения на `compareDecimalStrings`**

Правки точечные (edit tool), только затронутые строки; комментарии без «BigInt».

Run: `pnpm --filter @omp/userdata test` → PASS (все).
Run: `pnpm --filter @omp/userdata typecheck` → чисто.

- [ ] **Step 4: Проверка отсутствия BigInt в production-коде (предварительная)**

Run: `Select-String -Path modules/userdata/src/*.ts,modules/userdata/src/sync/*.ts -Pattern 'BigInt|\d+n\b' | Where-Object { $_.Path -notmatch '\.test\.ts$' }` (или grep-инструмент) → ожидаются оставшиеся вхождения ТОЛЬКО в `uuid.ts`? — НЕТ: uuid.ts переписан в Task 2. Ожидаемо: ПУСТО (кроме `bigint-guard.test.ts` которого ещё нет и тестовых файлов). Если непусто — дописать правки до коммита.

- [ ] **Step 5: Commit**

```bash
git add modules/userdata/src/store.ts modules/userdata/src/sync/pull.ts
git commit -m "refactor(userdata): compare epochs via decimal strings instead of BigInt"
```

### Task 4: guard-тест BigInt-free production-кода (TDD)

**Files:**
- Create: `modules/userdata/src/sync/bigint-guard.test.ts`

**Interfaces:**
- Produces: `findBigIntViolations(text: string): string[]` — ЧИСТАЯ функция (экспорт из тест-файла не требуется; достаточно внутри), возвращает найденные forbidden-токены; + тест сканирования реальных production-файлов.
- Consumes: `node:fs`/`node:path` (vitest runs on node — fs доступен в тестах).

**Ключевые факты:**
- Scan set = production-набор модуля: все `src/**/*.ts` КРОМЕ `*.test.ts` и `*.testutil.ts` (те же исключения, что в `tsconfig.json` exclude — сверить перед написанием).
- Forbidden-токены (case-sensitive): `BigInt`, `\bbigint\b` (тип), `/\d+n\b/` (decimal bigint-литерал), `/0x[0-9a-fA-F]+n\b/` (hex bigint-литерал), `BigInt64Array`, `BigUint64Array`.
- Комментарий `decimal.ts` (Task 2 Step 2) НЕ должен содержать слово `BigInt` — JSDoc переформулировать (например, «plain number arithmetic (no arbitrary-precision integers)»). EXECUTOR: при написании `decimal.ts` в Task 2 сразу использовать JSDOC без `BigInt`.
- Guard должен быть НЕvacuous: чистая функция тестируется на фикстурах с заведомыми нарушениями.

- [ ] **Step 1: RED — написать guard-тест**

```ts
// bigint-guard.test.ts — скелет
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FORBIDDEN: RegExp[] = [
  /BigInt/,
  /\bbigint\b/,
  /\d+n\b/,
  /0x[0-9a-fA-F]+n\b/,
];

export function findBigIntViolations(text: string): string[] {
  const found: string[] = [];
  for (const re of FORBIDDEN) {
    const m = text.match(re);
    if (m !== null) found.push(m[0]);
  }
  return found;
}

function productionFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      productionFiles(p, acc);
    } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.testutil.ts')) {
      acc.push(p);
    }
  }
  return acc;
}

describe('bigint guard', () => {
  it('finds violations in fixture text (non-vacuous)', () => {
    expect(findBigIntViolations('const x = 123n;')).toEqual(['123n']);
    expect(findBigIntViolations('BigInt(5)')).toEqual(['BigInt']);
    expect(findBigIntViolations('let y: bigint;')).toEqual(['bigint']);
    expect(findBigIntViolations('const z = 0xffn;')).toEqual(['0xffn']);
    expect(findBigIntViolations('clean code')).toEqual([]);
  });

  it('scans all production files and finds zero violations', () => {
    const srcDir = join(process.cwd(), 'src');
    const files = productionFiles(srcDir);
    expect(files.length).toBeGreaterThan(10); // sanity: scan set non-trivial
    for (const f of files) {
      const violations = findBigIntViolations(readFileSync(f, 'utf8'));
      expect(violations, `${f}: ${violations.join(', ')}`).toEqual([]);
    }
  });
});
```

Run: `pnpm --filter @omp/userdata exec vitest run src/sync/bigint-guard.test.ts` → PASS (production-код уже BigInt-free после Tasks 2-3; fixture-тесты доказывают non-vacuity). Если scan падает — правки долгий «хвост» BigInt-упоминаний (комментарии/строки), зафиксировать список в отчёте и зачистить до коммита.

- [ ] **Step 2: Verify**

Run: `pnpm --filter @omp/userdata test` → все тесты зелёные.
Run: `pnpm --filter @omp/userdata typecheck` → чисто.

- [ ] **Step 3: Commit**

```bash
git add modules/userdata/src/sync/bigint-guard.test.ts modules/userdata/src/decimal.ts
git commit -m "test(userdata): guard against BigInt usage in production code"
```

(Если в Step 1 потребовались правки комментариев `decimal.ts`/`uuid.ts`/`pull.ts`/`store.ts` — добавить их файлы в `git add` ЯВНО.)

### Task 5: итоговая верификация WP1

**Files:** нет изменений (verification-only).

- [ ] **Step 1: Полный тест модуля**

Run: `pnpm --filter @omp/userdata test` → все тесты (baseline 283 + decimal + guard) зелёные. Записать точное число тестов из вывода в отчёт.

- [ ] **Step 2: Typecheck + build**

Run: `pnpm --filter @omp/userdata typecheck` → чисто.
Run: `pnpm --filter @omp/userdata build` → dist пересобран.

- [ ] **Step 3: dist-скан (belt-and-suspenders)**

Run: `Select-String -Path modules/userdata/dist/*.js,modules/userdata/dist/sync/*.js -Pattern 'BigInt|bigint|\d+n\b'` → ожидаемо ПУСТО (dist содержит только production-файлы; `bigint`-токены в скомпилированном JS были бы видны здесь).

- [ ] **Step 4: Commit** — нет (verification-only, если не потребовались правки).

---

## WP3 — расширение `@omp/userdata`: `awaitIdle`, `countOutbox`, `deleteUserDataDatabase`

Публичные контракты модуля только РАСТУТ (новые методы/функции); существующие не меняются. Верификация WP3: `pnpm --filter @omp/userdata test` + `typecheck` + `build`.

### Task 6: `SyncEngine.awaitIdle()` (TDD)

**Files:**
- Modify: `modules/userdata/src/sync/engine.ts` (`#inFlight` :115, `syncOnce` :142-154, `start` :162-176, `stop` :179-190 — прочитать регионы перед правкой)
- Test: `modules/userdata/src/sync/engine.test.ts` (harness: SyncServerSim + инъекция clock/randomId — следовать существующему стилю)

**Interfaces:**
- Produces: `SyncEngine.awaitIdle(): Promise<void>` — резолвится, когда ни один sync-раунд не in-flight. Контракт: `stop()` вызывается ДО `awaitIdle()` в logout-flow (stop гарантирует, что новые раунды не стартуют); раунды никогда не reject'ятся (`#run` ловит все ошибки по контракту — проверено :199-227), поэтому `awaitIdle` не должна reject'иться.
- Consumes: `#inFlight` (текущий in-flight промис `syncOnce`).

**Реализация:**
```ts
/** Resolves when no sync round is in flight. Call AFTER stop() so no new
 *  round can start (logout drain contract, design v2 §6.2). */
awaitIdle(): Promise<void> {
  const f = this.#inFlight;
  return f === undefined ? Promise.resolve() : f.then(() => undefined);
}
```
(Модульный код может использовать async/await; app-код — нет. Здесь `.then`-форма эквивалентна и короче.)

- [ ] **Step 1: RED — тесты в `engine.test.ts`**

Следующему harness'у (прочитать существующие тесты first):
1. «awaitIdle resolves immediately when engine never started» — `new SyncEngine(...)` → `await engine.awaitIdle()` resolves.
2. «awaitIdle waits for an in-flight round» — transport-fake с ручным deferred-промисом: `const p = engine.syncOnce('manual')`; `await engine.awaitIdle()` НЕ резолвится (проверить через флаг/`Promise.race` с timeout — использовать фейковый таймер harness'а, НЕ реальный sleep); зарезолвить deferred → `await p` → `await engine.awaitIdle()` resolves.
3. «awaitIdle after stop resolves» — start → syncOnce → stop → awaitIdle resolves (новый раунд не стартует: счётчик push-вызовов транспорта не растёт после stop).

Run: `pnpm --filter @omp/userdata exec vitest run src/sync/engine.test.ts` → новый тест 1 PASS (нет метода — FAIL: TS-ошибка «awaitIdle не существует»; это и есть RED).

- [ ] **Step 2: GREEN — добавить метод в `engine.ts`**

Точечная вставка после `stop()` (или рядом с `syncOnce`); JSDoc по контракту выше.

Run: `pnpm --filter @omp/userdata exec vitest run src/sync/engine.test.ts` → PASS.
Run: `pnpm --filter @omp/userdata test` → все зелёные.
Run: `pnpm --filter @omp/userdata typecheck` → чисто.

- [ ] **Step 3: Commit**

```bash
git add modules/userdata/src/sync/engine.ts modules/userdata/src/sync/engine.test.ts
git commit -m "feat(userdata): SyncEngine.awaitIdle for logout drain"
```

### Task 7: `UserDataStore.countOutbox()` (TDD)

**Files:**
- Modify: `modules/userdata/src/store.ts` (регионы: `pendingOps` :762, `listOpIds` :781 — прочитать ПЕРЕД правкой; mirror-паттерн)
- Test: `modules/userdata/src/store.test.ts`

**Interfaces:**
- Produces: `async countOutbox(): Promise<number>` — количество ВСЕХ pending-операций outbox'а, ВКЛЮЧАЯ held (hold-операции недоставлены → на logout они означают «есть остаток» → backup-путь, design v2 §6.2/§8).
- Consumes: существующий outbox-доступ (mirror `listOpIds`).

- [ ] **Step 1: Прочитать регионы store.ts** (`pendingOps`, `listOpIds`, `enqueue` :695, `updateOutboxOp` — найти точные сигнатуры).

- [ ] **Step 2: RED — тесты в `store.test.ts`**

1. «countOutbox is zero on fresh store» → 0.
2. «countOutbox counts enqueued ops» → enqueue 2 ops (через публичный `enqueue`, как существующие тесты) → 2.
3. «countOutbox includes held ops» → enqueue → `updateOutboxOp(opId, { hold: 'consent' })` (сигнатуру сверить с фактической; если hold выставляется иначе — использовать публичный API модуля, НЕ внутренности) → count всё ещё включает held op.
4. «countOutbox drops acked ops» → enqueue → ack/complete через публичный путь (как существующие sync-тесты) → 0. (Если публичный ack-путь сложен — опустить кейс 4 и записать в отчёт; кейсы 1-3 обязательны.)

Run: `pnpm --filter @omp/userdata exec vitest run src/store.test.ts` → FAIL (метода нет).

- [ ] **Step 3: GREEN — реализовать `countOutbox()`**

Mirror `listOpIds`: тот же доступ к outbox-store, вернуть количество (если `listOpIds` возвращает массив — `ids.length` или счётчик без аллокации — на выбор executor'а; поведение идентично).

Run: `pnpm --filter @omp/userdata exec vitest run src/store.test.ts` → PASS.
Run: `pnpm --filter @omp/userdata test` → все зелёные.
Run: `pnpm --filter @omp/userdata typecheck` → чисто.

- [ ] **Step 4: Commit**

```bash
git add modules/userdata/src/store.ts modules/userdata/src/store.test.ts
git commit -m "feat(userdata): countOutbox for logout drain decisions"
```

### Task 8: `deleteUserDataDatabase()` (TDD)

**Files:**
- Modify: `modules/userdata/src/database.ts` (open-паттерн :43-144, `userDataDatabaseName` :36-41 — mirror)
- Create: `modules/userdata/src/database.test.ts` (файла НЕТ — создать; setup через `setupIndexedDb()` из `*.testutil.ts`, как в `store.test.ts`)

**Interfaces:**
- Produces: `export function deleteUserDataDatabase(name?: string): Promise<void>` — удаляет БД целиком (все stores, включая device-local). По умолчанию имя из `userDataDatabaseName()` (per-account). Reject: `UserDataError('OPEN_FAILED', ...)` при error/blocked (код сверить с `errors.ts` — `OPEN_FAILED` существует). `index.ts` уже делает `export * from './database.js'` — реэкспорт автоматический, НЕ добавлять вручную.
- fake-indexeddb ^6 поддерживает `deleteDatabase` (проверено: devDeps модуля).

**Реализация (mirror open-паттерна database.ts):**
```ts
/** Deletes the entire user-data database (all stores, incl. device-local).
 *  Rejects with OPEN_FAILED on error/blocked — caller keeps the DB and
 *  surfaces the error (design v2 §10). Call AFTER all connections closed
 *  (store.close()); a blocked delete means another connection is open. */
export function deleteUserDataDatabase(name?: string): Promise<void> {
  const dbName = name ?? userDataDatabaseName();
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(dbName);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(new UserDataError('OPEN_FAILED', `deleteUserDataDatabase: ${dbName}`, { cause: req.error }));
    req.onblocked = () => reject(new UserDataError('OPEN_FAILED', `deleteUserDataDatabase blocked: ${dbName} (open connection?)`));
  });
}
```
(ТОЧНЫЕ формы `UserDataError`/`req.error` — сверить с фактическим open-кодом database.ts перед написанием; mirror его стиль ошибок.)

- [ ] **Step 1: RED — `database.test.ts`**

Кейсы (fake-indexeddb через `setupIndexedDb()`):
1. «deletes an existing database» — `init()` store (создаёт БД) → close → `deleteUserDataDatabase()` → resolve; повторный `init()` создаёт ПУСТУЮ БД (проверить: countOutbox === 0 / нет данных).
2. «is idempotent» — delete несуществующей БД → resolve (не reject).
3. «rejects OPEN_FAILED when blocked» — открыть соединение (upgrade держится) → `deleteUserDataDatabase()` → reject с `code === 'OPEN_FAILED'` (при открытом соединении deleteDatabase эмитит onblocked; проверить фактическое поведение fake-indexeddb 6; если blocked не эмитится — задокументировать и покрыть только error-path через фейковый indexedDB).
4. «fresh init after delete works» — сценарий logout-clear: init → write → close → delete → init → store пуст и рабочем (enqueue/countOutbox).

Run: `pnpm --filter @omp/userdata exec vitest run src/database.test.ts` → FAIL (функции нет).

- [ ] **Step 2: GREEN — реализовать в `database.ts`**

- [ ] **Step 3: Verify**

Run: `pnpm --filter @omp/userdata test` → все зелёные.
Run: `pnpm --filter @omp/userdata typecheck` → чисто.
Run: `pnpm --filter @omp/userdata build` → dist обновлён (клиент импортирует из dist!).

- [ ] **Step 4: Commit**

```bash
git add modules/userdata/src/database.ts modules/userdata/src/database.test.ts
git commit -m "feat(userdata): deleteUserDataDatabase for ADR-016 logout clearing"
```

---

## WP2 — каноничный UUIDv7 device-id (Task 9)

### Task 9: `deviceId.ts` — переключение на UUIDv7 из `@omp/userdata` (TDD)

**Files:**
- Modify: `apps/client/src/session/deviceId.ts` (v4-генератор :36-67, `hex` :24-34, `isValidDeviceId`/UUID4_RE :69-74, seam :95, файл-заголовок :1-8)
- Modify: `apps/client/src/session/deviceId.test.ts` (тест :50 «default generator saves and reloads the same UUIDv4 across stores» — ожидает v4-форму от дефолта)

**Interfaces:**
- Consumes: `createUuid7` из `@omp/userdata` (публичный экспорт; опции `CreateUuid7Options`: `randomSource` required, `now?`). НЕ использовать `defaultUuid7()`/`resolveCsprngSource()` — они читают `globalThis.crypto`, а `globalThis` в Chromium 53 ОТСУТСТВУЕТ (Chrome 71+); app-код обязан инъектить свой CSPRNG-источник (bare `crypto`, window-scope — доступен в Chromium 53, проверено существующим комментарием deviceId.ts:8).
- Produces: `DeviceIdStore.get(): string` — контракт НЕ меняется (по-прежнему `string`); persists под `omp.device.v1`.

**Решения (plan-level, по итогам fact-gathering):**
1. **Repository-First с инъекцией**: дефолтный генератор = `createUuid7({ randomSource })`, где `randomSource` — app-local fail-closed обёртка над bare `crypto.getRandomValues` (тот же паттерн, что сейчас deviceId.ts:38-43). Это переиспользование модульного генератора (не дублирование v4-кода) + platform-safe. Дизайн v2 говорит «через `defaultUuid7()`» — реализация через `createUuid7` с инъекцией SOURCE сохраняет намерение (тот же модульный генератор) и закрывает platform-gap; зафиксировать в отчёте владельцу.
2. **Валидатор принимает v4 И v7** (backward compat: существующие установки имеют v4 под `omp.device.v1`; сервер принимает любой non-empty string, 409 возникает только при коллизии deviceId между аккаунтами): `UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/` (version nibble 4 или 7).
3. **Lazy fail-closed**: дефолт — `() => createUuid7({ randomSource })()`-обёртка, throwing при первом `get()` без CSPRNG (как сейчас), НЕ при создании store.
4. **Файл-заголовок переписать**: старый комментарий «no BigInt ... so UUIDv4» становится НЕВЕРНЫМ — новый: device id = UUIDv7 через `@omp/userdata` (BigInt-free с WP1); сервер принимает любой non-empty string; Chromium 53: bare `crypto.getRandomValues` доступен, `globalThis`/`crypto.randomUUID` — НЕТ, поэтому источник инъектируется явно.
5. Удалить `createRandomUuid` + `hex` (станут мёртвым кодом). `StorageLike`-импорт и storage-логику (readPersistedDeviceId, cache, setItem с try/catch) НЕ трогать.

- [ ] **Step 1: RED — обновить `deviceId.test.ts`**

1. Тест :50 переименовать → «default generator saves and reloads the same UUIDv7 across stores»; ожидание :54 → v7-форма: `/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`.
2. Новый тест «accepts a persisted UUIDv4 id (backward compat)» — storage с валидным v4 → `createDeviceIdStore({ storage }).get()` возвращает тот же v4 (не регенерит).
3. Новый тест «accepts a persisted UUIDv7 id» — валидный v7 → возвращается как есть.
4. Существующие тесты (injected uuid, damaged/empty, no-storage, throwing storage) — НЕ трогать (injected-путь не зависит от версии).

Run: `pnpm --filter @omp/client test` → новые тесты v7-формы FAIL (дефолт ещё v4); v4-backward-compat тест PASS (валидатор ещё v4-only, v4 принимается).

- [ ] **Step 2: GREEN — переписать `deviceId.ts`**

- Импорт: `import { createUuid7 } from '@omp/userdata';` (проверить фактический путь импорта в slice-1 коде — `@omp/userdata` резолвится в `dist`; если в client уже есть пример импорта из `@omp/userdata`/`@omp/userdata-transport` — следовать ему).
- App-local CSPRNG: 
```ts
function appRandomSource(dest: Uint8Array): void {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(dest);
    return;
  }
  // Fail-closed: no CSPRNG means no usable device id (same contract as before).
  throw new Error('device-id store: crypto.getRandomValues is unavailable');
}
const defaultUuid = (): string => createUuid7({ randomSource: appRandomSource })();
```
- Seam :95: `const uuid = (opts && opts.uuid) ? opts.uuid : defaultUuid;`
- Валидатор: `UUID_RE` с `[47]` (v4+v7), комментарий обновить.
- Удалить `createRandomUuid`, `hex`. Заголовок файла — по решению 4.
- Chromium 53: app-код без `?.`/`??`/async (`.then`-стиль не нужен — здесь синхронный код; `Uint8Array`-параметр типизирован).

- [ ] **Step 3: Verify**

Run: `pnpm --filter @omp/client test` → все client-тесты зелёные (включая обновлённый deviceId.test.ts).
Run: `pnpm --filter @omp/client typecheck` → чисто.

- [ ] **Step 4: Commit**

```bash
git add apps/client/src/session/deviceId.ts apps/client/src/session/deviceId.test.ts
git commit -m "feat(client): canonical UUIDv7 device id via @omp/userdata (v4 back-compat)"
```

---

## WP4 — композиционный корень sync (Task 10–11)

### Task 10: `apps/client/src/services/userDataSync.ts` (TDD)

**Files:**
- Create: `apps/client/src/services/userDataSync.ts`
- Create: `apps/client/src/services/userDataSync.test.ts`

**Interfaces (дизайн §6.1–§6.2, contracts точные):**
```ts
import type { SyncTriggerReason } from '@omp/userdata';
import type { BackendServices } from './backend';

export type LogoutOutcome =
  | { state: 'cleared' }
  | { state: 'unpushed'; count?: number };

export interface UserDataSyncServices {
  start(reason: SyncTriggerReason): void;
  handleLogout(): Promise<LogoutOutcome>;
  exportBackup(): Promise<string>;
  getSyncError(): Error | null;
}

export interface CreateUserDataSyncOptions {
  services: BackendServices;
  /** IDBFactory; default — bare `indexedDB` (Chromium 53-safe, typeof-guard).
   *  ДИЗАЙН §6.1 говорит `globalThis.indexedDB`, но globalThis в Chromium 53
   *  НЕТ — план-решение: bare `indexedDB` с guard; absent → fail-safe ошибка
   *  в getSyncError(), логин не блокируется. */
  factory?: IDBFactory;
  /** Bare semver для SyncEngineOptions.clientVersion; default вычисляется
   *  из APP_VERSION (design §8): снять leading 'v', валидировать
   *  /^\d+\.\d+\.\d+$/, иначе undefined (legacy). Экспортировать helper
   *  resolveClientVersion(version: string): string | undefined для тестов. */
  clientVersion?: string;
  /** TEST SEAMS (design §9: «seam-фабрики store/engine инъектируются, без
   *  vi.mock и без fake-indexeddb»). Production-дефолты — реальные импл. */
  seams?: UserDataSyncSeams;
}

export interface UserDataSyncSeams {
  openStore(accountId: string, factory: IDBFactory): Promise<StoreSeam>;
  createEngine(store: StoreSeam, api: SyncApiSeam, opts: EngineOptsSeam): EngineSeam;
  deleteDatabase(name: string): Promise<void>;
}
// StoreSeam = { init(accountId): Promise<void>; close(): void;
//   countOutbox(): Promise<number>; exportAll(): Promise<ExportBundle> }
//   — UserDataStore структурно совместим (сигнатуры проверены:
//   init(accountId: string): Promise<void> store.ts:611, close(): void :634,
//   exportAll(): Promise<ExportBundle> :1629, countOutbox — Task 7).
// EngineSeam = { start(): void; stop(): void;
//   syncOnce(reason?: SyncTriggerReason): Promise<SyncResultLike>;
//   awaitIdle(): Promise<void> } — SyncEngine структурно совместим.
// SyncApiSeam = services.transport (UserDataTransport extends SyncApi).
```

**Ключевые факты (проверены, не перепроверять):**
- `BackendServices` (backend.ts:23-37): `session` (Session = `{token, accountId}`, sessionStore.ts:11-14), `transport: UserDataTransport` (тот же объект → SyncEngine), `deviceId` (DeviceIdStore), `waitForLoginRegistration()` (resolves immediately без fresh login; логин СТАВИТ loginRegistration до onLoggedIn), `getRegistrationError()`, `ensureDeviceRegistered()` (никогда не reject — errors records), `logout()` (никогда не reject).
- `SyncEngine` (engine.ts:121): `constructor(store: UserDataStore, api: SyncApi, opts: SyncEngineOptions)`; `deviceId` required; `clientVersion?: string`; `syncOnce(reason?)` никогда не reject, coalesces; `start()` идемпотентен (interval + online listener, БЕЗ немедленного sync); `stop()` чистит таймеры/лисенеры, in-flight дожимает; `awaitIdle()` — Task 6.
- `UserDataStore` options (store.ts:506-525): `factory` required; `randomId?`, `uuidProvider?` инъектируются; дефолты (`crypto.randomUUID`, `defaultUuid7`) НЕ Chromium 53-safe (`randomUUID` — Chrome 92+, `globalThis` — Chrome 71+) → сервис ОБЯЗАН инъектить `randomId`/`uuidProvider` из `createUuid7({ randomSource: appCsprngSource })` (тот же app-local CSPRNG-паттерн, что Task 9; один генератор на сервис).
- `store.init(accountId)` сам открывает per-account БД (`openUserDataDatabase`, store.ts:611-622); идемпотентен для того же accountId; для ДРУГОГО accountId — close+reopen. `close(): void` синхронный.
- `deleteUserDataDatabase(name?: string)` — Task 8; имя: `userDataDatabaseName(accountId)` = `omp-userdata-<accountId>` (database.ts:36-41).
- `APP_VERSION = 'v0.1.0'` (version.ts); transport СВОЙ 'v' снимает сам (backend.ts:69 `clientVersion: APP_VERSION`) — engine clientVersion считается в сервисе (design §8).
- Chromium 53 app-код: `.then`-цепочки, без async/await/`?.`/`??`/object spread (правило репо + backend.ts:4-5).

**Поведение (дизайн §6.1–§6.2, план-решения из fact-gathering):**
- `start(reason)`:
  1. `startInFlight` guard + идемпотентность на accountId: `startedAccountId === accountId && engine !== undefined` → no-op (защита от двойного запуска из двух путей App; startedAccountId ставится ТОЛЬКО на успех — при ошибке ретрай возможен).
  2. Сессии нет (`session.get() === null`) → no-op.
  3. Gate: `services.waitForLoginRegistration().then(...)`; затем `services.getRegistrationError() !== null` (включая 409) → sync НЕ запускаем (ошибка уже в backend; ретрай при следующем старте/логине), `startInFlight` сброшен.
  4. Иначе: leftover-store (`storeRef !== undefined`) → `storeRef.close()` (разрыв старой connections после unpushed-логаута); `factory` absent → записать ошибку в syncError (fail-safe), no-op; `seams.openStore(accountId, factory)` → `store.init(accountId)` → `seams.createEngine(store, services.transport, { deviceId: services.deviceId.get(), clientVersion })` → `startedAccountId = accountId` → `engine.start()` → `void engine.syncOnce(reason)`.
  5. ЛЮБАЯ ошибка (openStore/init/createEngine) → запись в syncError; partial-state НЕ оставляем (store.close() если создан; engine не создаётся/сбрасывается); логин не блокируется; `startInFlight` сброшен.
- `handleLogout()` (вызывается ДО `services.logout()`, пока токен жив):
  1. engine/store не инициализированы (start падал) → reset → `{ state: 'cleared' }` no-op (design §6.2 step 5).
  2. `engine.stop()` → `engine.awaitIdle()` → финальный `engine.syncOnce('manual')` (best-effort push остатка; bounded XHR-таймаутами; total time bound НЕ ставим — решение владельца).
  3. `count = await store.countOutbox()`:
     - `count === 0` → `store.close()` → `seams.deleteDatabase(userDataDatabaseName(accountId))` → reset → `{ state: 'cleared' }`. Ошибка delete (blocked и т.п.) → записать syncError → `{ state: 'unpushed', exportAvailable: false }` (без count): стор НЕ переоткрывается — same-name open ждёт в connection queue за queued delete (spec §2.8.2) и увидит пустую БД; retention НЕ гарантируется — queued delete стирает БД после закрытия блокирующих соединений (spec §5.3); Settings не предлагает экспорт; кросс-табная координация writers/deletion — follow-up (design §10).
     - `count > 0` → БД НЕ удаляем; store НЕ закрываем (нужен для `exportBackup()`); reset engine-состояния (startedAccountId/engine), storeRef ОСТАВЛЯЕМ → `{ state: 'unpushed', count }`.
  4. Ошибка любого шага (включая countOutbox throw) → записать syncError; conservative `{ state: 'unpushed' }` (count неизвестен — UI рендерит счётчик только когда present); handleLogout НЕ бросает (logout выполняется всегда — fail-safe срез 1).
- `exportBackup()`: storeRef есть → `store.exportAll()` → `JSON.stringify(bundle, null, 2)` (форматированный JSON для tv/mobile overlay; desktop blob тоже принимает). Store нет → reject с Error('exportBackup: store is not initialized').
- `getSyncError()`: internal `syncError` (последняя ошибка start/logout/export-путь не пишет — export reject'ится напрямую).
- Reset при unpushed-_logout: `startedAccountId = null; engine = undefined; startInFlight = false;` — storeRef живёт до следующего start() (тот закрывает leftover) или до unmount.

- [ ] **Step 1: RED — `userDataSync.test.ts`**

Fake seams (record calls; без vi.mock, без fake-indexeddb):
```ts
// скелет фейков
function makeStoreSeam(countOutboxResult: number | Error = 0) { ... init/close/countOutbox/exportAll ... }
function makeEngineSeam() { ... start/stop/syncOnce/awaitIdle (resolved SyncResult-likes) ... }
function makeServices(overrides): BackendServices { ... session: {get: () => ({token:'t', accountId:'acc-1'})}, transport: {}, deviceId: {get: ()=>'dev-1'}, waitForLoginRegistration: () => Promise.resolve(), getRegistrationError: () => null, ... }
```
Кейсы (design §9 + план-решения):
1. registration gate: `getRegistrationError() !== null` → `start('app-start')` → после микрозадач seams.openStore НЕ вызван; `getSyncError()` — не установлена ошибка сервиса (ошибка в backend); engine не создан.
2. happy path: `start('app-start')` → openStore('acc-1', factory), store.init('acc-1'), createEngine(store, transport, {deviceId:'dev-1', clientVersion:'0.1.0'}), engine.start(), engine.syncOnce('app-start') — все вызовы записаны.
3. идемпотентность: два `start()` для того же accountId → openStore вызван ОДИН раз.
4. handleLogout count=0 → engine.stop, awaitIdle, syncOnce('manual'), countOutbox, store.close, deleteDatabase('omp-userdata-acc-1') → `{ state: 'cleared' }`.
5. handleLogout count=3 → `{ state: 'unpushed', count: 3 }`; close/delete НЕ вызваны; `exportBackup()` → JSON-строка (exportAll вызван).
6. handleLogout без start → `{ state: 'cleared' }`, seams не дёргаются.
7. countOutbox reject → `{ state: 'unpushed' }` (без count) + `getSyncError() !== null`.
8. deleteDatabase reject (blocked) → `{ state: 'cleared' }` + `getSyncError() !== null`.
9. `resolveClientVersion`: `'v0.1.0'` → `'0.1.0'`; `'0.1.0'` → `'0.1.0'`; `'garbage'` → `undefined`; `''` → `undefined`.
10. factory absent (seams.openStore не должен вызываться) → `getSyncError() !== null`; start не бросает.
11. повторный start после unpushed-handleLogout (тот же accountId) → openStore вызван ВТОРИЧНО (leftover-store закрыт: store.close записан до повторного open).

Run: `pnpm --filter @omp/client test` → новые тесты FAIL (модуля нет).

- [ ] **Step 2: GREEN — реализовать `userDataSync.ts`**

Структура: factory-функция `createUserDataSync(opts)` с внутренним замыканием state (`storeRef`, `engineRef`, `startedAccountId`, `startInFlight`, `syncError`); production-дефолты seams: `openStore = (accountId, factory) => { const store = new UserDataStore({ factory, randomId: uuid7, uuidProvider: uuid7 }); return store.init(accountId).then(() => store); }` (ВАЖНО: при reject init — store.close() и reject), `createEngine = (store, api, o) => new SyncEngine(store, api, o)`, `deleteDatabase = deleteUserDataDatabase`; `appCsprngSource`/`uuid7` — как Task 9 (bare `crypto`, fail-closed); `factory` default: `typeof indexedDB !== 'undefined' ? indexedDB : undefined`.
Типы seams — структурные (UserDataStore/SyncEngine совместимы; SyncResultLike = минимальный `{ ok: boolean; error: string | null }` или полный SyncResult — выбрать по фактическому использованию в сервисе; handleLogout использует только ok/error? — НЕТ: syncOnce('manual') результат не читается (best-effort) → SyncResultLike можно не экспортировать, seam возвращает `Promise<unknown>`... НЕТ: типизировать аккуратно — `Promise<SyncResult>` импортируемый из модуля не нужен; определить локальный минимальный интерфейс).
Импорт типов: `import type { SyncTriggerReason, ExportBundle, SyncApi } from '@omp/userdata';` + values: `import { UserDataStore, SyncEngine, deleteUserDataDatabase, userDataDatabaseName, createUuid7 } from '@omp/userdata';` (пути/экспорты сверить с `modules/userdata/src/index.ts`).

- [ ] **Step 3: Verify**

Run: `pnpm --filter @omp/client test` → все client-тесты зелёные.
Run: `pnpm --filter @omp/client typecheck` → чисто.

- [ ] **Step 4: Commit**

```bash
git add apps/client/src/services/userDataSync.ts apps/client/src/services/userDataSync.test.ts
git commit -m "feat(client): userDataSync composition root (registration gate, logout drain, backup export)"
```

### Task 11: Wiring в `App.tsx` + проп `sync` через `Shell` (дизайн §6.4)

**Files:**
- Modify: `apps/client/src/App.tsx` (imports :8-31, `services` useState :88-93, initial-mount effect :101-117, render :135-161)
- Modify: `apps/client/src/components/Shell.tsx` (`ShellProps` :45-61, `<SettingsScreen>` :253-260)
- Modify: `apps/client/src/components/SettingsScreen.tsx` (`SettingsScreenProps` :23-30 — ТОЛЬКО добавление пропа; UI-логика — Task 13)

**Факты (проверены, не перепроверять):**
- `isInitialMount` ref :101; initial-mount effect :107-117: при `loggedIn` (returning session) вызывает `services.ensureDeviceRegistered().catch(log)` — fire-and-forget.
- fresh login: `LoginScreen.onLoggedIn` → `setLoggedIn(true)` (:155); login() уже стартовал регистрацию внутри (`loginRegistration = performRegistration()`, backend.ts:140) — повторная регистрация НЕ нужна, только `sync.start('account-login')` (сервис сам ждёт `waitForLoginRegistration()`).
- `Shell` рендерит `<SettingsScreen>` с пропами settings/language/translate/services/onLoggedOut/formFocus (:253-260); `platform` уже есть в `ShellProps` (:46) — прокинуть в SettingsScreen (нужен Task 13 для export-пути desktop vs tv/mobile).
- Компонентных тестов в apps/client НЕТ (все тесты `.test.ts`) — wiring проверяется typecheck + логикой сервиса (Task 10) + manual smoke; НЕ создавать тест-инфру.

**Изменения:**
1. `App.tsx`: `import { createUserDataSync, type UserDataSyncServices } from './services/userDataSync';`
2. Ленивый sync-сервис рядом с services (:88-93):
```ts
const [sync] = useState<UserDataSyncServices>(() =>
  createUserDataSync({ services }),
);
```
   (services стабилен — useState initializer; createUserDataSync НЕ трогает IndexedDB при создании — только closure; factory-default `typeof indexedDB !== 'undefined'` вычисляется лениво при первом start().)
3. Initial-mount effect (returning session) — заменить тело :108-116:
```ts
if (isInitialMount.current) {
  isInitialMount.current = false;
  if (loggedIn) {
    services
      .ensureDeviceRegistered()
      .then(() => {
        sync.start('app-start');
      })
      .catch(() => {
        // best-effort (slice-1 поведение): ошибка регистрации логируется
        // backend'ом (getRegistrationError) и surfaced в Settings; sync
        // не стартует — ретрай при следующем старте/логине.
        console.error('[omp] device registration failed at startup');
      });
  }
  return;
}
```
   Зависимости effect'а: `[services, sync, loggedIn]`. Splash НЕ блокируется (IndexedDB не в splash; start асинхронен внутри).
4. Новый effect — fresh login (transient `loggedIn` false→true после initial mount):
```ts
useEffect(() => {
  if (isInitialMount.current) {
    return; // mount-путь обработан initial-mount effect'ом выше
  }
  if (loggedIn) {
    sync.start('account-login');
  }
}, [sync, loggedIn]);
```
   Двойной запуск исключён ДВУМЯ барьерами: (а) guard'ом mount-рефа; (б) сервисной идемпотентностью на accountId (Task 10) — даже при гонке двух путей второй start() — no-op.
5. Render: `<Shell ... sync={sync} />` (:139-150); LoginScreen НЕ меняется (дизайн §6.4).
6. `Shell.tsx`: `ShellProps` += `sync: UserDataSyncServices;` (+ import type); прокинуть `sync={props.sync}` в `<SettingsScreen>` (:253-260) И `platform={props.platform}` (для Task 13).
7. `SettingsScreen.tsx`: `SettingsScreenProps` += `sync: UserDataSyncServices; platform: Platform;` (+ import type). UI НЕ меняем (Task 13) — только пропсы, чтобы commit'ы оставались атомарными.

- [ ] **Step 1: Implement (wiring; RED-фаза не применима — нет компонентных тестов)**

Правки 1-7 выше. Chromium 53: `.then`-цепочки, без async/await/`?.`.

- [ ] **Step 2: Verify**

Run: `pnpm --filter @omp/client typecheck` → чисто.
Run: `pnpm --filter @omp/client test` → все клиентские тесты зелёные (регрессий нет).
Run: `pnpm --filter @omp/client lint` → чисто.
Manual smoke (в отчёт): `pnpm --filter @omp/client dev` → логин → console без ошибок IndexedDB; повторный старт с сессией → registration → sync start (сетевой запрос pull виден в Network при запущенном backend; без backend — ошибка зафиксирована в syncError, UI не падает).

- [ ] **Step 3: Commit**

```bash
git add apps/client/src/App.tsx apps/client/src/components/Shell.tsx apps/client/src/components/SettingsScreen.tsx
git commit -m "feat(client): wire userDataSync into App lifecycle (app-start, account-login)"
```

---

## WP5 — logout UI + i18n (Task 12–13)

### Task 12: i18n-ключи ru/en (дизайн §7)

**Files:**
- Modify: `apps/client/src/i18n/catalog.ts` (ru-блок `settings.account.*` :70-74; en-блок :144-148 — прочитать ОБА региона перед правкой)

**Ключи (дизайн §7: 6 ключей + 1 plan-level добавление `settings.account.exportClose` для overlay-закрытия; БЕЗ интерполяции — translate() не поддерживает, i18n.ts:3; числа рендерим отдельным элементом):**

| key | ru | en |
|---|---|---|
| `settings.account.unpushedWarning` | Есть данные, не синхронизированные с сервером. Они останутся на устройстве и синхронизируются при следующем входе в этот аккаунт. Рекомендуем экспортировать backup. | Some data is not synced with the server. It stays on this device and syncs the next time you sign in to this account. We recommend exporting a backup. |
| `settings.account.exportBackup` | Экспортировать backup | Export backup |
| `settings.account.logoutWithoutExport` | Выйти без экспорта | Sign out without export |
| `settings.account.syncing` | Синхронизируем… | Syncing… |
| `settings.account.exported` | Backup экспортирован | Backup exported |
| `settings.account.deviceConflict` | Устройство привязано к другому аккаунту — требуется перепривязка | Device is bound to another account — re-pairing required |
| `settings.account.exportClose` | Закрыть | Close |

- [ ] **Step 1: Добавить ключи в ОБА каталога (ru + en) ОДНИМ изменением** (правило паритета: каталог проверяется тестом `i18n.test.ts:58` «keeps ru and en key sets in parity»).

- [ ] **Step 2: Verify**

Run: `pnpm --filter @omp/client test` → паритет-тест зелёный на новые ключи.
Run: `pnpm --filter @omp/client typecheck` → чисто.

- [ ] **Step 3: Commit**

```bash
git add apps/client/src/i18n/catalog.ts
git commit -m "feat(client): i18n keys for logout sync flow (ru/en parity)"
```

### Task 13: `SettingsScreen` — logout flow, unpushed-warning, backup-экспорт, 409-статус (дизайн §6.3 + WP2 surfacing)

**Files:**
- Modify: `apps/client/src/components/SettingsScreen.tsx` (props :23-30, reg-status effect :62-82, `handleLogout()` :92-104, Account-секция :113-142)
- Create: `apps/client/src/services/backupDelivery.ts` + `backupDelivery.test.ts` (чистый helper — доставляемость/summary; DOM-обвязка остаётся в компоненте)
- Modify: `apps/client/src/styles/styles.css` (минимальное дополнение — см. ниже)

**Факты (проверены):**
- `handleLogout()` сейчас (:92-104): `services.logout().then(log getLogoutError; onLoggedOut())`.
- regStatus-effect (:62-82) подписан на `subscribeRegistration`; `getRegistrationError()` доступен.
- `DeviceRegistrationError` — класс с `code` (errors.ts:84 модуля; экспортируется из `@omp/userdata`); 409 → `code === 'device_account_conflict'` (сверить фактическое значение константы в transport/userdata при написании).
- CSS: классы `omp-settings__row`, `omp-settings__text`, `omp-settings__button` используются в TSX (:117-140) но ОТСУТСТВУЮТ в styles.css (существующий пробел среза 1) — Task 13 добавляет минимальные определения + новые классы overlay (минимально, в стиле существующих `omp-settings__*`).
- Platform-адаптер primitives НЕ имеют download/share (§1.3 дизайна) — доставка по `props.platform`.

**Изменения:**
1. Состояния: `logoutBusy: boolean`, `logoutOutcome: 'cleared' | { state: 'unpushed'; count?: number } | null`, `exportState: null | { text: string | null; summary: string | null }` (text — полный JSON для overlay; summary — строка-сводка при bundle > ~200 КБ на tv/mobile), `exportedShown: boolean`.
2. `handleLogout()` → async-поток (.then-цепочки, Chromium 53):
   - `setLogoutBusy(true)`; статус «Синхронизируем…» (`settings.account.syncing`) в Account-секции;
   - `props.sync.handleLogout().then((outcome) => { if outcome.state === 'cleared' → finishLogout(); else → setLogoutOutcome(outcome) + setLogoutBusy(false); })`;
   - `finishLogout()`: `props.services.logout().then(...)` — лог `getLogoutError()` как сейчас (:98-101) → `props.onLoggedOut()`.
3. Unpushed-блок (inline, БЕЗ модалки — TV d-pad friendly): в Account-секции при `logoutOutcome.state === 'unpushed'`: текст `settings.account.unpushedWarning`; если `count !== undefined` — число отдельным элементом (`<span class="omp-settings__text">` + `{String(count)}` — интерполяции нет); кнопки `[Экспортировать backup]` (`settings.account.exportBackup`) / `[Выйти без экспорта]` (`settings.account.logoutWithoutExport`). Обе кнопки: export → `props.sync.exportBackup().then(deliver)`; «без экспорта» → `finishLogout()`. Экспорт успешно доставлен → показать `settings.account.exported` → `finishLogout()`.
4. `backupDelivery.ts` (чистый, тестируемый):
   - `formatBackupJson(bundle: ExportBundle): string` → `JSON.stringify(bundle, null, 2)`;
   - `summarizeBackup(bundle: ExportBundle): string` → строка «stores + число строк» (формат: `name: N rows` по строкам, без i18n — техническая сводка; language-neutral);
   - `shouldShowSummary(text: string): boolean` → `text.length > 200_000` (порог ~200 КБ, дизайн §6.3);
   - DOM-доставка (в компоненте, НЕ в helper'е): desktop (`props.platform === 'desktop'`) → blob URL + `<a download="omp-backup-<accountId>.json">` + click + revokeObjectURL (Chromium 53 desktop: URL.createObjectURL/revokeObjectURL + a[download] доступны — проверить в smoke); tv/mobile → overlay: scrollable `<pre>` с text ИЛИ summary при `shouldShowSummary` + кнопка `settings.account.exportClose` (register в formFocus как остальные controls).
5. 409-статус: в regStatus-effect расширить: если ошибка — `error instanceof DeviceRegistrationError && error.code === '<фактическая константа 409>'` → отдельный статус `regStatus === 'conflict'` → текст `settings.account.deviceConflict` (вместо generic `deviceError`). Импorth: `import { DeviceRegistrationError } from '@omp/userdata';` (value-import; сверить экспорт в index.ts).
6. `getSyncError()`-surfacing: в Account-секции — если `props.sync.getSyncError() !== null` и нет активного unpushed-блока → строка статуса (console-лог уже есть в сервисе; UI: минимальный текст через существующий `settings.account.deviceError`? — НЕТ: не переиспользовать врать-ключ; вариант: syncError НЕ показываем в UI этого среза (fail-safe: ошибка уже в console + backend-status), зафиксировать в отчёте как решение; UI-ключ для syncError — follow-up с общим export/backup UI).
7. CSS (styles.css): минимальные определения `.omp-settings__row`, `.omp-settings__text`, `.omp-settings__text--error/--pending`, `.omp-settings__button`, `.omp-settings__overlay`, `.omp-settings__overlay pre` (scrollable, max-height), в стиле существующих правил (:469-560); touch-target правило репо (>= 40 px, mobile TZ 6) для новых кнопок.

**Тесты (backupDelivery.test.ts — единственная тест-цель):**
1. `formatBackupJson` — валидный JSON с переносами (bundle-фикстура: 1-2 stores);
2. `summarizeBackup` — содержит имена сторов и числа строк;
3. `shouldShowSummary` — граница: длина === 200_000 → false; 200_001 → true.

- [ ] **Step 1: RED — `backupDelivery.test.ts`** → FAIL (модуля нет).
- [ ] **Step 2: GREEN — `backupDelivery.ts` + правки SettingsScreen/styles.css (пункты 1-7).**
- [ ] **Step 3: Verify**

Run: `pnpm --filter @omp/client test` → зелёные (включая новые backupDelivery + паритет i18n).
Run: `pnpm --filter @omp/client typecheck` → чисто.
Run: `pnpm --filter @omp/client lint` → чисто.
Manual smoke (в отчёт): logout с пустым outbox → сразу login-screen; logout с остатком (offline-операция заранее) → warning + 2 кнопки; «без экспорта» → logout выполнен; export на desktop → файл скачан; export на tv/mobile (эмуляция platform=tv в dev) → overlay.

- [ ] **Step 4: Commit**

```bash
git add apps/client/src/components/SettingsScreen.tsx apps/client/src/services/backupDelivery.ts apps/client/src/services/backupDelivery.test.ts apps/client/src/styles/styles.css
git commit -m "feat(client): logout sync flow UI (drain status, unpushed warning, backup export, 409 status)"
```

---

## WP6 — документация (Task 14)

### Task 14: ADR-030 / ADR-016 / Module Catalog / client README / модуль `@omp/userdata` (дизайн §11)

**Файлы и точные регионы (проверены; окончания строк — КРИТИЧНО):**

| Файл | Endings | Регионы |
|---|---|---|
| `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` | **CRLF (729)** — минимальные вставки, байтовая верификация после | статус app-wiring :154-162 (срез 1 + «Pairing, SyncEngine+IndexedDB на клиенте и apps/mobile — отдельные ТЗ») |
| `docs/knowledge/11-ADR/ADR-016 Device User Data Store.md` | LF (109) | п.6 Decision :70 («Logout/смена аккаунта…»), Implementation/Migration :99 |
| `docs/knowledge/04-Modules/Module Catalog.md` | **CRLF (32)** | строка :26 «User Data … proposed», :27 «User Data Transport … in-progress» |
| `apps/client/README.md` | LF (47) | :18-19 (device id UUIDv7 — после Task 9 становится ФАКТОМ), :39-47 «Вне этого среза» (п. «SyncEngine + локальное IndexedDB-хранилище» — ВЫПОЛНЕН этим срезом) |
| `docs/knowledge/04-Modules/` (новый файл `User Data.md`) | создать по шаблону Module (Catalog :32: «создавать страницу модуля после появления реального scope» — scope есть: модуль реализован, 283+ теста) | — |

**Содержание (дизайн §11):**
1. **ADR-030** — новый статус-абзац (после :158, до :159 «Ветка feat/app-wiring…» — обновить и эту фразу): app-wiring срез 2 выполнен — SyncEngine + IndexedDB на клиенте (`userDataSync` composition root: registration gate, идемпотентный start, logout drain + ADR-016 §6 очистка, backup-экспорт с overlay-fallback для tv/mobile); device-id app-level — UUIDv7 (re-explicit: D4.1 НЕ менялся — тот же инъектированный CSPRNG, тот же layout, fail-closed; BigInt-free реализация — guard-тест + dist-скан как барьеры). PR-ссылку вставить ПОСЛЕ создания PR (placeholder «PR — по готовности» оставить до merge-решения владельца; НЕ выдумывать номер).
2. **ADR-016** — п.6/Implementation: §6 реализован в client-срезе 2 (очистка после push; при остатке — предупреждение + backup-экспорт; полное удаление per-account БД `omp-userdata-<accountId>` при count===0; blocked/error → fail-safe, БД остаётся).
3. **Module Catalog** — :26 User Data: proposed → implemented (модуль + транспорт-контракт реализованы, тесты); :27 User Data Transport: in-progress → implemented (PR #64 смерджён 2026-12-21 — факт из ADR-030 :132). Добавить ссылку на новую страницу `User Data.md`.
4. **`04-Modules/User Data.md`** (новый, по шаблону Module: contracts, зависимости, платформы, permissions, тесты, владелец): публичный API модуля — акцент на новые: `SyncEngine.awaitIdle()`, `UserDataStore.countOutbox()`, `deleteUserDataDatabase(name?)`, `userDataDatabaseName(accountId)`, `createUuid7`/`defaultUuid7`; internal `compareDecimalStrings` (decimal.ts — НЕ public API, не реэкспортируется); BigInt-free baseline (guard-тест `bigint-guard.test.ts` + dist-скан); Chromium 53: модуль НЕ трогает `globalThis` в production-путях кроме `resolveCsprngSource` (inject-only path) — app инъектит randomId/uuidProvider.
5. **`apps/client/README.md`** — новый раздел «Sync (ADR-030 app-wiring, срез 2)»: storage keys (`omp-userdata-<accountId>` IndexedDB per-account; `omp.device.v1` UUIDv7 per-install, переживает смену аккаунта); жизненный цикл engine (start: app-start/account-login после registration gate; interval 5 мин + online; stop на logout); logout flow (drain → final push → countOutbox → cleared: удаление БД / unpushed: warning + backup-экспорт, данные досинхронизируются при следующем входе в тот же аккаунт); 409 device_account_conflict → статус + sync откладывается (перепривязка — follow-up). Убрать из «Вне этого среза» пункт SyncEngine+IndexedDB (выполнен); остальные follow-up'ы оставить.
6. **Dashboard/Roadmap** — НЕ трогать (дизайн §11: «только если статус фазы меняется по факту» — фаза app-wiring не формализована в Dashboard как отдельная строка; проверить при работе: если есть строка про userdata-клиент — обновить статус минимально).

**Процедура (правило репо — CRLF-файлы):**
- Для ADR-030 и Module Catalog (CRLF): правки минимальными вставками; ПОСЛЕКаждая правка — байтовая верификация (ноль LF-only строк не появилось; BOM отсутствует; UTF-8 валиден). Использовать `edit` с точным oldString (инструмент сохраняет окончания строк) + финальная проверка скриптом:
```bash
node -e "const b=require('fs').readFileSync('<file>'); let crlf=0,lf=0; for(let i=0;i<b.length;i++){if(b[i]===10){if(i>0&&b[i-1]===13)crlf++;else lf++;}} console.log('CRLF='+crlf+' LF='+lf+' BOM='+(b[0]===0xEF&&b[1]===0xBB&&b[2]===0xBF));"
```
  Ожидание для ADR-030: CRLF = 729 + число новых строк, LF = 0. Для Catalog: аналогично (было 32/0).
- ADR-016, README, новый User Data.md — LF (новый файл создать с LF).

- [ ] **Step 1: Правки 1-5 (+ проверка 6).**
- [ ] **Step 2: Verify** — байтовые проверки endings для всех тронутых файлов; `git diff --stat` — только целевые файлы; прочитанная выжимка каждого изменённого региона (read-инструмент) — нет искажений кириллицы.
- [ ] **Step 3: Commit**

```bash
git add "docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md" "docs/knowledge/11-ADR/ADR-016 Device User Data Store.md" "docs/knowledge/04-Modules/Module Catalog.md" "docs/knowledge/04-Modules/User Data.md" apps/client/README.md
git commit -m "docs: ADR-030 slice 2 status, ADR-016 logout clearing, User Data module page, client README sync section"
```

---

## Итоговая верификация (Task 15)

**Files:** read-only (проверки); отчёт владельцу.

- [ ] **Step 1: Полный workspace-прогон**

```bash
pnpm -r test
pnpm -r typecheck
pnpm -r lint
pnpm -r build
```
(Если какой-то скрипт отсутствует в пакете — пропустить с пометкой в отчёт; НЕ добавлять скрипты.)

- [ ] **Step 2: Build-верификация baseline (дизайн §3.4/§9)**

1. `pnpm --filter @omp/client... build` — БЕЗ TOLERATED_TRANSFORM/warnings о chrome53-транспиляции (warning = провал).
2. Скан dist на BigInt-литералы и конструкции:
```bash
node -e "const fs=require('fs');const path=require('path');const roots=['apps/client/dist'];let hits=0;function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(/\.(js|mjs)$/.test(e.name)){const s=fs.readFileSync(p,'utf8');const m=s.match(/BigInt|(?<![A-Za-z0-9_])\d+n(?![A-Za-z0-9_.])/g);if(m){hits+=m.length;console.log(p+': '+[...new Set(m)].join(','));}}}}roots.forEach(r=>{if(fs.existsSync(r))walk(r);});console.log('bigint hits: '+hits);"
```
   Ожидание: `bigint hits: 0`. (Регексп допускает `123n`-литералы вне identifier-контекста; ложные срабатывания на минифицированном коде — разобрать вручную, если есть.)
3. `pnpm --filter @omp/userdata build` — dist модуля пересобран (клиент импортирует из dist; Task 8 уже требовал, здесь — финальный контроль).

- [ ] **Step 3: Git-состояние**

`git log --oneline main..HEAD` (или от базовой точки среза) — ожидаемые коммиты: Tasks 2-14 (по одному на задачу, conventional, explicit-path adds). `git status` — незакоммичен только план/дизайн (.planning/, docs/superpowers/) — они НЕ включаются в feature-коммиты (решение: план/дизайн коммитятся отдельным `docs:` коммитом по явному разрешению владельца — спросить в отчёте, НЕ коммитить автоматически).

- [ ] **Step 4: Отчёт владельцу (формат AGENTS.md)**

1. Результат (по WP). 2. Изменённые файлы (сводно). 3. Проверки и ФАКТИЧЕСКИЕ результаты (тесты: числа; typecheck/lint/build: вывод; dist-скан: hits). 4. Обновлённая документация. 5. Ограничения/риски/follow-up: Chromium 53 built-in gaps (`Object.entries` Chrome 54+, `padStart` 57+, ESM 61+ — Vite target транспилирует только синтаксис; TV-client-phase: legacy-bundling + полифиллы — задокументировать в User Data.md/README как известный риск); pairing/ре-привязка; reconciliation UI; WS/playback/watchlist триггеры; mobile wiring; HttpPort abort/cancel; platform-native backup-доставка; общий export/backup UI; syncError UI-ключ; PR/merge — только по явному разрешению владельца.

---

## Self-Review Notes (выполнено при написании)

- **Spec coverage**: дизайн §3 (WP1 BigInt-free) → Tasks 2-5; §4 (WP3 additive API: awaitIdle/countOutbox/deleteUserDataDatabase) → Tasks 6-8; §5 (WP2 device-id v7 + 409) → Task 9 (+ 409-статус в Task 13); §6 (WP4: compose/start/handleLogout/exportBackup + App wiring) → Tasks 10-11; §6.3+§7 (WP5: logout UI + i18n) → Tasks 12-13; §8 (clientVersion) → Task 10 (`resolveClientVersion`) + Task 11; §11 (WP6 документация) → Task 14; §12 (порядок и проверка) → Task 15. Все разделы дизайна покрыты task'ами; «вне границ» (§2) нигде не реализуются.
- **Type consistency**: `BackendServices` (backend.ts:23-37) — единый источник для Tasks 10-11 (поля session/transport/deviceId/waitForLoginRegistration/getRegistrationError/ensureDeviceRegistered/logout — сигнатуры прочитаны из файла, не по памяти); `SyncEngine` constructor `(store, api, opts)` + `SyncTriggerReason` ('app-start'|'account-login'|'manual' — engine.ts:34-43); `UserDataStoreOptions` (factory/randomId/uuidProvider — store.ts:506-525); `Session = {token, accountId}` (sessionStore.ts:11-14); seams структурно совместимы с UserDataStore/SyncEngine (init :611, close :634, exportAll :1629 — строки проверены); `ExportBundle.stores` — types.ts:460-465; `DeviceRegistrationError.code` — errors.ts:84.
- **Platform honesty**: план ФИКСИРУЕТ расхождения дизайна с реальностью Chromium 53 и plan-решения: (1) `globalThis` отсутствует в Chromium 53 → bare `indexedDB`/`crypto` с typeof-guard вместо `globalThis.indexedDB` (Task 10); (2) `defaultUuid7()`/`resolveCsprngSource()` не используются в app-коде (читают globalThis) → `createUuid7({ randomSource })` с инъекцией (Tasks 9-10) — намерение дизайна (тот же модульный генератор) сохранено; (3) built-in gaps (`Object.entries`, `padStart`, ESM) — НЕ решаются в этом срезе (Vite target = только синтаксис), задокументированы как известный риск + TV-client-phase follow-up (Task 15 отчёт).
- **Behavior-preservation WP1**: 283 существующих теста модуля — safety net без правок; guard-тест (Task 4) + dist-скан (Task 15) — два независимых барьера; арифметика лимбов выведена из фактического кода uuid.ts (rand big-endian, 74-битная маска, overflow → ms+1+reseed, НЕ throw) — Task 2 содержит проверенные формулы.
- **Пропорция**: план ≈ дизайн × 1.7 — приемлемо: 14 TDD-тасков + верификация; каждый task — атомарный коммит с explicit-path add (правило репо: nunca stage phantom/.qwen/).
- **Известные пробелы, осознанно оставленные executor'у** (не упущения): точная сигнатура `updateOutboxOp(opId, {hold})` (Task 7 Step 2 — «сверить с фактической»); фактическая константа 409 code (Task 13 — «сверить при написании»); поведение fake-indexeddb 6 blocked-эмита (Task 8); SyncResultLike-типизация seam (Task 10 Step 2 — «типизировать аккуратно»). Каждый помечен в тексте task'а как обязательная сверка перед правкой.
- **Порядок выполнения**: WP1 → WP3 → WP2 → WP4 → WP5 → WP6 → Task 15 (дизайн §12). Зависимости соблюдены: Tasks 10-11 требуют Tasks 6-8 (модульный API) и Task 9 (device id); Task 13 требует Task 12 (ключи) и Task 10 (сервис); Task 14 требует всех предыдущих (документация о факте).