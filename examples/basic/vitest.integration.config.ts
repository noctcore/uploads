import { defineConfig } from 'vitest/config';

// The same flows against docker-compose.yml: RustFS, clamd and Redis (grants
// and the jobs sweeps). Skips locally without the service URLs; CI sets
// UPLOADS_REQUIRE_SERVICES=1 so a missing service fails the run.
export default defineConfig({
  test: {
    include: ['tests/**/*.int.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
