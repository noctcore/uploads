/**
 * The module: one `Uploads` instance per app, created once, before the app
 * listens.
 *
 * The mistake it exists for: building the uploads service lazily, on the
 * first request, so an unsafe configuration (a public bucket, no lifecycle
 * rule on `stage/`, a required scan with no scanner) is found by a user's
 * upload instead of by the deploy. `createUploads` runs every boot refusal and
 * the module awaits it inside a provider factory, so Nest's bootstrap fails
 * with the core's `UploadsConfigError` and the app never starts.
 *
 * The module is global: the instance is a process-wide service like a
 * database client, and the route and sweeps in this package inject it.
 */
import {
  Module,
  type DynamicModule,
  type FactoryProvider,
  type ModuleMetadata,
} from '@nestjs/common';
import { createUploads, type Uploads, type UploadsConfig } from '@noctcore/uploads';

import { UPLOADS } from './tokens';

/** `UploadsModule.forRootAsync` options: a factory for the core's config, with its dependencies. */
export interface UploadsModuleAsyncOptions {
  /** Modules that export what `inject` names. */
  readonly imports?: ModuleMetadata['imports'];
  /** Providers handed to `useFactory`, in order. */
  readonly inject?: FactoryProvider['inject'];
  /** Builds the core's `UploadsConfig`; `createUploads` then runs the boot refusals on it. */
  readonly useFactory: (...deps: never[]) => UploadsConfig | Promise<UploadsConfig>;
}

@Module({})
export class UploadsModule {
  /** Creates the uploads service from a config that needs nothing from the container. */
  static forRoot(config: UploadsConfig): DynamicModule {
    return UploadsModule.root(
      { provide: UPLOADS, useFactory: (): Promise<Uploads> => createUploads(config) },
      [],
    );
  }

  /**
   * Creates the uploads service from a factory, for a config that needs other
   * providers (the auth instance for the epoch fence, a Redis client for the
   * grant store, the app's settings).
   */
  static forRootAsync(options: UploadsModuleAsyncOptions): DynamicModule {
    const factory = options.useFactory as (
      ...deps: unknown[]
    ) => UploadsConfig | Promise<UploadsConfig>;

    return UploadsModule.root(
      {
        provide: UPLOADS,
        inject: options.inject ?? [],
        useFactory: async (...deps: unknown[]): Promise<Uploads> =>
          createUploads(await factory(...deps)),
      },
      options.imports ?? [],
    );
  }

  private static root(
    provider: FactoryProvider<Promise<Uploads>>,
    imports: NonNullable<ModuleMetadata['imports']>,
  ): DynamicModule {
    return {
      module: UploadsModule,
      global: true,
      imports,
      providers: [provider],
      exports: [UPLOADS],
    };
  }
}
