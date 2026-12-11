// Catalog screen - horizontal rails per tab (design TZ «Дизайн
// каталога TMDB» 2026-12-10, variant C; Penpot «Каталог TMDB — рельсы»).
// Rail lists (owner decision 2026-12-11): «Все» shows nine rails in the
// owner's order (trending, popular movies/series, cinema now/upcoming,
// on TV, airing today, top rated movies/series); «Фильмы»/«Сериалы» keep
// the original four merged rails.
//
// Data (mechanics TZ «Механика каталога TMDB» 2026-12-10):
// - with a TMDB key in settings: real rails (loading/ok/empty/error per
//   rail, retry per rail, hidden empty rails, «Каталог пуст» when all are
//   empty); tab switch refetches with a token guard against stale races;
// - without a key: a hint block with a button to Settings (owner decision
//   2026-12-11; the design mock is gone), zero network requests.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// flex/grid gap (margins), no inset shorthand, no async/await.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Translate } from '../i18n/i18n';
import type { Language, SettingsStore } from '../settings/settings';
import { createTmdbClient } from '../tmdb/client';
import type { TmdbClient } from '../tmdb/client';
import { airingNow, fetchRailChips, railsForTab } from '../tmdb/catalog';
import type { Chip, RailId, TabId } from '../tmdb/catalog';
import { LazyImage } from './LazyImage';

export interface CatalogScreenProps {
  translate: Translate;
  settings: SettingsStore;
  // Hint block (no TMDB key): the button routes to Settings (Shell owns
  // the router; mechanics TZ 6, owner decision 2026-12-11).
  onOpenSettings: () => void;
  // Content-focus reconciliation (CodeRabbit finding, PR #18
  // second-round): called after every rail-list render, so the
  // content-focus model can clamp its index and re-apply the ring when
  // a rail's buttons mount/unmount outside key handling (retry ->
  // loading unmounts the ringed Retry button; error -> loading swaps it
  // for a fresh one). Wired in Shell to contentFocus.resync; the model
  // is inert while the nav ring owns the d-pad.
  onFocusListChanged: () => void;
}

// Pill state includes «Фильтры» (sheet trigger, TZ 8); the data tab is
// tracked separately so switching to filters never refetches rails.
type CatalogTab = TabId | 'filters';

const TABS: Array<{ id: CatalogTab; key: string }> = [
  { id: 'all', key: 'catalog.tab.all' },
  { id: 'films', key: 'catalog.tab.films' },
  { id: 'series', key: 'catalog.tab.series' },
  { id: 'filters', key: 'catalog.tab.filters' },
];

// Rail metadata: title key + which chip field feeds the meta line
// (mechanics TZ 5: year / watching counter / premiere date). The «Все» tab
// rails follow the owner's nine-rail structure (2026-12-11): live-style
// rails (trending, on TV, airing today) carry the watching counter + dot,
// cinema rails the premiere date, popularity/rating rails the year.
const RAIL_TITLE_KEY: Record<RailId, string> = {
  popular: 'catalog.rail.popular',
  watching: 'catalog.rail.watching',
  upcoming: 'catalog.rail.upcoming',
  best: 'catalog.rail.best',
  trending: 'catalog.rail.trending',
  moviesPopular: 'catalog.rail.moviesPopular',
  seriesPopular: 'catalog.rail.seriesPopular',
  nowPlaying: 'catalog.rail.nowPlaying',
  comingSoon: 'catalog.rail.comingSoon',
  onTv: 'catalog.rail.onTv',
  airingToday: 'catalog.rail.airingToday',
  topRatedMovies: 'catalog.rail.topRatedMovies',
  topRatedSeries: 'catalog.rail.topRatedSeries',
};

const RAIL_META: Record<RailId, 'year' | 'watching' | 'date'> = {
  popular: 'year',
  watching: 'watching',
  upcoming: 'date',
  best: 'year',
  trending: 'watching',
  moviesPopular: 'year',
  seriesPopular: 'year',
  nowPlaying: 'date',
  comingSoon: 'date',
  onTv: 'watching',
  airingToday: 'watching',
  topRatedMovies: 'year',
  topRatedSeries: 'year',
};

