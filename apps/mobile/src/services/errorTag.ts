// Error classification for console diagnostics (task 16 carry, task 13
// review (6)): swallowed flow errors (wiring preload, AuthModal submit,
// «Доверять» retry) are logged as a TAG ONLY - AuthError / TorrServerError
// codes and Error.name. Messages are never logged: they may carry request
// data, URLs or credentials-adjacent context (ADR-023 hygiene).
import { TorrServerError } from '@omp/torrserver';
import { AuthError } from './backendAuth';

export function errorTag(error: unknown): string {
  if (error instanceof AuthError) return error.code;
  if (error instanceof TorrServerError) return error.code;
  if (error instanceof Error) return error.name;
  return 'unknown';
}