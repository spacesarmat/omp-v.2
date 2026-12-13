import { validateEngineEvent } from '@omp/torrent-engine-contracts';
import type {
  EngineEvent,
  EngineStatus,
  TorrentStatus,
} from '@omp/torrent-engine-contracts';
import {
  NOOP_LOGGER,
  type ErrorRecorder,
  type Logger,
  type OmpError,
} from '@omp/diagnostics';
import type { EventBus } from '@omp/event-bus';
import type { TorrentEngineAdapter } from './types.js';

const SCOPE = 'event-bridge';

/** Default polling interval (~1.5 s; design §3.3: ~1-2 s, configurable). */
const DEFAULT_INTERVAL_MS = 1500;

export interface EventBridgeDeps {
  engineId: string;
  adapter: TorrentEngineAdapter;
  eventBus: EventBus;
  intervalMs?: number; // default 1500
  now?: () => Date; // injected in tests for deterministic timestamps
  /**
   * KJ (PR #28 review): UUID generator for envelope IDs. Hermes (React Native)
   * does NOT provide `crypto.randomUUID`, so the mobile app MUST inject a
   * provider (e.g. `() => crypto.randomUUID()` with a polyfill, or a custom
   * UUID v4 generator). The default uses `crypto.randomUUID()` when available.
   */
  uuidProvider?: () => string;
  logger?: Logger;
  errorRecorder?: ErrorRecorder;
}

/**
 * Event bridge: polling -> EventEnvelope publishing (design §3.3 variant A,
 * plan task 12; envelope convention D4, design lines 201-209).
 *
 * Polls adapter.listTorrents() + adapter.getEngineStatus() on an interval,
 * diffs consecutive snapshots and publishes contract EngineEvents as
 * EventEnvelopes. Envelope validation is NOT duplicated here:
 * EventBus.publish validates itself (design line 226); validateEngineEvent
 * is applied to the payload BEFORE packaging.
 *
 * The derivation rules below manually mirror the Rust implementation in
 * core/rust/crates/omp-engine/src/librqbit/events.rs (derive_events, rules
 * at lines 23-54): any change to the rules must be applied to both files,
 * and the two implementations must stay in sync.
 */
