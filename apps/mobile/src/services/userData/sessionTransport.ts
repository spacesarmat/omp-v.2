// CodeRabbit PR #106: bind each SyncEngine's transport to the backend and
// session that issued it. The transport resolves its Bearer token from the
// snapshot taken when the engine was created, not from the live auth session.
// When the session or base URL changes, the bound getToken returns null
// (NO_TOKEN) and the fetch port also rejects a stale token, so an old
// engine's in-flight round cannot send old outbox data to a newer backend or
// account.

import { createUserDataTransport, type UserDataTransport } from '@omp/userdata-transport';
import type { BackendAuth } from '../backendAuth';
import { createFetchPort } from './fetchPort';

export interface SessionBinding {
  token: string;
  accountId: string;
  baseUrl: string;
}

export interface CreateSessionBoundTransportOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export function createSessionBoundTransport(
  auth: Pick<BackendAuth, 'getSession' | 'getBaseUrl'>,
  binding: SessionBinding,
  options: CreateSessionBoundTransportOptions = {},
): UserDataTransport {
  function sessionMatches(): boolean {
    const live = auth.getSession();
    return (
      live !== null &&
      live.token === binding.token &&
      live.accountId === binding.accountId &&
      auth.getBaseUrl() === binding.baseUrl
    );
  }
  return createUserDataTransport({
    port: createFetchPort({
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      getBaseUrl: () => auth.getBaseUrl(),
      getToken: () => auth.getSession()?.token ?? null,
    }),
    getToken: () => (sessionMatches() ? binding.token : null),
  });
}
