# TorrServer Discovery Settings Slice (ADR-033 Consumption) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Surface LAN-discovered TorrServer instances (ADR-033 backend bridge) plus manual URL entry in the client Settings screen, with an explicitly selected active source persisted for the future playback wiring.

**Architecture:** A new client service (`torrserverDiscovery.ts`) composes the module's `DiscoveryService` with `BackendInstancesProvider` (endpoint consumer, already committed), an XHR-based `HttpTransport` for unauthenticated `/echo` probing, and `TorrServerSourceStore` over localStorage persistence + in-memory secrets. A `TorrServerSection` component renders inside the existing SettingsScreen (NO nav change - nav order is an owner decision of 2026-12-25). Selection persists to `omp.torrserver.active.v1` for later playback use.

**Tech Stack:** Preact (existing app patterns), `@omp/torrserver` module (discovery/store/probe/transport), existing `StorageLike`/focus/i18n patterns, Chromium 53 baseline.

**Spec:** `docs/knowledge/06-Backend/TorrServer LAN Discovery.md` (endpoint contract), ADR-033, `docs/knowledge/07-Integrations/TorrServer Integration.md` (discovery sources, security rules), `docs/knowledge/10-UX/UI Principles.md` (tokens/focus).

## Global Constraints

- Chromium 53 baseline: no optional chaining, no nullish coalescing, no object/array spread, no async/await in client code - Promise `.then` chains (repo rule, see `apps/client/src/services/backend.ts:4-5`).
- TV UI: Penpot color tokens only; background exactly `#0D1117` flat; no new palette.
- NO nav/route change: the section lives inside SettingsScreen (owner nav decision 2026-12-25 stays intact).
- Discovered instances are untrusted: never auto-connect, never send credentials during discovery/probing (ADR-018/ADR-033 Security); the trust warning for non-loopback instances is always shown.
- i18n: every user-facing string via `translate()` with ru+en dictionary keys.
- Tests: vitest; run the repo guard `chromium53-api-guard.test.ts` after every client task.
- Commits: one per task on the current branch; no push without owner «мержи».

## Review Focus

- Corrupted/missing localStorage state (`omp.torrserver.sources.v1`, `omp.torrserver.active.v1`) must degrade to empty defaults without throwing (sessionStore precedent).
- Backend bridge off / endpoint 404 / no bearer token: list renders empty, manual add still works (provider no-op is silent).
- Non-loopback source add/select: trust warning visible BEFORE any connection attempt; never automatic.
- `auth_required`/`self_signed`/`unreachable` probe results render as such and never block manual entry (backend `unverified` is surfaced only via the endpoint list before client probing).
- Chromium 53 syntax creep in new files - guard test pins it.

---

### Task 1: Client persistence adapters (sources + secrets)

**Files:**
- Create: `apps/client/src/services/torrserverPersistence.ts`
- Test: `apps/client/src/services/torrserverPersistence.test.ts`

**Interfaces:**
- Consumes: `StorageLike` from `../settings/settings`; `SourcePersistence`/`SecretStore` from `@omp/torrserver`.
- Produces: `TORRSERVER_SOURCES_STORAGE_KEY = 'omp.torrserver.sources.v1'`; `createTorrServerSourcePersistence(opts: { storage?: StorageLike; key?: string }): SourcePersistence` (getAll/put/delete, JSON-array backed, fail-safe: unreadable/corrupt state degrades to `[]`); `createMemorySecretStore(): SecretStore` (Map-backed put/get/delete).

- [x] **Step 1: Write the failing test** — cases: round-trip put/getAll/delete; corrupt JSON in storage -> `getAll()` resolves `[]`; missing storage (undefined) -> in-memory only, no throw; delete unknown id is a no-op.
- [x] **Step 2: Run test to verify it fails** — Run: `pnpm vitest run apps/client/src/services/torrserverPersistence.test.ts` — Expected: FAIL (module missing).
- [x] **Step 3: Implement** — mirror `session/sessionStore.ts` fail-safe pattern (try/catch around getItem/setItem, `isSession`-style type guard for the array).
- [x] **Step 4: Run test to verify it passes** — Expected: PASS.
- [x] **Step 5: Run guard** — `pnpm vitest run apps/client/src/chromium53-api-guard.test.ts` — Expected: PASS.
- [x] **Step 6: Commit** — `git add apps/client/src/services/torrserverPersistence.ts apps/client/src/services/torrserverPersistence.test.ts; git commit -m "feat(client): TorrServer source persistence adapters (ADR-033 slice)"`

