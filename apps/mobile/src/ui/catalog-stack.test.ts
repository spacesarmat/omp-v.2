// catalog-stack tests (plan 2026-12-29-mobile-catalog-extension Task 5, spec
// «Approaches» stack decision): pins the pop order (detail stack first, person
// last, no-op when nothing is open) and the pushChip dedupe (a chip equal to
// the top key is never pushed twice). Pure helper — node vitest env.
import { describe, expect, it } from 'vitest';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { PersonCard } from '../data/tmdb-people';
import { nextBackStack, type BackStackState } from './catalog-stack';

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

describe('nextBackStack', () => {
  it('pop removes the detail stack top first, keeping the person behind', () => {
    const state: BackStackState = { stack: [chip(1), chip(2)], person };
    const next = nextBackStack(state, 'pop');
    expect(next.stack.map((c) => c.key)).toEqual(['movie:1']);
    expect(next.person).toBe(person);
  });

  it('pop with an empty stack clears the person', () => {
    const state: BackStackState = { stack: [], person };
    const next = nextBackStack(state, 'pop');
    expect(next.stack).toEqual([]);
    expect(next.person).toBeNull();
  });

  it('pop with nothing open is a no-op', () => {
    const state: BackStackState = { stack: [], person: null };
    expect(nextBackStack(state, 'pop')).toEqual(state);
  });

  it('pushChip does not push a chip equal to the top key', () => {
    const top = chip(2);
    const state: BackStackState = { stack: [chip(1), top], person: null };
    const next = nextBackStack(state, 'pushChip', top);
    expect(next.stack).toHaveLength(2);
  });

  it('pushChip pushes a chip different from the top and keeps the person', () => {
    const state: BackStackState = { stack: [chip(1)], person };
    const next = nextBackStack(state, 'pushChip', chip(2));
    expect(next.stack.map((c) => c.key)).toEqual(['movie:1', 'movie:2']);
    expect(next.person).toBe(person);
  });

  it('pushChip on an empty stack opens the first detail', () => {
    const next = nextBackStack({ stack: [], person: null }, 'pushChip', chip(5));
    expect(next.stack.map((c) => c.key)).toEqual(['movie:5']);
  });

  it('pushPerson replaces the person and keeps the stack', () => {
    const state: BackStackState = { stack: [chip(1)], person };
    const next = nextBackStack(state, 'pushPerson', otherPerson);
    expect(next.person).toBe(otherPerson);
    expect(next.stack.map((c) => c.key)).toEqual(['movie:1']);
  });

  it('pushes do not mutate the previous state', () => {
    const state: BackStackState = { stack: [chip(1)], person };
    nextBackStack(state, 'pushChip', chip(2));
    nextBackStack(state, 'pushPerson', otherPerson);
    expect(state.stack).toHaveLength(1);
    expect(state.person).toBe(person);
  });
});