export function createEventBridge(deps: EventBridgeDeps): {
  start(): void;
  stop(): void;
  pollOnce(): Promise<void>;
} {
  const { engineId, adapter, eventBus } = deps;
  const logger: Logger = deps.logger ?? NOOP_LOGGER;
  const errorRecorder: ErrorRecorder | undefined = deps.errorRecorder;
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const now = deps.now ?? ((): Date => new Date());
  // KJ (PR #28 review): UUID provider for envelope IDs. Hermes (React Native)
  // lacks `crypto.randomUUID`, so the mobile app injects a provider. The
  // default uses `crypto.randomUUID()` when available (web, Node.js 19+).
  const uuid = deps.uuidProvider ?? ((): string => crypto.randomUUID());

  /**
   * Baseline snapshot for diffing (Map infoHash -> status). null until the
   * FIRST successful poll (R31): a failed poll never establishes or advances
   * the baseline, and the first successful poll emits no torrent events.
   */
  let prevSnapshot: Map<string, TorrentStatus> | null = null;
  /** Engine state of the previous successful poll (ready->stopped detection). */
  let prevEngineState: EngineStatus['state'] | null = null;
  let intervalHandle: ReturnType<typeof setInterval> | null = null;
  /**
   * KS (PR #28 review): the serialization chain for polls. Every pollOnce()
   * chains onto it, so a scheduled (interval) poll and a direct pollOnce()
   * call run strictly one-at-a-time and a stale completion can never commit
   * an OLD snapshot over a newer baseline. runPollOnce never rejects, so the
   * chain can never break.
   *
   * J40 (PR #28 review): scheduled (interval) polls also carry a run token
   * (`pollRunId`); `stop()` bumps it so any queued-but-not-yet-started
   * scheduled body is skipped instead of issuing adapter calls after stop.
   */
  let pollQueue: Promise<void> = Promise.resolve();
  /** J40: bumped by stop() to invalidate queued scheduled polls. */
  let pollRunId = 0;

  /**
   * Diagnostics for operational failures (engine-manager #recordFailure
   * pattern, R30): record first, then log. OmpError.code uses the
   * EngineErrorCode vocabulary ('invalid_input' for payload validation
   * failures, 'unknown' for poll/adapter and publish failures).
   */
  function recordFailure(
    code: string,
    message: string,
    details: Record<string, unknown>,
  ): void {
    const ompError: OmpError = { code, message, details };
    errorRecorder?.record(ompError);
    logger.error(SCOPE, message, ompError);
  }

  /**
   * Validates the payload, packs the D4 envelope and publishes it
   * best-effort. Never throws: an invalid payload is recorded
   * ('invalid_input') and skipped; a failed publish is recorded ('unknown')
   * without aborting the remaining events of the poll (R33). The envelope
   * itself is NOT validated here - EventBus.publish validates it
   * (design line 226).
   */
  function publishEvent(event: EngineEvent): void {
    try {
      const validation = validateEngineEvent(event);
      if (!validation.valid) {
        recordFailure(
          'invalid_input',
          `invalid engine event payload for engine '${engineId}': ${validation.errors.join('; ')}`,
          { engineId, phase: 'validate', errors: validation.errors },
        );
        return;
      }
      const envelope = {
        type: `torrent.engine.${event.type}`,
        schemaVersion: 1,
        source: `org.omp.${engineId}`,
        timestamp: now().toISOString(),
        id: uuid(),
        payload: event,
      };
      const result = eventBus.publish(envelope);
      if (!result.ok) {
        recordFailure(
          'unknown',
          `event publish failed for engine '${engineId}': ${result.error.message}`,
          {
            engineId,
            phase: 'publish',
            publishError: result.error.message,
          },
        );
      }
    } catch (err) {
      // Defensive net (e.g. an injected clock or a misbehaving bus): the
      // bridge survives, the failure is recorded per event.
      recordFailure(
        'unknown',
        `event emission failed for engine '${engineId}': ${errorMessage(err)}`,
        { engineId, phase: 'publish' },
      );
    }
  }

  /**
   * One polling cycle (plan task 12). NEVER REJECTS: adapter rejections
   * (phase 'poll') AND throws from contract-violating RESOLVES during
   * snapshot derivation (phase 'derive') are both caught and recorded, and
   * the cycle always resolves. A failed poll — rejection or malformed
   * resolve — neither establishes nor advances the baseline (R31/R33: the
   * snapshot was not trustworthy, treat it like a failed poll). After a
   * successful poll the baseline advances regardless of individual publish
   * outcomes (R33: the snapshot is truth). EngineStopped is emitted only on
   * the ready->stopped transition, once per transition, and last (after the
   * diff events).
   *
   * KS (PR #28 review): polls are SERIALIZED through a single chain, so a
   * scheduled (interval) poll and a direct pollOnce() call can never run
   * concurrently. Without this, a slow poll's stale completion could commit
   * an OLD snapshot over a newer baseline and re-emit events for unchanged
   * progress (the exact interleave: poll A reads 0.25 and stalls, poll B
   * reads 0.5 and commits, A then commits 0.25 over it).
   */
  function pollOnce(): Promise<void> {
    pollQueue = pollQueue.then(() => runPollOnce()).catch(() => undefined);
    return pollQueue;
  }

  /**
   * The actual poll body (runs strictly serialized via pollOnce). KN/KP
   * (PR #28 review) govern the list/status handling below.
   */
  async function runPollOnce(): Promise<void> {
    // KN (PR #28 review): retrieve the list and the status INDEPENDENTLY
    // (allSettled). Promise.all coupled them: after a normal stop the Rust
    // backends REJECT listTorrents() with engine_stopped while
    // getEngineStatus() still resolves 'stopped', so the coupled await
    // rejected and returned before the lifecycle check — the bridge never
    // published engine-stopped for a normal stop.
    const [listResult, statusResult] = await Promise.allSettled([
      adapter.listTorrents(),
      adapter.getEngineStatus(),
    ]);

    // The engine status is essential (it drives both the lifecycle
    // transition and the ready/stopped baseline). A rejection leaves us
    // unable to conclude anything: record a failed poll, keep the baseline.
    // NOTE: PromiseSettledResult discriminates on `status` (NOT `state`).
    if (statusResult.status === 'rejected') {
      recordFailure(
        'unknown',
        `poll failed for engine '${engineId}': ${errorMessage(statusResult.reason)}`,
        { engineId, phase: 'poll' },
      );
      return;
    }
    const status = statusResult.value;

    if (listResult.status === 'rejected') {
      const reason = listResult.reason;
      // KN: the EXPECTED stop — listTorrents rejects with engine_stopped
      // AND the status confirms 'stopped'. Process the lifecycle transition
      // exactly once and PRESERVE the torrent baseline (there is no
      // trustworthy list to commit). An UNRELATED listing failure (any other
      // code, or a status that is not 'stopped') is NOT treated as a stop:
      // it stays a failed poll.
      if (
        hasErrorCode(reason, 'engine_stopped') &&
        engineStateOf(status) === 'stopped'
      ) {
        if (prevEngineState === 'ready') {
          publishEvent({ type: 'engine-stopped' });
        }
        prevEngineState = 'stopped';
        return;
      }
      recordFailure(
        'unknown',
        `poll failed for engine '${engineId}': ${errorMessage(reason)}`,
        { engineId, phase: 'poll' },
      );
      return;
    }

    const torrents = listResult.value;
    try {
      // KP (PR #28 review): compute BOTH baselines into locals FIRST and
      // commit only after both succeed. Previously prevSnapshot was
      // committed before prevEngineState was read; if getEngineStatus()
      // resolved with a malformed value (e.g. undefined), the lifecycle
      // check short-circuited on a null prevEngineState, the torrent
      // baseline was committed, and only THEN did reading status.state
      // throw — leaving the snapshot advanced while the engine-state memory
      // stayed stale (the next poll would emit events instead of the
      // required silent baseline). Reading status.state first makes a
      // malformed resolve throw BEFORE any commit.
      const nextState = status.state;
      const nextSnapshot = toSnapshotMap(torrents);
      // R31: the FIRST successful poll establishes the baseline and emits no
      // torrent events (no added-flood of pre-existing torrents).
      const events =
        prevSnapshot === null ? [] : deriveEvents(prevSnapshot, torrents);
      const engineStopped =
        prevEngineState === 'ready' && nextState === 'stopped';

      // Advance the baseline BEFORE emitting: publish outcomes never affect
      // it. Both values are committed together (atomic baseline).
      prevSnapshot = nextSnapshot;
      prevEngineState = nextState;

      for (const event of events) {
        publishEvent(event);
      }
      if (engineStopped) {
        publishEvent({ type: 'engine-stopped' });
      }
    } catch (err) {
      // Malformed adapter RESOLVE (contract-violating data): recorded like
      // a failed poll; pollOnce still resolves (R33 hardening). The baseline
      // is NOT advanced (KP: the commit happens only after both locals
      // succeed).
      recordFailure(
        'unknown',
        `snapshot derivation failed for engine '${engineId}': ${errorMessage(err)}`,
        { engineId, phase: 'derive' },
      );
    }
  }

  /**
   * pollOnce never rejects (all failure paths are caught and recorded
   * inside it); this catch is the R33 safety net for start()/interval
   * callers only.
   *
   * J40 (PR #28 review): captures the run token BEFORE queueing. If stop()
   * bumps pollRunId while this body is queued behind a pending poll, the
   * token check skips it — no adapter calls, no baseline updates, no event
   * publishing after stop(). Direct pollOnce() calls are unaffected (they
   * do not carry a token).
   */
  function guardedPoll(): void {
    const capturedRunId = pollRunId;
    pollQueue = pollQueue
      .then(() => {
        if (capturedRunId !== pollRunId) return;
        return runPollOnce();
      })
      .catch(() => undefined);
  }

  return {
    /**
     * Starts polling: an immediate pollOnce (rejection caught ->
     * diagnostics, no unhandled rejection) + setInterval(intervalMs).
     * start() while running is a no-op (no stacked intervals).
     */
    start(): void {
      if (intervalHandle !== null) return;
      intervalHandle = setInterval(guardedPoll, intervalMs);
      guardedPoll();
    },

    /** Stops the interval and invalidates queued scheduled polls (J40). Idempotent: stop-before-start / double-stop are no-ops (R33). */
    stop(): void {
      if (intervalHandle === null) return;
      clearInterval(intervalHandle);
      intervalHandle = null;
      pollRunId++;
    },

    pollOnce,
  };
}

