/**
 * Push queue (plan 3, task 3.1): idempotent push of the durable outbox.
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * («Контракт /v1/sync/*», правила 2, 3, 6, 15, 16).
 *
 * Result handling per op:
 * - `applied`  -> ack (op removed from the outbox);
 * - `conflict` -> apply the server's winning revision locally, then ack.
 *   Exception: a TORRENT_METADATA_MISMATCH conflict applies the server
 *   state WITH `metadataConflict: true` AND the diverging metadata as
 *   `conflictingMetadata` (the server keeps its metadata; the UI confirms
 *   the conflict later via resolveTorrentMetadataConflict - spec
 *   «Дубликаты торрентов», ADR-019 amendment).
 *   Exception (rule 16): ops the user explicitly saved during profile
 *   recovery are DEFERRED - they stay in the outbox for an explicit user
 *   resolution instead of being overwritten silently;
 * - `rejected PROFILE_VISIBLE_REQUIRES_CONSENT` -> durable hold until a
 *   fresh consent token attaches (POST /v1/sync/consent, rule 15);
 * - `rejected PROFILE_DATA_STALE_EPOCH` -> resolved by the persistent
 *   recovery boundary (rule 16): a pre-recovery op against a confirmed
 *   local tombstone is dropped; everything else is held for the explicit
 *   keep/discard user choice;
 * - progress/history ops WITHOUT `profileDataEpoch` are NEVER pushed: the
 *   server stores them epoch-scoped and rejects an op without the epoch
 *   (PROFILE_DATA_EPOCH_REQUIRED), and a plain rejection would drop the op
 *   (data loss). They stay queued until the profile's epoch is locally
 *   known, then get stamped and go out (spec «Прогресс/история»);
 * - other `rejected` -> op removed with a persisted reason log. Revival
 *   ops rejected with STALE_REVIVAL are dropped the same way: the server
 *   confirmed a NEWER tombstone, so the deletion stands;
 * - network failure -> ops stay; attempts++ and the retry window grows
 *   exponentially (capped), so a flaky network cannot hammer the server.
 *
 * The informational push-response cursor NEVER moves the safe pull cursor
 * (spec: the cursor advances via pull/bootstrap responses only, rule 6).
 */

import type { UserDataStore } from '../store.js';
import type {
  OpHold,
  OutboxOp,
  PushOp,
  PushResponse,
  PushResultItem,
  SyncApi,
  TorrentConflictingMetadata,
} from '../types.js';
import { applyServerState, hasConfirmedTombstone } from './conflicts.js';
import { isFullResyncRequired } from './pull.js';

/** Batch limit per push (spec contract example: 200 ops). */
export const DEFAULT_PUSH_BATCH_SIZE = 200;
/** Base exponential backoff after a network failure. */
export const DEFAULT_BACKOFF_MS = 1_000;
/** Backoff cap (5 minutes). */
export const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;
/**
 * Upper bound for the outbox scan (the outbox is bounded in practice; the
 * value stays inside the IDB getAll count range that fake-indexeddb
 * enforces). Ops beyond it are picked up by the next push round.
 */
const PUSH_SCAN_LIMIT = 2 ** 31 - 1;

/** Rejection codes with dedicated client-side handling (spec rules 15-16). */
const CONSENT_REJECTION = 'PROFILE_VISIBLE_REQUIRES_CONSENT';
const STALE_EPOCH_REJECTION = 'PROFILE_DATA_STALE_EPOCH';
const DEVICE_UNKNOWN_REJECTION = 'DEVICE_UNKNOWN';
const NAME_TAKEN_REJECTION = 'PROFILE_NAME_TAKEN';

export interface PushQueueOptions {
  store: UserDataStore;
  api: SyncApi;
  deviceId: string;
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
  /** Max ops per push request; default DEFAULT_PUSH_BATCH_SIZE. */
  batchSize?: number;
  /** Base backoff; default DEFAULT_BACKOFF_MS. */
  backoffMs?: number;
  /** Backoff cap; default DEFAULT_MAX_BACKOFF_MS. */
  maxBackoffMs?: number;
  /** Заявленная версия приложения -> транспортный opts push-вызова (X-Client-Version); undefined = legacy. */
  clientVersion?: string;
}

