import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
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
