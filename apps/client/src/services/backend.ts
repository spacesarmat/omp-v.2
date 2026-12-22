// Backend services composition root (app-wiring spec Task 6).
// Single place where the auth client, the user-data transport and the
// persisted session/device/config stores are wired together.
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread, no async/await; Promise .then chains.

import { createBackendConfig, type BackendConfig } from '../config/backendConfig';
import { createDeviceIdStore, type DeviceIdStore } from '../session/deviceId';
import { createSessionStore, type SessionStore } from '../session/sessionStore';
import type { Platform } from '../platform/platform';
import type { StorageLike } from '../settings/settings';
import { APP_VERSION } from '../version';
import { createAuthClient, type AuthClient } from '../auth/authClient';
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
  login(email: string, code: string): Promise<void>;
  waitForLoginRegistration(): Promise<void>;
  ensureDeviceRegistered(): Promise<void>;
  getRegistrationError(): Error | null;
  logout(): Promise<void>;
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
  const port = opts.port ?? createXhrPort({ timeoutMs: BACKEND_TIMEOUT_MS });
  const config = createBackendConfig({ storage });
  const session = createSessionStore({ storage });
  const deviceId = createDeviceIdStore({ storage, uuid: opts.uuid });

  const getToken = (): string | null | undefined => {
    const current = session.get();
    return current === null ? null : current.token;
  };

  const transport = createUserDataTransport({
    port,
    getToken,
    clientVersion: APP_VERSION,
    baseUrl: config.get().baseUrl,
  });

  const auth = createAuthClient({ port, getToken });

  let loginRegistration: Promise<void> | undefined;
  let registrationError: Error | null = null;

  function performRegistration(): Promise<void> {
    return transport
      .registerDevice({
        deviceId: deviceId.get(),
        name: 'OMP ' + platform,
        platform: platform,
      })
      .then(() => {
        registrationError = null;
      })
      .catch((error) => {
        registrationError = error;
      });
  }

  return {
    session: session,
    config: config,
    deviceId: deviceId,
    auth: auth,
    transport: transport,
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
    logout(): Promise<void> {
      return auth
        .logout()
        .then(() => {
          session.clear();
        })
        .catch(() => {
          session.clear();
        });
    },
  };
}