### Task 2: XHR HttpTransport for probing

**Files:**
- Create: `apps/client/src/services/torrserverTransport.ts`
- Test: `apps/client/src/services/torrserverTransport.test.ts`

**Interfaces:**
- Consumes: `HttpTransport`, `TransportRequest`, `TransportResponse` from `@omp/torrserver` (interface shape: `modules/torrserver/src/transport.ts:48-100` - read before writing).
- Produces: `createTorrServerHttpTransport(opts: { timeoutMs?: number; xhrFactory?: () => XMLHttpRequest }): HttpTransport` — XHR-based; default timeout 3000ms (`DEFAULT_PROBE_TIMEOUT_MS`); NEVER attaches credentials; maps network failures to a rejected promise (the prober classifies errors).

- [x] **Step 1: Write the failing test** — fake XHR: 200 + body passthrough; 401 passthrough; timeout aborts; thrown onError rejects; assert no Authorization header is ever set.
- [x] **Step 2: Run test to verify it fails** — Expected: FAIL (module missing).
- [x] **Step 3: Implement** — minimal XHR wrapper honoring the module interface exactly.
- [x] **Step 4: Run test to verify it passes** — Expected: PASS.
- [x] **Step 5: Run guard** — Expected: PASS.
- [x] **Step 6: Commit** — `feat(client): XHR HttpTransport for TorrServer probing (ADR-033 slice)`

### Task 3: Discovery service factory

**Files:**
- Create: `apps/client/src/services/torrserverDiscovery.ts`
- Test: `apps/client/src/services/torrserverDiscovery.test.ts`

**Interfaces:**
- Consumes: Task 1 adapters; Task 2 transport; `BackendServices` (`services/backend.ts:24`); `createBackendInstancesProvider`-equivalent `BackendInstancesProvider` from `@omp/torrserver` (`discovery/backendProvider.ts`: `{ baseUrl, token, fetcher? }`); `DiscoveryService`, `TorrServerSourceStore`, `HttpCandidateProber` (`{ transport }`).
- Produces: `TorrServerDiscovery` interface `{ store: TorrServerSourceStore; service: DiscoveryService; refresh(): Promise<TorrServerSource[]>; addManual(input: AddManualSourceInput): Promise<TorrServerSource>; remove(sourceId: string): Promise<void>; select(sourceId: string): Promise<void>; getActive(): Promise<TorrServerSource | undefined> }` and `createTorrServerDiscovery(opts: { services: BackendServices; storage?: StorageLike; platform: Platform; fetcher?: InstancesFetcher; transport?: HttpTransport }): TorrServerDiscovery`.
  - Providers: `[new BackendInstancesProvider({ baseUrl: services.config.get().baseUrl, token: () => services.session.get()?.token ?? null })]` (Chromium 53: no `?.` - write it out).
  - `includeLoopback: platform !== 'tv'` (TorrServer never runs on the TV itself; desktop slice may probe loopback).
  - Active selection: `omp.torrserver.active.v1` stores `sourceId`; `select` validates the id against `store.list()`; `getActive` returns undefined when stale/missing.
  - Prober: `new HttpCandidateProber({ transport: opts.transport ?? createTorrServerHttpTransport({}) })`.

- [x] **Step 1: Write the failing test** — fake fetcher returning one instance: `refresh()` stores it (source list contains host:port, discovery 'mdns'); fake fetcher 404: `refresh()` resolves with only loopback/manual entries, no throw; `addManual('http://192.168.1.9:8090')` appears in list; `select` + `getActive` round-trip through storage; `select` unknown id rejects; no token -> provider no-op (refresh still works).
- [x] **Step 2: Run test to verify it fails** — Expected: FAIL.
- [x] **Step 3: Implement** — factory per the Interfaces block; `.then` chains only.
- [x] **Step 4: Run test to verify it passes** — Expected: PASS.
- [x] **Step 5: Run guard** — Expected: PASS.
- [x] **Step 6: Commit** — `feat(client): TorrServer discovery wiring (ADR-033 endpoint as mdns source)`

### Task 4: Settings UI section

