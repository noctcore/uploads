# @noctcore/uploads-nestjs

## 0.1.0

### Minor Changes

- [#7](https://github.com/noctcore/uploads/pull/7) [`5132d2b`](https://github.com/noctcore/uploads/commit/5132d2bc6c538e9dd8d71107c45b618a5be28c9a) Thanks [@Shironex](https://github.com/Shironex)! - Add the NestJS module: `UploadsModule.forRoot` and `forRootAsync` create the uploads service once and stop the boot when the core refuses the configuration; `ProxiedUploadRoute` is the proxied byte route (`POST :policy/:grant`, raw `application/octet-stream` with an exact length, the grant as its credential so the route is `@Public()` while CSRF stays on, a 500 without spending the grant when a body parser read the body first, `allow` and `accepted` hooks); `fenceFromAuth(auth)` connects the session epoch of `@noctcore/auth`; and `@noctcore/uploads-nestjs/sweeps` registers `uploads.staged` and `uploads.orphans.<policy>` as `@noctcore/jobs` sweeps, so one replica runs each tick.

### Patch Changes

- Updated dependencies [[`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca)]:
  - @noctcore/uploads@0.1.0
