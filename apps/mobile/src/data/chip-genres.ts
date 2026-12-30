// Mobile-only genre helpers (owner 2026-12-29: list rows show «рейтинг /
// жанр»). TMDB list/search items carry genre_ids, but the shared mapChip does
// not keep them (client core contract untouched) - the id list is attached
// here as an extra property on the chip object.
import type { Chip } from '../../../client/src/tmdb/catalog';

export type GenreChip = Chip & { genreIds?: number[] };

export function withGenreIds(chip: Chip, raw: unknown): GenreChip {
  const ids = (raw as { genre_ids?: unknown }).genre_ids;
  if (!Array.isArray(ids)) {
    return chip;
  }
  const genreIds = ids.filter((id): id is number => typeof id === 'number');
  return genreIds.length === 0 ? chip : { ...chip, genreIds };
}

export function genreNames(
  chip: Chip,
  genres: ReadonlyArray<{ id: number; name: string }>,
): string[] {
  const ids = (chip as GenreChip).genreIds;
  if (ids === undefined || ids.length === 0 || genres.length === 0) {
    return [];
  }
  const byId = new Map<number, string>();
  for (const genre of genres) {
    byId.set(genre.id, genre.name);
  }
  const names: string[] = [];
  for (const id of ids) {
    const name = byId.get(id);
    if (name !== undefined && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}
