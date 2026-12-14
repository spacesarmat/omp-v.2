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
  | 'QUOTA_EXCEEDED'
  | 'PROFILE_NAME_TAKEN'
  | 'PROFILE_LIMIT_REACHED'
  | 'PROFILE_FAMILY_READONLY'
  | 'PROFILE_NOT_FOUND';

export class UserDataError extends Error {
  readonly code: UserDataErrorCode;

  constructor(code: UserDataErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UserDataError';
    this.code = code;
  }
}
