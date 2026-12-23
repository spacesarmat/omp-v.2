// App-local CSPRNG source shared across apps/client (app-wiring slice 2).
// Chromium 53 baseline: bare `crypto` is window-scope and available there;
// `globalThis` and `crypto.randomUUID` are NOT (Chrome 71+), so app code
// injects this source explicitly instead of using @omp/userdata defaults.
// Fail-closed: no CSPRNG means no usable value; never Math.random.

/** Fills `dest` with cryptographically secure random bytes (CSPRNG). */
export function appRandomSource(dest: Uint8Array): void {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(dest);
    return;
  }
  // Fail-closed: no CSPRNG means no usable device id (same contract as before).
  throw new Error('device-id store: crypto.getRandomValues is unavailable');
}
