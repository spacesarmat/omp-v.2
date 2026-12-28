// Handoff selection target shared by every screen that hands magnets off
// (TorrServerScreen, catalog detail screen). Greptile PR #92 P1 (r2): the
// target is the user's LATEST selection, tracked in one App-owned ref instead
// of being inferred from engine state — `localEngine.isActive()` alone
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
 * write their selections into it and read the current target from it. */
export type HandoffSelectionRef = { current: HandoffSelection };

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
 *   still active: the engine-then-HTTP case of Greptile PR #92 P1 — the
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