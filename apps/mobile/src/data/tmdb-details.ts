// Mobile TMDB detail module (plan 2026-12-28-catalog-detail Task 1): pure
// mapping of the TMDB detail JSON (/movie/{id}, /tv/{id} with
// append_to_response=credits,videos,similar) into MediaDetail, plus small
// pure helpers (Chip.key parsing, sized image URLs). apps/client core stays
// untouched (owner 2026-12-25): the TMDB id is recovered from Chip.key
// ('kind:id'). Field guards mirror parsersSearch.ts (isRecord/
// nonEmptyString/finiteNumber); rating follows the mapChip rule
// (vote_count > 0 gate, catalog.ts:168). Trailer/similar mapping per spec
// 2026-12-29-mobile-catalog-extension Task 2.

import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import { TMDB_IMAGE_BASE } from '../../../client/src/tmdb/client';
import type { TmdbClient, TmdbItem } from '../../../client/src/tmdb/client';

export interface DetailCastMember {
  /** TMDB person id (person detail tap target); null when absent. */
  id: number | null;
  name: string;
  photo: string | null;
  character: string | null;
}

/** Genre with its TMDB id (tap -> catalog genre filter). */
export interface DetailGenre {
  id: number;
  name: string;
}

/** TV season entry from the /tv/{id} `seasons` array. */
export interface DetailSeason {
  seasonNumber: number;
  name: string;
  episodeCount: number;
  /** Air year from air_date ('2026' / ''); display hint only. */
  year: string;
}

/** One episode row from /tv/{id}/season/{n}. */
export interface DetailEpisode {
  episodeNumber: number;
  name: string;
  airDate: string;
  /** 'NN мин' or '' when TMDB has no runtime. */
  runtime: string;
}

/** TMDB collection the movie belongs to (belongs_to_collection: id, name,
 * poster_path) - tap opens the collection page (/collection/{id}). */
export interface DetailCollection {
  id: number;
  name: string;
  poster: string | null;
}

export interface MediaDetail {
  kind: MediaKind;
  id: number;
  title: string;
  originalTitle: string;
  year: string;
  /** Raw ISO premiere date (release_date/first_air_date); '' when absent. */
  date: string;
  rating: string;
  voteCount: number;
  /** Localized production status (TMDB `status`); '' when unknown/absent. */
  status: string;
  /** UI tone for the status chip (ok/danger/neutral); null when no status. */
  statusTone: StatusTone | null;
  genres: string[];
  /** Genres with ids (same order as `genres`; entries without id skipped). */
  genreItems: DetailGenre[];
  overview: string;
  /** Movie runtime / TV average episode runtime as 'NN мин'; '' when absent. */
  runtime: string;
  /** TV only: season count; 0 for movies / when absent. */
  seasonCount: number;
  /** TV only: episode count; 0 for movies / when absent. */
  episodeCount: number;
  /** TV only: season list for the season/episode selector (empty for movies). */
  seasonsList: DetailSeason[];
  poster: string | null;
  backdrop: string | null;
  cast: DetailCastMember[];
  /** YouTube key of the first 'Trailer' video, else the first YouTube video
   * of any type; null when there is none (the trailer button stays hidden). */
  trailerKey: string | null;
  /** TMDB «similar» titles: cap 10, current id excluded, deduped by chip key. */
  similar: Chip[];
  /** Movie collection (belongs_to_collection); null when the movie has none
   * or the body carries no usable id/name. */
  collection: DetailCollection | null;
  /** Parser-search query: the original title (torrent releases match it), fallback the localized title. */
  searchQuery: string;
}

/** Owner-approved cap: top-10 cast row on the detail screen. */
const DETAIL_CAST_LIMIT = 10;
/** Owner-approved cap (spec 2026-12-29 builder decision): «Похожее» row. */
const SIMILAR_LIMIT = 10;

