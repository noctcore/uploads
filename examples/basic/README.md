# examples/basic

A small NestJS app on `@noctcore/auth` and `@noctcore/uploads` with both upload shapes:

- **Avatar** (`avatar` policy, presigned): PNG, JPEG or WebP up to 1 MiB. The browser asks for an
  intent, uploads straight to the bucket with what the intent returns (a POST policy on s3rver, a
  signed PUT on RustFS), then commits. The app keeps the sealed key and hands out a short-lived
  download link with the type pinned.
- **Document** (`document` policy, proxied): PDF or plain text up to 1.5 MiB, posted as raw
  `application/octet-stream` to `POST /uploads/document/:grant` and scanned by clamd. Downloads
  stream through the API as attachments with `nosniff` and a sandbox CSP.
- **Sweeps**: with `REDIS_URL` set, `uploads.staged` and `uploads.orphans.<policy>` run on
  `@noctcore/jobs` (report-only), and grants live in Redis. Without it, grants stay in the
  process and the sweeps are plain functions (`uploads.sweepStaged()`, `uploads.reconcile()`).

Users and sessions are in memory (`memoryStores` from `@noctcore/auth/testing`) so the example needs
no database; a real app swaps in `@noctcore/auth-prisma` and `@noctcore/auth-redis`. The uploads
`environment` comes from `NODE_ENV` (`production`, `development` or `test`; `development` only when
it is unset), so a copied module gets the production refusals: production refuses s3rver, the memory
grant store and a bucket without a lifecycle rule on `stage/`. Run the example without
`NODE_ENV=production`.

## Where to look

| File | What it shows |
| --- | --- |
| `src/policies.ts` | The two policies |
| `src/app.module.ts` | `UploadsModule.forRootAsync` with `fenceFromAuth(auth)`, the sweeps on jobs |
| `src/app.ts` | `csrfGate(app)` mounted before Nest adds its body parsers |
| `src/upload.route.ts` | The proxied route: `@Public()`, CSRF on, a rate limit, the document row written in `accepted` |
| `src/controllers.ts` | Intents, commit, downloads through `uploads.parseKey(...)?.ownedBy(user.id)` |
| `src/rows.ts` | The app's rows, which are also the claim index for the orphan sweeps |
| `tests/app.test.ts` | The smoke test (no Docker), including `upload-route-requires-csrf-header` |
| `tests/integration/app.int.test.ts` | The same flows on RustFS, clamd and Redis |

## Run it against s3rver (quick local development)

From the repository root:

```sh
bun install
bun run build
docker compose up -d --wait s3rver clamd redis
AUTH_SECRET=example-auth-secret-at-least-32-bytes! \
CSRF_SECRET=example-csrf-secret-at-least-32-bytes! \
REDIS_URL=redis://localhost:6405 \
bun run --filter @noctcore/uploads-example-basic start
```

s3rver accepts unsigned writes and ignores the conditional headers the seal rests on, so it is for
trying the flow, not for proving it. Leave `REDIS_URL` out to run without Redis.

## Run it against RustFS

RustFS enforces signatures, the signed PUT headers and the copy ETag pin. The app creates the
`uploads-dev` bucket on first start. The keys are the throwaway pair from `.env.example`; the app
refuses to start on RustFS without them:

```sh
docker compose up -d --wait rustfs clamd redis
STORE=rustfs \
S3_ACCESS_KEY=uploads-test S3_SECRET_KEY=uploads-test-secret \
AUTH_SECRET=example-auth-secret-at-least-32-bytes! \
CSRF_SECRET=example-csrf-secret-at-least-32-bytes! \
REDIS_URL=redis://localhost:6405 \
bun run --filter @noctcore/uploads-example-basic start
```

Other settings: `PORT` (3000), `APP_ORIGIN` (`http://localhost:<port>`), `S3_BUCKET`, `RUSTFS_ENDPOINT`,
`S3RVER_ENDPOINT`, `CLAMD_HOST`, `CLAMD_PORT` and
`CLAMD_STREAM_MAX_BYTES` (2 MiB, matching `docker/clamd/clamd.conf`). Stop the services with
`docker compose down -v`.

## Try it with curl

A browser does this for you; with curl, keep the cookies and send the CSRF cookie back as the
`x-csrf-token` header on every POST:

```sh
B=http://localhost:3000; J=/tmp/uploads-example.cookies
H=(-b $J -c $J -H "origin: $B" -H 'sec-fetch-site: same-origin')
csrf() { awk '$6 == "csrf" { print $7 }' $J; }

curl -s "${H[@]}" $B/auth/session >/dev/null
curl -s "${H[@]}" -H "x-csrf-token: $(csrf)" -H 'content-type: application/json' \
  -d '{"email":"me@example.test","password":"a long enough example password"}' $B/auth/register
curl -s "${H[@]}" -H "x-csrf-token: $(csrf)" -H 'content-type: application/json' \
  -d '{"email":"me@example.test","password":"a long enough example password"}' $B/auth/login
curl -s "${H[@]}" $B/auth/session >/dev/null   # a CSRF cookie bound to the new session

# A document through the proxied route.
SIZE=$(wc -c < report.pdf | tr -d ' ')
PATH_=$(curl -s "${H[@]}" -H "x-csrf-token: $(csrf)" -H 'content-type: application/json' \
  -d "{\"size\":$SIZE,\"type\":\"application/pdf\",\"name\":\"report.pdf\"}" $B/documents/intent |
  sed -E 's/.*"path":"([^"]+)".*/\1/')
curl -s "${H[@]}" -H "x-csrf-token: $(csrf)" -H 'content-type: application/octet-stream' \
  --data-binary @report.pdf "$B$PATH_"
curl -s "${H[@]}" $B/documents
```

## Tests

```sh
bun run --filter @noctcore/uploads-example-basic test               # no Docker
docker compose up -d --wait && bun run test:integration             # RustFS, clamd, Redis
```
