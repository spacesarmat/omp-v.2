# Seerr + TMDB Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended for multi-phase work) or superpowers:executing-plans (for Plan 1 done inline). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Дать OMP каталог на TMDB через собственный backend gateway с кэшем метаданных и картинок, подключение к существующим серверам Seerr пользователей и собственный модуль заявок с гибридным исполнением.

**Architecture:** Клиент (Preact) получает метаданные только через OMP Backend (`/v1/catalog/*`), который держит ключ TMDB, кэширует ответы в Redis и проксирует картинки через дисковый LRU-кэш. Внешний Seerr вызывается напрямую из нативного HTTP-транспорта клиента (Tauri/OkHttp/URLSession), без форка и без проксирования через OMP Backend; Tizen/webOS исключены. Собственный модуль заявок — домен `requests` в Go-монолите рядом с `billing` (entitlement/квоты), исполнение — гибрид: авто-ветка + ручная очередь.

**Tech Stack:** TypeScript, Preact, Vite, esbuild (target chrome56 для TV), Go 1.27 (`net/http`, `log/slog`, `go-redis/v9`, `golang.org/x/sync/singleflight`), Redis, PostgreSQL (для Plan 4+), OpenAPI 3.1, openapi-typescript, Redocly CLI, kin-openapi (тесты), vitest.

**Spec:** решения фиксируются в `docs/knowledge/11-ADR/ADR-012..014` и `docs/knowledge/15-Research/Seerr and TMDB Integration.md` (создаются в Phase 0 этого плана). До их создания спецификацией считается этот документ.

## Утверждённые решения

1. TMDB — единственный источник метаданных. Никаких TVDB/IMDb как провайдеров; внешние id допускаются только как поля деталей.
2. TMDB вызывается **только** из OMP Backend. Ключ не попадает в клиентские артефакты.
3. Картинки TMDB кэшируются на backend (proxy + дисковый LRU + HTTP-кэш).
4. Внешний Seerr: без форка, без встраивания его UI, только REST `/api/v1`; сессия конкретного пользователя (cookie + CSRF), нативный транспорт.
5. Tizen 4+/webOS 4+ — внешний Seerr не поддерживается (CORS, `SameSite=strict`). Android TV поддерживается.
6. Свой аналог Seerr — домен `requests` в backend-монолите; биллинг — источник истины по entitlement и квотам; исполнение — гибрид C.
7. Roadmap переставляется: backend-срез «Catalog Gateway» идёт раньше клиентского каталога и раньше Phase 4 (billing).

## Global Constraints

- UTF-8 без перекодировок; окончания строк не менять; точечные правки, не массовые замены.
- Commit/push/merge/release — только с явного разрешения владельца (AGENTS.md).
- Контракты-first (ADR-011 D2): REST — OpenAPI, события — JSON Schema; сгенерированные типы не коммитятся (`**/src/generated/` в `.gitignore` уже есть).
- Код `core/*` и `contracts/*` не использует `node:*` и DOM в рантайме.
- Секреты только в env backend; логи редактируют `api_key`, `authorization`, `cookie`.
- Атрибуция TMDB обязательна в UI: логотип + «This product uses the TMDB API but is not endorsed or certified by TMDB».
- TV-бандл собирается под Chromium 56 (Tizen 4): без `??`, `?.`, `Array.at`, `Object.hasOwn`, `structuredClone`, CSS `gap` во flex, `aspect-ratio`, `:has`.
- Языки: `ru-RU` основной, `en-US` fallback (ADR-006).
- Незакоммиченная работа на `feat/core-phase1` (`contracts/events/*`, `pnpm-lock.yaml`) не трогается.

## Review Focus

1. Утечка ключа TMDB через логи, тексты ошибок, query-строки или клиентский бандл — тест на редактирование секретов.
2. SSRF/path traversal через `/v1/catalog/images/{size}/{file}` — тесты на `..`, абсолютные URL, чужие хосты, редиректы.
3. Падение на старом Chromium: синтаксис, CSS, память — проверка бандла и smoke на реальном Tizen 4/webOS 4.
4. Отравление кэша: язык, страница и все параметры входят в ключ; пустой/частичный ответ upstream не кэшируется.
5. Шторм 429/5xx от TMDB и «залипание» ошибок — backoff, отсутствие ретрай-петли, негативный кэш картинок с TTL.

---

## План 0 — Решения и документация

Выход: research + три ADR + обновлённые индексы. Кода нет.

### Task 0.1: Research-документ

**Files:**
- Create: `docs/knowledge/15-Research/Seerr and TMDB Integration.md`

- [ ] Заполнить по `99-Templates/Research Template.md`: Question, Context, Method, Findings, Verified Facts, Assumptions, Options, Recommendation, Risks / Unknowns, Sources, Next Steps.
- [ ] Зафиксировать проверенные факты с датой 2026-12-08: Seerr — Node 22.19+/24, Next.js 16, Express 5, TypeORM, SQLite/PostgreSQL, порт 5055, MIT, релиз 3.3.0; Docker только linux/amd64 и linux/arm64; Windows — только Docker Desktop + WSL2; UI требует Chrome 111+/Safari 16.4+; API `/api/v1`, OpenAPI 3.0.2, 168 путей, auth — cookie `connect.sid` + CSRF либо глобальный `X-Api-Key`; OIDC/SAML отсутствуют; CORS-middleware отсутствует; `SameSite=strict` при включённой CSRF-защите.
- [ ] TMDB: бесплатный API — только non-commercial с атрибуцией; коммерческое использование требует письменного соглашения; картинки отдаются CDN `image.tmdb.org`.
- [ ] Проверить frontmatter (`type`, `status: research`, `date`, `owner`, `tags`) и относительные ссылки.
- [ ] Commit: `docs(research): add Seerr and TMDB integration research` (после разрешения владельца).

