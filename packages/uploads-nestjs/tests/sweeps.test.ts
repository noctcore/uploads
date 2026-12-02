// The sweeps provider: one method per sweep carrying jobs' @Sweep metadata,
// each running the core's plain sweep function. Discovery by a real
// JobsRuntime on Redis is proved in tests/integration/sweeps.int.test.ts.
import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { memoryObjectStore, type ClaimIndex, type Uploads } from '@noctcore/uploads';
import { describe, expect, it } from 'vitest';

import { UploadsModule } from '../src';
import {
  DEFAULT_ORPHAN_SCHEDULE,
  DEFAULT_STAGED_SCHEDULE,
  UPLOADS_SWEEPS,
  UploadsSweepsModule,
  type UploadsSweeps,
  type UploadsSweepsOptions,
} from '../src/sweeps';
import { avatarPolicy, documentPolicy, testConfig } from './support';

// @noctcore/jobs reads this metadata key from provider methods (`Sweep` is
// `SetMetadata('noctcore.jobs:sweep', { name, schedule })`).
const SWEEP_METADATA = 'noctcore.jobs:sweep';

const CLAIMS = 'avatar-claims';

function claimIndex(claimed: readonly string[] = []): ClaimIndex & { asked: string[][] } {
  const asked: string[][] = [];

  return {
    asked,
    claimed: (keys) => {
      asked.push([...keys]);

      return Promise.resolve(new Set(keys.filter((key) => claimed.includes(key))));
    },
  };
}

async function compile(options: (avatar: ReturnType<typeof avatarPolicy>) => UploadsSweepsOptions) {
  const avatar = avatarPolicy();
  const document = documentPolicy();
  const store = memoryObjectStore();
  const index = claimIndex();

  @Module({ providers: [{ provide: CLAIMS, useValue: index }], exports: [CLAIMS] })
  class Claims {}

  const moduleRef = await Test.createTestingModule({
    imports: [
      UploadsModule.forRoot({ ...testConfig([avatar, document]), store }),
      UploadsSweepsModule.register({ imports: [Claims], ...options(avatar) }),
    ],
  }).compile();

  return {
    moduleRef,
    store,
    index,
    avatar,
    uploads: moduleRef.get<string, Uploads>('noctcore.uploads:instance'),
    sweeps: moduleRef.get<string, UploadsSweeps>(UPLOADS_SWEEPS),
  };
}

function sweepMethods(host: object): { name: string; schedule: unknown; method: string }[] {
  const prototype = Object.getPrototypeOf(host) as Record<string, unknown>;

  return Object.getOwnPropertyNames(prototype).flatMap((method) => {
    const fn = prototype[method];

    const meta =
      typeof fn === 'function'
        ? (Reflect.getMetadata(SWEEP_METADATA, fn) as
            { name: string; schedule: unknown } | undefined)
        : undefined;

    return meta === undefined ? [] : [{ ...meta, method }];
  });
}

describe('UploadsSweepsModule', () => {
  it('registers uploads.staged and one uploads.orphans.<policy> with their default schedules', async () => {
    const { sweeps, moduleRef } = await compile((avatar) => ({
      orphans: [{ policy: avatar, claimIndex: CLAIMS, armed: false }],
    }));

    expect(sweeps.names).toEqual(['uploads.staged', 'uploads.orphans.avatar']);

    expect(sweepMethods(sweeps).map(({ name, schedule }) => ({ name, schedule }))).toEqual([
      { name: 'uploads.staged', schedule: DEFAULT_STAGED_SCHEDULE },
      { name: 'uploads.orphans.avatar', schedule: DEFAULT_ORPHAN_SCHEDULE },
    ]);

    await moduleRef.close();
  });

  it('a tick of the staged sweep deletes an old staged object and keeps a young one', async () => {
    const { sweeps, store, moduleRef } = await compile(() => ({
      staged: { schedule: { every: '10m' } },
    }));

    store.write('stage/avatar/u1/old', new Uint8Array([1]));
    store.age('stage/avatar/u1/old', new Date(Date.now() - 3 * 3_600_000));
    store.write('stage/avatar/u1/young', new Uint8Array([1]));

    const [staged] = sweepMethods(sweeps);

    const tick = (sweeps as unknown as Record<string, () => Promise<unknown>>)[
      staged?.method ?? ''
    ];

    await expect(tick?.call(sweeps)).resolves.toMatchObject({ listed: 2, deleted: 1, kept: 1 });
    expect(store.keys()).toEqual(['stage/avatar/u1/young']);
    await moduleRef.close();
  });

  it('a tick of an orphan sweep asks the claim index and deletes only when armed', async () => {
    const report = await compile((avatar) => ({
      staged: false,
      orphans: [{ policy: avatar, claimIndex: CLAIMS, armed: false }],
    }));

    const key = 'avatars/u1/0b8f9a52-5f3c-4a52-9a83-4d1b8c8e1f00.png';

    report.store.write(key, new Uint8Array([1]), 'image/png');
    report.store.age(key, new Date(Date.now() - 48 * 3_600_000));

    await expect(report.sweeps.run('uploads.orphans.avatar')).resolves.toMatchObject({
      armed: false,
      orphans: 1,
      deleted: 0,
    });

    expect(report.index.asked).toEqual([[key]]);
    expect(report.store.keys()).toEqual([key]);
    await report.moduleRef.close();

    const armed = await compile((avatar) => ({
      staged: false,
      orphans: [{ policy: avatar, claimIndex: CLAIMS, armed: true }],
    }));

    armed.store.write(key, new Uint8Array([1]), 'image/png');
    armed.store.age(key, new Date(Date.now() - 48 * 3_600_000));

    await expect(armed.sweeps.run('uploads.orphans.avatar')).resolves.toMatchObject({
      armed: true,
      deleted: 1,
    });

    expect(armed.store.keys()).toEqual([]);
    await armed.moduleRef.close();
  });

  it('refuses a policy the uploads module does not know', async () => {
    await expect(
      compile(() => ({ orphans: [{ policy: avatarPolicy(), claimIndex: CLAIMS, armed: false }] })),
    ).rejects.toThrow(/not registered with UploadsModule/u);
  });

  it('refuses the same policy twice', async () => {
    await expect(
      compile((avatar) => ({
        orphans: [
          { policy: avatar, claimIndex: CLAIMS, armed: false },
          { policy: avatar, claimIndex: CLAIMS, armed: true },
        ],
      })),
    ).rejects.toThrow(/"uploads.orphans.avatar" is listed twice/u);
  });

  it('refuses a claimIndex provider that is not a ClaimIndex', async () => {
    @Module({ providers: [{ provide: 'not-an-index', useValue: {} }], exports: ['not-an-index'] })
    class Wrong {}

    const avatar = avatarPolicy();

    await expect(
      Test.createTestingModule({
        imports: [
          UploadsModule.forRoot(testConfig([avatar])),
          UploadsSweepsModule.register({
            imports: [Wrong],
            orphans: [{ policy: avatar, claimIndex: 'not-an-index', armed: false }],
          }),
        ],
      }).compile(),
    ).rejects.toThrow(/is not a ClaimIndex/u);
  });
});
