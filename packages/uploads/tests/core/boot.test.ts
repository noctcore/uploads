// The "configuration that refuses to start" table, one case per row.
import { describe, expect, it } from 'vitest';

import {
  createUploads,
  definePolicy,
  memoryGrantStore,
  memoryObjectStore,
  mib,
  minutes,
  hours,
  unsniffable,
  UploadsConfigError,
  UploadsUnavailableError,
  type Policy,
  type UploadsConfig,
} from '../../src';
import { bumpableFence, recordingAudit, scriptedScanner } from '../../src/testing';
import { avatarPolicy, documentPolicy } from '../support';
import { productionStore } from './production-store';

const shared = () => Object.assign(memoryGrantStore(), { scope: 'shared' as const });

function config(overrides: Partial<UploadsConfig> = {}): UploadsConfig {
  return {
    environment: 'test',
    store: memoryObjectStore(),
    grants: memoryGrantStore(),
    fence: bumpableFence(),
    scanner: scriptedScanner(),
    policies: [avatarPolicy()],
    ...overrides,
  };
}

const refuses = (overrides: Partial<UploadsConfig>, message?: RegExp) =>
  expect(createUploads(config(overrides))).rejects.toThrow(message ?? UploadsConfigError);

const policy = (overrides: Record<string, unknown>) => () =>
  definePolicy('p', {
    prefix: 'p',
    types: { 'image/png': 'sniffed' },
    maxBytes: mib(1),
    shapes: ['proxied'],
    scan: 'required',
    ...overrides,
  });

describe('definePolicy refuses', () => {
  it('missing types, maxBytes or prefix', () => {
    expect(policy({ types: undefined })).toThrow(UploadsConfigError);
    expect(policy({ types: {} })).toThrow(UploadsConfigError);
    expect(policy({ maxBytes: undefined })).toThrow(UploadsConfigError);
    expect(policy({ maxBytes: 0 })).toThrow(UploadsConfigError);
    expect(policy({ maxBytes: 1.5 })).toThrow(UploadsConfigError);
    expect(policy({ prefix: undefined })).toThrow(UploadsConfigError);
    expect(policy({ prefix: '../x' })).toThrow(UploadsConfigError);
    expect(policy({ prefix: 'stage' })).toThrow(/quarantine/u);
    expect(policy({ shapes: [] })).toThrow(UploadsConfigError);
  });

  it('a wildcard or active type', () => {
    expect(policy({ types: { 'image/*': 'sniffed' } })).toThrow(/wildcard/u);

    expect(policy({ types: { 'image/svg+xml': unsniffable('x', { ext: 'svg' }) } })).toThrow(
      /allowActiveContent/u,
    );
  });

  it('XML and other script-capable types, any +xml type included', () => {
    for (const type of [
      'application/xml',
      'text/xml',
      'application/x-javascript',
      'application/vnd.mozilla.xul+xml',
      'application/rss+xml',
    ]) {
      expect(policy({ types: { [type]: unsniffable('feeds', { ext: 'xml' }) } })).toThrow(
        /allowActiveContent/u,
      );
    }
  });

  it('two types sharing an extension, or an unsniffable type taking a sniffed extension', () => {
    expect(
      policy({
        types: {
          'text/plain': unsniffable('notes'),
          'text/x-notes': unsniffable('notes', { ext: 'txt' }),
        },
      }),
    ).toThrow(/share the extension "txt"/u);

    for (const ext of ['png', 'jpg', 'gif', 'webp', 'avif', 'heic', 'pdf', 'zip']) {
      expect(policy({ types: { 'application/x-thing': unsniffable('custom', { ext }) } })).toThrow(
        /sniffed type uses/u,
      );
    }
  });

  it("'sniffed' on a type without a signature, and unsniffable without a reason or an extension", () => {
    expect(policy({ types: { 'text/plain': 'sniffed' } })).toThrow(/no signature/u);
    expect(policy({ types: { 'text/plain': unsniffable('') } })).toThrow(/reason/u);
    expect(policy({ types: { 'application/x-thing': unsniffable('custom') } })).toThrow(/ext/u);

    expect(
      policy({ types: { 'application/x-thing': unsniffable('custom', { ext: 'thing' }) } }),
    ).not.toThrow();
  });

  it('inline serving with any unsniffable or non-image type', () => {
    expect(
      policy({ serve: { disposition: 'inline' }, types: { 'text/plain': unsniffable('text') } }),
    ).toThrow(/inline/u);

    expect(
      policy({ serve: { disposition: 'inline' }, types: { 'application/pdf': 'sniffed' } }),
    ).toThrow(/inline/u);

    expect(policy({ serve: { disposition: 'inline' } })).not.toThrow();
  });

  it('grantTtl above 15 minutes and downloadTtl above 1 hour', () => {
    expect(policy({ grantTtl: minutes(15) + 1 })).toThrow(/grantTtl/u);
    expect(policy({ grantTtl: minutes(15) })).not.toThrow();
    expect(policy({ serve: { downloadTtl: hours(1) + 1 } })).toThrow(/downloadTtl/u);
  });

  it("scan other than 'required' or { off: reason }", () => {
    expect(policy({ scan: 'off' })).toThrow(UploadsConfigError);
    expect(policy({ scan: { off: '' } })).toThrow(UploadsConfigError);
    expect(policy({ scan: { off: 'public avatars of a demo' } })).not.toThrow();
  });
});

