import { NOOP_LOGGER, type Logger } from '@omp/diagnostics';
import { TorrServerError } from '../errors.js';
import { isLoopbackHost, normalizeBaseUrl, parseBaseUrl } from '../url.js';

/**
 * TorrServer source storage (plan task 1.4).
 *
 * Device-local records of TorrServer instances (plan: `torrserverSources`
 * IndexedDB store). Persistence and the secret store are injected:
 * - `SourcePersistence` is backed by IndexedDB on clients (plan 2 wires it);
 * - `SecretStore` is the platform OS secret store (Keychain/Keystore/DPAPI)
 *   implemented per platform in `apps/*`.
 *
 * Security rules (TorrServer Integration spec, "Безопасность"):
 * - the Basic-auth PASSWORD is never written to persistence and never logged;
 *   only `basicUser` + an opaque `secretRef` live in the record;
 * - credentials may only be stored for https sources or loopback http
 *   (same posture as the transport policy from task 1.1);
 * - removing a source removes its secret.
 */

export type TorrServerSourceKind = 'local' | 'lan' | 'cloud';
export type TorrServerDiscoveryKind = 'manual' | 'mdns' | 'loopback';

/** One TorrServer instance known to this device (device-local, never synced). */
export interface TorrServerSource {
  sourceId: string;
  kind: TorrServerSourceKind;
  instanceName: string;
  /** Normalized base URL, no trailing slash, default port applied. */
  baseUrl: string;
  discovery: TorrServerDiscoveryKind;
  version?: string;
  /** Basic-auth username. The password lives in the SecretStore only. */
  basicUser?: string;
  /** Opaque reference into the SecretStore; never the secret itself. */
  secretRef?: string;
  /** Confirmed self-signed TLS fingerprint (explicit user confirmation). */
  tlsFingerprint?: string;
  /** Epoch ms; refreshed whenever the instance is seen or re-added. */
  lastSeenAt: number;
  label?: string;
}

/**
 * Chromium 53 runtime gaps in this module (live TV findings, ADR-033 slice
 * task 5): structuredClone is Chrome 98+ and crypto.randomUUID is Chrome
 * 92+, both absent on webOS 4.0. TorrServerSource is a flat record
 * of primitives, so a shallow copy IS a full clone; source ids only need
 * uniqueness within one device's source list.
 */
export function cloneSource(record: TorrServerSource): TorrServerSource {
  return Object.assign({}, record);
}