export function chipRefFromKey(
  key: string,
): { kind: MediaKind; id: number } | null {
  const parts = key.split(':');
  if (parts.length !== 2) return null;
  const [kind, rawId] = parts;
  if (kind !== 'movie' && kind !== 'tv') return null;
  if (rawId === undefined || rawId === '') return null;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return { kind, id };
}

export function detailImageUrl(
  path: string | null,
  size: 'w342' | 'w780',
): string | null {
  if (path === null) return null;
  // TMDB_IMAGE_BASE ends with the size segment and no trailing slash.
  return TMDB_IMAGE_BASE.replace('/w342', '/' + size) + path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** UI tone for a production status chip. */
export type StatusTone = 'ok' | 'danger' | 'neutral';

interface StatusEntry {
  /** Fixed Russian label shown in the UI. */
  label: string;
  tone: StatusTone;
}

/** Single status table (owner request 2026-12-29): one entry per TMDB
 * `status` value with its label AND tone, so screens never compare Russian
 * strings. Unknown/empty values are not shown at all (upstream strings never
 * reach the UI, ADR-023). Movie and TV enums differ: «Canceled» is «Закрыт»
 * for series and «Отменён» for films. */
const STATUS_TV: Record<string, StatusEntry> = {
  'Returning Series': { label: 'Снимается', tone: 'ok' },
  Ended: { label: 'Завершён', tone: 'neutral' },
  Canceled: { label: 'Закрыт', tone: 'danger' },
  'In Production': { label: 'В производстве', tone: 'ok' },
  Planned: { label: 'Запланирован', tone: 'neutral' },
  Pilot: { label: 'Пилот', tone: 'ok' },
};

const STATUS_MOVIE: Record<string, StatusEntry> = {
  Released: { label: 'Вышел', tone: 'neutral' },
  'Post Production': { label: 'Постпродакшн', tone: 'neutral' },
  'In Production': { label: 'В производстве', tone: 'ok' },
  Planned: { label: 'Запланирован', tone: 'neutral' },
  Rumored: { label: 'Слухи', tone: 'neutral' },
  Canceled: { label: 'Отменён', tone: 'danger' },
};

function statusEntry(kind: MediaKind, raw: string): StatusEntry | null {
  if (raw === '') return null;
  const table = kind === 'tv' ? STATUS_TV : STATUS_MOVIE;
  return table[raw] ?? null;
}

export function mapStatus(kind: MediaKind, raw: string): string {
  return statusEntry(kind, raw)?.label ?? '';
}

export function mapStatusTone(kind: MediaKind, raw: string): StatusTone | null {
  return statusEntry(kind, raw)?.tone ?? null;
}

// Owner 2026-12-29: vote counts use Russian units («8,0K» -> «8,0 тыс.»,
// «1.5M» -> «1,5 млн»); the decimal separator is a comma.
export function formatVoteCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) {
    const k = count / 1000;
    if (k < 10) return k.toFixed(1).replace('.', ',') + ' тыс.';
    const rounded = Math.round(k);
    if (rounded < 1000) return String(rounded) + ' тыс.';
    // 999 500..999 999 rounds up to 1000 thousand -> fall through to millions.
  }
  const m = count / 1_000_000;
  return (m < 10 ? m.toFixed(1).replace('.', ',') : String(Math.round(m))) + ' млн';
}

/** Trailer key priority (spec 2026-12-29 builder decision): first
 * site==='YouTube' && type==='Trailer'; else the first YouTube video of any
 * type; else null. Accepts the TMDB `videos` object ({results}) or a bare
 * array; garbage-safe: every entry goes through the record guard. */
export function pickTrailerKey(videos: unknown): string | null {
  let list: unknown[];
  if (Array.isArray(videos)) {
    list = videos;
  } else if (isRecord(videos) && Array.isArray(videos.results)) {
    list = videos.results;
  } else {
    list = [];
  }
  let anyYouTube: string | null = null;
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const key = nonEmptyString(entry.key);
    if (key === null) continue;
    if (entry.site !== 'YouTube') continue;
    if (entry.type === 'Trailer') return key;
    if (anyYouTube === null) anyYouTube = key;
  }
  return anyYouTube;
}

