/**
 * SyncServerSim contract tests (CodeRabbit Minor findings, PR #55):
 *
 * - Gate order: a stale baseSeq is answered with the rule-3 revision conflict
 *   EVEN when the profile name also collides - the real backend checks the
 *   revision guard before the uniqueness gate (sync.go). The old order made
 *   a simulated client enter the rejection/reconciliation path on an op that
 *   production answers as a conflict.
 * - Epoch carry-forward: an epoch-less update of a LIVE profile must not
 *   strip the server-assigned dataEpoch (production preserves data_epoch on
 *   an update), so a bootstrapping peer can still select the profile for
 *   reconciliation. New profiles keep the first-revision stamp.
 */

import { describe, expect, it } from 'vitest';
import type { PushOp, PushResponse } from '../types.js';
import { SyncServerSim } from './simServer.testutil.js';

function profileOp(
  op: { opId: string; profileId: string; name: string } & Partial<PushOp>,
): PushOp {
  const { opId, profileId, name, ...rest } = op;
  return {
    opId,
    entity: 'profile',
    entityKey: profileId,
    // No dataEpoch on purpose: the epoch-less payload shapes are the point
    // of the carry-forward tests.
    fields: { profileId, kind: 'adult', name, familyVisible: true, deleted: false, createdAt: 1 },
    ...rest,
  };
}

async function push(sim: SyncServerSim, ops: PushOp[]): Promise<PushResponse> {
  return sim.push({ deviceId: 'dev-1', cursor: 0, generation: 0, ops });
}

describe('SyncServerSim gate order (CodeRabbit Minor, PR #55)', () => {
  it('answers a stale baseSeq with a conflict even when the name also collides', async () => {
    const sim = new SyncServerSim();
    await push(sim, [profileOp({ opId: 'op-a1', profileId: 'a', name: 'A' })]);
    await push(sim, [profileOp({ opId: 'op-b1', profileId: 'b', name: 'Same' })]);

    // Stale update of a (baseSeq 999 != current seq 1) that ALSO renames a
    // to the taken name: production answers the revision conflict first.
    const res = await push(sim, [
      profileOp({ opId: 'op-a2', profileId: 'a', name: 'Same', baseSeq: 999 }),
    ]);
    expect(res.results[0]).toMatchObject({ status: 'conflict' });
    expect(res.results[0]?.code).toBeUndefined();
    expect(res.results[0]?.server).toBeDefined();

    // The server state is unchanged by the rejected-as-stale op.
    const boot = await sim.bootstrap();
    const rowA = boot.snapshot['profiles']?.find((r) => r['profileId'] === 'a');
    expect(rowA?.['name']).toBe('A');
  });

  it('still rejects a NON-stale duplicate name with PROFILE_NAME_TAKEN', async () => {
    const sim = new SyncServerSim();
    await push(sim, [profileOp({ opId: 'op-a1', profileId: 'a', name: 'A' })]);
    await push(sim, [profileOp({ opId: 'op-b1', profileId: 'b', name: 'Same' })]);

    // baseSeq matches a's current seq: the valid write reaches the
    // uniqueness gate and is rejected as before.
    const res = await push(sim, [
      profileOp({ opId: 'op-a2', profileId: 'a', name: 'Same', baseSeq: 1 }),
    ]);
    expect(res.results[0]).toMatchObject({
      status: 'rejected',
      code: 'PROFILE_NAME_TAKEN',
    });
  });
});

