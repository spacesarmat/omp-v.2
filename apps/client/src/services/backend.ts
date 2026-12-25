// Backend services composition root (app-wiring spec Task 6).
// Single place where the auth client, the user-data transport and the
// persisted session/device/config stores are wired together.
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread, no async/await; Promise .then chains.

import { createBackendConfig, type BackendConfig, createPrefixedPort } from '../config/backendConfig';
import { createDeviceIdStore, type DeviceIdStore } from '../session/deviceId';
import { createSessionStore, type SessionStore } from '../session/sessionStore';
import type { Platform } from '../platform/platform';
import type { StorageLike } from '../settings/settings';
import { APP_VERSION } from '../version';
import { createAuthClient, type AuthClient } from '../auth/authClient';
import { createPairingClient, type PairingClient } from './pairingClient';
import {
  createXhrPort,
  createUserDataTransport,
  type HttpPort,
  type UserDataTransport,
} from '@omp/userdata-transport';

export const BACKEND_TIMEOUT_MS = 15000;

export interface BackendServices {
  session: SessionStore;
  config: BackendConfig;
  deviceId: DeviceIdStore;
  auth: AuthClient;
  transport: UserDataTransport;
  /** ADR-021 pairing transport (re-pairing slice): same prefixed port +
   *  session token as auth/transport. */
  pairing: PairingClient;
  login(email: string, code: string): Promise<void>;
  waitForLoginRegistration(): Promise<void>;
  ensureDeviceRegistered(): Promise<void>;
  getRegistrationError(): Error | null;
  registrationPending(): boolean;
  getLogoutError(): Error | null;
  logout(): Promise<void>;
  subscribeRegistration(listener: (error: Error | null) => void): () => void;
}

export interface CreateBackendServicesOptions {
  storage?: StorageLike;
  platform: Platform;
  port?: HttpPort;
  uuid?: () => string;
}

