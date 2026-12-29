// Detail stack helper (plan 2026-12-29-mobile-catalog-extension Task 5, spec
// «Approaches»: the single detail overlay renders a chip stack; Back pops one
// level per press — stack top first, person last). Pure state transition owned
// by CatalogScreen: pop (detail stack first, person last, no-op when empty),
// pushChip (dedupe when the chip equals the top key — consecutive duplicates
// never stack), pushPerson (replaces the person behind the stack). Never
// mutates the input state.
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { PersonCard } from '../data/tmdb-people';

export interface BackStackState {
  /** Detail chips opened on top of the person (top = last entry). */
  stack: Chip[];
  /** Person card behind the stack (null = none open). */
  person: PersonCard | null;
}

export type BackStackAction = 'pop' | 'pushChip' | 'pushPerson';

// Overloads pin the payload per action; the implementation below is the single
// body for all three.
export function nextBackStack(state: BackStackState, action: 'pop'): BackStackState;
export function nextBackStack(state: BackStackState, action: 'pushChip', chip: Chip): BackStackState;
export function nextBackStack(
  state: BackStackState,
  action: 'pushPerson',
  person: PersonCard,
): BackStackState;
export function nextBackStack(
  state: BackStackState,
  action: BackStackAction,
  payload?: Chip | PersonCard,
): BackStackState {
  if (action === 'pop') {
    // Detail stack first; the person pops only when the stack is empty.
    if (state.stack.length > 0) {
      return { stack: state.stack.slice(0, -1), person: state.person };
    }
    if (state.person !== null) {
      return { stack: state.stack, person: null };
    }
    return state; // nothing open: no-op
  }
  if (action === 'pushChip') {
    const chip = payload as Chip;
    const top = state.stack[state.stack.length - 1];
    // Consecutive dedupe: the chip already on top is never pushed twice.
    if (top !== undefined && top.key === chip.key) {
      return state;
    }
    return { stack: state.stack.concat([chip]), person: state.person };
  }
  // pushPerson: replace the person; the stack behind stays untouched.
  return { stack: state.stack, person: payload as PersonCard };
}