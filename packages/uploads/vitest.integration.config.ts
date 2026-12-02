import { defineConfig } from 'vitest/config';

// Integration tests against the real services in docker-compose.yml. They read
// their URLs from the environment (see .env.example); CI sets
// UPLOADS_REQUIRE_SERVICES=1 so a missing service fails the run instead of
// skipping it. Files run one at a time: the suites share one bucket and one
// Redis, and parallel files would only make the timing assertions noisy.
export default defineConfig({
  test: {
    include: ['tests/**/*.int.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
