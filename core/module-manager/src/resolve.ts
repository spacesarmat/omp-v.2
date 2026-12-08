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
    const outcome = checkDependencies(current, byId, updates);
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

  // Leftover nodes (in-degree > 0) split into two groups:
  // - members of dependency cycles (SCCs of size >= 2, or self-loops):
  //   marked `failed` with one CYCLE_DETECTED error per cycle;
  // - acyclic dependents blocked by those cycles: kept `blocked`, so a
  //   later resolve() reprocesses them once the cycle is corrected.
  const leftover = processable.filter((m) => !processed.has(m.id));
  const leftoverIds = new Set(leftover.map((m) => m.id));
  const depsOf = (id: string): string[] => {
    const m = byId.get(id);
    return (m?.manifest.dependencies ?? [])
      .map((dep) => dep.id)
      .filter((depId) => leftoverIds.has(depId));
  };
  const cycles = findCycles(
    [...leftoverIds].sort(),
    depsOf,
  );
  const cycleMemberIds = new Set(cycles.flat());
  for (const cycle of cycles) {
    for (const memberId of cycle) {
      updates.set(memberId, 'failed');
    }
    errors.push({
      code: 'CYCLE_DETECTED',
      message: `dependency cycle detected among: ${cycle.join(', ')}`,
      moduleId: cycle[0],
      details: { cycle },
    });
  }
  for (const m of leftover) {
    if (!cycleMemberIds.has(m.id)) {
      updates.set(m.id, 'blocked');
    }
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
  updates: ReadonlyMap<string, ModuleState>,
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
    // Version compatibility is checked first: a dependency that failed for
    // an unrelated reason still owes a DEP_VERSION_MISMATCH error when its
    // version does not satisfy the requested range (SPEC-CORE-P1).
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
    // Effective dependency state, including updates from the current pass:
    // a dependency that failed (e.g. cycle member) or is still blocked keeps
    // this module blocked, so a later resolve() reprocesses it once the
    // dependency recovers. Without this guard a second resolve() pass would
    // promote a dependent onto a failed dependency (version checks alone
    // accept a failed module whose manifest is still registered).
    const effective = updates.get(dep.id) ?? target.state;
    if (effective === 'failed' || effective === 'blocked') {
      return { state: 'blocked' };
    }
  }
  return { state: 'resolved' };
}

/**
 * Tarjan's strongly connected components over a subgraph of dependency
 * edges. An SCC of size >= 2 is a dependency cycle; a single node with a
 * self-edge is also a cycle. Returned components are sorted for
 * deterministic diagnostics.
 */
function findCycles(
  ids: readonly string[],
  depsOf: (id: string) => readonly string[],
): string[][] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let counter = 0;

  const strongConnect = (v: string): void => {
    index.set(v, counter);
    lowlink.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of depsOf(v)) {
      const wIndex = index.get(w);
      if (wIndex === undefined) {
        strongConnect(w);
        const lowV = lowlink.get(v);
        const lowW = lowlink.get(w);
        if (lowV !== undefined && lowW !== undefined) {
          lowlink.set(v, Math.min(lowV, lowW));
        }
      } else if (onStack.has(w)) {
        const lowV = lowlink.get(v);
        if (lowV !== undefined) lowlink.set(v, Math.min(lowV, wIndex));
      }
    }
    const vIndex = index.get(v);
    const vLow = lowlink.get(v);
    if (vIndex === undefined || vLow === undefined || vLow !== vIndex) {
      return;
    }
    const component: string[] = [];
    let w: string | undefined;
    do {
      w = stack.pop();
      if (w === undefined) break;
      onStack.delete(w);
      component.push(w);
    } while (w !== v);
    const isSelfCycle = component.length === 1 && depsOf(v).includes(v);
    if (component.length > 1 || isSelfCycle) {
      cycles.push([...component].sort());
    }
  };

  for (const id of ids) {
    if (!index.has(id)) strongConnect(id);
  }
  cycles.sort((a, b) => (a[0] ?? '') < (b[0] ?? '') ? -1 : 1);
  return cycles;
}