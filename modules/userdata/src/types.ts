/**
 * User Data domain types (plan 2).
 *
 * Shapes follow docs/knowledge/06-Backend/User Data and Sync.md (ADR-016).
 * `mediaType` is {movie, tv}; movies use season = episode = 0; `tmdbId` is
 * the only media identifier.
 */

export type MediaType = 'movie' | 'tv';

/** Playback progress; key (profileId, mediaType, tmdbId, season, episode). */
export interface Progress {
  profileId: string;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  updatedAt: number;
  /** Write-epoch of the profile at write time (spec: profile data). */
  dataEpoch?: string;
  /** ADR-039 tombstone set by a progress delete-op; an ordinary LWW write clears it. */
  deleted?: boolean;
}

export type OutboxEntity =
  | 'progress'
  | 'history'
  | 'watchlist'
  | 'favorites'
  | 'ratings'
  | 'lists'
  | 'listItems'
  | 'prefs'
  | 'torrent'
  | 'torrentMediaLinks'
  | 'profile';

/**
 * A durable, ordered unit for the sync push queue. `opId` is the dedupe
 * key: re-putting the same opId replaces, never duplicates.
 */
export interface OutboxOp {
  opId: string;
  entity: OutboxEntity;
  /** Canonical string form of the entity key (order-stable). */
  entityKey: string;
  /** Serialized entity payload pushed as `fields`. */
  fields: Record<string, unknown>;
  deleted?: boolean;
  intent?: 'add' | 'update';
  revive?: boolean;
  /** Profile dataEpoch at enqueue time (required for progress/history ops). */
  profileDataEpoch?: string;
  /** Observed tombstone seq a revival is bound to (rules 11-13); sent as baseSeq. */
  baseSeq?: number;
  createdAt: number;
  clientTime?: number;
  // ---- device-local push-queue metadata (never sent as entity fields) ----
  /** Monotonic queue position (spec: counter, not clocks; survives restart). */
  queueOrder?: number;
  /** Push attempts after network failures (drives exponential backoff). */
  attempts?: number;
  /** Epoch-ms before which the op is not retried (backoff window). */
  nextAttemptAt?: number;
  /** Durable hold: op stays in the outbox until an explicit resolution. */
  hold?: OpHold;
  /** User explicitly kept this offline value during profile recovery (rule 16). */
  userSaved?: boolean;
  /**
   * Profile data epoch observed AT the keep approval (rule 16 binding): the
   * kept op is stamped with this generation ONLY; when a later deletion +
   * revival changes the epoch, the op is held again for a new decision
   * (CodeRabbit Major, PR #41 round 13 - stamping the newer epoch would
   * bypass the observed-deletion check).
   */
  userSavedEpoch?: string;
  /** Last rejection code (logged reason; never user data). */
  lastError?: string;
  /** Device-local marker: op is currently in a push request (never sent). */
  inFlight?: boolean;
  /**
   * Fresh user consent token for a PROFILE_VISIBLE_REQUIRES_CONSENT hold
   * (issued by POST /v1/sync/consent after an explicit user confirmation).
   * Device-local until the op is pushed, then sent as `consentToken`.
   */
  consentToken?: string;
}

/** Bounded persistent log of rejected ops (reason codes; never user data). */
export interface RejectedLogEntry {
  opId: string;
  entity: OutboxEntity;
  entityKey: string;
  code: string;
  /** Epoch-ms when the rejection was recorded. */
  at: number;
}

/** Why an op is durably held in the outbox (task 3.1, spec rules 15-16). */
export type OpHold =
  | 'consent' // PROFILE_VISIBLE_REQUIRES_CONSENT: waits for a consent token
  | 'staleEpoch' // PROFILE_DATA_STALE_EPOCH: waits for the user's keep/discard choice
  | 'revivalConflict' // revival could not bind to a confirmed tombstone seq
  // DEVICE_UNKNOWN: waits for successful device registration (ADR-030 D5.2/F4);
  // released by UserDataStore.releaseDeviceHold after registration succeeds.
  | 'deviceUnknown'
  // PROFILE_NAME_TAKEN on the device DEFAULT profile's creation op
  // (ADR-030 D2.3/D6.2a): waits for the explicit map/rename resolution
  // (resolveReconciliation, Tasks 6-7) - never silently dropped (F1).
  | 'reconciliation';

/** Pending reconciliation of the device default profile (ADR-020 §16 / ADR-030 D2.3). */
export interface PendingReconciliation {
  /** Id of the held creation-op. */
  opId: string;
  /** Local (device-generated) profile UUID. */
  localProfileId: string;
  /** Local profile name that collided. */
  localName: string;
  /** Epoch-ms when the rejection was recorded. */
  rejectedAt: number;
}

