import { describe, expect, it } from 'vitest';

// Runner sanity check: proves `pnpm --filter @omp/mobile test` executes
// vitest and picks up src/**/*.test.ts (task 1 of the mobile TorrServer plan).
describe('vitest runner sanity', () => {
  it('runs tests', () => {
    expect(1 + 1).toBe(2);
  });
});