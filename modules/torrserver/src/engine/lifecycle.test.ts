import { describe, expect, it } from 'vitest';
import {
  ManagedLocalEngine,
  type EngineLauncher,
  type EngineProcessHandle,
  type LaunchSpec,
} from './lifecycle.js';
import type { HttpTransport, TransportResponse } from '../transport.js';
import { TorrServerError } from '../errors.js';
import type { PortAvailability } from './port.js';

// ---------- test doubles ----------

interface VirtualClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

function virtualClock(): VirtualClock {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      // Yield so queued microtasks (restart chains, health polls) interleave.
      await Promise.resolve();
      t += Math.max(0, ms);
    },
  };
}

class FakeProcess implements EngineProcessHandle {
  exited = false;
  exitCode: number | null = null;
  readonly signals: Array<'SIGTERM' | 'SIGKILL'> = [];
  /** Whether SIGTERM makes the process exit (graceful shutdown). */
  termExits = true;
  readonly listeners: Array<(code: number | null) => void> = [];

  onExit(cb: (code: number | null) => void): void {
    this.listeners.push(cb);
  }

  kill(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.signals.push(signal);
    if (signal === 'SIGKILL' || this.termExits) {
      this.#exit(signal === 'SIGKILL' ? null : 0);
    }
  }

  /** Simulates a crash (or any unexpected exit) from the process side. */
  crash(code = 1): void {
    this.#exit(code);
  }

  #exit(code: number | null): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.exitCode = code;
    for (const cb of this.listeners) {
      cb(code);
    }
  }
}

class FakeLauncher implements EngineLauncher {
  readonly specs: LaunchSpec[] = [];
  readonly processes: FakeProcess[] = [];
  nextTermExits = true;

  async launch(spec: LaunchSpec): Promise<EngineProcessHandle> {
    this.specs.push(spec);
    const proc = new FakeProcess();
    proc.termExits = this.nextTermExits;
    this.processes.push(proc);
    return proc;
  }
}

function availability(taken: number[] = []): PortAvailability {
  const takenSet = new Set(taken);
  return {
    async isAvailable(port: number): Promise<boolean> {
      return !takenSet.has(port);
    },
  };
}

/** Fake /echo transport: healthy while `up` is true. */
function fakeTransport(): HttpTransport & { down: boolean } {
  const transport = {
    down: false,
    async request(): Promise<TransportResponse> {
      if (transport.down) {
        throw new TorrServerError('NETWORK', 'connection refused');
      }
      return { status: 200, body: '3.20', headers: {} };
    },
  };
  return transport;
}

async function waitFor(
  clock: VirtualClock,
  cond: () => Promise<boolean> | boolean,
  ticks = 200,
): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    if (await cond()) {
      return;
    }
    await clock.sleep(10);
  }
  throw new Error('condition not met in time');
}

function makeEngine(opts: {
  launcher?: FakeLauncher;
  transport?: HttpTransport & { down: boolean };
  clock?: VirtualClock;
  taken?: number[];
  probeExisting?: () => Promise<{ port: number; version: string } | null>;
  restartDelaysMs?: readonly number[];
  healthTimeoutMs?: number;
  stopGraceMs?: number;
} = {}) {
  const clock = opts.clock ?? virtualClock();
  const launcher = opts.launcher ?? new FakeLauncher();
  const transport = opts.transport ?? fakeTransport();
  const engine = new ManagedLocalEngine({
    launcher,
    availability: availability(opts.taken ?? []),
    transport,
    clock,
    probeExisting: opts.probeExisting,
    restartDelaysMs: opts.restartDelaysMs,
    healthTimeoutMs: opts.healthTimeoutMs,
    stopGraceMs: opts.stopGraceMs,
  });
  return { engine, launcher, transport, clock };
}

// ---------- tests ----------

