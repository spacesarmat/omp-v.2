// People feed for the mobile catalog «Люди» mode (owner 2026-12-25):
// /person/popular pages via the shared client, mobile-only mapping
// (apps/client core untouched). Same page-size/cap rules as tmdb-trending.
import { TMDB_IMAGE_BASE } from '../../../client/src/tmdb/client';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { TRENDING_MAX_PAGES, TRENDING_PAGE_SIZE } from './tmdb-trending';

export interface PersonCard {
  key: string;
  name: string;
  photo: string | null;
}

export async function fetchPeoplePage(
  client: TmdbClient,
  page: number,
): Promise<{ cards: PersonCard[]; hasMore: boolean; stale: boolean }> {
  const res = await client.get('/person/popular', { page });
  const list = res.results || [];
  const cards: PersonCard[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item === undefined) {
      continue;
    }
    // Person items carry profile_path, which is not part of the shared
    // TmdbItem (movie/tv) type; cast locally, core untouched.
    const raw = item as unknown as {
      id: number;
      name?: string;
      original_name?: string;
      profile_path?: string | null;
    };
    cards.push({
      key: 'person:' + raw.id,
      name: raw.name || raw.original_name || '-',
      photo: raw.profile_path ? TMDB_IMAGE_BASE + raw.profile_path : null,
    });
  }
  return {
    cards,
    hasMore: page < TRENDING_MAX_PAGES && list.length >= TRENDING_PAGE_SIZE,
    stale: res.stale === true,
  };
}