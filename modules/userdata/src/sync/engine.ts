/**
 * SyncEngine: the single entry point that drives a sync round
 * (push pending ops -> pull -> apply -> advance cursor) and the trigger
 * plumbing around it (plan 3, task 3.4).
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md.
 *
 * Trigger model (task brief): app start, account login, playback
 * pause/end, watchlist change, WS `userdata.changed` and the browser
 * `online` event all funnel into `syncOnce(reason)` - the app layer calls
 * it (or the engine's own timer/online listener does). Concurrency rule:
 * AT MOST ONE sync round runs at a time; a trigger arriving while a round
 * is in flight coalesces onto the in-flight promise (no-op: it performs no
 * second round and receives the in-flight result).
 *
 * Failure rule: syncOnce NEVER rejects. A push transport failure is
 * captured by pushPending (ops stay in the outbox with backoff); a pull
 * transport failure is recorded in the result. While the engine is
 * started, a failed round is retried once after `backoffMs`; the periodic
 * interval keeps running as the outer safety net.
 *
 * Rule 13/14 push-side extensions (baseSeq rebase, revival gating,
 * hide-op replay ordering) are NOT part of this task: the task brief
 * covers triggers only; the profile/torrent simulations of task 3.5
 * exercise and require them (logged as a ruling in the progress ledger).
 */

import type { UserDataStore } from '../store.js';
import type { SyncApi } from '../types.js';
import { DEFAULT_PULL_LIMIT, pullPending, type PullOutcome } from './pull.js';
import { pushPending, type PushOutcome } from './pushQueue.js';

/** What caused a sync round; carried in the result for logging/diagnostics. */
export type SyncTriggerReason =
  | 'app-start'
  | 'account-login'
  | 'playback-pause'
  | 'playback-end'
  | 'watchlist-change'
  | 'server-changed'
  | 'online'
  | 'interval'
  | 'retry'
  | 'manual';

/** Default periodic sync interval while the engine is started (5 min). */
export const DEFAULT_SYNC_INTERVAL_MS = 5 * 60_000;

/** Default engine-level retry delay after a failed round. */
export const DEFAULT_SYNC_BACKOFF_MS = 30_000;

export interface SyncEngineOptions {
  /** This device's id; sent in every push request (required by pushPending). */
  deviceId: string;
  /**
   * Page size shared by the push batch and the pull request;
   * default DEFAULT_PULL_LIMIT (200, same as the push default).
   */
  batchSize?: number;
  /**
   * Base backoff: forwarded to pushPending (per-op exponential backoff) and
   * used as the engine-level retry delay after a failed round while started.
   * Default DEFAULT_SYNC_BACKOFF_MS.
   */
  backoffMs?: number;
  /** Per-op backoff cap forwarded to pushPending. */
  maxBackoffMs?: number;
  /** Periodic sync interval while started; default DEFAULT_SYNC_INTERVAL_MS. */
  intervalMs?: number;
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
  /**
   * App version forwarded to every push as X-Client-Version (ADR-030 phase
   * 3); bare major.minor.patch; undefined = legacy (header not sent).
   */
  clientVersion?: string;
  /**
   * Event source the engine subscribes to for the `online` event.
   * Default: `window` when available (browser); no subscription in Node.
   */
  eventTarget?: EventTarget;
  /**
   * Called after every completed round, including retry and interval rounds
   * started by the engine itself. Listener errors are swallowed.
   */
  onResult?: (result: SyncResult) => void;
}

export interface SyncResult {
  /** The trigger that started this round. */
  reason: SyncTriggerReason;
  /** True when both push and pull completed without a transport failure. */
  ok: boolean;
  /** Push round outcome; null only when pushPending itself threw unexpectedly. */
  push: PushOutcome | null;
  /** Pull round outcome; null when the pull transport failed. */
  pull: PullOutcome | null;
  /** Transport error message (pull failure), null on success. */
  error: string | null;
  /** Epoch-ms timestamp when the round started. */
  startedAt: number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Browser `window` fallback for the `online` trigger. React Native also
 * defines a `window` global, but it has no EventTarget methods; subscribing
 * there would throw on start(). Accept the global only when the DOM event
 * methods exist (ADR-022 mobile compatibility).
 */
function defaultEventTarget(): EventTarget | undefined {
  if (typeof window === 'undefined') return undefined;
  const candidate = window as unknown as Partial<EventTarget>;
  return typeof candidate.addEventListener === 'function' &&
    typeof candidate.removeEventListener === 'function'
    ? (candidate as EventTarget)
    : undefined;
}

export class SyncEngine {
  #store: UserDataStore;
  #api: SyncApi;
  #deviceId: string;
  #batchSize: number;
  #backoffMs: number;
  #maxBackoffMs: number | undefined;
  #intervalMs: number;
  #now: () => number;
  #clientVersion: string | undefined;
  #eventTarget: EventTarget | undefined;
  #onResult: ((result: SyncResult) => void) | undefined;

  #inFlight: Promise<SyncResult> | undefined;
  #intervalTimer: ReturnType<typeof setInterval> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #onlineHandler: (() => void) | undefined;
  #started = false;

