// Refusals over the wire: only the public code, never the internal reason.
import type { ServerResponse } from 'node:http';

import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { toPublicError, type AuthFailure } from '@noctcore/auth';
import { UploadsUnavailableError } from '@noctcore/uploads';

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

/**
 * A port the uploads core depends on is down (the store, Redis, the scanner):
 * 503 with the retryable flag, the way the proxied upload route answers it,
 * never a 500. The cause is logged, never sent.
 */
@Catch(UploadsUnavailableError)
export class UploadsUnavailableFilter implements ExceptionFilter<UploadsUnavailableError> {
  private readonly logger = new Logger(UploadsUnavailableFilter.name);

  catch(error: UploadsUnavailableError, host: ArgumentsHost): void {
    this.logger.error('An upload port is down', { source: error.source, error: error.message });

    const response = host.switchToHttp().getResponse<ServerResponse>();

    // A body already started (a stream cut by the outage): a status and a JSON
    // body can no longer be written, so end the connection instead.
    if (response.headersSent) {
      response.destroy();

      return;
    }

    const payload = JSON.stringify({ error: { code: 'unavailable', retryable: error.retryable } });

    response.statusCode = 503;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(payload);
  }
}
