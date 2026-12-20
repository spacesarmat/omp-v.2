/**
 * In-memory sync server simulation for the two-device tests (plan 3, task
 * 3.3; extended by tasks 3.4-3.5 with the entity merge rules and the
 * profile-delete cascade).
 *
 * Implements the subset of the /v1/sync/* contract the client exercises
 * (spec: docs/knowledge/06-Backend/User Data and Sync.md):
 * - account-level monotonic `seq`; the server is the ONLY source of order
 *   (client clocks are informational - spec rule 1);
 * - `opId` idempotence (rule 2): a repeated push of the same opId returns
 *   the stored first result, never a second revision;
 * - `baseSeq` staleness (rule 3): an op whose baseSeq differs from the
 *   current revision seq -> conflict with the server state;
 * - family profile ops are rejected (PROFILE_FAMILY_READONLY): the family
 *   screen is virtual and never stores data («Профили и семейный экран»);
 * - profile name uniqueness (the real backend's case-insensitive check,
 *   sync.go): a non-delete profile op whose name collides with a DIFFERENT
 *   live profile is rejected PROFILE_NAME_TAKEN; the first applied revision
 *   of a profile is stamped with a server-assigned `dataEpoch` (rule 16);
 * - tombstone protection and revival (rules 11-13): a write op against a
 *   current tombstone without `revive: true` -> rejected TOMBSTONED; a
 *   revive op is applied only when its `baseSeq` equals the current
 *   tombstone seq, otherwise rejected STALE_REVIVAL; a revive without
 *   `baseSeq` cannot be bound and is rejected too (rule 11);
 * - torrent add against a LIVE record (rule 7 exception + «Дубликаты
 *   торрентов»): identical synced metadata (title/sizeBytes/category/year)
 *   merges deterministically - no second revision, no duplicate record;
 *   different metadata -> conflict TORRENT_METADATA_MISMATCH with the
 *   server state preserved; the metadataConflict flag is raised ONCE at a
 *   fresh seq (ADR-019 amendment: modelled as a raise revision) and the
 *   conflict response carries the winner's seq;
 * - torrent ackMetadataConflict (ADR-019 amendment): the ack op (intent
 *   update) carries the CONFIRMED metadata with metadataConflict false; it
 *   passes the rule-3 gate and commits as a fresh revision, clearing the
 *   flag (the real backend's ackClears upsert). The client-only
 *   ackMetadataConflict marker is stripped from the committed revision
 *   (the server never persists it). The real backend additionally gates
 *   every torrent op (update intent included) against the CURRENT flag and
 *   raises the divergence conflict without an intent qualifier; this
 *   simulation only gates intent-add ops - the update-intent raise and the
 *   ack flag gate are pinned by the backend tests;
 * - torrentMediaLinks add against a LIVE record (rule 7): an exact
 *   duplicate (all synced link fields equal) is idempotent; changed
 *   synced fields (preferred/fileIndex) on a non-stale add update the
 *   link (new revision, LWW; stale baseSeq -> rule-3 conflict). Committing
 *   preferred=true demotes every OTHER live link of the same media to
 *   preferred=false via new revisions (preferred-by-seq, ADR-019);
 * - profile delete cascade (rule 16): the profile's progress/history logs
 *   are PHYSICALLY PURGED (no tombstones - privacy зачистка); live
 *   watchlist/favorites/ratings/prefs/lists rows get tombstone revisions
 *   marked cascadeDeletedBy; listItems resolve their owning list through
 *   the lists log and get the same treatment;
 * - pull delivers every revision with seq > cursor in ascending seq order;
 *   bootstrap returns the latest revision per entity key plus the cursor.
 *
 * Not simulated (out of scope; follow-ups are logged in the task ledger):
 * retained_seq gating (full_resync_required), GENERIC rule-7 enforcement
 * (ENTITY_NOT_FOUND for update-to-nonexistent, create-if-absent conflict
 * for non-torrent entities), consent gates (rule 15), data-epoch semantics
 * beyond the profile-creation stamp (rule 16), rate limits, same-device
 * revival send-gating (rule 13), hide-op ordering (rule 14), device
 * accounts / 409 device_account_conflict, register rate limits, HTTP
 * status codes (pinned by fake DeviceApi tests).
 *
 * TEST UTILITY: excluded from the package build (tsconfig exclude).
 */