describe('createUploads refuses at boot', () => {
  it('maxBytes above the store single-put limit', async () => {
    await refuses({ store: memoryObjectStore({ maxObjectBytes: mib(1) }) }, /single-put/u);
  });

  it('a limit that is not a positive safe integer, the scanner stream maximum included', async () => {
    const scanner = (streamMaxBytes: unknown) =>
      ({ ...scriptedScanner(), streamMaxBytes }) as ReturnType<typeof scriptedScanner>;

    for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN, Infinity, 2 ** 60, '1000']) {
      await refuses({ scanner: scanner(bad) }, /streamMaxBytes must be a positive safe integer/u);

      await refuses(
        { store: productionStore({ maxObjectBytes: bad as number }) },
        /maxObjectBytes must be a positive safe integer/u,
      );

      // An orphan option left out takes its default; any value given must be good.
      if (bad === undefined) continue;

      await refuses({ orphans: { scanCap: bad as number } }, /scanCap/u);
      await refuses({ orphans: { deleteCapPerScope: bad as number } }, /deleteCapPerScope/u);
      await refuses({ orphans: { ageFloor: bad as number } }, /ageFloor/u);
    }
  });

  it("maxBytes above the scanner's stream maximum with scan: 'required'", async () => {
    await refuses({ scanner: scriptedScanner(mib(4)) }, /stream maximum/u);
  });

  it("scan: 'required' with the scanner off, and a scanner off without a reason", async () => {
    await refuses({ scanner: { off: 'no clamd in this environment' } }, /scanner is off/u);

    await refuses(
      {
        scanner: { off: '' },
        policies: [
          definePolicy('x', {
            prefix: 'x',
            types: { 'image/png': 'sniffed' },
            maxBytes: 10,
            shapes: ['proxied'],
            scan: { off: 'y' },
          }),
        ],
      },
      /reason/u,
    );

    await refuses({ scanner: undefined as never }, /scanner is required/u);
  });

  it("a presigned policy on a store with presign: 'none'", async () => {
    await refuses({ store: memoryObjectStore({ presign: 'none' }) }, /presign/u);
  });

  it('an unregistered environment, a missing fence, duplicate names or prefixes, a hand-made policy', async () => {
    await refuses({ environment: 'staging' as never }, /environment/u);
    await refuses({ fence: undefined as never }, /fence/u);
    await refuses({ fence: { off: '' } }, /fence/u);
    await refuses({ policies: [avatarPolicy(), avatarPolicy()] }, /two policies/u);
    await refuses({ policies: [{ ...avatarPolicy() } as Policy] }, /definePolicy/u);
    await refuses({ policies: [] }, /at least one/u);
  });

  it('an orphan age floor below 12x the longest grant TTL', async () => {
    const long = definePolicy('long', {
      prefix: 'long',
      types: { 'image/png': 'sniffed' },
      maxBytes: 10,
      shapes: ['presigned'],
      scan: 'required',
      grantTtl: minutes(15),
    });

    await refuses({ policies: [long], orphans: { ageFloor: hours(3) - 1 } }, /12x/u);

    await expect(
      createUploads(config({ policies: [long], orphans: { ageFloor: hours(3) } })),
    ).resolves.toHaveProperty('policies');
  });
});

