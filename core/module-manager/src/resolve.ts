import { satisfies } from 'semver';
import type { ModuleManifest, ModuleState } from '@omp/module-contracts';
import type { OmpError } from '@omp/diagnostics';

export interface ResolveInput {
  readonly id: string;
  readonly manifest: ModuleManifest;
  readonly state: ModuleState;
}

export interface ResolveResult {
  /** Primary error first; remaining errors follow in processing order. */
  readonly errors: OmpError[];
  /** New state for every processed module (id -> state). */
  readonly updates: Map<string, ModuleState>;
  /** Total modules in `resolved` state after resolution. */
  readonly resolvedCount: number;
}

/**
 * Topological resolution (Kahn's algorithm) over registered modules.
 *
 * Only `validated` and `blocked` modules are processed; all other states
 * (resolved/initialized/active/failed/...) are terminal for this pass,
 * which makes the function re-entrant. Dependency edges among processed
 * modules drive the topological order; edges to already-registered modules
 * (any state) are still version-checked.
 */
export function resolveDependencies(
  modules: readonly ResolveInput[],
): ResolveResult {
  const errors: OmpError[] = [];
  const updates = new Map<string, ModuleState>();

  const byId = new Map<string, ResolveInput>();
  for (const m of modules) byId.set(m.id, m);

  const processable = modules.filter(
    (m) => m.state === 'validated' || m.state === 'blocked',
  );
  const processableIds = new Set(processable.map((m) => m.id));

  // inDegree[a] = number of processable dependencies a waits for.
  const inDegree = new Map<string, number>();
  // dependents[b] = list of a's waiting for b (duplicates preserved).
  const dependents = new Map<string, string[]>();
  for (const m of processable) inDegree.set(m.id, 0);
  for (const a of processable) {
    for (const dep of a.manifest.dependencies ?? []) {
      if (processableIds.has(dep.id)) {
        inDegree.set(a.id, (inDegree.get(a.id) ?? 0) + 1);
        const list = dependents.get(dep.id);
        if (list === undefined) dependents.set(dep.id, [a.id]);
        else list.push(a.id);
      }
    }
  }

  const queue: string[] = processable
    .filter((m) => inDegree.get(m.id) === 0)
    .map((m) => m.id);
  const processed = new Set<string>();

  let id = queue.shift();
  while (id !== undefined) {
    const current = byId.get(id);
    if (current === undefined) {
      // Queue ids always come from `processable` (a subset of byId keys),
      // so this cannot happen; the guard keeps the lookup type-safe without
      // an `as` cast that would silently rot if the queue logic changes.
      id = queue.shift();
      continue;
    }
    const outcome = checkDependencies(current, byId);
    processed.add(id);
    if (outcome.error !== undefined) errors.push(outcome.error);
    updates.set(id, outcome.state);
    for (const dependentId of dependents.get(id) ?? []) {
      const next = (inDegree.get(dependentId) ?? 0) - 1;
      inDegree.set(dependentId, next);
      if (next === 0) queue.push(dependentId);
    }
    id = queue.shift();
  }

  // Leftover nodes with in-degree > 0 form cycles.
  const leftover = processable
    .filter((m) => !processed.has(m.id))
    .map((m) => m.id)
    .sort();
  for (const cycleId of leftover) {
    updates.set(cycleId, 'failed');
    errors.push({
      code: 'CYCLE_DETECTED',
      message: `dependency cycle detected among: ${leftover.join(', ')}`,
      moduleId: cycleId,
      details: { cycle: leftover },
    });
  }

  const resolvedCount = modules.filter((m) => {
    const state = updates.get(m.id) ?? m.state;
    return state === 'resolved';
  }).length;

  return { errors, updates, resolvedCount };
}

function checkDependencies(
  current: ResolveInput,
  byId: ReadonlyMap<string, ResolveInput>,
): { state: ModuleState; error?: OmpError } {
  for (const dep of current.manifest.dependencies ?? []) {
    const target = byId.get(dep.id);
    if (target === undefined) {
      return {
        state: 'blocked',
        error: {
          code: 'DEP_NOT_FOUND',
          message: `dependency '${dep.id}' is not registered`,
          moduleId: current.id,
          details: { depId: dep.id },
        },
      };
    }
    if (!satisfies(target.manifest.version, dep.version)) {
      return {
        state: 'failed',
        error: {
          code: 'DEP_VERSION_MISMATCH',
          message: `dependency '${dep.id}' version ${target.manifest.version} does not satisfy '${dep.version}'`,
          moduleId: current.id,
          details: {
            depId: dep.id,
            range: dep.version,
            resolvedVersion: target.manifest.version,
          },
        },
      };
    }
  }
  return { state: 'resolved' };
}