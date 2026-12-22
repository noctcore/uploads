// The core's grant store conformance on real Redis, on the current release
// and on 6.2 (the oldest with GETDEL), plus what the store keeps in Redis:
// namespaced keys with a TTL, and never the grant secret.
import {
  createUploads,
  definePolicy,
  memoryObjectStore,
  mib,
  minutes,
  type Uploads,
} from '@noctcore/uploads';
import { grantStoreConformance, runConformance } from '@noctcore/uploads/testing';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';

import { redisGrantStore } from '../../src';

const REDIS_URL = process.env['REDIS_URL'];
const REDIS_62_URL = process.env['REDIS_62_URL'];

if (
  process.env['UPLOADS_REQUIRE_SERVICES'] === '1' &&
  (REDIS_URL === undefined || REDIS_62_URL === undefined)
)
  throw new Error('UPLOADS_REQUIRE_SERVICES=1 but REDIS_URL or REDIS_62_URL is not set.');

const api = { describe, it };
const clients: Redis[] = [];

afterAll(() => {
  for (const client of clients) client.disconnect();
});

/** Lazy, so a skipped suite (collected but never run) opens no connection. */
function connect(url: string): Redis {
  const client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });

  clients.push(client);

  return client;
}

for (const [name, url] of [
  ['Redis 7.4', REDIS_URL],
  ['Redis 6.2', REDIS_62_URL],
] as const) {
  const suite = url === undefined ? describe.skip : describe;

  suite(`${name} grant store`, () => {
    const redis = connect(url ?? '');
    const prefix = `t${Date.now()}:`;

    runConformance('conformance', grantStoreConformance(redisGrantStore(redis, { prefix })), api);

    describe(`${name} grant store keys`, () => {
      it('passes the version check', async () => {
        await expect(redisGrantStore(redis).verify()).resolves.toBeUndefined();
      });

      it('stores each grant under the prefix with a TTL, and never the grant secret', async () => {
        const keyPrefix = `secret-check-${Date.now()}:`;

        const policy = definePolicy('avatar', {
          prefix: 'avatars',
          types: { 'image/png': 'sniffed' },
          maxBytes: mib(1),
          shapes: ['presigned'],
          scan: { off: 'test' },
        });

        const uploads: Uploads = await createUploads({
          environment: 'test',
          store: memoryObjectStore(),
          grants: redisGrantStore(redis, { prefix: keyPrefix }),
          fence: { off: 'test' },
          scanner: { off: 'test' },
          policies: [policy],
        });

        const intent = await uploads.intent(policy, {
          principalId: 'user-1',
          scope: 'u1',
          size: 10,
          type: 'image/png',
          md5: '1B2M2Y8AsgTpgAmY7PhCfg==',
        });

        if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

        const keys = await redis.keys(`${keyPrefix}*`);

        expect(keys).toHaveLength(1);

        const [key] = keys as [string];
        const value = (await redis.get(key)) ?? '';
        const ttl = await redis.pttl(key);

        expect(key).toMatch(new RegExp(`^${keyPrefix}[0-9a-f]{64}$`, 'u'));
        expect(key).not.toContain(intent.grant);
        expect(value).not.toContain(intent.grant);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(policy.grantTtl);
      });
    });

    describe(`${name} run claim`, () => {
      it('of 10 concurrent instances exactly one runs the sweep, and the claim expires', async () => {
        const keyPrefix = `run-claim-${Date.now()}:`;
        const store = memoryObjectStore();
        const list = store.list.bind(store);
        let lists = 0;

        store.list = (...args) => {
          lists += 1;

          return list(...args);
        };

        const policy = definePolicy('avatar', {
          prefix: 'avatars',
          types: { 'image/png': 'sniffed' },
          maxBytes: mib(1),
          shapes: ['presigned'],
          scan: { off: 'test' },
        });

        // One connection per instance, as separate replicas have.
        const replicas = await Promise.all(
          Array.from({ length: 10 }, () =>
            createUploads({
              environment: 'test',
              store,
              grants: redisGrantStore(connect(url ?? ''), { prefix: keyPrefix }),
              fence: { off: 'test' },
              scanner: { off: 'test' },
              policies: [policy],
            }),
          ),
        );

        const tick = async (ttl: number) => {
          const results = await Promise.all(
            replicas.map((uploads) => uploads.sweepStaged({ runClaim: { ttl } })),
          );

          return results.filter(({ skipped }) => !skipped).length;
        };

        expect(await tick(minutes(1))).toBe(1);
        expect(lists).toBe(1);

        const keys = await redis.keys(`${keyPrefix}*`);

        expect(keys).toEqual([
          expect.stringMatching(new RegExp(`^${keyPrefix}[0-9a-f]{64}$`, 'u')),
        ]);

        const [key] = keys as [string];
        const ttl = await redis.pttl(key);

        expect(await redis.get(key)).toBe('{"run":"staged"}');
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(minutes(1));

        // Let it run out now instead of waiting a minute: the next tick has one winner again.
        await redis.pexpire(key, 1);
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(await tick(minutes(1))).toBe(1);
        expect(lists).toBe(2);
        await redis.del(key);
      });
    });
  });
}