/** Kind for similar/person-credit entries (spec: kind from media_type,
 * fallback by field presence - name/first_air_date mark a tv item). */
function creditKind(entry: Record<string, unknown>): MediaKind {
  if (entry.media_type === 'movie' || entry.media_type === 'tv') {
    return entry.media_type;
  }
  return nonEmptyString(entry.name) !== null ||
    nonEmptyString(entry.first_air_date) !== null
    ? 'tv'
    : 'movie';
}

/** «Похожее» chips from the appended `similar` body (object with `results`
 * or a bare array): cap 10, dedupe by chip key, exclude the current id,
 * mapped via the shared mapChip (same as the rails). Garbage-safe. */
export function mapSimilarChips(raw: unknown, excludeId: number): Chip[] {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isRecord(raw) && Array.isArray(raw.results)) {
    list = raw.results;
  } else {
    list = [];
  }
  const chips: Chip[] = [];
  const seen: Record<string, boolean> = {};
  for (const entry of list) {
    if (chips.length >= SIMILAR_LIMIT) break;
    if (!isRecord(entry)) continue;
    const id = finiteNumber(entry.id);
    if (id === null || id === excludeId) continue;
    const kind = creditKind(entry);
    const key = kind + ':' + id;
    if (seen[key] === true) continue;
    // CodeRabbit PR #94 F-B (follow-up 5088276426): mapChip gates the rating
    // badge on vote_count > 0 and calls vote_average.toFixed - a string
    // vote_average there throws and would reject the whole detail load; skip
    // the malformed optional item. vote_count may also arrive as a numeric
    // string ("1" passes mapChip's gate via coercion), so coerce it the same
    // way before the finite-number check.
    const voteCount =
      finiteNumber(entry.vote_count) ??
      (typeof entry.vote_count === 'string' &&
      Number(entry.vote_count) > 0
        ? Number(entry.vote_count)
        : null);
    if (
      voteCount !== null &&
      voteCount > 0 &&
      finiteNumber(entry.vote_average) === null
    ) {
      continue;
    }
    seen[key] = true;
    chips.push(mapChip(entry as unknown as TmdbItem, kind, 'ru'));
  }
  return chips;
}

/** belongs_to_collection -> DetailCollection; null without a positive id or a name. */
export function mapCollectionRef(raw: unknown): DetailCollection | null {
  if (!isRecord(raw)) return null;
  const id = finiteNumber(raw.id);
  const name = nonEmptyString(raw.name);
  if (id === null || id <= 0 || name === null) return null;
  return {
    id,
    name,
    poster: detailImageUrl(nonEmptyString(raw.poster_path), 'w342'),
  };
}

