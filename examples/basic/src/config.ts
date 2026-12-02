// Every setting read once, at boot, from the variables main.ts hands in.
// Nothing else in the app reads the environment.

import type { Environment } from '@noctcore/uploads';

/** Where uploads land. `memory` is for the smoke test only: a browser cannot reach it. */
export type StoreKind = 's3rver' | 'rustfs' | 'memory';

export interface AppConfig {
  /**
   * From NODE_ENV, mapped explicitly; `development` only when NODE_ENV is
   * unset. In `production` the core refuses s3rver, the memory grant store and
   * a bucket without a lifecycle rule on `stage/`.
   */
  readonly environment: Environment;
  readonly port: number;
  /** The app's own origin: the only one allowed to send unsafe requests. */
  readonly origin: string;
  /** At least 32 bytes. Signs auth's codes and device tokens. */
  readonly authSecret: string;
  /** At least 32 bytes, different from `authSecret`. Signs CSRF tokens only. */
  readonly csrfSecret: string;
  readonly store: StoreKind;
  readonly s3: {
    readonly endpoint: string;
    readonly bucket: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
  };
  readonly clamd: { readonly host: string; readonly port: number; readonly streamMaxBytes: number };
  /** Grants and the jobs sweeps live in Redis when set; unset, grants stay in this process. */
  readonly redisUrl: string | null;
  /** BullMQ's key prefix for the sweeps, so tests can share one Redis. */
  readonly jobsPrefix: string;
}

export const CONFIG = 'example.config';

const STORES: readonly StoreKind[] = ['s3rver', 'rustfs', 'memory'];

function isStore(value: string): value is StoreKind {
  return (STORES as readonly string[]).includes(value);
}

const ENVIRONMENTS: Readonly<Record<string, Environment>> = {
  production: 'production',
  development: 'development',
  test: 'test',
};

function readEnvironment(nodeEnv: string | undefined): Environment {
  if (nodeEnv === undefined || nodeEnv === '') return 'development';

  // Own keys only: `constructor` or `__proto__` would otherwise find a name on
  // Object.prototype and come back as an "environment".
  const environment = Object.hasOwn(ENVIRONMENTS, nodeEnv) ? ENVIRONMENTS[nodeEnv] : undefined;

  if (environment === undefined)
    throw new Error(`NODE_ENV must be production, development or test (got ${nodeEnv})`);

  return environment;
}

/** RustFS checks signatures, so its keys come from the environment (.env.example has the test pair). */
function rustfsCredentials(vars: Readonly<Record<string, string | undefined>>) {
  const accessKeyId = vars['S3_ACCESS_KEY'];
  const secretAccessKey = vars['S3_SECRET_KEY'];

  if (!accessKeyId || !secretAccessKey)
    throw new Error('STORE=rustfs needs S3_ACCESS_KEY and S3_SECRET_KEY (see .env.example)');

  return { accessKeyId, secretAccessKey };
}

export function readConfig(vars: Readonly<Record<string, string | undefined>>): AppConfig {
  const authSecret = vars['AUTH_SECRET'];
  const csrfSecret = vars['CSRF_SECRET'];

  if (!authSecret || !csrfSecret)
    throw new Error(
      'Set AUTH_SECRET and CSRF_SECRET (two different values, 32 bytes or more each)',
    );

  if (authSecret === csrfSecret) throw new Error('Use separate secrets for auth and CSRF');

  const store = vars['STORE'] ?? 's3rver';

  if (!isStore(store)) throw new Error(`STORE must be one of ${STORES.join(', ')}`);

  const port = vars['PORT'] ?? '3000';
  const rustfs = store === 'rustfs';

  return {
    environment: readEnvironment(vars['NODE_ENV']),
    port: Number(port),
    origin: vars['APP_ORIGIN'] ?? `http://localhost:${port}`,
    authSecret,
    csrfSecret,
    store,
    s3: {
      endpoint:
        (rustfs ? vars['RUSTFS_ENDPOINT'] : vars['S3RVER_ENDPOINT']) ??
        (rustfs ? 'http://localhost:9410' : 'http://localhost:4579'),
      bucket: vars['S3_BUCKET'] ?? 'uploads-dev',
      // s3rver takes any signature; its fixed pair is not a secret.
      ...(rustfs ? rustfsCredentials(vars) : { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' }),
    },
    clamd: {
      host: vars['CLAMD_HOST'] ?? 'localhost',
      port: Number(vars['CLAMD_PORT'] ?? '3410'),
      // docker/clamd/clamd.conf sets StreamMaxLength 2M; the two must agree.
      streamMaxBytes: Number(vars['CLAMD_STREAM_MAX_BYTES'] ?? String(2 * 1024 * 1024)),
    },
    redisUrl: vars['REDIS_URL'] ?? null,
    jobsPrefix: vars['JOBS_PREFIX'] ?? 'uploads-example',
  };
}
