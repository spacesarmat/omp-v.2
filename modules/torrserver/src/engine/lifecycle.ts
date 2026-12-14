import { NOOP_LOGGER, type Logger } from '@omp/diagnostics';
import { TorrServerApiClient } from '../client.js';
import { TorrServerError } from '../errors.js';
import type { HttpTransport } from '../transport.js';
import {
  ENGINE_BIND_HOST,
  pickFreePort,
  type PortAvailability,
} from './port.js';

/**
 * Managed local engine lifecycle (plan task 1.6).
 *
 * Spec (TorrServer Integration, «локальный экземпляр», форма B):
 * - binds 127.0.0.1 ONLY, port 8090 with fallback 8091..8100 (port.ts);
 * - health is `GET /echo` + version; restart with backoff on crash;
 * - a second instance is NEVER launched while one already answers on
 *   loopback — the existing instance is adopted (managed = false);
 * - stop() is graceful (SIGTERM) and escalates to SIGKILL after a timeout;
 * - the actual platform process (Tauri sidecar, Android/iOS launcher per the
 *   chosen form) is injected via EngineLauncher; this module stays
 *   platform-free and unit-testable.
 */

export type LocalEngineState = 'stopped' | 'starting' | 'running' | 'failed';

export interface LocalEngineStatus {
  state: LocalEngineState;
  /** True when THIS engine instance owns the process (not an adopted one). */
  managed: boolean;
  port?: number;
  version?: string;
  baseUrl?: string;
  /** Failure reason when state === 'failed'. Never embeds upstream bodies. */
  error?: string;
}

/** Arguments handed to the platform launcher; the process must bind these. */
export interface LaunchSpec {
  bindHost: string;
  port: number;
  dataDir: string;
}

export interface EngineProcessHandle {
  onExit(cb: (code: number | null) => void): void;
  kill(signal: 'SIGTERM' | 'SIGKILL'): void;
}

export interface EngineLauncher {
  launch(spec: LaunchSpec): Promise<EngineProcessHandle>;
}

/** Result of scanning loopback for an already-running instance. */
export interface LoopbackInstanceFound {
  port: number;
  version: string;
}

export interface LocalEngineOptions {
  launcher: EngineLauncher;
  availability: PortAvailability;
  /** Transport used for /echo health checks and ensureHealthy(). */
  transport: HttpTransport;
  /**
   * Optional loopback scan performed before every start(): when it finds a
   * TorrServer answering on 127.0.0.1:8090..8100, that instance is adopted
   * instead of launching a second one. Apps compose this from
   * HttpCandidateProber over the discovery loopback range.
   */
  probeExisting?: () => Promise<LoopbackInstanceFound | null>;
  /** Injected clock for deterministic tests; default real time. */
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  /** Max wait for /echo after launch; default 15000 ms. */
  healthTimeoutMs?: number;
  /** Interval between /echo polls; default 500 ms. */
  healthRetryMs?: number;
  /** Grace period before SIGKILL in stop(); default 5000 ms. */
  stopGraceMs?: number;
  /**
   * Backoff budget for crash restarts. The engine restarts once per delay;
   * after the last one a crash is final (state = failed). Default
   * [500, 1000, 3000] (3 restarts).
   */
  restartDelaysMs?: readonly number[];
  logger?: Logger;
}

/** Public contract from the plan (task 1.6). */
export interface LocalEngine {
  status(): Promise<LocalEngineStatus>;
  start(opts: { dataDir: string; port?: number }): Promise<LocalEngineStatus>;
  stop(): Promise<void>;
  pickPort(preferred?: number): Promise<number>;
  ensureHealthy(): Promise<{ version: string; baseUrl: string }>;
}

