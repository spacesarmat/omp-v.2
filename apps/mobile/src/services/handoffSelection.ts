// Handoff selection target shared by every screen that hands magnets off
// (TorrServerScreen, catalog detail screen). Greptile PR #92 P1 (r2): the
// target is the user's LATEST selection, tracked in one App-owned ref instead
// of being inferred from engine state - `localEngine.isActive()` alone
// over-blocks (selecting the local engine and THEN an HTTP TorrServer leaves
// isActive() true, which wrongly blocked the catalog handoff). This is the
// same notion as TorrServerScreen's CodeRabbit/Greptile PR #91
// selectedTargetRef, lifted to the App composition root so the choice survives
// screen switches and both handoff screens share ONE mechanism.

/** 'local' = the rust-local engine was selected last; a string = an HTTP
 * TorrServer sourceId was selected last; null = nothing selected yet in this
 * app session (the target is then seeded from persisted state). */
export type HandoffSelection = 'local' | string | null;

/** Mutable seam over the latest selection: App owns the useRef, the screens
 * write their selections into it and read the current target from it.
 * CodeRabbit PR #92 follow-up (sticky invalidation): `generation` is a
 * monotonic counter advanced by EVERY selection write (user selects AND the
 * SSID auto-switch), so an in-flight handoff detects ANY change of the
 * target - including a change away and BACK (A -> B -> A during the pending
 * TLS wait), which a value comparison of `current` cannot see. Writes MUST go
 * through writeHandoffSelection so the counter never skips a write. */
export type HandoffSelectionRef = {
  current: HandoffSelection;
  generation: number;
};

/** The ONLY way to write the shared selection: sets the value and advances
 * the sticky-invalidation generation together (CodeRabbit PR #92 follow-up).
 * Every selection-write site (TorrServerScreen engine/HTTP select + mount
 * seed, App SSID auto-switch) goes through this helper. */
export function writeHandoffSelection(
  ref: HandoffSelectionRef,
  selection: HandoffSelection,
): void {
  ref.current = selection;
  ref.generation += 1;
}

/** CodeRabbit PR #92 follow-up: sticky staleness check for a handoff started
 * at `startedGeneration` - true once ANY selection write landed since the
 * capture (A -> B -> A included; the old value comparison returned false for
 * that round-trip and dispatched to the stale starting target). */
export function isSelectionStale(
  ref: HandoffSelectionRef,
  startedGeneration: number,
): boolean {
  return ref.generation !== startedGeneration;
}

/** Resolution of the handoff target: 'blocked' = no HTTP source to hand off
 * to (the UI shows the fixed no-source hint); 'source' = the sourceId that
 * receives the magnet. */
export type HandoffTarget =
  | { kind: 'blocked' }
  | { kind: 'source'; sourceId: string };

/** Pure target resolution (unit-tested in handoffSelection.test.ts):
 * - selection 'local' -> blocked: the engine is the latest choice, so the
 *   magnet must never reach a stale saved HTTP source (fail-closed, the same
 *   rule as the TorrServerScreen seed effect, PR #91).
 * - selection = sourceId -> exactly that source, EVEN while the engine is
 *   still active: the engine-then-HTTP case of Greptile PR #92 P1 - the
 *   latest explicit choice wins over the engine state.
 * - selection null (nothing chosen this session) -> seed from persisted state
 *   with the PR #91 priority: an active engine selection wins (blocked),
 *   otherwise the active HTTP source when there is one, else blocked. */
export function resolveHandoffTarget(
  selection: HandoffSelection,
  engineActive: boolean,
  activeSourceId: string | null,
): HandoffTarget {
  if (selection === 'local') return { kind: 'blocked' };
  if (selection !== null) return { kind: 'source', sourceId: selection };
  if (engineActive) return { kind: 'blocked' };
  if (activeSourceId === null) return { kind: 'blocked' };
  return { kind: 'source', sourceId: activeSourceId };
}