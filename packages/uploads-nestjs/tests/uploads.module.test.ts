// The module creates the uploads service once, at boot, and a configuration
// the core refuses stops the boot instead of the first upload.
import 'reflect-metadata';

import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UploadsConfigError, type Uploads } from '@noctcore/uploads';
import { describe, expect, it } from 'vitest';

import { fenceFromAuth, InjectUploads, UPLOADS, UploadsModule } from '../src';
import { documentPolicy, testConfig } from './support';

const SETTINGS = 'settings';

@Module({
  providers: [{ provide: SETTINGS, useValue: { scannerOff: false } }],
  exports: [SETTINGS],
})
class SettingsModule {}

@Injectable()
class NeedsUploads {
  constructor(@InjectUploads() readonly uploads: Uploads) {}
}

describe('UploadsModule', () => {
  it('forRoot provides one uploads instance to the whole app', async () => {
    const document = documentPolicy();

    const moduleRef = await Test.createTestingModule({
      imports: [UploadsModule.forRoot(testConfig([document]))],
      providers: [NeedsUploads],
    }).compile();

    const uploads = moduleRef.get<string, Uploads>(UPLOADS);

    expect(uploads.policies).toEqual([document]);
    expect(moduleRef.get(NeedsUploads).uploads).toBe(uploads);
    await moduleRef.close();
  });

  it('forRootAsync builds the config from injected providers', async () => {
    const document = documentPolicy();
    const seen: unknown[] = [];

    const moduleRef = await Test.createTestingModule({
      imports: [
        UploadsModule.forRootAsync({
          imports: [SettingsModule],
          inject: [SETTINGS],
          useFactory: async (settings: { scannerOff: boolean }) => {
            seen.push(settings);
            await Promise.resolve();

            return testConfig([document]);
          },
        }),
      ],
    }).compile();

    expect(seen).toEqual([{ scannerOff: false }]);
    expect(moduleRef.get<string, Uploads>(UPLOADS).policies).toEqual([document]);
    await moduleRef.close();
  });

  it('stops the boot with the core refusal: a required scan with the scanner off', async () => {
    const refused = Test.createTestingModule({
      imports: [
        UploadsModule.forRoot({
          ...testConfig([documentPolicy()]),
          scanner: { off: 'no clamd in this test' },
        }),
      ],
    }).compile();

    await expect(refused).rejects.toBeInstanceOf(UploadsConfigError);
  });

  it('stops the boot with the core refusal from an async factory: a development store in production', async () => {
    const refused = Test.createTestingModule({
      imports: [
        UploadsModule.forRootAsync({
          useFactory: () => ({ ...testConfig([documentPolicy()]), environment: 'production' }),
        }),
      ],
    }).compile();

    await expect(refused).rejects.toBeInstanceOf(UploadsConfigError);
  });
});

describe('fenceFromAuth', () => {
  it('reads the session epoch auth keeps for the principal', async () => {
    const asked: string[] = [];

    const fence = fenceFromAuth({
      context: {
        sessions: {
          readEpoch: (userId) => {
            asked.push(userId);

            return Promise.resolve(7);
          },
        },
      },
    });

    await expect(fence.read('user-1')).resolves.toBe(7);
    expect(asked).toEqual(['user-1']);
  });
});
