/**
 * ajv smoke test — audit §9.2 risk: @omp/event-contracts compiles its
 * validator via ajv codegen (new Function) at import time. If Hermes forbids
 * new Function, the import fails immediately (detectable via logcat); this
 * module covers the full validate path on a real device.
 */
import { validateEventEnvelope } from '@omp/event-contracts';

export interface AjvSmokeResult {
  ok: boolean;
  detail: string;
}

const VALID_ENVELOPE = {
  type: 'omp.mobile.smoke',
  schemaVersion: 1,
  source: 'omp.mobile',
  timestamp: new Date().toISOString(),
};

const INVALID_ENVELOPE = {
  type: 'INVALID TYPE',
  schemaVersion: 0,
  source: 'omp.mobile',
};

export function runAjvSmoke(): AjvSmokeResult {
  try {
    const good = validateEventEnvelope(VALID_ENVELOPE);
    if (!good.valid) {
      return {
        ok: false,
        detail: `valid payload rejected: ${good.errors.join('; ')}`,
      };
    }
    const bad = validateEventEnvelope(INVALID_ENVELOPE);
    if (bad.valid) {
      return { ok: false, detail: 'invalid payload accepted' };
    }
    return {
      ok: true,
      detail: `valid accepted; invalid rejected with ${bad.errors.length} error(s)`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `validator threw: ${message}` };
  }
}