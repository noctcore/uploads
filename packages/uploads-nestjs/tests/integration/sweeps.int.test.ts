// The sweeps on a real JobsRuntime and Redis: jobs discovers uploads.staged
// and uploads.orphans.<policy> on the provider this package builds, writes one
// scheduler each, and a tick runs the core's sweep.
import 'reflect-metadata';

import { randomUUID } from 'node:crypto';

import { Module, type INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JobsModule, JobsRuntime } from '@noctcore/jobs';
import { memoryObjectStore, type ClaimIndex } from '@noctcore/uploads';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';

import { UploadsModule } from '../../src';
import { UPLOADS_SWEEPS, UploadsSweepsModule, type UploadsSweeps } from '../../src/sweeps';
import { avatarPolicy, documentPolicy, testConfig } from '../support';

const REDIS_URL = process.env['REDIS_URL'];

if (process.env['UPLOADS_REQUIRE_SERVICES'] === '1' && REDIS_URL === undefined)
  throw new Error('UPLOADS_REQUIRE_SERVICES=1 but REDIS_URL is not set.');

const CLAIMS = 'claims';
const nobodyClaims: ClaimIndex = { claimed: () => Promise.resolve(new Set<string>()) };

@Module({ providers: [{ provide: CLAIMS, useValue: nobodyClaims }], exports: [CLAIMS] })
class Claims {}

let app: INestApplicationContext | null = null;
let prefix = '';

afterEach(async () => {
  await app?.close();
  app = null;

  const redis = new Redis(REDIS_URL ?? '', { maxRetriesPerRequest: 1 });
  const keys = await redis.keys(`${prefix}:*`);

  if (keys.length > 0) await redis.del(...keys);

  redis.disconnect();
});

(REDIS_URL === undefined ? describe.skip : describe)('uploads sweeps on @noctcore/jobs', () => {
  it('writes one scheduler per sweep, and a tick runs the staged sweep', async () => {
    prefix = `uploads-nestjs-${randomUUID()}`;

    const avatar = avatarPolicy();
    const store = memoryObjectStore();

    store.write('stage/avatar/u1/old', new Uint8Array([1]));
    store.age('stage/avatar/u1/old', new Date(Date.now() - 3 * 3_600_000));

    const moduleRef = await Test.createTestingModule({
      imports: [
        JobsModule.forRoot({ redisUrl: REDIS_URL ?? '', prefix }),
        UploadsModule.forRoot({ ...testConfig([avatar, documentPolicy()]), store }),
        UploadsSweepsModule.register({
          imports: [Claims],
          staged: { schedule: { every: '500ms' } },
          orphans: [{ policy: avatar, claimIndex: CLAIMS, armed: false }],
        }),
      ],
    }).compile();

    app = await moduleRef.init();
    await app.get(JobsRuntime).whenSweepsScheduled();

    const connection = new Redis(REDIS_URL ?? '', { maxRetriesPerRequest: null });
    const queue = new Queue('jobs-sweeps', { connection, prefix });
    const schedulers = (await queue.getJobSchedulers()).map((scheduler) => scheduler.key).sort();

    await queue.close();
    connection.disconnect();

    expect(schedulers).toEqual(['uploads.orphans.avatar', 'uploads.staged']);

    expect(app.get<string, UploadsSweeps>(UPLOADS_SWEEPS).names).toEqual([
      'uploads.staged',
      'uploads.orphans.avatar',
    ]);

    const deadline = Date.now() + 10_000;

    while (store.keys().length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(store.keys()).toEqual([]);
  });
});
