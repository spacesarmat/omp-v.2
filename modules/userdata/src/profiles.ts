/**
 * Profiles and the family screen (plan 2, task 2.5).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md.
 * - The family screen (FAMILY_PROFILE_ID) is VIRTUAL: it has no profiles row
 *   and never owns data; every write targeting it is rejected locally.
 * - First open creates the first personal profile «Мой профиль» (adult) and
 *   points meta.activeProfileId at it; re-opening never duplicates it.
 * - Names are trimmed, 1-40 chars, unique case-insensitively; at most 8
 *   personal (non-deleted) profiles per account.
 * - familyVisible defaults: adult=true, kids=false. Toggling it syncs the
 *   profile but never creates ops for the family screen.
 * - Deleting a personal profile TOMBSTONES the profile and all its data
 *   (30-day retention, then purge — purge scheduling is app-layer, plan 4).
 * - activeProfileId lives in meta and is device-local: switching it writes no
 *   outbox ops. The torrent library is account-level and profile-independent.
 */

import type { UserDataDatabase } from './database.js';
import { UserDataError } from './errors.js';
import {
  DEFAULT_PROFILE_META_KEY,
  putOpWithQueueOrder,
  type UserDataStore,
} from './store.js';
import { FAMILY_PROFILE_ID, type OutboxOp, type Profile } from './types.js';

/** Name of the first personal profile created on first open (spec). */
export const FIRST_PROFILE_NAME = 'Мой профиль';

/** Maximum number of personal (non-deleted) profiles per account (spec). */
export const MAX_PERSONAL_PROFILES = 8;

/** Profile name bounds after trimming (spec: 1-40 chars). */
export const PROFILE_NAME_MIN = 1;
export const PROFILE_NAME_MAX = 40;

/** meta key holding the active profile id (device-local; exported for sync). */
export const ACTIVE_PROFILE_META_KEY = 'activeProfileId';

/** Per-profile stores tombstoned when a profile is deleted (plan 2.5). */
const PROFILE_SCOPED_STORES = [
  'progress',
  'history',
  'watchlist',
  'favorites',
  'ratings',
  'prefs',
] as const;

export interface ProfileInput {
  kind: 'adult' | 'kids';
  name: string;
}

/** Legacy record shape (pre-profiles): profile_id may be null. */
export interface LegacyRecord {
  profile_id?: string | null;
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  season: number;
  episode: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  updatedAt: number;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  throw new UserDataError(
    'INVALID_INPUT',
    'crypto.randomUUID is unavailable in this runtime',
  );
}

async function getAll<T>(db: UserDataDatabase, name: string): Promise<T[]> {
  const tx = db.db.transaction(name, 'readonly');
  const request = tx.objectStore(name).getAll();
  const rows = await new Promise<T[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  return rows;
}

async function readProfile(
  db: UserDataDatabase,
  profileId: string,
): Promise<Profile | undefined> {
  const tx = db.db.transaction('profiles', 'readonly');
  const request = tx.objectStore('profiles').get(profileId);
  const row = await new Promise<Profile | undefined>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as Profile | undefined);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  return row;
}

function assertNotFamily(profileId: string): void {
  if (profileId === FAMILY_PROFILE_ID) {
    throw new UserDataError(
      'PROFILE_FAMILY_READONLY',
      'the family screen is virtual: it cannot be deleted, renamed, activated or written to',
    );
  }
}

function validateName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length < PROFILE_NAME_MIN || trimmed.length > PROFILE_NAME_MAX) {
    throw new UserDataError(
      'INVALID_INPUT',
      `profile name must be ${String(PROFILE_NAME_MIN)}-${String(PROFILE_NAME_MAX)} characters`,
    );
  }
  return trimmed;
}

function validateKind(kind: string): 'adult' | 'kids' {
  if (kind !== 'adult' && kind !== 'kids') {
    throw new UserDataError('INVALID_INPUT', "profile kind must be 'adult' or 'kids'");
  }
  return kind;
}

async function requireProfile(
  db: UserDataDatabase,
  profileId: string,
): Promise<Profile> {
  const profile = await readProfile(db, profileId);
  if (profile === undefined || profile.deleted === true) {
    throw new UserDataError('PROFILE_NOT_FOUND', 'profile not found');
  }
  return profile;
}

function profileOp(profile: Profile, now: number, deleted: boolean): OutboxOp {
  return {
    opId: randomId(),
    entity: 'profile',
    entityKey: profile.profileId,
    fields: { ...profile },
    ...(deleted ? { deleted: true } : {}),
    createdAt: now,
  };
}

/** All personal profiles (tombstoned excluded), oldest first. */
export async function listProfiles(store: UserDataStore): Promise<Profile[]> {
  const rows = await getAll<Profile>(store.database, 'profiles');
  return rows
    .filter((p) => p.deleted !== true)
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0),
    );
}