/**
 * Derives the contract EngineEvents for the transition between two
 * consecutive snapshots. Pure function (no I/O, no async, no global state).
 *
 * MANUAL MIRROR of core/rust/crates/omp-engine/src/librqbit/events.rs
 * (derive_events, rules at lines 23-54). Any change to the rules must be
 * applied to both implementations so they stay in sync.
 *
 * Rules (priority order matters):
 *
 * 1. hash in curr, not in prev -> TorrentAdded with infoHash and name from
 *    the curr entry;
 * 2. hash in both, curr.progress >= 1.0 && prev.progress < 1.0 ->
 *    TorrentCompleted with infoHash and name (completed is derived from the
 *    final state, not from the transition - design line 219);
 * 3. hash in both, curr.progress > prev.progress and not completed ->
 *    TorrentProgress with infoHash, progress and downloadRateBps from the
 *    curr entry;
 * 4. hash in prev, not in curr - no event (the contract has no removal
 *    event);
 * 5. order: ALL TorrentAdded first, then per-curr progress/completed in
 *    curr order.
 *
 * Hash comparison is exact string equality: inputs are contract strings
 * already normalized to lowercase upstream (ruling R4a), mirroring the Rust
 * hash-comparison note (events.rs lines 42-47).
 *
 * EngineStopped is NOT derived here: the lifecycle branch of pollOnce emits
 * it (mirrors events.rs lines 13-14).
 */
