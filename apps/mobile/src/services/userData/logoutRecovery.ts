// CodeRabbit PR #106: recovery after a failed logout that kept the session.
//
// onBeforeLogout stops and closes the account userdata runtime before
// auth.logout(). When auth.logout() fails before clearing the session (for
// example the durable reset-marker write rejects), the session stays in
// memory and the runtime must start again so pending operations keep syncing.
//
// The decision and the action are plain functions over narrow interfaces, so
// the flow is unit-testable without React Native.

export interface LogoutRecoveryAuth {
  getSession(): { token: string } | null;
}

export interface LogoutRecoveryUserData {
  start(reason: 'account-login'): void;
}

/** True only when the session is still in memory after a failed logout. */
export function shouldRestartAccountUserData(
  session: { token: string } | null,
): boolean {
  return session !== null;
}

/**
 * Starts account userdata again when a failed logout kept the session.
 * Returns true when the restart was requested.
 */
export function recoverAfterFailedLogout(
  auth: LogoutRecoveryAuth,
  userData: LogoutRecoveryUserData,
): boolean {
  if (!shouldRestartAccountUserData(auth.getSession())) return false;
  userData.start('account-login');
  return true;
}
