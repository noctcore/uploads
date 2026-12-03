/**
 * The proxied byte route: `POST <your path>/:policy/:grant` with the raw file
 * as the body.
 *
 * The mistakes it exists for:
 *
 * - A global body parser reading the upload before the route sees it. Nest
 *   installs JSON and urlencoded parsers; a multipart or raw parser is one
 *   `app.use` away. The route takes `application/octet-stream` only, a type
 *   neither default parser claims, and a body some parser already read is
 *   answered 500 before the grant is spent, so the misconfiguration is loud
 *   and the user can retry once it is fixed.
 * - A CSRF exemption added "to make uploads work". The grant in the path is
 *   the route's credential, so mark the subclass `@Public()` to the session
 *   guard; the CSRF check stays on. `csrfGate` from `@noctcore/auth-nestjs`
 *   runs ahead of every parser and reads headers only, so it never touches the
 *   body either.
 * - A refused request whose body is drained anyway. Every refusal answers
 *   with `Connection: close`, so Node closes the socket instead of reading the
 *   rest of a body nobody wants. A throw is answered the same way.
 * - An outage answered as a bug. A port that is down (the store, Redis, the
 *   fence, the scanner) reaches the route as `UploadsUnavailableError` and is
 *   answered 503 `unavailable` with its `retryable` flag, every time; any
 *   other throw (a hook of yours, a bug) is 500 `internal`.
 *
 * Length, type and grant checks are the core's (`Uploads.receive`): an exact
 * `Content-Length` equal to the declared size, no `Transfer-Encoding`, the
 * grant spent with one atomic take before the first byte is read, then the
 * same seal as a presigned commit.
 *
 * Express only in 0.x: Fastify answers an unknown content type with 415
 * before any route runs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Inject, Logger, Param, Post, Req, Res } from '@nestjs/common';
import {
  UploadsUnavailableError,
  type Accepted,
  type Policy,
  type ReceiveRefusal,
  type Uploads,
} from '@noctcore/uploads';

import { UPLOADS } from './tokens';

/** What `accepted` receives once an upload is sealed. */
export interface AcceptedUpload {
  readonly policy: Policy;
  readonly result: Accepted;
  /**
   * The grant the upload was sent with. It is spent: use it only to find what
   * your intent handler recorded for it (store and look it up by a hash, never
   * in clear).
   */
  readonly grant: string;
  readonly request: IncomingMessage;
}

/**
 * The status each refusal answers with. The body is `{ error: { code: <reason> } }`.
 * The refusal union may gain members in a minor release; a reason this table
 * does not list answers {@link DEFAULT_REFUSAL_STATUS} (see {@link refusalStatus}).
 */
export const REFUSAL_STATUS: Readonly<Partial<Record<ReceiveRefusal, number>>> = {
  media_type: 415,
  length: 400,
  expired: 403,
  missing: 422,
  size: 422,
  type: 422,
  signature: 422,
  changed: 409,
  infected: 422,
};

/** The status of a refusal reason {@link REFUSAL_STATUS} does not list. */
export const DEFAULT_REFUSAL_STATUS = 422;

/** The status a refusal answers with: its row in {@link REFUSAL_STATUS}, else the default. */
export function refusalStatus(reason: ReceiveRefusal): number {
  return REFUSAL_STATUS[reason] ?? DEFAULT_REFUSAL_STATUS;
}

const OCTET_STREAM = 'application/octet-stream';

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];

  return Array.isArray(value) ? value.join(', ') : value;
}

function isOctetStream(contentType: string | undefined): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === OCTET_STREAM;
}

/**
 * True when something read the body before the route: an ended stream, a
 * stream that handed out data, or body-parser's own `_body` mark.
 */
function bodyWasRead(request: IncomingMessage): boolean {
  return (
    request.readableEnded ||
    request.readableDidRead ||
    (request as IncomingMessage & { _body?: unknown })._body === true
  );
}

function send(response: ServerResponse, status: number, body: unknown, close: boolean): void {
  const payload = JSON.stringify(body ?? null);

  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Length', Buffer.byteLength(payload));

  if (close) response.setHeader('Connection', 'close');

  response.end(payload);
}

