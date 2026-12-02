// The signed PUT bind against a real RustFS, header by header (the cases are
// shared with the owner-run R2 probe in scripts/store-probe.ts).
import { runConformance } from '@noctcore/uploads/testing';
import { beforeAll, describe, it } from 'vitest';

import { s3Store } from '../../src';
import {
  RUSTFS_ENDPOINT,
  bucketName,
  clientFor,
  createBucket,
  describeWith,
} from '../support/services';
import { signedPutCases } from '../support/signed-put-cases';

describeWith(RUSTFS_ENDPOINT, 'signed PUT on RustFS', (endpoint) => {
  const client = clientFor('rustfs', endpoint);
  const bucket = bucketName();
  const store = s3Store({ client, bucket, profile: 'rustfs', presign: 'signed-put' });

  beforeAll(async () => createBucket(client, bucket));

  runConformance('header by header', signedPutCases(store, 'stage'), { describe, it });
});