import { DeviceRegistrationError } from '../errors.js';
import { ENTITY_STORES } from './conflicts.js';
import {
  FAMILY_PROFILE_ID,
  type BootstrapResponse,
  type DeviceApi,
  type OutboxEntity,
  type PullChange,
  type PullResponse,
  type PushOp,
  type PushRequest,
  type PushResponse,
  type PushResultItem,
  type RegisterDeviceRequest,
  type RegisterDeviceResponse,
  type SyncApi,
} from '../types.js';

interface Revision {
  seq: number;
  fields: Record<string, unknown>;
  deleted: boolean;
}

interface EntityLog {
  entity: OutboxEntity;
  entityKey: string;
  revisions: Revision[];
}

const FAMILY_REJECTION = 'PROFILE_FAMILY_READONLY';
const TOMBSTONED_REJECTION = 'TOMBSTONED';
const STALE_REVIVAL_REJECTION = 'STALE_REVIVAL';
const METADATA_MISMATCH_CONFLICT = 'TORRENT_METADATA_MISMATCH';
/** Case-insensitive profile name uniqueness (the real backend enforces it;
 * ADR-030 D2.3 reconciliation tests rely on this rejection). */
const NAME_TAKEN_REJECTION = 'PROFILE_NAME_TAKEN';

/** Entities whose live rows receive cascade tombstones on profile delete. */
const CASCADE_ENTITIES: ReadonlySet<OutboxEntity> = new Set<OutboxEntity>([
  'watchlist',
  'favorites',
  'ratings',
  'prefs',
  'lists',
  'listItems',
]);

/** Entities physically purged on profile delete (append-only, no tombstone). */
const PURGE_ENTITIES: ReadonlySet<OutboxEntity> = new Set<OutboxEntity>([
  'progress',
  'history',
]);

/** Synced torrent metadata fields (spec: «Дубликаты торрентов»). */
const SYNCED_TORRENT_FIELDS: readonly string[] = ['title', 'sizeBytes', 'category', 'year'];

/** Synced torrentMediaLinks fields (spec rule 7: preferred, fileIndex). */
const SYNCED_LINK_FIELDS: readonly string[] = ['preferred', 'fileIndex'];

function syncedFieldsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.every((key) => a[key] === b[key]);
}

export class SyncServerSim implements SyncApi, DeviceApi {
  #seq = 0;
  #logs = new Map<string, EntityLog>();
  /** opId -> first result (rule 2 idempotence cache). */
  #opResults = new Map<string, PushResultItem>();
  /** Device ids accepted by the gate when rejectUnknownDevice is on (ADR-030 D5.2). */
  readonly registeredDevices = new Set<string>();
  readonly #rejectUnknownDevice: boolean;

  constructor(opts: { rejectUnknownDevice?: boolean } = {}) {
    this.#rejectUnknownDevice = opts.rejectUnknownDevice ?? false;
  }

  /** Записи успешных register-вызовов (для ассертов wire-формы). */
  readonly registrations: RegisterDeviceRequest[] = [];

