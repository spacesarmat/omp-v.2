export type ModuleState =
  | 'discovered'
  | 'validated'
  | 'resolved'
  | 'initialized'
  | 'active'
  | 'disabled'
  | 'failed'
  | 'incompatible'
  | 'blocked';

export const LIFECYCLE_TRANSITIONS: Record<
  ModuleState,
  readonly ModuleState[]
> = {
  discovered: ['validated', 'failed', 'incompatible'],
  validated: ['resolved', 'blocked', 'failed'],
  resolved: ['initialized', 'failed'],
  initialized: ['active', 'disabled', 'failed'],
  active: ['disabled', 'failed'],
  disabled: ['initialized', 'failed'],
  failed: [],
  incompatible: [],
  blocked: ['validated', 'failed'],
};

export function canTransition(from: ModuleState, to: ModuleState): boolean {
  return LIFECYCLE_TRANSITIONS[from].includes(to);
}