export interface PushOutcome {
  /** Ops sent in this call (0 when nothing was pushable or on a skip). */
  pushed: number;
  /** Op ids acked as applied. */
  applied: string[];
  /** Op ids whose conflict applied the server state and were acked. */
  conflicts: string[];
  /** userSaved conflicts kept in the outbox for explicit resolution (rule 16). */
  deferred: string[];
  /** Ops put on a durable hold, waiting for an explicit resolution. */
  held: Array<{ opId: string; hold: OpHold }>;
  /**
   * Ops that CANNOT be sent because the profile's dataEpoch is unknown: a
   * user-visible status channel - silent infinite waiting is not acceptable
   * (ADR-030 D6.2b). Covers both epoch-scoped ops (progress/history) without
   * a stamp and profile-dependent ops (watchlist/favorites/ratings/prefs/
   * lists) gated while their profile's epoch is unconfirmed (CodeRabbit
   * Major, PR #55 - see isProfileDependentOp). Held ops are NOT duplicated
   * here (their channel is `held`).
   */
  awaitingEpoch: string[];
  /**
   * Epoch-scoped ops (progress/history) whose profile epoch IS already
   * known but whose stamping is blocked by the rule-16 recovery marker
   * (observed deletion/wipe): they need an explicit keep/discard RECOVERY
   * DECISION, not a wait for an epoch that never arrives (CodeRabbit
   * Minor, PR #55). Reported separately from `awaitingEpoch` (truly unknown
   * epochs) and `held` (durable holds).
   */
  recoveryBlocked: string[];
  /** Pre-recovery stale-epoch ops dropped against confirmed tombstones. */
  staleDropped: string[];
  /** Ops removed after a plain rejection (reason logged persistently). */
  rejected: Array<{ opId: string; code: string }>;
  /** Ops sent but missing from the response (kept, not acked). */
  unanswered: string[];
  /** True when api.push threw (network/transport failure). */
  networkError: boolean;
  /**
   * True when api.push rejected with 409 FULL_RESYNC_REQUIRED (rule 6 /
   * ADR-029 generation gate): a RESYNC SIGNAL, not a network failure - the
   * sent ops keep their attempts/backoff state and the next round re-pushes
   * them after the pull phase's bootstrap.
   */
  resyncRequired: boolean;
}

function emptyOutcome(): PushOutcome {
  return {
    pushed: 0,
    applied: [],
    conflicts: [],
    deferred: [],
    held: [],
    awaitingEpoch: [],
    recoveryBlocked: [],
    staleDropped: [],
    rejected: [],
    unanswered: [],
    networkError: false,
    resyncRequired: false,
  };
}

/** Strips device-local metadata; only wire fields leave the device. */
function toWireOp(op: OutboxOp): PushOp {
  const wire: PushOp = {
    opId: op.opId,
    entity: op.entity,
    entityKey: op.entityKey,
    fields: op.fields,
  };
  if (op.deleted !== undefined) wire.deleted = op.deleted;
  if (op.intent !== undefined) wire.intent = op.intent;
  if (op.revive !== undefined) wire.revive = op.revive;
  if (op.consentToken !== undefined) wire.consentToken = op.consentToken;
  if (op.profileDataEpoch !== undefined) wire.profileDataEpoch = op.profileDataEpoch;
  if (op.clientTime !== undefined) wire.clientTime = op.clientTime;
  if (op.baseSeq !== undefined) wire.baseSeq = op.baseSeq;
  return wire;
}

/** Narrowing guard for the nested conflictingMetadata snapshot (well-formed). */
function isTorrentConflictingMetadata(value: unknown): value is TorrentConflictingMetadata {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record['title'] === 'string' &&
    typeof record['sizeBytes'] === 'number' &&
    (record['category'] === undefined || typeof record['category'] === 'string') &&
    (record['year'] === undefined || typeof record['year'] === 'number')
  );
}