function deriveEvents(
  prev: Map<string, TorrentStatus>,
  curr: TorrentStatus[],
): EngineEvent[] {
  const events: EngineEvent[] = [];

  // Rule 1 (and rule 5, phase 1): every hash in curr but not in prev is a
  // new torrent -> TorrentAdded, in curr order.
  for (const status of curr) {
    if (!prev.has(status.infoHash)) {
      events.push({
        type: 'torrent-added',
        infoHash: status.infoHash,
        name: status.name,
      });
    }
  }

  // Rules 2-3 (and rule 5, phase 2): hashes present in both snapshots, in
  // curr order. Rule 4 needs no loop of its own: a hash only in prev simply
  // yields no event here (the contract has no removal event).
  for (const status of curr) {
    const previous = prev.get(status.infoHash);
    if (previous === undefined) {
      // New torrent: rule 1 already emitted its TorrentAdded (phase 1 above).
      // Kg (PR #28 review): if it ALSO finished before the first poll saw it
      // (progress >= 1.0), emit the completion here too - later snapshots see
      // the hash at 1.0 in both and would never derive it (rule 2 requires
      // prev.progress < 1.0), and the phase-2 position keeps the rule-5 order
      // (all Added first, then completed/progress in curr order).
      if (status.progress >= 1.0) {
        events.push({
          type: 'torrent-completed',
          infoHash: status.infoHash,
          name: status.name,
        });
      }
      continue;
    }
    // Rule 2: completed is derived from the FINAL state (curr.progress
    // >= 1.0 while prev.progress < 1.0), not from the transition itself
    // (design line 219).
    if (status.progress >= 1.0 && previous.progress < 1.0) {
      events.push({
        type: 'torrent-completed',
        infoHash: status.infoHash,
        name: status.name,
      });
    } else if (status.progress > previous.progress) {
      // Rule 3: growth without completion -> TorrentProgress carrying the
      // current download rate.
      events.push({
        type: 'torrent-progress',
        infoHash: status.infoHash,
        progress: status.progress,
        downloadRateBps: status.downloadRateBps,
      });
    }
  }

  return events;
}

/**
 * Snapshot keyed by infoHash. The Rust mirror uses a linear first-match
 * search (events.rs lines 61, 73-77); infoHash is the torrent identity, so
 * a Map with last-write-wins is equivalent for contract-valid inputs.
 */
function toSnapshotMap(list: TorrentStatus[]): Map<string, TorrentStatus> {
  const map = new Map<string, TorrentStatus>();
  for (const status of list) {
    map.set(status.infoHash, status);
  }
  return map;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * KN (PR #28 review): true when a rejection carries the given
 * EngineErrorCode. Adapters reject with EngineError-shaped values (e.g.
 * RustLocalEngineError with code 'engine_stopped' once the engine is
 * stopped), so the code is read off the rejection object.
 */
function hasErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === code
  );
}

/**
 * KN (PR #28 review): safe read of EngineStatus.state. The status may be a
 * contract-violating resolve (undefined/null/non-object); this never throws.
 */
function engineStateOf(value: unknown): string | undefined {
  if (typeof value === 'object' && value !== null) {
    const state = (value as { state?: unknown }).state;
    if (typeof state === 'string') return state;
  }
  return undefined;
}