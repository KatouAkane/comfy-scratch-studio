import { realpathSync } from 'node:fs';
import os from 'node:os';
import { defineConfig } from 'vitest/config';

if (process.platform === 'win32') {
  try {
    const canonicalTemp = realpathSync.native(os.tmpdir());
    process.env.TEMP = canonicalTemp;
    process.env.TMP = canonicalTemp;
  } catch {
    // Keep default TEMP/TMP if unresolvable
  }
}

const workerCap = process.env.CI ? 2 : 4;

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 45000,
    hookTimeout: 30000,
    maxConcurrency: workerCap,
    poolOptions: {
      forks: {
        maxForks: workerCap,
      },
      threads: {
        maxThreads: workerCap,
      },
    },
  },
});