### Task 0.2: ADR-012 TMDB Metadata Provider

**Files:**
- Create: `docs/knowledge/11-ADR/ADR-012 TMDB Metadata Provider.md`
- Modify: `docs/knowledge/11-ADR/Decision Log.md`

- [ ] Context: лицензия, отсутствие альтернатив в scope, требования TV и мобильных платформ, риск утечки ключа.
- [ ] Decision: только TMDB; backend gateway; кэш метаданных и картинок; атрибуция; коммерческая лицензия — precondition релиза, не блокер разработки.
- [ ] Consequences: backend становится обязательной зависимостью каталога; offline-каталог ограничен локальным кэшем; стоимость кэша и трафика.
- [ ] Security: ключ только в env; редактирование логов; allowlist размеров картинок; запрет произвольных URL.
- [ ] Добавить строку в Decision Log.

### Task 0.3: ADR-013 External Seerr Integration

**Files:**
- Create: `docs/knowledge/11-ADR/ADR-013 External Seerr Integration.md`
- Modify: `docs/knowledge/11-ADR/Decision Log.md`

- [ ] Decision: без форка и без встраивания UI; прямой REST из нативного транспорта; per-user сессия; Tizen/webOS вне scope v1; совместимость — feature detection + минимальная версия (значение фиксируется отдельно, см. Open Decisions).
- [ ] Consequences: на Tizen/webOS раздел показывает «недоступно на этой платформе»; на Android TV нужен ввод учётных данных с пульта (UX-риск).
- [ ] Security: cookie/CSRF в Keychain/Keystore; пароль не хранится; logout очищает; предупреждение о self-signed TLS.

### Task 0.4: ADR-014 Requests Domain and Fulfillment

**Files:**
- Create: `docs/knowledge/11-ADR/ADR-014 Requests Domain and Fulfillment.md`
- Modify: `docs/knowledge/11-ADR/Decision Log.md`, `docs/knowledge/04-Modules/Module Catalog.md`, `docs/knowledge/07-Integrations/Integration Overview.md`, `docs/knowledge/14-Roadmap/Roadmap.md`, `docs/knowledge/02-Architecture/Architecture Overview.md`

- [ ] Decision: домен `requests` в монолите; биллинг через интерфейс `billing.Entitlements`; гибрид C; квоты и аудит с первого дня; заявка создаётся по `tmdbId`.
- [ ] Roadmap: вставить «Phase 3.5 — Backend Catalog Gateway» до клиентского каталога; Plan 4/5 — после.
- [ ] Module Catalog: добавить строки `Catalog` (proposed) и `Requests` (proposed).
- [ ] Integration Overview: добавить Seerr и TMDB как кандидатов со статусом research.

---

## План 1 — Контракты + Backend Catalog Gateway

Рабочий результат: REST-каталог с кэшем и картинками, покрытый контрактными и unit-тестами. Клиент не нужен.

### File Structure

```
contracts/api/package.json              @omp/api-contracts
contracts/api/catalog.openapi.yaml      источник истины REST
contracts/api/scripts/codegen.mjs       openapi-typescript -> src/generated/schema.d.ts
contracts/api/src/index.ts              реэкспорт типов
contracts/api/src/test-helpers.ts       helper контракт-тестов (validateExamples и общие утилиты)
contracts/api/src/contract.test.ts      lint + фикстуры
backend/go.mod                          module github.com/spacesarmat/omp-v.2/backend; go 1.27
backend/cmd/omp-backend/main.go
backend/internal/config/config.go
backend/internal/httpserver/server.go
backend/internal/observability/log.go
backend/internal/catalog/handler.go
backend/internal/catalog/service.go
backend/internal/catalog/dto.go
backend/internal/tmdb/client.go
backend/internal/cache/cache.go
backend/internal/cache/redis.go
backend/internal/imageproxy/handler.go
backend/internal/imageproxy/disk_cache.go
backend/internal/imageproxy/negative_cache.go
```

### Task 1.1: OpenAPI-контракт каталога

**Files:**
- Create: `contracts/api/package.json`, `contracts/api/catalog.openapi.yaml`, `contracts/api/scripts/codegen.mjs`, `contracts/api/src/index.ts`, `contracts/api/src/test-helpers.ts`, `contracts/api/src/contract.test.ts`, `contracts/api/tsconfig.json`
- Modify: `pnpm-workspace.yaml` (уже включает `contracts/*` — проверить)

**Interfaces:**
- Produces: типы `MediaSummary`, `MovieDetails`, `TVDetails`, `PagedResultMediaSummary`, `Genre`, `CatalogConfig`, `ErrorResponse` в `@omp/api-contracts`.

- [ ] **Step 1: Написать тест контракта**