type RailStatus = 'loading' | 'ok' | 'error' | 'empty';

interface RailState {
  id: RailId;
  status: RailStatus;
  chips: Chip[];
}

function loadingRails(tab: TabId): RailState[] {
  return railsForTab(tab).map((id) => ({
    id,
    status: 'loading' as RailStatus,
    chips: [],
  }));
}

function replaceRail(
  rails: RailState[],
  id: RailId,
  next: RailState,
): RailState[] {
  const out: RailState[] = [];
  for (let i = 0; i < rails.length; i += 1) {
    const rail = rails[i];
    if (rail !== undefined) {
      out.push(rail.id === id ? next : rail);
    }
  }
  return out;
}

function metaText(
  chip: Chip,
  meta: string,
  translate: Translate,
  today: string,
): string {
  if (meta === 'watching') {
    return chip.watching + ' ' + translate('catalog.meta.watching');
  }
  if (meta === 'date') {
    // Upcoming rail: tv shows from /tv/on_the_air have past premiere
    // dates (original air) - label them «Сейчас в эфире» instead
    // (mechanics TZ open question 6, decided 2026-12-11).
    if (airingNow(chip, today)) {
      return translate('catalog.meta.airing');
    }
    return chip.date;
  }
  return chip.year;
}

// One rail fetch; stale responses are dropped by a two-part guard:
// - token: the load generation (tab switch / settings change bumps
//   tokenRef), so an older tab's response never lands on the new one;
// - attempt: the per-rail request counter (bumped by every load and
//   retry), so an obsolete retry can never apply after a newer attempt -
//   e.g. an older failed retry restoring the error state after a newer
//   retry succeeded (CodeRabbit finding, PR #18).
// Errors land in the rail's own error state with a retry button
// (mechanics TZ 6).
function loadRail(
  client: TmdbClient,
  tab: TabId,
  id: RailId,
  language: Language,
  token: number,
  currentToken: () => number,
  attempt: number,
  currentAttempt: () => number,
  setRails: (update: (rails: RailState[]) => RailState[]) => void,
): void {
  function obsolete(): boolean {
    return currentToken() !== token || currentAttempt() !== attempt;
  }
  fetchRailChips(client, tab, id, language).then(
    (chips) => {
      if (obsolete()) {
        return;
      }
      setRails((rails) =>
        replaceRail(rails, id, {
          id,
          status: chips.length > 0 ? 'ok' : 'empty',
          chips,
        }),
      );
    },
    () => {
      if (obsolete()) {
        return;
      }
      setRails((rails) =>
        replaceRail(rails, id, { id, status: 'error', chips: [] }),
      );
    },
  );
}