export function mapDetailInfo(
  raw: unknown,
  kind: MediaKind,
  id: number,
): MediaDetail {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  // mapChip title fallback order (catalog.ts:151-156), '-' placeholder.
  const title =
    nonEmptyString(root.title) ??
    nonEmptyString(root.name) ??
    nonEmptyString(root.original_title) ??
    nonEmptyString(root.original_name) ??
    '-';
  const originalTitle =
    nonEmptyString(root.original_title) ??
    nonEmptyString(root.original_name) ??
    title;
  const date =
    nonEmptyString(root.release_date) ??
    nonEmptyString(root.first_air_date) ??
    '';
  const year = date.length >= 4 ? date.slice(0, 4) : '';
  const voteCount = finiteNumber(root.vote_count) ?? 0;
  const rating =
    voteCount > 0 ? (finiteNumber(root.vote_average) ?? 0).toFixed(1) : '';
  const statusRaw = nonEmptyString(root.status) ?? '';
  const statusInfo = statusEntry(kind, statusRaw);
  const status = statusInfo?.label ?? '';
  const statusTone = statusInfo?.tone ?? null;
  const genreList = Array.isArray(root.genres) ? root.genres : [];
  const genreItems: DetailGenre[] = [];
  const genres: string[] = [];
  for (const genre of genreList) {
    if (!isRecord(genre)) continue;
    const name = nonEmptyString(genre.name);
    if (name === null) continue;
    genres.push(name);
    const genreId = finiteNumber(genre.id);
    if (genreId !== null) genreItems.push({ id: genreId, name });
  }
  let runtime = '';
  if (kind === 'movie') {
    const mins = finiteNumber(root.runtime);
    if (mins !== null && mins > 0) runtime = mins + ' мин';
  } else {
    // Owner 2026-12-29: average episode runtime from episode_run_time.
    const list = Array.isArray(root.episode_run_time) ? root.episode_run_time : [];
    let sum = 0;
    let count = 0;
    for (const value of list) {
      const mins = finiteNumber(value);
      if (mins !== null && mins > 0) {
        sum += mins;
        count += 1;
      }
    }
    if (count > 0) runtime = Math.round(sum / count) + ' мин';
  }
  let seasonCount = 0;
  let episodeCount = 0;
  if (kind === 'tv') {
    const seasonsRaw = finiteNumber(root.number_of_seasons);
    if (seasonsRaw !== null && seasonsRaw > 0) seasonCount = Math.floor(seasonsRaw);
    const episodesRaw = finiteNumber(root.number_of_episodes);
    if (episodesRaw !== null && episodesRaw > 0) episodeCount = Math.floor(episodesRaw);
  }
  const seasonsList: DetailSeason[] = [];
  if (kind === 'tv' && Array.isArray(root.seasons)) {
    for (const season of root.seasons) {
      if (!isRecord(season)) continue;
      const seasonNumber = finiteNumber(season.season_number);
      if (seasonNumber === null || seasonNumber <= 0) continue;
      const episodeCount = finiteNumber(season.episode_count) ?? 0;
      const airDate = nonEmptyString(season.air_date) ?? '';
      seasonsList.push({
        seasonNumber,
        name: nonEmptyString(season.name) ?? 'Сезон ' + String(seasonNumber),
        episodeCount,
        year: airDate.length >= 4 ? airDate.slice(0, 4) : '',
      });
    }
    seasonsList.sort((a, b) => a.seasonNumber - b.seasonNumber);
  }
  const credits: Record<string, unknown> = isRecord(root.credits) ? root.credits : {};
  const castRaw = Array.isArray(credits.cast) ? credits.cast : [];
  const cast: DetailCastMember[] = [];
  for (const member of castRaw) {
    if (cast.length >= DETAIL_CAST_LIMIT) break;
    if (!isRecord(member)) continue;
    const name = nonEmptyString(member.name);
    if (name === null) continue;
    cast.push({
      id: finiteNumber(member.id),
      name,
      photo: detailImageUrl(nonEmptyString(member.profile_path), 'w342'),
      character: nonEmptyString(member.character),
    });
  }
  return {
    kind,
    id,
    title,
    originalTitle,
    year,
    date,
    rating,
    voteCount,
    status,
    statusTone,
    genres,
    genreItems,
    overview: nonEmptyString(root.overview) ?? '',
    runtime,
    seasonCount,
    episodeCount,
    seasonsList,
    poster: detailImageUrl(nonEmptyString(root.poster_path), 'w342'),
    backdrop: detailImageUrl(nonEmptyString(root.backdrop_path), 'w780'),
    cast,
    trailerKey: pickTrailerKey(root.videos),
    similar: mapSimilarChips(root.similar, id),
    collection: kind === 'movie' ? mapCollectionRef(root.belongs_to_collection) : null,
    searchQuery: originalTitle,
  };
}

export interface MediaDetailResult {
  detail: MediaDetail;
  stale: boolean;
}