/** meta.activeProfileId (device-local; never synced, never in the outbox). */
export async function getActiveProfileId(
  store: UserDataStore,
): Promise<string | undefined> {
  const meta = await getAll<{ key: string; value: string }>(
    store.database,
    'meta',
  );
  return meta.find((m) => m.key === ACTIVE_PROFILE_META_KEY)?.value;
}

/**
 * Creates «Мой профиль» (adult, familyVisible=true) on first open and points
 * activeProfileId at it. Re-opening returns the existing first profile
 * without creating a duplicate.
 */
export async function ensureFirstProfile(store: UserDataStore): Promise<Profile> {
  const existing = await listProfiles(store);
  const first = existing[0];
  if (first !== undefined) {
    // Self-heal for installations created before the meta key existed: stamp
    // ONLY when the marker is undefined (never overwrite a marker pointing at
    // another profile). The creation path stamps the marker atomically inside
    // the creation tx instead (ADR-030 D2.3; Greptile/CodeRabbit PR #55).
    if ((await store.getDefaultProfileId()) === undefined) {
      await store.setDefaultProfileId(first.profileId);
    }
    return first;
  }
  // Creation path: the default marker is written in the SAME transaction as
  // the profile row and its creation op, so no gap exists in which sync can
  // see a queued first-profile creation without its marker. It also
  // overwrites a stale marker left by a deleted sole profile (a marker at
  // this point can only point at a tombstone: no live profile exists).
  return createProfileInternal(store, 'adult', FIRST_PROFILE_NAME, {
    setActive: true,
    markDefault: true,
  });
}

/** Creates a personal profile (name trimmed, 1-40 chars, unique, limit 8). */
export async function createProfile(
  store: UserDataStore,
  input: ProfileInput,
): Promise<Profile> {
  return createProfileInternal(store, input.kind, input.name, {
    setActive: false,
  });
}

async function createProfileInternal(
  store: UserDataStore,
  kindInput: string,
  nameInput: string,
  opts: { setActive: boolean; markDefault?: boolean },
): Promise<Profile> {
  const db = store.database;
  const kind = validateKind(kindInput);
  const name = validateName(nameInput);

  const existing = await listProfiles(store);
  if (existing.length >= MAX_PERSONAL_PROFILES) {
    throw new UserDataError(
      'PROFILE_LIMIT_REACHED',
      `at most ${String(MAX_PERSONAL_PROFILES)} personal profiles are allowed`,
    );
  }
  const normalized = name.toLowerCase();
  if (existing.some((p) => p.name.toLowerCase() === normalized)) {
    throw new UserDataError(
      'PROFILE_NAME_TAKEN',
      'a profile with this name already exists',
    );
  }

  const now = Date.now();
  const profile: Profile = {
    profileId: store.nextEntityId(),
    kind,
    name,
    familyVisible: kind === 'adult',
    deleted: false,
    createdAt: now,
  };
  const op = profileOp(profile, now, false);

  const stores = ['profiles', 'outbox', 'meta'] as const;
  const tx = db.db.transaction([...stores], 'readwrite');
  tx.objectStore('profiles').put(profile);
  putOpWithQueueOrder(tx, op);
  if (opts.setActive) {
    tx.objectStore('meta').put({
      key: ACTIVE_PROFILE_META_KEY,
      value: profile.profileId,
    });
  }
  if (opts.markDefault === true) {
    // Device default marker (ADR-030 D2.3): written in the creation tx so
    // the profile, its creation op and the marker commit atomically.
    tx.objectStore('meta').put({
      key: DEFAULT_PROFILE_META_KEY,
      value: profile.profileId,
    });
  }
  await txDone(tx);
  return profile;
}

/** Renames a personal profile (same name rules; duplicate excludes self). */
export async function renameProfile(
  store: UserDataStore,
  profileId: string,
  name: string,
): Promise<Profile> {
  assertNotFamily(profileId);
  const db = store.database;
  const profile = await requireProfile(db, profileId);
  const trimmed = validateName(name);

  const existing = await listProfiles(store);
  const normalized = trimmed.toLowerCase();
  if (
    existing.some(
      (p) => p.profileId !== profileId && p.name.toLowerCase() === normalized,
    )
  ) {
    throw new UserDataError(
      'PROFILE_NAME_TAKEN',
      'a profile with this name already exists',
    );
  }

  const now = Date.now();
  const updated: Profile = { ...profile, name: trimmed, updatedAt: now };
  const op = profileOp(updated, now, false);
  const tx = db.db.transaction(['profiles', 'outbox', 'meta'], 'readwrite');
  tx.objectStore('profiles').put(updated);
  putOpWithQueueOrder(tx, op);
  await txDone(tx);
  return updated;
}