describe('ManagedLocalEngine', () => {
  it('validates constructor arguments', () => {
    expect(
      () =>
        new ManagedLocalEngine({
          launcher: null as unknown as EngineLauncher,
          availability: availability(),
          transport: fakeTransport(),
        }),
    ).toThrow(TorrServerError);
    expect(
      () =>
        new ManagedLocalEngine({
          launcher: new FakeLauncher(),
          availability: null as unknown as PortAvailability,
          transport: fakeTransport(),
        }),
    ).toThrow(TorrServerError);
    expect(
      () =>
        new ManagedLocalEngine({
          launcher: new FakeLauncher(),
          availability: availability(),
          transport: null as unknown as HttpTransport,
        }),
    ).toThrow(TorrServerError);
  });

  it('start launches on 8090 loopback-only and reaches running after /echo health', async () => {
    const { engine, launcher } = makeEngine();
    const status = await engine.start({ dataDir: '/tmp/omp-ts' });
    expect(status.state).toBe('running');
    expect(status.port).toBe(8090);
    expect(status.version).toBe('3.20');
    expect(status.baseUrl).toBe('http://127.0.0.1:8090');
    expect(status.managed).toBe(true);
    expect(launcher.specs).toHaveLength(1);
    expect(launcher.specs[0]).toEqual({
      bindHost: '127.0.0.1',
      port: 8090,
      dataDir: '/tmp/omp-ts',
    });
    expect((await engine.status()).state).toBe('running');
  });

  it('start is idempotent while running or starting', async () => {
    const { engine, launcher } = makeEngine();
    await engine.start({ dataDir: '/tmp/omp-ts' });
    const again = await engine.start({ dataDir: '/tmp/omp-ts' });
    expect(again.state).toBe('running');
    expect(launcher.specs).toHaveLength(1);
  });

  it('waits for /echo before reporting running (health poll)', async () => {
    const transport = fakeTransport();
    transport.down = true;
    const { engine, clock } = makeEngine({ transport });
    const starting = engine.start({ dataDir: '/tmp/omp-ts' });
    await waitFor(clock, async () => (await engine.status()).state === 'starting');
    // Engine is still starting: the process is up but /echo refuses.
    expect((await engine.status()).state).toBe('starting');
    transport.down = false;
    const status = await starting;
    expect(status.state).toBe('running');
    expect(status.version).toBe('3.20');
  });

  it('health timeout marks the engine failed and kills the process', async () => {
    const transport = fakeTransport();
    transport.down = true;
    const { engine, launcher } = makeEngine({
      transport,
      healthTimeoutMs: 5000,
    });
    const status = await engine.start({ dataDir: '/tmp/omp-ts' });
    expect(status.state).toBe('failed');
    expect(status.error).toMatch(/health|echo|timeout/i);
    expect(launcher.processes[0]?.signals).toContain('SIGTERM');
  });

  it('reuses an existing loopback instance instead of launching a second one', async () => {
    let probed = 0;
    const { engine, launcher } = makeEngine({
      probeExisting: async () => {
        probed += 1;
        return { port: 8090, version: '3.20' };
      },
    });
    const status = await engine.start({ dataDir: '/tmp/omp-ts' });
    expect(probed).toBe(1);
    expect(launcher.specs).toHaveLength(0);
    expect(status.state).toBe('running');
    expect(status.managed).toBe(false);
    expect(status.port).toBe(8090);
    expect(status.baseUrl).toBe('http://127.0.0.1:8090');
  });

  it('crash while running triggers a bounded backoff restart', async () => {
    const { engine, launcher, clock } = makeEngine({
      restartDelaysMs: [500, 1000],
    });
    await engine.start({ dataDir: '/tmp/omp-ts' });
    expect(launcher.specs).toHaveLength(1);

    launcher.processes[0]!.crash(1);
    await waitFor(clock, async () => {
      const s = await engine.status();
      return s.state === 'running' && launcher.specs.length === 2;
    });
    // Restart reuses the crashed port as preferred.
    expect(launcher.specs[1]?.port).toBe(8090);

    launcher.processes[1]!.crash(1);
    await waitFor(clock, async () => {
      const s = await engine.status();
      return s.state === 'running' && launcher.specs.length === 3;
    });

    // Backoff budget exhausted (2 delays) -> the next crash is final.
    launcher.processes[2]!.crash(1);
    await waitFor(clock, async () => (await engine.status()).state === 'failed');
    expect(launcher.specs).toHaveLength(3);
  });

  it('stop waits for graceful exit (SIGTERM only)', async () => {
    const { engine, launcher } = makeEngine();
    await engine.start({ dataDir: '/tmp/omp-ts' });
    await engine.stop();
    expect(launcher.processes[0]!.signals).toEqual(['SIGTERM']);
    expect(launcher.processes[0]!.exited).toBe(true);
    expect((await engine.status()).state).toBe('stopped');
  });

  it('stop escalates to SIGKILL when the process ignores SIGTERM', async () => {
    const { engine, launcher } = makeEngine({ stopGraceMs: 3000 });
    await engine.start({ dataDir: '/tmp/omp-ts' });
    launcher.processes[0]!.termExits = false;
    await engine.stop();
    expect(launcher.processes[0]!.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect((await engine.status()).state).toBe('stopped');
  });

  it('stop is idempotent and safe when stopped', async () => {
    const { engine } = makeEngine();
    await engine.stop();
    await engine.stop();
    expect((await engine.status()).state).toBe('stopped');
  });

  it('start after stop launches a fresh process', async () => {
    const { engine, launcher } = makeEngine();
    await engine.start({ dataDir: '/tmp/omp-ts' });
    await engine.stop();
    const status = await engine.start({ dataDir: '/tmp/omp-ts' });
    expect(status.state).toBe('running');
    expect(launcher.specs).toHaveLength(2);
  });

  it('pickPort exposes the shared bind-check logic', async () => {
    const { engine } = makeEngine({ taken: [8090] });
    expect(await engine.pickPort()).toBe(8091);
    expect(await engine.pickPort(8095)).toBe(8095);
  });

  it('ensureHealthy pings /echo while running and refuses otherwise', async () => {
    const { engine } = makeEngine();
    await expect(engine.ensureHealthy()).rejects.toThrow(TorrServerError);
    await engine.start({ dataDir: '/tmp/omp-ts' });
    const healthy = await engine.ensureHealthy();
    expect(healthy).toEqual({ version: '3.20', baseUrl: 'http://127.0.0.1:8090' });
  });
});
