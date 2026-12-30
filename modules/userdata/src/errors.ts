/**
 * User Data module errors (plan 2).
 *
 * Codes are stable strings for the UI/telemetry; messages never embed user
 * data.
 */

export type UserDataErrorCode =
  | 'SCHEMA_VERSION_UNKNOWN'
  | 'SCHEMA_DOWNGRADE'
  | 'OPEN_FAILED'
  | 'INVALID_INPUT'
  /** ADR-039 4: deviceName fails validation (type, control chars, >100 runes). */
  | 'DEVICE_NAME_INVALID'
  | 'QUOTA_EXCEEDED'
  | 'PROFILE_NAME_TAKEN'
  | 'PROFILE_LIMIT_REACHED'
  | 'PROFILE_FAMILY_READONLY'
  | 'PROFILE_NOT_FOUND'
  /**
   * Server signal (spec rule 6): the client cursor is below retained_seq,
   * so incremental sync cannot replay missed changes -> full bootstrap.
   * Raised by the sync transport on pull/push; the engine answers it with
   * POST /v1/sync/bootstrap.
   */
  | 'FULL_RESYNC_REQUIRED'
  /**
   * An in-flight sync run (pull/bootstrap) detected that the store's account
   * database was re-bound (init to a different account / close) while its
   * request was pending: the run is stale and is rejected BEFORE it writes,
   * so account A's changes can never land in account B's database
   * (CodeRabbit Major security, PR #41).
   */
  | 'ACCOUNT_REBOUND'
  /**
   * A reconciliation resolve was requested while no reconciliation is pending
   * (race or caller error; codes are stable for the UI/telemetry).
   */
  | 'RECONCILIATION_NOT_PENDING'
  /**
   * The pending reconciliation changed (consumed or replaced by another
   * decision) between the resolve call's initial read and its write
   * transaction (Greptile P1 / CodeRabbit Major, PR #55): the caller must
   * re-read the context and ask the user again - the stale decision is
   * rejected BEFORE any mutation.
   */
  | 'RECONCILIATION_STALE'
  /**
   * The map decision's local source profile turned out to be SERVER-
   * CONFIRMED (its dataEpoch arrived) before the mapping transaction ran
   * (CodeRabbit Major, PR #55): a successful sibling profile write created
   * this UUID server-side, so the creation-only mapping is invalid - it
   * would delete the local row of a profile that is live server-side. The
   * pending record stays in place; the caller must re-read the context
   * (the profile is no longer a creation-only candidate).
   */
  | 'RECONCILIATION_SUPERSEDED';

export class UserDataError extends Error {
  readonly code: UserDataErrorCode;

  constructor(code: UserDataErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UserDataError';
    this.code = code;
  }
}

/**
 * Wire-коды POST /v1/devices/register (spec 06-Backend, ADR-030 фаза 3).
 * Транспорт маппит HTTP-статусы: 400 invalid_body / invalid_device_id /
 * invalid_name / invalid_platform; 403 forbidden; 409 device_account_conflict;
 * 413 body_too_large; 429 rate_limited.
 */
export type DeviceRegistrationCode =
  | 'invalid_body'
  | 'invalid_device_id'
  | 'invalid_name'
  | 'invalid_platform'
  | 'forbidden'
  | 'device_account_conflict'
  | 'body_too_large'
  | 'rate_limited';

/** Типизированный отказ registerDevice (wire-коды; сообщение без пользовательских данных). */
export class DeviceRegistrationError extends Error {
  readonly code: DeviceRegistrationCode;

  constructor(code: DeviceRegistrationCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DeviceRegistrationError';
    this.code = code;
  }
}

