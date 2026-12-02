// RustFS starts empty; create the development bucket on first run. s3rver
// creates its bucket from docker-compose.yml (BUCKETS: uploads-dev).
import { CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { createS3Client } from '@noctcore/uploads-s3';

import type { AppConfig } from './config';

export async function ensureBucket(config: AppConfig): Promise<void> {
  const client = createS3Client({
    profile: 'rustfs',
    region: 'us-east-1',
    endpoint: config.s3.endpoint,
    credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
  });

  try {
    await client.send(new HeadBucketCommand({ Bucket: config.s3.bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: config.s3.bucket }));
  } finally {
    client.destroy();
  }
}
