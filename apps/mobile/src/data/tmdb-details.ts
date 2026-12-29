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
  name: string;
  photo: string | null;
  character: string | null;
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
  genres: string[];
  overview: string;
  /** Movie runtime / TV first-episode runtime as 'NN мин'; '' when absent. */
  runtime: string;
  /** TV only: 'Сезонов: N · Эпизодов: M' (absent segments omitted); '' for movies. */
  seasons: string;
  poster: string | null;
  backdrop: string | null;
  cast: DetailCastMember[];
  /** YouTube key of the first 'Trailer' video, else the first YouTube video
   * of any type; null when there is none (the trailer button stays hidden). */
  trailerKey: string | null;
  /** TMDB «similar» titles: cap 10, current id excluded, deduped by chip key. */
  similar: Chip[];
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
 * fallback by field presence — name/first_air_date mark a tv item). */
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
    // badge on vote_count > 0 and calls vote_average.toFixed — a string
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

export function mapDetailInfo(
  raw: unknown,
  kind: MediaKind,
  id: number,
): MediaDetail {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  // mapChip title fallback order (catalog.ts:151-156), '—' placeholder.
  const title =
    nonEmptyString(root.title) ??
    nonEmptyString(root.name) ??
    nonEmptyString(root.original_title) ??
    nonEmptyString(root.original_name) ??
    '—';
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
  const genreList = Array.isArray(root.genres) ? root.genres : [];
  const genres: string[] = [];
  for (const genre of genreList) {
    if (!isRecord(genre)) continue;
    const name = nonEmptyString(genre.name);
    if (name !== null) genres.push(name);
  }
  let runtime = '';
  if (kind === 'movie') {
    const mins = finiteNumber(root.runtime);
    if (mins !== null && mins > 0) runtime = mins + ' мин';
  } else {
    const episodes = Array.isArray(root.episode_run_time)
      ? root.episode_run_time
      : [];
    const first = finiteNumber(episodes[0]);
    if (first !== null && first > 0) runtime = first + ' мин';
  }
  let seasons = '';
  if (kind === 'tv') {
    const seasonCount = finiteNumber(root.number_of_seasons);
    const episodeCount = finiteNumber(root.number_of_episodes);
    const parts: string[] = [];
    if (seasonCount !== null && seasonCount > 0) {
      parts.push('Сезонов: ' + seasonCount);
    }
    if (episodeCount !== null && episodeCount > 0) {
      parts.push('Эпизодов: ' + episodeCount);
    }
    seasons = parts.join(' · ');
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
    genres,
    overview: nonEmptyString(root.overview) ?? '',
    runtime,
    seasons,
    poster: detailImageUrl(nonEmptyString(root.poster_path), 'w342'),
    backdrop: detailImageUrl(nonEmptyString(root.backdrop_path), 'w780'),
    cast,
    trailerKey: pickTrailerKey(root.videos),
    similar: mapSimilarChips(root.similar, id),
    searchQuery: originalTitle,
  };
}

export async function fetchMediaDetail(
  client: TmdbClient,
  kind: MediaKind,
  id: number,
): Promise<MediaDetail> {
  // client.get returns the parsed JSON typed as TmdbResult; a single-item
  // detail body does not match that shape, so it is re-guarded in mapDetailInfo.
  const raw = (await client.get('/' + kind + '/' + id, {
    append_to_response: 'credits,videos,similar',
  })) as unknown;
  return mapDetailInfo(raw, kind, id);
}