export function createBackendServices(
  opts: CreateBackendServicesOptions,
): BackendServices {
  const storage = opts.storage;
  const platform = opts.platform;
  const port = opts.port || createXhrPort({ timeoutMs: BACKEND_TIMEOUT_MS });
  const config = createBackendConfig({ storage });
  const baseUrl = config.get().baseUrl;
  // One prefixed port for ALL backend calls (transport AND auth) so that
  // login/logout/code requests also reach the configured backend, not only
  // the page origin (Greptile P1).
  const apiPort = createPrefixedPort(baseUrl, port);
  const session = createSessionStore({ storage });
  const deviceId = createDeviceIdStore({ storage, uuid: opts.uuid });

  const getToken = (): string | null | undefined => {
    const current = session.get();
    return current === null ? null : current.token;
  };

  const transport = createUserDataTransport({
    port: apiPort,
    getToken,
    clientVersion: APP_VERSION,
    // apiPort already prefixes baseUrl; keep transport's own prefix empty
    // to avoid doubling it.
    baseUrl: '',
  });

  const auth = createAuthClient({ port: apiPort, getToken });

  // ADR-021 pairing transport (re-pairing slice): the SAME prefixed port +
  // session token as auth/transport (backend.ts:54-57 precedent).
  const pairing = createPairingClient({
    port: apiPort,
    getToken: () => {
      const t = getToken();
      return t === undefined ? null : t;
    },
    now: function (): number {
      return Date.now();
    },
  });

  let loginRegistration: Promise<void> | undefined;
  let registrationError: Error | null = null;
  let registrationPendingFlag = false;
  let logoutError: Error | null = null;
  const registrationListeners: Array<(error: Error | null) => void> = [];

  function notifyRegistration(): void {
    for (let i = 0; i < registrationListeners.length; i += 1) {
      const cb = registrationListeners[i];
      if (cb !== undefined) {
        cb(registrationError);
      }
    }
  }

  function performRegistration(): Promise<void> {
    // QR-paired sessions carry a DEVICE token (ADR-031): POST
    // /v1/devices/register is session-only and rejects device tokens
    // with 403 (handler.go: "a device token must never re-register - not
    // even its own"). The device row was created by approve, so there is
    // nothing to register - resolve cleanly so the startup path proceeds
    // to sync instead of blocking on registrationError (Greptile PR #79).
    const current = session.get();
    if (current !== null && current.tokenKind === 'device') {
      registrationError = null;
      notifyRegistration();
      return Promise.resolve();
    }
    registrationPendingFlag = true;
    return transport
      .registerDevice({
        deviceId: deviceId.get(),
        name: 'OMP ' + platform,
        platform: platform,
      })
      .then(() => {
        registrationError = null;
        registrationPendingFlag = false;
        notifyRegistration();
      })
      .catch((error) => {
        registrationError = error;
        registrationPendingFlag = false;
        notifyRegistration();
      });
  }

  // Clear the local session after a logout attempt and record a failed clear.
  // A failed clear is the most severe logout outcome (the token would remain
  // on disk — shared-TV hazard), so it takes precedence over an already
  // recorded server-revoke failure.
  function clearSessionAndRecord(): void {
    const cleared = session.clear();
    if (!cleared) {
      logoutError = new Error(
        'logout: session could not be erased from storage',
      );
    }
  }

  return {
    session: session,
    config: config,
    deviceId: deviceId,
    auth: auth,
    transport: transport,
    pairing: pairing,
    login(email: string, code: string): Promise<void> {
      return auth
        .verifyEmailCode(email, code)
        .then((sessionResult) => {
          session.set(sessionResult);
        })
        .then(() => {
          // Registration is started but NOT awaited: login resolves once the
          // session is saved. Use waitForLoginRegistration() to observe it.
          loginRegistration = performRegistration();
        });
    },
    waitForLoginRegistration(): Promise<void> {
      return loginRegistration === undefined
        ? Promise.resolve()
        : loginRegistration;
    },
    ensureDeviceRegistered: performRegistration,
    getRegistrationError(): Error | null {
      return registrationError;
    },
    registrationPending(): boolean {
      return registrationPendingFlag;
    },
    logout(): Promise<void> {
      // Revoke server-side first (a persisted-but-revoked token is useless),
      // then clear local storage (spec §2). Failures are recorded for the
      // caller to surface via getLogoutError() instead of being swallowed:
      // a network/HTTP revoke failure still clears locally (fail-safe) and is
      // recorded; a failed storage clear is recorded too (shared-TV hazard —
      // the token would otherwise remain on disk).
      logoutError = null;
      // CodeRabbit PR #79: QR-paired sessions carry a DEVICE token
      // (ADR-031). POST /v1/auth/logout is session-only and answers 401
      // for device tokens (auth/handler.go:315-317), so a device session
      // must self-revoke via DELETE /v1/devices/{deviceId} (devices.go
      // actor rule: a device token may revoke only its own row). Sessions
      // paired before deviceId existed fall back to auth.logout() - the
      // fail-safe path records the 401 and still clears local storage.
      const current = session.get();
      const revoke =
        current !== null && current.tokenKind === 'device' && current.deviceId
          ? auth.logoutDevice(current.deviceId)
          : auth.logout();
      return revoke.then(
        () => {
          clearSessionAndRecord();
        },
        (error) => {
          // revoke always rejects with an AuthError (an Error); the
          // defensive conversion keeps the recorded value type-safe for any
          // rejection cause.
          logoutError =
            error instanceof Error
              ? error
              : new Error('logout: server revoke failed');
          clearSessionAndRecord();
        },
      );
    },
    getLogoutError(): Error | null {
      return logoutError;
    },
    subscribeRegistration(
      listener: (error: Error | null) => void,
    ): () => void {
      registrationListeners.push(listener);
      // Deliver current state immediately so the subscriber renders correctly.
      listener(registrationError);
      return () => {
        const at = registrationListeners.indexOf(listener);
        if (at !== -1) {
          registrationListeners.splice(at, 1);
        }
      };
    },
  };
}