/** Durable device sync state (meta store; device-local, never synced). */
export interface SyncState {
  /** Monotonic counter feeding OutboxOp.queueOrder. */
  queueCounter: number;
  /**
   * queueOrder values recorded at recovery pulls/bootstrap (first pull after
   * account binding or a profile recovery). Ops written BEFORE a boundary are
   * pre-recovery offline edits; ops at/after it are post-recovery (spec rule
   * 16; the boundary is a counter, not a clock, and survives restart).
   */
  recoveryBoundaries: number[];
  /**
   * Per-profile last APPLIED wipe-marker epoch (plan: `appliedWipeEpochs`,
   * keyed by profileId, device-local): a delivered profile carrying
   * `progressHistoryWiped` applies its local activity wipe only when its
   * `dataEpoch` is newer than the recorded one, so each wipe epoch applies
   * exactly once even if the marker is re-delivered by later pulls/bootstrap.
   */
  appliedWipeEpochs: Record<string, string>;
}

// ---------- /v1/sync/* wire contract (spec «Контракт /v1/sync/*») ----------

/** One op in the push body (wire shape; local metadata is stripped). */
export interface PushOp {
  opId: string;
  entity: OutboxEntity;
  entityKey: string;
  fields: Record<string, unknown>;
  deleted?: boolean;
  intent?: 'add' | 'update';
  revive?: boolean;
  /** Fresh user consent token (POST /v1/sync/consent), when required. */
  consentToken?: string;
  profileDataEpoch?: string;
  clientTime?: number;
  baseSeq?: number;
}

export interface PushRequest {
  deviceId: string;
  /** Last applied client seq; push with a stale cursor -> full_resync_required. */
  cursor: number;
  /**
   * Last wipe_generation observed by this device (ADR-029). The server gate
   * rejects a mismatch with 409 FULL_RESYNC_REQUIRED, so a push never applies
   * to a wiped account.
   */
  generation: number;
  ops: PushOp[];
}

export type PushResultStatus = 'applied' | 'conflict' | 'rejected';

export interface PushResultItem {
  opId: string;
  status: PushResultStatus;
  /** Server-assigned seq (applied). */
  seq?: number;
  /** Server state to apply locally on conflict (LWW winner). */
  server?: Record<string, unknown>;
  /** Rejection code (rejected). */
  code?: string;
}

export interface PushResponse {
  results: PushResultItem[];
  /**
   * Informational server seq at commit time. NOT a safe pull cursor: the
   * client cursor only advances via pull/bootstrap responses (spec).
   */
  cursor: number;
  /**
   * Server wipe_generation (ADR-029). Tolerant read: missing == 0. The push
   * gate guarantees request == response generation, so the client does NOT
   * persist this one (persisting it without an applied snapshot would mask
   * a wipe; the next pull's cursor gate catches any divergence).
   */
  generation?: number;
}

export interface PullChange {
  entity: OutboxEntity;
  entityKey: string;
  fields: Record<string, unknown>;
  deleted: boolean;
  seq: number;
}

export interface PullResponse {
  changes: PullChange[];
  nextCursor: number;
  hasMore: boolean;
  /**
   * Server wipe_generation (ADR-029). Tolerant read: missing == 0. The applied
   * page persists it atomically with the cursor.
   */
  generation?: number;
}

export interface BootstrapResponse {
  snapshot: Record<string, Record<string, unknown>[]>;
  cursor: number;
  /**
   * Server wipe_generation (ADR-029). Tolerant read: missing == 0. A
   * generation DIFFERENT from the stored one marks a wipe: the snapshot is
   * applied with a cursor RESET and the outbox cleared (owner decision
   * 2026-12-16).
   */
  generation?: number;
}

/** Транспортные параметры ОДНОГО push-вызова (заголовок X-Client-Version; spec 06-Backend, ADR-030 фаза 3). */
export interface PushTransportOptions {
  /**
   * Заявленная версия приложения; транспорт отправляет её заголовком
   * X-Client-Version. Формат: босой `major.minor.patch` (БЕЗ префикса 'v';
   * backend parseVersion требует ровно три непустых числовые части -
   * невалидное значение fail-safe деактивирует серверный гейт верификации
   * устройств). Отсутствует = legacy-форма клиента (заголовок не шлётся).
   */
  clientVersion?: string;
}

/** Transport interface the SyncEngine drives (tests inject fakes). */
export interface SyncApi {
  push(req: PushRequest, opts?: PushTransportOptions): Promise<PushResponse>;
  pull(cursor: number, limit: number, generation: number): Promise<PullResponse>;
  bootstrap(): Promise<BootstrapResponse>;
}