export function CatalogScreen(props: CatalogScreenProps) {
  const [tab, setTab] = useState<CatalogTab>('all');
  const [contentTab, setContentTab] = useState<TabId>('all');
  // Any settings change (key, language) re-runs the load effect; the
  // catalog reads the store per render, so this tick is the only trigger.
  const [settingsTick, setSettingsTick] = useState(0);
  const [rails, setRails] = useState<RailState[]>([]);
  const tokenRef = useRef(0);
  // Per-rail request counter (CodeRabbit finding, PR #18): every load
  // (initial, tab switch, retry) claims a new attempt id for the rail,
  // and a response only applies while it is still that rail's latest
  // attempt - so overlapping or obsolete retries can never clobber a
  // newer result.
  const attemptRef = useRef<Record<string, number>>({});

  function attemptOf(id: RailId): number {
    const value = attemptRef.current[id];
    return value === undefined ? 0 : value;
  }

  function nextAttempt(id: RailId): number {
    const next = attemptOf(id) + 1;
    attemptRef.current[id] = next;
    return next;
  }

  const clientRef = useRef<TmdbClient | null>(null);
  if (clientRef.current === null) {
    // The client reads key/language lazily per request, so one instance
    // serves the whole mount.
    clientRef.current = createTmdbClient({
      getApiKey: () => props.settings.get().tmdbApiKey,
      language: () => props.settings.get().language,
    });
  }
  const client = clientRef.current;

  useEffect(() => {
    const unsubscribe = props.settings.subscribe(() => {
      setSettingsTick((t) => t + 1);
    });
    return unsubscribe;
  }, [props.settings]);

  // Reconcile the TV content-focus ring after the rail list changes
  // (CodeRabbit finding, PR #18 second-round): the hook runs after
  // Preact commits the DOM, so the model's query sees the new button
  // list - the ringed Retry button may be gone (retry -> loading) and
  // the replacement Retry (error again) needs its ring back.
  // useLayoutEffect (third-round follow-up): it runs synchronously after
  // the DOM commit and before the browser paints, so the ring is
  // reconciled before any keydown (Enter included) can be processed - a
  // useEffect runs after paint, leaving a window where Enter could
  // activate the next button without a visible ring. Inert while the
  // nav ring owns the d-pad (model.resync).
  useLayoutEffect(() => {
    props.onFocusListChanged();
  }, [rails, props.onFocusListChanged]);

  const apiKey = props.settings.get().tmdbApiKey;
  const language = props.settings.get().language;
  const noKey = apiKey.trim() === '';
  // ISO "today" for the airingNow() past-date check (upcoming rail).
  const today = new Date().toISOString().slice(0, 10);

  useEffect(() => {
    tokenRef.current += 1;
    const token = tokenRef.current;
    if (noKey) {
      // No key: the hint block replaces the rails (mechanics TZ 6).
      setRails([]);
      return;
    }
    setRails(loadingRails(contentTab));
    const ids = railsForTab(contentTab);
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (id === undefined) {
        continue;
      }
      // Claim a fresh attempt per rail so any in-flight request from an
      // earlier generation is dropped by loadRail's guard.
      const attempt = nextAttempt(id);
      loadRail(
        client,
        contentTab,
        id,
        language,
        token,
        () => tokenRef.current,
        attempt,
        () => attemptOf(id),
        setRails,
      );
    }
  }, [contentTab, noKey, language, settingsTick]);

  const allEmpty =
    !noKey &&
    rails.length > 0 &&
    rails.every((rail) => rail.status === 'empty');

  return (
    <section class="omp-catalog">
      <header class="omp-catalog__header">
        <h1 class="omp-catalog__title">{props.translate('nav.catalog')}</h1>
        <button type="button" class="omp-catalog__account" aria-label="account">
          <span class="omp-catalog__account-head" aria-hidden="true" />
          <span class="omp-catalog__account-body" aria-hidden="true" />
        </button>
      </header>

      <div class="omp-catalog__tabs" role="tablist">
        {TABS.map((t) => (
          <button
            type="button"
            key={t.id}
            role="tab"
            aria-selected={tab === t.id ? 'true' : 'false'}
            class={
              tab === t.id
                ? 'omp-catalog__tab omp-catalog__tab--active'
                : 'omp-catalog__tab'
            }
            onClick={() => {
              setTab(t.id);
              // «Фильтры» is a sheet trigger (TZ 8): the content tab and
              // its rails stay untouched.
              if (t.id !== 'filters') {
                setContentTab(t.id);
              }
            }}
          >
            {props.translate(t.key)}
          </button>
        ))}
        <button type="button" class="omp-catalog__icon-btn" aria-label="sort">
          <span class="omp-catalog__sort-bar omp-catalog__sort-bar--1" aria-hidden="true" />
          <span class="omp-catalog__sort-bar omp-catalog__sort-bar--2" aria-hidden="true" />
          <span class="omp-catalog__sort-bar omp-catalog__sort-bar--3" aria-hidden="true" />
        </button>
        <button type="button" class="omp-catalog__icon-btn omp-catalog__icon-btn--mode" aria-label="view mode">
          <span class="omp-catalog__mode-cell" aria-hidden="true" />
          <span class="omp-catalog__mode-cell" aria-hidden="true" />
          <span class="omp-catalog__mode-cell" aria-hidden="true" />
          <span class="omp-catalog__mode-cell" aria-hidden="true" />
        </button>
      </div>

      {noKey ? (
        <div class="omp-catalog__nokey">
          <h2 class="omp-catalog__nokey-title">
            {props.translate('catalog.nokey.title')}
          </h2>
          <p class="omp-catalog__nokey-hint">
            {props.translate('catalog.nokey.hint')}
          </p>
          <button
            type="button"
            class="omp-catalog__nokey-btn"
            onClick={props.onOpenSettings}
          >
            {props.translate('catalog.nokey.action')}
          </button>
        </div>
      ) : (
        <div class="omp-catalog__rails">
        {rails.map((rail) => {
          // Empty rails are hidden (mechanics TZ 6); the all-empty case is
          // reported once below the rail list.
          if (rail.status === 'empty') {
            return null;
          }
          return (
            <section class="omp-catalog__rail" key={rail.id}>
              <div class="omp-catalog__rail-header">
                {RAIL_META[rail.id] === 'watching' ? (
                  <span class="omp-catalog__live-dot" aria-hidden="true" />
                ) : null}
                <h2 class="omp-catalog__rail-title">
                  {props.translate(RAIL_TITLE_KEY[rail.id])}
                </h2>
                <button type="button" class="omp-catalog__rail-more" aria-label={rail.id}>
                  <span aria-hidden="true">{'→'}</span>
                </button>
              </div>
              {rail.status === 'loading' ? (
                <p class="omp-catalog__state">
                  {props.translate('catalog.state.loading')}
                </p>
              ) : rail.status === 'error' ? (
                <div class="omp-catalog__state-row">
                  <p class="omp-catalog__state">
                    {props.translate('catalog.state.error')}
                  </p>
                  <button
                    type="button"
                    class="omp-catalog__retry"
                    onClick={() => {
                      // Enter loading BEFORE refetching: the retry button
                      // unmounts with the error state, so a second click
                      // cannot start an overlapping request, and the fresh
                      // per-rail attempt id drops any obsolete response
                      // (CodeRabbit finding, PR #18).
                      setRails((rs) =>
                        replaceRail(rs, rail.id, {
                          id: rail.id,
                          status: 'loading',
                          chips: [],
                        }),
                      );
                      const attempt = nextAttempt(rail.id);
                      loadRail(
                        client,
                        contentTab,
                        rail.id,
                        language,
                        tokenRef.current,
                        () => tokenRef.current,
                        attempt,
                        () => attemptOf(rail.id),
                        setRails,
                      );
                    }}
                  >
                    {props.translate('catalog.state.retry')}
                  </button>
                </div>
              ) : (
                <div class="omp-catalog__rail-scroll">
                  {rail.chips.map((chip) => (
                    <article class="omp-catalog__chip" key={chip.key}>
                      <div
                        class={
                          'omp-catalog__poster omp-catalog__poster--' +
                          chip.gradient
                        }
                      >
                        {chip.poster !== null ? (
                          <LazyImage
                            class="omp-catalog__poster-img"
                            src={chip.poster}
                            alt=""
                          />
                        ) : null}
                        {chip.rating !== '' ? (
                          <span class="omp-catalog__badge">
                            <span class="omp-catalog__badge-star" aria-hidden="true">
                              ★
                            </span>
                            <span class="omp-catalog__badge-value">
                              {chip.rating}
                            </span>
                          </span>
                        ) : null}
                      </div>
                      <h3 class="omp-catalog__chip-title">{chip.title}</h3>
                      <p
                        class={
                          RAIL_META[rail.id] === 'watching'
                            ? 'omp-catalog__chip-meta omp-catalog__chip-meta--watching'
                            : 'omp-catalog__chip-meta'
                        }
                      >
                        {metaText(chip, RAIL_META[rail.id], props.translate, today)}
                      </p>
                    </article>
                  ))}
                </div>
              )}
            </section>
          );
        })}
        {allEmpty ? (
          <p class="omp-catalog__state omp-catalog__state--empty">
            {props.translate('catalog.state.empty')}
          </p>
        ) : null}
        </div>
      )}

      <button type="button" class="omp-catalog__fab" aria-label="search">
        <span class="omp-catalog__fab-lens" aria-hidden="true" />
        <span class="omp-catalog__fab-handle" aria-hidden="true" />
      </button>
    </section>
  );
}