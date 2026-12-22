# @noctcore/uploads-nestjs

> [!WARNING]
> **Pre-production, 0.x.** 0.1.0 is on npm, but nothing here is stable yet. The API will change
> between minor versions before 1.0; pin an exact version.

The NestJS module for `@noctcore/uploads`: one uploads service created at boot (an unsafe
configuration stops the boot), the proxied upload route (raw octet-stream, exact length, the grant
as its credential, CSRF left on) and the sweeps registered on `@noctcore/jobs`.

Docs: <https://noctcore.github.io/uploads/build/nestjs/>. Source and issues:
<https://github.com/noctcore/uploads>.

```ts
import { AUTH, Public } from '@noctcore/auth-nestjs';
import { fenceFromAuth, ProxiedUploadRoute, UploadsModule } from '@noctcore/uploads-nestjs';

@Module({
  imports: [
    UploadsModule.forRootAsync({
      inject: [AUTH, REDIS],
      useFactory: (auth: AppAuth, redis: Redis) => ({
        environment: 'production',
        store: s3Store({ client, bucket, profile: 'aws' }),
        grants: redisGrantStore(redis),
        fence: fenceFromAuth(auth),
        scanner: clamd({ host: 'clamd', port: 3310, streamMaxBytes: mib(25) }),
        policies: [avatar, document],
      }),
    }),
  ],
  controllers: [UploadRoute],
})
export class AppModule {}

// POST /uploads/:policy/:grant with the raw file as the body.
@Public() // the grant is the credential; the CSRF check stays on
@Controller('uploads')
export class UploadRoute extends ProxiedUploadRoute {}
```

- **The module** is global and awaits `createUploads`, so the core's boot refusals (a public
  bucket, no lifecycle rule on `stage/`, a required scan with no scanner) fail the deploy. Inject
  the instance with `@InjectUploads()` or `@Inject(UPLOADS)`.
- **The route** takes `application/octet-stream` only, so Nest's JSON and urlencoded parsers never
  read the body; an exact `Content-Length` equal to the declared size; no chunked bodies. If a
  parser read the body anyway (a global `express.raw()`), it answers 500 without spending the
  grant. Every refusal answers `{ error: { code } }` with `Connection: close` (`refusalStatus`
  maps the reason, 422 for one added in a later minor); a port that is down answers 503
  `unavailable` with its `retryable` flag. Override `allow`
  to rate limit and `accepted` to record the upload. Express only in 0.x.
- **CSRF** stays on: mount `csrfGate(app)` from `@noctcore/auth-nestjs` before `app.listen`; it
  runs ahead of the parsers and reads headers only. Never add a CSRF exemption for the route.
- **Sweeps** (`@noctcore/uploads-nestjs/sweeps`, needs `@noctcore/jobs`):
  `UploadsSweepsModule.register({ orphans: [{ policy, claimIndex, armed }] })` registers
  `uploads.staged` (hourly) and `uploads.orphans.<policy>` (daily) as jobs sweeps, so one replica
  runs each tick. Without jobs, call `uploads.sweepStaged()` and `uploads.reconcile(...)` from
  your own scheduler, with `runClaim: { ttl }` when it fires on every replica.
- **Keys** come back through `uploads.parseKey(policy, key)?.ownedBy(scope)`, the only key a
  download takes. Use the instance's `parseKey` (or load one build of the core): an `OwnedKey`
  made by the ESM build of `@noctcore/uploads` is refused by its CJS build, which fails closed.
