/**
 * Task 15 device smoke (plan R15-1 / R15-2): the full engine lifecycle
 * driven through the RN layer — composition root (engine.ts) ->
 * EngineManager -> RustLocalEngineAdapter -> TurboModule -> libomp_ffi.so.
 *
 * ## What runs here
 *
 * Stage 1 (feature-off .so, StubEngine backend) and stage 2 (feature-on
 * .so, librqbit backend) execute the SAME sequence:
 *
 *   compose -> initialize -> start -> select (EngineManager) ->
 *   event-bridge start -> add(magnet) -> list -> getTorrentStatus ->
 *   getEngineStatus -> event-bridge stop -> stop -> post-stop status
 *
 * plus a separate restore check (stage 2 fastresume proof): after a
 * force-stop/relaunch the torrent must come back from the persisted
 * session WITHOUT re-adding the magnet and WITHOUT re-fetching metadata.
 *
 * Every step is logged as a `[omp-smoke]` JSON line (RN console -> logcat
 * tag ReactNativeJS) and collected into the returned report, so the device
 * evidence is both on-screen and in logcat.
 *
 * ## Ordering note (EngineManager.select)
 *
 * `EngineManager.select()` probes engine health and, under the production
 * `local-only` policy, rejects a non-healthy primary (a fresh engine is
 * 'stopped' -> unavailable -> EngineManagerError). The lifecycle therefore
 * runs initialize/start on the registered adapter FIRST and calls select()
 * afterwards (the probe then sees 'ready' -> healthy). This is the intended
 * single-engine production order; multi-engine selection semantics are
 * covered by the engine-manager unit tests, not by this smoke.
 *
 * ## Paths (documented decision)
 *
 * The smoke writes into the app-private directory under a FIXED path
 * (`/data/data/com.omp.mobile/files/omp-smoke`): the app has no filesystem
 * TurboModule yet (adding one is out of Task 15 scope), and the engine
 * config (EngineConfigTs) is supplied from JS. The production wiring will
 * pass the real app directories; the fixed path is smoke-only.
 */
import type { EventEnvelope } from '@omp/event-contracts';
import type { AddTorrentRequest } from '@omp/torrent-engine-contracts';
import { createAppEngine } from './engine';

/** App-private smoke data dir (see the header note). */
export const SMOKE_DATA_DIR = '/data/data/com.omp.mobile/files/omp-smoke';
/** App-private smoke downloads dir (session output folder). */
export const SMOKE_DOWNLOADS_DIR = `${SMOKE_DATA_DIR}/downloads`;

/**
 * Stage-2 test torrent (spike precedent, 2026-12-11 report §3.2): Ubuntu
 * 24.04.5.1 desktop-amd64.iso, official canonical torrent, 6 250 332 160
 * bytes, info hash 43519D14444904F6015E1A0D92018068FB0A49FA. DHT-ONLY
 * magnet (no `&tr=`) per the ENC-3B fallback (rustls-platform-verifier
 * cannot be initialized without an FFI-surface change; task-15 report).
 */
export const SMOKE_MAGNET =
  'magnet:?xt=urn:btih:43519d14444904f6015e1a0d92018068fb0a49fa&dn=ubuntu-24.04.5.1-desktop-amd64.iso';
/** The magnet's info hash (lowercase hex), known from the spike. */
export const SMOKE_INFO_HASH = '43519d14444904f6015e1a0d92018068fb0a49fa';
/** Torrent name carried by the magnet (metadata may override it). */
export const SMOKE_TORRENT_NAME = 'ubuntu-24.04.5.1-desktop-amd64.iso';

/** One lifecycle step outcome. */
export interface SmokeStep {
  step: string;
  ok: boolean;
  detail: string;
  elapsedMs: number;
}

/** Collected bus event (envelope type + payload), for the report. */
export interface SmokeEvent {
  type: string;
  at: string;
  payload?: unknown;
}