const DEFAULT_RESTART_DELAYS_MS: readonly number[] = [500, 1000, 3000];

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ManagedLocalEngine implements LocalEngine {
  readonly #launcher: EngineLauncher;
  readonly #availability: PortAvailability;
  readonly #transport: HttpTransport;
  readonly #probeExisting?: () => Promise<LoopbackInstanceFound | null>;
  readonly #clock: { now(): number; sleep(ms: number): Promise<void> };
  readonly #healthTimeoutMs: number;
  readonly #healthRetryMs: number;
  readonly #stopGraceMs: number;
  readonly #restartDelaysMs: readonly number[];
  readonly #logger: Logger;

  #state: LocalEngineState = 'stopped';
  #managed = false;
  #port?: number;
  #version?: string;
  #baseUrl?: string;
  #error?: string;
  #dataDir?: string;
  #lastPort?: number;
  #handle?: EngineProcessHandle;
  #exited = true;
  #stopping = false;
  #restartCount = 0;

  constructor(opts: LocalEngineOptions) {
    if (opts?.launcher === null || opts?.launcher === undefined || typeof opts.launcher.launch !== 'function') {
      throw new TorrServerError('BAD_REQUEST', 'an EngineLauncher is required');
    }
    if (opts?.availability === null || opts?.availability === undefined || typeof opts.availability.isAvailable !== 'function') {
      throw new TorrServerError('BAD_REQUEST', 'a PortAvailability is required');
    }
    if (opts?.transport === null || opts?.transport === undefined || typeof opts.transport.request !== 'function') {
      throw new TorrServerError('BAD_REQUEST', 'an HttpTransport is required');
    }
    this.#launcher = opts.launcher;
    this.#availability = opts.availability;
    this.#transport = opts.transport;
    this.#probeExisting = opts.probeExisting;
    this.#clock = opts.clock ?? {
      now: () => Date.now(),
      sleep: (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
    this.#healthTimeoutMs = opts.healthTimeoutMs ?? 15000;
    this.#healthRetryMs = opts.healthRetryMs ?? 500;
    this.#stopGraceMs = opts.stopGraceMs ?? 5000;
    this.#restartDelaysMs = opts.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
    this.#logger = opts.logger ?? NOOP_LOGGER;
  }

  async status(): Promise<LocalEngineStatus> {
    return this.#snapshot();
  }

  async pickPort(preferred?: number): Promise<number> {
    return pickFreePort(this.#availability, preferred);
  }

  async start(opts: { dataDir: string; port?: number }): Promise<LocalEngineStatus> {
    if (typeof opts?.dataDir !== 'string' || opts.dataDir.trim() === '') {
      throw new TorrServerError('BAD_REQUEST', 'dataDir is required to start the local engine');
    }
    if (this.#state === 'starting' || this.#state === 'running') {
      return this.#snapshot(); // idempotent
    }
    if (this.#probeExisting !== undefined) {
      const found = await this.#probeExisting();
      if (found !== null) {
        // Adopt the existing loopback instance; never launch a second one.
        this.#managed = false;
        this.#port = found.port;
        this.#version = found.version;
        this.#baseUrl = `http://${ENGINE_BIND_HOST}:${found.port}`;
        this.#setState('running');
        return this.#snapshot();
      }
    }
    this.#dataDir = opts.dataDir;
    this.#restartCount = 0;
    try {
      await this.#launchAndHealth(opts.dataDir, opts.port);
    } catch {
      // #launchAndHealth already recorded the failure reason.
    }
    return this.#snapshot();
  }

  async stop(): Promise<void> {
    if (this.#state === 'stopped') {
      return; // idempotent
    }
    this.#stopping = true;
    const handle = this.#handle;
    if (handle !== undefined && !this.#exited) {
      handle.kill('SIGTERM');
      const deadline = this.#clock.now() + this.#stopGraceMs;
      while (!this.#exited && this.#clock.now() < deadline) {
        await this.#clock.sleep(50);
      }
      if (!this.#exited) {
        this.#logger.warn('torrserver.engine', 'process ignored SIGTERM, escalating to SIGKILL');
        handle.kill('SIGKILL');
      }
    }
    this.#handle = undefined;
    this.#managed = false;
    this.#version = undefined;
    this.#setState('stopped');
    this.#stopping = false;
  }

  async ensureHealthy(): Promise<{ version: string; baseUrl: string }> {
    if (this.#state !== 'running' || this.#baseUrl === undefined) {
      throw new TorrServerError(
        'BAD_REQUEST',
        'the local TorrServer engine is not running',
      );
    }
    const client = new TorrServerApiClient({
      transport: this.#transport,
      baseUrl: this.#baseUrl,
      maxRetries: 0,
    });
    const status = await client.ping();
    this.#version = status.version;
    return { version: status.version, baseUrl: this.#baseUrl };
  }

  // ---------- internals ----------

  #snapshot(): LocalEngineStatus {
    const snap: LocalEngineStatus = { state: this.#state, managed: this.#managed };
    if (this.#port !== undefined) {
      snap.port = this.#port;
    }
    if (this.#version !== undefined) {
      snap.version = this.#version;
    }
    if (this.#baseUrl !== undefined) {
      snap.baseUrl = this.#baseUrl;
    }
    if (this.#error !== undefined) {
      snap.error = this.#error;
    }
    return snap;
  }

  #setState(state: LocalEngineState, error?: string): void {
    this.#state = state;
    this.#error = error;
  }

  async #launchAndHealth(dataDir: string, preferredPort?: number): Promise<void> {
    this.#setState('starting');
    let port: number;
    try {
      port = await pickFreePort(this.#availability, preferredPort ?? this.#lastPort);
    } catch (err) {
      this.#setState('failed', messageOf(err));
      throw err;
    }
    this.#lastPort = port;
    this.#port = port;

    let handle: EngineProcessHandle;
    try {
      handle = await this.#launcher.launch({
        bindHost: ENGINE_BIND_HOST,
        port,
        dataDir,
      });
    } catch (err) {
      this.#setState('failed', `local TorrServer engine failed to launch: ${messageOf(err)}`);
      throw err;
    }
    this.#handle = handle;
    this.#exited = false;
    handle.onExit((code) => this.#onProcessExit(code));

    try {
      const version = await this.#waitHealthy(port);
      this.#version = version;
      this.#baseUrl = `http://${ENGINE_BIND_HOST}:${port}`;
      this.#managed = true;
      this.#setState('running');
    } catch (err) {
      await this.#killBestEffort(handle);
      this.#setState(
        'failed',
        `local TorrServer engine failed health check (/echo): ${messageOf(err)}`,
      );
      throw err;
    }
  }

  async #waitHealthy(port: number): Promise<string> {
    const client = new TorrServerApiClient({
      transport: this.#transport,
      baseUrl: `http://${ENGINE_BIND_HOST}:${port}`,
      maxRetries: 0,
    });
    const deadline = this.#clock.now() + this.#healthTimeoutMs;
    for (;;) {
      try {
        const status = await client.ping();
        return status.version;
      } catch (err) {
        if (this.#clock.now() >= deadline) {
          throw err;
        }
        await this.#clock.sleep(this.#healthRetryMs);
      }
    }
  }

  #onProcessExit(code: number | null): void {
    this.#exited = true;
    this.#handle = undefined;
    if (this.#stopping) {
      return; // expected exit during stop()
    }
    if (this.#state !== 'running') {
      this.#setState(
        'failed',
        `local TorrServer engine exited during startup (code ${String(code)})`,
      );
      return;
    }
    void this.#restartAfterCrash();
  }

  async #restartAfterCrash(): Promise<void> {
    const delay = this.#restartDelaysMs[this.#restartCount];
    if (delay === undefined || this.#dataDir === undefined) {
      this.#setState(
        'failed',
        `local TorrServer engine crashed repeatedly; gave up after ${String(this.#restartCount)} restart(s)`,
      );
      return;
    }
    this.#restartCount += 1;
    this.#logger.warn('torrserver.engine', 'engine crashed, restarting with backoff', {
      restart: this.#restartCount,
      delayMs: delay,
    });
    await this.#clock.sleep(delay);
    if (this.#stopping || this.#state === 'stopped') {
      return;
    }
    try {
      await this.#launchAndHealth(this.#dataDir);
    } catch {
      // #launchAndHealth recorded the failure reason.
    }
  }

  async #killBestEffort(handle: EngineProcessHandle): Promise<void> {
    try {
      handle.kill('SIGTERM');
    } catch {
      // best effort; nothing else we can do here
    }
  }
}