function refuse(response: ServerResponse, status: number, code: string): void {
  send(response, status, { error: { code } }, true);
}

/**
 * Extend it with your own path and decorators:
 *
 * ```ts
 * @Public()              // the grant is the credential; CSRF stays on
 * @Controller('uploads') // POST /uploads/:policy/:grant
 * export class UploadRoute extends ProxiedUploadRoute {}
 * ```
 *
 * Override `allow` to rate limit and `accepted` to record the upload; do not
 * override `upload`, which carries the route.
 */
export abstract class ProxiedUploadRoute {
  protected readonly logger = new Logger('ProxiedUploadRoute');

  constructor(@Inject(UPLOADS) protected readonly uploads: Uploads) {}

  @Post(':policy/:grant')
  async upload(
    @Param('policy') policyName: string,
    @Param('grant') grant: string,
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const policy = this.uploads.policies.find(
      (candidate) => candidate.name === policyName && candidate.shapes.includes('proxied'),
    );

    if (policy === undefined) return refuse(response, 404, 'not_found');

    try {
      await this.#handle(policy, grant, request, response);
    } catch (error) {
      // A throw from allow, receive or accepted: answer like any other
      // refusal, with Connection: close, so the body is not drained. An
      // outage is 503 with its retryable flag; anything else is 500. The
      // error is logged, never sent.
      const outage = error instanceof UploadsUnavailableError ? error : null;

      this.logger.error(outage === null ? 'The upload route failed' : 'An upload port is down', {
        policy: policy.name,
        source: outage?.source ?? null,
        error: error instanceof Error ? error.message : String(error),
      });

      if (response.headersSent) response.destroy();
      else if (outage !== null)
        send(response, 503, { error: { code: 'unavailable', retryable: outage.retryable } }, true);
      else refuse(response, 500, 'internal');
    }
  }

  // A real private name, not a TypeScript `private`: a subclass (or plain JS)
  // that defines its own `handle` neither collides with it nor replaces the
  // route body.
  async #handle(
    policy: Policy,
    grant: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!(await this.allow(request, policy))) return refuse(response, 429, 'rate_limited');

    const contentType = header(request, 'content-type');

    if (isOctetStream(contentType) && bodyWasRead(request)) {
      this.logger.error('A body parser read the upload body before the upload route', {
        policy: policy.name,
      });

      return refuse(response, 500, 'body_consumed');
    }

    const result = await this.uploads.receive(policy, {
      grant,
      contentType,
      contentLength: header(request, 'content-length'),
      transferEncoding: header(request, 'transfer-encoding'),
      body: request,
    });

    if (!result.ok) return refuse(response, refusalStatus(result.reason), result.reason);

    send(response, 201, await this.#accepted({ policy, result, grant, request }), false);
  }

  /**
   * Runs the app's `accepted`. The upload is sealed and the grant spent by
   * now, so an outage it throws (a delete or a read through the uploads
   * instance) cannot be fixed by sending the same request again: the retry
   * would meet an expired grant. It is answered as not retryable.
   */
  async #accepted(upload: AcceptedUpload): Promise<unknown> {
    try {
      return await this.accepted(upload);
    } catch (error) {
      throw error instanceof UploadsUnavailableError ? error.withRetryable(false) : error;
    }
  }

  /**
   * Runs before anything else on every request: return false to answer 429.
   * The place for a per-client rate limit (the grant already caps each upload
   * to one use and one size). Default: allow.
   */
  protected allow(_request: IncomingMessage, _policy: Policy): boolean | Promise<boolean> {
    return true;
  }

  /**
   * Runs once an upload is sealed; its return value is the 201 body. Record
   * the key in your database here. Default: `{ key, size, type }`.
   *
   * If it throws, the upload is already sealed: the client gets a 500, the
   * grant is spent, and the sealed object is not deleted; nothing claims it
   * until the orphan reconciler finds it after its age floor. Keep the work
   * here small and retry-safe, or catch your own failure and answer with it.
   * An `UploadsUnavailableError` thrown here is answered 503 with
   * `retryable: false`, because the retry would find the grant spent.
   */
  protected accepted(upload: AcceptedUpload): unknown {
    const { key, size, type } = upload.result;

    return { key, size, type };
  }
}