/** The full smoke report (rendered on screen + logged as one JSON line). */
export interface SmokeReport {
  kind: 'lifecycle' | 'restore' | 'sustained';
  ok: boolean;
  steps: SmokeStep[];
  events: SmokeEvent[];
  infoHash?: string;
  error?: string;
}

const LOG_PREFIX = '[omp-smoke]';

function log(payload: unknown): void {
  console.log(LOG_PREFIX, JSON.stringify(payload));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** The four envelope types the event bridge publishes (design 3.3 / D4). */
const BRIDGE_EVENT_TYPES = [
  'torrent.engine.torrent-added',
  'torrent.engine.torrent-progress',
  'torrent.engine.torrent-completed',
  'torrent.engine.engine-stopped',
] as const;

/**
 * Runs the full lifecycle smoke. NEVER throws: every failure is captured
 * in the report (with best-effort cleanup of the bridge/engine), so one
 * run always produces a complete, honest step-by-step record.
 */
export async function runLifecycleSmoke(
  options: { dataDir?: string; downloadsDir?: string } = {},
): Promise<SmokeReport> {
  const dataDir = options.dataDir ?? SMOKE_DATA_DIR;
  const downloadsDir = options.downloadsDir ?? SMOKE_DOWNLOADS_DIR;
  const steps: SmokeStep[] = [];
  const events: SmokeEvent[] = [];
  const report: SmokeReport = { kind: 'lifecycle', ok: false, steps, events };

  /** Times one step; records ok/detail and logs the line. A string return
   *  value becomes the recorded detail (diagnostics: the event-probe step
   *  reports its publish outcome through it). */
  async function step<T>(
    name: string,
    run: () => Promise<T>,
  ): Promise<T | undefined> {
    const started = Date.now();
    try {
      const value = await run();
      const detail = typeof value === 'string' ? value : 'ok';
      steps.push({ step: name, ok: true, detail, elapsedMs: Date.now() - started });
      log({ phase: 'step', step: name, ok: true, detail, elapsedMs: steps[steps.length - 1]?.elapsedMs });
      return value;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      steps.push({ step: name, ok: false, detail, elapsedMs: Date.now() - started });
      log({ phase: 'step', step: name, ok: false, detail, elapsedMs: steps[steps.length - 1]?.elapsedMs });
      return undefined;
    }
  }

  const app = createAppEngine();
  const unsubscribes: Array<() => void> = [];

  // --- lifecycle ---------------------------------------------------------
  await step('compose', async () => {
    if (app.engineManager.activeEngineId() !== null) {
      throw new Error('unexpected active engine before smoke');
    }
    return 'ok';
  });

  await step('initialize', () =>
    app.adapter.initialize({ dataDir, downloadsDir }),
  );
  // initialize() resolves to void; gate on the recorded step outcome.
  const started = steps[steps.length - 1]?.ok === true;

  if (started) {
    await step('start', () => app.adapter.start());
  }

  // select() AFTER start: the manager probe requires a healthy (ready)
  // engine under the local-only policy (see the header note).
  if (started) {
    await step('select', async () => {
      const adapter = await app.engineManager.select();
      if (adapter !== app.adapter) {
        throw new Error('select() returned a different adapter');
      }
      if (app.engineManager.activeEngineId() !== 'rust-local') {
        throw new Error(`activeEngineId is ${String(app.engineManager.activeEngineId())}`);
      }
      return 'ok';
    });
  }

  // --- event bridge + bus journal ----------------------------------------
  if (started) {
    await step('bridge-start', async () => {
      for (const type of BRIDGE_EVENT_TYPES) {
        unsubscribes.push(
          app.eventBus.subscribe(type, (event: EventEnvelope) => {
            const entry: SmokeEvent = {
              type: event.type,
              at: event.timestamp,
              payload: event.payload,
            };
            events.push(entry);
            log({ phase: 'event', ...entry });
          }),
        );
      }
      app.eventBridge.start();
      // Wait one poll cycle so the bridge's immediate first poll (baseline,
      // R31) resolves BEFORE the torrent is added; otherwise a fast add
      // (StubEngine, ~2 ms) can land inside the baseline snapshot and the
      // torrent-added event is silently lost (observed on the first stage-1
      // run: events=[]). Stage 2 (librqbit) adds take seconds, so this is
      // mainly a stage-1 determinism guard.
      await sleep(1600);
      return 'ok';
    });

    // --- add magnet (stage 2: blocks until metadata or METADATA_TIMEOUT) --
    const request: AddTorrentRequest = {
      uri: SMOKE_MAGNET,
      name: SMOKE_TORRENT_NAME,
      savePath: downloadsDir,
      options: { seedRatio: 1, sequential: false, initialSeeding: true },
    };
    const infoHash = await step('add', () => app.adapter.addTorrent(request));
    if (infoHash !== undefined) {
      report.infoHash = infoHash;
    }

    // --- statuses ----------------------------------------------------------
    await step('list', async () => {
      const statuses = await app.adapter.listTorrents();
      if (statuses.length < 1) {
        throw new Error('list returned no torrents');
      }
      if (infoHash !== undefined && !statuses.some((s) => s.infoHash === infoHash)) {
        throw new Error('added torrent missing from list');
      }
      return `count=${statuses.length}`;
    });

    await step('status', async () => {
      const hash = infoHash ?? SMOKE_INFO_HASH;
      const status = await app.adapter.getTorrentStatus(hash);
      return `state=${status.state} name=${status.name} progress=${status.progress.toFixed(4)} total=${status.totalSizeBytes}`;
    });

    await step('engine-status', async () => {
      const status = await app.adapter.getEngineStatus();
      if (status.state !== 'ready') {
        throw new Error(`engine state is '${status.state}' (expected ready)`);
      }
      return 'ok';
    });

    // Give the bridge a couple of poll cycles to derive events from the
    // added torrent (interval 1500 ms; best-effort journal, not a gate).
    await step('event-window', async () => {
      await sleep(4000);
      return `events=${events.length}`;
    });

    // Diagnostic probe (stage-1 evidence): the bridge records publish/derive
    // failures through an injected logger/errorRecorder, and createAppEngine
    // wires neither (NOOP defaults) — so a silent bridge failure is
    // invisible. This publishes the SAME envelope shape the bridge builds,
    // directly on the bus, and reports both outcomes:
    //   - publish {ok:false}  -> envelope/payload validation rejected it;
    //   - crypto.randomUUID throws/undefined -> the bridge's publishEvent
    //     throws before reaching the bus (Hermes gap).
    await step('event-probe', async () => {
      let uuidKind = 'n/a';
      let id = 'omp-smoke-probe-id';
      try {
        const cryptoObj = globalThis.crypto as
          | { randomUUID?: () => string }
          | undefined;
        uuidKind = typeof cryptoObj?.randomUUID;
        if (cryptoObj?.randomUUID !== undefined) {
          id = cryptoObj.randomUUID();
        }
      } catch (err) {
        uuidKind = `throw: ${err instanceof Error ? err.message : String(err)}`;
      }
      const probe = {
        type: 'torrent.engine.torrent-added',
        schemaVersion: 1,
        source: `org.omp.${app.adapter.engineId}`,
        timestamp: new Date().toISOString(),
        id,
        payload: {
          type: 'torrent-added',
          infoHash: SMOKE_INFO_HASH,
          name: SMOKE_TORRENT_NAME,
        },
      };
      const result = app.eventBus.publish(probe);
      return `uuid=${uuidKind} publish=${JSON.stringify(result)}`;
    });
  }

  // --- stop (best-effort even when earlier steps failed) -------------------
  await step('stop', async () => {
    if (!started) {
      throw new Error('engine never started; nothing to stop');
    }
    await app.adapter.stop();
    return 'ok';
  });

  await step('post-stop-status', async () => {
    const status = await app.adapter.getEngineStatus();
    if (status.state !== 'stopped') {
      throw new Error(`engine state is '${status.state}' (expected stopped)`);
    }
    return 'ok';
  });

  if (started) {
    // Best-effort: one explicit poll with the engine stopped should emit
    // engine-stopped on the ready->stopped transition — IF the adapter still
    // answers listTorrents after stop. A failed poll is recorded inside the
    // bridge (phase 'poll'), never thrown, so this step is safe either way.
    await step('engine-stopped-probe', async () => {
      await app.eventBridge.pollOnce();
      return `events=${events.length}`;
    });

    await step('bridge-stop', async () => {
      app.eventBridge.stop();
      for (const unsubscribe of unsubscribes) unsubscribe();
      return 'ok';
    });
  }

  report.ok = steps.length > 0 && steps.every((s) => s.ok);
  if (!report.ok) {
    report.error = steps
      .filter((s) => !s.ok)
      .map((s) => `${s.step}: ${s.detail}`)
      .join('; ');
  }
  log({ phase: 'report', kind: report.kind, ok: report.ok, steps, events, error: report.error });
  return report;
}

/**
 * Stage-2 fastresume proof (plan design line 250): after a force-stop and
 * relaunch, the previously added torrent must be listed from the persisted
 * session (session.json + .torrent/.bitv) WITHOUT re-adding the magnet and
 * WITHOUT re-fetching metadata — the restored status carries the torrent
 * name from the persisted metadata.
 *
 * The restored torrent is re-loaded asynchronously on session start, so
 * the list step polls for up to ~20 s before failing.
 */
export async function runRestoreSmoke(
  options: {
    dataDir?: string;
    downloadsDir?: string;
    expectedInfoHash?: string;
    expectedName?: string;
  } = {},
): Promise<SmokeReport> {
  const dataDir = options.dataDir ?? SMOKE_DATA_DIR;
  const expectedHash = options.expectedInfoHash ?? SMOKE_INFO_HASH;
  const expectedName = options.expectedName ?? SMOKE_TORRENT_NAME;
  const steps: SmokeStep[] = [];
  const events: SmokeEvent[] = [];
  const report: SmokeReport = { kind: 'restore', ok: false, steps, events };

  async function step<T>(
    name: string,
    run: () => Promise<T>,
  ): Promise<T | undefined> {
    const startedAt = Date.now();
    try {
      const value = await run();
      const detail = typeof value === 'string' ? value : 'ok';
      steps.push({ step: name, ok: true, detail, elapsedMs: Date.now() - startedAt });
      log({ phase: 'step', step: name, ok: true, detail, elapsedMs: steps[steps.length - 1]?.elapsedMs });
      return value;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      steps.push({ step: name, ok: false, detail, elapsedMs: Date.now() - startedAt });
      log({ phase: 'step', step: name, ok: false, detail, elapsedMs: steps[steps.length - 1]?.elapsedMs });
      return undefined;
    }
  }

  const app = createAppEngine();

  await step('compose', async () => 'ok');
  await step('initialize', () =>
    app.adapter.initialize({ dataDir, downloadsDir: `${dataDir}/downloads` }),
  );
  // initialize() resolves to void; gate on the recorded step outcome.
  const started = steps[steps.length - 1]?.ok === true;
  if (started) {
    await step('start', () => app.adapter.start());
  }
  if (started) {
    await step('select', async () => {
      const adapter = await app.engineManager.select();
      if (adapter !== app.adapter) {
        throw new Error('select() returned a different adapter');
      }
      return 'ok';
    });
  }

  if (started) {
    await step('restored-list', async () => {
      // Poll: the session restores persisted torrents asynchronously.
      const deadline = Date.now() + 20_000;
      let last = 'not-listed-yet';
      for (;;) {
        const statuses = await app.adapter.listTorrents();
        const found = statuses.find((s) => s.infoHash === expectedHash);
        if (found !== undefined) {
          // The name must come from the persisted metadata: resolve_name falls
          // back to the output-folder basename or the info hash when metadata
          // is absent, and every fallback is non-empty, so an emptiness check
          // can never fail (CodeRabbit PR #28). Require the real metadata name.
          if (found.name !== expectedName) {
            throw new Error(
              `restored torrent name is not the persisted metadata name ` +
                `(expected '${expectedName}', got '${found.name}'; metadata not restored)`,
            );
          }
          return `name=${found.name} state=${found.state} progress=${found.progress.toFixed(4)}`;
        }
        last = `listed=${statuses.length} torrents, expected hash absent`;
        if (Date.now() >= deadline) {
          throw new Error(`torrent not restored within 20s (${last})`);
        }
        await sleep(2000);
      }
    });

    await step('restored-status', async () => {
      const status = await app.adapter.getTorrentStatus(expectedHash);
      if (status.name !== expectedName) {
        throw new Error(
          `restored status name is not the persisted metadata name ` +
            `(expected '${expectedName}', got '${status.name}'; metadata not restored)`,
        );
      }
      return `state=${status.state} name=${status.name}`;
    });

    await step('stop', async () => {
      await app.adapter.stop();
      return 'ok';
    });
  }

  report.ok = steps.length > 0 && steps.every((s) => s.ok);
  if (!report.ok) {
    report.error = steps
      .filter((s) => !s.ok)
      .map((s) => `${s.step}: ${s.detail}`)
      .join('; ');
  }
  log({ phase: 'report', kind: report.kind, ok: report.ok, steps, error: report.error });
  return report;
}

/**
 * Sustained load run (plan R15-3 device metrics): the same lifecycle, but
 * the engine stays RUNNING for `durationMs` (default 5 minutes) so external
 * device metrics (dumpsys meminfo TOTAL PSS, /proc/<pid>/stat CPU, battery —
 * sampled every ~30-60 s by task15-metrics/sample.ps1) capture the
 * steady-state cost of an ACTIVE torrent download. That is the comparable
 * condition for the spike baselines (native RAM ~32.6/38 MB, CPU ~90-98% of
 * one core, battery flat 79%; 2026-12-11 report §3.7).
 *
 * On a CLEAN session `add` performs the full metadata fetch + download; on
 * a DIRTY session (the torrent is already persisted) the re-add returns
 * `AlreadyManaged` -> `InvalidInput`, the `add` step fails, and the load
 * window still proceeds by sampling the persisted torrent via the known
 * `SMOKE_INFO_HASH` fallback. Every 30 s the torrent status is logged
 * (`[omp-smoke] load-sample`) as evidence that the load window is real.
 * The engine is stopped at the end (clean exit); failures still run the
 * stop step best-effort.
 */
export async function runSustainedSmoke(
  options: {
    dataDir?: string;
    downloadsDir?: string;
    durationMs?: number;
  } = {},
): Promise<SmokeReport> {
  const dataDir = options.dataDir ?? SMOKE_DATA_DIR;
  const downloadsDir = options.downloadsDir ?? SMOKE_DOWNLOADS_DIR;
  const durationMs = options.durationMs ?? 5 * 60_000;
  const steps: SmokeStep[] = [];
  const events: SmokeEvent[] = [];
  const report: SmokeReport = { kind: 'sustained', ok: false, steps, events };

  async function step<T>(
    name: string,
    run: () => Promise<T>,
  ): Promise<T | undefined> {
    const startedAt = Date.now();
    try {
      const value = await run();
      const detail = typeof value === 'string' ? value : 'ok';
      steps.push({ step: name, ok: true, detail, elapsedMs: Date.now() - startedAt });
      log({ phase: 'step', step: name, ok: true, detail, elapsedMs: steps[steps.length - 1]?.elapsedMs });
      return value;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      steps.push({ step: name, ok: false, detail, elapsedMs: Date.now() - startedAt });
      log({ phase: 'step', step: name, ok: false, detail, elapsedMs: steps[steps.length - 1]?.elapsedMs });
      return undefined;
    }
  }

  const app = createAppEngine();
  const unsubscribes: Array<() => void> = [];

  await step('compose', async () => 'ok');
  await step('initialize', () =>
    app.adapter.initialize({ dataDir, downloadsDir }),
  );
  // initialize() resolves to void; gate on the recorded step outcome.
  const started = steps[steps.length - 1]?.ok === true;
  if (started) {
    await step('start', () => app.adapter.start());
    await step('select', async () => {
      const adapter = await app.engineManager.select();
      if (adapter !== app.adapter) {
        throw new Error('select() returned a different adapter');
      }
      return 'ok';
    });
    await step('bridge-start', async () => {
      for (const type of BRIDGE_EVENT_TYPES) {
        unsubscribes.push(
          app.eventBus.subscribe(type, (event: EventEnvelope) => {
            events.push({ type: event.type, at: event.timestamp, payload: event.payload });
          }),
        );
      }
      app.eventBridge.start();
      return 'ok';
    });
    const request: AddTorrentRequest = {
      uri: SMOKE_MAGNET,
      name: SMOKE_TORRENT_NAME,
      savePath: downloadsDir,
      options: { seedRatio: 1, sequential: false, initialSeeding: true },
    };
    const infoHash = await step('add', () => app.adapter.addTorrent(request));
    if (infoHash !== undefined) {
      report.infoHash = infoHash;
    }

    // --- load window: keep the engine running, journal the torrent -------
    const windowStartedAt = Date.now();
    await step('load-window', async () => {
      // Sample outcomes are gated, not merely journaled: a rejected status
      // request or an error-state torrent must fail the window instead of
      // passing silently (CodeRabbit PR #28). The best-effort stop afterwards
      // still runs, because step() records the failure and the smoke continues.
      let okSamples = 0;
      let errorStateSamples = 0;
      let sampleErrors = 0;
      for (;;) {
        const elapsedMs = Date.now() - windowStartedAt;
        if (elapsedMs >= durationMs) {
          if (sampleErrors > 0 || errorStateSamples > 0 || okSamples === 0) {
            throw new Error(
              `load-window had failing samples ` +
                `(ok=${okSamples}, errorState=${errorStateSamples}, errors=${sampleErrors})`,
            );
          }
          return `duration=${Math.round(elapsedMs / 1000)}s events=${events.length} samples=${okSamples}`;
        }
        await sleep(Math.min(30_000, durationMs - elapsedMs));
        const hash = infoHash ?? SMOKE_INFO_HASH;
        try {
          const status = await app.adapter.getTorrentStatus(hash);
          if (status.state === 'error') {
            errorStateSamples += 1;
          } else {
            okSamples += 1;
          }
          log({
            phase: 'load-sample',
            elapsedMs: Date.now() - windowStartedAt,
            state: status.state,
            progress: status.progress,
            downloadRateBps: status.downloadRateBps,
            totalSizeBytes: status.totalSizeBytes,
          });
        } catch (err) {
          sampleErrors += 1;
          log({
            phase: 'load-sample-error',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });
  }

  await step('stop', async () => {
    if (!started) {
      throw new Error('engine never started; nothing to stop');
    }
    await app.adapter.stop();
    return 'ok';
  });
  await step('post-stop-status', async () => {
    const status = await app.adapter.getEngineStatus();
    if (status.state !== 'stopped') {
      throw new Error(`engine state is '${status.state}' (expected stopped)`);
    }
    return 'ok';
  });
  if (started) {
    await step('bridge-stop', async () => {
      app.eventBridge.stop();
      for (const unsubscribe of unsubscribes) unsubscribe();
      return 'ok';
    });
  }

  report.ok = steps.length > 0 && steps.every((s) => s.ok);
  if (!report.ok) {
    report.error = steps
      .filter((s) => !s.ok)
      .map((s) => `${s.step}: ${s.detail}`)
      .join('; ');
  }
  log({ phase: 'report', kind: report.kind, ok: report.ok, steps, error: report.error });
  return report;
}