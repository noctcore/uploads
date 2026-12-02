// The whole app. tests/app.test.ts boots this module as it is, so a provider
// that cannot be resolved fails in CI instead of at deploy.
import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuthModule } from '@noctcore/auth-nestjs';
import { JobsModule } from '@noctcore/jobs';
import type { GrantStore, ObjectStore, Scanner } from '@noctcore/uploads';
import { fenceFromAuth, UploadsModule } from '@noctcore/uploads-nestjs';
import { UploadsSweepsModule } from '@noctcore/uploads-nestjs/sweeps';

import { buildAuth } from './auth';
import type { AppConfig } from './config';
import {
  AuthController,
  AvatarController,
  DocumentController,
  HealthController,
} from './controllers';
import { UploadsUnavailableFilter } from './errors';
import { GRANTS, InfraModule, SCANNER, STORE } from './infra.module';
import { avatar, document, policies } from './policies';
import { AVATAR_CLAIMS, DOCUMENT_CLAIMS, RowsModule } from './rows';
import { UploadRoute } from './upload.route';

/**
 * The sweeps need Redis (one run per tick across replicas). Without
 * REDIS_URL the app still works: call uploads.sweepStaged() and
 * uploads.reconcile() from any scheduler.
 */
function sweeps(config: AppConfig): DynamicModule[] {
  if (config.redisUrl === null) return [];

  return [
    JobsModule.forRoot({ redisUrl: config.redisUrl, prefix: config.jobsPrefix }),
    UploadsSweepsModule.register({
      // Report-only: arm them once the counts look right.
      orphans: [
        { policy: avatar, claimIndex: AVATAR_CLAIMS, armed: false },
        { policy: document, claimIndex: DOCUMENT_CLAIMS, armed: false },
      ],
    }),
  ];
}

@Module({})
export class AppModule {
  static withConfig(config: AppConfig): DynamicModule {
    const auth = buildAuth(config);

    return {
      module: AppModule,
      imports: [
        InfraModule.withConfig(config),
        RowsModule,
        AuthModule.forRoot({
          auth,
          trustedHops: 0,
          csrf: { secrets: [config.csrfSecret], allowedOrigins: [config.origin] },
        }),
        UploadsModule.forRootAsync({
          inject: [STORE, GRANTS, SCANNER],
          useFactory: (store: ObjectStore, grants: GrantStore, scanner: Scanner) => ({
            // From NODE_ENV: production refuses s3rver, the memory grant store
            // and a bucket without a lifecycle rule on stage/.
            environment: config.environment,
            store,
            grants,
            fence: fenceFromAuth(auth),
            scanner,
            policies,
          }),
        }),
        ...sweeps(config),
      ],
      providers: [{ provide: APP_FILTER, useClass: UploadsUnavailableFilter }],
      controllers: [
        HealthController,
        AuthController,
        AvatarController,
        DocumentController,
        UploadRoute,
      ],
    };
  }
}
