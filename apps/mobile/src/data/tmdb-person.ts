// Person detail for the mobile «Люди» mode (spec 2026-12-29-mobile-catalog-
// extension Task 2): /person/{id} with append_to_response=movie_credits
// mapped into PersonDetail (name, photo, biography, «Известно по» chips).
// Mobile-only mapping — apps/client core stays untouched, same pattern as
// tmdb-people.ts; knownFor uses the shared mapChip with the DETAIL_CAST_LIMIT
// cap pattern (cap 10, dedupe by chip key). Field guards mirror tmdb-details.ts.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import { TMDB_IMAGE_BASE } from '../../../client/src/tmdb/client';
import type { TmdbClient, TmdbItem } from '../../../client/src/tmdb/client';

export interface PersonDetail {
  name: string;
  /** TMDB w342 portrait; null when profile_path is absent. */
  photo: string | null;
  /** '' when TMDB has no biography. */
  biography: string;
  /** «Известно по»: movie_credits cast + crew chips, cap 10, deduped by key. */
  knownFor: Chip[];
}

/** Owner-approved cap (spec 2026-12-29 builder decision): «Известно по» row,
 * DETAIL_CAST_LIMIT pattern. */
const KNOWN_FOR_LIMIT = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Kind from media_type (spec: movie/tv in movie_credits), fallback by field
 * presence — name/first_air_date mark a tv item. */
function creditKind(entry: Record<string, unknown>): MediaKind {
  if (entry.media_type === 'movie' || entry.media_type === 'tv') {
    return entry.media_type;
  }
  return nonEmptyString(entry.name) !== null ||
    nonEmptyString(entry.first_air_date) !== null
    ? 'tv'
    : 'movie';
}

export function mapPersonDetail(raw: unknown): PersonDetail {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  const name =
    nonEmptyString(root.name) ?? nonEmptyString(root.original_name) ?? '—';
  const profilePath = nonEmptyString(root.profile_path);
  const credits: Record<string, unknown> = isRecord(root.movie_credits)
    ? root.movie_credits
    : {};
  const castRaw = Array.isArray(credits.cast) ? credits.cast : [];
  const crewRaw = Array.isArray(credits.crew) ? credits.crew : [];
  const knownFor: Chip[] = [];
  const seen: Record<string, boolean> = {};
  // Cast first, then crew; one shared dedupe map so a credit present in both
  // lists yields one chip.
  for (const list of [castRaw, crewRaw]) {
    for (const entry of list) {
      if (knownFor.length >= KNOWN_FOR_LIMIT) break;
      if (!isRecord(entry)) continue;
      const id = finiteNumber(entry.id);
      if (id === null) continue;
      const kind = creditKind(entry);
      const key = kind + ':' + id;
      if (seen[key] === true) continue;
      seen[key] = true;
      knownFor.push(mapChip(entry as unknown as TmdbItem, kind, 'ru'));
    }
  }
  return {
    name,
    photo: profilePath !== null ? TMDB_IMAGE_BASE + profilePath : null,
    biography: nonEmptyString(root.biography) ?? '',
    knownFor,
  };
}

export async function fetchPersonDetail(
  client: TmdbClient,
  id: number,
): Promise<PersonDetail> {
  // client.get returns the parsed JSON typed as TmdbResult; a single-person
  // body does not match that shape, so it is re-guarded in mapPersonDetail.
  const raw = (await client.get('/person/' + id, {
    append_to_response: 'movie_credits',
  })) as unknown;
  return mapPersonDetail(raw);
}