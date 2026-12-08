import type { ModuleContext } from './types.js';

export type LifecyclePhase = 'initialize' | 'start' | 'stop';

export const PHASE_FAILURE_CODES: Record<LifecyclePhase, string> = {
  initialize: 'INIT_FAILED',
  start: 'START_FAILED',
  stop: 'STOP_FAILED',
};

export type PhaseOutcome =
  | { outcome: 'done' }
  | { outcome: 'timeout' }
  | { outcome: 'threw'; error: unknown };

/**
 * Runs a lifecycle callback under a timeout.
 *
 * `setTimeout` is standard JS (present in web runtimes too), so this stays
 * environment-agnostic per SPEC-CORE-P1. If the timeout wins, the callback's
 * eventual settlement is inert: this function has already returned its single
 * outcome, and the `settled` flag documents that no state write may follow
 * from the late continuation. A late rejection is swallowed so it cannot
 * escape as an unhandled rejection.
 */
export async function runPhase(
  callback: ((ctx: ModuleContext) => void | Promise<void>) | undefined,
  ctx: ModuleContext,
  timeoutMs: number,
): Promise<PhaseOutcome> {
  if (callback === undefined) return { outcome: 'done' };

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = (async () => {
    await callback(ctx);
    settled = true;
  })();

  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });

  try {
    const winner = await Promise.race([work, timeout]);
    if (winner === 'timeout') {
      if (!settled) {
        work.catch(() => {});
      }
      return { outcome: 'timeout' };
    }
    return { outcome: 'done' };
  } catch (error) {
    return { outcome: 'threw', error };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}