```ts
// contracts/api/src/contract.test.ts
import { describe, it, expect } from 'vitest';
import spec from '../catalog.openapi.yaml?raw';
import { parse } from 'yaml';
import { validateExamples } from './test-helpers';

describe('catalog.openapi.yaml', () => {
  it('объявляет все обязательные пути', () => {
    const doc = parse(spec);
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining([
      '/v1/catalog/config', '/v1/catalog/search', '/v1/catalog/discover/movies',
      '/v1/catalog/discover/tv', '/v1/catalog/trending', '/v1/catalog/movies/{tmdbId}',
      '/v1/catalog/tv/{tmdbId}', '/v1/catalog/tv/{tmdbId}/seasons/{seasonNumber}',
      '/v1/catalog/genres', '/v1/catalog/images/{size}/{file}',
    ]));
  });
  it('все примеры ответов валидны по схеме', () => {
    expect(validateExamples(parse(spec))).toEqual([]);
  });
});
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `pnpm --filter @omp/api-contracts test`
Expected: FAIL — `catalog.openapi.yaml` не существует.

- [ ] **Step 3: Написать `catalog.openapi.yaml`**

Требования: OpenAPI 3.1; `info.title: OMP Catalog API`; `servers: [{url: '{baseUrl}', variables:{baseUrl:{default:'http://localhost:8080'}}}]` — пути в спеке уже включают префикс `/v1`, поэтому в `servers` префикс не дублируется (иначе получится `/v1/v1/...`); `operationId` у каждого пути; `ErrorResponse {code: enum[tmdb_unavailable, not_found, invalid_request, rate_limited], message, requestId}`.

DTO (имена полей фиксированы):

```yaml
MediaSummary:
  type: object
  required: [tmdbId, mediaType, title, originalTitle, overview, genreIds]
  properties:
    tmdbId: {type: integer, minimum: 1}
    mediaType: {type: string, enum: [movie, tv]}
    title: {type: string}
    originalTitle: {type: string}
    overview: {type: string}
    posterUrl: {type: [string, "null"]}
    backdropUrl: {type: [string, "null"]}
    releaseDate: {type: [string, "null"], format: date}
    voteAverage: {type: [number, "null"]}
    genreIds: {type: array, items: {type: integer}}
PagedResultMediaSummary:
  type: object
  required: [page, totalPages, totalResults, results]
  properties:
    page: {type: integer}
    totalPages: {type: integer}
    totalResults: {type: integer}
    results: {type: array, items: {$ref: '#/components/schemas/MediaSummary'}}
```

`MovieDetails` = summary + `runtime`, `genres` (`{id,name}`), `externalIds {imdbId, tvdbId}` (nullable), `tagline`, `status`.
`TVDetails` = summary + `seasons: [{seasonNumber, name, episodeCount, airDate, posterUrl}]`, `numberOfSeasons`, `numberOfEpisodes`.
`CatalogConfig = {attribution: {text, logoUrl}, imageBaseUrl, languages: string[]}`.

- [ ] **Step 4: Codegen и проверка**

Run: `pnpm --filter @omp/api-contracts codegen`
Expected: создан `src/generated/schema.d.ts`, `pnpm --filter @omp/api-contracts typecheck` — PASS.

- [ ] **Step 5: Redocly lint**

Run: `pnpm --filter @omp/api-contracts lint`
Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add contracts/api
git commit -m "feat(contracts): add catalog OpenAPI contract"
```

### Task 1.2: Go-каркас, конфиг, health, логи

**Files:**
- Create: `backend/go.mod`, `backend/go.sum`, `backend/cmd/omp-backend/main.go`, `backend/internal/config/config.go`, `backend/internal/config/config_test.go`, `backend/internal/httpserver/server.go`, `backend/internal/observability/log.go`, `backend/internal/observability/log_test.go`

**Interfaces:**
- Produces: `config.Load() (Config, error)`; `httpserver.New(deps Dependencies) *http.Server`; `observability.NewLogger(level string) *slog.Logger`.

- [ ] **Step 1: Тест конфига**

```go
func TestLoadDefaults(t *testing.T) {
    t.Setenv("TMDB_API_KEY", "k")
    cfg, err := Load()
    require.NoError(t, err)
    assert.Equal(t, "20", cfg.TMDBRPS)          // дефолт лимита
    assert.Equal(t, "ru-RU", cfg.TMDBLanguage)
    assert.Equal(t, "en-US", cfg.TMDBFallbackLanguage)
    assert.Equal(t, int64(2147483648), cfg.ImageCacheMaxBytes)
}
func TestLoadRequiresAPIKey(t *testing.T) {
    t.Setenv("TMDB_API_KEY", "")
    _, err := Load()
    require.ErrorContains(t, err, "TMDB_API_KEY")
}
```

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && go test ./internal/config -run TestLoad`
Expected: FAIL — пакет не существует.

- [ ] **Step 3: Реализовать**

Переменные: `HTTP_ADDR=:8080`, `REDIS_URL=redis://localhost:6379/0`, `TMDB_API_KEY` (required), `TMDB_LANGUAGE=ru-RU`, `TMDB_FALLBACK_LANGUAGE=en-US`, `TMDB_RPS=20`, `TMDB_BASE_URL=https://api.themoviedb.org/3`, `CATALOG_IMAGE_CACHE_DIR=./.cache/images`, `CATALOG_IMAGE_CACHE_MAX_BYTES=2147483648`, `CATALOG_IMAGE_UPSTREAM=https://image.tmdb.org`, `LOG_LEVEL=info`.

