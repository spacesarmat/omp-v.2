import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorRecorder } from '@omp/diagnostics';
import type { Logger, OmpError } from '@omp/diagnostics';
import { EventBus } from '@omp/event-bus';
import type { PublishResult } from '@omp/event-bus';
import { validateEventEnvelope } from '@omp/event-contracts';
import type {
  EngineCapabilities,
  EngineEvent,
  EngineHealth,
  EngineKind,
  EngineStatus,
  TorrentStatus,
} from '@omp/torrent-engine-contracts';
import { createEventBridge } from './event-bridge.js';
import type { TorrentEngineAdapter } from './types.js';

const ENGINE_ID = 'rust-local';

/** 40-character lowercase-hex info hashes (valid per the EngineEvent schema). */
const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);

/** Fails the EngineEvent infoHash pattern ^[0-9a-fA-F]{40}$ -> invalid payload. */
const BAD_HASH = 'not-a-valid-info-hash';

/** Injected via deps.now; every envelope timestamp must equal its ISO string. */
const FIXED_DATE = new Date('2026-12-12T10:00:00.000Z');

/** UUID v4 shape (R32: crypto.randomUUID() produces v4 ids). */
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface RawEnvelope {
  type: string;
  schemaVersion: number;
  source: string;
  timestamp: string;
  id?: string;
  payload?: EngineEvent;
}

interface LogEntry {
  scope: string;
  message: string;
  error?: OmpError;
  context?: Record<string, unknown>;
}

/** Capturing fake Logger mirroring the diagnostics Logger contract. */
function createCapturingLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (scope, message, error, context) => {
      entries.push({ scope, message, error, context });
    },
  };
  return { logger, entries };
}

/** Synthetic contract TorrentStatus with zero rates unless overridden. */
function status(
  infoHash: string,
  progress: number,
  downloadRateBps = 0,
): TorrentStatus {
  return {
    infoHash,
    name: `torrent-${infoHash}`,
    progress,
    state: progress >= 1.0 ? 'seeding' : 'downloading',
    downloadRateBps,
    uploadRateBps: 0,
    totalSizeBytes: 1000,
    progressBytes: Math.round(progress * 1000),
    files: [],
  };
}

/**
 * Test-local fake engine implementing the full TorrentEngineAdapter contract.
 * listTorrents/getEngineStatus are programmable: queues are consumed one
 * entry per poll (then the fallback repeats); rejections are toggled
 * independently for each method.
 */