// ---------- /v1/devices/register wire contract (spec «Endpoint API», ADR-030 фаза 3) ----------

/** Request body of POST /v1/devices/register (spec: все три поля обязательны). */
export interface RegisterDeviceRequest {
  /** UUID устройства (генерируется createUuid7, ADR-030 D4.1); сервер отвергает не-UUID: 400 invalid_device_id. */
  deviceId: string;
  /** Отображаемое имя; лимит 1..100 РУН (сервер считает руны, не байты): 400 invalid_name. */
  name: string;
  /** Идентификатор платформы (напр. 'webos', 'tizen', 'android', 'ios', 'desktop'); 1..50 РУН: 400 invalid_platform. */
  platform: string;
}

/** Ответ 200 POST /v1/devices/register. */
export interface RegisterDeviceResponse {
  status: 'registered';
  deviceId: string;
}

/**
 * Транспорт регистрации устройств (POST /v1/devices/register; SESSION-ONLY:
 * device-token principal сервер отклоняет 403 forbidden). Раздельно от
 * SyncApi: регистрация не драйвится SyncEngine (движок не держит сессию),
 * и раздельность сохраняет совместимость существующих реализаций SyncApi.
 */
export interface DeviceApi {
  registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse>;
}

/** Input for enqueue(); opId/createdAt are filled by the store. */
export type OutboxOpInput = Omit<OutboxOp, 'opId' | 'createdAt'> & {
  opId?: string;
  createdAt?: number;
};

/** Sync cursor: last applied server seq (device-local, never synced). */
export type Cursor = number;

/**
 * Virtual family-screen profile (spec): aggregates personal profiles with
 * familyVisible=true; never stored, never a data owner. Writes that target it
 * are rejected locally (PROFILE_FAMILY_READONLY).
 */
export const FAMILY_PROFILE_ID = '00000000-0000-0000-0000-000000000001';

export type ProfileKind = 'adult' | 'kids';

/** A personal profile row (profiles store). The family screen has no row. */
export interface Profile {
  profileId: string;
  kind: ProfileKind;
  name: string;
  /** Shown on the family screen (default: adult=true, kids=false). */
  familyVisible: boolean;
  /**
   * Data epoch of the profile (spec: «профиль несёт dataEpoch»). Server-
   * assigned and delivered by sync; locally set by the profile-confirmation
   * flow. progress/history ops may only go on the wire once this epoch is
   * known (the push queue holds epoch-less ops until then).
   */
  dataEpoch?: string;
  /** Soft-delete marker; rows are purged after the 30-day retention (spec). */
  deleted?: boolean;
  createdAt: number;
  updatedAt?: number;
}

export type WatchlistStatus = 'added' | 'watching' | 'watched';

/**
 * Device-local display cache (schema v3, mobile): title/poster/year/rating
 * for «Моё» and history offline rendering. Never synced or exported.
 */
export interface MediaMeta {
  mediaType: MediaType;
  tmdbId: number;
  title: string;
  poster: string | null;
  year: string | number | null;
  rating: string | number | null;
}

/** Watchlist entry; key (profileId, mediaType, tmdbId). */
export interface WatchlistItem {
  profileId: string;
  mediaType: MediaType;
  tmdbId: number;
  addedAt: number;
  /** ADR-039 status; legacy local rows are read as 'added'. */
  status: WatchlistStatus;
  /** ADR-039 client-set display timestamp (epoch ms); legacy local rows fall back to addedAt. */
  updatedAt: number;
  deleted?: boolean;
}

/** Key of a watchlist row: (profileId, mediaType, tmdbId). */
export type WatchlistKey = Pick<WatchlistItem, 'profileId' | 'mediaType' | 'tmdbId'>;

/**
 * ADR-039 watchlist write input. Omitted fields keep the stored values on an
 * update and take the ADR-039 defaults on add or revive. A revive always
 * resets `status` to 'added', even when `status` is supplied.
 */
export interface WatchlistWriteInput extends WatchlistKey {
  addedAt?: number;
  status?: WatchlistStatus;
  updatedAt?: number;
}

/**
 * The diverging metadata a user attempted when a TORRENT_METADATA_MISMATCH
 * conflict was raised (ADR-019 amendment). Persisted on the conflicted row so
 * the confirm dialog can offer `keepLocal` (write this back, with an
 * ackMetadataConflict op) vs `acceptServer` (keep the server's version).
 * CLIENT-ONLY: never a stored server column; the server ignores it in op
 * fields, and pull/bootstrap preserve it across delivered revisions
 * (putTorrentRevision / bootstrap replacement).
 */
