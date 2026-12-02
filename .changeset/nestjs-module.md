---
'@noctcore/uploads-nestjs': minor
---

Add the NestJS module: `UploadsModule.forRoot` and `forRootAsync` create the uploads service once and stop the boot when the core refuses the configuration; `ProxiedUploadRoute` is the proxied byte route (`POST :policy/:grant`, raw `application/octet-stream` with an exact length, the grant as its credential so the route is `@Public()` while CSRF stays on, a 500 without spending the grant when a body parser read the body first, `allow` and `accepted` hooks); `fenceFromAuth(auth)` connects the session epoch of `@noctcore/auth`; and `@noctcore/uploads-nestjs/sweeps` registers `uploads.staged` and `uploads.orphans.<policy>` as `@noctcore/jobs` sweeps, so one replica runs each tick.