/**
 * Diverging-metadata snapshot from a mismatching op's fields (ADR-019
 * amendment): the metadata THIS device attempted when the server raised
 * TORRENT_METADATA_MISMATCH. Persisted on the conflicted row so the confirm
 * dialog can offer keepLocal (resolveTorrentMetadataConflict). Client-only:
 * the server never stores it; pulls preserve it across revisions.
 *
 * A LOCAL-DIVERGENCE op carries the PRESERVED metadata at the top level and
 * the device's actual attempt nested in conflictingMetadata (the upsert
 * conflict branch): the nested snapshot IS the attempted metadata - a
 * top-level rebuild would offer keepLocal the preserved ORIGINAL (CodeRabbit
 * Major, PR #52). Ack ops never carry a nested snapshot (the resolver
 * deletes it), so their confirmed metadata stays at the top level and the
 * rebuild below is the correct source there.
 */
function conflictingMetadataFromOpFields(
  fields: Record<string, unknown>,
): TorrentConflictingMetadata {
  const nested = fields['conflictingMetadata'];
  if (isTorrentConflictingMetadata(nested)) {
    return {
      title: nested.title,
      sizeBytes: nested.sizeBytes,
      ...(nested.category !== undefined ? { category: nested.category } : {}),
      ...(nested.year !== undefined ? { year: nested.year } : {}),
    };
  }
  return {
    title: typeof fields['title'] === 'string' ? fields['title'] : '',
    sizeBytes: typeof fields['sizeBytes'] === 'number' ? fields['sizeBytes'] : 0,
    ...(typeof fields['category'] === 'string' ? { category: fields['category'] } : {}),
    ...(typeof fields['year'] === 'number' ? { year: fields['year'] } : {}),
  };
}

function isPushable(op: OutboxOp, now: number): boolean {
  if (op.hold !== undefined) {
    return false; // durable hold: explicit resolution required first
  }
  if (awaitingProfileEpoch(op)) {
    return false; // epoch-scoped entity without an epoch: held in the outbox
  }
  return op.nextAttemptAt === undefined || op.nextAttemptAt <= now;
}

/**
 * Entities the server stores in a data-epoch-scoped table: it REJECTS an op
 * without `profileDataEpoch` (PROFILE_DATA_EPOCH_REQUIRED), and a plain
 * rejection drops the op - so such ops must never reach the wire until they
 * carry the profile's current epoch (CodeRabbit Major, PR #41).
 */
const EPOCH_SCOPED_ENTITIES: ReadonlySet<string> = new Set(['progress', 'history']);

/** True when an epoch-scoped op is not ready to go on the wire yet. */
function awaitingProfileEpoch(op: OutboxOp): boolean {
  return EPOCH_SCOPED_ENTITIES.has(op.entity) && op.profileDataEpoch === undefined;
}

/**
 * Profile-dependent entities (CodeRabbit Major, PR #55): profile-scoped
 * writes the server accepts WITHOUT a profile epoch (no epoch-scoped table,
 * no profile foreign key). While their profile's epoch is unconfirmed they
 * must NOT reach the wire: a rejected default-profile creation is answered
 * per-op, so a dependent op sent in the SAME batch would be committed
 * server-side under the local UUID and acked locally - the reconciliation
 * (map) could then never re-key it (its outbox op is already gone).
 */
const PROFILE_DEPENDENT_ENTITIES: ReadonlySet<string> = new Set([
  'watchlist',
  'favorites',
  'ratings',
  'lists',
  'prefs',
]);

/** True when the op is a profile-scoped dependent write (see above). */
function isProfileDependentOp(op: OutboxOp): boolean {
  return (
    PROFILE_DEPENDENT_ENTITIES.has(op.entity) &&
    typeof op.fields['profileId'] === 'string'
  );
}

/** Result of one epoch-stamping pass (see stampAwaitingProfileEpochs). */
interface EpochStampResult {
  /** New holds created by the generation re-check (reported to the caller). */
  holds: Array<{ opId: string; hold: OpHold }>;
  /**
   * Ops of profiles whose epoch is KNOWN but whose stamping is blocked by
   * the rule-16 recovery marker (observed deletion/wipe): they need an
   * explicit keep/discard decision, NOT a wait for an epoch that has already
   * arrived (CodeRabbit Minor, PR #55). Truly unknown epochs stay in the
   * awaitingEpoch channel; held ops stay in `held`.
   */
  recoveryBlocked: string[];
}