export interface TorrentConflictingMetadata {
  title: string;
  sizeBytes: number;
  category?: string;
  year?: number;
}

/**
 * Torrent library record; key = canonical lowercase hex infohash (spec).
 * Account-level: shared by all profiles. `seq` is assigned by the server.
 */
export interface Torrent {
  infohash: string;
  title: string;
  sizeBytes: number;
  category?: string;
  /** Release year when known (fuzzy duplicate matching, plan 2.6). */
  year?: number;
  addedAt: number;
  lastUsedAt: number;
  /** Set when sync delivered different metadata (spec: TORRENT_METADATA_MISMATCH). */
  metadataConflict: boolean;
  /**
   * The diverging local metadata saved at conflict time (ADR-019
   * amendment): present while the confirmation is pending, cleared by
   * resolveTorrentMetadataConflict. Its presence is what keeps a locally
   * pending metadataConflict marker alive across pulls (the server now
   * STORES the flag, so a delivered flag=false after a resolved ack must
   * clear the marker).
   */
  conflictingMetadata?: TorrentConflictingMetadata;
  /**
   * Who raised the pending metadata conflict (ADR-019 amendment; CodeRabbit
   * Minor, PR #52): 'local' = THIS device marked it when its own upsert
   * diverged from the stored row (the server never saw that divergence);
   * 'server' = the server raised metadata_conflict (observed via a
   * TORRENT_METADATA_MISMATCH conflict response, a rule-3 conflict carrying
   * a flagged row, or delivered by pull/bootstrap). CLIENT-ONLY
   * discriminator for the confirm dialog: a server-raised flag tells the UI
   * the conflict did not originate on this device (a conflictingMetadata
   * snapshot may still be present when this device attempted diverging
   * metadata too). Cleared together with the flag (resolve/revive); never a
   * stored server column and never sent to the server (the server ignores
   * it in op fields, like conflictingMetadata).
   */
  conflictOrigin?: 'server' | 'local';
  deleted?: boolean;
  seq?: number;
}

/**
 * Torrent <-> media link; key (infohash, mediaType, tmdbId, season, episode).
 * Several torrents may link the same media (allowed with a warning); the
 * user picks `preferred` (resolved by seq on the server, ADR-019).
 */
export interface TorrentMediaLink {
  infohash: string;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  fileIndex?: number;
  preferred: boolean;
  addedAt: number;
  deleted?: boolean;
  seq?: number;
}

/** Playback history event; key = eventId (spec: history store). */
export interface HistoryEvent {
  eventId: string;
  profileId: string;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  startedAt: number;
  endedAt?: number;
  deviceId: string;
  /** ADR-039 canonical device label snapshot; absent/null means "Это устройство". */
  deviceName?: string | null;
  /** Write-epoch of the profile (spec: history ops carry it). */
  dataEpoch?: string;
  /** ADR-039 tombstone set by a history delete-op (append-only exception). */
  deleted?: boolean;
}

/** ADR-039 name for a history row; HistoryEvent remains the canonical type. */
export type HistoryItem = HistoryEvent;

/** One "Продолжить просмотр" card (a progress record). */
export type ContinueItem = Progress;

/** Cursor-paginated history page; cursor = startedAt threshold (exclusive). */
export interface HistoryPage {
  events: HistoryEvent[];
  nextCursor: number | null;
}

/** Format marker for export bundles. */
export const EXPORT_FORMAT = 'omp-userdata-export';

/**
 * Syncable stores carried by export bundles (device-local stores excluded -
 * spec lines 89-91: torrserverSources/torrentSources, meta (activeProfileId,
 * cursor), outbox never leave the device).
 */
export const EXPORT_STORES: readonly string[] = Object.freeze([
  'progress',
  'history',
  'watchlist',
  'favorites',
  'ratings',
  'lists',
  'listItems',
  'prefs',
  'torrents',
  'torrentMediaLinks',
  'profiles',
]);

/** Full export bundle: one entry per syncable store. */
export interface ExportBundle {
  format: typeof EXPORT_FORMAT;
  schemaVersion: number;
  exportedAt: number;
  stores: Readonly<Record<string, readonly unknown[]>>;
}

/** Canonical, order-stable entity key for composite-keyed stores. */
export function compositeKey(parts: readonly (string | number)[]): string {
  return JSON.stringify(parts);
}

export function progressKey(p: Progress): string {
  return compositeKey([p.profileId, p.mediaType, p.tmdbId, p.season, p.episode]);
}
