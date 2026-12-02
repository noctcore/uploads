// Refusals over the wire: only the public code, never the internal reason.
import { HttpException } from '@nestjs/common';
import { toPublicError, type AuthFailure } from '@noctcore/auth';

const AUTH_STATUS: Readonly<Record<string, number>> = {
  invalid_credentials: 401,
  session_expired: 401,
  rate_limited: 429,
  account_locked: 423,
  forbidden: 403,
};

export function authRefusal(result: AuthFailure): HttpException {
  const error = toPublicError(result);

  return new HttpException({ error }, AUTH_STATUS[error.code] ?? 400);
}

/** An intent or commit the uploads core refused: the reason is safe to show. */
export function uploadRefusal(reason: string, status = 422): HttpException {
  return new HttpException({ error: { code: reason } }, status);
}