export function fallbackSourceId(): string {
  return (
    'src-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  );
}

/** Platform OS secret store (Keychain/Keystore/DPAPI/...); see apps/* tasks. */
export interface SecretStore {
  put(ref: string, secret: string): Promise<void>;
  get(ref: string): Promise<string | undefined>;
  delete(ref: string): Promise<void>;
}

/** Record persistence (IndexedDB on clients; in-memory fakes in tests). */
export interface SourcePersistence {
  getAll(): Promise<TorrServerSource[]>;
  put(record: TorrServerSource): Promise<void>;
  delete(sourceId: string): Promise<void>;
}

/** A discovery candidate (mDNS/loopback); task 1.5 adapts DiscoveredInstance. */
export interface SourceCandidateInput {
  instanceName: string;
  host: string;
  port: number;
  https: boolean;
  version?: string;
  discovery: 'mdns' | 'loopback';
}

export interface AddManualSourceInput {
  baseUrl: string;
  instanceName?: string;
  label?: string;
  /** Derived when omitted: loopback -> 'local', otherwise 'lan'. */
  kind?: TorrServerSourceKind;
  basicUser?: string;
  password?: string;
  tlsFingerprint?: string;
  version?: string;
}

/** Edit one stored source (parsers+billing task, mobile spec §5.4): only the
 * fields present are changed, except that a base-URL change additionally
 * promotes the record to manual configuration and, on an origin change,
 * clears credentials/fingerprint (see `renameSource`). */
export interface RenameSourceInput {
  instanceName?: string;
  baseUrl?: string;
}

export interface TorrServerSourceStoreOptions {
  persistence: SourcePersistence;
  secrets: SecretStore;
  logger?: Logger;
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
  /** Source id generator; injectable for deterministic tests. */
  newSourceId?: () => string;
}

const SCOPE = 'torrserver.sources';

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

function bracketHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function addressKey(host: string, port: number): string {
  return `${bareHost(host)}:${port}`;
}

function portFromUrl(url: URL): number {
  if (url.port !== '') {
    return Number(url.port);
  }
  return url.protocol === 'https:' ? 443 : 80;
}

/** Canonical (host, port) address of a stored source (dedup key). */
function addressOf(source: TorrServerSource): string {
  const url = new URL(source.baseUrl);
  return addressKey(url.hostname, portFromUrl(url));
}

function assertCredentialsAllowed(baseUrl: URL): void {
  if (baseUrl.protocol === 'http:' && !isLoopbackHost(baseUrl.hostname)) {
    throw new TorrServerError(
      'BAD_REQUEST',
      'credentials may only be stored for https sources or loopback http',
    );
  }
}

/**
 * TorrServer instance storage with (host, port) deduplication.
 *
 * Merge rules:
 * - discovered candidates dedupe against existing sources by (host, port)
 *   and refresh `lastSeenAt` (+ `version` when announced);
 * - a MANUAL source is never overwritten by a discovered candidate: only
 *   `lastSeenAt`/`version` are refreshed;
 * - re-adding a manual source for a known address touches it and may
 *   replace credentials (the old secret is deleted after the new one is
 *   stored);
 * - a manual add for an address already known from discovery promotes the
 *   record to `discovery: 'manual'` (explicit user action wins).
 */
export class TorrServerSourceStore {
  readonly #persistence: SourcePersistence;
  readonly #secrets: SecretStore;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #newSourceId: () => string;

  constructor(opts: TorrServerSourceStoreOptions) {
    this.#persistence = opts.persistence;
    this.#secrets = opts.secrets;
    this.#logger = opts.logger ?? NOOP_LOGGER;
    this.#now = opts.now ?? Date.now;
    this.#newSourceId = opts.newSourceId ?? fallbackSourceId;
  }

  async list(): Promise<TorrServerSource[]> {
    const all = await this.#persistence.getAll();
    return all.map((source) => cloneSource(source));
  }

  async get(sourceId: string): Promise<TorrServerSource | undefined> {
    const all = await this.#persistence.getAll();
    const found = all.find((source) => source.sourceId === sourceId);
    return found === undefined ? undefined : cloneSource(found);
  }

  async addManual(input: AddManualSourceInput): Promise<TorrServerSource> {
    const url = parseBaseUrl(input.baseUrl);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const key = addressKey(url.hostname, portFromUrl(url));
    const now = this.#now();

    const all = await this.#persistence.getAll();
    const existing = all.find((source) => addressOf(source) === key);

    if (existing === undefined) {
      const record: TorrServerSource = {
        sourceId: this.#newSourceId(),
        kind: input.kind ?? (isLoopbackHost(url.hostname) ? 'local' : 'lan'),
        instanceName: input.instanceName ?? url.hostname,
        baseUrl,
        discovery: 'manual',
        lastSeenAt: now,
      };
      if (input.label !== undefined) {
        record.label = input.label;
      }
      if (input.version !== undefined) {
        record.version = input.version;
      }
      if (input.tlsFingerprint !== undefined) {
        record.tlsFingerprint = input.tlsFingerprint;
      }
      await this.#applyCredentials(record, input, url);
      await this.#persistence.put(record);
      this.#logger.info(SCOPE, 'source added', {
        sourceId: record.sourceId,
        host: bareHost(url.hostname),
        port: portFromUrl(url),
        kind: record.kind,
        discovery: record.discovery,
      });
      return cloneSource(record);
    }

    const record = cloneSource(existing);
    if (existing.discovery !== 'manual') {
      // Explicit manual add wins over a discovered record at the same address.
      record.discovery = 'manual';
      if (input.instanceName !== undefined) {
        record.instanceName = input.instanceName;
      }
    } else {
      // Idempotent re-add: touch, optionally update profile fields.
      if (input.instanceName !== undefined) {
        record.instanceName = input.instanceName;
      }
    }
    if (input.label !== undefined) {
      record.label = input.label;
    }
    if (input.kind !== undefined) {
      record.kind = input.kind;
    }
    if (input.version !== undefined) {
      record.version = input.version;
    }
    if (input.tlsFingerprint !== undefined) {
      record.tlsFingerprint = input.tlsFingerprint;
    }
    if (input.password !== undefined || input.basicUser !== undefined) {
      await this.#applyCredentials(record, input, url);
    }
    record.lastSeenAt = now;
    await this.#persistence.put(record);
    this.#logger.info(SCOPE, 'source updated', {
      sourceId: record.sourceId,
      host: bareHost(url.hostname),
      port: portFromUrl(url),
      kind: record.kind,
      discovery: record.discovery,
    });
    return cloneSource(record);
  }

  async upsertDiscovered(candidate: SourceCandidateInput): Promise<TorrServerSource> {
    if (
      !Number.isInteger(candidate.port) ||
      candidate.port < 1 ||
      candidate.port > 65535
    ) {
      throw new TorrServerError('BAD_REQUEST', 'discovered candidate has an invalid port');
    }
    if (candidate.host.trim() === '') {
      throw new TorrServerError('BAD_REQUEST', 'discovered candidate has an empty host');
    }
    const host = bareHost(candidate.host);
    const scheme = candidate.https ? 'https' : 'http';
    const baseUrl = normalizeBaseUrl(`${scheme}://${bracketHost(host)}:${candidate.port}`);
    const key = addressKey(host, candidate.port);
    const now = this.#now();

    const all = await this.#persistence.getAll();
    const existing = all.find((source) => addressOf(source) === key);

    if (existing !== undefined) {
      const record = cloneSource(existing);
      // Manual sources keep discovery/credentials/labels; only freshness and
      // the announced version are refreshed (plan task 1.4).
      if (candidate.version !== undefined) {
        record.version = candidate.version;
      }
      record.lastSeenAt = now;
      await this.#persistence.put(record);
      this.#logger.info(SCOPE, 'source seen', {
        sourceId: record.sourceId,
        host,
        port: candidate.port,
        discovery: record.discovery,
      });
      return cloneSource(record);
    }

    const record: TorrServerSource = {
      sourceId: this.#newSourceId(),
      kind:
        candidate.discovery === 'loopback' || isLoopbackHost(host) ? 'local' : 'lan',
      instanceName: candidate.instanceName,
      baseUrl,
      discovery: candidate.discovery,
      lastSeenAt: now,
    };
    if (candidate.version !== undefined) {
      record.version = candidate.version;
    }
    await this.#persistence.put(record);
    this.#logger.info(SCOPE, 'source discovered', {
      sourceId: record.sourceId,
      host,
      port: candidate.port,
      kind: record.kind,
      discovery: record.discovery,
    });
    return cloneSource(record);
  }

  /**
   * Edits one stored source: renames it (instanceName) and/or repoints it at
   * a new base URL. Only the fields present in `input` change, EXCEPT that a
   * base-URL change also protects/neutralizes the record (explicit user
   * configuration, Greptile/CodeRabbit PR #86):
   * - an address change (normalized host:port differs) promotes the record to
   *   `discovery: 'manual'` — discovery TTL pruning never deletes an
   *   explicitly configured source, even if the new address is reachable but
   *   not announced (probes report reachability without refreshing
   *   `lastSeenAt`) — and recomputes the derived `kind` (loopback -> 'local',
   *   otherwise 'lan', same derivation as `addManual`; an explicit 'cloud'
   *   kind is preserved);
   * - an ORIGIN change (scheme/host/port) clears stored credentials and the
   *   TLS fingerprint from the record — credentials are scoped to the source
   *   origin, so they must never follow a source to a new host (re-enter them
   *   via addManual if needed). The old SecretStore entry is deliberately NOT
   *   deleted here (Greptile PR #86): the record write cannot be confirmed —
   *   mobile persistence is a synchronous StorageLike contract over
   *   fire-and-forget disk writes (apps/mobile/src/data/app-storage.ts), so
   *   `put` can resolve while the write silently fails, leaving the OLD
   *   record saved with its secretRef; deleting the secret then erases the
   *   credential of a source that is still stored (broken auth after
   *   relaunch). Trade-off: the orphaned entry stays in the OS secret store
   *   until a secret-GC follow-up removes it (it is unreferenced —
   *   getCredentials never reaches it). Name-only and same-origin edits
   *   preserve credentials untouched.
   * `baseUrl` goes through the same validation/normalization as an add
   * (parseBaseUrl -> TorrServerUrlError on invalid input, nothing persisted)
   * and the same (host, port) deduplication: repointing onto ANOTHER
   * source's address is a BAD_REQUEST (renaming to the source's own current
   * address is allowed). An unknown sourceId is a BAD_REQUEST (unlike the
   * idempotent `remove`); the message never echoes the input (secret
   * hygiene). `lastSeenAt` is touched like every other mutation.
   */
  async renameSource(
    sourceId: string,
    input: RenameSourceInput,
  ): Promise<TorrServerSource> {
    const all = await this.#persistence.getAll();
    const existing = all.find((source) => source.sourceId === sourceId);
    if (existing === undefined) {
      throw new TorrServerError('BAD_REQUEST', 'unknown sourceId');
    }
    let edit: { baseUrl: string; url: URL } | undefined;
    if (input.baseUrl !== undefined) {
      // Validate BEFORE cloning: an invalid URL must not touch persistence.
      const url = parseBaseUrl(input.baseUrl);
      edit = { baseUrl: normalizeBaseUrl(input.baseUrl), url };
      // Same dedup key as addManual: repointing onto another source's
      // (host, port) would leave two records for one address (a later
      // addManual would then merge into the first).
      const key = addressKey(edit.url.hostname, portFromUrl(edit.url));
      const collision = all.find(
        (source) => source.sourceId !== sourceId && addressOf(source) === key,
      );
      if (collision !== undefined) {
        throw new TorrServerError(
          'BAD_REQUEST',
          'address already belongs to another source',
        );
      }
    }
    const record = cloneSource(existing);
    if (input.instanceName !== undefined) {
      record.instanceName = input.instanceName;
    }
    if (edit !== undefined) {
      const oldUrl = new URL(existing.baseUrl);
      const oldKey = addressKey(oldUrl.hostname, portFromUrl(oldUrl));
      const newKey = addressKey(edit.url.hostname, portFromUrl(edit.url));
      // Explicit address change = manual configuration: survives discovery
      // TTL pruning without future announcements (PR #86 threads 6/19).
      if (oldKey !== newKey) {
        record.discovery = 'manual';
        // Recompute the DERIVED local/LAN classification for the new address
        // (same derivation as addManual): an edit crossing the loopback
        // boundary must not keep the old kind (CodeRabbit PR #86). An
        // explicit cloud kind is preserved.
        if (record.kind !== 'cloud') {
          record.kind = isLoopbackHost(edit.url.hostname) ? 'local' : 'lan';
        }
      }
      // Origin change: credentials/fingerprint belong to the OLD origin —
      // drop them so requests can never carry old-origin secrets to the new
      // host (PR #86 security finding). Name-only and same-origin edits
      // keep them.
      const originChanged =
        oldUrl.protocol !== edit.url.protocol ||
        oldUrl.port !== edit.url.port ||
        bareHost(oldUrl.hostname) !== bareHost(edit.url.hostname);
      if (originChanged) {
        delete record.basicUser;
        delete record.secretRef;
        delete record.tlsFingerprint;
      }
      record.baseUrl = edit.baseUrl;
      // Defensive: a record that still carries credentials must satisfy the
      // credential policy for its (possibly new) URL.
      if (record.basicUser !== undefined && record.secretRef !== undefined) {
        assertCredentialsAllowed(edit.url);
      }
    }
    record.lastSeenAt = this.#now();
    await this.#persistence.put(record);
    const url = new URL(record.baseUrl);
    this.#logger.info(SCOPE, 'source edited', {
      sourceId,
      host: bareHost(url.hostname),
      port: portFromUrl(url),
    });
    return cloneSource(record);
  }

  async remove(sourceId: string): Promise<void> {
    const all = await this.#persistence.getAll();
    const existing = all.find((source) => source.sourceId === sourceId);
    if (existing === undefined) {
      return; // idempotent
    }
    if (existing.secretRef !== undefined) {
      await this.#secrets.delete(existing.secretRef);
    }
    await this.#persistence.delete(sourceId);
    this.#logger.info(SCOPE, 'source removed', {
      sourceId,
      host: bareHost(new URL(existing.baseUrl).hostname),
      port: portFromUrl(new URL(existing.baseUrl)),
    });
  }

  /**
   * Reads the credentials for a source from the SecretStore. Never logs the
   * password; returns undefined when the source is unknown, has no stored
   * credentials, or the OS secret store lost the secret.
   */
  async getCredentials(
    sourceId: string,
  ): Promise<{ user: string; password: string } | undefined> {
    const all = await this.#persistence.getAll();
    const existing = all.find((source) => source.sourceId === sourceId);
    if (existing === undefined || existing.secretRef === undefined) {
      return undefined;
    }
    const password = await this.#secrets.get(existing.secretRef);
    if (password === undefined || existing.basicUser === undefined) {
      return undefined;
    }
    this.#logger.debug(SCOPE, 'credentials loaded', { sourceId });
    return { user: existing.basicUser, password };
  }

  /**
   * Validates, stores the password in the SecretStore under a fresh ref, and
   * updates the record. The old secret (if any) is deleted only after the new
   * one is stored, so a crash in between cannot lose the credentials.
   */
  async #applyCredentials(
    record: TorrServerSource,
    input: AddManualSourceInput,
    url: URL,
  ): Promise<void> {
    const user = input.basicUser;
    const password = input.password;
    if ((password === undefined) !== (user === undefined)) {
      throw new TorrServerError(
        'BAD_REQUEST',
        'basicUser and password must be provided together',
      );
    }
    if (password === undefined || user === undefined) {
      return; // no credential change requested
    }
    assertCredentialsAllowed(url);
    const oldRef = record.secretRef;
    // Fresh ref per credential change: removing the old secret must never
    // target the same key as the new one.
    const ref =
      'torrserver-source/' + record.sourceId + '/password/' + fallbackSourceId();
    await this.#secrets.put(ref, password);
    record.basicUser = user;
    record.secretRef = ref;
    if (oldRef !== undefined) {
      await this.#secrets.delete(oldRef);
    }
  }
}