`httpserver` на `net/http` с `ServeMux` (Go 1.22 patterns): `GET /healthz` → `{"status":"ok"}`; middleware: request id (`X-Request-Id`), slog с редактированием ключей `api_key`, `authorization`, `cookie`, recovery, таймаут 15s.

- [ ] **Step 4: Тест логов на утечку**

```go
func TestLoggerRedactsSecrets(t *testing.T) {
    var buf bytes.Buffer
    log := NewLoggerWithWriter("info", &buf)
    log.Info("upstream", "url", "https://api.themoviedb.org/3/search?api_key=SECRET", "cookie", "connect.sid=x")
    assert.NotContains(t, buf.String(), "SECRET")
    assert.NotContains(t, buf.String(), "connect.sid=x")
}
```

Run: `cd backend && go test ./internal/...`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend
git commit -m "feat(backend): add service skeleton with config and redacting logs"
```

### Task 1.3: TMDB-клиент

**Files:**
- Create: `backend/internal/tmdb/client.go`, `backend/internal/tmdb/types.go`, `backend/internal/tmdb/client_test.go`

**Interfaces:**
- Produces:
```go
type Client struct{ /* baseURL, apiKey, httpClient, limiter */ }
func New(cfg Config) *Client
func (c *Client) Search(ctx context.Context, query string, page int, lang string) (*SearchPage, error)
func (c *Client) DiscoverMovies(ctx context.Context, p DiscoverParams) (*SearchPage, error)
func (c *Client) DiscoverTV(ctx context.Context, p DiscoverParams) (*SearchPage, error)
func (c *Client) Trending(ctx context.Context, mediaType string, window string, page int, lang string) (*SearchPage, error)
func (c *Client) MovieDetails(ctx context.Context, tmdbID int, lang string) (*Movie, error)
func (c *Client) TVDetails(ctx context.Context, tmdbID int, lang string) (*TV, error)
func (c *Client) Season(ctx context.Context, tmdbID int, season int, lang string) (*Season, error)
func (c *Client) Genres(ctx context.Context, mediaType string, lang string) ([]Genre, error)
```

- [ ] **Step 1: Тесты на httptest**

Проверить: корректный путь/query (`api_key`, `language`, `page`, `include_adult=false`); маппинг JSON → структуры; 429 с `Retry-After: 1` → повтор через ≥1s (в тесте лимитер с фиктивными часами или `Retry-After: 0`); 500 → 2 ретрая и ошибка `ErrUpstream`; пустой `overview` при `lang=ru-RU` → второй запрос `en-US` и подстановка.

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && go test ./internal/tmdb`
Expected: FAIL.

- [ ] **Step 3: Реализовать**

`net/http` клиент с таймаутом 10s; токен-бакет (`golang.org/x/time/rate`) с `TMDB_RPS`; ретраи только на 429/5xx, максимум 2, с уважением `Retry-After`; ошибки оборачивать в `UpstreamError{Status int, Op string}` без ключа в тексте; `Accept-Language` не используется, только query `language`.

- [ ] **Step 4: Прогнать**

Run: `cd backend && go test ./internal/tmdb`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/internal/tmdb
git commit -m "feat(backend): add TMDB client with rate limiting and retries"
```

### Task 1.4: Кэш метаданных

**Files:**
- Create: `backend/internal/cache/cache.go`, `backend/internal/cache/redis.go`, `backend/internal/cache/redis_test.go`

**Interfaces:**
- Produces:
```go
type Cache interface {
    Get(ctx context.Context, key string) ([]byte, bool, error)
    Set(ctx context.Context, key string, value []byte, ttl time.Duration) error
    Delete(ctx context.Context, key string) error
}
func NewRedis(url string) (*RedisCache, error)
func Key(op, lang string, params any) string // catalog:v1:{lang}:{op}:{sha256}
```

- [ ] **Step 1: Тест на miniredis**

`github.com/alicebob/miniredis/v2`: Set→Get с TTL; истечение (FastForward); разные `lang` не пересекаются; `Key` стабилен при разном порядке параметров (JSON-маршалинг с сортировкой ключей).

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && go test ./internal/cache`
Expected: FAIL.

- [ ] **Step 3: Реализовать**

TTL константы: `TTLList = 10 * time.Minute`, `TTLDetails = 12 * time.Hour`, `TTLStatic = 24 * time.Hour`. Ошибки Redis не валят запрос: `Get` возвращает `false, err`, сервис логирует и идёт в upstream.

- [ ] **Step 4: Прогнать и закоммитить**

Run: `cd backend && go test ./internal/cache`
Expected: PASS.

```bash
git add backend/internal/cache
git commit -m "feat(backend): add Redis metadata cache"
```

### Task 1.5: Сервис и хендлеры каталога

**Files:**
- Create: `backend/internal/catalog/dto.go`, `backend/internal/catalog/service.go`, `backend/internal/catalog/service_test.go`, `backend/internal/catalog/handler.go`, `backend/internal/catalog/handler_test.go`
- Modify: `backend/internal/httpserver/server.go` (регистрация маршрутов)

