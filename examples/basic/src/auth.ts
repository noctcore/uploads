// The auth core. Users, sessions and tokens live in memory so the example
// runs without a database; a real app swaps memoryStores for
// @noctcore/auth-prisma and @noctcore/auth-redis and keeps everything else.
import { createAuth, type AuthUser, type Mailer } from '@noctcore/auth';
import { argon2id } from '@noctcore/auth/argon2';
import { memoryStores } from '@noctcore/auth/testing';

import type { AppConfig } from './config';

/** The example sends no mail: registration needs no verification step to sign in. */
const noMail: Mailer = { send: () => Promise.resolve() };

export function buildAuth(config: AppConfig) {
  return createAuth<AuthUser>({
    stores: memoryStores(),
    password: { hasher: argon2id(), breachCheck: false },
    session: { cookie: { secure: config.origin.startsWith('https:') } },
    secret: config.authSecret,
    urls: { resetPassword: (token) => `${config.origin}/reset-password#${token}` },
    mailer: noMail,
  });
}

export type AppAuth = ReturnType<typeof buildAuth>;
