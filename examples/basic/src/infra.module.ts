// The pieces the uploads service is built from, one provider each, so a test
// can swap one (the scanner, the store) and keep the rest of the app as is.
import { Global, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import {
  memoryGrantStore,
  memoryObjectStore,
  type GrantStore,
  type ObjectStore,
  type Scanner,
} from '@noctcore/uploads';
import { clamd } from '@noctcore/uploads/clamd';
import { redisGrantStore } from '@noctcore/uploads-redis';
import { createS3Client, s3Store } from '@noctcore/uploads-s3';
import { Redis } from 'ioredis';

import { CONFIG, type AppConfig } from './config';

export const STORE = 'example.store';
export const GRANTS = 'example.grants';
export const SCANNER = 'example.scanner';
export const REDIS = 'example.redis';

function buildStore(config: AppConfig): ObjectStore {
  if (config.store === 'memory') return memoryObjectStore();

  const client = createS3Client({
    profile: config.store,
    region: 'us-east-1',
    endpoint: config.s3.endpoint,
    credentials: {
      accessKeyId: config.s3.accessKeyId,
      secretAccessKey: config.s3.secretAccessKey,
    },
  });

  return s3Store({ client, bucket: config.s3.bucket, profile: config.store });
}

/** Closes the Redis client when the app stops, so a test run or a deploy exits cleanly. */
class RedisCloser implements OnApplicationShutdown {
  constructor(private readonly redis: Redis | null) {}

  onApplicationShutdown(): void {
    this.redis?.disconnect();
  }
}

@Global()
@Module({})
export class InfraModule {
  static withConfig(config: AppConfig): DynamicModule {
    const redis =
      config.redisUrl === null
        ? null
        : new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });

    const providers = [
      { provide: CONFIG, useValue: config },
      { provide: REDIS, useValue: redis },
      { provide: STORE, useFactory: (): ObjectStore => buildStore(config) },
      {
        provide: GRANTS,
        useFactory: (): GrantStore =>
          redis === null ? memoryGrantStore() : redisGrantStore(redis),
      },
      {
        provide: SCANNER,
        useFactory: (): Scanner => clamd(config.clamd),
      },
      { provide: RedisCloser, useFactory: () => new RedisCloser(redis) },
    ];

    return {
      module: InfraModule,
      providers,
      exports: [CONFIG, REDIS, STORE, GRANTS, SCANNER],
    };
  }
}
