// POST /uploads/:policy/:grant: the proxied byte route.
//
// @Public() to the session guard because the grant in the path is the
// credential (minted for this user, this size, this type, spent once). The
// CSRF check stays on: csrfGate runs before every body parser and reads
// headers only, so it never reads the upload and needs no exemption.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { Controller, Inject } from '@nestjs/common';
import { Public } from '@noctcore/auth-nestjs';
import { systemClock, type Uploads } from '@noctcore/uploads';
import { InjectUploads, ProxiedUploadRoute, type AcceptedUpload } from '@noctcore/uploads-nestjs';

import { Rows } from './rows';

/** Uploads per client address per minute. */
const PER_MINUTE = 10;

@Public()
@Controller('uploads')
export class UploadRoute extends ProxiedUploadRoute {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    @InjectUploads() uploads: Uploads,
    @Inject(Rows) private readonly rows: Rows,
  ) {
    super(uploads);
  }

  /**
   * An example only: a fixed window per socket address in a map nothing ever
   * prunes. Behind a proxy every client shares the proxy's address, and the
   * map grows with every address it sees. In a real app use @nestjs/throttler
   * (with Redis storage when you run replicas) and set Express `trust proxy`
   * to your hop count so the client address is the real one.
   */
  protected override allow(request: IncomingMessage): boolean {
    const client = request.socket.remoteAddress ?? 'unknown';
    const now = systemClock.now();
    const window = this.hits.get(client);

    if (window === undefined || window.resetAt <= now) {
      this.hits.set(client, { count: 1, resetAt: now + 60_000 });

      return true;
    }

    window.count += 1;

    return window.count <= PER_MINUTE;
  }

  /** Writes the document row. The owner is the key's scope, which the grant bound to the user. */
  protected override accepted({ policy, result, grant }: AcceptedUpload): unknown {
    const owner = this.uploads.parseKey(policy, result.key)?.scope ?? '';
    const id = randomUUID();
    const name = this.rows.takeIntent(grant)?.name ?? 'document';

    this.rows.documents.set(id, {
      id,
      ownerId: owner,
      key: result.key,
      name,
      size: result.size,
      type: result.type,
    });

    return { id, name, size: result.size, type: result.type };
  }
}