/**
 * Stamps the epoch-less progress/history ops with their profile's current
 * data epoch before the batch is built (spec: «клиент выставляет epoch
 * профиля до отправки»). The epoch is read from the local profile row,
 * which is only known once the profile exists server-side (sync delivers
 * it) or the profile-confirmation flow sets it; until then the op stays
 * queued. Ops that already carry an epoch are NEVER re-stamped: the queued
 * value is the one confirmed with the op - EXCEPT the generation check
 * below, which never stamps but only re-holds.
 *
 * Rule-16 guard (CodeRabbit Major, PR #41): a profile whose deletion (tombstone)
 * or wipe marker (progressHistoryWiped) this device OBSERVED is never
 * auto-stamped - a restored epoch would bypass the STALE_EPOCH protection and
 * auto-revive data that predates the deletion (spec: «если удаление
 * обнаружено ... op'и, созданные до удаления, автоматически не штампуются»).
 * Their epoch-less ops stay held in the outbox for the explicit keep/discard
 * choice; an explicitly saved op (`userSaved`, set by the resolution flow) is
 * the user's own decision and is stamped normally.
 *
 * A kept op whose generation changed after the approval (its bound
 * `userSavedEpoch` differs from the profile's current epoch) is held AGAIN
 * for a new explicit decision - whether it still awaits its epoch or already
 * carries the approved one (CodeRabbit Major, PR #41 rounds 13-14). Newly
 * created holds are returned so pushPending can report them on EVERY outcome
 * path, including an empty batch (CodeRabbit Minor, PR #41 round 14).
 *
 * Ops that ALREADY carry a hold are never revisited (CodeRabbit Minor, PR
 * #55): stamping must not replace the registration gate (`deviceUnknown`) -
 * or any other explicit decision - with a newer hold. Once the hold is
 * released, the next stamping pass re-checks the generation before the op
 * goes on the wire, so both requirements survive.
 *
 * A blocked profile whose epoch IS known reports its ops through the
 * `recoveryBlocked` channel: the epoch has already arrived - what is missing
 * is the explicit recovery decision, not an epoch that never arrives
 * (CodeRabbit Minor, PR #55).
 */
async function stampAwaitingProfileEpochs(
  store: UserDataStore,
  ops: OutboxOp[],
): Promise<EpochStampResult> {
  const holds: Array<{ opId: string; hold: OpHold }> = [];
  const recoveryBlocked: string[] = [];
  const waiting = ops.filter(
    (op) =>
      op.hold === undefined && // never revisit an op that already carries a decision
      (awaitingProfileEpoch(op) || (op.userSaved === true && op.profileDataEpoch !== undefined)),
  );
  if (waiting.length === 0) {
    return { holds, recoveryBlocked };
  }
  const epochs = new Map<string, string | undefined>();
  for (const op of waiting) {
    const profileId = op.fields['profileId'];
    if (typeof profileId !== 'string' || profileId === '') {
      continue; // rule-8 territory: cannot resolve the profile
    }
    if (!epochs.has(profileId)) {
      epochs.set(profileId, await store.getProfileDataEpoch(profileId));
    }
    const epoch = epochs.get(profileId);
    if (epoch === undefined) {
      continue;
    }
    if (op.userSaved === true && op.userSavedEpoch !== epoch) {
      // Generation changed AFTER/OUTSIDE the keep approval (CodeRabbit Major,
      // PR #41 rounds 13-14): stamping the newer epoch would bypass the
      // observed-deletion check - hold the op again for a new explicit
      // decision. The op's epoch is NEVER re-stamped here.
      //
      // The hold write re-checks the CURRENT approval inside its own tx
      // (CodeRabbit Minor, PR #41 round 15): engine coalescing does not
      // serialize resolveHeldOp with push, so a keep approval completed
      // after this snapshot must not be overwritten by the stale check -
      // the hold is written only while the approval still belongs to the
      // snapshot generation.
      const held = await store.holdOpForNewDecision(op.opId, 'staleEpoch', op.userSavedEpoch);
      if (held) {
        holds.push({ opId: op.opId, hold: 'staleEpoch' });
      }
      op.hold = 'staleEpoch'; // in-memory: not pushable in this round either way
      continue;
    }
    if (op.userSaved !== true && (await store.isEpochStampBlocked(profileId))) {
      // Deletion/wipe observed: the epoch HAS arrived - the op needs the
      // explicit keep/discard recovery decision, reported through its own
      // channel instead of the unknown-epoch one (CodeRabbit Minor, PR #55).
      recoveryBlocked.push(op.opId);
      continue;
    }
    op.profileDataEpoch = epoch;
    await store.updateOutboxOp(op.opId, { profileDataEpoch: epoch });
  }
  return { holds, recoveryBlocked };
}

