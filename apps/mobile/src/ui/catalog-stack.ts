// Detail overlay stack helper (plan 2026-12-29-mobile-catalog-extension Task 5,
// spec «Approaches»; owner cleanup 2026-12-29: one ordered stack instead of
// «chip stack + person behind»). Every overlay layer is an entry: a chip
// detail card or a person card. The overlay renders the LAST entry; Back pops
// one entry per press — so a chip opened from «Известно по» returns to the
// person, and a person opened from «В ролях» returns to the film card.
// Pure state transition owned by CatalogScreen: pop (no-op when empty),
// pushChip (dedupe when the chip equals the top key), pushPerson (dedupe when
// the same person is already on top). Never mutates the input state.
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { PersonCard } from '../data/tmdb-people';

export type BackStackEntry =
  | { kind: 'chip'; chip: Chip }
  | { kind: 'person'; person: PersonCard };

export interface BackStackState {
  /** Overlay layers in open order (the top layer is the last entry). */
  entries: BackStackEntry[];
}

/** Empty stack (nothing open). */
export const EMPTY_BACK_STACK: BackStackState = { entries: [] };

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
    if (state.entries.length === 0) {
      return state; // nothing open: no-op
    }
    return { entries: state.entries.slice(0, -1) };
  }
  if (action === 'pushChip') {
    const chip = payload as Chip;
    const top = state.entries[state.entries.length - 1];
    // Consecutive dedupe: the chip already on top is never pushed twice.
    if (top !== undefined && top.kind === 'chip' && top.chip.key === chip.key) {
      return state;
    }
    return { entries: state.entries.concat([{ kind: 'chip', chip }]) };
  }
  // pushPerson: the person opens on top of whatever is below — the detail
  // card stays in the stack, so Back returns from the person to that card.
  const person = payload as PersonCard;
  const top = state.entries[state.entries.length - 1];
  if (top !== undefined && top.kind === 'person' && top.person.key === person.key) {
    return state;
  }
  return { entries: state.entries.concat([{ kind: 'person', person }]) };
}