/**
 * Deletes a personal profile: the profile row and ALL its data (progress,
 * history, watchlist, favorites, ratings, prefs, lists and their items) are
 * tombstoned in one transaction, and a profile tombstone op is queued for
 * sync. Rows are retained for 30 days (purge scheduling is app-layer).
 */
export async function deleteProfile(
  store: UserDataStore,
  profileId: string,
): Promise<void> {
  assertNotFamily(profileId);
  const db = store.database;
  const profile = await requireProfile(db, profileId);

  // Read-then-write: lists are needed first because listItems reference them
  // by listId (listItems rows carry no profileId).
  const scoped = await Promise.all(
    PROFILE_SCOPED_STORES.map(async (name) => ({
      name,
      rows: await getAll<Record<string, unknown> & { profileId?: string }>(
        db,
        name,
      ),
    })),
  );
  const lists = await getAll<Record<string, unknown> & {
    listId: string;
    profileId?: string;
  }>(db, 'lists');
  const listIds = new Set(
    lists.filter((l) => l.profileId === profileId).map((l) => l.listId),
  );
  const listItems =
    listIds.size > 0
      ? await getAll<Record<string, unknown> & { listId: string }>(db, 'listItems')
      : [];

  const now = Date.now();
  const tombstoned: Profile = { ...profile, deleted: true, updatedAt: now };
  const op = profileOp(tombstoned, now, true);

  const tx = db.db.transaction(
    [
      'profiles',
      'outbox',
      'meta',
      ...PROFILE_SCOPED_STORES,
      'lists',
      'listItems',
    ],
    'readwrite',
  );
  tx.objectStore('profiles').put(tombstoned);
  putOpWithQueueOrder(tx, op);
  for (const { name, rows } of scoped) {
    const os = tx.objectStore(name);
    for (const row of rows) {
      if (row['profileId'] === profileId) {
        os.put({ ...row, deleted: true });
      }
    }
  }
  const listsOs = tx.objectStore('lists');
  for (const row of lists) {
    if (row.profileId === profileId) {
      listsOs.put({ ...row, deleted: true });
    }
  }
  const itemsOs = tx.objectStore('listItems');
  for (const row of listItems) {
    if (listIds.has(row.listId)) {
      itemsOs.put({ ...row, deleted: true });
    }
  }
  await txDone(tx);
}

/** Toggles family-screen visibility for a personal profile (synced). */
export async function setFamilyVisible(
  store: UserDataStore,
  profileId: string,
  visible: boolean,
): Promise<Profile> {
  assertNotFamily(profileId);
  if (typeof visible !== 'boolean') {
    throw new UserDataError('INVALID_INPUT', 'familyVisible must be a boolean');
  }
  const db = store.database;
  const profile = await requireProfile(db, profileId);
  const now = Date.now();
  const updated: Profile = {
    ...profile,
    familyVisible: visible,
    updatedAt: now,
  };
  const op = profileOp(updated, now, false);
  const tx = db.db.transaction(['profiles', 'outbox', 'meta'], 'readwrite');
  tx.objectStore('profiles').put(updated);
  putOpWithQueueOrder(tx, op);
  await txDone(tx);
  return updated;
}

/**
 * Switches the active profile (meta.activeProfileId, device-local). Writes no
 * outbox ops — the family screen can never be active.
 */
export async function setActiveProfile(
  store: UserDataStore,
  profileId: string,
): Promise<void> {
  assertNotFamily(profileId);
  const db = store.database;
  await requireProfile(db, profileId);
  const tx = db.db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({
    key: ACTIVE_PROFILE_META_KEY,
    value: profileId,
  });
  await txDone(tx);
}

/**
 * Migrates legacy records (pre-profiles schema) into the first personal
 * profile. Records with profile_id=null (or FAMILY_PROFILE_ID, which can
 * never own data) land in «Мой профиль»; explicit personal ids are kept.
 * Returns the number of migrated records.
 */
export async function migrateLegacyRecords(
  store: UserDataStore,
  legacy: readonly LegacyRecord[],
): Promise<number> {
  const first = await ensureFirstProfile(store);
  let migrated = 0;
  for (const rec of legacy) {
    const explicit =
      typeof rec.profile_id === 'string' &&
      rec.profile_id !== '' &&
      rec.profile_id !== FAMILY_PROFILE_ID;
    await store.putProgress({
      profileId: explicit ? rec.profile_id! : first.profileId,
      mediaType: rec.mediaType,
      tmdbId: rec.tmdbId,
      season: rec.season,
      episode: rec.episode,
      positionMs: rec.positionMs,
      durationMs: rec.durationMs,
      completed: rec.completed,
      updatedAt: rec.updatedAt,
    });
    migrated += 1;
  }
  return migrated;
}