// Offline helper (owner 2026-12-30): the shared TMDB client rejects with
// 'tmdb:network' when fetch throws (no connection, DNS, timeout); every other
// rejection is an HTTP/parse/key error. Screens use this to show a clear
// "no network" message with retry instead of a generic load failure.
export function isTmdbNetworkError(error: unknown): boolean {
  return error instanceof Error && error.message === 'tmdb:network';
}
