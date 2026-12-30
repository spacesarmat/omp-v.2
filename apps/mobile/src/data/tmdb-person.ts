// Person detail for the mobile «Люди» mode (spec 2026-12-29-mobile-catalog-
// extension Task 2): /person/{id} with append_to_response=movie_credits,
// tv_credits mapped into PersonDetail (name, photo, biography, facts,
// filmography chronology).
// Mobile-only mapping - apps/client core stays untouched, same pattern as
// tmdb-people.ts; credits (owner 2026-12-30, TMDB person page chronology) =
// acting roles from movie + tv cast and jobs from crew (directors, writers and
// other non-actors), via the shared mapChip, newest première first, undated
// last. The «Известно по» row was removed by the owner
// 2026-12-30 (it duplicated the top of the filmography), so knownFor and
// KNOWN_FOR_LIMIT are gone. Field guards mirror tmdb-details.ts.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import { TMDB_IMAGE_BASE } from '../../../client/src/tmdb/client';
import type { TmdbClient, TmdbItem } from '../../../client/src/tmdb/client';
import { formatAirDate } from './tmdb-details';

/** One filmography credit (sorted by chip.rawDate). */
export interface PersonCredit {
  /** Movie/tv chip (tap opens the detail card through onOpenChip). */
  chip: Chip;
  /** Character (cast) or crew job (director, writer, ...); '' when unknown. */
  character: string;
}

/** «Личная информация» человека (TMDB person page right column). Every field
 * is '' when TMDB has no usable value - the screen hides empty rows. */
export interface PersonInfo {
  /** «Известность за»: localized known_for_department; '' when unknown. */
  knownFor: string;
  /** «Пол»: «Мужской» / «Женский»; '' when TMDB reports 0/absent. */
  gender: string;
  /** «Дата рождения» DD.MM.YYYY; '' when absent. */
  birthday: string;
  /** «Дата смерти» DD.MM.YYYY; '' while alive / absent. */
  deathday: string;
  /** «Место рождения»; '' when absent. */
  placeOfBirth: string;
}

export interface PersonDetail {
  name: string;
  /** TMDB w342 portrait; null when profile_path is absent. */
  photo: string | null;
  /** '' when TMDB has no biography. */
  biography: string;
  /** Chronology: acting roles (movie + tv cast), newest première first,
   * undated last, deduped by chip key. */
  credits: PersonCredit[];
  /** Right-column facts next to the photo. */
  info: PersonInfo;
}

/** known_for_department -> Russian label (TMDB ru wording, fixed strings only). */
const KNOWN_FOR_DEPARTMENTS: Record<string, string> = {
  Acting: 'Актёрское мастерство',
  Directing: 'Режиссура',
  Writing: 'Сценарий',
  Production: 'Продюсер',
  Sound: 'Звук',
  Camera: 'Камера',
  Editing: 'Монтаж',
  Art: 'Художник',
  'Costume & Make-Up': 'Костюмы и грим',
  'Visual Effects': 'Визуальные эффекты',
  Lighting: 'Свет',
  Crew: 'Съёмочная группа',
};

function mapGender(raw: unknown): string {
  if (raw === 2) return 'Мужской';
  if (raw === 1) return 'Женский';
  return '';
}

