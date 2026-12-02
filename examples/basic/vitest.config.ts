import { defineConfig } from 'vitest/config';

// The smoke test boots the whole AppModule on the memory store with a scripted
// scanner and no Redis, so it needs no Docker and runs in every CI leg.
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], exclude: ['tests/**/*.int.test.ts'] },
});