class BridgeFakeEngine implements TorrentEngineAdapter {
  readonly engineId = ENGINE_ID;
  readonly kind: EngineKind = 'rust-local';
  #listQueue: TorrentStatus[][] = [];
  #listFallback: TorrentStatus[] = [];
  #statusQueue: EngineStatus[] = [];
  #statusFallback: EngineStatus = { state: 'ready', message: null };
  #listRejection: { has: boolean; value: unknown } = {
    has: false,
    value: undefined,
  };
  #statusRejection: { has: boolean; value: unknown } = {
    has: false,
    value: undefined,
  };
  /** Malformed RESOLVE injection (contract-violating data, e.g. undefined). */
  #listResolveOverride: { has: boolean; value: unknown } = {
    has: false,
    value: undefined,
  };

  readonly listTorrents = vi.fn((): Promise<TorrentStatus[]> => {
    if (this.#listRejection.has) {
      return Promise.reject(this.#listRejection.value);
    }
    if (this.#listResolveOverride.has) {
      // Resolves with contract-violating data on purpose (test of the
      // derive-phase hardening in pollOnce).
      return Promise.resolve(this.#listResolveOverride.value as TorrentStatus[]);
    }
    const next = this.#listQueue.shift();
    return Promise.resolve(next ?? this.#listFallback);
  });

  readonly getEngineStatus = vi.fn((): Promise<EngineStatus> => {
    if (this.#statusRejection.has) {
      return Promise.reject(this.#statusRejection.value);
    }
    const next = this.#statusQueue.shift();
    return Promise.resolve(next ?? this.#statusFallback);
  });

  // The remaining adapter methods are unused by the event bridge.
  readonly capabilities = vi.fn((): Promise<EngineCapabilities> =>
    Promise.resolve({
      kind: this.kind,
      canAddTorrent: true,
      canRemove: true,
      canPauseResume: true,
      canStream: false,
      canSeed: true,
      requiresNetwork: false,
      maxConcurrentTorrents: 10,
    }),
  );
  readonly health = vi.fn((): Promise<EngineHealth> =>
    Promise.resolve({ engineId: this.engineId, status: 'healthy', message: null }),
  );
  readonly initialize = vi.fn((): Promise<void> => Promise.resolve());
  readonly start = vi.fn((): Promise<void> => Promise.resolve());
  readonly stop = vi.fn((): Promise<void> => Promise.resolve());
  readonly addTorrent = vi.fn((): Promise<string> => Promise.resolve(HASH_A));
  readonly getTorrentStatus = vi.fn((): Promise<TorrentStatus> =>
    Promise.reject(new Error('getTorrentStatus is not used by the event bridge')),
  );
  readonly dispose = vi.fn((): Promise<void> => Promise.resolve());

  queueLists(...lists: TorrentStatus[][]): void {
    this.#listQueue.push(...lists);
  }

  queueStatuses(...statuses: EngineStatus[]): void {
    this.#statusQueue.push(...statuses);
  }

  setListRejection(value: unknown): void {
    this.#listRejection = { has: true, value };
  }

  clearListRejection(): void {
    this.#listRejection = { has: false, value: undefined };
  }

  setStatusRejection(value: unknown): void {
    this.#statusRejection = { has: true, value };
  }

  clearStatusRejection(): void {
    this.#statusRejection = { has: false, value: undefined };
  }

  setListResolveOverride(value: unknown): void {
    this.#listResolveOverride = { has: true, value };
  }

  clearListResolveOverride(): void {
    this.#listResolveOverride = { has: false, value: undefined };
  }
}

interface SetupOptions {
  logger?: Logger;
  errorRecorder?: ErrorRecorder;
  intervalMs?: number;
  /** Overrides the default "record + ok" publish implementation. */
  publishImpl?: (envelope: unknown) => PublishResult;
}

/**
 * Bridge under a real EventBus whose publish() is spied: the spy records
 * every published envelope (raw objects, before any bus validation) and is
 * re-mockable per test for failure injection.
 */
function setup(options: SetupOptions = {}) {
  const engine = new BridgeFakeEngine();
  const bus = new EventBus();
  const envelopes: RawEnvelope[] = [];
  const defaultImpl = (envelope: unknown): PublishResult => {
    envelopes.push(envelope as RawEnvelope);
    return { ok: true, delivered: 0 };
  };
  const publish = vi
    .spyOn(bus, 'publish')
    .mockImplementation(options.publishImpl ?? defaultImpl);
  const bridge = createEventBridge({
    engineId: ENGINE_ID,
    adapter: engine,
    eventBus: bus,
    now: () => FIXED_DATE,
    logger: options.logger,
    errorRecorder: options.errorRecorder,
    intervalMs: options.intervalMs,
  });
  return { engine, bus, envelopes, publish, bridge };
}

describe('createEventBridge — fixed poll sequence (R31 baseline, diff rules)', () => {
  it('poll 1 establishes the baseline with ZERO publishes even with pre-existing torrents', async () => {
    const { engine, envelopes, bridge } = setup();
    engine.queueLists([status(HASH_A, 0.25, 100)]);

    await bridge.pollOnce();

    expect(engine.listTorrents).toHaveBeenCalledTimes(1);
    expect(engine.getEngineStatus).toHaveBeenCalledTimes(1);
    // R31: the first successful poll is the baseline — no added-flood of
    // pre-existing torrents.
    expect(envelopes).toHaveLength(0);
  });

  it('added -> progress -> completed -> stopped across consecutive polls; no duplicate EngineStopped', async () => {
    const { engine, envelopes, bridge } = setup();
    const finalList = [status(HASH_A, 1.0), status(HASH_B, 0.0)];
    engine.queueLists(
      [status(HASH_A, 0.25, 100)], // poll 1: baseline (pre-existing A at 25%)
      [status(HASH_A, 0.25, 100), status(HASH_B, 0.0)], // poll 2: B added
      [status(HASH_A, 0.5, 2048), status(HASH_B, 0.0)], // poll 3: A progressed
      [status(HASH_A, 1.0), status(HASH_B, 0.0)], // poll 4: A completed
      finalList, // poll 5: engine stops (status queue below)
      finalList, // poll 6: still stopped
      finalList, // poll 7: back to ready
      finalList, // poll 8: stopped again
    );
    const ready: EngineStatus = { state: 'ready', message: null };
    const stopped: EngineStatus = { state: 'stopped', message: null };
    engine.queueStatuses(
      ready,
      ready,
      ready,
      ready,
      stopped,
      stopped,
      ready,
      stopped,
    );

    for (let poll = 0; poll < 8; poll += 1) {
      await bridge.pollOnce();
    }

    // Exact envelope sequence: poll 1 (baseline) and polls 6-7 emit nothing;
    // poll 5 emits exactly ONE EngineStopped; poll 8 emits a SECOND one
    // (stopped -> ready -> stopped is a new transition, R33).
    expect(envelopes.map((envelope) => envelope.type)).toEqual([
      'torrent.engine.torrent-added',
      'torrent.engine.torrent-progress',
      'torrent.engine.torrent-completed',
      'torrent.engine.engine-stopped',
      'torrent.engine.engine-stopped',
    ]);
    expect(envelopes[0]?.payload).toEqual({
      type: 'torrent-added',
      infoHash: HASH_B,
      name: `torrent-${HASH_B}`,
    });
    expect(envelopes[1]?.payload).toEqual({
      type: 'torrent-progress',
      infoHash: HASH_A,
      progress: 0.5,
      downloadRateBps: 2048, // the CURRENT download rate (Rust events.rs rule 3)
    });
    expect(envelopes[2]?.payload).toEqual({
      type: 'torrent-completed',
      infoHash: HASH_A,
      name: `torrent-${HASH_A}`,
    });
    expect(envelopes[3]?.payload).toEqual({ type: 'engine-stopped' });
    expect(envelopes[4]?.payload).toEqual({ type: 'engine-stopped' });

    // Schema coverage for ALL FOUR envelope types captured above
    // (torrent-added, torrent-progress, torrent-completed and the strict
    // single-field engine-stopped payload): every captured envelope must
    // satisfy the event-envelope schema (the bridge itself does NOT
    // duplicate this — EventBus.publish validates, design line 226).
    const validatedTypes = new Set<string>();
    for (const captured of envelopes) {
      const validation = validateEventEnvelope(captured);
      expect(validation.valid).toBe(true);
      validatedTypes.add(captured.type);
    }
    expect(validatedTypes).toEqual(
      new Set([
        'torrent.engine.torrent-added',
        'torrent.engine.torrent-progress',
        'torrent.engine.torrent-completed',
        'torrent.engine.engine-stopped',
      ]),
    );
  });

  it('all added events come before progress/completed, in curr order (Rust events.rs case 7)', async () => {
    const { engine, envelopes, bridge } = setup();
    engine.queueLists(
      [status(HASH_A, 0.9), status(HASH_B, 0.5)], // baseline
      // curr order: A completes, C is NEW (middle of curr), B progresses.
      [status(HASH_A, 1.0), status(HASH_C, 0.0), status(HASH_B, 0.6)],
    );

    await bridge.pollOnce();
    await bridge.pollOnce();

    expect(envelopes.map((envelope) => envelope.type)).toEqual([
      'torrent.engine.torrent-added',
      'torrent.engine.torrent-completed',
      'torrent.engine.torrent-progress',
    ]);
    expect(envelopes.map((envelope) => envelope.payload)).toEqual([
      { type: 'torrent-added', infoHash: HASH_C, name: `torrent-${HASH_C}` },
      { type: 'torrent-completed', infoHash: HASH_A, name: `torrent-${HASH_A}` },
      {
        type: 'torrent-progress',
        infoHash: HASH_B,
        progress: 0.6,
        downloadRateBps: 0,
      },
    ]);
  });

  it('a hash only in prev yields no event (the contract has no removal event)', async () => {
    const { engine, envelopes, bridge } = setup();
    engine.queueLists(
      [status(HASH_A, 0.5), status(HASH_B, 0.25)], // baseline: A + B
      [status(HASH_A, 0.75)], // B removed; A progressed
    );

    await bridge.pollOnce();
    await bridge.pollOnce();

    expect(envelopes.map((envelope) => envelope.type)).toEqual([
      'torrent.engine.torrent-progress',
    ]);
    expect(envelopes[0]?.payload).toEqual({
      type: 'torrent-progress',
      infoHash: HASH_A,
      progress: 0.75,
      downloadRateBps: 0,
    });
  });
});

describe('createEventBridge — envelope format (D4)', () => {
  it('type/schemaVersion/source/timestamp/uuid/payload per D4; every envelope passes validateEventEnvelope', async () => {
    const { engine, envelopes, bridge } = setup();
    engine.queueLists(
      [status(HASH_A, 0.0)], // baseline
      [status(HASH_A, 0.0), status(HASH_B, 0.0)], // B added
    );

    await bridge.pollOnce();
    await bridge.pollOnce();

    expect(envelopes).toHaveLength(1);
    const envelope = envelopes[0];
    expect(envelope?.type).toBe('torrent.engine.torrent-added');
    expect(envelope?.schemaVersion).toBe(1);
    expect(envelope?.source).toBe(`org.omp.${ENGINE_ID}`);
    // Timestamp comes from the injected clock, not the real one (R32 option).
    expect(envelope?.timestamp).toBe(FIXED_DATE.toISOString());
    // R32: crypto.randomUUID() v4 shape asserted instead of stubbing crypto.
    expect(envelope?.id).toMatch(UUID_V4_PATTERN);
    expect(envelope?.payload).toEqual({
      type: 'torrent-added',
      infoHash: HASH_B,
      name: `torrent-${HASH_B}`,
    });

    // Integration confidence: every captured envelope satisfies the
    // event-envelope schema (the bridge itself does NOT duplicate this —
    // EventBus.publish validates, design line 226).
    for (const captured of envelopes) {
      const validation = validateEventEnvelope(captured);
      expect(validation.valid).toBe(true);
    }
  });

  it('real EventBus end-to-end: all four envelope types pass bus validation and reach subscribers', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const engine = new BridgeFakeEngine();
    const bus = new EventBus(); // real bus, NO spy: publish() validates with ajv
    const received: string[] = [];
    for (const type of [
      'torrent.engine.torrent-added',
      'torrent.engine.torrent-progress',
      'torrent.engine.torrent-completed',
      'torrent.engine.engine-stopped',
    ]) {
      bus.subscribe(type, (envelope) => {
        received.push(envelope.type);
      });
    }
    const bridge = createEventBridge({
      engineId: ENGINE_ID,
      adapter: engine,
      eventBus: bus,
      now: () => FIXED_DATE,
      logger,
      errorRecorder: recorder,
    });
    engine.queueLists(
      [status(HASH_A, 0.25)], // poll 1: baseline
      [status(HASH_A, 0.25), status(HASH_B, 0.0)], // poll 2: B added
      [status(HASH_A, 0.5), status(HASH_B, 0.0)], // poll 3: A progressed
      [status(HASH_A, 1.0), status(HASH_B, 0.0)], // poll 4: A completed
      [status(HASH_A, 1.0), status(HASH_B, 0.0)], // poll 5: engine stops
    );
    engine.queueStatuses(
      { state: 'ready', message: null },
      { state: 'ready', message: null },
      { state: 'ready', message: null },
      { state: 'ready', message: null },
      { state: 'stopped', message: null },
    );

    for (let poll = 0; poll < 5; poll += 1) {
      await bridge.pollOnce();
    }

    // The real bus validated AND delivered every envelope, including the
    // strict single-field engine-stopped payload (additionalProperties:
    // false), in derivation order.
    expect(received).toEqual([
      'torrent.engine.torrent-added',
      'torrent.engine.torrent-progress',
      'torrent.engine.torrent-completed',
      'torrent.engine.engine-stopped',
    ]);
    // An invalid envelope would make publish() return ok:false -> the
    // bridge records diagnostics; zero records prove full bus acceptance.
    expect(recorder.items).toHaveLength(0);
    expect(entries).toHaveLength(0);
  });
});

describe('createEventBridge — invalid payload (R30/R33)', () => {
  it('invalid payload is not published, is recorded invalid_input, baseline still advances, other events still published', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const { engine, envelopes, bridge } = setup({ logger, errorRecorder: recorder });
    engine.queueLists(
      [], // poll 1: empty baseline
      // poll 2: one torrent with an invalid infoHash (Added fails
      // validateEngineEvent) + one valid torrent.
      [status(BAD_HASH, 0.0), status(HASH_A, 0.0)],
      // poll 3: proves the baseline advanced despite the invalid event —
      // BAD_HASH is now part of the snapshot, so an unchanged BAD_HASH
      // yields no event; only A's progress is emitted.
      [status(BAD_HASH, 0.0), status(HASH_A, 0.5)],
    );

    await bridge.pollOnce(); // poll 1: empty baseline
    await bridge.pollOnce(); // poll 2: one invalid + one valid event

    // Poll 2: the invalid Added is skipped; the valid Added is published.
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.payload).toEqual({
      type: 'torrent-added',
      infoHash: HASH_A,
      name: `torrent-${HASH_A}`,
    });

    // Diagnostics: exactly one record — code invalid_input, scope
    // event-bridge, details {engineId, phase}.
    expect(recorder.items).toHaveLength(1);
    expect(recorder.items[0]?.code).toBe('invalid_input');
    expect(recorder.items[0]?.details).toMatchObject({
      engineId: ENGINE_ID,
      phase: 'validate',
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.scope).toBe('event-bridge');
    expect(entries[0]?.error?.code).toBe('invalid_input');

    await bridge.pollOnce(); // poll 3

    // Poll 3: baseline advanced (BAD_HASH is in the snapshot) -> the
    // unchanged BAD_HASH yields no event; only A's progress is published,
    // so the total published count is 2.
    expect(envelopes).toHaveLength(2);
    expect(envelopes[1]?.payload).toEqual({
      type: 'torrent-progress',
      infoHash: HASH_A,
      progress: 0.5,
      downloadRateBps: 0,
    });
    // Still exactly one diagnostics record: poll 3 was clean.
    expect(recorder.items).toHaveLength(1);
  });
});

describe('createEventBridge — poll errors (R31 baseline, plan:453)', () => {
  it('listTorrents rejection: pollOnce resolves, diagnostics recorded, failed poll does NOT advance the baseline', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const { engine, envelopes, bridge } = setup({ logger, errorRecorder: recorder });
    engine.queueLists(
      [status(HASH_A, 0.25)], // poll 1: baseline
      // Poll 2: listTorrents rejects BEFORE the queue is consumed (the
      // rejection check wins), so the entry below stays for poll 3.
      [status(HASH_A, 0.5)], // poll 3 (after the rejection is cleared)
    );

    await bridge.pollOnce(); // poll 1: baseline established
    engine.setListRejection(new Error('adapter offline'));
    await expect(bridge.pollOnce()).resolves.toBeUndefined(); // poll 2: failed
    engine.clearListRejection();
    await bridge.pollOnce(); // poll 3

    // Diagnostics: code unknown, phase names the poll.
    expect(recorder.items).toHaveLength(1);
    expect(recorder.items[0]?.code).toBe('unknown');
    expect(recorder.items[0]?.details).toMatchObject({
      engineId: ENGINE_ID,
      phase: 'poll',
    });
    expect(recorder.items[0]?.message).toContain('adapter offline');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.scope).toBe('event-bridge');

    // R31: the failed poll did not advance the baseline — poll 3 diffs
    // against poll 1's snapshot (A at 0.25) and emits the progress event.
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.payload).toEqual({
      type: 'torrent-progress',
      infoHash: HASH_A,
      progress: 0.5,
      downloadRateBps: 0,
    });
  });

  it('getEngineStatus rejection: bridge survives, the torrent baseline is unaffected', async () => {
    const recorder = new ErrorRecorder();
    const { engine, envelopes, bridge } = setup({ errorRecorder: recorder });
    engine.queueLists(
      [status(HASH_A, 0.25)], // poll 1: baseline
      [status(HASH_A, 0.5)], // poll 2: list OK but getEngineStatus rejects
      [status(HASH_A, 0.5)], // poll 3: healthy again
    );

    await bridge.pollOnce(); // poll 1: baseline
    engine.setStatusRejection(new Error('status endpoint down'));
    await expect(bridge.pollOnce()).resolves.toBeUndefined(); // poll 2: failed
    engine.clearStatusRejection();
    await bridge.pollOnce(); // poll 3

    expect(recorder.items).toHaveLength(1);
    expect(recorder.items[0]?.code).toBe('unknown');
    expect(recorder.items[0]?.details).toMatchObject({
      engineId: ENGINE_ID,
      phase: 'poll',
    });

    // The failed poll did not advance the torrent baseline: poll 3 still
    // diffs against poll 1 (A at 0.25) -> progress event published.
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.payload).toEqual({
      type: 'torrent-progress',
      infoHash: HASH_A,
      progress: 0.5,
      downloadRateBps: 0,
    });
  });

  it('malformed adapter RESOLVE (non-iterable list): pollOnce resolves, diagnostics recorded, baseline not advanced', async () => {
    const recorder = new ErrorRecorder();
    const { engine, envelopes, bridge } = setup({ errorRecorder: recorder });
    engine.queueLists([status(HASH_A, 0.25)]); // poll 1: healthy baseline

    await bridge.pollOnce(); // poll 1: baseline established
    // Poll 2: listTorrents RESOLVES with contract-violating data (undefined
    // is not iterable) — the derive phase throws; pollOnce must still
    // resolve and the failure must be recorded.
    engine.setListResolveOverride(undefined);
    await expect(bridge.pollOnce()).resolves.toBeUndefined();
    engine.clearListResolveOverride();
    engine.queueLists([status(HASH_A, 0.5)]); // poll 3: healthy again
    await bridge.pollOnce(); // poll 3

    // Diagnostics: code unknown, phase names the derive step.
    expect(recorder.items).toHaveLength(1);
    expect(recorder.items[0]?.code).toBe('unknown');
    expect(recorder.items[0]?.details).toMatchObject({
      engineId: ENGINE_ID,
      phase: 'derive',
    });

    // The malformed poll did not advance the baseline: poll 3 diffs against
    // poll 1 (A at 0.25) and emits the progress event.
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.payload).toEqual({
      type: 'torrent-progress',
      infoHash: HASH_A,
      progress: 0.5,
      downloadRateBps: 0,
    });
  });
});