/** Person facts from the /person/{id} body; missing values stay ''. */
export function mapPersonInfo(root: Record<string, unknown>): PersonInfo {
  const department = nonEmptyString(root.known_for_department);
  const birthday = nonEmptyString(root.birthday);
  const deathday = nonEmptyString(root.deathday);
  return {
    knownFor: department !== null ? (KNOWN_FOR_DEPARTMENTS[department] ?? '') : '',
    gender: mapGender(root.gender),
    birthday: formatAirDate(birthday ?? ''),
    deathday: formatAirDate(deathday ?? ''),
    placeOfBirth: nonEmptyString(root.place_of_birth) ?? '',
  };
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

/** Kind from media_type (spec: movie/tv in movie_credits), fallback by field
 * presence - name/first_air_date mark a tv item. */
function creditKind(entry: Record<string, unknown>): MediaKind {
  if (entry.media_type === 'movie' || entry.media_type === 'tv') {
    return entry.media_type;
  }
  return nonEmptyString(entry.name) !== null ||
    nonEmptyString(entry.first_air_date) !== null
    ? 'tv'
    : 'movie';
}

/** Common TMDB crew jobs in Russian (fixed strings); other jobs show as-is. */
const CREW_JOBS: Record<string, string> = {
  Director: 'Режиссёр',
  Writer: 'Сценарист',
  Screenplay: 'Сценарий',
  Story: 'Сюжет',
  Teleplay: 'Телесценарий',
  Producer: 'Продюсер',
  'Executive Producer': 'Исполнительный продюсер',
  'Line Producer': 'Линейный продюсер',
  'Director of Photography': 'Оператор',
  Editor: 'Монтажёр',
  Composer: 'Композитор',
  'Original Music Composer': 'Композитор',
  'Production Design': 'Художник-постановщик',
  'Costume Design': 'Художник по костюмам',
};

/** Filmography chronology from movie_credits/tv_credits (TMDB person page):
 * cast roles first, then crew jobs (so a non-actor director/writer is not
 * empty; a work already in cast keeps its character, multiple crew jobs of
 * one work are joined with ', '). Entries without a job are skipped. Newest
 * première first; entries without a date go last; ties by title; deduped by
 * chip key. Garbage-safe. */
export function mapPersonCredits(root: Record<string, unknown>): PersonCredit[] {
  const credits: PersonCredit[] = [];
  const castKeys: Record<string, boolean> = {};
  const indexByKey: Record<string, number> = {};
  const blocks: Array<Record<string, unknown>> = ['movie_credits', 'tv_credits'].map((key) =>
    isRecord(root[key]) ? (root[key] as Record<string, unknown>) : {},
  );
  for (const block of blocks) {
    const cast = Array.isArray(block.cast) ? block.cast : [];
    for (const entry of cast) {
      if (!isRecord(entry)) continue;
      const id = finiteNumber(entry.id);
      if (id === null) continue;
      const kind = creditKind(entry);
      const chipKey = kind + ':' + id;
      if (castKeys[chipKey] === true) continue;
      castKeys[chipKey] = true;
      indexByKey[chipKey] = credits.length;
      credits.push({
        chip: mapChip(entry as unknown as TmdbItem, kind, 'ru'),
        character: nonEmptyString(entry.character) ?? '',
      });
    }
  }
  for (const block of blocks) {
    const crew = Array.isArray(block.crew) ? block.crew : [];
    for (const entry of crew) {
      if (!isRecord(entry)) continue;
      const id = finiteNumber(entry.id);
      if (id === null) continue;
      const job = nonEmptyString(entry.job);
      if (job === null) continue;
      const kind = creditKind(entry);
      const chipKey = kind + ':' + id;
      if (castKeys[chipKey] === true) continue;
      const role = CREW_JOBS[job] ?? job;
      const existing = indexByKey[chipKey];
      if (existing !== undefined) {
        const prev = credits[existing];
        if (prev !== undefined && !prev.character.split(', ').includes(role)) {
          credits[existing] = {
            ...prev,
            character: prev.character === '' ? role : prev.character + ', ' + role,
          };
        }
        continue;
      }
      indexByKey[chipKey] = credits.length;
      credits.push({
        chip: mapChip(entry as unknown as TmdbItem, kind, 'ru'),
        character: role,
      });
    }
  }
  credits.sort((a, b) => {
    const dateA = a.chip.rawDate;
    const dateB = b.chip.rawDate;
    if (dateA !== dateB) {
      if (dateA === '') return 1;
      if (dateB === '') return -1;
      return dateA < dateB ? 1 : -1;
    }
    return a.chip.title < b.chip.title ? -1 : a.chip.title > b.chip.title ? 1 : 0;
  });
  return credits;
}

export function mapPersonDetail(raw: unknown): PersonDetail {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  const name =
    nonEmptyString(root.name) ?? nonEmptyString(root.original_name) ?? '-';
  const profilePath = nonEmptyString(root.profile_path);
  return {
    name,
    photo: profilePath !== null ? TMDB_IMAGE_BASE + profilePath : null,
    biography: nonEmptyString(root.biography) ?? '',
    credits: mapPersonCredits(root),
    info: mapPersonInfo(root),
  };
}

export interface PersonDetailResult {
  detail: PersonDetail;
  stale: boolean;
}

export async function fetchPersonDetail(
  client: TmdbClient,
  id: number,
): Promise<PersonDetailResult> {
  // client.get returns the parsed JSON typed as TmdbResult; a single-person
  // body does not match that shape, so it is re-guarded in mapPersonDetail.
  const raw = (await client.get('/person/' + id, {
    append_to_response: 'movie_credits,tv_credits',
  })) as unknown;
  return {
    detail: mapPersonDetail(raw),
    stale: (raw as { stale?: boolean } | null)?.stale === true,
  };
}