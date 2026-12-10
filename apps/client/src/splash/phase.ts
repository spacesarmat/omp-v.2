// Splash phase state machine (splash TZ section 3.1, plan Task 1.4).
//
// Pure logic module: no DOM rendering (Splash.tsx subscribes via
// onStateChange), no network, no storage. Privacy (TZ section 5.2,
// acceptance criterion 5): zero fetch/XHR/IndexedDB/user-data access here;
// the only non-brand data the splash ever shows is the build version,
// which arrives as a prop and never flows through this module.
//
// Chromium 53 baseline (plan TV-compatibility block): no optional chaining
// or nullish coalescing in shipped code without transpilation. The vite
// build targets chrome53 and would transpile them, but explicit checks
// keep the source unambiguous for every consumer (including the dev
// server, which serves modules untranspiled).

export type SplashPhaseState = 'initializing' | 'error' | 'leaving' | 'ready';

export interface SplashPhaseOptions {
  // Timeout threshold is an assistant decision (TZ section 3.1; the owner
  // delegated the choice). Default 10 s.
  timeoutMs?: number;
  // Phase-2 initialization (tokens/styles, auth, profile, TorrServer per
  // TZ section 3.1). Injected for tests and client TZ screens.
  init: () => Promise<void>;
  onStateChange?: (state: SplashPhaseState) => void;
}

export interface SplashPhase {
  start(): void;
  // TZ section 3.1: "Повторить" restarts initialization (acceptance
  // criterion 8).
  retry(): void;
  dispose(): void;
}

// TZ section 3.1: fade-out <= 200 ms; 180 ms matches the opacity
// transition in styles.css (plan Task 1.3).
const DEFAULT_TIMEOUT_MS = 10000;
const LEAVE_DURATION_MS = 180;

export function createSplashPhase(opts: SplashPhaseOptions): SplashPhase {
  const timeoutMs =
    opts.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;

  let disposed = false;
  // Generation counter: every start()/retry() attempt and every timeout
  // invalidation bumps it. Resolve/reject callbacks of superseded attempts
  // compare their captured attempt id and are ignored (no state transitions
  // from stale promises).
  let generation = 0;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let leaveId: ReturnType<typeof setTimeout> | null = null;

  function emit(next: SplashPhaseState): void {
    if (disposed) return;
    if (opts.onStateChange) opts.onStateChange(next);
  }

  function clearTimers(): void {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (leaveId !== null) {
      clearTimeout(leaveId);
      leaveId = null;
    }
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function startLeave(attempt: number): void {
    if (prefersReducedMotion()) {
      // TZ section 3.1: instant dismissal without animation under
      // prefers-reduced-motion (assistant decision, plan Task 1.4).
      emit('ready');
      return;
    }
    emit('leaving');
    leaveId = setTimeout(() => {
      leaveId = null;
      if (disposed || attempt !== generation) return;
      emit('ready');
    }, LEAVE_DURATION_MS);
  }

  function runAttempt(): void {
    const attempt = ++generation;
    clearTimers();
    emit('initializing');
    timeoutId = setTimeout(() => {
      timeoutId = null;
      if (disposed) return;
      // Bump the generation so a late resolve/reject of this same attempt
      // cannot transition state after the error state is shown.
      generation += 1;
      emit('error');
    }, timeoutMs);

    let result: Promise<void>;
    try {
      result = opts.init();
    } catch (error) {
      // A synchronous throw is treated like a rejection: same user
      // scenario, single error state (assistant decision, plan Task 1.4).
      result = Promise.reject(error);
    }
    result.then(
      () => {
        if (disposed || attempt !== generation) return;
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        startLeave(attempt);
      },
      () => {
        if (disposed || attempt !== generation) return;
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        emit('error');
      },
    );
  }

  return {
    start(): void {
      if (disposed) return;
      runAttempt();
    },
    retry(): void {
      if (disposed) return;
      runAttempt();
    },
    dispose(): void {
      disposed = true;
      // Invalidate in-flight attempts and drop all timers: no state
      // transitions and no leaks after unmount.
      generation += 1;
      clearTimers();
    },
  };
}
