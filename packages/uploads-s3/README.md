# @noctcore/uploads-s3

> [!WARNING]
> **Pre-production, 0.x.** 0.1.0 is on npm, but nothing here is stable yet. The API will change
> between minor versions before 1.0; pin an exact version.

The S3 object store for `@noctcore/uploads`. Each profile declares the strongest presigned bind its
store enforces, so the core refuses at boot what the store cannot back.

| Profile | Store | Presigned bind |
| --- | --- | --- |
| `aws` | Amazon S3 | POST policy (exact size, key and type), or signed PUT |
| `r2` | Cloudflare R2 | signed PUT (`content-length`, `content-type`, `content-md5`, `if-none-match: *`) |
| `rustfs` | RustFS | signed PUT, or POST policy |
| `s3rver` | s3rver | local development only; refused in production |

```ts
import { createS3Client, s3Store } from '@noctcore/uploads-s3';

const store = s3Store({
  client: createS3Client({ profile: 'aws', region: 'eu-central-1', credentials }),
  bucket: 'my-uploads',
  profile: 'aws',
});
```

Peer dependencies: `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post` and
`@aws-sdk/s3-request-presigner`, 3.729.0 or later. RustFS runs the conformance suite in CI, and R2 is
proved with the owner-run store probe (`scripts/store-probe.ts`). The `aws` profile has not been run
against real S3 yet; that happens before 1.0.

Docs: <https://noctcore.github.io/uploads/build/stores/>. Source and issues:
<https://github.com/noctcore/uploads>.
