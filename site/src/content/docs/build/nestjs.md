---
title: NestJS
description: UploadsModule, the proxied upload route with CSRF left on, the auth epoch fence and the sweeps on @noctcore/jobs.
---

`@noctcore/uploads-nestjs` wires the core into a Nest app: one uploads service created at boot, the
proxied byte route, the epoch fence for `@noctcore/auth`, and the sweeps on `@noctcore/jobs`. The
whole setup runs in [`examples/basic`](https://github.com/noctcore/uploads/tree/main/examples/basic).

## The module

```ts
import { AUTH } from '@noctcore/auth-nestjs';
import { fenceFromAuth, UploadsModule } from '@noctcore/uploads-nestjs';

@Module({
  imports: [
    UploadsModule.forRootAsync({
      inject: [AUTH, REDIS, CONFIG],
      useFactory: (auth: AppAuth, redis: Redis, config: AppConfig) => ({
        environment: config.production ? 'production' : 'development',
        store: s3Store({ client: createS3Client(config.s3), bucket: config.bucket, profile: 'aws' }),
        grants: redisGrantStore(redis),
        fence: fenceFromAuth(auth),
        scanner: clamd(config.clamd),
        policies: [avatar, document],
      }),
    }),
  ],
})
export class AppModule {}
```

- `forRoot(config)` takes the core's `UploadsConfig` as is; `forRootAsync({ imports, inject,
  useFactory })` builds it from other providers.
- The module awaits `createUploads` inside its provider, so a configuration the core refuses stops
  Nest's bootstrap with the core's `UploadsConfigError`. The app never listens with an unsafe
  setup.
- It is global. Inject the instance with `@InjectUploads()` (or `@Inject(UPLOADS)`; the token is a
  string, so the ESM and CJS builds name the same provider).
- `fenceFromAuth(auth)` reads `auth.context.sessions.readEpoch(userId)`: logout-all, a password
  change or a role change moves the epoch and kills every outstanding grant of that user.

## The proxied route

```ts
import { Public } from '@noctcore/auth-nestjs';
import { ProxiedUploadRoute } from '@noctcore/uploads-nestjs';

@Public() // the grant in the path is the credential
@Controller('uploads') // POST /uploads/:policy/:grant
export class UploadRoute extends ProxiedUploadRoute {}
```

The browser posts the raw file to the path with the grant in it:

```http
POST /uploads/document/<grant>
Content-Type: application/octet-stream
Content-Length: 48213
X-CSRF-Token: <the CSRF cookie>
```

What the route does, in order:

1. Finds the policy by name; one that is unknown or not proxied answers 404.
2. Runs `allow(request, policy)`; false answers 429. Override it to rate limit per client.
3. Answers 500 (`body_consumed`) when a body parser already read an octet-stream body, before the
   grant is spent, so the misconfiguration is loud and the user can retry once it is fixed.
4. Calls `uploads.receive`: an exact `Content-Length` equal to the declared size, no
   `Transfer-Encoding`, the grant spent before the first byte is read, a guard that fails the
   stream past the declared size, then the same seal as a presigned commit.
5. On success, answers 201 with whatever `accepted({ policy, result, grant, request })` returns
   (default `{ key, size, type }`). Write your row there.

Refusals answer `{ error: { code } }` with `Connection: close`, so Node closes the socket instead of
reading the rest of a body nobody wants:

| Code | Status |
| --- | --- |
| `media_type` | 415 |
| `length` | 400 |
| `expired` (unknown, spent, expired or revoked grant) | 403 |
| `size`, `type`, `signature`, `missing`, `infected` | 422 |
| `changed` | 409 |
| a refusal reason added in a later minor | 422 (`DEFAULT_REFUSAL_STATUS`) |
| `unavailable` (a port is down: store, Redis, fence or scanner) | 503 |
| `rate_limited` | 429 |
| `not_found` | 404 |
| `body_consumed` | 500 |
| `internal` (a hook of yours or a bug threw) | 500 |

The refusal rows are `REFUSAL_STATUS`; `refusalStatus(reason)` reads it with the default, so a
reason added to the union in a minor answers 422 instead of breaking the route. An
`UploadsUnavailableError` answers 503 with `{ error: { code: 'unavailable', retryable } }`, every
time. Where the throw came from decides what a retry meets: from `allow`, or from the uploads call
while the upload was still being checked, `retryable: true` means the grant was never spent or was
put back because nothing was sealed, so the same request can be sent again. From `accepted` the
upload is already sealed and the grant spent, so the route answers `retryable: false` and a retry
would meet an expired grant. The cause is logged, never sent. Every call's refusals and throws are in [Errors and refusals](../../reference/errors/).

If `accepted` throws, the upload is already sealed: the client gets a 500 (`internal`), or a 503 with
`retryable: false` when what it threw is an `UploadsUnavailableError`. Either way the grant is
spent, and the sealed object is left in the bucket until the orphan reconciler finds it after its
age floor (see [Sweeps](../sweeps/)). Keep `accepted` small and retry-safe, or catch your own
failure and answer with it.

Override `allow` and `accepted`, never `upload` (the method that carries the route). Express is the
supported platform in 0.x: Fastify answers an unknown content type with 415 before any route runs.

## Body parsers and CSRF

The route takes `application/octet-stream` only: Nest's default JSON and urlencoded parsers never
claim that type, so they never read the upload. Do not mount a raw or multipart parser globally;
if you do, the route answers 500 instead of storing a body it did not see.

The route is `@Public()` to the session guard because the grant already carries the session's
decision (minted for this user, this size and this type, spent once, killed by a moved epoch). It
is not exempt from CSRF. Mount auth's `csrfGate` on the Express app before Nest adds its parsers:

```ts
import { csrfGate } from '@noctcore/auth-nestjs';

const app = await NestFactory.create(AppModule);

app.use(csrfGate(app)); // after create, before listen: ahead of every body parser
await app.listen(3000);
```

`csrfGate` reads headers only (the `Origin`, `Sec-Fetch-Site` and the double-submit token), answers a
refused request with 403 before anything reads its body, and leaves the grant unspent. Never add the
upload route to `csrf.exempt`: the example's `upload-route-requires-csrf-header` test fails if you do.

## Keys and the dual build

Accept keys back with the instance's `uploads.parseKey(policy, key)?.ownedBy(scope)`; that owned
key is the only thing `downloadUrl` and `openDownload` take. The owned-key mark lives in the loaded
copy of `@noctcore/uploads`, so load one build: a key made by the ESM build is refused by the CJS
build (a download throws, which fails closed). Calling `parseKey` on the injected instance always
uses the copy the instance was built with.

## Sweeps on @noctcore/jobs

```ts
import { JobsModule } from '@noctcore/jobs';
import { UploadsSweepsModule } from '@noctcore/uploads-nestjs/sweeps';

@Module({
  imports: [
    JobsModule.forRoot({ redisUrl }),
    UploadsSweepsModule.register({
      imports: [UsersModule], // exports AvatarClaims
      orphans: [{ policy: avatar, claimIndex: AvatarClaims, armed: false }],
    }),
  ],
})
export class AppModule {}
```

This registers `uploads.staged` and one `uploads.orphans.<policy>` per listed policy as jobs sweeps,
so one replica runs each tick. The sweeps entry is separate, so an app without jobs never loads it:
see [Sweeps](../sweeps/) for the schedules and for running them from another scheduler, such as a
plain cron that fires on every replica.
