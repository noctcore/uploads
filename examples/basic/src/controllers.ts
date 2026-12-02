// The routes. Every one needs a session unless it says @Public(), and every
// unsafe one passes the CSRF check (csrfGate, mounted in app.ts).
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { RequestMeta } from '@noctcore/auth';
import { AUTH, AuthMeta, CurrentUser, Public, SessionCookies } from '@noctcore/auth-nestjs';
import { displayName, type Uploads } from '@noctcore/uploads';
import { InjectUploads } from '@noctcore/uploads-nestjs';

import type { AppAuth } from './auth';
import { authRefusal, uploadRefusal } from './errors';
import { avatar, document } from './policies';
import { Rows } from './rows';

type User = { readonly id: string; readonly email: string };
type Credentials = { email?: unknown; password?: unknown };
type IntentBody = { size?: unknown; type?: unknown; md5?: unknown; name?: unknown };

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' ? value : Number.NaN);

/** The prefix the proxied upload route is mounted under (see upload.route.ts). */
export const UPLOAD_ROUTE = '/uploads';

@Controller('health')
export class HealthController {
  @Public()
  @Get()
  check() {
    return { ok: true };
  }
}

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AUTH) private readonly auth: AppAuth,
    @Inject(SessionCookies) private readonly cookies: SessionCookies,
  ) {}

  /** The page's first call: who is signed in, and (through csrfGate) a CSRF cookie. */
  @Public()
  @Get('session')
  session(@CurrentUser() user: User | null) {
    return { user: user ? { id: user.id, email: user.email } : null };
  }

  @Public()
  @Post('register')
  async register(@Body() body: Credentials, @AuthMeta() meta: RequestMeta) {
    const result = await this.auth.register({
      email: str(body.email),
      password: str(body.password),
      meta,
    });

    if (!result.ok) throw authRefusal(result);

    return { status: 'registered' };
  }

  @Public()
  @Post('login')
  async login(
    @Body() body: Credentials,
    @AuthMeta() meta: RequestMeta,
    @Req() req: { headers: { cookie?: string } },
    @Res({ passthrough: true }) res: unknown,
  ) {
    const result = await this.auth.login({
      email: str(body.email),
      password: str(body.password),
      rememberMe: false,
      deviceToken: this.auth.readDeviceToken(req.headers.cookie),
      meta,
    });

    if (!result.ok) throw authRefusal(result);

    if (result.value.kind === 'challenge') throw uploadRefusal('challenge_unsupported', 400);

    return this.cookies.set(res, result.value.session);
  }

  @Public()
  @Post('logout')
  logout(@Req() req: unknown, @Res({ passthrough: true }) res: unknown) {
    return this.cookies.signOut(req, res);
  }
}

/** Presigned: the browser uploads to the bucket with what the intent returns, then commits. */
@Controller('avatar')
export class AvatarController {
  constructor(
    @InjectUploads() private readonly uploads: Uploads,
    @Inject(Rows) private readonly rows: Rows,
  ) {}

  @Post('intent')
  async intent(@Body() body: IntentBody, @CurrentUser() user: User) {
    const md5 = str(body.md5);

    const result = await this.uploads.intent(avatar, {
      principalId: user.id,
      scope: user.id,
      size: num(body.size),
      type: str(body.type),
      ...(md5 === '' ? {} : { md5 }),
    });

    if (!result.ok) throw uploadRefusal(result.reason);

    return { grant: result.grant, expiresAt: result.expiresAt, upload: result.upload };
  }

  @Post('commit')
  async commit(@Body() body: { grant?: unknown }, @CurrentUser() user: User) {
    const result = await this.uploads.commit(avatar, {
      grant: str(body.grant),
      principalId: user.id,
    });

    if (!result.ok) throw uploadRefusal(result.reason);

    const previous = this.rows.avatars.get(user.id);

    this.rows.avatars.set(user.id, result.key);

    // The row moved first, so a failed delete leaves an orphan for the
    // reconciler, never a row pointing at nothing.
    const old =
      previous === undefined ? null : this.uploads.parseKey(avatar, previous)?.ownedBy(user.id);

    if (old) await this.uploads.delete(avatar, old);

    return { key: result.key, size: result.size, type: result.type };
  }

  /** A short-lived link with the type and disposition pinned. */
  @Get()
  async url(@CurrentUser() user: User) {
    const stored = this.rows.avatars.get(user.id);

    // The instance's parseKey: the owned key comes from the same loaded copy
    // of the core the download checks it against.
    const owned =
      stored === undefined ? null : this.uploads.parseKey(avatar, stored)?.ownedBy(user.id);

    if (!owned) return { url: null };

    return { url: await this.uploads.downloadUrl(avatar, owned) };
  }
}

/** Proxied: the browser posts the raw file to the upload route with the grant in the path. */
@Controller('documents')
export class DocumentController {
  private readonly logger = new Logger(DocumentController.name);

  constructor(
    @InjectUploads() private readonly uploads: Uploads,
    @Inject(Rows) private readonly rows: Rows,
  ) {}

  @Post('intent')
  async intent(@Body() body: IntentBody, @CurrentUser() user: User) {
    const result = await this.uploads.intent(document, {
      principalId: user.id,
      scope: user.id,
      size: num(body.size),
      type: str(body.type),
    });

    if (!result.ok) throw uploadRefusal(result.reason);

    this.rows.rememberIntent(result.grant, displayName(body.name, 'document'));

    return {
      expiresAt: result.expiresAt,
      upload: { ...result.upload, path: `${UPLOAD_ROUTE}/${document.name}/${result.grant}` },
    };
  }

  @Get()
  list(@CurrentUser() user: User) {
    return {
      documents: this.rows
        .documentsOf(user.id)
        .map(({ id, name, size, type }) => ({ id, name, size, type })),
    };
  }

  /** Deletes one document: the row is the authorization, as for downloads. */
  @Delete(':id')
  async remove(@Param('id') id: string, @CurrentUser() user: User) {
    const row = this.rows.documents.get(id);

    const owned =
      row?.ownerId === user.id ? this.uploads.parseKey(document, row.key)?.ownedBy(user.id) : null;

    if (!owned) throw new NotFoundException({ error: { code: 'not_found' } });

    this.rows.documents.delete(id);

    return { deleted: await this.uploads.delete(document, owned) };
  }

  /** Streams the file through the API with attachment, nosniff and a sandbox CSP. */
  @Get(':id/download')
  async download(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const row = this.rows.documents.get(id);

    // The row is the authorization: it names the owner, and ownedBy checks the
    // key really is under that owner's scope.
    const owned =
      row?.ownerId === user.id ? this.uploads.parseKey(document, row.key)?.ownedBy(user.id) : null;

    const found = owned
      ? await this.uploads.openDownload(document, owned, { filename: row?.name ?? 'document' })
      : null;

    if (!found) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { code: 'not_found' } }));

      return;
    }

    res.writeHead(200, found.headers);

    // pipeline, not pipe: a store error or a client that goes away destroys
    // both streams, so neither the socket nor the store connection is left open.
    try {
      await pipeline(found.body, res);
    } catch (error) {
      this.logger.warn('A document download stopped early', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