export async function fetchMediaDetail(
  client: TmdbClient,
  kind: MediaKind,
  id: number,
): Promise<MediaDetailResult> {
  // client.get returns the parsed JSON typed as TmdbResult; a single-item
  // detail body does not match that shape, so it is re-guarded in mapDetailInfo.
  const raw = (await client.get('/' + kind + '/' + id, {
    append_to_response: 'credits,videos,similar',
  })) as unknown;
  return {
    detail: mapDetailInfo(raw, kind, id),
    stale: (raw as { stale?: boolean } | null)?.stale === true,
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Owner 2026-12-29: episode air date for display - 'YYYY-MM-DD' becomes
 * 'DD.MM.YYYY'; empty or malformed input yields ''. */
export function formatAirDate(airDate: string): string {
  if (!ISO_DATE_RE.test(airDate)) return '';
  return airDate.slice(8, 10) + '.' + airDate.slice(5, 7) + '.' + airDate.slice(0, 4);
}

/** Owner 2026-12-29: true when a valid ISO air date is strictly after
 * `now`'s local day - the detail card dims not-yet-aired episode rows.
 * Empty/malformed dates count as not future (unknown). */
export function isFutureAirDate(airDate: string, now: Date = new Date()): boolean {
  if (!ISO_DATE_RE.test(airDate)) return false;
  const today =
    String(now.getFullYear()) +
    '-' +
    String(now.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(now.getDate()).padStart(2, '0');
  return airDate > today;
}

/** Owner 2026-12-29: duration everywhere is «XXч.YYм» (85 -> '01ч.25м',
 * 120 -> '02ч.00м'); under an hour only minutes are shown (45 -> '45м').
 * Input without leading minutes is returned unchanged (garbage-safe). */
export function formatDuration(runtime: string): string {
  const match = /^(\d+)\s*мин/.exec(runtime.trim());
  if (match === null) return runtime;
  const total = Number(match[1]);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return String(minutes) + 'м';
  return (
    String(hours).padStart(2, '0') + 'ч.' + String(minutes).padStart(2, '0') + 'м'
  );
}

/** Russian plural form for a count: 1 сезон, 2 сезона, 5 сезонов. */
function pluralRu(count: number, one: string, few: string, many: string): string {
  const n10 = count % 10;
  const n100 = count % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

/** Owner 2026-12-29: «2 сезона · 16 серий» (zero/absent parts omitted). */
export function formatSeasonsEpisodes(seasons: number, episodes: number): string {
  const parts: string[] = [];
  if (seasons > 0) parts.push(seasons + ' ' + pluralRu(seasons, 'сезон', 'сезона', 'сезонов'));
  if (episodes > 0) parts.push(episodes + ' ' + pluralRu(episodes, 'серия', 'серии', 'серий'));
  return parts.join(' · ');
}

/** Season episodes from /tv/{id}/season/{n} (episode rows: number, name,
 * air date, runtime). Garbage-safe: a non-array `episodes` yields []. */
export function mapSeasonEpisodes(raw: unknown): DetailEpisode[] {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  const list = Array.isArray(root.episodes) ? root.episodes : [];
  const episodes: DetailEpisode[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const episodeNumber = finiteNumber(entry.episode_number);
    if (episodeNumber === null) continue;
    const mins = finiteNumber(entry.runtime);
    episodes.push({
      episodeNumber,
      name: nonEmptyString(entry.name) ?? '',
      airDate: nonEmptyString(entry.air_date) ?? '',
      runtime: mins !== null && mins > 0 ? mins + ' мин' : '',
    });
  }
  episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
  return episodes;
}

export interface SeasonEpisodesResult {
  episodes: DetailEpisode[];
  stale: boolean;
}

export async function fetchSeasonEpisodes(
  client: TmdbClient,
  id: number,
  seasonNumber: number,
): Promise<SeasonEpisodesResult> {
  const raw = (await client.get('/tv/' + id + '/season/' + String(seasonNumber))) as unknown;
  return {
    episodes: mapSeasonEpisodes(raw),
    stale: (raw as { stale?: boolean } | null)?.stale === true,
  };
}