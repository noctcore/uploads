// readConfig: the settings a copied module inherits. The uploads environment
// follows NODE_ENV, so production gets the core's production refusals, and
// RustFS never runs on a key baked into the source.
import { describe, expect, it } from 'vitest';

import { readConfig } from '../src/config';

const SECRETS = {
  AUTH_SECRET: 'example-auth-secret-at-least-32-bytes!',
  CSRF_SECRET: 'example-csrf-secret-at-least-32-bytes!',
};

describe('readConfig', () => {
  it('maps NODE_ENV explicitly and defaults to development only when it is unset', () => {
    expect(readConfig(SECRETS).environment).toBe('development');
    expect(readConfig({ ...SECRETS, NODE_ENV: 'production' }).environment).toBe('production');
    expect(readConfig({ ...SECRETS, NODE_ENV: 'test' }).environment).toBe('test');
    expect(() => readConfig({ ...SECRETS, NODE_ENV: 'staging' })).toThrow(/NODE_ENV must be/u);
  });

  it('refuses NODE_ENV values that are names on Object.prototype', () => {
    for (const nodeEnv of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      expect(() => readConfig({ ...SECRETS, NODE_ENV: nodeEnv })).toThrow(/NODE_ENV must be/u);
  });

  it('refuses RustFS without keys from the environment', () => {
    expect(() => readConfig({ ...SECRETS, STORE: 'rustfs' })).toThrow(
      'STORE=rustfs needs S3_ACCESS_KEY and S3_SECRET_KEY (see .env.example)',
    );

    const config = readConfig({
      ...SECRETS,
      STORE: 'rustfs',
      S3_ACCESS_KEY: 'from-env',
      S3_SECRET_KEY: 'from-env-secret',
    });

    expect(config.s3).toMatchObject({
      accessKeyId: 'from-env',
      secretAccessKey: 'from-env-secret',
    });
  });
});
