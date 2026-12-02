// The Redis grant store against a fake client: the commands it sends, the
// version floor, and that an outage throws instead of answering "no grant".
import { UploadsConfigError } from '@noctcore/uploads';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';

import { redisGrantStore, redisVersionOf } from '../src';

interface Fake {
  readonly calls: unknown[][];
  readonly client: Redis;
}

function fake(answers: {
  info?: () => Promise<string>;
  set?: () => Promise<string | null>;
  getdel?: () => Promise<string | null>;
}): Fake {
  const calls: unknown[][] = [];

  const client = {
    info: async (...args: unknown[]) => {
      calls.push(['info', ...args]);

      return (answers.info ?? (async () => 'redis_version:7.4.1\r\n'))();
    },
    set: async (...args: unknown[]) => {
      calls.push(['set', ...args]);

      return (answers.set ?? (async () => 'OK'))();
    },
    getdel: async (...args: unknown[]) => {
      calls.push(['getdel', ...args]);

      return (answers.getdel ?? (async () => null))();
    },
  } as unknown as Redis;

  return { calls, client };
}

describe('redisGrantStore', () => {
  it('writes once with the TTL in the same command and spends with one GETDEL, under its prefix', async () => {
    const redis = fake({ getdel: async () => 'record' });
    const store = redisGrantStore(redis.client, { prefix: 'app:g:' });

    expect(store.scope).toBe('shared');
    expect(await store.create('abc', 'record', 120_000)).toBe(true);
    expect(await store.take('abc')).toBe('record');

    expect(redis.calls).toEqual([
      ['info', 'server'],
      ['set', 'app:g:abc', 'record', 'PX', 120_000, 'NX'],
      ['getdel', 'app:g:abc'],
    ]);
  });

  it('answers false when the id is already live', async () => {
    expect(
      await redisGrantStore(fake({ set: async () => null }).client).create('a', 'r', 1000),
    ).toBe(false);
  });

  it('refuses a Redis older than 6.2 with a clear error, and accepts 6.2.0 and later', async () => {
    for (const version of ['6.0.16', '5.0.14', '6.1.9']) {
      const store = redisGrantStore(
        fake({ info: async () => `# Server\r\nredis_version:${version}\r\n` }).client,
      );

      await expect(store.take('a')).rejects.toThrow(UploadsConfigError);
      await expect(store.verify()).rejects.toThrow(/6\.2\.0 or later/u);
    }

    for (const version of ['6.2.0', '7.4.1', '8.0.0']) {
      await expect(
        redisGrantStore(fake({ info: async () => `redis_version:${version}\r\n` }).client).verify(),
      ).resolves.toBeUndefined();
    }
  });

  it('turns a missing GETDEL into the same refusal when INFO is not permitted', async () => {
    const store = redisGrantStore(
      fake({
        info: async () =>
          Promise.reject(
            new Error("NOPERM this user has no permissions to run the 'info' command"),
          ),
        getdel: async () => Promise.reject(new Error("ERR unknown command 'getdel'")),
      }).client,
    );

    await expect(store.take('a')).rejects.toThrow(/needs Redis 6\.2\.0/u);
  });

  it('throws on an outage, never answers null for it', async () => {
    const down = new Error('connect ECONNREFUSED');

    await expect(
      redisGrantStore(fake({ getdel: async () => Promise.reject(down) }).client).take('a'),
    ).rejects.toBe(down);

    await expect(
      redisGrantStore(fake({ info: async () => Promise.reject(down) }).client).take('a'),
    ).rejects.toBe(down);
  });

  it('refuses a bad TTL, an empty id and an empty prefix', async () => {
    const store = redisGrantStore(fake({}).client);

    await expect(store.create('a', 'r', 0)).rejects.toThrow(TypeError);
    await expect(store.create('a', 'r', 1.5)).rejects.toThrow(TypeError);
    await expect(store.take('')).rejects.toThrow(TypeError);
    expect(() => redisGrantStore(fake({}).client, { prefix: '' })).toThrow(UploadsConfigError);
  });

  it('parses the version out of INFO server', () => {
    expect(redisVersionOf('# Server\r\nredis_version:6.2.14\r\nredis_mode:standalone')).toEqual([
      6, 2, 14,
    ]);

    expect(redisVersionOf('nothing here')).toBeNull();
  });
});
