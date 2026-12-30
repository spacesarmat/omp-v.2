/**
 * Pinch zoom step for the catalog grid. Scale ratio = current finger distance
 * / start distance:
 *  - spread (pinch-out, ratio >= PINCH_SPREAD) -> -1: larger cards;
 *  - pinch-in (fingers together, ratio <= PINCH_IN) -> +1: smaller cards;
 *  - otherwise 0 (no change).
 * The caller steps GRID_MODES (cols2 -> cols3 -> detailed -> simple) by this
 * value, so -1 moves towards cols2 and +1 towards simple.
 */
export const PINCH_SPREAD = 1.3;
export const PINCH_IN = 0.77;

export function pinchGridStep(ratio: number): -1 | 0 | 1 {
  if (ratio >= PINCH_SPREAD) {
    return -1;
  }
  if (ratio <= PINCH_IN) {
    return 1;
  }
  return 0;
}