describe('createUploads refuses in production', () => {
  const prod = (overrides: Partial<UploadsConfig> = {}) =>
    config({ environment: 'production', store: productionStore(), grants: shared(), ...overrides });

  it('boots on a compliant setup', async () => {
    await expect(createUploads(prod())).resolves.toHaveProperty('policies');
  });

  it('a bucket without an expiration rule on stage/', async () => {
    await expect(
      createUploads(prod({ store: productionStore({ stageExpiration: 'absent' }) })),
    ).rejects.toThrow(/expiration rule on stage\//u);
  });

  it('a store whose inspect throws is an outage, not a raw error', async () => {
    const store = productionStore();

    store.inspect = () => Promise.reject(new Error('ECONNREFUSED 127.0.0.1:9000'));

    const boot = createUploads(prod({ store }));

    await expect(boot).rejects.toBeInstanceOf(UploadsUnavailableError);
    await expect(boot).rejects.toMatchObject({ source: 'object_store', retryable: true });
  });

  it('a bucket report that is not exactly present and private: null, {}, unknown, Absent', async () => {
    const answering = (report: unknown) => {
      const store = productionStore();

      store.inspect = () => Promise.resolve(report as never);

      return store;
    };

    for (const report of [
      null,
      undefined,
      {},
      { stageExpiration: 'unknown', publicAccess: 'unknown' },
      { stageExpiration: 'Absent', publicAccess: 'private' },
      { stageExpiration: 'present', publicAccess: 'Public' },
      { stageExpiration: 'present' },
      { publicAccess: 'private' },
    ]) {
      await expect(
        createUploads(prod({ store: answering(report) })),
        JSON.stringify(report),
      ).rejects.toThrow(UploadsConfigError);
    }

    // An asserted lifecycle still needs the bucket to answer private, and an
    // asserted private bucket still refuses one that answers public.
    await expect(
      createUploads(prod({ store: answering({ publicAccess: 'unknown' }), lifecycle: 'external' })),
    ).rejects.toThrow(/answer as private/u);

    await expect(
      createUploads(
        prod({
          store: answering({ stageExpiration: 'present', publicAccess: 'public' }),
          bucketAccess: 'private-asserted',
        }),
      ),
    ).rejects.toThrow(/answers as public/u);

    await expect(
      createUploads(
        prod({
          store: answering({ stageExpiration: 'present' }),
          bucketAccess: 'private-asserted',
        }),
      ),
    ).resolves.toHaveProperty('policies');
  });

  it("unreadable lifecycle rules unless lifecycle: 'external', which is recorded", async () => {
    await expect(
      createUploads(prod({ store: productionStore({ stageExpiration: 'unreadable' }) })),
    ).rejects.toThrow(/lifecycle: 'external'/u);

    const audit = recordingAudit();

    await expect(
      createUploads(
        prod({
          store: productionStore({ stageExpiration: 'unreadable' }),
          lifecycle: 'external',
          audit,
        }),
      ),
    ).resolves.toHaveProperty('policies');

    expect(audit.ofType('config.asserted')).toContainEqual({
      type: 'config.asserted',
      setting: 'lifecycle',
      reason: 'the operator asserts an expiration rule on stage/',
    });
  });

  it('a process-local grant store', async () => {
    await expect(createUploads(prod({ grants: memoryGrantStore() }))).rejects.toThrow(
      /process-local/u,
    );
  });

  it('the scanner off is allowed with a reason only when no policy requires a scan, and it is recorded', async () => {
    const audit = recordingAudit();

    const open = definePolicy('open', {
      prefix: 'open',
      types: { 'image/png': 'sniffed' },
      maxBytes: 10,
      shapes: ['presigned'],
      scan: { off: 'public demo' },
    });

    await createUploads(prod({ scanner: { off: 'no clamd yet' }, policies: [open], audit }));

    expect(audit.ofType('config.asserted').map((event) => event.setting)).toEqual([
      'scanner',
      'policy.open.scan',
    ]);
  });

  it('a development store even with signatures on', async () => {
    await expect(
      createUploads(prod({ store: productionStore({ developmentOnly: true }) })),
    ).rejects.toThrow(/development store/u);
  });

  it('skips the bucket inspection only when both assertions are made', async () => {
    const store = productionStore();

    await createUploads(prod({ store, lifecycle: 'external', bucketAccess: 'private-asserted' }));
    expect(store.inspected).toBe(0);
    await createUploads(prod({ store }));
    expect(store.inspected).toBe(1);
  });

  it('documentPolicy (proxied only) boots on a presign none store', async () => {
    await expect(
      createUploads(
        config({ store: memoryObjectStore({ presign: 'none' }), policies: [documentPolicy()] }),
      ),
    ).resolves.toHaveProperty('policies');
  });
});