/** queueOrder (persistent counter) defines replay order; createdAt breaks ties. */
function byQueueOrder(a: OutboxOp, b: OutboxOp): number {
  return (a.queueOrder ?? 0) - (b.queueOrder ?? 0) || a.createdAt - b.createdAt;
}

/**
 * One push round: sends up to `batchSize` pushable ops and applies the
 * per-op results. Safe to call repeatedly; the outbox is the single source
 * of truth and every state change is durable before the next call.
 */
export async function pushPending(options: PushQueueOptions): Promise<PushOutcome> {
  const { store, api, deviceId } = options;
  const now = options.now ?? (() => Date.now());
  const batchSize = options.batchSize ?? DEFAULT_PUSH_BATCH_SIZE;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const nowMs = now();

  // Batch, cursor and wipe generation are read in ONE transaction
  // (Greptile P1, PR #48): a wipe committed by another sync consumer between
  // the reads must never pair pre-wipe ops with the post-wipe generation -
  // the server gate would accept the mixed batch and resurrect wiped rows.
  const snapshot = await store.readPushSnapshot(PUSH_SCAN_LIMIT);
  const all = snapshot.ops;
  // Stamp epoch-less progress/history ops with the profile's now-known data
  // epoch BEFORE filtering, so a released epoch does not wait for the next
  // push round (spec: «клиент выставляет epoch профиля до отправки»). Holds
  // created by the generation check are reported on EVERY outcome path
  // below, including an empty batch and a network failure.
  const stamp = await stampAwaitingProfileEpochs(store, all);
  // ADR-030 D6.2b: epoch-blocked ops get a VISIBLE status channel - silent
  // infinite waiting is not acceptable. Computed AFTER stamping: an op
  // stamped in this round goes on the wire (it is not awaiting). Push
  // behavior is unchanged (isPushable already filters); held ops are not
  // duplicated here (their channel is `held`), and recovery-blocked ops are
  // not duplicated either (their channel is `recoveryBlocked`: the epoch has
  // already arrived - CodeRabbit Minor, PR #55).
  const recoveryBlockedIds = new Set(stamp.recoveryBlocked);
  // CodeRabbit Major (PR #55): profile-dependent ops whose profile row
  // exists locally but whose dataEpoch is NOT confirmed stay OUT of the
  // batch and in the outbox (see isProfileDependentOp). They are reported
  // through the awaitingEpoch visibility channel like epoch-scoped ops.
  // A profile row that is MISSING or tombstoned is never gated: ops under
  // an unknown profileId can never be re-keyed by reconciliation, and a
  // tombstoned profile's deletion ops must reach the server.
  const dependentProfiles = new Set<string>();
  for (const op of all) {
    if (op.hold === undefined && isProfileDependentOp(op)) {
      dependentProfiles.add(op.fields['profileId'] as string);
    }
  }
  const awaitingEpochProfiles = new Set<string>();
  for (const profileId of dependentProfiles) {
    if (await store.isProfileAwaitingEpoch(profileId)) {
      awaitingEpochProfiles.add(profileId);
    }
  }
  const isGatedDependent = (op: OutboxOp): boolean =>
    isProfileDependentOp(op) &&
    awaitingEpochProfiles.has(op.fields['profileId'] as string);
  const awaitingEpoch = all
    .filter(
      (op) =>
        op.hold === undefined &&
        (awaitingProfileEpoch(op) || isGatedDependent(op)) &&
        !recoveryBlockedIds.has(op.opId),
    )
    .map((op) => op.opId);
  const pushableBatch = all
    .filter((op) => isPushable(op, nowMs) && !isGatedDependent(op))
    .filter(
      (op) =>
        op.entity !== 'watchlist' ||
        !all.some(
          (other) =>
            other.opId !== op.opId &&
            other.entity === 'watchlist' &&
            other.entityKey === op.entityKey &&
            byQueueOrder(other, op) < 0,
        ),
    )
    .sort(byQueueOrder)
    .slice(0, batchSize);
  // Liveness re-check (CodeRabbit Major, PR #55): between the snapshot read
  // and the wire a concurrent reconciliation can REWRITE (fresh opId) or DROP
  // an op. A stale snapshot must never go out under the old key - its
  // acknowledgment deletes by opId (store ackOps) and would destroy the
  // re-keyed version before it reaches the target. One bounded read-only
  // scan; batch ops that left the outbox are excluded here, and the next
  // round re-snapshots them under their new identity.
  const liveOpIds = await store.listOpIds();
  const batch = pushableBatch.filter((op) => liveOpIds.has(op.opId));
  if (batch.length === 0) {
    const outcome = emptyOutcome();
    outcome.held.push(...stamp.holds);
    outcome.awaitingEpoch = awaitingEpoch;
    outcome.recoveryBlocked = stamp.recoveryBlocked;
    return outcome;
  }

  // Cursor + generation from the SAME snapshot transaction as the batch: the
  // server gate (ADR-029) rejects a generation mismatch with
  // 409 FULL_RESYNC_REQUIRED, so a mixed batch is rejected instead of ever
  // applying to a wiped account.
  const { cursor, generation } = snapshot;
  const ops = batch.map(toWireOp);
  const batchOpIds = batch.map((op) => op.opId);
  await store.setOpsInFlight(batchOpIds, true);

  let response: PushResponse;
  try {
    response = await api.push(
      { deviceId, cursor, generation, ops },
      options.clientVersion !== undefined ? { clientVersion: options.clientVersion } : undefined,
    );
  } catch (err) {
    if (isFullResyncRequired(err)) {
      await store.setOpsInFlight(batchOpIds, false);
      // 409 FULL_RESYNC_REQUIRED (rule 6 cursor gate / ADR-029 generation
      // gate): a RESYNC SIGNAL, not a network failure. The sent ops stay
      // EXACTLY as they were - no attempts/backoff inflation: the pull phase
      // of the same round bootstraps, and the next round re-pushes with the
      // refreshed generation (waiting out an exponential window would only
      // delay the recovery).
      const outcome = emptyOutcome();
      outcome.pushed = ops.length;
      outcome.resyncRequired = true;
      outcome.held.push(...stamp.holds);
      outcome.awaitingEpoch = awaitingEpoch;
      outcome.recoveryBlocked = stamp.recoveryBlocked;
      return outcome;
    }
    // Network/transport failure: every sent op stays; attempts++ and the
    // retry window grows exponentially (capped) - durable, restart-safe.
    for (const op of batch) {
      const attempts = (op.attempts ?? 0) + 1;
      const delay = Math.min(maxBackoffMs, backoffMs * 2 ** (attempts - 1));
      await store.updateOutboxOp(op.opId, {
        attempts,
        nextAttemptAt: nowMs + delay,
      });
    }
    await store.setOpsInFlight(batchOpIds, false);
    const outcome = emptyOutcome();
    outcome.pushed = ops.length;
    outcome.networkError = true;
    outcome.held.push(...stamp.holds);
    outcome.awaitingEpoch = awaitingEpoch;
    outcome.recoveryBlocked = stamp.recoveryBlocked;
    return outcome;
  }

  const outcome = emptyOutcome();
  outcome.pushed = ops.length;
  outcome.held.push(...stamp.holds);
  outcome.awaitingEpoch = awaitingEpoch;
  outcome.recoveryBlocked = stamp.recoveryBlocked;
  const results = new Map<string, PushResultItem>();
  for (const item of response.results) {
    results.set(item.opId, item);
  }
  // CodeRabbit Major (PR #55): a sibling profile op under the SAME UUID that
  // the server APPLIED (or CONFLICTed - the server holds its own revision)
  // proves the UUID exists server-side: the rejected creation is then an
  // EDIT of a confirmed profile (e.g. an offline rename accepted while the
  // original creation lost a name collision), NOT a creation-only collision,
  // and must not enter the reconciliation flow. Computed from the FULL
  // response before the result loop so the decision is order-independent.
  const serverSideProfileKeys = new Set<string>();
  for (const op of batch) {
    const result = results.get(op.opId);
    if (
      op.entity === 'profile' &&
      (result?.status === 'applied' || result?.status === 'conflict')
    ) {
      serverSideProfileKeys.add(op.entityKey);
    }
  }
  const ackIds: string[] = [];

  for (const op of batch) {
    const result = results.get(op.opId);
    if (result === undefined) {
      // No explicit server outcome: the op is kept and retried (rule 12:
      // an op is dropped only by an explicit server result).
      outcome.unanswered.push(op.opId);
      continue;
    }
    if (result.status === 'applied') {
      if (op.entity === 'watchlist' && result.seq !== undefined) {
        await store.rebasePendingWatchlist(op.entityKey, op.baseSeq, result.seq);
      }
      ackIds.push(op.opId);
      outcome.applied.push(op.opId);
      continue;
    }
    if (result.status === 'conflict') {
      if (op.userSaved === true) {
        // Rule 16 exception: the user explicitly saved this offline value
        // during profile recovery. Show both values; overwrite only after
        // an explicit user action - the op stays in the outbox.
        await store.updateOutboxOp(op.opId, { lastError: 'conflict' });
        outcome.deferred.push(op.opId);
        continue;
      }
      // TORRENT_METADATA_MISMATCH (spec «Дубликаты торрентов»): the server
      // preserves its metadata; the client applies it AND flags the local
      // record as conflicted so the UI can ask the user to confirm. The
      // server payload carries the winner's seq (ADR-019 amendment), so the
      // applied row is stamped with the TRUE current seq - a later
      // revision-bound ack op (resolveTorrentMetadataConflict) binds to it.
      // The diverging (attempted) metadata is persisted as
      // conflictingMetadata for the keepLocal branch of the confirmation.
      // Stale acknowledgment (rule-3 conflict; the baseSeq gate runs before
      // the ack block, so an ack never gets MISMATCH): the resolve call
      // already cleared the local snapshot and applyServerState replaces the
      // row - without a restore, another keepLocal would fail with
      // INVALID_INPUT. Restore the ack op's confirmed metadata as the
      // snapshot when the server row still carries the flag: the user
      // confirms again and the fresh ack rebinds to the winner's seq. A
      // revive winner clears the flag - the conflict is genuinely resolved,
      // no snapshot is restored (invariant: cm present <=> marker true).
      const isAckOp = op.entity === 'torrent' && op.fields['ackMetadataConflict'] === true;
      let serverState =
        result.code === 'TORRENT_METADATA_MISMATCH' && result.server !== undefined
          ? {
              ...result.server,
              metadataConflict: true,
              conflictingMetadata: conflictingMetadataFromOpFields(op.fields),
            }
          : isAckOp && result.server !== undefined && result.server['metadataConflict'] === true
            ? {
                ...result.server,
                conflictingMetadata: conflictingMetadataFromOpFields(op.fields),
              }
          : result.server;
      // Server-raised provenance (CodeRabbit Minor, PR #52): the server OWNS
      // metadata_conflict, so ANY server state carrying the flag is
      // server-raised - stamp the discriminator (a fresh copy; the response
      // object is never mutated). This covers the MISMATCH branch above, the
      // stale-ack restore (the server row still carries the flag) and a
      // rule-3 conflict delivering a flagged row.
      if (
        op.entity === 'torrent' &&
        serverState !== undefined &&
        serverState['metadataConflict'] === true
      ) {
        serverState = { ...serverState, conflictOrigin: 'server' };
      }
      await applyServerState(store, op.entity, serverState);
      ackIds.push(op.opId);
      outcome.conflicts.push(op.opId);
      continue;
    }
    // rejected
    const code = result.code ?? 'UNKNOWN_REJECTION';
    if (code === CONSENT_REJECTION) {
      // Rule 15: hold until the user confirms visibility and a fresh token
      // attaches (attachConsentToken releases the hold).
      await store.updateOutboxOp(op.opId, { hold: 'consent', lastError: code });
      outcome.held.push({ opId: op.opId, hold: 'consent' });
      continue;
    }
    if (code === DEVICE_UNKNOWN_REJECTION) {
      // ADR-030 D5.2/F4: the device is not registered server-side yet. A
      // plain rejection would DROP the op (F4) - the op must survive the
      // offline edit until the device registration succeeds; the hold is
      // released by releaseDeviceHold after registration, then the next
      // round re-pushes it. Nothing is logged as rejected (no data loss).
      await store.updateOutboxOp(op.opId, { hold: 'deviceUnknown', lastError: code });
      outcome.held.push({ opId: op.opId, hold: 'deviceUnknown' });
      continue;
    }
    if (code === NAME_TAKEN_REJECTION && op.entity === 'profile') {
      // ADR-030 D2.3/D6.2a: a name collision on the DEVICE DEFAULT profile
      // whose creation is NOT server-confirmed means two devices created "my
      // profile" offline - the local data must not be silently dropped (F1).
      // Hold the creation op and record the pending reconciliation for the
      // explicit map/rename resolution (resolveReconciliation, Tasks 6-7).
      //
      // Confirmation gate (Greptile P1 / CodeRabbit Major, PR #55): a profile
      // WITH a dataEpoch is server-confirmed, so this rejection is an EDIT
      // (e.g. an offline rename to a name another device took) - it keeps the
      // PLAIN rejection path (D2.4: the app offers renaming). Routing it into
      // the creation-only flow would let a map decision delete a profile that
      // still exists server-side. NON-default profiles keep the plain path.
      //
      // Sibling exclusion (CodeRabbit Major, PR #55): a missing local epoch
      // does NOT prove the server has not created this UUID - a queued
      // sibling profile op (e.g. an offline rename) may have CREATED it
      // server-side in this very batch. Such UUIDs are excluded here
      // (serverSideProfileKeys) and re-checked INSIDE the resolution
      // transactions (RECONCILIATION_SUPERSEDED), so a confirmed profile can
      // never enter the creation-only mapping.
      //
      // Atomicity (Greptile P1 / CodeRabbit Major, PR #55): the hold and the
      // pending record are written in ONE transaction that re-checks the op
      // (holdForReconciliation). Separate writes could strand a held op
      // without a pending record (later pushes skip it and the resolver
      // refuses to run), or record a pending for an op already acked
      // mid-request. The hold is reported only after that commit; a missing
      // op writes neither record (held === false) and nothing references a
      // phantom pending.
      const defaultProfileId = await store.getDefaultProfileId();
      const unconfirmedDefault =
        defaultProfileId !== undefined &&
        op.entityKey === defaultProfileId &&
        !serverSideProfileKeys.has(op.entityKey) &&
        (await store.getProfileDataEpoch(op.entityKey)) === undefined;
      if (unconfirmedDefault) {
        const held = await store.holdForReconciliation(
          op.opId,
          {
            opId: op.opId,
            localProfileId: op.entityKey,
            localName: typeof op.fields['name'] === 'string' ? op.fields['name'] : '',
            rejectedAt: nowMs,
          },
          code,
        );
        if (held) {
          outcome.held.push({ opId: op.opId, hold: 'reconciliation' });
        }
        continue;
      }
    }
    if (code === STALE_EPOCH_REJECTION) {
      // Rule 16: pre-recovery ops (written before the recovery boundary)
      // against a confirmed local tombstone are dropped; everything else
      // (post-recovery edits, recovered profiles, no tombstone) waits for
      // the explicit keep/discard choice.
      const state = await store.getSyncState();
      const queueOrder = op.queueOrder ?? 0;
      const preRecovery = state.recoveryBoundaries.some((boundary) => queueOrder < boundary);
      if (preRecovery && (await hasConfirmedTombstone(store, op.entity, op.entityKey))) {
        ackIds.push(op.opId);
        outcome.staleDropped.push(op.opId);
        continue;
      }
      await store.updateOutboxOp(op.opId, { hold: 'staleEpoch', lastError: code });
      outcome.held.push({ opId: op.opId, hold: 'staleEpoch' });
      continue;
    }
    // Plain rejection: drop the op and persist the reason. STALE_REVIVAL
    // means the server confirmed a newer tombstone - the deletion stands,
    // so the revival op is dropped the same way (rule 11).
    await store.logRejection({
      opId: op.opId,
      entity: op.entity,
      entityKey: op.entityKey,
      code,
      at: nowMs,
    });
    ackIds.push(op.opId);
    outcome.rejected.push({ opId: op.opId, code });
  }

  if (ackIds.length > 0) {
    await store.ackOps(ackIds);
  }
  await store.setOpsInFlight(batchOpIds, false);
  return outcome;
}
