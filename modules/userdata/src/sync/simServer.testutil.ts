/**
 * In-memory sync server simulation for the two-device tests (plan 3, task
 * 3.3; reused by the engine/profile/torrent simulations of tasks 3.4-3.5).
 *
 * Implements the subset of the /v1/sync/* contract the client exercises
 * (spec: docs/knowledge/06-Backend/User Data and Sync.md):
 * - account-level monotonic `seq`; the server is the ONLY source of order
 *   (client clocks are informational - spec rule 1);
 * - `opId` idempotence (rule 2): a repeated push of the same opId returns
 *   the stored first result, never a second revision;
 * - `baseSeq` staleness (rule 3): an op whose baseSeq differs from the
 *   current revision seq -> conflict with the server state;
 * - pull delivers every revision with seq > cursor in ascending seq order;
 * - bootstrap returns the latest revision per entity key plus the cursor.
 *
 * Not simulated (out of scope for 3.3, covered by later tasks/spec owner):
 * retained_seq gating (full_resync_required), tombstone protection and
 * revival (rules 11-13), consent gates (rule 15), data epochs (rule 16),
 * rate limits.
 *
 * TEST UTILITY: excluded from the package build (tsconfig exclude).
 */

import { ENTITY_STORES } from './conflicts.js';
import type {
  BootstrapResponse,
  OutboxEntity,
  PullChange,
  PullResponse,
  PushRequest,
  PushResponse,
  PushResultItem,
  SyncApi,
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

export class SyncServerSim implements SyncApi {
  #seq = 0;
  #logs = new Map<string, EntityLog>();
  /** opId -> first result (rule 2 idempotence cache). */
  #opResults = new Map<string, PushResultItem>();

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
    const results: PushResultItem[] = [];
    for (const op of req.ops) {
      const cached = this.#opResults.get(op.opId);
      if (cached !== undefined) {
        // Rule 2: opId idempotence - a retry of an already committed op
        // returns the same result and creates NO second revision.
        results.push(cached);
        continue;
      }
      const logKey = this.#logKey(op.entity, op.entityKey);
      let log = this.#logs.get(logKey);
      if (log === undefined) {
        log = { entity: op.entity, entityKey: op.entityKey, revisions: [] };
        this.#logs.set(logKey, log);
      }
      const current = log.revisions[log.revisions.length - 1];
      if (
        op.baseSeq !== undefined &&
        current !== undefined &&
        current.seq !== op.baseSeq
      ) {
        // Rule 3: stale baseSeq -> conflict with the server winner.
        const result: PushResultItem = {
          opId: op.opId,
          status: 'conflict',
          server: { ...current.fields },
        };
        this.#opResults.set(op.opId, result);
        results.push(result);
        continue;
      }
      this.#seq += 1;
      const revision: Revision = {
        seq: this.#seq,
        fields: { ...op.fields },
        deleted: op.deleted ?? op.fields['deleted'] === true,
      };
      log.revisions.push(revision);
      const result: PushResultItem = {
        opId: op.opId,
        status: 'applied',
        seq: revision.seq,
      };
      this.#opResults.set(op.opId, result);
      results.push(result);
    }
    // Informational cursor: never a safe pull cursor for the client (spec).
    return { results, cursor: this.#seq };
  }

  async pull(cursor: number, limit: number): Promise<PullResponse> {
    this.pullCalls += 1;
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

  #logKey(entity: OutboxEntity, entityKey: string): string {
    return `${entity}\u0000${entityKey}`;
  }
}