describe('SyncServerSim dataEpoch carry-forward (CodeRabbit Minor, PR #55)', () => {
  it('stamps the first revision of a new epoch-less profile (unchanged)', async () => {
    const sim = new SyncServerSim();
    await push(sim, [profileOp({ opId: 'op-x1', profileId: 'x', name: 'X' })]);
    const boot = await sim.bootstrap();
    expect(boot.snapshot['profiles']?.[0]?.['dataEpoch']).toBe('epoch-x');
  });

  it('carries the server-assigned epoch forward on an epoch-less live-profile update', async () => {
    const sim = new SyncServerSim();
    // Creation without an epoch: the first revision is stamped epoch-a.
    await push(sim, [profileOp({ opId: 'op-a1', profileId: 'a', name: 'A' })]);
    // Rename queued BEFORE the creating device pulled its epoch: the payload
    // carries no dataEpoch. The update must not strip the epoch (production
    // preserves data_epoch), otherwise a bootstrapping peer would see an
    // epoch-less profile and could not select it for reconciliation.
    await push(sim, [profileOp({ opId: 'op-a2', profileId: 'a', name: 'A2' })]);

    const boot = await sim.bootstrap();
    const rowA = boot.snapshot['profiles']?.find((r) => r['profileId'] === 'a');
    expect(rowA?.['name']).toBe('A2');
    expect(rowA?.['dataEpoch']).toBe('epoch-a');
  });

  it('preserves a client-provided epoch across updates (additive addition only)', async () => {
    const sim = new SyncServerSim();
    const create = profileOp({ opId: 'op-a1', profileId: 'a', name: 'A' });
    create.fields['dataEpoch'] = 'custom-epoch';
    await push(sim, [create]);
    await push(sim, [profileOp({ opId: 'op-a2', profileId: 'a', name: 'A2' })]);

    const boot = await sim.bootstrap();
    const rowA = boot.snapshot['profiles']?.find((r) => r['profileId'] === 'a');
    expect(rowA?.['dataEpoch']).toBe('custom-epoch');
  });
});

describe('SyncServerSim revival name check (Greptile P2, PR #55)', () => {
  /** A profile delete op: the client tombstones the row (profiles.ts), so
   * the payload carries deleted=true both on the wire and in fields. */
  function deleteOp(op: { opId: string; profileId: string; name: string }): PushOp {
    const built = profileOp(op);
    built.deleted = true;
    built.fields['deleted'] = true;
    return built;
  }

  it('rejects a revival whose name another LIVE profile took (backend parity)', async () => {
    const sim = new SyncServerSim();
    // a is created with name "A" (seq 1), then deleted -> tombstone (seq 2).
    await push(sim, [profileOp({ opId: 'op-a1', profileId: 'a', name: 'A' })]);
    await push(sim, [deleteOp({ opId: 'op-a2', profileId: 'a', name: 'A' })]);
    // While a is tombstoned, b legally takes the name "A" (a is not live).
    await push(sim, [profileOp({ opId: 'op-b1', profileId: 'b', name: 'A' })]);

    // a revives (bound to the tombstone seq 2) with the SAME name. The
    // backend's profile validation applies name uniqueness to EVERY op that
    // makes a row live - a revive included (validateProfileCommit, sync.go) -
    // so the sim must reject instead of storing two live profiles with one
    // name (which would hide client bugs in tests).
    const res = await push(sim, [
      profileOp({ opId: 'op-a3', profileId: 'a', name: 'A', revive: true, baseSeq: 2 }),
    ]);
    expect(res.results[0]).toMatchObject({
      status: 'rejected',
      code: 'PROFILE_NAME_TAKEN',
    });

    // The server state is unchanged: a stays tombstoned, b keeps the name.
    const boot = await sim.bootstrap();
    const rowA = boot.snapshot['profiles']?.find((r) => r['profileId'] === 'a');
    expect(rowA?.['deleted']).toBe(true);
    const rowB = boot.snapshot['profiles']?.find((r) => r['profileId'] === 'b');
    expect(rowB?.['name']).toBe('A');
  });

  it('applies a revival whose name is free (no false rejection)', async () => {
    const sim = new SyncServerSim();
    await push(sim, [profileOp({ opId: 'op-a1', profileId: 'a', name: 'A' })]);
    await push(sim, [deleteOp({ opId: 'op-a2', profileId: 'a', name: 'A' })]);
    // A different live profile holds ANOTHER name: the revival is legal.
    await push(sim, [profileOp({ opId: 'op-b1', profileId: 'b', name: 'B' })]);

    const res = await push(sim, [
      profileOp({ opId: 'op-a3', profileId: 'a', name: 'A', revive: true, baseSeq: 2 }),
    ]);
    expect(res.results[0]).toMatchObject({ status: 'applied' });

    const boot = await sim.bootstrap();
    const rowA = boot.snapshot['profiles']?.find((r) => r['profileId'] === 'a');
    expect(rowA?.['deleted']).toBe(false);
  });
});