**Interfaces:**
- Consumes: `tmdb.Client`, `cache.Cache`.
- Produces:
```go
type Service struct{ /* client, cache, cfg */ }
func NewService(c *tmdb.Client, cache cache.Cache, cfg Config) *Service
func (s *Service) Search(ctx context.Context, query string, page int, lang string) (PagedResult[MediaSummary], error)
func (s *Service) Movie(ctx context.Context, tmdbID int, lang string) (MovieDetails, error)
func (s *Service) TV(ctx context.Context, tmdbID int, lang string) (TVDetails, error)
func (s *Service) Season(ctx context.Context, tmdbID, season int, lang string) (SeasonDetails, error)
func (s *Service) Genres(ctx context.Context, mediaType, lang string) ([]Genre, error)
func NewHandler(s *Service) http.Handler
```

- [ ] **Step 1: Тесты сервиса**

Проверить: кэш-хит не вызывает TMDB (fake client считает вызовы); кэш-мисс вызывает и сохраняет; ошибка upstream не кэшируется; `page > 500` → `invalid_request`; неизвестный `mediaType` → `invalid_request`.

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && go test ./internal/catalog`
Expected: FAIL.

- [ ] **Step 3: Тесты хендлера**

httptest: `GET /v1/catalog/search?query=dune&page=1` → 200 и контрактная форма; `query` пустой → 400 `invalid_request`; upstream 429 → 503 `tmdb_unavailable` + `Retry-After`; `X-Request-Id` возвращается; ответы валидируются kin-openapi (`github.com/getkin/kin-openapi/openapi3filter`) против `contracts/api/catalog.openapi.yaml` (путь передаётся через `CATALOG_OPENAPI_PATH`, в CI — относительный).

- [ ] **Step 4: Реализовать и прогнать**

Run: `cd backend && go test ./internal/catalog`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/internal/catalog backend/internal/httpserver
git commit -m "feat(backend): add catalog service and HTTP handlers"
```

### Task 1.6: Image proxy и дисковый кэш

**Files:**
- Create: `backend/internal/imageproxy/handler.go`, `backend/internal/imageproxy/handler_test.go`, `backend/internal/imageproxy/disk_cache.go`, `backend/internal/imageproxy/disk_cache_test.go`, `backend/internal/imageproxy/negative_cache.go`
- Modify: `backend/internal/httpserver/server.go` (маршрут `/v1/catalog/images/`)

**Interfaces:**
- Produces:
```go
var AllowedSizes = map[string]bool{"w92":true,"w154":true,"w185":true,"w200":true,"w300":true,"w342":true,"w500":true,"w780":true,"w1280":true,"original":true}
var filePattern = regexp.MustCompile(`^[A-Za-z0-9._-]+\.(jpg|jpeg|png|svg|webp)$`)
func NewDiskCache(dir string, maxBytes int64) (*DiskCache, error)
func (c *DiskCache) Get(key string) ([]byte, bool)
func (c *DiskCache) Put(key string, value []byte) error
func NewHandler(upstream string, cache *DiskCache, neg NegativeCache, sf singleflight.Group) http.Handler
```

- [ ] **Step 1: Тесты безопасности**

Табличные кейсы: `size=w999` → 400; `file=../../etc/passwd` → 400; `file=a.jpg?x=1` → 400/игнор query; `file=http:%2F%2Fevil` → 400; upstream редирект → не следовать (клиент с `CheckRedirect: http.ErrUseLastResponse`); upstream не `image.tmdb.org` → 500 конфигурационная ошибка.

- [ ] **Step 2: Запустить и убедиться, что падает**

Run: `cd backend && go test ./internal/imageproxy`
Expected: FAIL.

- [ ] **Step 3: Тесты кэша**

Попадание второго запроса без обращения к upstream (счётчик); `ETag` + 304 на `If-None-Match`; `Cache-Control: public, max-age=2592000, immutable`; эвикция при превышении `maxBytes`; атомарная запись (нет частичных файлов при ошибке записи); singleflight — два параллельных запроса дают один upstream-вызов.

- [ ] **Step 4: Реализовать**

Ключ файла: `sha256(size + "/" + file)` + исходное расширение; путь `dir/<первые 2 hex>/<hash>.<ext>`; запись в `*.tmp` и `os.Rename`; LRU по `last_used` (при `Get` обновлять mtime, эвикция при `Put` по сумме размеров); лимит тела 5 МиБ; таймаут 10s; без cookies; `User-Agent: omp-catalog/1.0`. Негативный кэш в Redis: ключ `catalog:img:neg:{hash}`, TTL 10 мин, только для 404.

- [ ] **Step 5: Прогнать**