  constructor(store: UserDataStore, api: SyncApi, opts: SyncEngineOptions) {
    this.#store = store;
    this.#api = api;
    this.#deviceId = opts.deviceId;
    this.#batchSize = opts.batchSize ?? DEFAULT_PULL_LIMIT;
    this.#backoffMs = opts.backoffMs ?? DEFAULT_SYNC_BACKOFF_MS;
    this.#maxBackoffMs = opts.maxBackoffMs;
    this.#intervalMs = opts.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    this.#now = opts.now ?? Date.now;
    this.#clientVersion = opts.clientVersion;
    this.#eventTarget = opts.eventTarget ?? defaultEventTarget();
    this.#onResult = opts.onResult;
  }

  /**
   * Runs one sync round (push -> pull -> apply -> cursor). At most one
   * round is in flight: a call while another is running coalesces onto it
   * (the repeat performs no work and resolves with the in-flight result).
   * Never rejects - transport failures surface in SyncResult.
   */
  syncOnce(reason: SyncTriggerReason = 'manual'): Promise<SyncResult> {
    if (this.#inFlight !== undefined) {
      return this.#inFlight; // no-op: coalesce onto the running round
    }
    const run = this.#run(reason);
    this.#inFlight = run;
    // Chromium 53 baseline: Promise.prototype.finally is Chrome 63+ and the
    // client ships no polyfill for it - a bare finally call would THROW on
    // every sync round on a real TV (found by Greptile, PR #73; enforced by
    // the chromium53 api guard). The two-branch .then form clears the
    // in-flight marker on settle AND on rejection (the contract says run
    // never rejects; the rejection branch is defensive and costs nothing).
    void run.then(
      () => {
        if (this.#inFlight === run) {
          this.#inFlight = undefined;
        }
      },
      () => {
        if (this.#inFlight === run) {
          this.#inFlight = undefined;
        }
      },
    );
    return run;
  }

  /**
   * Starts the trigger plumbing: a periodic sync timer plus the `online`
   * event subscription. The app-start/login/playback/watchlist/WS
   * `userdata.changed` triggers are wired by the app layer calling
   * syncOnce(reason) directly. start() does NOT run an immediate sync.
   */
  start(): void {
    if (this.#started) {
      return; // idempotent
    }
    this.#started = true;
    this.#intervalTimer = setInterval(() => {
      void this.syncOnce('interval');
    }, this.#intervalMs);
    if (this.#eventTarget !== undefined) {
      this.#onlineHandler = () => {
        void this.syncOnce('online');
      };
      this.#eventTarget.addEventListener('online', this.#onlineHandler);
    }
  }

  /** Stops all timers/listeners; an in-flight round is left to finish. */
  stop(): void {
    this.#started = false;
    if (this.#intervalTimer !== undefined) {
      clearInterval(this.#intervalTimer);
      this.#intervalTimer = undefined;
    }
    this.#clearRetry();
    if (this.#eventTarget !== undefined && this.#onlineHandler !== undefined) {
      this.#eventTarget.removeEventListener('online', this.#onlineHandler);
      this.#onlineHandler = undefined;
    }
  }

  /**
   * Resolves when no sync round is in flight. Call AFTER stop() so no new
   * round can start (logout drain contract, design v2 section 6.2). Rounds
   * never reject (the engine's failure rule), so this never rejects either;
   * the in-flight promise is captured at call time.
   */
  awaitIdle(): Promise<void> {
    const f = this.#inFlight;
    return f === undefined ? Promise.resolve() : f.then(() => undefined);
  }

  async #run(reason: SyncTriggerReason): Promise<SyncResult> {
    const startedAt = this.#now();
    let push: PushOutcome | null = null;
    let pull: PullOutcome | null = null;
    let error: string | null = null;

    try {
      push = await pushPending({
        store: this.#store,
        api: this.#api,
        deviceId: this.#deviceId,
        now: this.#now,
        batchSize: this.#batchSize,
        backoffMs: this.#backoffMs,
        maxBackoffMs: this.#maxBackoffMs,
        clientVersion: this.#clientVersion,
      });
    } catch (err) {
      // pushPending swallows transport errors by contract; reaching here
      // means an unexpected bug. Treat it as a failed round, never throw.
      error = errorMessage(err);
    }

    if (error === null) {
      try {
        pull = await pullPending(this.#api, this.#store, { limit: this.#batchSize });
      } catch (err) {
        error = errorMessage(err);
      }
    }

    // A push 409 resync signal (ADR-029 / rule 6) fails the round too: the
    // push did not deliver its ops. The pull phase still ran above (that is
    // where the bootstrap recovery happens), but the round is marked not-ok
    // so a started engine schedules the retry that re-pushes with the
    // refreshed generation.
    const ok =
      error === null && push !== null && !push.networkError && !push.resyncRequired;
    if (ok) {
      this.#clearRetry();
    } else if (this.#started) {
      this.#scheduleRetry();
    }
    const result: SyncResult = { reason, ok, push, pull, error, startedAt };
    if (this.#onResult !== undefined) {
      try {
        this.#onResult(result);
      } catch {
        // observer errors must not break the sync round
      }
    }
    return result;
  }

  #scheduleRetry(): void {
    if (this.#retryTimer !== undefined) {
      return; // one retry pending is enough; the round that fails next reschedules
    }
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.syncOnce('retry');
    }, this.#backoffMs);
  }

  #clearRetry(): void {
    if (this.#retryTimer !== undefined) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
  }
}