  /** POST /v1/devices/register simulation (spec 06-Backend 1051-1075):
   * форма-валидация (uuid + руны), затем гейт-регистрация. Аккаунты/409/
   * rate limits НЕ симулируются (см. «Not simulated»). */
  async registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(req.deviceId)) {
      throw new DeviceRegistrationError('invalid_device_id', 'deviceId is not a UUID');
    }
    const nameRunes = [...req.name].length;
    if (nameRunes < 1 || nameRunes > 100) {
      throw new DeviceRegistrationError('invalid_name', `name must be 1..100 runes (got ${nameRunes})`);
    }
    const platformRunes = [...req.platform].length;
    if (platformRunes < 1 || platformRunes > 50) {
      throw new DeviceRegistrationError('invalid_platform', `platform must be 1..50 runes (got ${platformRunes})`);
    }
    this.registeredDevices.add(req.deviceId);
    this.registrations.push({ ...req });
    return { status: 'registered', deviceId: req.deviceId };
  }

  pushCalls = 0;
  pullCalls = 0;
  bootstrapCalls = 0;

  /** Current account seq (highest assigned). */
  get seq(): number {
    return this.#seq;
  }

  /** Number of revisions stored for one entity key (duplicate detection). */
  revisionCount(entity: OutboxEntity, entityKey: string): number {
    return this.#logs.get(this.#logKey(entity, entityKey))?.revisions.length ?? 0;
  }

  /** Total revisions across all entity keys. */
  totalRevisions(): number {
    let total = 0;
    for (const log of this.#logs.values()) {
      total += log.revisions.length;
    }
    return total;
  }

  async push(req: PushRequest): Promise<PushResponse> {
    this.pushCalls += 1;
    // ADR-030 D5.2 (test gate): an unregistered device is rejected with
    // DEVICE_UNKNOWN. Deliberately NOT cached in #opResults - the rejection
    // commits nothing, so after registerDevice a retry re-evaluates freshly
    // (rule 2 idempotence covers committed results only).
    if (this.#rejectUnknownDevice && !this.registeredDevices.has(req.deviceId)) {
      return {
        results: req.ops.map((op) => ({
          opId: op.opId,
          status: 'rejected' as const,
          code: 'DEVICE_UNKNOWN',
        })),
        cursor: this.#seq,
      };
    }
    const results: PushResultItem[] = [];
    for (const op of req.ops) {
      const cached = this.#opResults.get(op.opId);
      if (cached !== undefined) {
        // Rule 2: opId idempotence - a retry of an already committed op
        // returns the same result and creates NO second revision.
        results.push(cached);
        continue;
      }
      const result = this.#commitOp(op);
      this.#opResults.set(op.opId, result);
      results.push(result);
    }
    // Informational cursor: never a safe pull cursor for the client (spec).
    return { results, cursor: this.#seq };
  }

  async pull(cursor: number, limit: number, generation: number): Promise<PullResponse> {
    this.pullCalls += 1;
    // ADR-029: the simulation has NO wipe state - the account's wipe_generation
    // is always 0 and the pull response omits `generation` (the client's
    // tolerant read normalizes it to 0, so the stored value stays 0). The
    // parameter is accepted for the SyncApi contract only; the real backend's
    // 409 gating on a mismatch is out of scope for this utility.
    void generation;
    const changes: PullChange[] = [];
    for (const log of this.#logs.values()) {
      for (const revision of log.revisions) {
        if (revision.seq > cursor) {
          changes.push({
            entity: log.entity,
            entityKey: log.entityKey,
            fields: revision.fields,
            deleted: revision.deleted,
            seq: revision.seq,
          });
        }
      }
    }
    changes.sort((a, b) => a.seq - b.seq);
    const page = changes.slice(0, limit);
    const nextCursor =
      page.length > 0 ? page[page.length - 1]!.seq : cursor;
    return {
      changes: page,
      nextCursor,
      hasMore: changes.length > page.length,
    };
  }

  async bootstrap(): Promise<BootstrapResponse> {
    this.bootstrapCalls += 1;
    const snapshot: Record<string, Record<string, unknown>[]> = {};
    for (const log of this.#logs.values()) {
      const latest = log.revisions[log.revisions.length - 1];
      if (latest === undefined) {
        continue;
      }
      const storeName = ENTITY_STORES[log.entity];
      if (storeName === undefined) {
        continue;
      }
      (snapshot[storeName] ??= []).push({ ...latest.fields });
    }
    return { snapshot, cursor: this.#seq };
  }

  // ---------- internals ----------

  /** Commits one op; every outcome is cached by opId (rule 2). */
  #commitOp(op: PushOp): PushResultItem {
    // The family screen is virtual: it never stores data (spec «Профили»).
    if (op.fields['profileId'] === FAMILY_PROFILE_ID) {
      return { opId: op.opId, status: 'rejected', code: FAMILY_REJECTION };
    }

    // Case-insensitive profile name uniqueness (the real backend enforces it;
    // ADR-030 D2.3): a NON-delete profile op whose name collides with a
    // DIFFERENT live server profile is rejected. The client holds the
    // default profile's creation op for explicit reconciliation instead of
    // dropping it silently.
    //
    // ORDER (CodeRabbit Minor, PR #55): on the main path this check runs
    // AFTER the rule-3 stale-revision guard below, mirroring the real backend
    // (sync.go: a stale baseSeq is answered with the revision conflict FIRST,
    // and only a valid write reaches the uniqueness gate). Otherwise a
    // simulated client would enter the rejection/reconciliation path on an op
    // that production answers as a conflict.
    //
    // REVIVAL (Greptile P2, PR #55): a revival makes the row LIVE, and the
    // backend's profile validation applies name uniqueness to EVERY op that
    // makes a row live - a revive included (validateProfileCommit, sync.go).
    // The revival branch therefore calls this check with effectiveDeleted=false
    // BEFORE committing, so a revival whose name another live profile took is
    // rejected instead of storing two live profiles with one name.
    //
    // `effectiveDeleted` is the op's EFFECTIVE delete state at the call site:
    // isDelete on the main path, false on the revival branch (the revive
    // forces deleted=false on the committed revision).
    const checkNameUniqueness = (
      effectiveDeleted: boolean,
    ): PushResultItem | undefined => {
      if (op.entity === 'profile' && !effectiveDeleted) {
        const name = String(op.fields['name'] ?? '').toLowerCase();
        const profileId = String(op.fields['profileId'] ?? op.entityKey);
        for (const log of this.#logs.values()) {
          if (log.entity !== 'profile') {
            continue;
          }
          const live = log.revisions[log.revisions.length - 1];
          if (live === undefined || live.deleted) {
            continue;
          }
          if (String(live.fields['profileId'] ?? '') === profileId) {
            continue;
          }
          if (String(live.fields['name'] ?? '').toLowerCase() === name) {
            return { opId: op.opId, status: 'rejected', code: NAME_TAKEN_REJECTION };
          }
        }
      }
      return undefined;
    };

    const logKey = this.#logKey(op.entity, op.entityKey);
    let log = this.#logs.get(logKey);
    if (log === undefined) {
      log = { entity: op.entity, entityKey: op.entityKey, revisions: [] };
      this.#logs.set(logKey, log);
    }
    const current = log.revisions[log.revisions.length - 1];
    const isDelete = op.deleted ?? op.fields['deleted'] === true;

    // Rules 11-13: tombstone protection + revival gating. A revival never
    // rebases: its baseSeq is the OBSERVED tombstone seq (rule 11); a
    // revive without baseSeq cannot be bound and is rejected.
    if (current !== undefined && current.deleted) {
      if (op.revive === true) {
        if (op.baseSeq !== undefined && op.baseSeq === current.seq) {
          // A revival makes the row LIVE: the backend's name-uniqueness gate
          // applies here too (validateProfileCommit covers every op that
          // makes a row live, revive included), so a revival whose name
          // another live profile took is rejected BEFORE any commit
          // (Greptile P2, PR #55).
          const nameTaken = checkNameUniqueness(false);
          if (nameTaken !== undefined) {
            return nameTaken;
          }
          return this.#commitRevision(log, { ...op.fields, deleted: false }, false, op.opId);
        }
        return { opId: op.opId, status: 'rejected', code: STALE_REVIVAL_REJECTION };
      }
      return { opId: op.opId, status: 'rejected', code: TOMBSTONED_REJECTION };
    }

    // Entity merge rules against a LIVE current record (rule 7 exceptions).
    if (current !== undefined && !isDelete) {
      if (op.entity === 'torrent' && (op.intent ?? 'add') === 'add') {
        if (syncedFieldsEqual(op.fields, current.fields, SYNCED_TORRENT_FIELDS)) {
          // Deterministic merge: identical synced metadata -> no second
          // revision, no duplicate record (spec «Дубликаты торрентов»).
          return { opId: op.opId, status: 'applied', seq: current.seq };
        }
        // Different synced metadata -> conflict, server state preserved.
        // The flag is raised ONCE at a fresh seq (the real backend's
        // in-place UPDATE + seq bump, modelled as a raise revision); a
        // repeat conflict bumps nothing. The conflict response carries
        // the winner's seq (the real backend's stampWinnerSeq) so the
        // client can bind a later revision-bound ack op (rule 3).
        let winnerSeq = current.seq;
        if (current.fields['metadataConflict'] !== true) {
          this.#seq += 1;
          log.revisions.push({
            seq: this.#seq,
            fields: { ...current.fields, metadataConflict: true },
            deleted: false,
          });
          winnerSeq = this.#seq;
        }
        return {
          opId: op.opId,
          status: 'conflict',
          server: { ...current.fields, metadataConflict: true, seq: winnerSeq },
          code: METADATA_MISMATCH_CONFLICT,
        };
      }
      if (op.entity === 'torrentMediaLinks' && (op.intent ?? 'add') === 'add') {
        if (syncedFieldsEqual(op.fields, current.fields, SYNCED_LINK_FIELDS)) {
          // Exact duplicate add: idempotent, no second record (rule 7).
          return { opId: op.opId, status: 'applied', seq: current.seq };
        }
        // Changed synced fields on a non-stale add -> update (new revision,
        // LWW). A stale baseSeq falls through to the rule-3 conflict below.
      }
    }

    // Rule 3: stale baseSeq -> conflict with the server winner. Torrent
    // conflict responses carry the winner's seq (the real backend's
    // stampWinnerSeq, ADR-019 amendment) so a revision-bound ack op can
    // rebind immediately after a stale conflict.
    if (op.baseSeq !== undefined && current !== undefined && current.seq !== op.baseSeq) {
      return {
        opId: op.opId,
        status: 'conflict',
        server:
          op.entity === 'torrent'
            ? { ...current.fields, seq: current.seq }
            : { ...current.fields },
      };
    }

    // Name uniqueness gate: only a VALID (non-stale, non-tombstoned) write
    // reaches it (CodeRabbit Minor, PR #55; production order sync.go).
    const nameTaken = checkNameUniqueness(isDelete);
    if (nameTaken !== undefined) {
      return nameTaken;
    }

    // The client-only ack marker is never persisted server-side (the real
    // backend's upsert writes spec fields only): strip it so delivered
    // revisions match the real wire shape. Same for the client-only torrent
    // conflict fields - the diverging-metadata snapshot and its provenance
    // discriminator (CodeRabbit Minor, PR #52): the real backend writes spec
    // columns only, so a delivered revision NEVER carries them; the client
    // re-derives both locally (preservedTorrentRow / the conflict branch).
    const committedFields = { ...op.fields };
    const isAck = committedFields['ackMetadataConflict'] === true;
    delete committedFields['ackMetadataConflict'];
    if (op.entity === 'torrent') {
      delete committedFields['conflictingMetadata'];
      delete committedFields['conflictOrigin'];
    }
    // Server-owned flag (the real backend never writes metadata_conflict on
    // a merge - only a revival or an explicit ack resets it): a plain update
    // commit carries the STORED flag value, not the client's copy - a device
    // that never saw the raise would otherwise silently clear it.
    if (op.entity === 'torrent' && !isDelete && !isAck && op.revive !== true && current !== undefined) {
      committedFields['metadataConflict'] = current.fields['metadataConflict'] ?? false;
    }
    // Server-assigned dataEpoch (spec rule 16; ADR-030 phase 1): the sim
    // stamps the FIRST applied revision of a profile that carries none, so a
    // pulled profile is server-confirmed (reconciliation candidates require
    // dataEpoch). A client-provided dataEpoch (existing tests seed one) is
    // preserved - the addition is purely additive.
    //
    // Carry-forward (CodeRabbit Minor, PR #55): a live-profile UPDATE whose
    // payload carries no epoch (e.g. a rename queued before the creating
    // device pulled its epoch) must not strip the server-assigned epoch -
    // production preserves data_epoch on an update (sync.go). Without this,
    // a bootstrapping peer would see an epoch-less profile and could not
    // select it for reconciliation.
    const commitFields = op.entity === 'torrent' ? committedFields : { ...op.fields };
    if (op.entity === 'profile' && !isDelete && commitFields['dataEpoch'] === undefined) {
      const carried = current?.fields['dataEpoch'];
      if (typeof carried === 'string' && carried !== '') {
        commitFields['dataEpoch'] = carried;
      } else if (current === undefined) {
        commitFields['dataEpoch'] = `epoch-${op.entityKey}`;
      }
    }
    const result = this.#commitRevision(log, commitFields, isDelete, op.opId);
    if (op.entity === 'profile' && isDelete) {
      // Rule 16: profile delete cascade.
      this.#cascadeProfileDelete(String(op.fields['profileId'] ?? op.entityKey));
    }
    if (
      op.entity === 'torrentMediaLinks' &&
      !isDelete &&
      op.fields['preferred'] === true
    ) {
      // ADR-019: committing preferred demotes the other live links.
      this.#demoteOtherPreferredLinks(op.entityKey, op.fields);
    }
    return result;
  }

  #commitRevision(
    log: EntityLog,
    fields: Record<string, unknown>,
    deleted: boolean,
    opId: string,
  ): PushResultItem {
    this.#seq += 1;
    const revision: Revision = { seq: this.#seq, fields: { ...fields }, deleted };
    log.revisions.push(revision);
    return { opId, status: 'applied', seq: revision.seq };
  }

  /**
   * Profile delete cascade (rule 16): progress/history logs of the profile
   * are physically purged (append-only entities get NO tombstones - privacy
   * зачистка); live rows of the cascade entities get tombstone revisions
   * marked cascadeDeletedBy. listItems carry no profileId: their owning
   * list is resolved through the lists log.
   */
  #cascadeProfileDelete(profileId: string): void {
    for (const [key, log] of [...this.#logs]) {
      if (!PURGE_ENTITIES.has(log.entity)) {
        continue;
      }
      if (log.revisions.some((r) => r.fields['profileId'] === profileId)) {
        this.#logs.delete(key);
      }
    }
    for (const log of this.#logs.values()) {
      if (!CASCADE_ENTITIES.has(log.entity)) {
        continue;
      }
      const current = log.revisions[log.revisions.length - 1];
      if (current === undefined || current.deleted) {
        continue;
      }
      if (log.entity === 'listItems') {
        const listId = current.fields['listId'];
        const listLog =
          typeof listId === 'string'
            ? this.#logs.get(this.#logKey('lists', listId))
            : undefined;
        const listCurrent = listLog?.revisions[listLog.revisions.length - 1];
        if (listCurrent === undefined || listCurrent.fields['profileId'] !== profileId) {
          continue;
        }
      } else if (current.fields['profileId'] !== profileId) {
        continue;
      }
      this.#seq += 1;
      log.revisions.push({
        seq: this.#seq,
        fields: { ...current.fields, deleted: true, cascadeDeletedBy: profileId },
        deleted: true,
      });
    }
  }

  /**
   * preferred-by-seq (ADR-019): committing preferred=true on one link
   * demotes EVERY OTHER live link of the same media (different infohash)
   * to preferred=false via new revisions; the later seq wins on every
   * device. Already-unpreferred links are left untouched (no noise).
   */
  #demoteOtherPreferredLinks(entityKey: string, fields: Record<string, unknown>): void {
    const mediaKey = (f: Record<string, unknown>): string =>
      `${String(f['mediaType'])}|${String(f['tmdbId'])}|${String(f['season'])}|${String(f['episode'])}`;
    const media = mediaKey(fields);
    const infohash = fields['infohash'];
    for (const log of this.#logs.values()) {
      if (log.entity !== 'torrentMediaLinks' || log.entityKey === entityKey) {
        continue;
      }
      const current = log.revisions[log.revisions.length - 1];
      if (current === undefined || current.deleted) {
        continue;
      }
      if (current.fields['infohash'] === infohash || mediaKey(current.fields) !== media) {
        continue;
      }
      if (current.fields['preferred'] !== true) {
        continue;
      }
      this.#seq += 1;
      log.revisions.push({
        seq: this.#seq,
        fields: { ...current.fields, preferred: false },
        deleted: false,
      });
    }
  }

  #logKey(entity: OutboxEntity, entityKey: string): string {
    return `${entity}\u0000${entityKey}`;
  }
}
