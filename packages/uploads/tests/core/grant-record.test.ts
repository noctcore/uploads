// A grant record written by a newer version (`v: 2`) reaches an older
// instance during a rolling deploy. The old instance must refuse it without
// sealing anything and without reading it as a v1 record.
import { describe, expect, it } from 'vitest';

import { grantId, parseGrantRecord } from '../../src/grant-token';
import { avatarIntent, PNG, rig } from '../support';

describe('grant record versioning', () => {
  it('reads exactly v1 records', () => {
    const v1 = {
      v: 1,
      policy: 'avatars',
      shape: 'presigned',
      scope: 'user-1',
      principalId: 'user-1',
      epoch: 0,
      size: 4,
      type: 'image/png',
      md5: null,
      stagingKey: 'stage/avatars/user-1/id',
      expiresAt: 1,
    };

    expect(parseGrantRecord(JSON.stringify(v1))).toEqual(v1);
    expect(parseGrantRecord(JSON.stringify({ ...v1, v: 2 }))).toBeNull();
    expect(parseGrantRecord(JSON.stringify({ ...v1, v: '1' }))).toBeNull();
    expect(parseGrantRecord('not json')).toBeNull();
  });

  it('an instance that only knows v1 refuses a v2 record and seals nothing', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error('the intent was refused');

    const id = grantId(intent.grant);
    const raw = await r.grants.take(id);

    if (raw === null) throw new Error('the grant record is missing');

    await r.grants.create(id, JSON.stringify({ ...JSON.parse(raw), v: 2, extra: true }), 60_000);

    const refused = await r.uploads.commit(r.avatar, {
      grant: intent.grant,
      principalId: 'user-1',
    });

    expect(refused).toEqual({ ok: false, reason: 'expired' });
    expect(r.store.keys().filter((key) => !key.startsWith('stage/'))).toEqual([]);
    // The record was taken: it is not left in place for another reader.
    expect(await r.grants.take(id)).toBeNull();
  });
});
