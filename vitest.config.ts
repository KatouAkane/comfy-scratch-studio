import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    maxConcurrency: 4,
    poolOptions: {
      forks: {
        maxForks: 4,
      },
      threads: {
        maxThreads: 4,
      },
    },
  },
});