Run: `cd backend && go test ./internal/imageproxy`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add backend/internal/imageproxy backend/internal/httpserver
git commit -m "feat(backend): add cached TMDB image proxy"
```

### Task 1.7: Сборка, запуск, CI

**Files:**
- Create: `backend/README.md` (дополнить), `backend/Makefile` или `backend/scripts/dev.ps1`, `backend/.env.example`, `backend/docker-compose.dev.yml`
- Modify: `.github/workflows/ci.yml`

- [ ] **Step 1: Локальный запуск**

`docker compose -f backend/docker-compose.dev.yml up -d` (Redis), затем `cd backend && go run ./cmd/omp-backend` с `TMDB_API_KEY` из env. Проверка: `curl localhost:8080/healthz`, `curl "localhost:8080/v1/catalog/search?query=dune"`.

- [ ] **Step 2: CI**

Добавить job `backend`:
```yaml
- uses: actions/setup-go@<pin SHA> # go 1.27
- run: cd backend && go test ./...
```
Добавить job `contracts`: две отдельные команды — `pnpm --filter @omp/api-contracts lint` (Redocly) и `pnpm --filter @omp/api-contracts test` (vitest). Не объединять в одну `lint test`: Redocly lint не запускает тесты, команды должны быть раздельными.

- [ ] **Step 3: Проверка**

Run: `cd backend && go vet ./... && go test ./...`
Expected: PASS. PR — зелёный CI.

- [ ] **Step 4: Commit**

```bash
git add backend .github/workflows/ci.yml
git commit -m "chore(backend): add dev compose and CI jobs"
```

### Exit criteria Плана 1

- Все 10 путей каталога отвечают по контракту; контрактные тесты зелёные.
- Кэш метаданных и картинок работает; повторные запросы не идут в TMDB.
- Path traversal/SSRF-кейсы отклоняются.
- Ключ TMDB не появляется в логах, ошибках и ответах.
- CI зелёный.

---

## План 2 — Клиентский каталог

Зависимость: Plan 1. Рабочий результат — пакет `@omp/catalog` + dev-harness страница; интеграция в app shell — когда появится Phase 2 клиента.

### Task 2.1: Пакет и workspace

**Files:**
- Modify: `pnpm-workspace.yaml` (добавить `modules/*`)
- Create: `modules/catalog/package.json` (`@omp/catalog`), `modules/catalog/tsconfig.json`, `modules/catalog/src/index.ts`, `modules/catalog/src/index.test.ts`

- [ ] Тест: `createCatalogModule({transport})` возвращает объект с `id: "catalog"`, `version`, `search`, `movie`, `tv`, `genres`.
- [ ] Реализовать манифест и фабрику; `@omp/api-contracts` как dependency.
- [ ] Run: `pnpm --filter @omp/catalog test` → PASS.

### Task 2.2: Транспорт и API-клиент

**Files:**
- Create: `modules/catalog/src/transport.ts`, `modules/catalog/src/api.ts`, `modules/catalog/src/api.test.ts`

**Interfaces:**
```ts
export interface CatalogTransport {
  getJson<T>(path: string, params?: Record<string, string | number | undefined>, signal?: AbortSignal): Promise<T>;
}
export interface CatalogApi {
  search(q: string, page: number): Promise<PagedResult<MediaSummary>>;
  discover(kind: 'movie' | 'tv', params: DiscoverParams): Promise<PagedResult<MediaSummary>>;
  trending(page: number): Promise<PagedResult<MediaSummary>>;
  movie(tmdbId: number): Promise<MovieDetails>;
  tv(tmdbId: number): Promise<TVDetails>;
  season(tmdbId: number, season: number): Promise<SeasonDetails>;
  genres(mediaType: 'movie' | 'tv'): Promise<Genre[]>;
}
```
- [ ] Тесты: URL и параметры, отмена через AbortSignal, маппинг ошибок API → `CatalogError {kind, status, message, requestId}`, отсутствие ретраев на 4xx.
- [ ] Run: `pnpm --filter @omp/catalog test` → PASS.

### Task 2.3: UI Preact

**Files:**
- Create: `modules/catalog/src/ui/SearchPage.tsx`, `DiscoverRows.tsx`, `DetailsPage.tsx`, `Poster.tsx`, `States.tsx`, `focus.ts`, тесты `*.test.tsx`
- Create: `modules/catalog/src/dev/main.tsx`, `dev/index.html` (Vite dev harness)

- [ ] Тесты (`@testing-library/preact`): loading → skeleton; empty → «Ничего не найдено»; error → retry; клавиатурная навигация (стрелки/Enter) в `DiscoverRows`; `Poster` не запрашивает картинку без `posterUrl`.
- [ ] i18n-строки ru/en через простой словарь; никаких хардкод-строк вне словаря.
- [ ] Run: `pnpm --filter @omp/catalog test` → PASS.

### Task 2.4: Кэш картинок на устройстве

**Files:**
- Create: `modules/catalog/src/image-store.ts`, `modules/catalog/src/image-store.test.ts`
- Create: `modules/catalog/src/adapters/memory-image-store.ts`

**Interfaces:**
```ts
export interface ImageStore {
  get(url: string): Promise<Blob | undefined>;
  put(url: string, data: Blob): Promise<void>;
  prune(maxBytes: number): Promise<void>;
}
```
- [ ] Тесты: повторный `get` после `put`; `prune` удаляет старейшие; ошибки хранилища не ломают рендер (fallback на сеть).
- [ ] Платформенные реализации (IndexedDB/файлы/нативный кэш) — в `apps/*` отдельными задачами.

### Task 2.5: TV-сборка и приёмка

- [ ] Бандл `modules/catalog` собирается с `target: "chrome56"`; в CI — проверка, что в бандле нет `??`, `?.`, `Object.hasOwn`, `structuredClone` (скрипт `tools/ci/check-tv-bundle.mjs`).
- [ ] Smoke в dev-harness на desktop-браузере.
- [ ] Реальный Tizen 4 и webOS 4: список, постеры, фокус, back, память. Результат — в `docs/knowledge/05-Platforms/`.

---

## План 3 — Внешний Seerr

Зависимость: Plan 0 (ADR-013), Plan 2 (UI-паттерны). Рабочий результат — пакет `@omp/seerr-client` с мок-транспортом и фикстурами.

### Task 3.1: Транспорт и сессия

**Files:**
- Create: `modules/seerr-client/package.json`, `src/transport.ts`, `src/session.ts`, `src/session.test.ts`

**Interfaces:**
```ts
export interface HttpTransport {
  request(req: {
    method: 'GET' | 'POST' | 'DELETE';
    url: string;
    headers?: Record<string, string>;
    body?: string;
    credentials?: 'include' | 'omit';
  }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}
export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
export class SeerrSession {
  constructor(t: HttpTransport, s: SecretStore, baseUrl: string);
  loginLocal(email: string, password: string): Promise<SeerrUser>;
  loginWithToken(kind: 'plex' | 'jellyfin', token: string): Promise<SeerrUser>;
  restore(): Promise<boolean>;
  logout(): Promise<void>;
  authorizedRequest(req: Omit<RequestInput, 'url'> & { path: string }): Promise<Response>;
}
```
- [ ] Тесты: cookie jar сохраняется и переиспользуется; `XSRF-TOKEN` из `Set-Cookie` уходит в заголовок `X-XSRF-TOKEN`; 401 → `SeerrError.kind=unauthorized`; logout очищает store; пароль не пишется в store.

### Task 3.2: API-методы

- [ ] `getPublicSettings()` (версия, `initialized`), `getMe()`, `listRequests({take, skip, filter})`, `createRequest({mediaType, mediaId, seasons})`, `cancelRequest(id)`, `search(query)`, `discover(kind, params)`, `movie(id)`, `tv(id)`.
- [ ] Тесты на фикстурах: корректные пути `/api/v1/...`; маппинг DTO в собственные типы; `429` → `retryAfter`; `403` → обновление CSRF и один повтор.

### Task 3.3: Capability и совместимость

- [ ] `detectCapabilities(version)` → `{requests, discover, watchlist, supportsQuickConnect}`; неизвестная версия — минимальный набор без падения.
- [ ] Матрица совместимости в `docs/knowledge/07-Integrations/Seerr Compatibility.md`; nightly job против `ghcr.io/seerr-team/seerr` (sqlite, порт 5055): логин, создание, отмена заявки.

### Task 3.4: Платформенные транспорты (отдельные задачи в apps)

- [ ] Tauri: `@tauri-apps/plugin-http` + secret store в OS keychain.
- [ ] Android/TV: OkHttp + EncryptedSharedPreferences/Keystore, bridge-метод.
- [ ] iOS: URLSession + Keychain.
- [ ] Tizen/webOS: провайдер скрыт capability-флагом; тест, что UI не предлагает подключение.

---

## План 4 — OMP Requests + Billing

Зависимость: Plan 1 (backend-каркас). Рабочий результат — домен заявок с ручной очередью и квотами; авто-исполнение — Plan 5.

### Task 4.1: Схема и домен

**Files:**
- Create: `backend/migrations/0001_requests.sql`, `backend/internal/requests/model.go`, `backend/internal/requests/state.go`, `backend/internal/requests/state_test.go`

- [ ] Таблицы: `requests(id uuid pk, account_id uuid not null, tmdb_id int not null, media_type text not null, seasons int[], status text not null, priority int not null default 0, idempotency_key text not null, unique(account_id, idempotency_key), failure_reason text, created_at, updated_at)` — идемпотентность скоупится по аккаунту: один и тот же ключ у разных аккаунтов создаёт разные заявки; `request_events(id bigserial, request_id uuid fk, type text, actor text, payload jsonb, created_at)`; `fulfillment_attempts(id bigserial, request_id uuid fk, source text, candidate jsonb, result text, error text, created_at)`; `request_quota_usage(account_id uuid, period date, used int, primary key(account_id, period))`. FK на `accounts` не ставить до появления домена Account (задокументировать).
- [ ] State machine табличными тестами: допустимые переходы `submitted→queued→searching→downloading→processing→available`, `*→failed`, `*→manual_review`, `manual_review→queued|rejected`; недопустимые — ошибка `invalid_transition`.

### Task 4.2: Entitlement-граница

- [ ] Интерфейс:
```go
type Entitlements interface {
    AuthorizeRequest(ctx context.Context, accountID uuid.UUID, mediaType string, seasons []int) (Decision, error)
    ConsumeQuota(ctx context.Context, accountID uuid.UUID) error
}
type Decision struct { Allowed bool; Reason string; Priority int }
```
- [ ] Заглушка `AllowAllEntitlements` для разработки; реальная реализация — в billing после ADR-009 preconditions.
- [ ] Тесты: отказ → 402/403 без создания заявки; квота исчерпана → `quota_exceeded`; priority из тарифа попадает в заявку.

### Task 4.3: API, админка, события

- [ ] `POST /v1/requests` (Idempotency-Key), `GET /v1/requests`, `GET /v1/requests/{id}`, `POST /v1/requests/{id}/cancel`, `GET /v1/requests/quota`; админ: `GET /v1/admin/requests?status=manual_review`, `POST /v1/admin/requests/{id}/claim|approve|reject|retry`.
- [ ] WS `/v1/events`: `request.updated {requestId, status, updatedAt}`; JSON Schema в `contracts/events`.
- [ ] Тесты: идемпотентность (два POST с одним ключом от одного аккаунта → одна заявка; тот же ключ от другого аккаунта → отдельная заявка), дедупликация по `tmdbId` в активных статусах, RBAC админки, доставка WS-события, аудит в `request_events`.

---

## План 5 — Авто-fulfillment (гибрид C)

Зависимость: Plan 4 + отдельный research Jackett/jacred и Cloud TorrServer adapter. До research код не писать.

### Task 5.1: Адаптеры индексаторов

- [ ] Интерфейс `Indexer {Search(ctx, query string, mediaType string, season int) ([]Candidate, error)}`; реализации Jackett/jacred — после фиксации их API в research.
- [ ] Тесты на фикстурах выдачи; таймауты, лимиты, отсутствие утечек URL с ключами.

### Task 5.2: Выбор релиза и передача в Cloud

- [ ] Скоринг: разрешение, источник, сиды, язык, размер; порог качества из конфига.
- [ ] `CloudTorrServerAdapter.Add(ctx, candidate) (Result, error)` (по существующему `07-Integrations/TorrServer Local and Cloud.md`).
- [ ] Тесты: выбор лучшего кандидата; нет кандидатов → `manual_review` с причиной; ошибка Cloud → ретрай с backoff, затем `manual_review`.

### Task 5.3: Ручная очередь и наблюдаемость

- [ ] Админ-UI/API: claim/approve/reject/retry (из Plan 4), причины отказа, аудит.
- [ ] Метрики: время до `available`, доля manual, ошибки по источникам; алерты на рост очереди.

---

## Verification Matrix

| Проверка | Команда | Ожидание |
|---|---|---|
| Контракты lint | `pnpm --filter @omp/api-contracts lint` | 0 ошибок |
| Контракты тесты | `pnpm --filter @omp/api-contracts test` | примеры валидны |
| Backend unit | `cd backend && go test ./...` | PASS |
| Backend vet | `cd backend && go vet ./...` | без замечаний |
| Client unit | `pnpm -r test` | PASS |
| TV-бандл | `node tools/ci/check-tv-bundle.mjs` | нет запрещённого синтаксиса |
| CI | PR | architecture-checks + backend + contracts зелёные |
| Устройства | ручной smoke | Windows/macOS, Android Phone/TV, iOS, Tizen 4, webOS 4 |

## Risks

1. **Лицензия TMDB** — блокер релиза платного продукта; до соглашения разработка возможна, публикация нет.
2. **Нестабильность API Seerr** — OpenAPI 1.0.0, без версионирования; нужна feature detection и nightly-контрактные тесты.
3. **Cookie/CSRF-хрупкость Seerr** — изолировать в `SeerrSession`, не размазывать по UI.
4. **Мультиинстансность backend** — дисковый кэш картинок локальный для инстанса; при модели C холодные промахи на каждом инстансе. Решение (CDN или объектное хранилище) — отдельным ADR, не в v1.
5. **TV UX Android TV** — ввод логина/пароля с пульта; предусмотреть QR/код или ввод на телефоне позже.
6. **Юридические и анти-абьюз риски fulfillment** — квоты, аудит и лимиты с первого дня.
7. **Путаница двух «заявок»** — внешний Seerr и OMP-заявки должны быть явно разделены в UI и в данных (внешние заявки не хранятся в нашей БД).

## Open Decisions (фиксировать до соответствующих планов)

1. Минимальная поддерживаемая версия Seerr и политика совместимости (рекомендация: 3.x, тесты — latest + предыдущий minor). До Plan 3.
2. Способы входа Seerr в v1: local + Plex (рекомендация) или все четыре. До Plan 3.
3. Подписочность собственных заявок: только по подписке / бесплатно с квотой / гибрид по тарифам. До Plan 4.
4. Коммерческая лицензия TMDB: владелец подаёт заявку; сроки неизвестны. До релиза.
5. Стратегия кэша картинок для мультиинстанса (CDN/object storage). До масштабирования backend.

## Non-goals

- Форк Seerr, ребрендинг, встраивание его Next.js UI.
- OIDC/SAML SSO с Seerr.
- Внешний Seerr на Tizen/webOS.
- Иные провайдеры метаданных, кроме TMDB.
- Микросервисное выделение `catalog`/`requests` до доказанной необходимости.

## Execution Handoff

Рекомендуемый способ для Плана 1: **native** (один контекст) — задачи тесно связаны контрактом, кэшем и обработкой ошибок; мелкая рассинхронизация интерфейсов между суб-агентами дороже, чем выигрыш от параллельности. Для Планов 2–5, после появления стабильных контрактов, допустим subagent-driven с отдельным ревьюером.

Порядок: Plan 0 → Plan 1 → Plan 2 → Plan 3 → Plan 4 → Plan 5. Каждый план начинается с ревью его раздела и заканчивается проверками из Verification Matrix.
