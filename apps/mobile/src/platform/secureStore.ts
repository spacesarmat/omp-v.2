// Secure secret store (mobile, plan task 8): the platform SecretStore impl
// for @omp/torrserver's SecretStore contract (put/get/delete, async,
// undefined-get). Android Keystore / iOS Keychain via react-native-keychain
// (ADR-023 §4: TorrServer Basic creds and session tokens live ONLY in the
// platform secure store; records keep an opaque secretRef).
//
// Dependency Control (npm view + GitHub, evaluated 2026-12-26):
//
// | candidate                 | last release            | license | RN 0.89 / React 19                                      | verdict    |
// | ------------------------- | ----------------------- | ------- | -------------------------------------------------------- | ---------- |
// | react-native-keychain     | 11.0.0 (2026-11-06)     | MIT     | peerDeps react>=19.1.1, react-native>=0.82.0 (satisfied:| ACCEPTED   |
// |                           |                         |         | app runs react 19.3.0 / RN 0.89.0); v11 = TurboModules + |            |
// |                           |                         |         | New Architecture only, matching RN 0.89; repo push       |            |
// |                           |                         |         | 2026-12-14, 187 open issues, actively maintained         |            |
// | react-native-secure-store | 1.0.3 (2022-05-14)      | MIT     | peerDeps react-native "*" only; unmaintained ~4.5 years  | rejected   |
// | expo-secure-store         | 58.0.4 (2026-12-16)     | MIT     | peerDeps expo "*" only - this is a bare RN app (no expo) | rejected   |
//
// Fallback (native TurboModule OmpSecureStore, Kotlin/Keystore) NOT needed:
// react-native-keychain passes every check. Android minSdk requirement 23 is
// satisfied (apps/mobile android minSdkVersion = 24). Verified API surface
// against the installed 11.0.0 d.ts: setGenericPassword(username, password,
// {service}) -> false | Result; getGenericPassword({service}) -> false |
// UserCredentials; resetGenericPassword({service}) -> boolean.
//
// Mapping: SecretStore.ref -> generic-password `service`; secret -> `password`
// under a fixed username (keychain entries are service-keyed; the ref already
// namespaces secrets, e.g. 'omp.backend.session', 'torrserver-source/<id>/...').
// Error policy: put REJECTS when the library resolves false (a dangling
// secretRef must never be recorded by callers); get maps false -> undefined
// and propagates access errors (backendAuth.init guards); delete propagates
// rejects - on Android a missing item resolves true, only real Keystore
// errors reject, so logout cannot silently keep a token.
import type { SecretStore } from '@omp/torrserver';
import {
  getGenericPassword,
  resetGenericPassword,
  setGenericPassword,
} from 'react-native-keychain';

/** Fixed keychain username; the ref/service key namespaces the secret. */
const USERNAME = 'omp';

export async function createSecureSecretStore(): Promise<SecretStore> {
  return {
    put: async (ref: string, secret: string): Promise<void> => {
      const result = await setGenericPassword(USERNAME, secret, { service: ref });
      if (result === false) {
        throw new Error('secure store: keychain write failed for ' + ref);
      }
    },
    get: async (ref: string): Promise<string | undefined> => {
      const credentials = await getGenericPassword({ service: ref });
      return credentials === false ? undefined : credentials.password;
    },
    delete: async (ref: string): Promise<void> => {
      // Android: missing item resolves true; only real errors reject (and
      // propagate). The boolean carries no extra signal worth branching on.
      await resetGenericPassword({ service: ref });
    },
  };
}