describe('createEventBridge — publish failures (R33 best-effort)', () => {
  it('an invalid PublishResult does not crash the bridge; remaining events are still attempted', async () => {
    const recorder = new ErrorRecorder();
    const { logger, entries } = createCapturingLogger();
    const { engine, envelopes, bridge } = setup({
      logger,
      errorRecorder: recorder,
      publishImpl: (envelope: unknown): PublishResult => {
        envelopes.push(envelope as RawEnvelope);
        // First attempt of the poll fails; the rest succeed.
        if (envelopes.length === 1) {
          return {
            ok: false,
            error: { code: 'EVENT_INVALID', message: 'synthetic bus failure' },
          };
        }
        return { ok: true, delivered: 0 };
      },
    });
    engine.queueLists(
      [], // poll 1: baseline
      [status(HASH_A, 0.0), status(HASH_B, 0.0)], // poll 2: two Added events
    );

    await bridge.pollOnce();
    await bridge.pollOnce();

    // Both events were attempted despite the first publish failing.
    expect(envelopes).toHaveLength(2);
    expect(recorder.items).toHaveLength(1);
    expect(recorder.items[0]?.code).toBe('unknown');
    expect(recorder.items[0]?.details).toMatchObject({
      engineId: ENGINE_ID,
      phase: 'publish',
      publishError: 'synthetic bus failure',
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.scope).toBe('event-bridge');
  });
});

describe('createEventBridge — start()/stop() lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('start() polls immediately, then on the interval; stop() ends polling; stop is idempotent', async () => {
    vi.useFakeTimers();
    const { engine, bridge } = setup({ intervalMs: 1000 });

    bridge.start();
    // The immediate pollOnce is a promise: flush microtasks without
    // advancing the fake clock.
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.listTorrents).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.listTorrents).toHaveBeenCalledTimes(2);

    bridge.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(engine.listTorrents).toHaveBeenCalledTimes(2); // no more polls

    // Idempotent stop (R33): double-stop and stop-before-start are no-ops.
    expect(() => bridge.stop()).not.toThrow();
    const idle = setup();
    expect(() => idle.bridge.stop()).not.toThrow();
  });

  it('start() while running does not stack a second interval', async () => {
    vi.useFakeTimers();
    const { engine, bridge } = setup({ intervalMs: 1000 });

    bridge.start();
    await vi.advanceTimersByTimeAsync(0);
    bridge.start(); // second start while running -> no-op
    await vi.advanceTimersByTimeAsync(1000);
    expect(engine.listTorrents).toHaveBeenCalledTimes(2); // immediate + 1 tick
  });

  it('start() with a rejecting adapter: the immediate poll rejection is caught, recorded, no unhandled rejection', async () => {
    vi.useFakeTimers();
    const recorder = new ErrorRecorder();
    const { engine, bridge } = setup({ errorRecorder: recorder });
    engine.setListRejection(new Error('adapter down at startup'));

    bridge.start();
    await vi.advanceTimersByTimeAsync(0);

    // Vitest fails the run on unhandled rejections; reaching this point
    // proves the immediate poll's rejection was caught.
    expect(recorder.items).toHaveLength(1);
    expect(recorder.items[0]?.code).toBe('unknown');
    expect(recorder.items[0]?.details).toMatchObject({
      engineId: ENGINE_ID,
      phase: 'poll',
    });

    bridge.stop();
  });
});