**Files:**
- Create: `apps/client/src/components/TorrServerSection.tsx`
- Modify: `apps/client/src/components/SettingsScreen.tsx` (render the section after the backend block; pass `discovery` prop)
- Modify: `apps/client/src/App.tsx` + `apps/client/src/components/Shell.tsx` (create `createTorrServerDiscovery` once per mount next to `sync`; pass through to SettingsScreen - follow the `sync` prop pattern)
- Modify: `apps/client/src/i18n/*` (ru+en keys: section title, refresh, add URL, remove, status labels ok/auth_required/self_signed/unreachable, trust warning text)
- Test: `apps/client/src/components/TorrServerSection.test.tsx`

**Interfaces:**
- Consumes: `TorrServerDiscovery` (Task 3); existing SettingsScreen section patterns (backend URL block ~`SettingsScreen.tsx:494,1008`), focus model usage from Shell.
- Produces: `TorrServerSection(props: { discovery: TorrServerDiscovery; translate: Translator; onError?: (e: Error) => void })` rendering: source list (instanceName, baseUrl, version, probe/discovery status), Refresh button, manual URL input + Add button, Remove per source, trust warning line for non-loopback sources.

- [x] **Step 1: Write the failing test** — ruling: repo has no DOM test environment (no jsdom, no .test.tsx precedent), so section logic lives in a pure model (`torrserverSectionModel.ts`, tested) and the component stays thin. Probe status labels dropped as YAGNI (probe results are not persisted in the store); rows show kind+version.
- [x] **Step 2: Run test to verify it fails** — Expected: FAIL.
- [x] **Step 3: Implement** — mirror the backend block markup/classes (Penpot tokens, `#0D1117`); all strings via translate keys.
- [x] **Step 4: Run test to verify it passes** — Expected: PASS; full client suite `pnpm test` green.
- [x] **Step 5: Run guard** — Expected: PASS.
- [x] **Step 6: Commit** — `feat(client): TorrServer discovery settings section (ADR-033 UI slice)`

### Task 5: Live TV verification (CDP)

**Files:** none (verification only; evidence screenshot under `Temp/opencode/`).

- [x] **Step 1:** Restart TorrServer spike process (`TorrServer-windows-amd64.exe --path <data> --port 8090`; EnableBonjour already persisted in its settings.json) and confirm staging omp-server runs with `TORRSERVER_MDNS=1` (log line "torrserver mDNS bridge enabled").
- [x] **Step 2:** Build client (`pnpm --filter @omp/client build`), deploy `apps/client/dist` to the staging bundle location used by the TV (precedent: `Temp/opencode/omptv`, bundle `index-*.js`).
- [x] **Step 3:** CDP driver (pattern: `Temp/opencode/cdp-qrflow.mjs` - old CDP has no `awaitPromise` serialization; use fire-and-poll globals): navigate to Settings, open TorrServer section, click Refresh, assert the discovered instance (192.168.1.121:8090, version MatriX.152) renders; screenshot evidence. POSITIVE OK 2026-12-25: instance + trust warning rendered; screenshots `tv-torrserver-ui-positive.png`/`-negative.png`. Fix commit `855f6d4` was required first (Chromium 53 runtime APIs in shipped modules - see below).
- [x] **Step 4:** Negative: stop TorrServer, Refresh again - stale sources persist by design (24h TTL), manual add still works (NEG2 OK: manual source rendered), manual remove clean (NEG-REMOVE: manual source gone from storage+UI; live discovered instance re-discovered on refresh by design). One-off route reset after 4 rapid remove clicks did NOT reproduce (0 console errors on re-test).
- [x] **Step 5:** Report results in the task report (no commit; if fixes were needed, they get their own task commits). Fix commit: `855f6d4` - guard now scans modules/torrserver/src; structuredClone (98+), AbortController (66+), crypto.randomUUID (92+) replaced with C53-safe equivalents (uuid.ts CSPRNG reuse in userdata mediaLinks/profiles/torrents/store); new guard token crypto.randomUUID.

---

## Out of scope (explicit)

- Playback wiring (`TorrServerClient` stream calls), credentials entry UI, cloud account source list (ADR-018 fallback "list from account" has no backend endpoint yet), client-native mDNS providers (desktop/mobile, ADR-018 separate task), Tizen/webOS native firmware bridges.