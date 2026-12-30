// catalog-stack tests (plan 2026-12-29-mobile-catalog-extension Task 5, spec
// «Approaches»; owner cleanup 2026-12-29 single ordered overlay stack): pins
// the pop order (last opened layer first, no-op when nothing is open), the
// pushChip / pushPerson top dedupe and the two owner paths: a chip opened from
// a person returns to that person, a person opened from a detail card returns
// to that card. Pure helper - node vitest env.
import { describe, expect, it } from 'vitest';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { PersonCard } from '../data/tmdb-people';
import { EMPTY_BACK_STACK, nextBackStack, removeBackStackEntry, type BackStackState } from './catalog-stack';

function chip(id: number, kind: MediaKind = 'movie'): Chip {
  return {
    key: kind + ':' + id,
    kind,
    title: 'Film ' + id,
    year: '2024',
    date: '',
    rawDate: '',
    watching: '0',
    rating: '',
    poster: null,
    gradient: 'g1',
  };
}

const person: PersonCard = { key: 'person:7', name: 'Person', photo: null };
const otherPerson: PersonCard = { key: 'person:8', name: 'Other', photo: null };

function keys(state: BackStackState): string[] {
  return state.entries.map((e) =>
    e.kind === 'chip'
      ? e.chip.key
      : e.kind === 'person'
        ? e.person.key
        : 'collection:' + String(e.collection.id),
  );
}

describe('nextBackStack', () => {
  it('pop with nothing open is a no-op', () => {
    expect(nextBackStack(EMPTY_BACK_STACK, 'pop')).toEqual(EMPTY_BACK_STACK);
  });

  it('pushChip on an empty stack opens the first detail', () => {
    const next = nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip(5));
    expect(keys(next)).toEqual(['movie:5']);
  });

  it('pushChip does not push a chip equal to the top key', () => {
    const top = chip(2);
    const state = nextBackStack(nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip(1)), 'pushChip', top);
    const next = nextBackStack(state, 'pushChip', top);
    expect(next).toBe(state);
    expect(next.entries).toHaveLength(2);
  });

  it('pushChip from «Похожее» stacks and pop returns to the previous detail', () => {
    const state = nextBackStack(
      nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip(1)),
      'pushChip',
      chip(2),
    );
    expect(keys(state)).toEqual(['movie:1', 'movie:2']);
    expect(keys(nextBackStack(state, 'pop'))).toEqual(['movie:1']);
  });

  it('chip opened from a person returns to that person', () => {
    const state = nextBackStack(
      nextBackStack(EMPTY_BACK_STACK, 'pushPerson', person),
      'pushChip',
      chip(1),
    );
    expect(keys(state)).toEqual(['person:7', 'movie:1']);
    expect(keys(nextBackStack(state, 'pop'))).toEqual(['person:7']);
  });

  it('person opened from a detail card returns to that card', () => {
    const state = nextBackStack(
      nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip(1)),
      'pushPerson',
      person,
    );
    expect(keys(state)).toEqual(['movie:1', 'person:7']);
    expect(keys(nextBackStack(state, 'pop'))).toEqual(['movie:1']);
  });

  it('pushPerson does not push the same person twice on top', () => {
    const state = nextBackStack(EMPTY_BACK_STACK, 'pushPerson', person);
    expect(nextBackStack(state, 'pushPerson', person)).toBe(state);
  });

  it('pushPerson on top of a person replaces the top layer', () => {
    const state = nextBackStack(
      nextBackStack(EMPTY_BACK_STACK, 'pushPerson', person),
      'pushPerson',
      otherPerson,
    );
    expect(keys(state)).toEqual(['person:7', 'person:8']);
  });

  it('collection opened from a movie card stacks and pop returns to that card', () => {
    const collection = { id: 726871, name: 'Дюна: Коллекция', poster: null };
    const state = nextBackStack(
      nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip(1)),
      'pushCollection',
      collection,
    );
    expect(keys(state)).toEqual(['movie:1', 'collection:726871']);
    expect(keys(nextBackStack(state, 'pop'))).toEqual(['movie:1']);
  });

  it('chip opened from a collection returns to that collection', () => {
    const collection = { id: 726871, name: 'Дюна: Коллекция', poster: null };
    const state = nextBackStack(
      nextBackStack(EMPTY_BACK_STACK, 'pushCollection', collection),
      'pushChip',
      chip(2),
    );
    expect(keys(state)).toEqual(['collection:726871', 'movie:2']);
    expect(keys(nextBackStack(state, 'pop'))).toEqual(['collection:726871']);
  });

  it('pushCollection does not push the same collection twice on top', () => {
    const collection = { id: 726871, name: 'Дюна: Коллекция', poster: null };
    const state = nextBackStack(EMPTY_BACK_STACK, 'pushCollection', collection);
    expect(nextBackStack(state, 'pushCollection', collection)).toBe(state);
  });

  it('removeBackStackEntry removes only the entry that finished closing', () => {
    // CodeRabbit PR #95: an old layer finishing its exit must not pop a newer
    // layer that was opened above it.
    const base = nextBackStack(EMPTY_BACK_STACK, 'pushPerson', person);
    const oldEntry = base.entries[0];
    const state = nextBackStack(base, 'pushChip', chip(1));
    if (oldEntry === undefined) throw new Error('missing entry');
    const next = removeBackStackEntry(state, oldEntry);
    expect(keys(next)).toEqual(['movie:1']);
    // A second completion for the already-removed entry is a no-op.
    expect(removeBackStackEntry(next, oldEntry)).toBe(next);
    expect(keys(removeBackStackEntry(state, state.entries[1]!))).toEqual(['person:7']);
  });

  it('pushes do not mutate the previous state', () => {
    const base = nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip(1));
    nextBackStack(base, 'pushChip', chip(2));
    nextBackStack(base, 'pushPerson', person);
    expect(keys(base)).toEqual(['movie:1']);
    expect(EMPTY_BACK_STACK.entries).toEqual([]);
  });
});